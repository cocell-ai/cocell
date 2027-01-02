import {
  readFileSync,
  writeFileSync,
  unlinkSync,
  openSync,
  closeSync,
} from 'node:fs';
import { resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { parseArgs } from 'node:util';
import { serverOrigin } from './daemon-config.ts';
import {
  changeProject,
  daemonApi,
  inspectProject,
  listDevices,
  listProjectFiles,
  listProjects,
  openProjectFile,
  type DeviceRecord,
} from './api.ts';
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

async function login(args: string[], socketPath: string) {
  const { values, positionals } = parseArgs({
    args,
    options: { server: { type: 'string' }, token: { type: 'string' }, insecure: { type: 'boolean' } },
  });
  if (positionals.length || !values.server || (values.token !== undefined && values.token !== '-'))
    throw Error('Use login --server URL [--token -] [--insecure]');
  const url = serverOrigin(values.server, values.insecure);
  const insecure = values.insecure && url.startsWith('ws:');
  if (insecure) console.error('Warning: this login sends credentials and data in plaintext.');
  const secret = await readToken();
  if (!validToken(secret)) throw Error('Invalid token');
  const { COCELL_CLIENT_CERT: cert, COCELL_CLIENT_KEY: key } = process.env;
  return daemonApi(socketPath, 'local/login', 'POST', {
    url, insecure, credential: secret, cert: cert && resolve(cert), key: key && resolve(key),
  });
}

async function device(args: string[], socketPath: string) {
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
  if (action === 'list' && id === undefined && !Object.keys(values).length) return listDevices(socketPath);
  const issue = action === 'create' || action === 'rotate';
  if (
    !validName(id) ||
    extra.length ||
    (!issue && values.out !== undefined) ||
    (!['create', 'update'].includes(action) && values.role !== undefined)
  )
    throw Error('Invalid device arguments');
  const { role } = values;
  if (role !== undefined && role !== 'normal' && role !== 'admin')
    throw Error('Expected normal or admin');
  if (action === 'update') {
    if (role === undefined) throw Error('Expected normal or admin');
    return daemonApi(socketPath, 'devices/' + id, 'PATCH', { role });
  }
  if (action === 'revoke') return daemonApi(socketPath, 'devices/' + id + '/token', 'DELETE');
  if (!issue) throw Error('Unknown device operation');
  const fd = values.out !== undefined ? openSync(values.out, 'wx', 0o600) : undefined;
  let issued = false;
  try {
    const result = action === 'create'
      ? await daemonApi<DeviceRecord & { token: string }>(socketPath, 'devices', 'POST', { id, role })
      : await daemonApi<DeviceRecord & { token: string }>(socketPath, 'devices/' + id + '/rotate', 'POST');
    issued = true;
    if (fd !== undefined) {
      const { token, ...record } = result;
      writeFileSync(fd, token + '\n');
      return record;
    }
    return result;
  } finally {
    if (fd !== undefined) {
      closeSync(fd);
      if (!issued) unlinkSync(values.out!);
    }
  }
}

export async function manage(command: string, args: string[], socketPath: string) {
  let result;
  if (command === 'login') result = await login(args, socketPath);
  else if (command === 'device') result = await device(args, socketPath);
  else if (command === 'whoami' && !args.length) result = await daemonApi(socketPath, 'me');
  else if (command === 'list' && !args.length) result = await listProjects(socketPath);
  else if (command === 'file') {
    const [action, target, path] = args;
    if (action === 'list' && target && args.length <= 3)
      result = await listProjectFiles(target, path, undefined, socketPath);
    else if (action === 'download' && target && path && args.length === 3)
      return pipeline(await openProjectFile(target, path, undefined, socketPath), process.stdout);
    else throw Error('Use file list DEVICE/PROJECT [PATH] or file download DEVICE/PROJECT PATH');
  }
  else if (command === 'project') {
    const [action, input] = args;
    if (args.length !== 2) throw Error('Expected DEVICE/PROJECT');
    const target = input;
    if (action === 'inspect') result = await inspectProject(target, socketPath);
    else if (action === 'create' || action === 'complete' || action === 'archive' || action === 'restore')
      result = await changeProject(target, action, socketPath);
    else throw Error('Invalid project action');
  } else throw Error('Invalid arguments');
  console.log(JSON.stringify(result));
}
