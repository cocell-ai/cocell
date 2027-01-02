import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ApiError, centerApi, type ClientIdentity } from './api.ts';
import { clientSettings, configDir, deviceFile, readPrivate, writePrivate } from './config.ts';
import { Problem } from './management.ts';
import { connectionUrl, validName, validToken, type RemoteConnection } from './transport.ts';

export function serverOrigin(url: string, insecure = false) {
  const input = new URL(url);
  if (input.origin !== url.replace(/\/$/, '')) throw Error('Expected a CoCell Server origin');
  return connectionUrl('/', url, insecure).origin;
}

export function remoteActor(server?: string): RemoteConnection | undefined {
  const client = clientSettings();
  if (!client?.COCELL_URL) return;
  const insecure = client.COCELL_INSECURE === 'true';
  const url = serverOrigin(client.COCELL_URL, insecure);
  if (server && url !== server) throw new Problem(409, 'Remote login does not match the configured Server');
  const credential = client.COCELL_DEVICE_TOKEN ?? client.COCELL_WEB_TOKEN;
  if (!validToken(credential)) throw new Problem(401, 'Invalid remote login');
  return { url, credential, cert: client.COCELL_CLIENT_CERT, key: client.COCELL_CLIENT_KEY, insecure };
}

export async function deviceIdentity(connection: RemoteConnection, signal?: AbortSignal) {
  const actor = await centerApi<ClientIdentity>(connection, 'me', 'GET', undefined, signal);
  if (actor.kind !== 'device' || !validName(actor.id) || actor.id === 'local')
    throw new Problem(403, 'Expected a token for a registered device with a non-reserved ID');
  return actor.id;
}

const retryableNetworkErrors = new Set([
  'ABORT_ERR', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENETUNREACH', 'EHOSTUNREACH', 'EAI_AGAIN', 'ENOTFOUND',
]);

export function retryableCenterError(error: unknown) {
  return error instanceof ApiError ? error.status >= 500 || error.status === 429
    : error instanceof Error && retryableNetworkErrors.has((error as NodeJS.ErrnoException).code ?? '');
}

export async function waitForDeviceIdentity(connection: RemoteConnection, signal?: AbortSignal) {
  let retry = 500;
  for (;;) {
    try {
      return await deviceIdentity(connection, signal);
    } catch (error) {
      if (signal?.aborted || !retryableCenterError(error)) throw error;
      if (retry === 500) console.error('Waiting for the CoCell Server to become available');
      await delay(retry, undefined, { signal });
      retry = Math.min(retry * 2, 15000);
    }
  }
}

export function savedRegistration() {
  const raw = readPrivate(deviceFile);
  if (raw === undefined) return;
  const config = JSON.parse(raw);
  if (!validToken(config?.token) || typeof config.url !== 'string')
    throw Error('Invalid Connector registration settings');
  const insecure = config.insecure === true;
  const connection: RemoteConnection = {
    url: serverOrigin(config.url, insecure), credential: config.token, cert: config.cert, key: config.key, insecure,
  };
  return { connection, previewPorts: config.previewPorts !== false };
}

export async function loginRemote(data: Record<string, unknown>, server?: string) {
  if (typeof data.url !== 'string' || !validToken(data.credential) ||
      (data.cert !== undefined && typeof data.cert !== 'string') ||
      (data.key !== undefined && typeof data.key !== 'string'))
    throw new Problem(400, 'Expected Server URL and token');
  const insecure = data.insecure === true;
  let url;
  try {
    url = serverOrigin(data.url, insecure);
  } catch {
    throw new Problem(400, 'Expected a CoCell Server origin');
  }
  if (server && server !== url) throw new Problem(409, 'Remote login does not match the configured Server');
  const { credential, cert, key } = data;
  const actor = await centerApi<ClientIdentity>({ url, credential, cert, key, insecure }, 'me');
  if (actor.kind !== 'web' && (actor.kind !== 'device' || !validName(actor.id)))
    throw new Problem(502, 'Invalid login response');
  const config: Record<string, string> = { COCELL_URL: url };
  if (insecure && url.startsWith('ws:')) config.COCELL_INSECURE = 'true';
  config[actor.kind === 'web' ? 'COCELL_WEB_TOKEN' : 'COCELL_DEVICE_TOKEN'] = credential;
  if (cert) config.COCELL_CLIENT_CERT = cert;
  if (key) config.COCELL_CLIENT_KEY = key;
  const content = Object.entries(config).map(([name, value]) => {
    if (/[\r\n']/.test(value)) throw new Problem(400, 'Unsupported quote or newline in login setting');
    return name + "='" + value + "'";
  }).join('\n') + '\n';
  writePrivate(join(configDir, 'client.env'), content);
  return { kind: actor.kind, id: actor.id, role: actor.role };
}
