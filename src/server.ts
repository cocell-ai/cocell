import { WebSocketServer, WebSocket, type RawData } from 'ws';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { connectorStreams } from './connector-streams.ts';
import { database, type Identity, type Store } from './store.ts';
import { authorization, management, Problem, reply, scope, type ProjectFile } from './management.ts';
import type { Project as DriverProject } from './drivers/driver.ts';
import { fileReader, token, validName } from './transport.ts';
import { attachment, forwardPreview, serviceRoute } from './preview-http.ts';
import { previewHeaders, type PreviewRequest } from './preview-stream.ts';

interface Project {
  cwd: string;
  commands: string[];
  internal?: boolean;
  lifecycle?: DriverProject['lifecycle'];
  capabilities?: { files?: true; ports?: true };
}

interface Device {
  socket: WebSocket;
  projects: Map<string, Project>;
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
    const files = item.capabilities?.files === true ? true : undefined;
    const ports = item.capabilities?.ports === true ? true : undefined;
    projects.set(item.name, {
      cwd: item.cwd,
      commands: item.commands,
      internal: item.internal === true || undefined,
      ...(files || ports ? { capabilities: { files, ports } } : {}),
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

type ProjectStream = {
  device: Device;
  actor: string | null;
  project: string;
  cwd: string;
  permits(project: Project): boolean;
  cancel(error: Problem): void;
};

function availableReader(name: string, project: Project) {
  if (previewAvailable(project) && project.capabilities?.files)
    return fileReader(name, project.commands);
}

function previewAvailable(project: Project) {
  const status = project.lifecycle?.status;
  return !project.internal && (!status || status === 'active' || status === 'completed');
}

function downloadHeaders(res: ServerResponse, path: string) {
  res.writeHead(200, {
    'content-type': 'application/octet-stream',
    'content-disposition': attachment(path),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
}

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
  const streams = connectorStreams();
  const projectStreams = new Set<ProjectStream>();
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
  function onlineProjects(scopeId: string | null) {
    const items = [];
    for (const [device, entry] of devices) {
      if (scopeId && device !== scopeId) continue;
      for (const [project, { internal, ...details }] of entry.projects) {
        if (!internal) items.push({ device, project, ...details });
      }
    }
    return items;
  }
  const http = createServer({ requestTimeout: 15000, headersTimeout: 10000 }, async (req, res) => {
    try {
      const version = generation;
      const route = serviceRoute(req.url!);
      const actor = await authenticate(req, !!route);
      guard(version);
      if (route) return await projectService(route, req, res, actor);
      const result = await management(req, res, store, actor, {
        online: (id) => devices.has(id),
        projects: onlineProjects,
        async change(id, change) {
          guard(version);
          writing = true;
          try {
            const row = await store.change(id, change);
            if (row && change.action !== 'create') {
              for (const read of projectStreams) {
                if (read.actor === id) read.cancel(new Problem(403, 'Device credentials changed'));
              }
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
        file(id, name, file, response) {
          guard(version);
          return projectFile(id, name, file, response, actor, req);
        },
      });
      if (!res.writableEnded && !res.destroyed) reply(res, 200, result);
    } catch (error) {
      if (res.destroyed) return;
      if (res.headersSent) res.destroy();
      else if (error instanceof Problem) reply(res, error.status, { error: error.message });
      else reply(res, 503, { error: 'Management service unavailable' });
    }
  });
  http.on('upgrade', async (req, stream, head) => {
    const timer = setTimeout(() => stream.destroy(), 8000);
    stream.on('error', () => stream.destroy());
    try {
      const version = generation;
      const service = serviceRoute(req.url!);
      if (service) {
        const actor = await authenticate(req, true);
        guard(version);
        clearTimeout(timer);
        return await projectService(service, req, stream, actor, head);
      }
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

  function projectService(
    route: NonNullable<ReturnType<typeof serviceRoute>>,
    req: IncomingMessage,
    out: ServerResponse | Duplex,
    actor: Identity,
    head?: Buffer,
  ) {
    const { device: id, project: name, port, path } = route;
    if (scope(actor) && actor.id !== id) throw new Problem(403, 'Outside device scope');
    const device = devices.get(id);
    if (!device) throw new Problem(409, 'Device offline');
    const project = device.projects.get(name);
    if (!project || project.internal) throw new Problem(404, 'Unknown project');
    function permits(p: Project) {
      return previewAvailable(p) && p.capabilities?.ports === true;
    }
    if (!permits(project)) throw new Problem(409, 'Project port unavailable');
    if (head && req.headers.upgrade?.toLowerCase() !== 'websocket') throw new Problem(400, 'Expected WebSocket upgrade');
    return openHttpPreview(device, name, {
      project, actor, permits, req, out, head,
      operation: { preview: 'service', port },
      input: { method: req.method!, path, headers: previewHeaders(req.headers, !!head), upgrade: head ? true : undefined },
    });
  }

  function openHttpPreview(
    device: Device,
    name: string,
    { project, actor, permits, req, out, operation, input, head, download }: {
      project: Project;
      actor: Identity;
      permits(project: Project): boolean;
      req: IncomingMessage;
      out: ServerResponse | Duplex;
      operation: { preview: 'service'; port: number } | { preview: 'file'; download: boolean };
      input: PreviewRequest;
      head?: Buffer;
      download?: string;
    },
  ) {
    if (out.destroyed) return Promise.resolve();
    if (!('writeHead' in out)) out.pause();
    return new Promise<void>((resolve, reject) => {
      const read = { device, actor: actor.id, project: name, cwd: project.cwd, permits, cancel: finish };
      let stop: (() => boolean) | undefined;
      function finish(error?: Problem) {
        if (!projectStreams.delete(read)) return;
        const started = stop?.();
        close();
        if (!error || out.destroyed) resolve();
        else if (started) {
          out.destroy();
          resolve();
        } else reject(error);
      }
      projectStreams.add(read);
      const close = streams.open(device.socket, { project: name, cwd: project.cwd, ...operation }, {
        caller: out,
        timeout: 10000,
        attachOnly: true,
        ended(reason) {
          finish(new Problem(reason === 'timeout' ? 504 : 502, 'Project service connection closed'));
        },
        attach(channel) {
          stop = forwardPreview(channel, req, out, input, finish, head, download);
        },
      });
    });
  }

  function projectFile(
    id: string,
    name: string,
    file: ProjectFile,
    res: ServerResponse,
    actor: Identity,
    req: IncomingMessage,
  ) {
    const device = devices.get(id);
    if (!device) throw new Problem(409, 'Device offline');
    const project = device.projects.get(name);
    if (!project || project.internal) throw new Problem(404, 'Unknown project');
    const reader = availableReader(name, project);
    if (!reader) {
      const permits = (p: Project) => previewAvailable(p) && p.capabilities?.files === true && !availableReader(name, p);
      if (!permits(project)) throw new Problem(409, 'Project file access unavailable');
      const headers = Object.fromEntries(
        ['range', 'if-range', 'if-match', 'if-unmodified-since', 'if-none-match', 'if-modified-since']
          .filter((key) => req.headers[key] !== undefined).map((key) => [key, req.headers[key]]),
      );
      return openHttpPreview(device, name, {
        project, actor, permits, req, out: res,
        operation: { preview: 'file', download: file.download },
        input: { method: 'GET', path: file.path, headers },
        download: file.download ? file.path : undefined,
      });
    }
    if (reader === 'cocell-admin-read' && actor.role !== 'admin')
      throw new Problem(403, 'Admin required');
    if (res.destroyed) return Promise.resolve();

    return new Promise<void>((resolve, reject) => {
      const read = {
        device, actor: actor.id, project: name, cwd: project.cwd, cancel: finish,
        permits: (p: Project) => availableReader(name, p) === reader,
      };
      const chunks: Buffer[] = [];
      let size = 0;
      let stderr = 0;
      let channel: WebSocket | undefined;
      function resume() {
        channel?.resume();
      }
      function finish(error?: Problem) {
        if (!projectStreams.delete(read)) return;
        res.off('drain', resume);
        close();
        if (error) reject(error);
        else resolve();
      }
      projectStreams.add(read);
      const request = { project: name, name: reader, file: true, cwd: project.cwd };
      const close = streams.open(device.socket, request, {
        caller: res,
        timeout: 20000,
        ended(reason) {
          finish(
            reason === 'timeout'
              ? new Problem(504, 'File read timed out')
              : new Problem(502, 'File connection closed'),
          );
        },
        attach(socket) {
          channel = socket;
          function output(raw: RawData, binary: boolean) {
            if (!projectStreams.has(read)) return;
            if (binary) {
              const data = raw as Buffer;
              if (data[0] === 2) {
                if ((stderr += data.length - 1) > (64 << 10))
                  finish(new Problem(502, 'Invalid file response'));
                return;
              }
              if (data[0] !== 1) return finish(new Problem(502, 'Invalid file response'));
              const bytes = data.subarray(1);
              if (!bytes.length) return;
              if ((size += bytes.length) > (12 << 20))
                return finish(new Problem(413, 'File or directory exceeds limit'));
              if (!file.download) chunks.push(bytes);
              else {
                if (!res.headersSent) downloadHeaders(res, file.path);
                if (!res.write(bytes) && !socket.isPaused) {
                  socket.pause();
                  res.once('drain', resume);
                }
              }
              return;
            }
            const code = raw.toString();
            if (code === '3') return finish(new Problem(404, 'File unavailable'));
            if (code === '4') return finish(new Problem(413, 'File or directory exceeds limit'));
            if (code !== '0') return finish(new Problem(502, 'File read failed'));
            if (file.download) {
              if (!res.headersSent) downloadHeaders(res, file.path);
              res.end();
            } else {
              let entries;
              try {
                entries = JSON.parse(Buffer.concat(chunks, size).toString());
              } catch {
                return finish(new Problem(502, 'Invalid directory response'));
              }
              if (!Array.isArray(entries)) return finish(new Problem(502, 'Invalid directory response'));
              reply(res, 200, entries);
            }
            finish();
          }
          socket.on('message', output);
          socket.send(JSON.stringify([file.download ? 'read' : 'list', file.path || '.']));
          socket.send('eof');
          return () => { socket.off('message', output); };
        },
      });
    });
  }

  // Reuse the Connector's internal lifecycle command, keeping filesystem work off the server.
  function lifecycle(id: string, name: string, action: string, res: ServerResponse) {
    const device = devices.get(id);
    if (!device) throw new Problem(409, 'Device offline');
    const project = 'cocell-projects';
    const control = device.projects.get(project);
    if (!control?.internal || !control.commands.includes('project'))
      throw new Problem(409, 'Lifecycle unavailable');
    if (name === project) throw new Problem(400, 'Reserved project');
    if (res.destroyed) return Promise.resolve();
    return new Promise((resolve, reject) => {
      let body = '';
      let finished = false;
      function finish(error?: Problem, value?: unknown) {
        if (finished) return;
        finished = true;
        close();
        if (error) reject(error);
        else resolve(value);
      }
      const close = streams.open(device.socket, { project, name: 'project' }, {
        caller: res,
        timeout: 15000,
        gracefulClose: true,
        ended(reason) {
          finish(
            reason === 'timeout'
              ? new Problem(504, 'Project operation timed out, inspect before retrying')
              : new Problem(502, 'Connection closed, inspect project state'),
          );
        },
        attach(socket) {
          function output(raw: RawData, binary: boolean) {
            if (finished) return;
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
          }
          socket.on('message', output);
          socket.send(JSON.stringify([action, name]));
          socket.send('eof');
          return () => { socket.off('message', output); };
        },
      });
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
      socket.send(JSON.stringify(onlineProjects(scope(actor))));
      return socket.close();
    }
    if (route === 'register') {
      const timer = setTimeout(() => socket.terminate(), 15000);
      let active: Device | undefined;
      socket.once('close', () => {
        clearTimeout(timer);
        streams.disconnect(socket);
        if (active && devices.get(id) === active) devices.delete(id);
      });
      socket.on('message', (raw, binary) => {
        if (socket.readyState !== WebSocket.OPEN) return;
        const projects = !binary && parseProjects(raw.toString());
        if (!projects || (!active && devices.has(id)))
          return socket.close(1008, 'Invalid projects or duplicate device');
        if (!active) {
          active = { socket, projects };
          devices.set(id, active);
          clearTimeout(timer);
          void store.seen([id]).catch(() => console.error('Device heartbeat persistence failed'));
        }
        active.projects = projects;
        for (const read of projectStreams) {
          if (read.device !== active) continue;
          const project = projects.get(read.project);
          if (!project || project.cwd !== read.cwd || !read.permits(project))
            read.cancel(new Problem(409, 'Project unavailable'));
        }
      });
      return;
    }
    if (route === 'open') {
      const device = devices.get(id);
      const info = device?.projects.get(target);
      if (!device || !info || info.internal) return socket.close(1008, 'Unknown device or project');
      streams.open(device.socket, { project: target, name }, {
        caller: socket,
        timeout: 10000,
        attachOnly: true,
        gracefulClose: true,
        ended(reason) {
          if (reason === 'timeout') socket.close(1011, 'Command connection timed out');
          else if (reason === 'channelClosed') socket.close();
          else if (reason === 'connectorClosed') socket.terminate();
        },
        attach(channel) {
          if (socket.readyState !== WebSocket.OPEN) return channel.terminate();
          const stopInput = relay(socket, channel);
          const stopOutput = relay(channel, socket);
          socket.send('ready');
          return () => {
            stopInput();
            stopOutput();
          };
        },
      });
      return;
    }
    if (!streams.attach(devices.get(id)?.socket, target, socket))
      return socket.close(1008, 'Unknown ticket');
  });
  return http.listen(port, process.env.COCELL_BIND ?? '127.0.0.1');
}

function relay(source: WebSocket, destination: WebSocket) {
  function forward(data: RawData, binary: boolean) {
    source.pause();
    destination.send(data, { binary }, (error) => {
      if (error) source.terminate();
      else source.resume();
    });
  }
  source.on('message', forward);
  return () => { source.off('message', forward); };
}
