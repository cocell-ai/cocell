import { execFileSync } from 'node:child_process';
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  unlinkSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { daemonApi } from './api.ts';
import { configDir, createPrivate, deviceFile, clientSettings, readPrivate, systemConfigDir, writePrivate } from './config.ts';
import { deviceIdentity, serverOrigin, waitForDeviceIdentity } from './daemon-config.ts';
import { pairConnector } from './pair-connector.ts';
import { runConnector } from './connector.ts';
import { host, hostProjects } from './drivers/host.ts';
import { commands } from './drivers/driver.ts';
import { validName, validToken } from './transport.ts';

const projectsDir = join(configDir, 'projects');

function readJSON(file: string) {
  const contents = readPrivate(file);
  if (contents === undefined) return;
  try {
    return JSON.parse(contents);
  } catch {
    throw new Error('Invalid JSON in ' + file);
  }
}

export function configuredDeviceCommands() {
  const paths = commands(readJSON(join(configDir, 'device-commands.json')) ?? []);
  for (const path of paths.values()) accessSync(path, constants.X_OK);
  return paths;
}

export function registeredProjects() {
  mkdirSync(projectsDir, { recursive: true, mode: 0o700 });
  let skipped = 0;
  return () => {
    const files = readdirSync(projectsDir)
      .filter((name) => name.endsWith('.json'))
      .sort();
    const projects = files.flatMap((file) => {
      try {
        const item = readJSON(join(projectsDir, file));
        if (item?.name + '.json' === file) return hostProjects([item]);
      } catch {
        // Withdraw this project until its registration and directory are valid again.
      }
      return [];
    });
    const count = files.length - projects.length;
    if (count !== skipped) console.error('Unavailable project registrations:', count);
    skipped = count;
    return projects;
  };
}

export async function project(args: string[], socketPath: string) {
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    options: { name: { type: 'string' }, command: { type: 'string', multiple: true } },
  });
  const [action, target] = positionals;
  if (
    action === 'remove' &&
    positionals.length === 2 &&
    validName(target) &&
    !values.name &&
    !values.command
  ) {
    await daemonApi(socketPath, 'local/registrations', 'DELETE', { name: target });
    console.log('Unregistered', target);
    return;
  }
  if (action !== 'add' || !target || positionals.length !== 2)
    throw new Error('Expected project add DIR or project remove NAME');
  const result = await daemonApi<{ name: string; commands: string[] }>(socketPath, 'local/registrations', 'POST', {
    cwd: resolve(target), name: values.name, commands: values.command,
  });
  console.log('Registered', result.name, 'with', result.commands.join(', '));
}

export function unregisterProject(name: unknown) {
  if (!validName(name)) throw Error('Expected a project name');
  unlinkSync(join(projectsDir, name + '.json'));
}

export function registerProject(data: Record<string, unknown>) {
  if (typeof data.cwd !== 'string' || !data.cwd.startsWith('/') ||
      (data.name !== undefined && !validName(data.name)) ||
      (data.commands !== undefined && (!Array.isArray(data.commands) || !data.commands.every((item) => typeof item === 'string'))))
    throw Error('Expected a local project directory and command definitions');
  const cwd = realpathSync(data.cwd);
  const name = (data.name as string | undefined) ?? basename(cwd);
  const commands = ((data.commands as string[] | undefined) ?? ['pwd=/bin/pwd']).map((spec) => {
    const i = spec.indexOf('=');
    if (i <= 0) throw new Error('Expected --command NAME=/absolute/path');
    return { name: spec.slice(0, i), path: spec.slice(i + 1) };
  });
  const entry = { name, cwd, commands };
  hostProjects([entry]);
  for (const command of commands) accessSync(command.path, constants.X_OK);
  const file = join(projectsDir, name + '.json');
  const existing = readJSON(file);
  if (existing === undefined) createPrivate(file, JSON.stringify(entry, null, 2) + '\n');
  else if (existing?.name !== name || existing.cwd !== cwd || JSON.stringify(existing.commands) !== JSON.stringify(commands))
    throw new Error(
      'Project name already registered. Use another --name or remove the old registration.',
    );
  return { name, commands: commands.map((c) => c.name) };
}

const service = 'cocell-device.service';
function serviceCommand(program = 'cocell', args = ['connect']) {
  if (args.some((arg) => /[\x00-\x20\x7f"\\$%;]/.test(arg))) throw Error('Unsupported systemd arguments');
  const entry = realpathSync(process.argv[1]);
  const script = program === 'cocell' ? 'cli.js' : 'cocelld.js';
  const suffix = args.length ? ' ' + args.join(' ') : '';
  if (entry.endsWith('/node_modules/@cocell/cli/dist/' + script)) {
    // User systemd may not have npm or the active Node version on PATH.
    const paths = [process.execPath, entry].map((path) => {
      if (/[\x00-\x1f"\\$]/.test(path)) throw new Error('Unsupported systemd install path');
      return '"' + path.replaceAll('%', '%%') + '"';
    });
    return paths.join(' ') + suffix;
  }
  const bin = join(homedir(), '.local/bin', program);
  if (existsSync(bin) && realpathSync(bin) === entry) return '%h/.local/bin/' + program + suffix;
  throw new Error('Run installed ' + program + ' for background mode');
}

function userService(service: string, description: string, command: string, prepare: () => boolean) {
  if (process.platform !== 'linux')
    throw new Error(
      'Background mode requires Linux user systemd. Use foreground connect on other systems.',
    );
  const unit = join(systemConfigDir, 'systemd/user', service);
  const contents = `[Unit]
Description=${description}

[Service]
ExecStart=${command}
Restart=on-failure
RestartSec=5
RestartPreventExitStatus=1
UMask=0077
UnsetEnvironment=COCELL_DATABASE_URL COCELL_WEB_TOKEN COCELL_TOKEN COCELL_DEVICE_TOKENS COCELL_DEVICE_TOKEN COCELL_URL COCELL_CLIENT_CERT COCELL_CLIENT_KEY

[Install]
WantedBy=default.target
`;
  function systemctl(...args: string[]) {
    execFileSync('systemctl', ['--user', ...args], { stdio: 'inherit' });
  }
  systemctl('is-active', '--quiet', 'default.target');
  const previous = readPrivate(unit);
  if (previous !== undefined && previous !== contents)
    throw new Error('Refusing to overwrite an existing systemd unit');
  const changed = prepare();
  if (previous === undefined) createPrivate(unit, contents);
  systemctl('daemon-reload');
  if (changed) {
    systemctl('enable', service);
    systemctl('restart', service);
  } else systemctl('enable', '--now', service);
  console.log('Manage with systemctl --user status|stop|restart', service);
}

export function backgroundDaemon(args: string[], prepare: () => boolean) {
  let legacyActive = false;
  try {
    execFileSync('systemctl', ['--user', 'is-active', '--quiet', service], { stdio: 'ignore' });
    legacyActive = true;
  } catch (error) {
    if (![3, 4].includes((error as { status?: number }).status ?? 0)) throw error;
  }
  if (legacyActive) throw Error('Stop the active ' + service + ' before enabling cocelld.service');
  return userService('cocelld.service', 'CoCell daemon', serviceCommand('cocelld', args), prepare);
}

function background(settings: { token: string; url: string; cert?: string; key?: string }, previewPorts: boolean | undefined) {
  return userService(service, 'CoCell Host Connector', serviceCommand(), () => {
    const saved = readJSON(deviceFile);
    if (saved === undefined) {
      createPrivate(deviceFile, JSON.stringify({ ...settings, previewPorts }, null, 2) + '\n');
    } else {
      const { previewPorts: previousPreview, token, url, cert, key } = saved;
      const connection = { token, url, cert, key };
      if (JSON.stringify(connection) !== JSON.stringify(settings))
        throw new Error(
          'Device settings already exist. Update ' + deviceFile + ' and restart the service.',
        );
      if (previewPorts !== undefined && previewPorts !== (previousPreview !== false)) {
        writePrivate(deviceFile, JSON.stringify({ ...connection, previewPorts }, null, 2) + '\n');
        return true;
      }
    }
    return false;
  });
}

export async function device(args: string[]) {
  const { values } = parseArgs({
    args,
    allowNegative: true,
    options: {
      token: { type: 'string' },
      server: { type: 'string' },
      background: { type: 'boolean' },
      'preview-ports': { type: 'boolean' },
    },
  });
  const env = process.env;
  const configuredServer = values.server ?? env.COCELL_URL;
  const supplied =
    values.token === '-'
      ? readFileSync(0, 'utf8').trim()
      : (values.token ?? env.COCELL_DEVICE_TOKEN);
  const saved = supplied === undefined ? readJSON(deviceFile) : undefined;
  if (
    saved &&
    ((configuredServer && serverOrigin(configuredServer) !== serverOrigin(saved.url)) ||
      env.COCELL_CLIENT_CERT ||
      env.COCELL_CLIENT_KEY)
  )
    throw new Error('Supply a device token when overriding saved connection settings');
  const client = !saved && !values.server && !env.COCELL_URL ? clientSettings() : undefined;
  let token = supplied ?? saved?.token ?? client?.COCELL_DEVICE_TOKEN;
  const url = serverOrigin(values.server ?? env.COCELL_URL ?? saved?.url ?? client?.COCELL_URL ?? 'ws://127.0.0.1:7310');
  const cert = env.COCELL_CLIENT_CERT ?? saved?.cert ?? client?.COCELL_CLIENT_CERT;
  const key = env.COCELL_CLIENT_KEY ?? saved?.key ?? client?.COCELL_CLIENT_KEY;
  env.COCELL_URL = url;
  if (cert) env.COCELL_CLIENT_CERT = resolve(cert);
  if (key) env.COCELL_CLIENT_KEY = resolve(key);
  if (token === undefined && configuredServer)
    token = (await pairConnector(url, env.COCELL_CLIENT_CERT, env.COCELL_CLIENT_KEY, values['preview-ports'])).credential;
  if (!validToken(token)) throw new Error('Expected a device token or a Server URL for pairing');
  const resolveDevice = saved && !values.background ? waitForDeviceIdentity : deviceIdentity;
  const device = await resolveDevice({
    url, credential: token, cert: env.COCELL_CLIENT_CERT, key: env.COCELL_CLIENT_KEY,
  });
  if (values.background)
    return background({
      token,
      url,
      cert: env.COCELL_CLIENT_CERT,
      key: env.COCELL_CLIENT_KEY,
    }, values['preview-ports']);
  env.COCELL_DEVICE_TOKEN = token;
  const previewPorts = values['preview-ports'] ?? (saved?.previewPorts !== false);
  return runConnector(device, token, host(registeredProjects(), previewPorts, configuredDeviceCommands()));
}
