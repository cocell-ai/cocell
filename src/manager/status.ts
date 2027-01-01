import os from 'node:os';
import { join, basename } from 'node:path';
import { existsSync, readFileSync, realpathSync, statfsSync } from 'node:fs';
import { connect } from 'node:net';
import WebSocket from 'ws';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  cli,
  components,
  config,
  home,
  hostPath,
  json,
  managerVersion,
  managedGemini,
  maybe,
  read,
  root,
  state,
  units,
  check,
  type Component,
} from './base.ts';

export type Session = { id: string; busy: boolean; pending: boolean };
export const packages = { codex: '@openai/codex', claude: '@anthropic-ai/claude-code', gemini: '@google/gemini-cli' };
export const repos = { host: 'cocell-ai/claude-app-server', cocell: 'cocell-ai/cocell' };
export async function latest(c: Component): Promise<string> {
  const url =
    c === 'cocell'
      ? 'https://api.github.com/repos/' + repos.cocell + '/releases/latest'
      : c === 'host'
        ? 'https://api.github.com/repos/' + repos.host + '/commits/main'
        : 'https://registry.npmjs.org/' + packages[c] + '/latest';
  const r = await fetch(url, { signal: AbortSignal.timeout(10000) });
  check(r.ok, '版本源不可用');
  const d: any = await r.json();
  if (c === 'cocell')
    check(!d.draft && !d.prerelease && /^cli-[a-f0-9]{40}$/.test(d.tag_name), '无法确认 CLI 发布版本');
  const v = c === 'host' ? d.sha : c === 'cocell' ? d.tag_name?.replace(/^cli-/, '') : d.version;
  check(typeof v === 'string' && (/^[a-f0-9]{40}$/.test(v) || /^\d+\.\d+\.\d+$/.test(v)), '无法获取版本');
  return v;
}
export async function version(c: Component) {
  if (c === 'cocell')
    return existsSync(cli)
      ? realpathSync(cli).match(/\/release-([^/]+)\//)?.[1] || (await maybe(cli, ['--version']))
      : '';
  if (c === 'host') {
    const file = join(root, 'host');
    return existsSync(file)
      ? (existsSync(hostPath) ? basename(realpathSync(file)) : 'external')
      : existsSync(join(home, '.local/share/cocell/native/main.ts'))
        ? 'external'
        : '';
  }
  return (await maybe(c, ['--version'])).match(/\d+\.\d+\.\d+(?:-[\w.]+)?/)?.[0] ?? '';
}
function codexSessions(socket: string): Promise<Session[]> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket('ws://localhost/', {
      createConnection: () => connect(socket),
      handshakeTimeout: 3000,
    });
    const requests = new Map<number, (x: any) => void>();
    let count = 0;
    const timeout = setTimeout(() => ws.terminate(), 8000);
    ws.on('error', () => ws.terminate());
    ws.on('close', () => {
      clearTimeout(timeout);
      reject(Error('offline'));
    });
    ws.on('message', (raw) => {
      try {
        const m = JSON.parse(raw.toString());
        if (m.error) return ws.terminate();
        requests.get(m.id)?.(m.result);
        requests.delete(m.id);
      } catch {
        ws.terminate();
      }
    });
    function rpc(method: string, params: object) {
      return new Promise<any>((done) => {
        const id = ++count;
        requests.set(id, done);
        ws.send(JSON.stringify({ id, method, params }));
      });
    }
    ws.once(
      'open',
      () =>
        void (async () => {
          await rpc('initialize', { clientInfo: { name: 'cocell-manager', version: managerVersion } });
          ws.send(JSON.stringify({ method: 'initialized', params: {} }));
          const loaded = await rpc('thread/loaded/list', { limit: 256 });
          if (loaded.nextCursor || loaded.data.length > 256) throw Error('too many');
          const rows: Session[] = [];
          for (let i = 0; i < loaded.data.length; i += 8)
            await Promise.all(
              loaded.data.slice(i, i + 8).map(async (id: string) => {
                const { thread } = await rpc('thread/read', { threadId: id, includeTurns: false });
                rows.push({
                  id,
                  busy: thread.status.type === 'active',
                  pending: !!thread.status.activeFlags?.length,
                });
              }),
            );
          resolve(rows);
          ws.close();
        })().catch(() => ws.terminate()),
    );
  });
}
function claudeSessions(): Promise<Session[]> {
  const path = process.env.CLAUDE_APP_SERVER_SOCKET || join(home, '.claude-app-server/server.sock');
  return new Promise((resolve, reject) => {
    const s = connect(path);
    let buffer = '';
    s.setTimeout(4000, () => s.destroy());
    s.on('error', reject).on('close', () => reject(Error('offline')));
    s.on('data', (chunk) => {
      buffer += chunk;
      if (buffer.length > 256 * 1024) return s.destroy();
      if (!buffer.includes('\n')) return;
      try {
        const r = JSON.parse(buffer.split('\n')[0]);
        if (Array.isArray(r.result?.sessions)) resolve(r.result.sessions);
      } catch {
      } finally {
        s.destroy();
      }
    });
    s.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/status', params: {} }) + '\n');
  });
}
export async function sessions(
  c: Component,
  service?: Awaited<ReturnType<typeof state>>,
): Promise<Session[] | null> {
  if (c === 'gemini') {
    // ACP exposes no status RPC. Treat every held Web writer as occupied
    // while the Connector or Gemini package is being switched.
    try {
      const sockets = readFileSync('/proc/net/unix', 'utf8');
      const prefix = '@cocell-gemini-' + process.getuid?.() + '-';
      return sockets.split('\n').filter(line => line.includes(prefix)).map(line => ({
        id: line.split(prefix)[1], busy: true, pending: false,
      }));
    } catch { return null; }
  }
  const st = service ?? (await state(c));
  if (['missing', 'inactive', 'failed'].includes(st.state)) return [];
  if (st.state !== 'active') return null;
  if (c === 'codex') {
    const path = st.exec.match(/unix:\/\/([^ ;]+)/)?.[1] || join(home, '.codex/cocell-app-server.sock');
    return codexSessions(path).catch(() => null);
  }
  if (c === 'cocell') return [];
  return claudeSessions().catch(() => null);
}
function counters() {
  const data = read('/proc/stat').split('\n')[0].trim().split(/\s+/).slice(1, 9).map(Number);
  return { total: data.reduce((a, b) => a + b, 0), idle: data[3] + data[4] };
}
async function cpu() {
  const a = counters();
  await sleep(180);
  const b = counters();
  const ratio = 1 - (b.idle - a.idle) / (b.total - a.total);
  return Number.isFinite(ratio) ? Math.round(ratio * 100) : null;
}
function mounts() {
  const used = new Set<string>();
  return read('/proc/self/mounts')
    .split('\n')
    .flatMap((line) => {
      const [dev, path, fs] = line.split(' ');
      if (
        !path ||
        (path !== '/' && !dev.startsWith('/dev/') && !['drvfs', '9p', 'zfs', 'nfs', 'nfs4'].includes(fs)) ||
        used.has(dev)
      )
        return [];
      try {
        const name = path.replaceAll('\\040', ' ');
        const s = statfsSync(name);
        if (!s.blocks) return [];
        used.add(dev);
        return [{ path: name, total: s.blocks * s.bsize, free: s.bavail * s.bsize }];
      } catch {
        return [];
      }
    })
    .slice(0, 40);
}
export async function diagnostics() {
  const [ps, ss] = await Promise.all([
    maybe('ps', ['-u', String(process.getuid?.()), '-o', 'pid=,pcpu=,rss=,comm=', '--sort=-rss']),
    maybe('ss', ['-lntH']),
  ]);
  const processes = ps
    .split('\n')
    .slice(0, 20)
    .flatMap((line) => {
      const m = line.trim().match(/^(\d+)\s+([.\d]+)\s+(\d+)\s+(.+)$/);
      return m ? [{ pid: +m[1], cpu: +m[2], memory: +m[3] * 1024, name: m[4] }] : [];
    });
  const ports = ss
    .split('\n')
    .map((s) => s.trim().split(/\s+/)[3])
    .filter(Boolean)
    .slice(0, 100);
  return { processes, ports };
}
export async function overview() {
  const mem = read('/proc/meminfo');
  const bytes = (name: string) =>
    Number(mem.match(new RegExp('^' + name + ':\\s+(\\d+)', 'm'))?.[1] ?? 0) * 1024;
  const cpus = os.cpus();
  const [usage, gpu, virtual, apps] = await Promise.all([
    cpu(),
    maybe(
      'nvidia-smi',
      ['--query-gpu=name,memory.total,memory.used,utilization.gpu', '--format=csv,noheader'],
      2000,
    ),
    maybe('systemd-detect-virt', [], 1500),
    Promise.all(
      components.map(async (id) => {
        const [v, st] = await Promise.all([version(id), state(id)]);
        const { exec, ...service } = st;
        return {
          id,
          version: v,
          ...(id === 'gemini' && { managed: managedGemini() }),
          service,
          automatic: existsSync(join(units, 'timers.target.wants', 'cocell-auto-update-' + id + '.timer')),
          previous: json(join(root, id + '.rollback.json')).version,
          sessions: id === 'gemini' ? null : id === 'codex' || id === 'claude' ? await sessions(id, st) : [],
        };
      }),
    ),
  ]);
  return {
    manager: managerVersion,
    access: config(),
    hostname: os.hostname(),
    user: os.userInfo().username,
    os: read('/etc/os-release').match(/^PRETTY_NAME="?([^"\n]+)/m)?.[1] || os.type(),
    arch: os.arch(),
    kernel: os.release(),
    environment: /microsoft/i.test(os.release()) ? 'WSL' : virtual || '宿主机',
    uptime: os.uptime(),
    cpu: cpus[0]?.model,
    cores: cpus.length,
    usage,
    load: os.loadavg(),
    memory: os.totalmem(),
    free: bytes('MemAvailable') || os.freemem(),
    swap: bytes('SwapTotal'),
    swapFree: bytes('SwapFree'),
    disks: mounts(),
    ip: Object.values(os.networkInterfaces()).flatMap(
      (a) => a?.filter((i) => !i.internal && i.family === 'IPv4').map((i) => i.address) ?? [],
    ),
    proxy: !!(process.env.HTTPS_PROXY || process.env.HTTP_PROXY || process.env.ALL_PROXY),
    gpu,
    apps,
  };
}
