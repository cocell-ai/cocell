import { request as http, type IncomingHttpHeaders } from 'node:http';
import { request as https } from 'node:https';
import type { Readable, Writable } from 'node:stream';
import { WebSocket, type RawData } from 'ws';

export type PreviewRequest = {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  upgrade?: true;
};
export type PreviewTarget = { url: URL; path: string; headers?: IncomingHttpHeaders };

export const validPort = (port: unknown): port is number =>
  Number.isInteger(port) && (port as number) >= 1 && (port as number) <= 65535;

export function validServicePath(path: string) {
  try {
    const decoded = decodeURIComponent(path.split('?')[0]);
    return path.startsWith('/') && !decoded.startsWith('//') && !path.includes('#') &&
      !/[\\\x00-\x1f\x7f]/.test(decoded) && !decoded.split('/').some((part) => part === '.' || part === '..');
  } catch {
    return false;
  }
}

export function previewHeaders(headers: IncomingHttpHeaders, upgrade = false) {
  const blocked = new Set([
    'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection',
    'te', 'trailer', 'transfer-encoding', 'upgrade', 'host', 'forwarded',
    ...(headers.connection?.split(',').map((item) => item.trim().toLowerCase()) ?? []),
  ]);
  const clean: IncomingHttpHeaders = {};
  for (const [key, value] of Object.entries(headers)) {
    const name = key.toLowerCase();
    if (value !== undefined && !blocked.has(name) && !/^(x-(cocell|cellbox|forwarded)-|proxy-)/.test(name))
      clean[name] = value;
  }
  if (upgrade) {
    clean.connection = 'Upgrade';
    clean.upgrade = 'websocket';
  }
  return clean;
}

export function sendBytes(channel: WebSocket, source: Readable, head?: Buffer) {
  function data(chunk: Buffer) {
    source.pause();
    channel.send(chunk, (error) => {
      if (error) channel.terminate();
      else if (channel.readyState === WebSocket.OPEN) source.resume();
    });
  }
  function end() {
    if (channel.readyState === WebSocket.OPEN) channel.send('eof');
  }
  function error() {
    channel.terminate();
  }
  const stop = () => {
    source.off('data', data).off('end', end).off('error', error);
    channel.off('close', stop);
  };
  channel.once('close', stop);
  source.on('data', data).once('end', end).once('error', error);
  if (head?.length) data(head);
  else if (source.readableEnded) end();
  else source.resume();
  return stop;
}

export function receiveBytes(channel: WebSocket) {
  let paused: Writable | undefined;
  function drain() {
    paused = undefined;
    channel.resume();
  }
  return {
    write(destination: Writable, chunk: RawData) {
      if (!destination.write(chunk) && !paused) {
        paused = destination;
        channel.pause();
        destination.once('drain', drain);
      }
    },
    stop() {
      paused?.off('drain', drain);
    },
  };
}

export function proxyPreview(channel: WebSocket, input: PreviewRequest, target: PreviewTarget) {
  const request = target.url.protocol === 'https:' ? https : http;
  const upstream = request(target.url, {
    method: input.method,
    path: target.path,
    headers: { ...previewHeaders(input.headers, input.upgrade), ...target.headers },
    agent: false,
  });
  let destination: Writable = upstream;
  const receiver = receiveBytes(channel);
  let forwardedHeaders = false;
  upstream.once('response', (res) => {
    forwardedHeaders = true;
    channel.send(JSON.stringify({ status: res.statusCode, headers: previewHeaders(res.headers) }));
    sendBytes(channel, res);
    channel.once('close', () => res.destroy());
  });
  upstream.once('upgrade', (res, remote, head) => {
    forwardedHeaders = true;
    destination = remote;
    channel.send(JSON.stringify({ status: 101, headers: previewHeaders(res.headers, true) }));
    sendBytes(channel, remote, head);
    remote.once('close', () => {
      if (!remote.readableEnded) channel.terminate();
    });
    channel.once('close', () => remote.destroy());
  });
  upstream.once('error', () => {
    if (channel.readyState !== WebSocket.OPEN) return;
    if (forwardedHeaders) channel.terminate();
    else {
      channel.send(JSON.stringify({ status: 502, headers: {} }));
      channel.send('eof');
    }
  });
  channel.on('message', (data, binary) => {
    if (binary) receiver.write(destination, data);
    else if (data.toString() === 'eof') destination.end();
    else channel.terminate();
  });
  channel.once('close', () => {
    receiver.stop();
    upstream.destroy();
  });
  if (input.upgrade) upstream.end();
}
