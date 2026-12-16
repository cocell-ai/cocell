import { spawn } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { constants } from 'node:os';
import type { Readable } from 'node:stream';
import { validName } from '../transport.ts';
import { commands, type Driver, type Project } from './driver.ts';

export function host(items: unknown): Driver {
  if (process.platform === 'win32')
    throw new Error('Connector requires POSIX process groups. Use WSL on Windows.');
  if (!Array.isArray(items) || !items.length) throw new Error('Expected projects');
  const projects = new Map<string, Project>();
  for (const item of items) {
    if (
      !validName(item?.name) ||
      projects.has(item.name) ||
      typeof item.cwd !== 'string' ||
      !item.cwd
    )
      throw new Error('Expected unique project name and cwd');
    const cwd = realpathSync(item.cwd);
    if (!statSync(cwd).isDirectory()) throw new Error('Expected a project directory');
    projects.set(item.name, { name: item.name, cwd, commands: commands(item.commands) });
  }
  return { list: async () => [...projects.values()], exec };
}

const exec: Driver['exec'] = async ({ cwd }, path, args, io) => {
  const env = { ...process.env };
  delete env.COCELL_TOKEN;
  delete env.COCELL_DEVICE_TOKEN;
  delete env.COCELL_DEVICE_TOKENS;
  delete env.COCELL_CLIENT_CERT;
  delete env.COCELL_CLIENT_KEY;
  delete env.CELLBOX_TOKEN;
  const child = spawn(path, args, { cwd, env, detached: true, stdio: 'pipe' });
  const pid = child.pid;
  function kill(signal: NodeJS.Signals) {
    if (!pid) return false;
    try {
      process.kill(-pid, signal);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH')
        console.error('Cannot signal process group');
      return false;
    }
  }
  io.signal.addEventListener(
    'abort',
    () => {
      if (kill(io.signal.reason)) setTimeout(() => kill('SIGKILL'), 2000);
    },
    { once: true },
  );
  child.stdin.on('error', () => {}).once('close', () => io.stdin.resume());
  io.stdin.pipe(child.stdin);
  const status = new Promise<number>((resolve) => {
    child.once('error', async (err: NodeJS.ErrnoException) => {
      await io.output(2, Buffer.from((err.code ?? 'Cannot start command') + '\n'));
      resolve(err.code === 'ENOENT' ? 127 : 126);
    });
    child.once('close', (code, signal) => {
      if (pid) resolve(code ?? (signal ? 128 + constants.signals[signal] : 1));
    });
  });
  async function pump(source: Readable, fd: 1 | 2) {
    for await (const chunk of source) await io.output(fd, chunk);
  }
  const [code] = await Promise.all([status, pump(child.stdout, 1), pump(child.stderr, 2)]);
  return code;
};
