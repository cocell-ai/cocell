import { join } from 'node:path';
import type { IncomingHttpHeaders } from 'node:http';
import type { WebSocket } from 'ws';
import type { ClientIdentity, DeviceInfo, ProjectInfo } from './api.ts';
import { configDir } from './config.ts';
import { launchExec } from './connector.ts';
import { proxyDaemonService, type PreviewExchange } from './daemon-preview.ts';
import { configuredDeviceCommands, registeredProjects, registerProject, unregisterProject } from './device.ts';
import { readHostProjectFile, registeredFileReader } from './device-files.ts';
import { deviceCommands, type Project } from './drivers/driver.ts';
import { host } from './drivers/host.ts';
import { Problem, projectOperationValue, type ProjectFile } from './management.ts';
import type { ServiceRoute } from './preview-http.ts';
import type { ProjectFileOutput } from './project-files.ts';
import { performProjectOperation, type ProjectOperation } from './project-operation.ts';
import { lifecycle } from './projects.ts';
import { deviceExecTarget } from './transport.ts';

export async function daemonLocal(previewPorts?: boolean) {
  const driver = await lifecycle(undefined, host(registeredProjects(), previewPorts, configuredDeviceCommands()),
    process.env.COCELL_PROJECT_DIR ?? join(configDir, 'lifecycle'));
  const startedAt = new Date().toISOString();
  let scan: NodeJS.Timeout | undefined;
  let refresh: Promise<Project[]> | undefined;
  const streams = new Set<{ project: Project; permits(project: Project): boolean; cancel(reason: Problem): void }>();
  let commands = new Map<string, string>();
  const deviceExecs = new Map<WebSocket, { command: string; path: string }>();

  function previewAvailable(project: Project) {
    const status = project.lifecycle?.status;
    return !status || status === 'active' || status === 'completed';
  }

  function availableReader(project: Project) {
    if (previewAvailable(project)) return registeredFileReader(driver, project);
  }

  function permitsService(project: Project) {
    return previewAvailable(project) && driver.preview?.ports(project) === true;
  }

  function projects() {
    return (refresh ??= driver.list().then((items) => {
      commands = deviceCommands(items, driver.deviceCommands);
      for (const [socket, { command, path }] of deviceExecs) {
        if (commands.get(command) !== path) socket.close(1008, 'Device command changed');
      }
      for (const stream of streams) {
        const current = items.find((item) => item.name === stream.project.name);
        if (!current || current.cwd !== stream.project.cwd || !stream.permits(current))
          stream.cancel(new Problem(409, 'Project unavailable'));
      }
      return items;
    }).finally(() => { refresh = undefined; }));
  }

  function describe(project: Project): ProjectInfo {
    const files = registeredFileReader(driver, project) ? true : undefined;
    const ports = driver.preview?.ports(project);
    return {
      device: 'local', project: project.name, cwd: project.cwd, commands: [...project.commands.keys()],
      lifecycle: project.lifecycle, online: true,
      ...(files || ports ? { capabilities: { files, ports } } : {}),
    };
  }

  async function find(name: string) {
    const project = (await projects()).find((item) => item.name === name);
    if (!project) throw new Problem(404, 'Unknown project');
    return project;
  }

  async function file(_device: string, name: string, file: ProjectFile, _headers: IncomingHttpHeaders, out: ProjectFileOutput, signal: AbortSignal) {
    const project = await find(name);
    const reader = availableReader(project);
    if (!reader) throw new Problem(409, 'Project file access unavailable');
    signal.throwIfAborted();
    const controller = new AbortController();
    const read = {
      project,
      permits: (current: Project) => availableReader(current) === reader,
      cancel: (reason: Problem) => controller.abort(reason),
    };
    streams.add(read);
    try {
      await readHostProjectFile(driver, project, file, out, AbortSignal.any([signal, controller.signal]));
    } finally {
      streams.delete(read);
    }
  }

  async function service(route: ServiceRoute, exchange: PreviewExchange) {
    const project = await find(route.project);
    const target = permitsService(project) && driver.preview?.service(project, route.port, route.path);
    if (!target) throw new Problem(409, 'Project port unavailable');
    const controller = new AbortController();
    const stream = { project, permits: permitsService, cancel: (reason: Problem) => controller.abort(reason) };
    streams.add(stream);
    const signal = exchange.signal ? AbortSignal.any([exchange.signal, controller.signal]) : controller.signal;
    try {
      await proxyDaemonService({ ...exchange, signal }, target);
    } finally {
      streams.delete(stream);
    }
  }

  return {
    driver,
    start() {
      // Keep lifecycle time-based operations running even when no CLI is connected.
      scan = setInterval(() => { void projects().catch(() => {}); }, 1000);
    },
    close() {
      clearInterval(scan);
      driver.close();
    },
    registerProject,
    unregisterProject(name: unknown) {
      if (typeof name === 'string' && driver.unregisterProject(name)) return;
      unregisterProject(name);
      if (typeof name === 'string') driver.forgetRegistration(name);
    },
    identity(): ClientIdentity {
      return { kind: 'device', id: 'local', role: 'admin' };
    },
    async deviceInfo(): Promise<DeviceInfo> {
      await projects();
      return { id: 'local', role: 'admin', online: true, commands: [...commands.keys()],
        createdAt: startedAt, lastSeenAt: startedAt, revokedAt: null };
    },
    async listProjects() {
      return (await projects()).map(describe);
    },
    async inspectProject(_device: string, name: string) {
      return describe(await find(name));
    },
    async changeProject(_device: string, operation: ProjectOperation, signal: AbortSignal) {
      await projects();
      if (!signal.aborted) return projectOperationValue(performProjectOperation(driver, operation));
    },
    file,
    service,
    async prepareExec(_device: string, name: string, command: string) {
      const project = name === deviceExecTarget ? undefined : await find(name);
      if (!project) await projects();
      const path = project ? project.commands.get(command) ?? command : commands.get(command);
      if (!path) throw new Problem(409, 'Device command unavailable or mapped to different paths');
      return (socket: WebSocket) => {
        if (!project) {
          deviceExecs.set(socket, { command, path });
          socket.once('close', () => deviceExecs.delete(socket));
        }
        socket.once('message', (data, binary) => {
          if (binary) return socket.close(1008, 'Invalid command arguments');
          void launchExec(socket, driver, project, path, data.toString());
        });
        socket.send('ready');
      };
    },
  };
}
