import { execFileSync } from 'node:child_process';
import {
  accessSync,
  constants,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { configDir, deviceFile, clientSettings, readPrivate, saveLocalDevice, writePrivate } from './config.ts';
import { runConnector } from './connector.ts';
import { host, hostProjects } from './drivers/host.ts';
import { connectionOptions, validName, validToken } from './transport.ts';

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

function createPrivate(file: string, data: string) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + '.' + process.pid + '.tmp';
  writeFileSync(temp, data, { mode: 0o600, flag: 'wx' });
  try {
    linkSync(temp, file);
  } finally {
    unlinkSync(temp);
  }
}

function managedProjects() {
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

export function project(args: string[]) {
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
    unlinkSync(join(projectsDir, target + '.json'));
    console.log('Unregistered', target);
    return;
  }
  if (action !== 'add' || !target || positionals.length !== 2)
    throw new Error('Expected project add DIR or project remove NAME');
  const cwd = realpathSync(target);
  const name = values.name ?? basename(cwd);
  const commands = (values.command ?? ['pwd=/bin/pwd']).map((spec) => {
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
  else if (JSON.stringify(existing) !== JSON.stringify(entry))
    throw new Error(
      'Project name already registered. Use another --name or remove the old registration.',
    );
  console.log('Registered', name, 'with', commands.map((c) => c.name).join(', '));
}

const service = 'cocell-device.service';
function serviceCommand() {
  const entry = realpathSync(process.argv[1]);
  if (entry.endsWith('/node_modules/@cocell/cli/dist/cli.js')) {
    // User systemd may not have npm or the active Node version on PATH.
    const paths = [process.execPath, entry].map((path) => {
      if (/[\x00-\x1f"\\$]/.test(path)) throw new Error('Unsupported systemd install path');
      return '"' + path.replaceAll('%', '%%') + '"';
    });
    return paths.join(' ') + ' connect';
  }
  const bin = join(homedir(), '.local/bin/cocell');
  if (existsSync(bin) && realpathSync(bin) === entry) return '%h/.local/bin/cocell connect';
  throw new Error('Run the installed cocell CLI for background mode');
}

function background(settings: object, previewPorts: boolean | undefined) {
  if (process.platform !== 'linux')
    throw new Error(
      'Background mode requires Linux user systemd. Use foreground connect on other systems.',
    );
  const unit = join(dirname(configDir), 'systemd/user', service);
  const contents = `[Unit]
Description=CoCell Host Connector

[Service]
ExecStart=${serviceCommand()}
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
  const saved = readJSON(deviceFile);
  let changed = false;
  if (saved === undefined) {
    createPrivate(deviceFile, JSON.stringify({ ...settings, previewPorts }, null, 2) + '\n');
  } else {
    const { previewPorts: previousPreview, ...connection } = saved;
    if (JSON.stringify(connection) !== JSON.stringify(settings))
      throw new Error(
        'Device settings already exist. Update ' + deviceFile + ' and restart the service.',
      );
    if (previewPorts !== undefined && previewPorts !== (previousPreview !== false)) {
      writePrivate(deviceFile, JSON.stringify({ ...connection, previewPorts }, null, 2) + '\n');
      changed = true;
    }
  }
  if (previous === undefined) createPrivate(unit, contents);
  systemctl('daemon-reload');
  if (changed) {
    systemctl('enable', service);
    systemctl('restart', service);
  } else systemctl('enable', '--now', service);
  console.log('Manage with systemctl --user status|stop|restart', service);
}

export function device(args: string[]) {
  const { values } = parseArgs({
    args,
    allowNegative: true,
    options: {
      device: { type: 'string' },
      token: { type: 'string' },
      server: { type: 'string' },
      background: { type: 'boolean' },
      'preview-ports': { type: 'boolean' },
    },
  });
  const env = process.env;
  const supplied =
    values.token === '-'
      ? readFileSync(0, 'utf8').trim()
      : (values.token ?? env.COCELL_DEVICE_TOKEN);
  const saved = supplied === undefined ? readJSON(deviceFile) : undefined;
  if (
    saved &&
    (values.device ||
      values.server ||
      env.COCELL_URL ||
      env.COCELL_CLIENT_CERT ||
      env.COCELL_CLIENT_KEY)
  )
    throw new Error('Supply a device token when overriding saved connection settings');
  const client = !saved && !values.server && !env.COCELL_URL ? clientSettings() : undefined;
  const token = supplied ?? saved?.token ?? client?.COCELL_DEVICE_TOKEN;
  const device =
    values.device ??
    saved?.device ??
    (supplied === undefined ? client?.COCELL_DEVICE_ID : undefined) ??
    'local';
  if (!validName(device) || !validToken(token))
    throw new Error('Expected a device name and token. Use connect --device NAME --token -');
  const url =
    values.server ?? env.COCELL_URL ?? saved?.url ?? client?.COCELL_URL ?? 'ws://127.0.0.1:7310';
  if (
    typeof url !== 'string' ||
    !URL.canParse(url) ||
    new URL(url).origin !== url.replace(/\/$/, '')
  )
    throw new Error('Expected a ws:// or wss:// server origin');
  const cert = env.COCELL_CLIENT_CERT ?? saved?.cert ?? client?.COCELL_CLIENT_CERT;
  const key = env.COCELL_CLIENT_KEY ?? saved?.key ?? client?.COCELL_CLIENT_KEY;
  env.COCELL_URL = url;
  if (cert) env.COCELL_CLIENT_CERT = resolve(cert);
  if (key) env.COCELL_CLIENT_KEY = resolve(key);
  connectionOptions('/');
  if (values.background)
    return background({
      device,
      token,
      url,
      cert: env.COCELL_CLIENT_CERT,
      key: env.COCELL_CLIENT_KEY,
    }, values['preview-ports']);
  env.COCELL_DEVICE_TOKEN = token;
  const previewPorts = values['preview-ports'] ?? (saved?.previewPorts !== false);
  runConnector(device, token, host(managedProjects(), previewPorts), {
    onRegistrationSent: (origin) => saveLocalDevice(device, origin),
  });
}
