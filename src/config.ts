import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { parseEnv } from 'node:util';

export const configDir = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'cocell');
export const deviceFile = join(configDir, 'device.json');
const localDeviceFile = join(configDir, 'local-device.json');

export function readPrivate(file: string) {
  let fd;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw new Error('Cannot open ' + file);
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || (process.getuid && stat.uid !== process.getuid()) || stat.mode & 0o077)
      throw new Error('Use a private, owner-only file (chmod 600): ' + file);
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

export function clientSettings() {
  const file = join(configDir, 'client.env');
  const contents = readPrivate(file);
  if (contents === undefined) return;
  const values = parseEnv(contents);
  if (!values.COCELL_URL || (!values.COCELL_WEB_TOKEN && !values.COCELL_DEVICE_TOKEN))
    throw new Error('Expected COCELL_URL and COCELL_WEB_TOKEN or COCELL_DEVICE_TOKEN in ' + file);
  return values;
}

export function savedLocalDevice({ legacy = true } = {}) {
  const contents = readPrivate(localDeviceFile) ?? (legacy ? readPrivate(deviceFile) : undefined);
  if (contents !== undefined) {
    try {
      const { device, url } = JSON.parse(contents);
      return { device, url };
    } catch {
      throw Error('Invalid saved Host Connector identity');
    }
  }
}

export function writePrivate(file: string, contents: string) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + '.' + randomUUID();
  try {
    writeFileSync(temp, contents, {
      flag: 'wx',
      mode: 0o600,
      flush: true,
    });
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}

export function saveLocalDevice(device: string, url: string) {
  writePrivate(localDeviceFile, JSON.stringify({ device, url }) + '\n');
}
