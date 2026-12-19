import { join } from 'node:path';
import { centerApi, type ClientIdentity } from './api.ts';
import { clientSettings, configDir, deviceFile, readPrivate, writePrivate } from './config.ts';
import { Problem } from './management.ts';
import { connectionUrl, validName, validToken, type RemoteConnection } from './transport.ts';

export function serverOrigin(url: string) {
  const input = new URL(url);
  if (input.origin !== url.replace(/\/$/, '')) throw Error('Expected a CoCell Server origin');
  return connectionUrl('/', url).origin;
}

export function remoteActor(server?: string): RemoteConnection | undefined {
  const client = clientSettings();
  if (!client?.COCELL_URL) return;
  const url = serverOrigin(client.COCELL_URL);
  if (server && url !== server) throw new Problem(409, 'Remote login does not match the configured Server');
  const credential = client.COCELL_DEVICE_TOKEN ?? client.COCELL_WEB_TOKEN;
  if (!validToken(credential)) throw new Problem(401, 'Invalid remote login');
  return { url, credential, cert: client.COCELL_CLIENT_CERT, key: client.COCELL_CLIENT_KEY };
}

export function savedRegistration() {
  const raw = readPrivate(deviceFile);
  if (raw === undefined) return;
  const config = JSON.parse(raw);
  if (!validName(config?.device) || !validToken(config.token) || typeof config.url !== 'string')
    throw Error('Invalid Connector registration settings');
  const connection: RemoteConnection = {
    url: serverOrigin(config.url), credential: config.token, cert: config.cert, key: config.key,
  };
  return { device: config.device, connection, previewPorts: config.previewPorts !== false };
}

export async function loginRemote(data: Record<string, unknown>, server?: string) {
  if (typeof data.url !== 'string' || !validToken(data.credential) ||
      (data.cert !== undefined && typeof data.cert !== 'string') ||
      (data.key !== undefined && typeof data.key !== 'string'))
    throw new Problem(400, 'Expected Server URL and token');
  let url;
  try {
    url = serverOrigin(data.url);
  } catch {
    throw new Problem(400, 'Expected a CoCell Server origin');
  }
  if (server && server !== url) throw new Problem(409, 'Remote login does not match the configured Server');
  const { credential, cert, key } = data;
  const actor = await centerApi<ClientIdentity>({ url, credential, cert, key }, 'me');
  if (actor.kind !== 'web' && (actor.kind !== 'device' || !validName(actor.id)))
    throw new Problem(502, 'Invalid login response');
  const config: Record<string, string> = { COCELL_URL: url };
  config[actor.kind === 'web' ? 'COCELL_WEB_TOKEN' : 'COCELL_DEVICE_TOKEN'] = credential;
  if (actor.kind === 'device') config.COCELL_DEVICE_ID = actor.id;
  if (cert) config.COCELL_CLIENT_CERT = cert;
  if (key) config.COCELL_CLIENT_KEY = key;
  const content = Object.entries(config).map(([name, value]) => {
    if (/[\r\n']/.test(value)) throw new Problem(400, 'Unsupported quote or newline in login setting');
    return name + "='" + value + "'";
  }).join('\n') + '\n';
  writePrivate(join(configDir, 'client.env'), content);
  return { kind: actor.kind, id: actor.id, role: actor.role };
}
