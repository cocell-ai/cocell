import { readPrivate } from '../config.ts';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
  unlinkSync,
} from 'node:fs';

export const home = homedir();
export const root = join(home, '.local/share/cocell/manager');
export const bin = join(home, '.local/bin');
export { cliLink as cli } from '../cli-update.ts';
export const units = join(home, '.config/systemd/user');
export const services = {
  cocell: 'cocell-connector',
  codex: 'cocell-codex-app-server',
  claude: 'cocell-claude-app-server',
  host: 'cocell-claude-app-server',
  gemini: '',
};
export const hostEntry = 'claude-app-server/src/main.ts';
export const hostPath = join(root, 'host', hostEntry);
export function managedGemini() {
  const path = join(bin, 'gemini');
  return existsSync(path) && realpathSync(path).startsWith(join(root, 'packages/gemini') + '/');
}
export type Component = keyof typeof services;
export const components = Object.keys(services) as Component[];
export class Failure extends Error {}
export function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Failure(message);
}
export function component(x: unknown): Component {
  check(typeof x === 'string' && Object.hasOwn(services, x), '组件无效');
  return x as Component;
}
export const pathEnv = [
  bin,
  dirname(process.execPath),
  '/usr/local/bin',
  '/usr/bin',
  '/bin',
  process.env.PATH,
].join(':');
export function ensure(dir: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
}
export function atomic(path: string, data: string | Buffer, mode = 0o600) {
  ensure(dirname(path));
  const tmp = path + '.' + randomUUID();
  writeFileSync(tmp, data, { mode, flag: 'wx' });
  try {
    chmodSync(tmp, mode);
    renameSync(tmp, path);
  } catch (e) {
    unlinkSync(tmp);
    throw e;
  }
}
export function read(path: string) {
  return existsSync(path) ? readFileSync(path, 'utf8') : '';
}
export function json(path: string) {
  return existsSync(path) ? JSON.parse(read(path)) : {};
}
export function save(path: string, data: unknown) {
  atomic(path, JSON.stringify(data, null, 2) + '\n');
}
export function config() {
  const data = readPrivate(join(root, 'access.json'));
  if (data === undefined) return { enabled: true, files: false, terminal: false };
  const value = JSON.parse(data);
  const enabled = value?.enabled === true;
  return { enabled, files: enabled && value.files === true, terminal: enabled && value.terminal === true };
}
export const run = async (file: string, args: string[], timeout = 5000) => {
  try {
    const child = promisify(execFile)(file, args, {
      timeout,
      maxBuffer: 1024 * 1024,
      encoding: 'utf8',
      killSignal: 'SIGKILL',
    });
    child.child?.stdin?.end();
    return (await child).stdout.trim();
  } catch (e: any) {
    throw new Failure(file.split('/').pop() + ' 执行失败 ' + (e.killed ? '超时' : String(e.code ?? '')));
  }
};
export const maybe = (file: string, args: string[], timeout?: number) =>
  run(file, args, timeout).catch(() => '');
export const ctl = (...args: string[]) => run('systemctl', ['--user', ...args], 35000);
export async function state(c: Component) {
  if (!services[c])
    return { state: 'on-demand', enabled: false, pid: 0, started: '', memory: 0, exec: '' };
  const props = await maybe('systemctl', [
    '--user',
    'show',
    services[c],
    '-p',
    'ActiveState,LoadState,UnitFileState,MainPID,MemoryCurrent,ActiveEnterTimestamp,ExecStart',
  ]);
  const info = Object.fromEntries(
    props.split('\n').map((l) => [l.split('=')[0], l.slice(l.indexOf('=') + 1)]),
  );
  return {
    state: info.LoadState === 'not-found' ? 'missing' : info.ActiveState || 'unknown',
    enabled: ['enabled', 'enabled-runtime'].includes(info.UnitFileState),
    pid: Number(info.MainPID) || 0,
    started: info.ActiveEnterTimestamp || '',
    memory: Number(info.MemoryCurrent) || 0,
    exec: info.ExecStart || '',
  };
}
export const managerVersion: string = JSON.parse(
  readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
).version;
