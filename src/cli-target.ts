import { loadClientConfig } from './client.ts';
import { savedLocalDevice } from './config.ts';
import { connectionUrl, validName } from './transport.ts';

export function cliTarget(target: string) {
  const parts = target.split('/');
  if (parts.length !== 2 || !parts.every(validName)) throw Error('Expected DEVICE/PROJECT');
  if (parts[0] !== 'local') return target;

  const saved = savedLocalDevice();
  if (!saved) throw Error('No local Host Connector registered. Run cocell connect on this machine.');
  if (!validName(saved.device) || typeof saved.url !== 'string')
    throw Error('Invalid saved Host Connector identity');
  loadClientConfig();
  if (connectionUrl('/').origin !== connectionUrl('/', saved.url).origin)
    throw Error('The local Host Connector is registered with a different CoCell Server');
  return saved.device + '/' + parts[1];
}
