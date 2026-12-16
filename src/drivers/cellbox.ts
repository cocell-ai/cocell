import WebSocket from 'ws';
import { validName, validToken } from '../transport.ts';
import { DriverError, commands, type Driver, type IO } from './driver.ts';

const protocol = 'v5.channel.k8s.io';

export function cellbox(items: unknown, projects: unknown = []): Driver {
  const paths = commands(items);
  if (!Array.isArray(projects)) throw new Error('Expected Cellbox projects');
  const overrides = new Map<string, Map<string, string>>();
  for (const project of projects) {
    if (!validName(project?.name) || overrides.has(project.name))
      throw new Error('Expected unique Box IDs for project command overrides');
    overrides.set(project.name, commands(project.commands));
  }
  const { CELLBOX_URL, CELLBOX_CLIENT_ID, CELLBOX_TOKEN } = process.env;
  if (!CELLBOX_URL || !validToken(CELLBOX_CLIENT_ID))
    throw new Error('Set CELLBOX_URL and CELLBOX_CLIENT_ID');
  if (!URL.canParse(CELLBOX_URL)) throw new Error('Invalid CELLBOX_URL');
  const base = new URL(CELLBOX_URL);
  if (
    !['http:', 'https:'].includes(base.protocol) ||
    base.username ||
    base.password ||
    base.search ||
    base.hash
  )
    throw new Error('Expected an HTTP(S) Cellbox URL without credentials, query or fragment');
  base.pathname = base.pathname.replace(/\/$/, '') + '/v1/boxes';
  const headers: Record<string, string> = { 'X-Cellbox-Client-ID': CELLBOX_CLIENT_ID };
  if (CELLBOX_TOKEN !== undefined) {
    if (!validToken(CELLBOX_TOKEN)) throw new Error('Invalid CELLBOX_TOKEN');
    if (base.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(base.hostname))
      throw new Error('Use HTTPS for remote Cellbox bearer authentication');
    headers.Authorization = 'Bearer ' + CELLBOX_TOKEN;
  }
  return {
    async list() {
      const response = await fetch(base + '?phase=running', {
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(12000),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new DriverError('Cellbox discovery HTTP ' + response.status);
      }
      const boxes = await response.json();
      if (!Array.isArray(boxes)) throw new Error('Invalid Cellbox inventory');
      return boxes
        .filter((b) => b?.phase === 'running' && !b.operationId)
        .map((box) => {
          const { id, workspace, generation } = box;
          if (
            !validName(id) ||
            typeof workspace !== 'string' ||
            !workspace ||
            !Number.isSafeInteger(generation) ||
            generation < 1
          )
            throw new Error('Invalid running Box');
          return { name: id, cwd: workspace, commands: overrides.get(id) ?? paths, generation };
        });
    },
    async exec(project, path, args, io) {
      if (!project.generation) throw new Error('Missing Box generation');
      const url = new URL(base);
      url.protocol = base.protocol === 'https:' ? 'wss:' : 'ws:';
      url.pathname += '/' + project.name + '/execs/stream';
      url.searchParams.set('expectedGeneration', String(project.generation));
      for (const key of ['stdin', 'stdout', 'stderr']) url.searchParams.set(key, 'true');
      for (const arg of [path, ...args]) url.searchParams.append('command', arg);
      const socket = new WebSocket(url, protocol, {
        headers,
        handshakeTimeout: 8000,
        perMessageDeflate: false,
        maxPayload: 1 << 20,
      });
      return stream(socket, io);
    },
  };
}

function exitCode(data: Buffer) {
  const status = JSON.parse(data.toString());
  if (status?.status === 'Success') return 0;
  if (status?.status === 'Failure' && status.reason === 'NonZeroExitCode') {
    const cause = status.details?.causes?.find((c: { reason: string }) => c.reason === 'ExitCode');
    if (
      typeof cause?.message === 'string' &&
      /^\d{1,3}$/.test(cause.message) &&
      Number(cause.message) <= 255
    )
      return Number(cause.message);
  }
  throw new Error('Invalid or failed RemoteCommand status');
}

function stream(socket: WebSocket, io: IO): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    let finished = false;
    function fail(message: string) {
      if (finished) return;
      finished = true;
      socket.terminate();
      reject(new DriverError(message));
    }
    io.signal.addEventListener(
      'abort',
      () => fail('Cellbox stream cancelled. Remote signal delivery unavailable'),
      { once: true },
    );
    socket.on('error', () => fail('Cellbox connection failed. Outcome unknown'));
    socket.on('unexpected-response', (_, response) => {
      response.destroy();
      fail('Cellbox exec upgrade rejected (HTTP ' + response.statusCode + ')');
    });
    socket.on('close', () => fail('Cellbox closed without exit status. Outcome unknown'));
    socket.once('open', () => {
      if (socket.protocol !== protocol) return fail('Cellbox requires RemoteCommand v5');
      let alive = true;
      socket.on('pong', () => {
        alive = true;
      });
      const timer = setInterval(() => {
        if (socket.readyState !== WebSocket.OPEN) return;
        if (!alive) return fail('Cellbox heartbeat lost. Outcome unknown');
        alive = false;
        socket.ping();
      }, 15000);
      socket.once('close', () => clearInterval(timer));
      sendInput(socket, io).catch(() => fail('Cellbox stdin failed'));
    });
    socket.on('message', (data: Buffer, binary) => {
      if (finished) return;
      if (!binary) return fail('Expected binary RemoteCommand frame');
      const fd = data[0];
      if (fd === 1 || fd === 2) {
        socket.pause();
        io.output(fd, data.subarray(1)).then(
          () => socket.resume(),
          () => fail('Output failed'),
        );
      } else if (fd === 3) {
        let code;
        try {
          code = exitCode(data.subarray(1));
        } catch {
          return fail('Cellbox execution failed or returned invalid status');
        }
        finished = true;
        socket.close();
        resolve(code);
      } else fail('Unexpected RemoteCommand channel');
    });
  });
}

async function sendInput(socket: WebSocket, io: IO) {
  function send(data: Buffer) {
    return new Promise<void>((resolve, reject) =>
      socket.send(data, (err) => (err ? reject(err) : resolve())),
    );
  }
  for await (const chunk of io.stdin) {
    for (let i = 0; i < chunk.length; i += 65536) {
      if (socket.readyState !== WebSocket.OPEN) return;
      await send(Buffer.concat([Buffer.from([0]), chunk.subarray(i, i + 65536)]));
    }
  }
  if (socket.readyState === WebSocket.OPEN) await send(Buffer.from([255, 0]));
}
