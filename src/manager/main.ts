import { configDir, readPrivate, writePrivate } from '../config.ts';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { existsSync, realpathSync, mkdtempSync, rmSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { tmpdir } from 'node:os';
import {
  atomic,
  bin,
  check,
  cli,
  component,
  components,
  config,
  ensure,
  Failure,
  home,
  read,
  root,
  run,
  save,
  services,
} from './base.ts';
import { content, fileOp } from './content.ts';
import { audit, enqueue, records, work } from './maintenance.ts';
import { latest, overview, version, diagnostics } from './status.ts';

function register(args: string[]) {
  check(process.platform === 'linux' && process.getuid?.() !== 0, '请以设备普通用户运行安装程序');
  check(
    [home, process.execPath].every((p) => /^\/[\w./-]+$/.test(p)),
    '安装路径不能包含空格或特殊字符',
  );
  const file = join(configDir, 'device-commands.json');
  const commands: { name: string; path: string }[] = JSON.parse(readPrivate(file) ?? '[]');
  check(Array.isArray(commands), '设备命令配置无效');
  const manager = join(bin, 'cocell-manager');
  const prev = commands.find((c) => c.name === 'cocell-manager');
  check(!prev || prev.path === manager, '已有同名管理工具');
  if (args[0] === 'disable') {
    save(join(root, 'access.json'), { enabled: false });
    const remaining = commands.filter(
      (c) =>
        c.name !== 'cocell-manager' &&
        !(['codex-app-server', 'claude-app-server'].includes(c.name) && c.path === join(root, c.name)),
    );
    writePrivate(file, JSON.stringify(remaining, null, 2));
    console.log('设备管理已关闭，请执行 cocell restart 刷新命令列表');
    return;
  }
  check(
    existsSync(cli) && realpathSync(cli) === realpathSync(process.argv[1]),
    '请使用 ~/.local/bin/cocell 启用设备管理',
  );
  ensure(root);
  const shim = (file: string, line: string) => atomic(file, '#!/bin/sh\nexec ' + line + '\n', 0o700);
  check(!existsSync(manager) || read(manager).includes(cli + ' manager --stdio'), '保留已有管理命令');
  shim(manager, process.execPath + ' ' + cli + ' manager --stdio');
  if (!prev) commands.push({ name: 'cocell-manager', path: manager });
  for (const name of ['codex-app-server', 'claude-app-server']) {
    if (commands.some((c) => c.name === name)) continue;
    const path = join(root, name);
    shim(
      path,
      name === 'codex-app-server'
        ? bin + '/codex app-server proxy --sock ' + home + '/.codex/cocell-app-server.sock'
        : process.execPath + ' ' + root + '/host/node_modules/claude-app-server/src/main.ts proxy',
    );
    commands.push({ name, path });
  }
  save(join(root, 'access.json'), {
    enabled: true,
    files: args.includes('--files'),
    terminal: args.includes('--terminal'),
  });
  writePrivate(file, JSON.stringify(commands, null, 2));
  console.log('设备管理已注册，请执行 cocell restart 使配置生效');
}
async function handle(x: any) {
  switch (x.op) {
    case 'diagnostics':
      return diagnostics();
    case 'overview':
      return overview();
    case 'versions':
      return Object.fromEntries(
        await Promise.all(components.map(async (c) => [c, await latest(c).catch(() => null)])),
      );
    case 'records':
      return records();
    case 'enqueue':
      return enqueue(x);
    case 'catalog':
    case 'settings':
    case 'export':
    case 'import':
    case 'delete':
      return content(x);
    case 'files':
    case 'read':
    case 'write':
      return fileOp(x);
    case 'logs': {
      const c = component(x.component);
      const out = await run('journalctl', [
        '--user',
        '--no-pager',
        '-u',
        services[c],
        '-n',
        '60',
        '-o',
        'json',
      ]);
      return out
        .split('\n')
        .filter(Boolean)
        .map((l) => {
          const e = JSON.parse(l);
          const message = String(e.MESSAGE || '');
          const safe =
            /^(Starting |Started |Stopped |Stopping |.*: (Failed with result|Main process exited|Consumed|Scheduled restart job)|Claude app server listening)/i.test(
              message,
            );
          return {
            at: Number(e.__REALTIME_TIMESTAMP) / 1000,
            priority: e.PRIORITY,
            message: safe ? message.slice(0, 200) : '应用日志内容已隐藏',
          };
        });
    }
    case 'auth': {
      const c = component(x.component);
      check(c === 'codex' || c === 'claude', 'Agent 无效');
      const ok = await run(c, c === 'codex' ? ['login', 'status'] : ['auth', 'status'], 12000).then(
        () => true,
        () => false,
      );
      return { message: ok ? '已登录' : '未检测到登录或 CLI 不可用' };
    }
    case 'probe': {
      const c = component(x.component);
      check(c === 'codex' || c === 'claude', 'Agent 无效');
      const dir = mkdtempSync(join(tmpdir(), 'cocell-model-'));
      const prompt = 'No tools. Reply only COCELL_OK';
      try {
        const out = await run(
          'env',
          [
            '-C',
            dir,
            c,
            ...(c === 'codex'
              ? ['exec', '--skip-git-repo-check', '--ephemeral', '--sandbox', 'read-only', prompt]
              : ['-p', '--no-session-persistence', '--tools', '', '--', prompt]),
          ],
          55000,
        );
        check(out.includes('COCELL_OK'), '模型未按预期应答');
        return { message: '模型已应答' };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    default:
      throw new Failure('操作无效');
  }
}
async function terminal(lines: AsyncIterable<string>) {
  check(config().terminal, '未启用终端');
  const pty = createRequire(realpathSync(cli))('node-pty');
  const term = pty.spawn('/bin/bash', ['-l'], {
    name: 'xterm-256color',
    cols: 90,
    rows: 28,
    cwd: home,
    env: {
      HOME: home,
      USER: process.env.USER,
      PATH: process.env.PATH,
      LANG: 'C.UTF-8',
      TERM: 'xterm-256color',
      XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
    },
  });
  term.onData((d: string) => {
    if (!process.stdout.write(d)) term.pause();
  });
  process.stdout.on('drain', () => term.resume());
  term.onExit(() => process.exit(0));
  try {
    for await (const line of lines) {
      check(line.length <= 65536, '终端输入过长');
      const f = JSON.parse(line);
      if (typeof f.data === 'string') term.write(f.data);
      if (
        Number.isInteger(f.cols) &&
        Number.isInteger(f.rows) &&
        f.cols >= 2 &&
        f.cols <= 500 &&
        f.rows >= 2 &&
        f.rows <= 200
      )
        term.resize(f.cols, f.rows);
    }
  } finally {
    term.kill();
  }
}
export async function manager(args: string[]) {
  if (
    (args[0] === 'enable' && args.slice(1).every((a) => ['--terminal', '--files'].includes(a))) ||
    (args[0] === 'disable' && args.length === 1)
  )
    return register(args);
  return execute(args).catch((e) => {
    if (args[0] !== '--stdio') throw e;
    process.stdout.write(
      JSON.stringify({ error: e instanceof Failure ? e.message : '操作失败，请检查设备服务、配置和权限' }) +
        '\n',
    );
    process.stdin.destroy();
  });
}
async function execute(args: string[]) {
  if (args[0] === '--scheduled') {
    const c = component(args[1]);
    if (await version(c)) await enqueue({ id: randomUUID(), action: 'update', mode: 'idle', component: c });
    return;
  }
  if (args[0] === '--job') return work(args[1]);
  check(
    args[0] === '--stdio' && args.length === 1,
    '用法 cocell manager enable [--files] [--terminal] 或 cocell manager disable',
  );
  check(config().enabled, '设备管理未启用');
  let size = 0;
  const limit = (chunk: Buffer) => {
    if ((size += chunk.length) > 2 * 1024 * 1024) process.exit(1);
  };
  process.stdin.on('data', limit);
  const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
  const first = await lines.next();
  const input = JSON.parse(first.value);
  if (input.op === 'terminal') {
    process.stdin.off('data', limit);
    return terminal(lines);
  }
  let result;
  try {
    result = await handle(input);
  } catch (e) {
    try {
      audit(input, false);
    } catch {}
    throw e;
  }
  try {
    audit(input, true);
  } catch {
    /* Never repeat a completed mutation if its audit write fails. */
  }
  process.stdout.write(JSON.stringify({ result }) + '\n');
  process.stdin.destroy();
}
