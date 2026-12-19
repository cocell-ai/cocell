import { lifecycle, type ProjectStorageFactory } from './projects.ts';
import { saveLocalDevice } from './config.ts';
import { readFileSync, statSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { WebSocket } from 'ws';
import { dial, fileReader, token, validName, type RemoteConnection } from './transport.ts';
import { host, hostProjects } from './drivers/host.ts';
import { DriverError, type Driver, type Project, type TerminalSize } from './drivers/driver.ts';
import { proxyPreview, validPort, validServicePath, type PreviewRequest } from './preview-stream.ts';
import { parseProjectOperation, performProjectOperation } from './project-operation.ts';

function terminalSize(value: unknown): TerminalSize {
  const { cols, rows } = value as TerminalSize;
  if (![cols, rows].every((n) => Number.isInteger(n) && n > 0 && n <= 65535))
    throw new Error('Invalid terminal size');
  return { cols, rows };
}

export async function launchExec(
  socket: WebSocket,
  driver: Driver,
  project: Project,
  path: string,
  raw: string,
) {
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

  if (size && !driver.supportsPty) {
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
    code = await driver.exec(project, path, args, {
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

export async function connect(file: string, mode = 'host') {
  if (!['host', 'cellbox'].includes(mode)) throw new Error('Expected host or cellbox driver');
  const credential = token('COCELL_DEVICE_TOKEN');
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
  if (!validName(config?.device)) throw new Error('Expected device name');
  const device = config.device;
  const initial = hostProjects(config.projects);
  const reload = typeof file === 'string' && statSync(file).isFile();
  const load = () => {
    if (!reload) return initial;
    const next = readConfig();
    if (next.device !== device) throw new Error('Restart to change device name');
    return hostProjects(next.projects);
  };
  if (mode === 'cellbox') {
    const { cellbox } = await import('./drivers/cellbox.ts');
    return runConnector(device, credential, cellbox(device, file, load));
  }
  if (config.previewPorts !== undefined && typeof config.previewPorts !== 'boolean')
    throw Error('Expected previewPorts to be a boolean');
  return runConnector(device, credential, host(load, config.previewPorts), {
    onRegistrationSent: (origin) => saveLocalDevice(device, origin),
  });
}

export async function runConnector(
  device: string,
  credential: string,
  driver: Driver & { projectStorage?: ProjectStorageFactory },
  {
    interval = 1000,
    onRegistrationSent,
    connection: remote,
  }: { interval?: number; onRegistrationSent?: (origin: string) => void; connection?: RemoteConnection } = {},
) {
  // The daemon owns the driver and its lifecycle store when it embeds a connection.
  const dir = remote ? undefined : process.env.COCELL_PROJECT_DIR;
  const localFiles = driver.localFiles;
  const preview = driver.preview;
  // Optional operator-supplied Host registration, independent of project templates.
  const spec = remote ? undefined : process.env.COCELL_FIXED_PROJECT;
  const project = spec ? hostProjects([JSON.parse(spec)])[0] : undefined;
  if (project) {
    project.localFiles = true;
    const base = driver;
    let conflict = false;
    driver = {
      ...base,
      async list() {
        const items = await base.list();
        const duplicate = items.some((p) => p.name === project.name || p.cwd === project.cwd);
        if (duplicate && !conflict) console.error('Fixed project skipped: registration conflict');
        conflict = duplicate;
        return duplicate ? items : [...items, project];
      },
    };
  }
  const managed = dir ? await lifecycle(device, driver, dir, project?.name, driver.projectStorage) : undefined;
  if (managed) driver = managed;
  let stopping = false;
  let control: WebSocket;
  let retry: NodeJS.Timeout;
  let delay = 500;
  function registeredReader(item: Project) {
    if (localFiles || item.localFiles)
      return fileReader(item.name, [...item.commands.keys()]);
  }
  function register() {
    const connection = dial('/register/' + device, credential, remote);
    control = connection;
    let projects = new Map<string, Project>();
    let refresh: NodeJS.Timeout;
    let last = '';
    async function publish() {
      try {
        const items = await driver.list();
        if (connection.readyState !== WebSocket.OPEN) return;
        projects = new Map(items.map((p) => [p.name, p]));
        const registration = JSON.stringify(
          items.map((item) => {
            const files = (registeredReader(item) || preview?.file?.(item, '', false)) ? true : undefined;
            const ports = preview?.ports(item);
            return {
              name: item.name,
              cwd: item.cwd,
              commands: [...item.commands.keys()],
              lifecycle: item.lifecycle,
              capabilities: files || ports ? { files, ports } : undefined,
            };
          }),
        );
        if (last !== registration)
          connection.send(registration, (error) => {
            if (error || !onRegistrationSent || connection.readyState !== WebSocket.OPEN) return;
            try {
              onRegistrationSent(new URL(connection.url).origin);
              onRegistrationSent = undefined;
            } catch {
              console.error('Could not save the local Host Connector identity');
            }
          });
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
      let request;
      try {
        request = JSON.parse(raw.toString());
      } catch {
        return control.terminate();
      }
      if (binary || !validName(request?.ticket)) return control.terminate();
      const operation = request.kind === 'projectOperation' ? parseProjectOperation(request) : undefined;
      if (request.kind !== undefined && !operation) return control.terminate();
      const socket = dial('/attach/' + device + '/' + request.ticket, credential, remote);
      sessions.add(socket);
      socket.once('close', () => sessions.delete(socket));
      if (operation) {
        socket.once('message', (data, binary) => {
          if (binary || data.toString() !== 'ready') return socket.close(1008, 'Invalid project request');
          if (stopping || socket.readyState !== WebSocket.OPEN || connection.readyState !== WebSocket.OPEN) return;
          socket.send(JSON.stringify(performProjectOperation(driver, operation)));
        });
        return;
      }
      const project = projects.get(request.project);
      const command =
        project?.commands.get(request.name) ??
        (project && validName(request.name) ? request.name : undefined);
      socket.once('message', (data) => {
        if (request.preview === 'service' || request.preview === 'file') {
          const current = projects.get(request.project);
          const status = current?.lifecycle?.status;
          if (!current || current.cwd !== request.cwd ||
              (status && status !== 'active' && status !== 'completed'))
            return socket.close(1008, 'Project unavailable');
          try {
            const input = JSON.parse(data.toString()) as PreviewRequest;
            const target = request.preview === 'service'
              ? validPort(request.port) && validServicePath(input.path) && preview?.service(current, request.port, input.path)
              : input.method === 'GET' && !input.upgrade && typeof input.path === 'string' &&
                preview?.file?.(current, input.path, request.download === true);
            if (!target) {
              socket.send(JSON.stringify({ status: 403, headers: {} }));
              socket.send('eof');
              return;
            }
            return proxyPreview(socket, input, target);
          } catch {
            return socket.close(1011, 'Project preview unavailable');
          }
        }
        if (request.file === true) {
          const current = projects.get(request.project);
          const status = current?.lifecycle?.status;
          const reader = current && registeredReader(current);
          if (
            !current ||
            current.cwd !== request.cwd ||
            !reader ||
            request.name !== reader ||
            (status && status !== 'active' && status !== 'completed')
          )
            return socket.close(1008, 'Project unavailable');
          return void launchExec(socket, driver, current, current.commands.get(reader)!, data.toString());
        }
        if (!project || !command) return socket.close(1008, 'Project unavailable');
        void launchExec(socket, driver, project, command, data.toString());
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
