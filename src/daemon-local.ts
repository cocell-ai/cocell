import { join } from 'node:path';
import type { WebSocket } from 'ws';
import type { ClientIdentity, DeviceInfo, ProjectInfo } from './api.ts';
import { configDir } from './config.ts';
import { launchExec } from './connector.ts';
import { managedProjects, registerProject, unregisterProject } from './device.ts';
import type { Project } from './drivers/driver.ts';
import { host } from './drivers/host.ts';
import { Problem, projectOperationValue } from './management.ts';
import { performProjectOperation, type ProjectOperation } from './project-operation.ts';
import { lifecycle } from './projects.ts';

export async function daemonLocal(device: string, previewPorts?: boolean) {
  const driver = await lifecycle(device, host(managedProjects(), previewPorts),
    process.env.COCELL_PROJECT_DIR ?? join(configDir, 'lifecycle'));
  const startedAt = new Date().toISOString();
  let scan: NodeJS.Timeout | undefined;
  let refresh: Promise<Project[]> | undefined;

  function projects() {
    return (refresh ??= driver.list().finally(() => { refresh = undefined; }));
  }

  function describe(project: Project): ProjectInfo {
    return {
      device: 'local', project: project.name, cwd: project.cwd, commands: [...project.commands.keys()],
      lifecycle: project.lifecycle, online: true,
    };
  }

  async function find(name: string) {
    const project = (await projects()).find((item) => item.name === name);
    if (!project) throw new Problem(404, 'Unknown project');
    return project;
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
    unregisterProject,
    identity(): ClientIdentity {
      return { kind: 'device', id: 'local', role: 'admin' };
    },
    deviceInfo(): DeviceInfo {
      return { id: 'local', role: 'admin', online: true, createdAt: startedAt, lastSeenAt: startedAt, revokedAt: null };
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
    async prepareExec(_device: string, name: string, command: string) {
      const project = await find(name);
      return (socket: WebSocket) => {
        socket.once('message', (data, binary) => {
          if (binary) return socket.close(1008, 'Invalid command arguments');
          void launchExec(socket, driver, project, project.commands.get(command) ?? command, data.toString());
        });
        socket.send('ready');
      };
    },
  };
}
