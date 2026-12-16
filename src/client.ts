import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseEnv } from 'node:util';
import type { WebSocket } from 'ws';
import { dial, validName, forward } from './transport.ts';

// Select one complete credential set. Never mix saved credentials with a URL override.
function loadClientConfig() {
  const keys = ['COCELL_URL', 'COCELL_TOKEN', 'COCELL_CLIENT_CERT', 'COCELL_CLIENT_KEY'];
  if (keys.some((key) => process.env[key] !== undefined)) return;
  const file = join(
    process.env.XDG_CONFIG_HOME || join(homedir(), '.config'),
    'cocell',
    'client.env',
  );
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
      throw new Error('Use a private, owner-only client file (chmod 600): ' + file);
    const values = parseEnv(readFileSync(fd, 'utf8'));
    if (!values.COCELL_URL || !values.COCELL_TOKEN)
      throw new Error('Expected COCELL_URL and COCELL_TOKEN in ' + file);
    for (const key of keys) {
      if (values[key] !== undefined) process.env[key] = values[key];
    }
  } finally {
    closeSync(fd);
  }
}

function firstMessage(socket: WebSocket): Promise<string> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => socket.terminate(), 15000);
    socket.once('message', (raw) => {
      clearTimeout(timeout);
      resolve(raw.toString());
    });
    socket.once('close', () => clearTimeout(timeout));
    socket.once('close', (code, reason) =>
      reject(new Error(reason.toString() || 'Connection closed ' + code)),
    );
  });
}

export async function list() {
  loadClientConfig();
  const socket = dial('/list');
  try {
    console.log(await firstMessage(socket));
  } finally {
    socket.close();
  }
}

export async function exec(target: string, command: string, args: string[], tty = false) {
  if (tty && (!process.stdin.isTTY || !process.stdout.isTTY))
    throw new Error('-it requires a terminal for both stdin and stdout');
  const parts = target.split('/');
  if (parts.length !== 2 || !parts.every(validName) || !validName(command))
    throw new Error('Expected DEVICE/PROJECT and a command name');
  loadClientConfig();
  const socket = dial('/open/' + target + '/' + command);
  const wasRaw = process.stdin.isRaw;
  const size = () => ({ cols: process.stdout.columns || 80, rows: process.stdout.rows || 24 });
  function resize() {
    if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(size()));
  }
  let deadline: NodeJS.Timeout | undefined;
  function cancel(signal: NodeJS.Signals) {
    if (deadline) return socket.terminate();
    socket.send(signal);
    deadline = setTimeout(() => socket.terminate(), 3000);
  }
  try {
    if ((await firstMessage(socket)) !== 'ready') throw new Error('Invalid connection response');
    process.on('SIGINT', cancel);
    process.on('SIGTERM', cancel);
    process.exitCode = await new Promise<number>((resolve, reject) => {
      function outputError(error: NodeJS.ErrnoException) {
        if (error.code === 'EPIPE') resolve(141);
        else reject(error);
        socket.terminate();
      }
      process.stdout.on('error', outputError);
      process.stderr.on('error', outputError);
      socket.once('close', (_, reason) =>
        reject(new Error(reason.toString() || 'Connection lost')),
      );
      socket.on('message', (data: Buffer, binary) => {
        if (!binary) {
          const code = data.toString();
          if (/^\d{1,3}$/.test(code) && Number(code) <= 255) resolve(Number(code));
          else reject(new Error('Invalid exit status'));
          return;
        }
        if (data[0] !== 1 && data[0] !== 2) return reject(new Error('Invalid output stream'));
        const output = data[0] === 1 ? process.stdout : process.stderr;
        if (!output.write(data.subarray(1))) {
          socket.pause();
          output.once('drain', () => socket.resume());
        }
      });
      if (tty) {
        process.stdin.setRawMode(true);
        process.stdout.on('resize', resize);
      }
      socket.send(JSON.stringify(tty ? { args, tty: size() } : args));
      forward(process.stdin, socket);
    });
  } finally {
    if (tty) {
      process.stdout.off('resize', resize);
      process.stdin.setRawMode(wasRaw);
    }
    clearTimeout(deadline);
    process.off('SIGINT', cancel);
    process.off('SIGTERM', cancel);
    socket.close();
  }
}
