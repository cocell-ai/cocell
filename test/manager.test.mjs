import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'cocell-manager-'));
process.env.HOME = home;
delete process.env.GEMINI_CLI_HOME;
test.after(() => rmSync(home, { recursive: true, force: true }));
const { bin, root } = await import('../dist/manager/base.js');
const { content, fileOp } = await import('../dist/manager/content.js');
const { managerCommands } = await import('../dist/manager/registration.js');
const { enqueue } = await import('../dist/manager/maintenance.js');

test('Gemini discovery follows the managed installation, preserves aliases and passes the exact cwd', async () => {
  const custom = new Map([['gemini-acp', '/custom']]);
  assert.ok(!managerCommands(new Map(), true).has('gemini-acp'));
  const tool = join(root, 'packages/gemini/1.0.0');
  mkdirSync(tool, { recursive: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(tool, 'gemini'), '#!/bin/sh\nprintf "%s\\n" "$1" "$PWD"\n', { mode: 0o700 });
  symlinkSync(join(tool, 'gemini'), join(bin, 'gemini'));
  assert.ok(!managerCommands(custom, true).has('gemini-acp'));
  const proxy = managerCommands(new Map(), true).get('gemini-acp');
  const cwd = join(home, 'test project');
  mkdirSync(cwd);
  assert.equal(execFileSync(proxy, ['--list-sessions', cwd], { encoding: 'utf8', timeout: 5000 }),
    '--list-sessions\n' + cwd + '\n');
  unlinkSync(join(bin, 'gemini'));
  assert.ok(!managerCommands(new Map(), true).has('gemini-acp'));
  await assert.rejects(enqueue({ component: 'gemini', action: 'restart', mode: 'now',
    id: 'ca1ecafe-1234-1234-abcd-000000000000' }), /没有独立服务/);
});

test('Gemini settings preserve adjacent keys, reject stale edits and keep credentials out of sync', () => {
  const settings = join(home, '.gemini/settings.json');
  mkdirSync(join(home, '.gemini'));
  const original = {
    model: { name: 'old', maxSessionTurns: 4 },
    security: { auth: { selectedType: 'local' } },
    mcpServers: {
      safe: { httpUrl: 'https://example.org/mcp' },
      private: { httpUrl: 'https://example.org/mcp', headers: { Authorization: 'fixture' } },
    },
  };
  writeFileSync(settings, JSON.stringify(original));
  const op = (op, data) => content({ component: 'gemini', op, ...data });
  const catalog = op('catalog');
  assert.equal(catalog.model, 'old');
  assert.ok(!JSON.stringify(catalog).includes('fixture'));
  assert.throws(() => op('export', { name: 'private', kind: 'mcp' }));
  assert.deepEqual(op('export', { name: 'safe', kind: 'mcp' }), { server: { url: 'https://example.org/mcp' } });
  op('settings', { model: 'new', revision: catalog.revision });
  assert.throws(() => op('settings', { model: 'old', revision: catalog.revision }), /配置已变化/);
  original.model.name = 'new';
  assert.deepEqual(JSON.parse(readFileSync(settings, 'utf8')), original);
  writeFileSync(join(root, 'access.json'), '{"enabled":true,"files":true}', { mode: 0o600 });
  assert.throws(() => fileOp({ op: 'read', path: '.gemini/oauth_creds.json' }), /不能访问/);
});

test('maintenance waits for Gemini Web writers until the per-session socket is released',
  { skip: process.platform !== 'linux' }, async t => {
    const { sessions } = await import('../dist/manager/status.js');
    const id = randomUUID();
    const lock = createServer();
    t.after(() => { if (lock.listening) lock.close(); });
    lock.listen('\0cocell-gemini-' + process.getuid() + '-' + id);
    await once(lock, 'listening');
    assert.ok((await sessions('gemini')).some(row => row.id === id && row.busy));
    await new Promise(resolve => lock.close(resolve));
    assert.ok(!(await sessions('gemini')).some(row => row.id === id));
  });
