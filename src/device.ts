import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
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
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { daemonApi } from './api.ts';
import { configDir, createPrivate, readPrivate, systemConfigDir, writePrivate } from './config.ts';
import { addDefaultManager } from './manager/registration.ts';
import { cliLink, managedCliEntry } from './cli-update.ts';
import { hostProjects } from './drivers/host.ts';
import { commands } from './drivers/driver.ts';
import { validName } from './transport.ts';

const projectsDir = join(configDir, 'projects');

type DirectoryBinding = { name: string; cwd: string };

type Registration = {
  name: string;
  cwd: string;
  commands: { name: string; path: string }[];
  link?: true;
  internal?: true;
  completedAt?: number;
  bindings?: DirectoryBinding[];
};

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
  addDefaultManager(paths);
  return paths;
}

export function registeredProjects() {
  mkdirSync(projectsDir, { recursive: true, mode: 0o700 });
  let skipped = 0;
  return () => {
    const files = readdirSync(projectsDir)
      .filter((name) => name.endsWith('.json'))
      .sort();
    const links: { file: string; entry: Registration }[] = [];
    const projects = files.flatMap((file) => {
      try {
        const path = join(projectsDir, file);
        const item = readJSON(path) as Registration | undefined;
        if (!item || item.name + '.json' !== file) return [];
        if (item.link !== true) {
          const [project] = hostProjects([item]);
          if (item.internal === true) project.internal = true;
          if (typeof item.completedAt === 'number' && Number.isSafeInteger(item.completedAt)) project.lifecycle = {
            status: 'completed', completedAt: item.completedAt, managed: false,
          };
          return [project];
        }
        links.push({ file: path, entry: item });
      } catch {
        // Withdraw this project until its registration and directory are valid again.
      }
      return [];
    });
    const unavailable = files.length - projects.length - links.length;
    let count = unavailable;
    const registered = [...projects];
    for (const { file, entry } of links) {
      const bindings = Array.isArray(entry.bindings) ? entry.bindings : [];
      const availableBindings = [];
      for (const binding of bindings) {
        try {
          const known = projects.find(({ name }) => name === binding.name);
          if (known) {
            if (!known.aliasFor && known.cwd === binding.cwd) availableBindings.push(known);
            continue;
          }
          const [project] = hostProjects([{ ...binding, commands: entry.commands }]);
          if (project.cwd !== binding.cwd) continue;
          project.internal = true;
          projects.push(project);
          availableBindings.push(project);
        } catch { /* A binding is available again when its original directory returns. */ }
      }
      try {
        const [alias] = hostProjects([entry]);
        let target = [...availableBindings, ...registered].find((project) => project.cwd === alias.cwd &&
          project.commands.size === alias.commands.size &&
          [...alias.commands].every(([name, path]) => project.commands.get(name) === path));
        if (!target) {
          target = { ...alias, name: 'workspace-' + randomUUID(), internal: true };
          writePrivate(file, JSON.stringify({ ...entry, bindings: [...bindings, { name: target.name, cwd: target.cwd }] }) + '\n');
          projects.push(target);
        }
        projects.push({ ...alias, aliasFor: target.name });
      } catch {
        count++;
      }
    }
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

export function setWorkspaceRegistration(name: string, cwd: string, internal: boolean, now: number) {
  if (!validName(name)) throw Error('Invalid workspace name');
  const file = join(projectsDir, name + '.json');
  const entry = readJSON(file) as Registration | undefined;
  if (!entry || entry.name !== name || entry.cwd !== cwd || entry.link) return;
  const next = { ...entry,
    internal: internal ? true as const : undefined,
    completedAt: internal ? undefined : entry.completedAt ?? now,
  };
  if (entry.internal !== next.internal || entry.completedAt !== next.completedAt)
    writePrivate(file, JSON.stringify(next, null, 2) + '\n');
}

export function registerProject(data: Record<string, unknown>, binding?: DirectoryBinding) {
  if (typeof data.cwd !== 'string' || !data.cwd.startsWith('/') ||
      (data.name !== undefined && !validName(data.name)) ||
      (data.commands !== undefined && (!Array.isArray(data.commands) || !data.commands.every((item) => typeof item === 'string'))))
    throw Error('Expected a local project directory and command definitions');
  const requested = resolve(data.cwd);
  const cwd = realpathSync(requested);
  const link = cwd !== requested;
  const name = (data.name as string | undefined) ?? basename(link ? requested : cwd);
  if (binding && (!link || !validName(binding.name) || binding.name === name || binding.cwd !== cwd))
    throw Error('Invalid directory binding');
  const commands = ((data.commands as string[] | undefined) ?? ['pwd=/bin/pwd']).map((spec) => {
    const i = spec.indexOf('=');
    if (i <= 0) throw new Error('Expected --command NAME=/absolute/path');
    return { name: spec.slice(0, i), path: spec.slice(i + 1) };
  });
  const entry: Registration = { name, cwd: requested, commands, ...(link && { link: true }) };
  hostProjects([entry]);
  for (const command of commands) accessSync(command.path, constants.X_OK);
  const file = join(projectsDir, name + '.json');
  const existing = readJSON(file) as Registration | undefined;
  if (existing === undefined) {
    if (binding) entry.bindings = [binding];
    createPrivate(file, JSON.stringify(entry, null, 2) + '\n');
  } else if (existing?.name !== name || existing.cwd !== entry.cwd || existing.link !== entry.link ||
      JSON.stringify(existing.commands) !== JSON.stringify(commands))
    throw new Error(
      'Project name already registered. Use another --name or remove the old registration.',
    );
  else if (binding) {
    const registered = existing.bindings?.find(({ name }) => name === binding.name);
    if (registered && registered.cwd !== binding.cwd) throw Error('Directory binding already registered');
    if (!registered)
      writePrivate(file, JSON.stringify({ ...existing, bindings: [...existing.bindings ?? [], binding] }, null, 2) + '\n');
  }
  return { name, commands: commands.map((c) => c.name) };
}

const service = 'cocell-connector.service';
const serviceFile = join(systemConfigDir, 'systemd/user', service);

function systemdPath(path: string) {
  if (/[\x00-\x1f"\\$]/.test(path)) throw Error('Unsupported systemd install path');
  return '"' + path.replaceAll('%', '%%') + '"';
}

function serviceCommand(args: string[]) {
  if (args.some((arg) => /[\x00-\x20\x7f"\\$%;]/.test(arg))) throw Error('Unsupported systemd arguments');
  const entry = realpathSync(process.argv[1]);
  const suffix = ' connector' + (args.length ? ' ' + args.join(' ') : '');
  const useLink = existsSync(cliLink) && realpathSync(cliLink) === entry;
  if (entry.endsWith('/node_modules/@cocell/cli/dist/cli.js')) {
    // User systemd may not have npm or the active Node version on PATH.
    return [process.execPath, useLink ? cliLink : entry].map(systemdPath).join(' ') + suffix;
  }
  if (useLink) return '%h/.local/bin/cocell' + suffix;
  throw new Error('Run installed cocell connector for background mode');
}

function connectorUnit(command: string) {
  return `[Unit]
Description=CoCell Connector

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
}

function systemctl(...args: string[]) {
  execFileSync('systemctl', ['--user', ...args], { stdio: 'inherit', timeout: 90000 });
}

function userService(command: string, prepare: () => boolean) {
  if (process.platform !== 'linux')
    throw new Error(
      'Background mode requires Linux user systemd. Run cocell connector in the foreground on other systems.',
    );
  const contents = connectorUnit(command);
  systemctl('is-active', '--quiet', 'default.target');
  const previous = readPrivate(serviceFile);
  if (previous !== undefined && previous !== contents)
    throw new Error('Refusing to overwrite an existing systemd unit');
  const changed = prepare();
  if (previous === undefined) createPrivate(serviceFile, contents);
  systemctl('daemon-reload');
  if (changed) {
    systemctl('enable', service);
    systemctl('restart', service);
  } else systemctl('enable', '--now', service);
  console.log('Manage with systemctl --user status|stop|restart', service);
}

export function restartConnector() {
  if (process.platform !== 'linux') throw Error('cocell restart requires Linux user systemd');
  const fragment = execFileSync('systemctl', ['--user', 'show', service, '--property=FragmentPath', '--value'], {
    encoding: 'utf8', timeout: 10000,
  }).trim();
  if (!fragment) throw Error('Connector service is not installed. Run cocell connector --background first.');
  const oldUnit = fragment === serviceFile ? readPrivate(serviceFile) : undefined;
  const exec = /^ExecStart=("[^"\r\n]+") "([^"\r\n]+)"( connector[^\r\n]*)$/m.exec(oldUnit ?? '');
  if (!exec || oldUnit !== connectorUnit(exec[0].slice('ExecStart='.length)) ||
      !managedCliEntry(exec[2].replaceAll('%%', '%'))) {
    systemctl('restart', service);
    return;
  }
  if (!managedCliEntry(realpathSync(cliLink))) throw Error('Expected a managed CoCell installation');
  // Older CoCell units pinned a release directory. Preserve their Node path and Connector arguments.
  writePrivate(serviceFile, connectorUnit(exec[1] + ' ' + systemdPath(cliLink) + exec[3]));
  try {
    systemctl('daemon-reload');
    systemctl('restart', service);
  } catch (error) {
    writePrivate(serviceFile, oldUnit);
    systemctl('daemon-reload');
    systemctl('restart', service);
    throw error;
  }
}

export function backgroundConnector(args: string[], prepare: () => boolean) {
  for (const oldUnit of ['cocelld.service', 'cocell-device.service']) {
    try {
      execFileSync('systemctl', ['--user', 'is-active', '--quiet', oldUnit], { stdio: 'ignore' });
    } catch (error) {
      if ([3, 4].includes((error as { status?: number }).status ?? 0)) continue;
      throw error;
    }
    throw Error('Stop ' + oldUnit + ' before enabling ' + service);
  }
  return userService(serviceCommand(args), prepare);
}
