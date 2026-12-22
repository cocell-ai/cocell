import type { Duplex } from 'node:stream';
import { WebSocket } from 'ws';
import { Problem } from './management.ts';
import { validName } from './transport.ts';

const maxPayload = 16 << 20;
export type AcpUpstream = { url: string; token?: string };

export function acpUpstreams(value: string | undefined) {
  const upstreams = new Map<string, AcpUpstream>();
  if (value === undefined) return upstreams;
  try {
    const loaded: unknown = JSON.parse(value);
    if (!loaded || typeof loaded !== 'object' || Array.isArray(loaded)) throw Error();
    for (const [route, input] of Object.entries(loaded)) {
      const parts = route.split('/');
      if (parts.length !== 3 || !parts.every(validName) || !input || typeof input !== 'object' ||
          typeof input.url !== 'string' ||
          (input.token !== undefined && (typeof input.token !== 'string' || !/^[\x21-\x7e]+$/.test(input.token))))
        throw Error();
      const url = new URL(input.url);
      if (!['ws:', 'wss:'].includes(url.protocol) || url.username || url.password || url.hash)
        throw Error();
      upstreams.set(route, { url: url.href, token: input.token });
    }
  } catch {
    throw Error('Invalid COCELL_ACP_UPSTREAMS configuration');
  }
  return upstreams;
}

export async function connectAcp(upstream: AcpUpstream, client: Duplex) {
  if (client.destroyed) throw new Problem(502, 'ACP client disconnected');
  let socket: WebSocket;
  try {
    socket = new WebSocket(upstream.url, {
      headers: upstream.token ? { Authorization: 'Bearer ' + upstream.token } : undefined,
      handshakeTimeout: 7000, maxPayload, perMessageDeflate: false,
    });
  } catch {
    throw new Problem(502, 'ACP upstream unavailable');
  }
  let connectionId: string | undefined;
  const cancel = () => socket.terminate();
  client.once('close', cancel);
  try {
    await new Promise<void>((resolve, reject) => {
      const fail = () => reject(new Problem(502, 'ACP upstream unavailable'));
      // Leave the error listener installed until this socket is disposed.
      socket.on('error', fail);
      socket.once('close', fail);
      socket.once('upgrade', (res) => {
        const id = res.headers['acp-connection-id'];
        if (typeof id === 'string' && /^[\x21-\x7e]{1,256}$/.test(id)) connectionId = id;
      });
      socket.once('open', () => {
        socket.pause();
        resolve();
      });
    });
    if (!connectionId || client.destroyed || socket.readyState !== WebSocket.OPEN) {
      cancel();
      throw new Problem(502, 'Invalid ACP upstream handshake');
    }
    return { socket, connectionId };
  } finally {
    client.off('close', cancel);
  }
}

export function relayAcp(client: WebSocket, upstream: WebSocket) {
  function pipe(source: WebSocket, destination: WebSocket) {
    source.on('message', (data, binary) => {
      if (binary || destination.readyState !== WebSocket.OPEN || destination.bufferedAmount > maxPayload) {
        source.terminate();
        destination.terminate();
        return;
      }
      source.pause();
      destination.send(data, { binary: false }, (error) => {
        if (error) source.terminate();
        else if (source.readyState === WebSocket.OPEN) source.resume();
      });
    });
    source.once('close', (code, reason) => {
      if (code === 1005 || code === 1006) destination.terminate();
      else destination.close(code, reason);
    });
    source.on('error', () => destination.terminate());
  }
  pipe(client, upstream);
  pipe(upstream, client);
  upstream.resume();
}
