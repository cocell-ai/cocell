import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { createPrivate, deviceFile } from './config.ts';
import { deviceIdentity, savedRegistration, serverOrigin } from './daemon-config.ts';
import { backgroundConnector } from './device.ts';
import { connect } from './connector.ts';
import { startDaemon } from './daemon-entry.ts';
import { validToken } from './transport.ts';
import { pairConnector } from './pair-connector.ts';

export async function connector(args: string[]) {
  const { values } = parseArgs({ args, allowNegative: true, options: {
    server: { type: 'string' }, token: { type: 'string' },
    pair: { type: 'boolean' }, background: { type: 'boolean' },
    config: { type: 'string' }, 'preview-ports': { type: 'boolean' },
  } });
  if (values.config !== undefined) {
    if (values.server !== undefined || values.token !== undefined || values.pair !== undefined ||
        values.background !== undefined || values['preview-ports'] !== undefined)
      throw Error('--config cannot be combined with registration or background options');
    return connect(values.config);
  }
  const server = values.server === undefined ? undefined : serverOrigin(values.server);
  let registration = savedRegistration();
  if (values.pair) {
    if (!server || values.token !== undefined || registration)
      throw Error('Use --server URL --pair for a new device registration');
    const { COCELL_CLIENT_CERT: cert, COCELL_CLIENT_KEY: key } = process.env;
    registration = { connection: await pairConnector(server, cert && resolve(cert), key && resolve(key), values['preview-ports']), previewPorts: values['preview-ports'] !== false };
    if (values.background) return backgroundConnector([], () => true);
  }
  if (values.token !== undefined) {
    if (values.token !== '-' || !server) throw Error('Use --server URL --token -');
    const credential = readFileSync(0, 'utf8').trim();
    if (!validToken(credential)) throw Error('Expected a valid Connector token');
    const { COCELL_CLIENT_CERT: cert, COCELL_CLIENT_KEY: key } = process.env;
    const connection = { url: server, credential, cert: cert && resolve(cert), key: key && resolve(key) };
    if (values.background && registration) throw Error('Refusing to overwrite saved Connector registration');
    await deviceIdentity(connection);
    registration = { connection, previewPorts: values['preview-ports'] !== false };
    if (values.background) {
      return backgroundConnector([], () => {
        createPrivate(deviceFile, JSON.stringify({ url: server, token: credential, cert: connection.cert, key: connection.key, previewPorts: registration?.previewPorts }, null, 2) + '\n');
        return true;
      });
    }
  }
  if (values.background) {
    if (registration && server && server !== registration.connection.url)
      throw Error('Server must match the saved Connector registration');
    const launch = server ? ['--server', server] : [];
    if (values['preview-ports'] !== undefined)
      launch.push(values['preview-ports'] ? '--preview-ports' : '--no-preview-ports');
    return backgroundConnector(launch, () => false);
  }
  // Daemon credentials are held in explicit connections, never in project process environments.
  delete process.env.COCELL_WEB_TOKEN;
  delete process.env.COCELL_DEVICE_TOKEN;
  delete process.env.COCELL_CLIENT_CERT;
  delete process.env.COCELL_CLIENT_KEY;
  return startDaemon({ server, registration, previewPorts: values['preview-ports'] });
}
