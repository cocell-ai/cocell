import { readFileSync } from 'node:fs';
import WebSocket, { type RawData } from 'ws';

export const validName = (value: unknown): value is string =>
  typeof value === 'string' && /^[\w.-]{1,64}$/.test(value) && value !== '.' && value !== '..';

export const deviceExecTarget = '@device';
export const validExecTarget = (value: unknown): value is string =>
  value === deviceExecTarget || validName(value);

export const validToken = (value: unknown): value is string =>
  typeof value === 'string' && /^[!-~]+$/.test(value);

export function token(key: 'COCELL_WEB_TOKEN' | 'COCELL_DEVICE_TOKEN' = 'COCELL_WEB_TOKEN') {
  const value = process.env[key];
  if (!validToken(value))
    throw new Error('Set ' + key + ' to a nonempty ASCII token without spaces');
  return value;
}

export const loopbackHost = (host: string) => ['127.0.0.1', 'localhost', '[::1]'].includes(host);

export function connectionUrl(path: string, server = process.env.COCELL_URL ?? 'ws://127.0.0.1:7310', insecure = false) {
  const url = new URL(path, server);
  if (url.protocol === 'https:') url.protocol = 'wss:';
  if (url.protocol === 'http:') url.protocol = 'ws:';
  if (url.username || url.password) throw new Error('Credentials in server URL are not allowed');
  if (
    url.protocol !== 'wss:' &&
    !(url.protocol === 'ws:' && (loopbackHost(url.hostname) || insecure))
  ) {
    throw new Error('Use wss:// for remote connections or explicitly allow plaintext with --insecure on a trusted network');
  }
  return url;
}

export type RemoteConnection = { url: string; credential: string; cert?: string; key?: string; insecure?: boolean };

export function connectionOptions(path: string, connection?: RemoteConnection) {
  const insecure = connection ? connection.insecure === true : process.env.COCELL_INSECURE === 'true';
  const url = connectionUrl(path, connection?.url, insecure);
  const cert = connection ? connection.cert : process.env.COCELL_CLIENT_CERT;
  const key = connection ? connection.key : process.env.COCELL_CLIENT_KEY;
  if ((cert || key) && (!cert || !key || url.protocol !== 'wss:'))
    throw new Error('Set both COCELL_CLIENT_CERT and COCELL_CLIENT_KEY with a wss:// URL');
  return { url, tls: cert && key ? { cert: readFileSync(cert), key: readFileSync(key) } : {} };
}

export function dial(
  path: string,
  credential = token(
    process.env.COCELL_DEVICE_TOKEN !== undefined ? 'COCELL_DEVICE_TOKEN' : 'COCELL_WEB_TOKEN',
  ),
  connection?: RemoteConnection,
) {
  const { url, tls } = connectionOptions(path, connection);
  const socket = new WebSocket(url, {
    ...tls,
    headers: { Authorization: 'Bearer ' + credential },
    handshakeTimeout: 8000,
    perMessageDeflate: false,
    maxPayload: 16 << 20,
  });
  socket.on('error', (error) => console.error(error.message));
  let deadline: NodeJS.Timeout;
  function reset() {
    clearTimeout(deadline);
    deadline = setTimeout(() => socket.terminate(), 45000);
  }
  socket
    .on('open', reset)
    .on('ping', reset)
    .on('close', () => clearTimeout(deadline));
  return socket;
}

export function relay(source: WebSocket, destination: WebSocket) {
  function forward(data: RawData, binary: boolean) {
    source.pause();
    destination.send(data, { binary }, (error) => {
      if (error) source.terminate();
      else source.resume();
    });
  }
  source.on('message', forward);
  return () => { source.off('message', forward); };
}

// stdin is raw binary. Output frames start with the file descriptor.
// Pipe requests start with argv. PTY requests start with { args, tty: { cols, rows } }.
// Later text frames carry EOF, signals, window sizes or the final exit code.
export function forward(source: NodeJS.ReadableStream, socket: WebSocket, fd?: 1 | 2) {
  function send(chunk: Buffer) {
    source.pause();
    const data = fd ? Buffer.concat([Buffer.from([fd]), chunk]) : chunk;
    socket.send(data, (error) => {
      if (error) socket.terminate();
      else if (socket.readyState === WebSocket.OPEN) source.resume();
    });
  }
  function end() {
    if (!fd && socket.readyState === WebSocket.OPEN) socket.send('eof');
  }
  function abort() {
    socket.terminate();
  }
  source.on('data', send).once('end', end).once('error', abort);
  socket.once('close', () => {
    source.pause();
    source.off('data', send).off('end', end).off('error', abort);
  });
}
