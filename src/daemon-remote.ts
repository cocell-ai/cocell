import { WebSocket } from 'ws';
import type { IncomingHttpHeaders } from 'node:http';
import { centerApi, centerProjectFile, type ClientIdentity, type DeviceInfo, type ProjectInfo, type ProjectLifecycle } from './api.ts';
import { runConnector } from './connector.ts';
import { loginRemote, remoteActor, waitForDeviceIdentity, type savedRegistration } from './daemon-config.ts';
import { centerPreviewTarget, proxyDaemonService, type PreviewExchange } from './daemon-preview.ts';
import type { Driver } from './drivers/driver.ts';
import { Problem, type ProjectFile } from './management.ts';
import type { ServiceRoute } from './preview-http.ts';
import { fileRequestHeaders, fileResponseHeaders, type ProjectFileOutput } from './project-files.ts';
import type { ProjectOperation } from './project-operation.ts';
import { dial, relay } from './transport.ts';

export function daemonRemote(server?: string, registration?: ReturnType<typeof savedRegistration>) {
  const upstreamServer = server ?? registration?.connection.url;
  if (registration && upstreamServer !== registration.connection.url)
    throw Error('Server must match the saved Connector registration');
  const registrationLifetime = new AbortController();
  let stopRegistration: (() => void) | undefined;

  function requireActor() {
    const actor = remoteActor(upstreamServer);
    if (!actor) throw new Problem(503, 'Remote CoCell unavailable. Run cocell login --server URL.');
    return actor;
  }

  async function catalog<T>(path: string, signal: AbortSignal) {
    try {
      const actor = remoteActor(upstreamServer);
      return actor ? await centerApi<T[]>(actor, path, 'GET', undefined,
        AbortSignal.any([signal, AbortSignal.timeout(2000)])) : [];
    } catch {
      // An unavailable center must not disrupt the local catalog.
      return [];
    }
  }

  async function prepareExec(device: string, name: string, command: string, signal: AbortSignal) {
    const actor = requireActor();
    const upstream = dial('/v1/exec/' + device + '/' + name + '/' + command, actor.credential, actor);
    return new Promise<(socket: WebSocket) => void>((resolve, reject) => {
      const abort = () => upstream.terminate();
      upstream.once('close', () => {
        signal.removeEventListener('abort', abort);
        reject(new Problem(502, 'Remote execution connection closed'));
      });
      upstream.once('unexpected-response', (_, response) => {
        reject(new Problem(response.statusCode ?? 502, 'Remote execution rejected'));
        response.destroy();
        upstream.terminate();
      });
      upstream.once('open', () => {
        // CoCell can send ready as soon as the remote project attaches.
        upstream.pause();
        resolve((socket) => {
          if (upstream.readyState !== WebSocket.OPEN) return socket.terminate();
          relay(socket, upstream);
          relay(upstream, socket);
          upstream.once('close', (code, reason) => {
            if (code === 1006) socket.terminate();
            else socket.close(code === 1005 ? undefined : code, reason);
          });
          upstream.resume();
        });
      });
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
    });
  }

  return {
    login(data: Record<string, unknown>) {
      return loginRemote(data, upstreamServer);
    },
    identity(signal: AbortSignal) {
      const actor = remoteActor(upstreamServer);
      if (actor) return centerApi<ClientIdentity>(actor, 'me', 'GET', undefined, signal);
    },
    listDevices(signal: AbortSignal) {
      return catalog<DeviceInfo>('devices', signal);
    },
    changeDevice(path: string, method: string, body: object | undefined, signal: AbortSignal) {
      return centerApi(requireActor(), path, method, body, signal);
    },
    listProjects(signal: AbortSignal) {
      return catalog<ProjectInfo>('projects', signal);
    },
    listDeviceProjects(device: string, signal: AbortSignal) {
      return centerApi<ProjectInfo[]>(requireActor(), 'projects/' + device, 'GET', undefined, signal);
    },
    inspectProject(device: string, name: string, signal: AbortSignal) {
      return centerApi<ProjectInfo>(requireActor(), 'projects/' + device + '/' + name, 'GET', undefined, signal);
    },
    changeProject(device: string, { project, action }: ProjectOperation, signal: AbortSignal) {
      return centerApi<ProjectLifecycle>(requireActor(),
        action === 'create' ? 'projects' : 'projects/' + device + '/' + project + '/' + action,
        'POST', action === 'create' ? { device, name: project } : undefined, signal);
    },
    async file(device: string, name: string, file: ProjectFile, headers: IncomingHttpHeaders, out: ProjectFileOutput, signal: AbortSignal) {
      const deadline = AbortSignal.timeout(25000);
      const transfer = AbortSignal.any([signal, deadline]);
      try {
        const response = await centerProjectFile(requireActor(), device + '/' + name, file.path,
          file.download, fileRequestHeaders(headers), transfer);
        try {
          out.start(response.statusCode ?? 502, fileResponseHeaders(response.headers));
          for await (const chunk of response) await out.write(chunk, transfer);
        } finally {
          if (!response.complete) response.destroy();
        }
      } catch (error) {
        if (deadline.aborted) throw new Problem(504, 'File read timed out');
        throw error;
      }
    },
    service(route: ServiceRoute, exchange: PreviewExchange) {
      const { device, project, port, path } = route;
      return proxyDaemonService(exchange, centerPreviewTarget(
        '/v1/projects/' + device + '/' + project + '/services/' + port + path, requireActor(),
      ));
    },
    prepareExec,
    async register(driver: Driver) {
      if (!registration) return;
      const { connection } = registration;
      const { signal } = registrationLifetime;
      try {
        const device = await waitForDeviceIdentity(connection, signal);
        const close = await runConnector(device, connection.credential, driver, { connection });
        if (signal.aborted) close();
        else stopRegistration = close;
      } catch {
        if (!signal.aborted) console.error('Could not register this device with the CoCell Server');
      }
    },
    close() {
      registrationLifetime.abort();
      stopRegistration?.();
    },
  };
}
