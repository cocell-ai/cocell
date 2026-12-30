import type { IncomingHttpHeaders } from 'node:http';
import type { WebSocket } from 'ws';
import { acpCommands, deviceAcpWorkspace, launchAcp } from './acp-process.ts';
import type { ClientIdentity, DeviceInfo, ProjectInfo } from './api.ts';
import { lifecycleDir, workspacesDir } from './config.ts';
import { launchExec, launchRecents } from './connector.ts';
import { recentsCommand } from './device-recents.ts';
import { proxyDaemonService, type PreviewExchange } from './daemon-preview.ts';
import { configuredDeviceCommands, registeredProjects, registerProject, unregisterProject } from './device.ts';
import { readHostProjectFile, hostFileReader } from './device-files.ts';
import { deviceCommands, projectCommand, type Project } from './drivers/driver.ts';
import { host } from './drivers/host.ts';
import { Problem, projectOperationValue, type ProjectFile } from './management.ts';
import type { ServiceRoute } from './preview-http.ts';
import type { ProjectFileOutput } from './project-files.ts';
import { performProjectOperation, type ProjectOperation } from './project-operation.ts';
import { lifecycle } from './projects.ts';
import { deviceAcpTarget, deviceExecTarget } from './transport.ts';
import { weeklyWorkspace } from './weekly-workspace.ts';

export async function daemonLocal(previewPorts?: boolean) {
  const driver = await lifecycle(undefined, host(registeredProjects(), previewPorts, configuredDeviceCommands()),
    lifecycleDir, workspacesDir);
  const workspace = () => deviceAcpWorkspace(driver.deviceCommands);
  const weekly = weeklyWorkspace();
  const startedAt = new Date().toISOString();
  let scan: NodeJS.Timeout | undefined;
  let refresh: Promise<Project[]> | undefined;
  const services = new Set<{ project: Project; cancel(reason: Problem): void }>();
  let commands = new Map<string, string>();
  const deviceExecs = new Map<WebSocket, { command: string; path: string }>();
  const acpSessions = new Map<WebSocket, { project: Project; agent: string; path: string }>();

  function previewAvailable(project: Project) {
    const status = project.lifecycle?.status;
    return !status || status === 'active' || status === 'completed';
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
      for (const [socket, { project, agent, path }] of acpSessions) {
        const current = project.name === deviceAcpTarget ? workspace() : items.find((item) => item.name === project.name);
        if (!current || current.cwd !== project.cwd || acpCommands(current, driver.deviceCommands).get(agent) !== path)
          socket.close(1008, 'ACP project or command changed');
      }
      for (const stream of services) {
        const current = items.find((item) => item.name === stream.project.name);
        if (!current || current.cwd !== stream.project.cwd || !permitsService(current))
          stream.cancel(new Problem(409, 'Project unavailable'));
      }
      return items;
    }).finally(() => { refresh = undefined; }));
  }

  function describe(project: Project): ProjectInfo {
    const files = hostFileReader(driver, project) ? true : undefined;
    const ports = driver.preview?.ports(project);
    return {
      device: 'local', project: project.name, cwd: project.cwd, commands: [...project.commands.keys()],
      aliasFor: project.aliasFor,
      lifecycle: project.lifecycle, online: true,
      ...(files || ports ? { capabilities: { files, ports } } : {}),
    };
  }

  async function find(name: string) {
    const project = (await projects()).find((item) => item.name === name);
    if (!project) throw new Problem(404, 'Unknown project');
    return project;
  }

  async function file(_device: string, name: string, file: ProjectFile, headers: IncomingHttpHeaders, out: ProjectFileOutput, signal: AbortSignal) {
    await readHostProjectFile(driver, await find(name), file, headers, out, signal);
  }

  async function service(route: ServiceRoute, exchange: PreviewExchange) {
    const project = await find(route.project);
    const target = permitsService(project) && driver.preview?.service(project, route.port, route.path);
    if (!target) throw new Problem(409, 'Project port unavailable');
    const controller = new AbortController();
    const stream = { project, cancel: (reason: Problem) => controller.abort(reason) };
    services.add(stream);
    const signal = exchange.signal ? AbortSignal.any([exchange.signal, controller.signal]) : controller.signal;
    try {
      await proxyDaemonService({ ...exchange, signal }, target);
    } finally {
      services.delete(stream);
    }
  }

  return {
    driver,
    weekly,
    start() {
      // Keep lifecycle time-based operations running even when no CLI is connected.
      const update = () => {
        weekly.refresh();
        void projects().catch(() => {});
      };
      update();
      scan = setInterval(update, 1000);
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
      return { id: 'local', role: 'admin', online: true, commands: [...new Set([...commands.keys(), recentsCommand])],
        createdAt: startedAt, lastSeenAt: startedAt, revokedAt: null };
    },
    async listProjects() {
      return (await projects()).filter((project) => !project.internal).map(describe);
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
    async acpRoutes() {
      const routes = (await projects()).flatMap((project) => Array.from(acpCommands(project, driver.deviceCommands).keys(),
        (agent) => ({ device: 'local', project: project.name, agent,
          ...(project.aliasFor && { workspaceProject: project.aliasFor }),
          ...(project.internal && { cwd: project.cwd, capabilities: describe(project).capabilities }),
        })));
      const work = workspace();
      return work ? [...routes, ...Array.from(work.commands.keys(),
        (agent) => ({ device: 'local', project: deviceAcpTarget, agent, cwd: work.cwd }))] : routes;
    },
    async prepareAcp(name: string, agent: string) {
      const requested = name === deviceAcpTarget ? workspace() : await find(name);
      const project = requested?.aliasFor ? await find(requested.aliasFor) : requested;
      if (!project) throw new Problem(404, 'Unknown ACP route');
      const path = acpCommands(project, driver.deviceCommands).get(agent);
      if (!path) throw new Problem(404, 'Unknown ACP route');
      return (socket: WebSocket) => {
        acpSessions.set(socket, { project, agent, path });
        socket.once('close', () => acpSessions.delete(socket));
        void launchAcp(socket, driver, project, path, false);
      };
    },
    async prepareExec(_device: string, name: string, command: string) {
      if (name === deviceExecTarget && command === recentsCommand) {
        return (socket: WebSocket) => {
          socket.once('message', (data, binary) => {
            if (binary) return socket.close(1008, 'Invalid command arguments');
            void launchRecents(socket, 'local', async () => {
              const items = await projects();
              const work = workspace();
              return work ? [...items, work] : items;
            }, data.toString());
          });
          socket.send('ready');
        };
      }
      const project = name === deviceExecTarget ? undefined : await find(name);
      if (!project) await projects();
      const path = project ? projectCommand(project, command, driver.deviceCommands) : commands.get(command);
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
