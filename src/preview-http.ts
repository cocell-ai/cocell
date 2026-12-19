import { STATUS_CODES, validateHeaderName, validateHeaderValue, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import type { WebSocket } from 'ws';
import { Problem } from './management.ts';
import { previewHeaders, receiveBytes, sendBytes, validPort, validServicePath, type PreviewRequest } from './preview-stream.ts';
import { attachment } from './project-files.ts';
import { validName } from './transport.ts';

export function serviceRoute(url: string) {
  const match = /^\/v1\/projects\/([^/?]+)\/([^/?]+)\/services\/([^/?]+)(.*)$/.exec(url);
  if (!match) return;
  const [, device, project, rawPort, tail] = match;
  const port = Number(rawPort);
  const path = tail.startsWith('/') ? tail : '/' + tail;
  if (!validName(device) || !validName(project) || !/^\d{1,5}$/.test(rawPort) || !validPort(port) || !validServicePath(path))
    throw new Problem(400, 'Invalid project service route');
  return { device, project, port, path };
}

export type ServiceRoute = NonNullable<ReturnType<typeof serviceRoute>>;

export function writePreviewHead(out: ServerResponse | Duplex, status: number, headers: IncomingHttpHeaders) {
  if ('writeHead' in out) return out.writeHead(status, headers);
  let response = 'HTTP/1.1 ' + status + ' ' + (STATUS_CODES[status] ?? '') + '\r\n';
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    validateHeaderName(name);
    for (const entry of Array.isArray(value) ? value : [value]) {
      validateHeaderValue(name, entry);
      response += name + ': ' + entry + '\r\n';
    }
  }
  out.write(response + '\r\n');
}

export function forwardPreview(
  channel: WebSocket,
  req: IncomingMessage,
  out: ServerResponse | Duplex,
  input: PreviewRequest,
  finish: (error?: Problem) => void,
  head?: Buffer,
  download?: string,
) {
  const receiver = receiveBytes(channel);
  let started = false;
  let stopSending: (() => void) | undefined;
  const deadline = setTimeout(() => finish(new Problem(504, 'Project preview response timed out')), 60000);
  function onData(raw: Buffer, binary: boolean) {
    if (binary) {
      if (!started) return finish(new Problem(502, 'Invalid project service response'));
      receiver.write(out, raw);
      return;
    }
    if (raw.toString() === 'eof') {
      if (!started) return finish(new Problem(502, 'Invalid project service response'));
      out.end();
      return finish();
    }
    try {
      if (started) throw Error();
      const { status, headers } = JSON.parse(raw.toString());
      const upgrade = status === 101;
      if (!Number.isInteger(status) || (upgrade ? !input.upgrade : status < 200 || status > 599)) throw Error();
      const clean = previewHeaders(headers, upgrade);
      if (download && (status === 200 || status === 206)) {
        clean['content-disposition'] = attachment(download);
        clean['content-type'] = 'application/octet-stream';
        clean['x-content-type-options'] = 'nosniff';
      }
      if (!('writeHead' in out) && !upgrade) clean.connection = 'close';
      writePreviewHead(out, status, clean);
      if (!('writeHead' in out) && upgrade) stopSending = sendBytes(channel, out, head);
      started = true;
      clearTimeout(deadline);
    } catch {
      finish(new Problem(502, 'Invalid project service response'));
    }
  }
  channel.on('message', onData);
  channel.send(JSON.stringify(input));
  if (!input.upgrade) stopSending = sendBytes(channel, req);
  return {
    started: () => started,
    stop() {
      clearTimeout(deadline);
      channel.off('message', onData);
      receiver.stop();
      stopSending?.();
      if (!input.upgrade && !req.destroyed) req.resume();
    },
  };
}
