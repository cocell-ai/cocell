import {
  readFileSync,
  writeFileSync,
  mkdirSync,
  renameSync,
  unlinkSync,
  openSync,
  closeSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { randomUUID } from 'node:crypto';
import { api } from './api.ts';
import { configDir } from './config.ts';
import { validName, validToken } from './transport.ts';

async function readToken() {
  if (!process.stdin.isTTY) return readFileSync(0, 'utf8').trim();
  const input = process.stdin;
  const raw = input.isRaw;
  process.stderr.write('Token: ');
  input.setRawMode(true);
  try {
    return await new Promise<string>((accept, reject) => {
      let value = '';
      function read(chunk: Buffer) {
        for (const c of chunk.toString()) {
          if (c === '\r' || c === '\n' || c === '\x03' || c === '\x04') {
            input.off('data', read);
            if (c === '\x03' || c === '\x04') reject(Error('Cancelled'));
            else accept(value);
            return;
          }
          if (c === '\x7f' || c === '\b') value = value.slice(0, -1);
          else value += c;
        }
      }
      input.on('data', read);
    });
  } finally {
    input.setRawMode(raw);
    input.pause();
    process.stderr.write('\n');
  }
}

async function login(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    options: { server: { type: 'string' }, token: { type: 'string' } },
  });
  if (positionals.length || !values.server || (values.token !== undefined && values.token !== '-'))
    throw Error('Use login --server URL [--token -]');
  const url = new URL(values.server);
  if (
    !['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol) ||
    url.origin !== values.server.replace(/\/$/, '')
  )
    throw Error('Expected a server origin');
  const secret = await readToken();
  if (!validToken(secret)) throw Error('Invalid token');
  process.env.COCELL_URL = url.origin;
  process.env.COCELL_DEVICE_TOKEN = secret;
  const actor = await api('me');
  if (actor.kind !== 'web' && (actor.kind !== 'device' || !validName(actor.id)))
    throw Error('Invalid login response');
  const key = actor.kind === 'web' ? 'COCELL_WEB_TOKEN' : 'COCELL_DEVICE_TOKEN';
  const valuesToSave: Record<string, string> = { COCELL_URL: url.origin, [key]: secret };
  if (actor.kind === 'device') valuesToSave.COCELL_DEVICE_ID = actor.id;
  for (const name of ['COCELL_CLIENT_CERT', 'COCELL_CLIENT_KEY']) {
    const path = process.env[name];
    if (path) valuesToSave[name] = resolve(path);
  }
  const content =
    Object.entries(valuesToSave)
      .map(([name, value]) => {
        if (/[\r\n']/.test(value)) throw Error('Unsupported quote or newline in login setting');
        return name + "='" + value + "'";
      })
      .join('\n') + '\n';
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const file = join(configDir, 'client.env');
  const temp = file + '.' + randomUUID();
  writeFileSync(temp, content, { flag: 'wx', mode: 0o600, flush: true });
  renameSync(temp, file);
  return actor;
}

async function device(args: string[]) {
  const {
    values,
    positionals: [action, id, ...extra],
  } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      role: { type: 'string' },
      out: { type: 'string' },
    },
  });
  if (action === 'list' && id === undefined && !Object.keys(values).length) return api('devices');
  const issue = action === 'create' || action === 'rotate';
  if (
    !validName(id) ||
    extra.length ||
    (!issue && values.out !== undefined) ||
    (!['create', 'update'].includes(action) && values.role !== undefined)
  )
    throw Error('Invalid device arguments');
  if (action === 'update') return api('devices/' + id, 'PATCH', { role: values.role });
  if (action === 'revoke') return api('devices/' + id + '/token', 'DELETE');
  if (!issue) throw Error('Unknown device operation');
  const fd = values.out !== undefined ? openSync(values.out, 'wx', 0o600) : undefined;
  let issued = false;
  try {
    const result =
      action === 'create'
        ? await api('devices', 'POST', { id, role: values.role })
        : await api('devices/' + id + '/rotate', 'POST');
    issued = true;
    if (fd !== undefined) {
      writeFileSync(fd, result.token + '\n');
      delete result.token;
    }
    return result;
  } finally {
    if (fd !== undefined) {
      closeSync(fd);
      if (!issued) unlinkSync(values.out!);
    }
  }
}

export async function manage(command: string, args: string[]) {
  let result;
  if (command === 'login') result = await login(args);
  else if (command === 'device') result = await device(args);
  else if (command === 'whoami' && !args.length) result = await api('me');
  else if (command === 'list' && (!args.length || (args.length === 1 && args[0] === '--all'))) {
    const items = await api('projects');
    result = args.length ? items : items.filter((item: { online: boolean }) => item.online);
  } else if (command === 'project') {
    const [action, target] = args;
    const parts = target?.split('/');
    if (args.length !== 2 || parts.length !== 2 || !parts.every(validName))
      throw Error('Expected DEVICE/PROJECT');
    if (action === 'create')
      result = await api('projects', 'POST', { device: parts[0], name: parts[1] });
    else if (action === 'inspect') result = await api('projects/' + target);
    else result = await api('projects/' + target + '/' + action, 'POST');
  } else throw Error('Invalid arguments');
  console.log(JSON.stringify(result));
}
