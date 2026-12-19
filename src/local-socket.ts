import { lstatSync, mkdirSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { configDir } from './config.ts';

export function statPath(path: string) {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

export function localSocketPath(create = false) {
  if (!isAbsolute(configDir)) throw Error('The Local Connector config directory must be absolute');
  if (create) mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const dir = statPath(configDir);
  if (!dir) throw Error('Local daemon is offline. Start cocelld.');
  if (!dir.isDirectory() || dir.uid !== process.getuid?.() || (dir.mode & 0o777) !== 0o700)
    throw Error('Use an owner-only Local Connector config directory (0700)');
  return join(configDir, 'connector.sock');
}

export function localClientSocket() {
  const path = localSocketPath();
  const socket = statPath(path);
  if (!socket) throw Error('Local daemon is offline. Start cocelld.');
  if (!socket.isSocket() || socket.uid !== process.getuid?.() || (socket.mode & 0o777) !== 0o600)
    throw Error('Refusing an untrusted Local Connector socket: ' + path);
  return path;
}
