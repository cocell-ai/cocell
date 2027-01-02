import { randomBytes } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { digest, input, Problem } from './management.ts';
import type { Identity, Store } from './store.ts';
import { loopbackHost, validName } from './transport.ts';

export function pairingWebOrigin(value: string, insecure = false) {
  const url = new URL(value);
  if (url.origin !== value.replace(/\/$/, '') ||
      (url.protocol !== 'https:' &&
        !(url.protocol === 'http:' && (loopbackHost(url.hostname) || insecure))))
    throw Error('Expected an HTTPS CoCell Web origin');
  return url.origin;
}

const hex = (value: unknown, size: number) =>
  typeof value === 'string' && value.length === size && /^[a-f0-9]+$/.test(value);

export async function devicePairing(
  req: IncomingMessage,
  path: string[],
  store: Store['pairing'],
  origin: string | undefined,
  authenticate: () => Promise<Identity>,
) {
  if (req.headers.origin !== undefined) throw new Problem(403, 'Use a trusted API client');
  const [code, action] = path;
  if (!path.length && req.method === 'POST') {
    const { name, tokenHash, device } = await input(req);
    if (!validName(name) || name.length > 48 || !hex(tokenHash, 64) ||
        (device !== undefined && (!validName(device) || device === 'local')))
      throw new Problem(400, 'Invalid device pairing request');
    const id = (device as string | undefined) ?? name + '-' + randomBytes(4).toString('hex');
    const row = await store.begin(randomBytes(4).toString('hex'), tokenHash as string, id, name);
    if (!row) throw new Problem(429, 'Device pairing temporarily unavailable');
    if (device !== undefined && row.id !== device) throw new Problem(409, 'Another pairing is pending for this device token');
    // Let the Connector resolve a shared LAN address without trusting the HTTP Host header.
    const link = '/?pair=' + row.code;
    return { code: row.code, url: origin ? new URL(link, origin).href : link,
      expiresIn: Math.max(1, Math.ceil((Number(new Date(row.expiresAt)) - Date.now()) / 1000)), interval: 5 };
  }
  if (!hex(code, 8) || path.length > 2) throw new Problem(404, 'Pairing not found');
  if (req.method === 'POST' && action === 'claim') {
    const authorization = req.headers.authorization;
    const token = authorization?.startsWith('Bearer ') && authorization.slice(7);
    if (!hex(token, 64)) throw new Problem(401, 'Invalid pairing credential');
    const row = await store.claim(code, digest(token as string));
    if (row === 'conflict') throw new Problem(409, 'Device already exists');
    if (!row) throw new Problem(404, 'Pairing expired or not found');
    return row.claimed ? { state: 'registered', id: row.id } : { state: 'pending' };
  }
  const actor = await authenticate();
  if (actor.id !== null || actor.role !== 'admin') throw new Problem(403, 'Web approval required');
  const row = req.method === 'GET' && path.length === 1 ? await store.inspect(code)
    : req.method === 'POST' && action === 'approve' ? await store.approve(code) : undefined;
  if (!row) throw new Problem(404, 'Pairing expired or not found');
  return row;
}
