import { request as http, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http';
import { request as https } from 'node:https';
import type { Duplex } from 'node:stream';
import { Problem } from './management.ts';
import { writePreviewHead } from './preview-http.ts';
import { previewHeaders, type PreviewTarget } from './preview-stream.ts';
import { connectionOptions, token, type RemoteConnection } from './transport.ts';

export type PreviewExchange = {
  req: IncomingMessage;
  out: ServerResponse | Duplex;
  signal?: AbortSignal;
  head?: Buffer;
  responseHeaders?: (headers: IncomingHttpHeaders, status: number) => IncomingHttpHeaders;
};

type PreviewUpstream = { path: string; headers?: PreviewTarget['headers'] } &
  ({ url: URL; tls?: { cert?: Buffer; key?: Buffer } } | { socketPath: string });

export function centerPreviewTarget(path: string, connection?: RemoteConnection): PreviewUpstream {
  const { url, tls } = connectionOptions('/', connection);
  url.protocol = url.protocol === 'wss:' ? 'https:' : 'http:';
  const credential = connection?.credential ?? token(
    process.env.COCELL_DEVICE_TOKEN !== undefined ? 'COCELL_DEVICE_TOKEN' : 'COCELL_WEB_TOKEN',
  );
  return { url, tls, path, headers: { 'x-cocell-authorization': 'Bearer ' + credential } };
}

export function proxyDaemonService({ req, out, signal, head, responseHeaders }: PreviewExchange, target: PreviewUpstream) {
  if (out.destroyed) return Promise.resolve();
  signal?.throwIfAborted();
  const upgrade = head !== undefined;
  const downstream = 'writeHead' in out ? undefined : out;

  return new Promise<void>((resolve, reject) => {
    let response: IncomingMessage | undefined;
    let peer: Duplex | undefined;
    let replied = false;
    let done = false;

    const options = {
      method: req.method,
      path: target.path,
      headers: { ...previewHeaders(req.headers, upgrade), ...target.headers },
      agent: false as const,
    };
    const upstream = 'socketPath' in target
      ? http({ ...options, socketPath: target.socketPath })
      : (target.url.protocol === 'https:' ? https : http)(target.url, { ...options, ...target.tls });
    const timer = setTimeout(() => finish(new Problem(504, 'Project preview response timed out')), 60000);

    function broken() {
      finish(new Problem(502, 'Project service connection closed'));
    }
    function canceled() {
      finish(signal?.reason instanceof Problem ? signal.reason : new Problem(502, 'Project service connection closed'));
    }
    function earlyEnd() {
      out.destroy();
      finish();
    }
    function outputFinished() {
      finish();
    }
    function outputClosed() {
      // Both ends of an upgraded socket can close at different times after a FIN.
      if (peer && !peer.destroyed && downstream?.readableEnded && downstream.writableFinished) return;
      finish();
    }
    function sendHead(status: number, headers: IncomingHttpHeaders) {
      try {
        writePreviewHead(out, status, responseHeaders ? responseHeaders(headers, status) : headers);
        replied = true;
        clearTimeout(timer);
        return true;
      } catch {
        finish(new Problem(502, 'Invalid project service response'));
        return false;
      }
    }
    function finish(error?: Problem) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', canceled);
      out.off('end', earlyEnd).off('close', outputClosed).off('finish', outputFinished);
      req.unpipe(upstream);
      upstream.destroy();
      response?.destroy();
      peer?.destroy();
      if (!upgrade && !req.destroyed && !req.readableEnded) req.resume();
      if (!error || out.destroyed) resolve();
      else if (!replied) reject(error);
      else {
        out.destroy();
        resolve();
      }
    }

    out.once('close', outputClosed);
    signal?.addEventListener('abort', canceled, { once: true });
    upstream.once('error', broken);
    upstream.once('response', (incoming) => {
      response = incoming;
      incoming.once('error', broken);
      if (done) return incoming.destroy();
      const headers = previewHeaders(incoming.headers);
      if (upgrade) headers.connection = 'close';
      if (!sendHead(incoming.statusCode ?? 502, headers)) return;
      out.off('end', earlyEnd).once('finish', outputFinished);
      incoming.pipe(out);
    });
    upstream.once('upgrade', (incoming, remote, remoteHead) => {
      if (!upgrade || !downstream || done) {
        remote.destroy();
        if (!done) broken();
        return;
      }
      peer = remote;
      remote.allowHalfOpen = downstream.allowHalfOpen = true;
      remote.once('error', broken);
      remote.once('close', () => {
        if (!remote.readableEnded || !remote.writableFinished) broken();
        else if (out.destroyed) finish();
      });
      if (!sendHead(101, previewHeaders(incoming.headers, true))) return;
      out.off('end', earlyEnd);
      if (remoteHead.length) remote.unshift(remoteHead);
      if (head.length) downstream.unshift(head);
      remote.pipe(downstream);
      downstream.pipe(remote);
    });

    if (upgrade) {
      out.once('end', earlyEnd);
      downstream?.read(0);
      upstream.end();
    } else req.pipe(upstream);
  });
}
