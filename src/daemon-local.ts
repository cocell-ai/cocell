import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { IncomingHttpHeaders } from 'node:http';
import type { WebSocket } from 'ws';
import type { ClientIdentity, DeviceInfo, ProjectInfo } from './api.ts';
import { configDir } from './config.ts';
import { launchExec } from './connector.ts';
import { proxyDaemonService, type PreviewExchange } from './daemon-preview.ts';
import { managedProjects, registerProject, unregisterProject } from './device.ts';
import type { Project } from './drivers/driver.ts';
import { host } from './drivers/host.ts';
import { Problem, projectOperationValue, type ProjectFile } from './management.ts';
import type { ServiceRoute } from './preview-http.ts';
import { fileDownloadHeaders, projectFileLimit, projectFileStderrLimit, projectFileTimeout, type ProjectFileOutput } from './project-files.ts';
import { performProjectOperation, type ProjectOperation } from './project-operation.ts';
import { lifecycle } from './projects.ts';
import { fileReader } from './transport.ts';

export async function daemonLocal(device: string, previewPorts?: boolean) {
  const driver = await lifecycle(device, host(managedProjects(), previewPorts),
    process.env.COCELL_PROJECT_DIR ?? join(configDir, 'lifecycle'));
  const startedAt = new Date().toISOString();
  let scan: NodeJS.Timeout | undefined;
  let refresh: Promise<Project[]> | undefined;
  const streams = new Set<{ project: Project; permits(project: Project): boolean; cancel(reason: Problem): void }>();

  function readerPath(project: Project) {
    const name = fileReader(project.name, [...project.commands.keys()]);
    return name && project.commands.get(name);
  }

  function previewAvailable(project: Project) {
    const status = project.lifecycle?.status;
    return !status || status === 'active' || status === 'completed';
  }

  function availableReader(project: Project) {
    if (previewAvailable(project)) return readerPath(project);
  }

  function permitsService(project: Project) {
    return previewAvailable(project) && driver.preview?.ports(project) === true;
  }

  function projects() {
    return (refresh ??= driver.list().then((items) => {
      for (const stream of streams) {
        const current = items.find((item) => item.name === stream.project.name);
        if (!current || current.cwd !== stream.project.cwd || !stream.permits(current))
          stream.cancel(new Problem(409, 'Project unavailable'));
      }
      return items;
    }).finally(() => { refresh = undefined; }));
  }

  function describe(project: Project): ProjectInfo {
    const files = readerPath(project) ? true : undefined;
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
    let failure: Problem | undefined;
    function abort() { controller.abort('SIGTERM'); }
    function cancel(reason: Problem) {
      failure ??= reason;
      abort();
    }

    const read = { project, permits: (current: Project) => availableReader(current) === reader, cancel };
    streams.add(read);
    signal.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => cancel(new Problem(504, 'File read timed out')), projectFileTimeout);
    const stdin = new PassThrough();
    stdin.end();
    const chunks: Buffer[] = [];
    let size = 0;
    let stderr = 0;
    let started = false;
    let running = true;
    function start() {
      if (!started) out.start(200, fileDownloadHeaders(file.path));
      started = true;
    }
    try {
      const code = await driver.exec(project, reader, [file.download ? 'read' : 'list', file.path || '.'], {
        stdin, signal: controller.signal,
        async output(fd, bytes) {
          controller.signal.throwIfAborted();
          if (fd === 2) {
            if ((stderr += bytes.length) > projectFileStderrLimit)
              throw new Problem(502, 'Invalid file response');
            return;
          }
          if (!bytes.length) return;
          if ((size += bytes.length) > projectFileLimit)
            throw new Problem(413, 'File or directory exceeds limit');
          if (file.download) {
            start();
            await out.write(bytes, controller.signal);
          } else chunks.push(bytes);
        },
      });
      running = false;
      controller.signal.throwIfAborted();
      if (code === 3) throw new Problem(404, 'File unavailable');
      if (code === 4) throw new Problem(413, 'File or directory exceeds limit');
      if (code !== 0) throw new Problem(502, 'File read failed');
      if (file.download) return start();
      let entries;
      try {
        entries = JSON.parse(Buffer.concat(chunks, size).toString());
      } catch {
        throw new Problem(502, 'Invalid directory response');
      }
      if (!Array.isArray(entries)) throw new Problem(502, 'Invalid directory response');
      out.start(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      await out.write(Buffer.from(JSON.stringify(entries)), controller.signal);
    } catch (error) {
      if (running) abort();
      throw failure ?? (error instanceof Problem ? error : new Problem(502, 'File read failed'));
    } finally {
      streams.delete(read);
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      stdin.destroy();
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
    file,
    service,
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
