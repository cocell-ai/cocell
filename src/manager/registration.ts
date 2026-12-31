import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { readPrivate } from '../config.ts';
import { managedCliEntry } from '../cli-update.ts';
import { atomic, bin, check, cli, config, home, root } from './base.ts';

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
  const manager = join(implicit ? root : bin, 'cocell-manager');
  shim('cocell-manager', manager, process.execPath + ' ' + cli + ' manager --stdio');
  if (
    !configured.has('codex-app-server') &&
    (!implicit || (existsSync(join(root, 'packages/codex')) && existsSync(join(bin, 'codex'))))
  )
    shim(
      'codex-app-server',
      join(root, 'codex-app-server'),
      bin + '/codex app-server proxy --sock ' + home + '/.codex/cocell-app-server.sock',
    );
  if (
    !configured.has('claude-app-server') &&
    (!implicit || existsSync(join(root, 'host/node_modules/claude-app-server/src/main.ts')))
  )
    shim(
      'claude-app-server',
      join(root, 'claude-app-server'),
      process.execPath + ' ' + root + '/host/node_modules/claude-app-server/src/main.ts proxy',
    );
  return commands;
}

// Only advertise defaults on the managed host CLI. Keep explicit aliases and opt-outs across upgrades.
export function addDefaultManager(paths: Map<string, string>) {
  if (process.platform !== 'linux' || process.getuid?.() === 0 || paths.has('cocell-manager')) return;
  try {
    if (
      !existsSync(cli) ||
      !managedCliEntry(realpathSync(cli)) ||
      realpathSync(cli) !== realpathSync(process.argv[1]) ||
      !config().enabled
    )
      return;
    for (const [name, path] of managerCommands(paths, true)) paths.set(name, path);
  } catch {
    console.warn('Device management unavailable. Check local configuration and permissions.');
  }
}
