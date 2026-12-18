import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseEnv } from 'node:util';

export const configDir = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'cocell');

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
