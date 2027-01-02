import { clientSettings } from './config.ts';
import { WebSocket } from 'ws';
import { connect as connectSocket } from 'node:net';
import { PassThrough } from 'node:stream';
import { deviceExecTarget, dial, validExecTarget, validName, forward } from './transport.ts';

// Select one complete credential set. Never mix saved credentials with a URL override.
export function loadClientConfig() {
  const keys = [
    'COCELL_URL',
    'COCELL_INSECURE',
    'COCELL_WEB_TOKEN',
    'COCELL_DEVICE_TOKEN',
    'COCELL_CLIENT_CERT',
    'COCELL_CLIENT_KEY',
  ];
  if (keys.some((key) => process.env[key] !== undefined)) return;
  const values = clientSettings();
  if (!values) return;
  for (const key of keys) {
    if (values[key] !== undefined) process.env[key] = values[key];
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

function execSocket(target: string, command: string, socketPath?: string) {
  const [device, project, extra] = target.split('/');
  if (extra !== undefined || !validName(device) || !validExecTarget(project) || !validName(command))
    throw new Error('Expected DEVICE/PROJECT and a command name');
  const path = '/v1/exec/' + target + '/' + command;
  if (socketPath !== undefined) {
    if (!socketPath) throw new Error('Expected a daemon socket path');
    const socket = new WebSocket('ws://localhost' + path, {
      createConnection: () => connectSocket({ path: socketPath }),
      handshakeTimeout: 8000,
      perMessageDeflate: false,
      maxPayload: 16 << 20,
    });
    socket.on('error', (error) => console.error('Local Connector: ' + error.message));
    return socket;
  }
  loadClientConfig();
  return dial(path);
}

function exitCode(data: Buffer) {
  const code = data.toString();
  return /^\d{1,3}$/.test(code) && Number(code) <= 255 ? Number(code) : undefined;
}

export function openExec(target: string, command: string, args: string[], signal?: AbortSignal, socketPath?: string) {
  signal?.throwIfAborted();
  const socket = execSocket(target, command, socketPath);
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const close = () => socket.terminate();
  signal?.addEventListener('abort', close, { once: true });
  const done = (async () => {
    try {
      if ((await firstMessage(socket)) !== 'ready') throw new Error('Invalid connection response');
      return await new Promise<number>((resolve, reject) => {
        socket.once('close', (_, reason) =>
          reject(signal?.reason ?? new Error(reason.toString() || 'Connection lost')),
        );
        socket.on('message', (data: Buffer, binary) => {
          if (!binary) {
            const code = exitCode(data);
            if (code === undefined) reject(new Error('Invalid exit status'));
            else resolve(code);
            return;
          }
          const output = data[0] === 1 ? stdout : data[0] === 2 ? stderr : undefined;
          if (!output) return reject(new Error('Invalid output stream'));
          if (!output.write(data.subarray(1))) {
            socket.pause();
            output.once('drain', () => socket.resume());
          }
        });
        socket.send(JSON.stringify(args));
        forward(stdin, socket);
      });
    } finally {
      signal?.removeEventListener('abort', close);
      stdin.destroy();
      stdout.end();
      stderr.end();
      close();
    }
  })();
  return { stdin, stdout, stderr, done, close };
}

export function openDeviceExec(device: string, command: string, args: string[], signal?: AbortSignal, socketPath?: string) {
  return openExec(device + '/' + deviceExecTarget, command, args, signal, socketPath);
}

export async function exec(target: string, command: string, args: string[], tty = false, socketPath?: string) {
  if (tty && (!process.stdin.isTTY || !process.stdout.isTTY))
    throw new Error('-it requires a terminal for both stdin and stdout');
  const socket = execSocket(target, command, socketPath);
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
          const code = exitCode(data);
          if (code === undefined) reject(new Error('Invalid exit status'));
          else resolve(code);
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
