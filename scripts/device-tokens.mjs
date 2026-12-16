import { randomBytes } from 'node:crypto';
import { writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { readPrivate } from '../dist/config.js';
import { validName } from '../dist/transport.js';
import { parseDeviceTokens } from '../dist/server.js';
import { clusterOptions, secret } from './secret.mjs';

function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { ...clusterOptions, file: { type: 'string' }, out: { type: 'string' } },
  });
  const [action, name] = positionals;
  const issue = action === 'issue' || action === 'rotate';
  if (
    !['list', 'issue', 'rotate', 'revoke'].includes(action) ||
    positionals.length !== (action === 'list' ? 1 : 2) ||
    (action !== 'list' && !validName(name)) ||
    issue !== Boolean(values.out)
  )
    throw new Error(
      'Expected list | issue NAME --out NEW_FILE | rotate NAME --out NEW_FILE | revoke NAME',
    );
  const file = values.file;
  if (file && Object.keys(clusterOptions).some((k) => values[k]))
    throw new Error('Select one token store');
  const store = file ? undefined : secret(values);
  const lock = file && action !== 'list' ? file + '.lock' : undefined;
  if (file && values.out && [file, file + '.lock'].some((p) => resolve(p) === resolve(values.out)))
    throw new Error('Select a separate output file');
  let locked = Boolean(lock);
  if (lock) writeFileSync(lock, '', { flag: 'wx', mode: 0o600 });
  try {
    const raw = file ? readPrivate(file) : store.read('COCELL_DEVICE_TOKENS');
    if (raw === undefined && action !== 'issue') throw new Error('Missing token store');
    const operator = store ? store.read('COCELL_TOKEN') : process.env.COCELL_TOKEN;
    const tokens = parseDeviceTokens(raw ?? '{}', operator);
    if (action === 'list') {
      for (const id of [...tokens.keys()].sort()) console.log(id);
      return;
    }
    if (action === 'issue' ? tokens.has(name) : !tokens.has(name))
      throw new Error(action === 'issue' ? 'Device already exists' : 'Unknown device');
    if (issue) {
      const token = randomBytes(32).toString('hex');
      writeFileSync(values.out, token + '\n', { flag: 'wx', mode: 0o600 });
      tokens.set(name, token);
    } else tokens.delete(name);
    const json = JSON.stringify(Object.fromEntries(tokens)) + '\n';
    if (store) {
      store.update({ COCELL_DEVICE_TOKENS: json });
      console.error(
        'Updated Secret. Environment-based servers require a restart to apply changes.',
      );
    } else {
      writeFileSync(lock, json, { mode: 0o600 });
      renameSync(lock, file);
      locked = false;
    }
  } finally {
    if (locked)
      try {
        unlinkSync(lock);
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
      }
  }
}
try {
  main();
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
}
