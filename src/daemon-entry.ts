import { randomUUID } from 'node:crypto';
import { chmodSync, linkSync, lstatSync, unlinkSync, type Stats } from 'node:fs';
import { createServer, type IncomingHttpHeaders, type IncomingMessage } from 'node:http';
import { once } from 'node:events';
import { dirname, join } from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import { ApiError, type ProjectInfo, type ProjectLifecycle } from './api.ts';
import type { savedRegistration } from './daemon-config.ts';
import { daemonLocal } from './daemon-local.ts';
import type { PreviewExchange } from './daemon-preview.ts';
import { daemonRemote } from './daemon-remote.ts';
import { localSocketPath, statPath } from './local-socket.ts';
import { input, manageProjects, Problem, reply, type ProjectFile } from './management.ts';
import { serviceRoute, type ServiceRoute } from './preview-http.ts';
import type { ProjectFileOutput } from './project-files.ts';
import type { ProjectOperation } from './project-operation.ts';
import { deviceAcpTarget, validExecTarget, validName } from './transport.ts';

type ProjectBackend = {
  listProjects(signal: AbortSignal): Promise<ProjectInfo[]>;
  inspectProject(device: string, name: string, signal: AbortSignal): Promise<ProjectInfo>;
  changeProject(device: string, operation: ProjectOperation, signal: AbortSignal): Promise<ProjectLifecycle | undefined>;
  file(device: string, name: string, file: ProjectFile, headers: IncomingHttpHeaders,
    output: ProjectFileOutput, signal: AbortSignal): Promise<void>;
  service(route: ServiceRoute, exchange: PreviewExchange): Promise<void>;
  prepareExec(device: string, name: string, command: string, signal: AbortSignal): Promise<(socket: WebSocket) => void>;
};

export async function startDaemon(options: {
  server?: string;
  previewPorts?: boolean;
  registration?: ReturnType<typeof savedRegistration>;
}) {
  const { registration } = options;
  const remote = daemonRemote(options.server, registration);
  const path = localSocketPath(true);
  const occupied = () => Error('Local Connector socket path is occupied: ' + path + '. Stop the active Connector or inspect the stale path.');
  if (statPath(path)) throw occupied();

  const local = await daemonLocal(options.previewPorts ?? registration?.previewPorts);
  const privatePath = join(dirname(path), '.sock-' + randomUUID().slice(-8));
  const services = new AbortController();
  let stopping = false;
  function isLocal(target: string) {
    return target === 'local';
  }
  function backend(target: string): ProjectBackend {
    return isLocal(target) ? local : remote;
  }

  const http = createServer({ requestTimeout: 15000, headersTimeout: 10000 }, async (req, res) => {
    const caller = new AbortController();
    res.once('close', () => caller.abort());
    try {
      const route = serviceRoute(req.url!);
      if (route) return await backend(route.device).service(route, { req, out: res, signal: services.signal });
      if (req.headers.origin !== undefined) throw new Problem(403, 'Use a trusted API client');
      const path = req.url!;
      if (req.method === 'GET' && path === '/v1/acp')
        return reply(res, 200, { routes: await local.acpRoutes() });
      if (req.method === 'POST' && path === '/v1/local/login')
        return reply(res, 200, await remote.login(await input(req)));
      if (path === '/v1/local/registrations') {
        if (req.method === 'POST') return reply(res, 200, local.registerProject(await input(req)));
        if (req.method === 'DELETE') {
          local.unregisterProject((await input(req)).name);
          return reply(res, 200, {});
        }
      }
      if (path === '/v1/local/workspace/weekly') {
        if (req.method === 'GET') return reply(res, 200, local.weekly.status());
        if (req.method === 'POST') {
          const { enabled } = await input(req);
          if (typeof enabled !== 'boolean') throw new Problem(400, 'Expected a weekly workspace setting');
          try {
            return reply(res, 200, local.weekly.set(enabled));
          } catch (error) {
            throw new Problem(409, error instanceof Error ? error.message : 'Weekly workspace update failed');
          }
        }
      }
      if (req.method === 'GET' && path === '/v1/me') {
        const identity = remote.identity(caller.signal);
        return reply(res, 200, identity ? await identity : local.identity());
      }
      if (req.method === 'GET' && path === '/v1/devices')
        return reply(res, 200, [await local.deviceInfo(),
          ...(await remote.listDevices(caller.signal)).filter((entry) => !isLocal(entry.id))]);
      const [, , resource, id, action] = path.split('/');
      if (resource === 'devices' && /^\/v1\/devices(?:\/[\w.-]+(?:\/(?:rotate|token))?)?$/.test(path)) {
        const method = req.method!;
        if (!((method === 'POST' && (!id || action === 'rotate')) ||
              (method === 'PATCH' && validName(id) && !action) ||
              (method === 'DELETE' && validName(id) && action === 'token')))
          throw new Problem(404, 'Unknown endpoint');
        const body = method === 'DELETE' ? undefined : await input(req);
        if (id === 'local' || body?.id === 'local') throw new Problem(400, 'local is the Connector device alias');
        return reply(res, 200, await remote.changeDevice(path.slice(4), method, body, caller.signal));
      }
      const response = await manageProjects(req, res, null, {
        async projects(scope, name) {
          if (scope && name) return [await backend(scope).inspectProject(scope, name, caller.signal)];
          if (scope) return isLocal(scope) ? local.listProjects() : remote.listDeviceProjects(scope, caller.signal);
          const items = await local.listProjects();
          const upstream = await remote.listProjects(caller.signal);
          return [...items, ...upstream.filter((entry) => !isLocal(entry.device))];
        },
        project(id, operation) {
          return backend(id).changeProject(id, operation, caller.signal);
        },
        async file(id, name, file) {
          await backend(id).file(id, name, file, req.headers, {
            start(status, headers) {
              caller.signal.throwIfAborted();
              res.writeHead(status, headers);
            },
            async write(chunk, signal) {
              signal.throwIfAborted();
              if (!res.write(chunk)) await once(res, 'drain', { signal });
            },
          }, caller.signal);
          if (!res.destroyed) res.end();
        },
      });
      if (!res.destroyed && !res.writableEnded) reply(res, 200, response);
    } catch (error) {
      if (res.destroyed) return;
      if (res.headersSent) res.destroy();
      else
        reply(res, error instanceof Problem || error instanceof ApiError ? error.status : 503, {
          error: error instanceof Problem || error instanceof ApiError ? error.message : 'CoCell operation unavailable',
        });
    }
  });
  const server = new WebSocketServer({ noServer: true, maxPayload: 16 << 20 });
  const acpConnectionIds = new WeakMap<IncomingMessage, string>();
  server.on('headers', (headers, req) => {
    const id = acpConnectionIds.get(req);
    if (id) headers.push('Acp-Connection-Id: ' + id);
  });
  http.on('upgrade', async (req, stream, head) => {
    const caller = new AbortController();
    const handshakeEnded = () => stream.destroy();
    stream.on('error', () => stream.destroy());
    try {
      const route = serviceRoute(req.url!);
      if (route) {
        if (req.headers.upgrade?.toLowerCase() !== 'websocket') throw new Problem(400, 'Expected WebSocket upgrade');
        return await backend(route.device).service(route, { req, out: stream, signal: services.signal, head });
      }
      stream.once('close', () => caller.abort());
      stream.once('end', handshakeEnded);
      // Detect a client leaving while the upstream handshake is pending.
      stream.read(0);
      if (req.headers.origin !== undefined) throw new Problem(403, 'Use a trusted API client');
      const parts = req.url!.split('/');
      const [, version, action, target, name, command] = parts;
      if (parts.length !== 6 || parts[0] !== '' || version !== 'v1' ||
          !validName(target) || !validName(command)) throw new Problem(404, 'Invalid route');
      let connect: (socket: WebSocket) => void;
      if (action === 'acp' && isLocal(target) && (name === deviceAcpTarget || validName(name))) {
        connect = await local.prepareAcp(name, command);
        acpConnectionIds.set(req, randomUUID());
      } else if (action === 'exec' && validExecTarget(name)) {
        connect = await backend(target).prepareExec(target, name, command, caller.signal);
      } else throw new Problem(404, 'Invalid route');
      if (stream.destroyed || stopping) return stream.destroy();
      server.handleUpgrade(req, stream, head, (socket) => {
        stream.off('end', handshakeEnded);
        socket.on('error', () => socket.terminate());
        connect(socket);
      });
    } catch (error) {
      if (!stream.destroyed)
        stream.end(`HTTP/1.1 ${error instanceof Problem ? error.status : 503} Rejected\r\nConnection: close\r\n\r\n`);
    }
  });

  let owned: Stats;
  try {
    http.listen(privatePath);
    await once(http, 'listening');
    chmodSync(privatePath, 0o600);
    const socket = lstatSync(privatePath);
    // Node unlinks its bind path on close. Publish separately to avoid deleting a replacement.
    linkSync(privatePath, path);
    owned = socket;
  } catch (error) {
    http.close();
    local.close();
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw occupied();
    throw error;
  }

  function stop() {
    if (stopping) return;
    stopping = true;
    services.abort();
    remote.close();
    local.close();
    for (const socket of server.clients) socket.terminate();
    http.closeAllConnections();
    http.close();
    const current = statPath(path);
    if (current?.isSocket() && current.dev === owned.dev && current.ino === owned.ino) unlinkSync(path);
    process.off('SIGTERM', stop);
    process.off('SIGINT', stop);
  }
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  local.start();
  void remote.register(local.driver);
}
