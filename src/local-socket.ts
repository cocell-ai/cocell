import { lstatSync, mkdirSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { runDir } from './config.ts';

export function statPath(path: string) {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

export function localSocketPath(create = false) {
  if (!isAbsolute(runDir)) throw Error('The Local Connector runtime directory must be absolute');
  if (create) mkdirSync(runDir, { recursive: true, mode: 0o700 });
  const dir = statPath(runDir);
  if (!dir) throw Error('Local Connector is offline. Start cocell connector.');
  if (!dir.isDirectory() || dir.uid !== process.getuid?.() || (dir.mode & 0o777) !== 0o700)
    throw Error('Use an owner-only Local Connector runtime directory (0700)');
  return join(runDir, 'connector.sock');
}

export function localClientSocket() {
  const path = localSocketPath();
  const socket = statPath(path);
  if (!socket) throw Error('Local Connector is offline. Start cocell connector.');
  if (!socket.isSocket() || socket.uid !== process.getuid?.() || (socket.mode & 0o777) !== 0o600)
    throw Error('Refusing an untrusted Local Connector socket: ' + path);
  return path;
}
