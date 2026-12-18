import { randomUUID } from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';
import { createServer, type ServerResponse } from 'node:http';
import { database, type Identity, type Store } from './store.ts';
import { authorization, management, Problem, reply, scope } from './management.ts';
import { token, validName } from './transport.ts';

interface Project {
  cwd: string;
  commands: string[];
  internal?: boolean;
}

interface Device {
  socket: WebSocket;
  projects: Map<string, Project>;
  clients: Set<WebSocket>;
}

function parseProjects(raw: string) {
  let items;
  try {
    items = JSON.parse(raw);
  } catch {
    return;
  }
  if (!Array.isArray(items)) return;
  const projects = new Map<string, Project>();
  for (const item of items) {
    if (
      !validName(item?.name) ||
      projects.has(item.name) ||
      typeof item.cwd !== 'string' ||
      !item.cwd ||
      !Array.isArray(item.commands) ||
      !item.commands.every(validName) ||
      new Set(item.commands).size !== item.commands.length
    )
      return;
    const l = item.lifecycle;
    if (
      l !== undefined &&
      (!l ||
        !['active', 'completed', 'archived', 'pending', 'failed'].includes(l.status) ||
        typeof l.managed !== 'boolean' ||
        !(l.completedAt === null || Number.isSafeInteger(l.completedAt)) ||
        (l.sandbox && (!validName(l.sandbox.box) || !validName(l.sandbox.volumeId))))
    )
      return;
    projects.set(item.name, {
      cwd: item.cwd,
      commands: item.commands,
      internal: item.internal === true || undefined,
      ...(l && {
        lifecycle: {
          status: l.status,
          managed: l.managed,
          completedAt: l.completedAt,
          sandbox: l.sandbox && { box: l.sandbox.box, volumeId: l.sandbox.volumeId, remote: true },
        },
      }),
    });
  }
  return projects;
}

type Pending = { device: Device; attach(socket: WebSocket): void };
export async function serve() {
  const web = token('COCELL_WEB_TOKEN');
  if (web.length < 16) throw Error('COCELL_WEB_TOKEN must be at least 16 characters');
  const url = process.env.COCELL_DATABASE_URL;
  if (!url) throw Error('Set COCELL_DATABASE_URL');
  const store = database(url);
  try {
    await store.check();
  } catch {
    await store.close();
    throw Error('PostgreSQL unavailable or missing CoCell schema');
  }
  return listen(store, web, Number(process.env.COCELL_PORT ?? 7310));
}

export function listen(store: Store, web: string, port: number) {
  const authenticate = authorization(store, web);
  const devices = new Map<string, Device>();
  const registering = new Set<string>();
  const waiting = new Map<string, Pending>();
  const server = new WebSocketServer({ noServer: true, maxPayload: 16 << 20 });
  const identities = new WeakMap<WebSocket, Identity>();
  const connectors = new WeakSet<WebSocket>();
  const alive = new WeakSet<WebSocket>();
  // A role or credential change must also invalidate handshakes already in flight.
  let generation = 0;
  let writing = false;
  function guard(version: number) {
    if (version !== generation || writing)
      throw new Problem(409, 'Device credentials changing, retry');
  }
  const http = createServer({ requestTimeout: 15000, headersTimeout: 10000 }, async (req, res) => {
    try {
      const version = generation;
      const actor = await authenticate(req);
      guard(version);
      const result = await management(req, res, store, actor, {
        online: (id) => devices.has(id),
        async change(id, change) {
          guard(version);
          writing = true;
          try {
            const row = await store.change(id, change);
            if (row && change.action !== 'create') {
              for (const socket of server.clients) {
                if (identities.get(socket)?.id !== id) continue;
                if (change.action === 'update' && connectors.has(socket)) continue;
                socket.terminate();
              }
            }
            return row;
          } finally {
            generation++;
            writing = false;
          }
        },
        project(id, name, action, response) {
          guard(version);
          return lifecycle(id, name, action, response);
        },
      });
      reply(res, 200, result);
    } catch (error) {
      if (error instanceof Problem) reply(res, error.status, { error: error.message });
      else reply(res, 503, { error: 'Management service unavailable' });
    }
  });
  http.on('upgrade', async (req, stream, head) => {
    const timer = setTimeout(() => stream.destroy(), 8000);
    stream.on('error', () => stream.destroy());
    try {
      const version = generation;
      // Preserve /open for connectors with an older CLI.
      if (req.url?.startsWith('/v1/exec/')) req.url = '/open/' + req.url.slice('/v1/exec/'.length);
      const parts = req.url!.slice(1).split('/');
      const [route, id] = parts;
      const connector =
        (route === 'register' && parts.length === 2) || (route === 'attach' && parts.length === 3);
      const cli =
        (route === 'open' && parts.length === 4) || (route === 'list' && parts.length === 1);
      if (!req.url?.startsWith('/') || (!cli && !connector) || !parts.every(validName))
        throw new Problem(404, 'Invalid route');
      const actor = await authenticate(req);
      guard(version);
      if ((connector && actor.id !== id) || (!connector && id && scope(actor) && actor.id !== id))
        throw new Problem(403, 'Outside device scope');
      if (stream.destroyed) return;
      server.handleUpgrade(req, stream, head, (socket) => {
        identities.set(socket, actor);
        if (connector) connectors.add(socket);
        server.emit('connection', socket, req);
      });
    } catch (error) {
      const status = error instanceof Problem ? error.status : 503;
      stream.end(`HTTP/1.1 ${status} Rejected\r\nConnection: close\r\n\r\n`);
    } finally {
      clearTimeout(timer);
    }
  });

  // Reuse the Connector's internal lifecycle command, keeping filesystem work off the server.
  function lifecycle(id: string, name: string, action: string, res: ServerResponse) {
    const device = devices.get(id);
    if (!device) throw new Problem(409, 'Device offline');
    const controlSocket = device.socket;
    const project = 'cocell-projects';
    const control = device.projects.get(project);
    if (!control?.internal || !control.commands.includes('project'))
      throw new Problem(409, 'Lifecycle unavailable');
    if (name === project) throw new Problem(400, 'Reserved project');
    return new Promise((resolve, reject) => {
      let channel: WebSocket | undefined;
      let body = '';
      const ticket = randomUUID();
      const timer = setTimeout(
        () => finish(new Problem(504, 'Project operation timed out, inspect before retrying')),
        15000,
      );
      function disconnected() {
        finish(new Problem(502, 'Connection closed, inspect project state'));
      }
      function finish(error?: Problem, value?: unknown) {
        clearTimeout(timer);
        waiting.delete(ticket);
        res.off('close', disconnected);
        controlSocket.off('close', disconnected);
        channel?.off('close', disconnected);
        channel?.close();
        if (error) reject(error);
        else resolve(value);
      }
      res.once('close', disconnected);
      device.socket.once('close', disconnected);
      waiting.set(ticket, {
        device,
        attach(socket) {
          channel = socket;
          socket.once('close', disconnected);
          socket.on('message', (raw, binary) => {
            if (binary) {
              const data = raw as Buffer;
              if (data[0] === 1) body += data.subarray(1).toString();
              if (body.length > 16384) finish(new Problem(502, 'Invalid project response'));
              return;
            }
            if (raw.toString() !== '0')
              return finish(new Problem(409, 'Project busy, invalid or unavailable'));
            try {
              finish(undefined, JSON.parse(body));
            } catch {
              finish(new Problem(502, 'Invalid project response'));
            }
          });
          socket.send(JSON.stringify([action, name]));
          socket.send('eof');
        },
      });
      device.socket.send(JSON.stringify({ ticket, project, name: 'project' }));
    });
  }

  const heartbeat = setInterval(() => {
    for (const socket of server.clients) {
      if (!alive.delete(socket)) socket.terminate();
      else socket.ping();
    }
  }, 15000);
  const lastSeen = setInterval(() => {
    void store
      .seen([...devices.keys()])
      .catch(() => console.error('Device heartbeat persistence failed'));
  }, 60000);
  http.once('close', () => {
    clearInterval(heartbeat);
    clearInterval(lastSeen);
    for (const socket of server.clients) socket.terminate();
    void store.close();
  });
  server.on('connection', (socket, req) => {
    socket.on('error', () => socket.terminate());
    alive.add(socket);
    socket.on('pong', () => alive.add(socket));
    const [, route, id, target, name] = req.url!.split('/');
    const actor = identities.get(socket)!;
    if (route === 'list') {
      const items = Array.from(devices, ([device, host]) =>
        Array.from(host.projects, ([project, info]) => ({ device, project, ...info })),
      )
        .flat()
        .filter((p) => !p.internal && (!scope(actor) || actor.id === p.device));
      socket.send(JSON.stringify(items));
      return socket.close();
    }
    if (route === 'register') {
      const timer = setTimeout(() => socket.terminate(), 15000);
      let active: Device | undefined;
      socket.once('close', () => {
        clearTimeout(timer);
        if (active) {
          registering.delete(id);
          if (devices.get(id) === active) devices.delete(id);
          for (const client of active.clients) client.terminate();
        }
      });
      let publishing = Promise.resolve();
      socket.on('message', (raw, binary) => {
        const projects = !binary && parseProjects(raw.toString());
        if (!projects || (!active && registering.has(id)))
          return socket.close(1008, 'Invalid projects or duplicate device');
        if (!active) {
          active = { socket, projects, clients: new Set() };
          registering.add(id);
        }
        socket.pause();
        publishing = publishing
          .then(async () => {
            if (socket.readyState !== WebSocket.OPEN) return;
            await store.publish(id, new Map([...projects].filter(([, p]) => !p.internal)));
            if (socket.readyState !== WebSocket.OPEN) return;
            active!.projects = projects;
            devices.set(id, active!);
            clearTimeout(timer);
            socket.resume();
          })
          .catch(() => {
            console.error('Project snapshot persistence failed');
            socket.terminate();
          });
      });
      return;
    }
    if (route === 'open') {
      const device = devices.get(id);
      const info = device?.projects.get(target);
      if (!device || !info || info.internal) return socket.close(1008, 'Unknown device or project');
      const ticket = randomUUID();
      device.clients.add(socket);
      const timeout = setTimeout(() => {
        if (waiting.delete(ticket)) socket.close(1011, 'Command connection timed out');
      }, 10000);
      socket.once('close', () => {
        clearTimeout(timeout);
        waiting.delete(ticket);
        device.clients.delete(socket);
      });
      waiting.set(ticket, {
        device,
        attach(channel) {
          clearTimeout(timeout);
          if (socket.readyState !== WebSocket.OPEN) return channel.terminate();
          relay(socket, channel);
          relay(channel, socket);
          socket.send('ready');
        },
      });
      device.socket.send(JSON.stringify({ ticket, project: target, name }));
      return;
    }
    const pending = waiting.get(target);
    if (!pending || pending.device !== devices.get(id)) return socket.close(1008, 'Unknown ticket');
    waiting.delete(target);
    pending.attach(socket);
  });
  return http.listen(port, process.env.COCELL_BIND ?? '127.0.0.1');
}

function relay(source: WebSocket, destination: WebSocket) {
  source.on('message', (data, binary) => {
    source.pause();
    destination.send(data, { binary }, (error) => {
      if (error) source.terminate();
      else source.resume();
    });
  });
  source.once('close', () => destination.close());
}
