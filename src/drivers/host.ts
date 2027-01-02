import { spawn } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { constants, homedir } from 'node:os';
import type { Readable } from 'node:stream';
import { readHostFile, supportsHostFileReading } from '../host-files.ts';
import { validName } from '../transport.ts';
import { commands, DriverError, type Driver, type IO, type Project } from './driver.ts';

export function host(load: () => Project[], previewPorts = true, deviceCommands?: ReadonlyMap<string, string>): Driver {
  if (process.platform === 'win32')
    throw new Error('Connector requires POSIX process groups. Use WSL on Windows.');
  return {
    supportsPty: true, localFiles: true, deviceCommands, list: async () => load(), exec,
    readFile: supportsHostFileReading() ? readHostFile : undefined,
    ...(previewPorts && {
      preview: {
        ports: () => true,
        service: (_project, port, path) => ({ url: new URL('http://127.0.0.1:' + port), path }),
      },
    }),
  };
}

export function hostProjects(items: unknown) {
  if (!Array.isArray(items)) throw new Error('Expected projects');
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
    projects.set(item.name, { name: item.name, cwd, commands: commands(item.commands === undefined ? [] : item.commands) });
  }
  return [...projects.values()];
}

const exec: Driver['exec'] = async (project, path, args, io) => {
  const cwd = project?.cwd ?? homedir();
  const env = { ...process.env };
  delete env.COCELL_WEB_TOKEN;
  delete env.COCELL_INSECURE;
  delete env.COCELL_DATABASE_URL;
  delete env.COCELL_TOKEN;
  delete env.COCELL_DEVICE_TOKENS;
  delete env.COCELL_DEVICE_TOKENS_FILE;
  delete env.CELLBOX_TOKEN;
  if (io.tty) return interactive(path, args, cwd, env, io, io.tty);
  const child = spawn(path, args, { cwd, env, detached: true, stdio: 'pipe' });
  const pid = child.pid;
  cancelGroup(pid, io.signal);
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

function cancelGroup(pid: number | undefined, abort: AbortSignal) {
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
  abort.addEventListener(
    'abort',
    () => {
      if (kill(abort.reason)) setTimeout(() => kill('SIGKILL'), 2000);
    },
    { once: true },
  );
}

function interactive(
  path: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  io: IO,
  tty: NonNullable<IO['tty']>,
): Promise<number> {
  // A server or a pipe-only connector need not load the native addon.
  let pty: typeof import('node-pty');
  try {
    pty = createRequire(import.meta.url)('node-pty');
  } catch {
    throw new DriverError('Host PTY unavailable. Install or rebuild node-pty on the Connector host.');
  }
  const term = pty.spawn(path, args, {
    cwd,
    env,
    cols: tty.cols,
    rows: tty.rows,
    name: 'xterm-256color',
    encoding: null,
  });
  cancelGroup(term.pid, io.signal);
  return new Promise((resolve) => {
    let exited = false;
    tty.onResize(({ cols, rows }) => {
      if (!exited) term.resize(cols, rows);
    });
    io.stdin.on('data', (chunk: Buffer) => {
      if (!exited) term.write(chunk);
    });
    io.stdin.once('end', () => {
      if (!exited) term.write('\x04');
    });
    term.onData((data) => {
      term.pause();
      // With encoding:null node-pty emits buffers, including non-UTF8 bytes.
      void io.output(1, Buffer.isBuffer(data) ? data : Buffer.from(data)).then(() => {
        if (!exited) term.resume();
      });
    });
    term.onExit(({ exitCode, signal }) => {
      exited = true;
      resolve(signal ? 128 + signal : exitCode);
    });
  });
}
