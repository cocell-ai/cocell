#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { deviceFile } from './config.ts';
import { savedRegistration, serverOrigin } from './daemon-config.ts';
import { backgroundDaemon, createPrivate } from './device.ts';
import { startDaemon } from './daemon-entry.ts';
import { connectionOptions, validName, validToken } from './transport.ts';

async function main() {
  const { values } = parseArgs({ options: {
    device: { type: 'string' }, server: { type: 'string' }, token: { type: 'string' },
    background: { type: 'boolean' }, help: { type: 'boolean' },
  } });
  if (values.help) {
    console.log('cocelld [--device NAME] [--server URL] [--token -] [--background]');
    return;
  }
  const device = values.device;
  if (device !== undefined && !validName(device)) throw Error('Expected a CoCell device name');
  const server = values.server === undefined ? undefined : serverOrigin(values.server);
  let registration = savedRegistration();
  if (values.token !== undefined) {
    if (values.token !== '-' || !server || !device) throw Error('Use --device NAME --server URL --token -');
    const credential = readFileSync(0, 'utf8').trim();
    if (!validToken(credential)) throw Error('Expected a valid Connector token');
    const { COCELL_CLIENT_CERT: cert, COCELL_CLIENT_KEY: key } = process.env;
    const connection = { url: server, credential, cert: cert && resolve(cert), key: key && resolve(key) };
    connectionOptions('/', connection);
    if (values.background && registration) throw Error('Refusing to overwrite saved Connector registration');
    registration = { device, connection, previewPorts: true };
    if (values.background) {
      return backgroundDaemon([], () => {
        createPrivate(deviceFile, JSON.stringify({ device, url: server, token: credential, cert: connection.cert, key: connection.key }, null, 2) + '\n');
        return true;
      });
    }
  }
  if (values.background) {
    if (registration && ((device && device !== registration.device) || (server && server !== registration.connection.url)))
      throw Error('Daemon device and Server must match the saved Connector registration');
    return backgroundDaemon([
      ...(device ? ['--device', device] : []), ...(server ? ['--server', server] : []),
    ], () => false);
  }
  // Daemon credentials are held in explicit connections, never in project process environments.
  delete process.env.COCELL_WEB_TOKEN;
  delete process.env.COCELL_DEVICE_TOKEN;
  delete process.env.COCELL_CLIENT_CERT;
  delete process.env.COCELL_CLIENT_KEY;
  return startDaemon({ device, server, registration });
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
