#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { createPrivate, deviceFile } from './config.ts';
import { deviceIdentity, savedRegistration, serverOrigin } from './daemon-config.ts';
import { backgroundDaemon } from './device.ts';
import { startDaemon } from './daemon-entry.ts';
import { validToken } from './transport.ts';
import { pairConnector } from './pair-connector.ts';

async function main() {
  const { values } = parseArgs({ options: {
    server: { type: 'string' }, token: { type: 'string' },
    pair: { type: 'boolean' }, background: { type: 'boolean' }, help: { type: 'boolean' },
  } });
  if (values.help) {
    console.log('cocelld [--server URL] [--pair | --token -] [--background]');
    console.log('Configure shared executables in device-commands.json next to device.json (array of { name, path }).');
    return;
  }
  const server = values.server === undefined ? undefined : serverOrigin(values.server);
  let registration = savedRegistration();
  if (values.pair) {
    if (!server || values.token !== undefined || registration)
      throw Error('Use --server URL --pair for a new device registration');
    const { COCELL_CLIENT_CERT: cert, COCELL_CLIENT_KEY: key } = process.env;
    registration = { connection: await pairConnector(server, cert && resolve(cert), key && resolve(key)), previewPorts: true };
    if (values.background) return backgroundDaemon([], () => true);
  }
  if (values.token !== undefined) {
    if (values.token !== '-' || !server) throw Error('Use --server URL --token -');
    const credential = readFileSync(0, 'utf8').trim();
    if (!validToken(credential)) throw Error('Expected a valid Connector token');
    const { COCELL_CLIENT_CERT: cert, COCELL_CLIENT_KEY: key } = process.env;
    const connection = { url: server, credential, cert: cert && resolve(cert), key: key && resolve(key) };
    if (values.background && registration) throw Error('Refusing to overwrite saved Connector registration');
    await deviceIdentity(connection);
    registration = { connection, previewPorts: true };
    if (values.background) {
      return backgroundDaemon([], () => {
        createPrivate(deviceFile, JSON.stringify({ url: server, token: credential, cert: connection.cert, key: connection.key }, null, 2) + '\n');
        return true;
      });
    }
  }
  if (values.background) {
    if (registration && server && server !== registration.connection.url)
      throw Error('Server must match the saved Connector registration');
    return backgroundDaemon(server ? ['--server', server] : [], () => false);
  }
  // Daemon credentials are held in explicit connections, never in project process environments.
  delete process.env.COCELL_WEB_TOKEN;
  delete process.env.COCELL_DEVICE_TOKEN;
  delete process.env.COCELL_CLIENT_CERT;
  delete process.env.COCELL_CLIENT_KEY;
  return startDaemon({ server, registration });
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
