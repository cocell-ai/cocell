import { randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ApiError, centerApi } from './api.ts';
import { configDir, createPrivate, deviceFile, readPrivate } from './config.ts';
import { deviceIdentity, retryableCenterError, savedRegistration } from './daemon-config.ts';
import { digest } from './management.ts';
import { loopbackHost, validName, type RemoteConnection } from './transport.ts';

type PairingOffer = { code: string; url: string; expiresIn: number; interval: number };
type PairingStatus = { state: 'pending' } | { state: 'registered'; id: string };

export async function pairConnector(
  server: Omit<RemoteConnection, 'credential'>, previewPorts?: boolean, requestedDevice?: string,
): Promise<RemoteConnection> {
  const { url } = server;
  if (readPrivate(deviceFile) !== undefined) throw Error('A device registration already exists');
  const pending = join(configDir, 'pairing-' + digest(url) + '.json');
  let newPairing = false;
  if (readPrivate(pending) === undefined) {
    try {
      createPrivate(pending, JSON.stringify({ token: randomBytes(32).toString('hex') }) + '\n');
      newPairing = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  const credential = JSON.parse(readPrivate(pending)!).token;
  if (typeof credential !== 'string' || !/^[a-f0-9]{64}$/.test(credential))
    throw Error('Invalid saved CoCell pairing state');
  const connection = { ...server, credential };

  function save(id: string) {
    if (requestedDevice && requestedDevice !== id)
      throw Error('Project configuration does not match the paired device');
    try {
      createPrivate(deviceFile, JSON.stringify({ ...server, token: credential, previewPorts }, null, 2) + '\n');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const saved = savedRegistration()?.connection;
      if (saved?.url !== url || saved.credential !== credential) throw error;
    }
    rmSync(pending, { force: true });
    console.error('Paired device ' + id);
    return connection;
  }

  // A previous claim may have committed before the connector could save the result.
  if (!newPairing) {
    try {
      return save(await deviceIdentity(connection));
    } catch (error) {
      if (!(error instanceof ApiError) || (error.status !== 401 && error.status !== 409)) throw error;
    }
  }
  const host = hostname().toLowerCase().replace(/[^a-z0-9_.-]+/g, '-').slice(0, 48);
  const offer = await centerApi<PairingOffer>({ ...connection, credential: 'pairing' }, 'device-pairings', 'POST', {
    name: validName(host) ? host : 'device', tokenHash: digest(credential), device: requestedDevice,
  });
  const httpOrigin = server.insecure && url.startsWith('ws:') ? url.replace(/^ws:/, 'http:') : undefined;
  const link = new URL(offer.url, httpOrigin);
  if (!/^[a-f0-9]{8}$/.test(offer.code) || !Number.isFinite(offer.expiresIn) || offer.expiresIn <= 0 ||
      !Number.isFinite(offer.interval) || offer.interval < 1 || link.username || link.password ||
      (link.protocol !== 'https:' &&
        !(link.protocol === 'http:' && (httpOrigin
          ? link.origin === httpOrigin
          : loopbackHost(link.hostname)))))
    throw Error('Invalid pairing response');
  console.error('Open ' + link.href + ' to approve this device.');
  console.error('Confirmation code: ' + offer.code.toUpperCase());
  const deadline = AbortSignal.timeout(Math.min(600000, offer.expiresIn * 1000));
  let interval = Math.max(1000, offer.interval * 1000);
  while (!deadline.aborted) {
    try {
      await delay(interval, undefined, { signal: deadline });
      const result = await centerApi<PairingStatus>(connection, 'device-pairings/' + offer.code + '/claim',
        'POST', undefined, deadline);
      if (result.state === 'registered' && validName(result.id)) return save(result.id);
      if (result.state !== 'pending') throw Error('Invalid pairing result');
      interval = Math.max(1000, offer.interval * 1000);
    } catch (error) {
      if (deadline.aborted || (error instanceof ApiError && error.status === 404)) break;
      if (!retryableCenterError(error)) throw error;
      interval = Math.min(interval * 2, 30000);
    }
  }
  throw Error('Device pairing expired. Run the same command to request a new link.');
}
