import { acpCommands, deviceAcpWorkspace, launchAcp } from './acp-process.ts';
import { lifecycle } from './projects.ts';
import { readConnectorRequest, readPreviewFrame } from './connector-request.ts';
import { deviceIdentity, savedRegistration, waitForDeviceIdentity } from './daemon-config.ts';
import { pairConnector } from './pair-connector.ts';
import { lifecycleDir, workspacesDir } from './config.ts';
import { readFileSync, statSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { WebSocket } from 'ws';
import { connectionUrl, deviceAcpTarget, deviceExecTarget, dial, token, type RemoteConnection } from './transport.ts';
import { deviceFileCapabilities, hostFileReader, streamHostProjectFile } from './device-files.ts';
import { execRecents, recentsCommand } from './device-recents.ts';
import { host, hostProjects } from './drivers/host.ts';
import { commands, deviceCommands, projectCommand, DriverError, type Driver, type IO, type Project, type TerminalSize } from './drivers/driver.ts';
import { proxyPreview } from './preview-stream.ts';
import { performProjectOperation } from './project-operation.ts';

function terminalSize(value: unknown): TerminalSize {
  const { cols, rows } = value as TerminalSize;
  if (![cols, rows].every((n) => Number.isInteger(n) && n > 0 && n <= 65535))
    throw new Error('Invalid terminal size');
  return { cols, rows };
}

export function launchExec(socket: WebSocket, driver: Driver, project: Project | undefined, path: string, raw: string) {
  return runExec(socket, raw, (args, io) => driver.exec(project, path, args, io), driver.supportsPty);
}

export function launchRecents(socket: WebSocket, device: string,
  projects: () => Iterable<Project> | Promise<Iterable<Project>>, raw: string) {
  return runExec(socket, raw, (args, io) => execRecents(device, projects, args, io));
}

async function runExec(socket: WebSocket, raw: string, execute: (args: string[], io: IO) => Promise<number>,
  supportsPty?: boolean) {
  let args;
  let size: TerminalSize | undefined;
  let resize: ((size: TerminalSize) => void) | undefined;
  try {
    const request = JSON.parse(raw);
    if (Array.isArray(request)) args = request;
    else {
      size = terminalSize(request.tty);
      args = request.args;
    }
    if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string' || arg.includes('\0'))) {
      throw new Error();
    }
  } catch {
    return socket.close(1008, 'Invalid command arguments');
  }

  if (size && !supportsPty) {
    socket.send(Buffer.from('\x02PTY unavailable on this device. Use exec without -it.\n'));
    socket.send('125');
    return;
  }
  const controller = new AbortController();
  const stdin = new PassThrough();
  socket.once('close', () => controller.abort('SIGTERM'));
  socket.on('message', (data: Buffer, binary) => {
    if (binary) {
      if (stdin.writable && !stdin.write(data)) {
        socket.pause();
        stdin.once('drain', () => socket.resume());
      }
      return;
    }
    const control = data.toString();
    if (control === 'eof') stdin.end();
    else if (control === 'SIGINT' || control === 'SIGTERM') controller.abort(control);
    else if (resize) {
      try {
        resize(terminalSize(JSON.parse(control)));
      } catch {
        socket.close(1008, 'Invalid terminal resize');
      }
    } else socket.close(1008, 'Invalid control');
  });
  function output(fd: 1 | 2, chunk: Buffer) {
    return new Promise<void>((resolve) => {
      if (socket.readyState !== WebSocket.OPEN) return resolve();
      socket.send(Buffer.concat([Buffer.from([fd]), chunk]), (err) => {
        if (err) socket.terminate();
        resolve();
      });
    });
  }
  let code;
  try {
    code = await execute(args, {
      stdin,
      output,
      signal: controller.signal,
      tty: size && {
        ...size,
        onResize(listener) {
          resize = listener;
        },
      },
    });
  } catch (error) {
    controller.abort('SIGTERM');
    const message = error instanceof DriverError ? error.message : 'Execution failed';
    await output(2, Buffer.from(message + '\n'));
    code = 125;
  } finally {
    stdin.destroy();
    socket.resume();
  }
  if (socket.readyState === WebSocket.OPEN) socket.send(String(code));
}

export async function connect(file: string) {
  function readConfig() {
    const contents = readFileSync(file, 'utf8');
    let config;
    try {
      config = JSON.parse(contents);
    } catch {
      throw new Error('Invalid Connector JSON');
    }

    return config;
  }
  const config = readConfig();
  if (config.previewPorts !== undefined && typeof config.previewPorts !== 'boolean')
    throw Error('Expected previewPorts to be a boolean');
  const env = process.env;
  const saved = env.COCELL_DEVICE_TOKEN === undefined ? savedRegistration()?.connection : undefined;
  const url = connectionUrl('/', env.COCELL_URL ?? saved?.url).origin;
  if (saved && (url !== saved.url || env.COCELL_CLIENT_CERT || env.COCELL_CLIENT_KEY))
    throw Error('Supply a device token when overriding saved connection settings');
  const connection = saved ?? (env.COCELL_DEVICE_TOKEN === undefined && env.COCELL_URL
    ? await pairConnector(url, env.COCELL_CLIENT_CERT, env.COCELL_CLIENT_KEY, config.previewPorts, config.device)
    : {
        url, credential: token('COCELL_DEVICE_TOKEN'),
        cert: env.COCELL_CLIENT_CERT, key: env.COCELL_CLIENT_KEY,
      });
  env.COCELL_URL = connection.url;
  if (connection.cert) env.COCELL_CLIENT_CERT = connection.cert;
  if (connection.key) env.COCELL_CLIENT_KEY = connection.key;
  const device = await (saved ? waitForDeviceIdentity : deviceIdentity)(connection);
  function projects(config: { device?: string; projects: unknown }) {
    if (config.device !== undefined && config.device !== device)
      throw new DriverError('Project configuration does not match the authenticated device');
    return hostProjects(config.projects);
  }
  const initial = projects(config);
  const reload = typeof file === 'string' && statSync(file).isFile();
  const load = () => {
    if (!reload) return initial;
    return projects(readConfig());
  };
  return runConnector(device, connection.credential, host(load, config.previewPorts, commands(config.commands ?? [])));
}

export async function runConnector(
  device: string,
  credential: string,
  driver: Driver,
  {
    interval = 1000,
    connection: remote,
  }: { interval?: number; connection?: RemoteConnection } = {},
) {
  // The daemon owns the driver and its lifecycle store when it embeds a connection.
  const preview = driver.preview;
  const managed = !remote && (process.env.COCELL_PROJECT_DIR || process.env.COCELL_WORKSPACES_DIR)
    ? await lifecycle(device, driver, lifecycleDir, workspacesDir) : undefined;
  if (managed) driver = managed;
  deviceAcpWorkspace(driver.deviceCommands, true);
  let stopping = false;
  let control: WebSocket;
  let retry: NodeJS.Timeout;
  let delay = 500;
  function register() {
    const connection = dial('/register/' + device, credential, remote);
    control = connection;
    let projects = new Map<string, Project>();
    let paths = new Map<string, string>();
    let advertiseDeviceCommands = false;
    connection.once('upgrade', (response) => {
      advertiseDeviceCommands = response.headers['x-cocell-device-commands'] === '1';
    });
    const acpSessions = new Map<WebSocket, { project: string; cwd: string; agent: string; path: string }>();
    const deviceExecs = new Map<WebSocket, { command: string; path: string }>();
    let refresh: NodeJS.Timeout;
    let last = '';
    const workspace = () => deviceAcpWorkspace(driver.deviceCommands);
    async function publish() {
      try {
        const items = await driver.list();
        if (connection.readyState !== WebSocket.OPEN) return;
        projects = new Map(items.map((p) => [p.name, p]));
        paths = deviceCommands(items, driver.deviceCommands);
        const acpWorkspace = workspace();
        for (const [socket, { command, path }] of deviceExecs) {
          if (paths.get(command) !== path) socket.close(1008, 'Device command changed');
        }
        for (const [socket, { project, cwd, agent, path }] of acpSessions) {
          const current = project === deviceAcpTarget ? acpWorkspace : projects.get(project);
          if (!current || current.cwd !== cwd || acpCommands(current, driver.deviceCommands).get(agent) !== path)
            socket.close(1008, 'ACP project or command changed');
        }
        const snapshot = items.map((item) => {
          const files = deviceFileCapabilities(driver, item);
          const ports = preview?.ports(item);
          return {
            name: item.name,
            cwd: item.cwd,
            aliasFor: item.aliasFor,
            internal: item.internal,
            commands: [...item.commands.keys()],
            acpAgents: [...acpCommands(item, driver.deviceCommands).keys()],
            lifecycle: item.lifecycle,
            capabilities: files || ports ? { ...files, ports } : undefined,
          };
        });
        const registration = JSON.stringify(advertiseDeviceCommands
          ? {
            projects: snapshot,
            commands: [...new Set([...paths.keys(), recentsCommand])],
            acpWorkspace: acpWorkspace && { cwd: acpWorkspace.cwd, agents: [...acpWorkspace.commands.keys()] },
          } : snapshot);
        if (last !== registration) connection.send(registration);
        last = registration;
      } catch (error) {
        if (connection.readyState !== WebSocket.OPEN) return;
        console.error(error instanceof DriverError ? error.message : 'Project discovery failed');
        // A failed scan is not an authoritative empty project snapshot.
        projects.clear();
        connection.close(1011, 'Project discovery failed');
        return;
      }
      refresh = setTimeout(publish, interval);
    }
    const sessions = new Set<WebSocket>();
    control.once('unexpected-response', (_, response) => {
      if (response.statusCode === 401 || response.statusCode === 403) {
        console.error('Connector authentication rejected');
        if (!remote) process.exitCode = 1;
        stopping = true;
      }
      response.destroy();
      control.terminate();
    });
    control.on('open', () => {
      void publish();
      delay = 500;
    });
    control.on('message', (raw, binary) => {
      const request = !binary && readConnectorRequest(raw.toString());
      if (!request) return connection.terminate();
      const socket = dial('/attach/' + device + '/' + request.ticket, credential, remote);
      sessions.add(socket);
      socket.once('close', () => {
        sessions.delete(socket);
        deviceExecs.delete(socket);
        acpSessions.delete(socket);
      });
      socket.once('message', async (data, binary) => {
        if (stopping || socket.readyState !== WebSocket.OPEN || connection.readyState !== WebSocket.OPEN) return;
        if (binary) return socket.close(1008, 'Invalid request payload');
        const text = data.toString();
        if (request.kind === 'projectOperation') {
          if (text !== 'ready') return socket.close(1008, 'Invalid project request');
          return socket.send(JSON.stringify(performProjectOperation(driver, { project: request.project, action: request.action })));
        }
        if (request.kind === 'exec') {
          if (request.project === deviceExecTarget) {
            if (request.command === recentsCommand) {
              const acpWorkspace = workspace();
              return void launchRecents(socket, device,
                () => acpWorkspace ? [...projects.values(), acpWorkspace] : projects.values(), text);
            }
            const path = paths.get(request.command);
            if (!path) return socket.close(1008, 'Device command unavailable or mapped to different paths');
            deviceExecs.set(socket, { command: request.command, path });
            return void launchExec(socket, driver, undefined, path, text);
          }
          const project = projects.get(request.project);
          if (!project) return socket.close(1008, 'Project unavailable');
          const command = projectCommand(project, request.command, driver.deviceCommands);
          return void launchExec(socket, driver, project, command, text);
        }
        if (request.kind === 'acp') {
          const requested = request.project === deviceAcpTarget ? workspace() : projects.get(request.project);
          const current = requested?.aliasFor ? projects.get(requested.aliasFor) : requested;
          const path = current && acpCommands(current, driver.deviceCommands).get(request.agent);
          if (text !== 'ready' || !current || current.cwd !== request.cwd || !path)
            return socket.close(1008, 'ACP project or command unavailable');
          acpSessions.set(socket, { project: current.name, cwd: current.cwd, agent: request.agent, path });
          return void launchAcp(socket, driver, current, path);
        }
        const input = readPreviewFrame(text, request);
        if (!input) return socket.close(1008, 'Invalid preview request');
        try {
          const current = request.kind === 'file'
            ? (await driver.list()).find((project) => project.name === request.project)
            : projects.get(request.project);
          if (socket.readyState !== WebSocket.OPEN) return;
          const status = current?.lifecycle?.status;
          if (!current || current.cwd !== request.cwd || (status && status !== 'active' && status !== 'completed')) {
            if (request.kind !== 'file') return socket.close(1008, 'Project unavailable');
            socket.send(JSON.stringify({ status: 409, headers: { 'content-type': 'application/json' } }));
            socket.send(Buffer.from(JSON.stringify({ error: 'Project file access unavailable' })));
            socket.send('eof');
            return;
          }
          if (request.kind === 'file' && hostFileReader(driver, current))
            return void streamHostProjectFile(socket, driver, current, request, input.headers);
          const target = request.kind === 'service'
            ? preview?.service(current, request.port, request.path)
            : preview?.file?.(current, request.path, request.download);
          if (!target) {
            socket.send(JSON.stringify({ status: request.kind === 'file' && driver.localFiles ? 409 : 403, headers: {} }));
            socket.send('eof');
            return;
          }
          return proxyPreview(socket, input, target);
        } catch {
          return socket.close(1011, 'Project preview unavailable');
        }
      });
    });
    control.on('close', (code, reason) => {
      clearTimeout(refresh);
      for (const socket of sessions) socket.terminate();
      if (stopping) return managed?.close();
      if (code === 1008) {
        console.error(reason.toString());
        if (!remote) process.exitCode = 1;
        managed?.close();
        return;
      }
      console.error('Disconnected, retrying in', delay, 'ms');
      retry = setTimeout(register, delay);
      delay = Math.min(delay * 2, 15000);
    });
  }
  try {
    register();
  } catch (error) {
    managed?.close();
    throw error;
  }
  function shutdown() {
    stopping = true;
    clearTimeout(retry);
    managed?.close();
    control.terminate();
  }
  if (!remote) {
    process.once('SIGTERM', shutdown);
    process.once('SIGINT', shutdown);
  }
  return shutdown;
}
