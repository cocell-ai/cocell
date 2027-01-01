import { accessSync, constants, existsSync, realpathSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { readPrivate } from '../config.ts';
import { managedCliEntry } from '../cli-update.ts';
import { atomic, bin, check, cli, config, home, hostPath, managedGemini, pathEnv, root } from './base.ts';

function available(command: string) {
  return pathEnv.split(':').some(dir => {
    if (!dir.startsWith('/')) return false;
    try {
      const file = join(dir, command);
      accessSync(file, constants.X_OK);
      return statSync(file).isFile();
    } catch { return false; }
  });
}

export function managerCommands(configured: ReadonlyMap<string, string>, implicit = false) {
  check(
    [home, process.execPath].every((p) => /^\/[\w./-]+$/.test(p)),
    '安装路径不能包含空格或特殊字符',
  );
  const commands = new Map<string, string>();
  function shim(name: string, path: string, line: string) {
    const contents = '#!/bin/sh\nexec ' + line + '\n';
    const previous = readPrivate(path);
    if (previous !== contents) {
      if (name === 'cocell-manager')
        check(
          previous === undefined || previous.endsWith(' ' + cli + ' manager --stdio\n'),
          '保留已有管理命令',
        );
      atomic(path, contents, 0o700);
    }
    commands.set(name, path);
  }
  const runtime = 'env PATH="' + bin + ':' + dirname(process.execPath) + ':$PATH" ';
  const manager = join(implicit ? root : bin, 'cocell-manager');
  shim('cocell-manager', manager, process.execPath + ' ' + cli + ' manager --stdio');
  if (
    !configured.has('codex-app-server') &&
    existsSync(join(root, 'packages/codex')) && existsSync(join(bin, 'codex'))
  )
    shim(
      'codex-app-server',
      join(root, 'codex-app-server'),
      runtime + bin + '/codex app-server proxy --sock ' + home + '/.codex/cocell-app-server.sock',
    );
  if (!configured.has('claude-app-server') && existsSync(hostPath))
    shim(
      'claude-app-server',
      join(root, 'claude-app-server'),
      process.execPath + ' ' + hostPath + ' proxy',
    );
  // Refresh on Connector startup so both updates and removals are reflected.
  // The proxy accepts --list-sessions and a cwd as separate arguments.
  const proxy = join(import.meta.dirname, 'gemini-acp.mjs');
  if (!configured.has('gemini-acp') && existsSync(proxy) && available('gemini') &&
      (!implicit || managedGemini())) {
    shim('gemini-acp', join(root, 'gemini-acp'),
      runtime + process.execPath + ' ' + proxy + ' "$@"');
  }
  return commands;
}

// Only advertise defaults on the managed host CLI. Keep explicit aliases and opt-outs across upgrades.
export function addDefaultManager(paths: Map<string, string>) {
  if (process.platform !== 'linux' || process.getuid?.() === 0) return;
  const explicit = paths.get('cocell-manager');
  if (explicit && explicit !== join(bin, 'cocell-manager')) return;
  try {
    if (
      !existsSync(cli) ||
      !managedCliEntry(realpathSync(cli)) ||
      realpathSync(cli) !== realpathSync(process.argv[1]) ||
      !config().enabled
    )
      return;
    // Older explicit registrations saved generated aliases, including absent tools.
    // Keep user-provided paths intact and rediscover the managed ones on every start.
    for (const name of ['codex-app-server', 'claude-app-server'])
      if (paths.get(name) === join(root, name)) paths.delete(name);
    for (const [name, path] of managerCommands(paths, !explicit)) paths.set(name, path);
  } catch {
    console.warn('Device management unavailable. Check local configuration and permissions.');
  }
}
