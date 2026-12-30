import { WebSocketServer, WebSocket, type RawData } from 'ws';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import type { ProjectLifecycle } from './api.ts';
import type { PreviewOpen } from './connector-request.ts';
import { connectorStreams } from './connector-streams.ts';
import { database, type Identity, type Store } from './store.ts';
import { authorization, management, Problem, projectOperationValue, reply, scope, type ProjectFile } from './management.ts';
import { deviceAcpTarget, deviceExecTarget, relay, token, validExecTarget, validName } from './transport.ts';
import { forwardPreview, serviceRoute } from './preview-http.ts';
import { previewHeaders, type PreviewRequest } from './preview-stream.ts';
import { readProjectResult, type ProjectOperation } from './project-operation.ts';
import { fileRequestHeaders } from './project-files.ts';
import { acpUpstreams, connectAcp, relayAcp } from './acp-network.ts';
import { devicePairing, pairingWebOrigin } from './device-pairing.ts';

interface Project {
  cwd: string;
  aliasFor?: string;
  internal?: true;
  commands: string[];
  acpAgents?: string[];
  lifecycle?: ProjectLifecycle;
  capabilities?: { files?: true; ports?: true };
  fileTimeout?: number;
}

interface Device {
  socket: WebSocket;
  projects: Map<string, Project>;
  commands: string[];
  acpWorkspace?: Project;
}

function parseRegistration(raw: string) {
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return;
  }
  const legacy = Array.isArray(data);
  const items = legacy ? data : data?.projects;
  const commands = legacy ? [] : data?.commands;
  if (!Array.isArray(items) || !Array.isArray(commands) ||
      !commands.every(validName) || new Set(commands).size !== commands.length) return;
  const projects = new Map<string, Project>();
  for (const item of items) {
    if (
      !validName(item?.name) ||
      projects.has(item.name) ||
      typeof item.cwd !== 'string' ||
      !item.cwd ||
      (item.aliasFor !== undefined && (!validName(item.aliasFor) || item.aliasFor === item.name)) ||
      !Array.isArray(item.commands) ||
      !item.commands.every(validName) ||
      new Set(item.commands).size !== item.commands.length ||
      (item.acpAgents !== undefined && (!Array.isArray(item.acpAgents) ||
        !item.acpAgents.every(validName) || new Set(item.acpAgents).size !== item.acpAgents.length))
    )
      return;
    const l = item.lifecycle;
    if (
      l !== undefined &&
      (!l ||
        !['active', 'completed', 'archived', 'pending', 'failed'].includes(l.status) ||
        typeof l.managed !== 'boolean' ||
        !(l.completedAt === null || Number.isSafeInteger(l.completedAt)))
    )
      return;
    const files = item.capabilities?.files === true ? true : undefined;
    const timeout = item.capabilities?.fileTimeout;
    const fileTimeout = files && Number.isSafeInteger(timeout) && timeout > 0 && timeout <= 60000
      ? timeout : undefined;
    const ports = item.capabilities?.ports === true ? true : undefined;
    projects.set(item.name, {
      cwd: item.cwd,
      aliasFor: item.aliasFor,
      internal: item.internal === true ? true : undefined,
      commands: item.commands,
      acpAgents: item.acpAgents,
      fileTimeout,
      ...(files || ports ? { capabilities: { files, ports } } : {}),
      ...(l && {
        lifecycle: {
          status: l.status,
          managed: l.managed,
          completedAt: l.completedAt,
        },
      }),
    });
  }
  for (const project of projects.values()) {
    if (!project.aliasFor) continue;
    const target = projects.get(project.aliasFor);
    if (!target || target.aliasFor || target.cwd !== project.cwd) return;
  }
  let acpWorkspace: Project | undefined;
  if (!legacy && data.acpWorkspace !== undefined) {
    const { cwd, agents } = data.acpWorkspace ?? {};
    if (typeof cwd !== 'string' || !isAbsolute(cwd) || cwd.includes('\0') ||
        !Array.isArray(agents) || !agents.length || !agents.every(validName) || new Set(agents).size !== agents.length)
      return;
    acpWorkspace = { cwd, acpAgents: agents, commands: [] };
  }
  return { projects, acpWorkspace, commands: legacy
    ? [...new Set([...projects.values()].filter(previewAvailable).flatMap((project) => project.commands))]
    : commands as string[] };
}

function acpProject(device: Device, name: string) {
  return name === deviceAcpTarget ? device.acpWorkspace : device.projects.get(name);
}

type ProjectStream = {
  device: Device;
  actor: string | null;
  project: string;
  cwd: string;
  permits?(project: Project): boolean;
  closeWithDevice?: boolean;
  cancel(error: Problem): void;
};

function previewAvailable(project: Project) {
  const status = project.lifecycle?.status;
  return !status || status === 'active' || status === 'completed';
}

export async function serve() {
  const web = token('COCELL_WEB_TOKEN');
  if (web.length < 16) throw Error('COCELL_WEB_TOKEN must be at least 16 characters');
  const url = process.env.COCELL_DATABASE_URL;
  if (!url) throw Error('Set COCELL_DATABASE_URL');
  const pairingOrigin = process.env.COCELL_PAIRING_WEB_ORIGIN
    ? pairingWebOrigin(process.env.COCELL_PAIRING_WEB_ORIGIN) : undefined;
  const upstreams = acpUpstreams(process.env.COCELL_ACP_UPSTREAMS);
  const store = database(url);
  try {
    await store.check();
    if (pairingOrigin) await store.pairing.check();
  } catch {
    await store.close();
    throw Error('PostgreSQL unavailable or missing CoCell schema');
  }
  return listen(store, web, Number(process.env.COCELL_PORT ?? 7310), pairingOrigin, upstreams);
}

export function listen(store: Store, web: string, port: number, pairingOrigin?: string, upstreams = acpUpstreams(undefined)) {
  const authenticate = authorization(store, web);
  const devices = new Map<string, Device>();
  const gatewayAgents = new Map<string, Set<string>>();
  for (const key of upstreams.keys()) {
    const index = key.lastIndexOf('/');
    const target = key.slice(0, index);
    const agents = gatewayAgents.get(target) ?? new Set<string>();
    agents.add(key.slice(index + 1));
    gatewayAgents.set(target, agents);
  }
  const streams = connectorStreams();
  const projectStreams = new Set<ProjectStream>();
  const server = new WebSocketServer({ noServer: true, maxPayload: 16 << 20 });
  const identities = new WeakMap<WebSocket, Identity>();
  const connectors = new WeakSet<WebSocket>();
  const acpHandshakes = new WeakMap<IncomingMessage, string>();
  const alive = new WeakSet<WebSocket>();
  // A role or credential change must also invalidate handshakes already in flight.
  let generation = 0;
  let writing = false;
  function guard(version: number) {
    if (version !== generation || writing)
      throw new Problem(409, 'Device credentials changing, retry');
  }
  function onlineProjects(scopeId: string | null, name?: string) {
    const items = [];
    for (const [device, entry] of devices) {
      if (scopeId && device !== scopeId) continue;
      for (const [project, { fileTimeout, acpAgents, internal, ...details }] of entry.projects) {
        if (name ? name !== project : internal) continue;
        items.push({ device, project, ...details });
      }
    }
    return items;
  }
  const http = createServer({ requestTimeout: 15000, headersTimeout: 10000 }, async (req, res) => {
    try {
      const version = generation;
      const pairingPath = /^\/v1\/device-pairings(?:\/([a-f0-9]{8})(?:\/(approve|claim))?)?$/.exec(req.url ?? '');
      if (pairingPath) {
        if (!pairingOrigin) throw new Problem(404, 'Device pairing is disabled');
        const path = pairingPath.slice(1).filter((value): value is string => value !== undefined);
        const result = await devicePairing(req, path, store.pairing, pairingOrigin, async () => {
          const actor = await authenticate(req);
          guard(version);
          return actor;
        });
        if (!res.writableEnded && !res.destroyed) reply(res, 200, result);
        return;
      }
      const route = serviceRoute(req.url!);
      const actor = await authenticate(req, !!route);
      guard(version);
      if (route) return await projectService(route, req, res, actor);
      if (req.method === 'GET' && req.url === '/v1/acp') {
        const deviceScope = scope(actor);
        const routes = [];
        for (const [device, entry] of devices) {
          if (deviceScope && deviceScope !== device) continue;
          if (entry.acpWorkspace) {
            const { cwd, acpAgents } = entry.acpWorkspace;
            for (const agent of acpAgents ?? []) routes.push({ device, project: deviceAcpTarget, agent, cwd });
          }
          for (const [project, current] of entry.projects) {
            if (!previewAvailable(current)) continue;
            const agents = new Set(current.acpAgents ?? []);
            for (const agent of gatewayAgents.get(device + '/' + project) ?? []) agents.add(agent);
            for (const agent of agents) routes.push({ device, project, agent,
              ...(current.aliasFor && { workspaceProject: current.aliasFor }),
              ...(current.internal && { cwd: current.cwd, capabilities: current.capabilities }),
            });
          }
        }
        reply(res, 200, { routes });
        return;
      }
      const result = await management(req, res, store, actor, {
        deviceStatus(id) {
          const device = devices.get(id);
          return { online: !!device, commands: device?.commands };
        },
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
        project(id, operation, response) {
          guard(version);
          return projectOperation(id, operation, response);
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
      if (req.url?.startsWith('/v1/acp/')) {
        const key = req.url.slice('/v1/acp/'.length);
        const parts = key.split('/');
        const [id, name, agent] = parts;
        if (parts.length !== 3 || !validName(id) || (name !== deviceAcpTarget && !validName(name)) || !validName(agent))
          throw new Problem(404, 'Unknown ACP route');
        const actor = await authenticate(req);
        guard(version);
        if (scope(actor) && actor.id !== id) throw new Problem(403, 'Outside device scope');
        const upstream = upstreams.get(key);
        const device = devices.get(id);
        const project = device && acpProject(device, name);
        if (!device || !project || !previewAvailable(project))
          throw new Problem(409, 'ACP project unavailable');
        function permits(candidate: Project) {
          return previewAvailable(candidate) && (!!upstream || candidate.acpAgents?.includes(agent) === true);
        }
        if (!permits(project)) throw new Problem(404, 'Unknown ACP route');
        const destination = upstream ? await connectAcp(upstream, stream)
          : await connectorAcp(device, name, project.cwd, agent, stream);
        try {
          guard(version);
          const current = acpProject(device, name);
          if (stream.destroyed || devices.get(id) !== device ||
              !current || current.cwd !== project.cwd || !permits(current))
            throw new Problem(409, 'ACP project unavailable');
          acpHandshakes.set(req, destination.connectionId);
          const onClose = () => destination.socket.terminate();
          stream.once('close', onClose);
          server.handleUpgrade(req, stream, head, (socket) => {
            stream.off('close', onClose);
            identities.set(socket, actor);
            alive.add(socket);
            socket.on('pong', () => alive.add(socket));
            const read: ProjectStream = {
              device, actor: actor.id, project: name, cwd: project.cwd, permits, closeWithDevice: true,
              cancel: () => socket.terminate(),
            };
            projectStreams.add(read);
            socket.once('close', () => projectStreams.delete(read));
            relayAcp(socket, destination.socket);
          });
          return;
        } catch (error) {
          destination.socket.terminate();
          throw error;
        }
      }
      const exec = req.url?.startsWith('/v1/exec/');
      const path = exec ? req.url!.slice('/v1'.length) : req.url;
      const parts = path?.slice(1).split('/') ?? [];
      const [route, id] = parts;
      const connector = !exec &&
        ((route === 'register' && parts.length === 2) || (route === 'attach' && parts.length === 3));
      if (!path?.startsWith('/') || (!connector && !(exec && parts.length === 4)) ||
          !parts.every((part, index) => exec && index === 2 ? validExecTarget(part) : validName(part)))
        throw new Problem(404, 'Invalid route');
      const actor = await authenticate(req);
      guard(version);
      if ((connector || scope(actor)) && actor.id !== id)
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

  function connectorAcp(device: Device, project: string, cwd: string, agent: string, stream: Duplex) {
    return new Promise<{ socket: WebSocket; connectionId: string }>((resolve, reject) => {
      const close = streams.open(device.socket, { kind: 'acp', project, cwd, agent }, {
        caller: stream,
        timeout: 7000,
        attachOnly: true,
        ended: () => reject(new Problem(502, 'ACP Connector connection unavailable')),
        attach(channel) {
          channel.once('message', (data, binary) => {
            if (binary || data.toString() !== 'ready') {
              close();
              reject(new Problem(502, 'Invalid ACP Connector handshake'));
              return;
            }
            channel.pause();
            resolve({ socket: channel, connectionId: randomUUID() });
          });
          channel.send('ready', (error) => {
            if (error) channel.terminate();
          });
        },
      });
    });
  }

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
    if (!project) throw new Problem(404, 'Unknown project');
    function permits(p: Project) {
      return previewAvailable(p) && p.capabilities?.ports === true;
    }
    if (!permits(project)) throw new Problem(409, 'Project port unavailable');
    if (head && req.headers.upgrade?.toLowerCase() !== 'websocket') throw new Problem(400, 'Expected WebSocket upgrade');
    return openHttpPreview(device, {
      project, actor, permits, req, out, head,
      operation: { kind: 'service', project: name, cwd: project.cwd, port, path },
      input: { method: req.method!, path, headers: previewHeaders(req.headers, !!head), upgrade: head ? true : undefined },
    });
  }

  function openHttpPreview(
    device: Device,
    { project, actor, permits, req, out, operation, input, head, download }: {
      project: Project;
      actor: Identity;
      permits?(project: Project): boolean;
      req: IncomingMessage;
      out: ServerResponse | Duplex;
      operation: PreviewOpen;
      input: PreviewRequest;
      head?: Buffer;
      download?: string;
    },
  ) {
    if (out.destroyed) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const fileRequest = operation.kind === 'file';
      const fileTimeout = fileRequest ? project.fileTimeout : undefined;
      const read = { device, actor: actor.id, project: operation.project, cwd: project.cwd, permits, cancel: finish };
      let proxy: ReturnType<typeof forwardPreview> | undefined;
      function handshakeEnded() {
        if (!proxy?.started()) out.destroy();
      }
      function finish(error?: Problem) {
        if (!projectStreams.delete(read)) return;
        out.off('end', handshakeEnded);
        proxy?.stop();
        close();
        if (!error || out.destroyed) resolve();
        else if (proxy?.started()) {
          out.destroy();
          resolve();
        } else reject(error);
      }
      projectStreams.add(read);
      const close = streams.open(device.socket, operation, {
        caller: out,
        timeout: fileTimeout ?? 10000,
        attachOnly: fileTimeout ? undefined : true,
        ended(reason) {
          const timedOut = reason === 'timeout';
          finish(new Problem(timedOut ? 504 : 502,
            fileRequest ? (timedOut ? 'File read timed out' : 'File connection closed') : 'Project service connection closed'));
        },
        attach(channel) {
          proxy = forwardPreview(channel, req, out, input, finish, head, download);
        },
      });
      if (!('writeHead' in out)) {
        out.pause();
        out.once('end', handshakeEnded);
        // Keep the request bytes buffered while watching for a client that leaves before 101.
        out.read(0);
      }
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
    if (!project) throw new Problem(404, 'Unknown project');
    if (!project.capabilities?.files || !previewAvailable(project))
      throw new Problem(409, 'Project file access unavailable');
    return openHttpPreview(device, {
      project, actor, req, out: res,
      operation: { kind: 'file', project: name, cwd: project.cwd, ...file },
      input: { method: 'GET', path: file.path, headers: fileRequestHeaders(req.headers) },
      download: file.download ? file.path : undefined,
    });
  }

  function projectOperation(id: string, operation: ProjectOperation, res: ServerResponse) {
    const device = devices.get(id);
    if (!device) throw new Problem(409, 'Device offline');
    if (res.destroyed) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const close = streams.open(device.socket, { kind: 'projectOperation', ...operation }, {
        caller: res,
        timeout: 15000,
        gracefulClose: true,
        ended(reason) {
          reject(
            reason === 'timeout'
              ? new Problem(504, 'Project operation timed out, inspect before retrying')
              : new Problem(502, 'Connection closed, inspect project state'),
          );
        },
        attach(socket) {
          function output(raw: RawData, binary: boolean) {
            if (!close()) return;
            const result = !binary && (raw as Buffer).length <= 16384 && readProjectResult(raw.toString());
            if (!result) return reject(new Problem(502, 'Invalid project response'));
            try {
              resolve(projectOperationValue(result));
            } catch (error) {
              reject(error);
            }
          }
          socket.once('message', output);
          socket.send('ready');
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
  server.on('headers', (headers, req) => {
    if (req.url?.startsWith('/register/')) headers.push('X-CoCell-Device-Commands: 1');
    const connectionId = acpHandshakes.get(req);
    if (connectionId) headers.push('Acp-Connection-Id: ' + connectionId);
  });
  server.on('connection', (socket, req) => {
    socket.on('error', () => socket.terminate());
    alive.add(socket);
    socket.on('pong', () => alive.add(socket));
    const path = req.url!.startsWith('/v1/exec/') ? req.url!.slice('/v1'.length) : req.url!;
    const [, route, id, target, name] = path.split('/');
    if (route === 'register') {
      const timer = setTimeout(() => socket.terminate(), 15000);
      let active: Device | undefined;
      socket.once('close', () => {
        clearTimeout(timer);
        streams.disconnect(socket);
        if (active && devices.get(id) === active) {
          devices.delete(id);
          for (const stream of projectStreams)
            if (stream.closeWithDevice && stream.device === active) stream.cancel(new Problem(409, 'Device offline'));
        }
      });
      socket.on('message', (raw, binary) => {
        if (socket.readyState !== WebSocket.OPEN) return;
        const registration = !binary && parseRegistration(raw.toString());
        if (!registration || (!active && devices.has(id)))
          return socket.close(1008, 'Invalid projects or duplicate device');
        const { projects, commands, acpWorkspace } = registration;
        if (!active) {
          active = { socket, projects, commands, acpWorkspace };
          devices.set(id, active);
          clearTimeout(timer);
          void store.seen([id]).catch(() => console.error('Device heartbeat persistence failed'));
        }
        active.projects = projects;
        active.commands = commands;
        active.acpWorkspace = acpWorkspace;
        for (const read of projectStreams) {
          if (read.device !== active || !read.permits) continue;
          const project = acpProject(active, read.project);
          if (!project || project.cwd !== read.cwd || !read.permits(project))
            read.cancel(new Problem(409, 'Project unavailable'));
        }
      });
      return;
    }
    if (route === 'exec') {
      const device = devices.get(id);
      if (!device || (target !== deviceExecTarget && !device.projects.has(target)))
        return socket.close(1008, 'Unknown device or project');
      streams.open(device.socket, { kind: 'exec', project: target, command: name }, {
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
