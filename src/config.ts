import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  linkSync,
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

const legacyDir = process.env.XDG_CONFIG_HOME && join(process.env.XDG_CONFIG_HOME, 'cocell');
const home = join(homedir(), '.cocell');
export const systemConfigDir = process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
export const configDir = legacyDir || join(home, 'config');
export const runDir = legacyDir || join(home, 'run');
export const lifecycleDir = process.env.COCELL_PROJECT_DIR ?? (legacyDir ? join(legacyDir, 'lifecycle') : join(home, 'data'));
export const workspacesDir = process.env.COCELL_WORKSPACES_DIR ??
  (legacyDir || process.env.COCELL_PROJECT_DIR ? join(lifecycleDir, 'workspaces') : join(home, 'workspaces'));
export const deviceFile = join(configDir, 'device.json');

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

export function createPrivate(file: string, contents: string) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + '.' + randomUUID();
  try {
    writeFileSync(temp, contents, { flag: 'wx', mode: 0o600, flush: true });
    linkSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}
