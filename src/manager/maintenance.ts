import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import {
  cpSync,
  existsSync,
  lstatSync,
  readlinkSync,
  realpathSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, dirname } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  atomic,
  bin,
  cli,
  check,
  component,
  ctl,
  ensure,
  Failure,
  home,
  hostEntry,
  hostPath,
  json,
  pathEnv,
  read,
  root,
  run,
  save,
  services,
  state,
  units,
  type Component,
} from './base.ts';
import { latest, packages, repos, sessions, version } from './status.ts';

const auditActions = ['settings', 'skill', 'mcp', 'write', 'probe', 'delete'] as const;
const actions = [
  'install',
  'update',
  'rollback',
  'remove',
  'restart',
  'start',
  'stop',
  'enable',
  'disable',
  'automatic',
  'manual',
] as const;
const modes = ['idle', 'now', 'force'];
type Job = {
  id: string;
  component: Component;
  action: (typeof actions)[number] | (typeof auditActions)[number];
  version?: string;
  requestedVersion?: string;
  mode: string;
  started: number;
  updated: number;
  status: string;
  message: string;
};
const jobs = join(root, 'jobs');
const rollback = (c: Component) => join(root, c + '.rollback.json');
const link = (c: Component) => (c === 'host' ? join(root, 'host') : join(bin, c));
const jobFile = (id: string) => join(jobs, id + '.json');
const drop = (c: Component) => join(units, services[c] + '.service.d', '70-cocell-' + c + '.conf');
const unit = (c: Component) => join(units, services[c] + '.service');
const managed = '# Managed by cocell-manager\n';
function timerBase(c: Component) {
  return 'cocell-auto-update-' + c;
}
async function schedule(c: Component, on: boolean) {
  const base = timerBase(c);
  const timer = base + '.timer';
  if (!on) {
    await ctl('disable', '--now', timer);
    return;
  }
  check(await version(c), '未安装组件不能启用自动更新');
  const service = join(units, base + '.service');
  for (const path of [service, join(units, timer)])
    check(!existsSync(path) || read(path).startsWith(managed), '已存在同名用户服务');
  atomic(
    service,
    managed +
      '[Service]\nType=oneshot\nExecStart=' +
      process.execPath +
      ' ' +
      cli +
      ' manager --scheduled ' +
      c +
      '\n',
  );
  atomic(
    join(units, timer),
    managed +
      '[Timer]\nOnCalendar=*-*-* 03:00:00\nRandomizedDelaySec=30m\nPersistent=true\n[Install]\nWantedBy=timers.target\n',
  );
  await ctl('daemon-reload');
  await ctl('enable', '--now', timer);
}
const validVersion = (c: Component, v: string) =>
  c in packages ? /^\d{1,4}\.\d{1,4}\.\d{1,6}$/.test(v) : /^[a-f0-9]{40}$/.test(v);
const unitName = (id: string) => 'cocell-maintenance-' + id;
function report(job: Job, status: string, message: string) {
  Object.assign(job, { status, message, updated: Date.now() });
  save(jobFile(job.id), job);
}
export function audit(x: any, ok: boolean) {
  const action = x.op === 'import' ? x.kind : x.op;
  if (!auditActions.includes(action)) return;
  const c = x.op === 'write' ? 'cocell' : component(x.component);
  ensure(jobs);
  const job: Job = {
    id: randomUUID(),
    started: Date.now(),
    updated: Date.now(),
    status: '',
    message: '',
    mode: 'now',
    component: c,
    action,
  };
  report(job, ok ? 'success' : 'failed', ok ? '操作完成' : '操作未完成');
}
export function records(): Job[] {
  if (!existsSync(jobs)) return [];
  return readdirSync(jobs)
    .filter((n) => /^[a-f0-9-]+\.json$/.test(n))
    .map((n) => json(join(jobs, n)) as Job)
    .sort((a, b) => b.started - a.started)
    .slice(0, 60)
    .map((job) => {
      if (['waiting', 'running', 'queued'].includes(job.status) && Date.now() - job.updated > 15 * 60_000)
        return { ...job, status: 'unknown', message: '任务失联，请检查服务和实际版本' };
      return job;
    });
}
export async function enqueue(input: any) {
  const c = component(input.component);
  const { id, action, mode, version: v } = input;
  check(typeof id === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id), '任务编号无效');
  check(actions.includes(action) && modes.includes(mode), '操作或更新策略无效');
  check(
    !(c === 'cocell' && ['install', 'remove', 'stop', 'disable'].includes(action)),
    '不能远程断开唯一管理通道',
  );
  check(services[c] || !['start', 'stop', 'restart', 'enable', 'disable'].includes(action),
    '按需启动的组件没有独立服务');
  check(!v || (typeof v === 'string' && validVersion(c, v)), '请使用正式版本或完整发布 SHA');
  ensure(jobs);
  const job: Job = {
    component: c,
    id,
    action,
    version: v || undefined,
    requestedVersion: v || undefined,
    mode,
    started: Date.now(),
    updated: Date.now(),
    status: 'queued',
    message: '已提交',
  };
  try {
    writeFileSync(jobFile(id), JSON.stringify(job), { flag: 'wx', mode: 0o600 });
  } catch (e: any) {
    if (e.code !== 'EEXIST') throw e;
    const previous = json(jobFile(id));
    check(
      previous.action === action &&
        previous.component === c &&
        previous.requestedVersion === job.requestedVersion &&
        previous.mode === mode,
      '重复的任务编号',
    );
    return previous;
  }
  try {
    await run(
      'systemd-run',
      [
        '--user',
        '--collect',
        '--quiet',
        '--unit=' + unitName(id),
        '--property=RuntimeMaxSec=25h',
        '--property=UMask=0077',
        '--setenv=PATH=' + pathEnv,
        '/usr/bin/flock',
        '-w',
        '300',
        join(root, 'maintenance.lock'),
        process.execPath,
        cli,
        'manager',
        '--job',
        id,
      ],
      8000,
    );
  } catch {
    report(job, 'failed', '启动后台任务失败，请检查用户 systemd');
  }
  return json(jobFile(id));
}
async function download(url: string, max: number) {
  const r = await fetch(url, { signal: AbortSignal.timeout(45000) });
  check(r.ok && r.body, '发布包下载失败');
  const parts: Buffer[] = [];
  let n = 0;
  for await (const chunk of r.body as any) {
    n += chunk.length;
    check(n <= max, '发布包过大');
    parts.push(chunk);
  }
  return Buffer.concat(parts);
}
async function install(c: Component, v: string, tmp: string) {
  const args = [
    'install',
    '--no-audit',
    '--no-fund',
    '--prefix',
    tmp,
    '--registry=https://registry.npmjs.org',
  ];
  if (c === 'cocell') {
    const url = 'https://github.com/' + repos.cocell + '/releases/download/cli-' + v + '/cocell-cli.tgz';
    const checksum = (await download(url + '.sha256', 1024)).toString().trim().split(/\s/)[0];
    const bytes = await download(url, 32 << 20);
    check(createHash('sha256').update(bytes).digest('hex') === checksum, 'CoCell 发布包校验失败');
    const file = join(tmp, 'release.tgz');
    atomic(file, bytes);
    await run('npm', [...args, file], 180000);
    unlinkSync(file);
  } else if (c === 'host') {
    await run(
      'npm',
      [...args, '--ignore-scripts', ...(read(drop('claude')).startsWith(managed) ? ['--omit=optional'] : []),
        'https://codeload.github.com/' + repos.host + '/tar.gz/' + v],
      600000,
    );
    // Node's native TypeScript loader refuses sources below node_modules.
    // Keep npm's dependency tree in place and run the app from its own root.
    renameSync(join(tmp, 'node_modules/claude-app-server'), join(tmp, 'claude-app-server'));
    check(existsSync(join(tmp, hostEntry)), 'Claude 服务包缺少入口');
  } else {
    await run('npm', [...args, packages[c] + '@' + v], 180000);
  }
}
async function prepare(c: Component, v: string) {
  check(validVersion(c, v), '不支持的发布版本');
  // Old host packages kept the entry under node_modules. Never reuse or mutate
  // one of those directories when reinstalling the same commit.
  const parent = c === 'cocell' ? join(home, '.local/share/cocell/client')
    : c === 'host' ? join(root, 'packages/host/standalone') : join(root, 'packages', c);
  ensure(parent);
  const dest = join(parent, c === 'cocell' ? 'release-' + v : v);
  const rel =
    c === 'cocell' ? 'node_modules/@cocell/cli/dist/cli.js' : c === 'host' ? '' : 'node_modules/.bin/' + c;
  if (!existsSync(dest)) {
    const tmp = mkdtempSync(join(parent, '.staging-'));
    try {
      await install(c, v, tmp);
      renameSync(tmp, dest);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
  const path = join(dest, rel);
  if (c === 'host') {
    await run(process.execPath, ['--check', join(path, hostEntry)]);
  } else {
    const out = await run(path, ['--version'], 15000);
    if (c !== 'cocell') check(out.match(/\d+\.\d+\.\d+/)?.[0] === v, '版本验证失败');
    else {
      check(existsSync(join(dirname(path), 'manager/main.js')), '目标版本不含设备管理，保留当前版本');
      let hadPty = false;
      try {
        createRequire(realpathSync(cli))('node-pty');
        hadPty = true;
      } catch {}
      if (hadPty) {
        const req = createRequire(path);
        try {
          req('node-pty');
        } catch {
          // Some devices have no compiler. Only reuse the same installed native dependency.
          const prior = createRequire(realpathSync(cli));
          const wanted = req('../package.json').optionalDependencies?.['node-pty'];
          const destination = join(dest, 'node_modules/node-pty');
          check(
            wanted && prior('node-pty/package.json').version === wanted && !existsSync(destination),
            '新版本缺少兼容的 node-pty，保留当前版本',
          );
          cpSync(dirname(prior.resolve('node-pty/package.json')), destination, { recursive: true });
          try {
            req('node-pty');
          } catch {
            throw new Failure('终端模块验证失败，保留当前版本');
          }
        }
      }
    }
  }
  return path;
}
function point(file: string, target: string | null) {
  ensure(dirname(file));
  const current = lstatSync(file, { throwIfNoEntry: false });
  check(!current || current.isSymbolicLink(), '保留现有普通文件，请先手动迁移为软链接');
  if (!target) {
    if (current) unlinkSync(file);
    return;
  }
  const tmp = file + '.' + randomUUID();
  symlinkSync(target, tmp);
  renameSync(tmp, file);
}
function savedFile(path: string, contents: string) {
  if (contents) atomic(path, contents);
  else if (existsSync(path)) unlinkSync(path);
}
function capture(c: Component, v: string) {
  const file = link(c);
  const st = lstatSync(file, { throwIfNoEntry: false });
  check(!st || st.isSymbolicLink(), '当前路径不是软链接，无法安全切换');
  return { version: v, path: st ? readlinkSync(file) : null,
    override: services[c] ? read(drop(c)) : '', unit: services[c] ? read(unit(c)) : '' };
}
function restore(c: Component, old: ReturnType<typeof capture>) {
  point(link(c), old.path);
  if (services[c] && c !== 'cocell') {
    savedFile(drop(c), old.override);
    if (read(unit(c)).startsWith(managed) || (!existsSync(unit(c)) && old.unit.startsWith(managed)))
      savedFile(unit(c), old.unit);
  }
}
function setupService(c: Component) {
  if (!services[c] || c === 'cocell') return;
  const codex = c === 'codex';
  const server = codex
    ? link('codex') + ' app-server --listen unix://' + home + '/.codex/cocell-app-server.sock'
    : process.execPath + ' ' + hostPath + ' serve';
  const file = unit(c);
  if (!existsSync(file) && (codex || c === 'host')) {
    if (codex) ensure(join(home, '.codex'));
    atomic(
      file,
      managed +
        '[Unit]\nDescription=CoCell ' +
        services[c] +
        '\n[Service]\nEnvironment=PATH=' + bin + ':' + dirname(process.execPath) +
        ':/usr/local/bin:/usr/bin:/bin\nExecStart=' + server +
        '\nRestart=on-failure\nUMask=0077\n[Install]\nWantedBy=default.target\n',
    );
  }
  if (c === 'host') atomic(drop(c), managed + '[Service]\nExecStart=\nExecStart=' + server + '\n');
  if (c === 'claude')
    atomic(drop(c), managed + '[Service]\nEnvironment=CLAUDE_CODE_EXECUTABLE=' + link(c) + '\n');
}
async function ready(c: Component) {
  await sleep(1000);
  for (let i = 0; i < 10; i++) {
    if ((await state(c)).state === 'active') return;
    await sleep(500);
  }
  throw new Failure('重启后服务不健康');
}
async function guard(job: Job) {
  if (job.mode === 'force' || ['start', 'enable', 'disable'].includes(job.action)) return;
  const c = job.component;
  const targets: Component[] = c === 'cocell' ? ['codex', 'claude', 'gemini'] : [c];
  for (;;) {
    const all = await Promise.all(targets.map((c) => sessions(c)));
    check(
      all.every((x) => x !== null),
      '无法确认运行状态，请检查 App Server 版本或手动选择强制模式',
    );
    if (!all.flat().some((s) => s?.busy || s?.pending)) return;
    check(job.mode === 'idle', '有任务或审批未完成，未执行');
    check(Date.now() - job.started < 86400000, '等待空闲超过一天');
    report(job, 'waiting', '等待生成和审批结束');
    await sleep(15000);
  }
}
async function restart(c: Component) {
  if (c === 'cocell') await run(cli, ['restart'], 40000);
  else await ctl('restart', services[c]);
  await ready(c);
}
async function perform(job: Job) {
  const c = job.component,
    action = job.action;
  report(job, 'running', '检查版本和服务状态');
  if (action === 'automatic' || action === 'manual') {
    await schedule(c, action === 'automatic');
    return action === 'automatic' ? '已开启每日空闲更新' : '已关闭自动更新';
  }
  const current = await version(c);
  let target = '';
  if (action === 'update' || action === 'install') {
    job.version = job.version || (await latest(c));
    if (job.version === current && action === 'update' && (c !== 'host' || existsSync(hostPath))) return '已是目标版本';
    report(job, 'running', '准备并验证独立安装目录');
    target = await prepare(c, job.version);
  }
  await guard(job);
  report(job, 'running', '正在切换服务');
  if (action === 'restart') {
    await restart(c);
    return '已重启';
  }
  if (action === 'start' || action === 'stop' || action === 'enable' || action === 'disable') {
    await ctl(action, services[c]);
    if (action === 'start') await ready(c);
    return '服务操作完成';
  }
  const before = await state(c);
  const old = capture(c, current);
  const previous = json(rollback(c));
  if (action === 'rollback') check(previous.version, '暂无可回退版本');
  if (c === 'gemini' && old.path)
    check(old.path.startsWith(root + '/packages/gemini/'), '保留已有 Gemini 软链接，请先手动迁移');
  if (action === 'remove') check(old.path?.startsWith(root + '/packages/'), '只能卸载由管理器安装的组件');
  if (c === 'codex' && before.exec)
    check(before.exec.includes(link(c)), '现有服务使用其他 Codex 路径，请先迁移');
  try {
    if (action === 'remove') {
      if (existsSync(join(units, 'timers.target.wants', timerBase(c) + '.timer'))) await schedule(c, false);
      if (before.state === 'active') await ctl('stop', services[c]);
      point(link(c), null);
      if (services[c]) savedFile(drop(c), '');
      if (old.unit.startsWith(managed) && c !== 'claude') {
        await ctl('disable', services[c]);
        unlinkSync(unit(c));
      }
    } else if (action === 'rollback') restore(c, previous);
    else {
      point(link(c), target);
      setupService(c);
    }
    if (services[c] && c !== 'cocell') await ctl('daemon-reload');
    if (action !== 'remove') {
      if (before.state === 'active' || c === 'cocell') await restart(c);
      else if (
        action === 'install' &&
        (c === 'codex' || c === 'host') &&
        (c !== 'host' || (await version('claude')))
      ) {
        await ctl('enable', '--now', services[c]);
        await ready(c);
      }
    }
    save(rollback(c), old);
    const message = action === 'remove' ? '已解除安装，保留版本以便回退' : '版本切换完成';
    return c !== 'cocell' && (!current || action === 'remove' || action === 'install' || action === 'rollback')
      ? message + '，请在空闲时重启 Connector 刷新命令列表' : message;
  } catch {
    try {
      restore(c, old);
      if (services[c] && c !== 'cocell') await ctl('daemon-reload');
      if (before.state === 'active') await restart(c);
    } catch {
      throw new Failure('切换及自动回退失败，请检查设备服务');
    }
    throw new Failure('切换失败，已恢复原版本');
  }
}
export async function work(id: string) {
  check(/^[a-f0-9-]{36}$/.test(id), '无效任务');
  const job = json(jobFile(id)) as Job;
  if (job.status !== 'queued') return;
  check((actions as readonly string[]).includes(job.action), '操作无效');
  try {
    const message = await perform(job);
    report(job, 'success', message);
  } catch (e) {
    report(job, 'failed', e instanceof Failure ? e.message : '设备操作失败，请检查本地权限和运行环境');
  }
}
