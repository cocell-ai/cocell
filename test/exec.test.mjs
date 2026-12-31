import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { createServer, request } from 'node:http';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, symlinkSync, statSync,
  rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { listen } from '../dist/server.js';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { spawn as pty } from 'node-pty';

const cli = resolve('dist/cli.js');

const exec = promisify(execFile);

test('automatic archive persists registration status and preserves the directory', async (t) => {
  const { lifecycle } = await import('../dist/projects.js');
  const { host } = await import('../dist/drivers/host.js');
  const { DatabaseSync } = await import('node:sqlite');
  const dir = mkdtempSync(join(tmpdir(), 'cocell-archive-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let driver = await lifecycle('dev', host(() => []), dir);
  await driver.list();
  driver.changeProject({ action: 'create', project: 'timer' });
  const workspace = (await driver.list())[0].cwd;
  writeFileSync(join(workspace, 'keep.txt'), 'keep');
  driver.changeProject({ action: 'complete', project: 'timer' });
  driver.close();
  const db = new DatabaseSync(join(dir, 'projects.sqlite'));
  db.prepare("UPDATE projects SET state = json_set(state, '$.completedAt', ?) WHERE name = 'timer'").run(Date.now() - 86400001);
  db.close();
  driver = await lifecycle('dev', host(() => []), dir);
  assert.equal((await driver.list())[0].lifecycle.status, 'archived');
  assert.equal(readFileSync(join(workspace, 'keep.txt'), 'utf8'), 'keep');
  driver.close();
  driver = await lifecycle('dev', host(() => []), dir);
  assert.equal((await driver.list())[0].lifecycle.status, 'archived');
  assert.equal(driver.changeProject({ action: 'restore', project: 'timer' }).status, 'active');
  driver.close();
});

async function eventually(check) {
  const until = Date.now() + 6000;
  while (!(await check())) {
    if (Date.now() > until) assert.fail('Condition not met: ' + check);
    await delay(50);
  }
}
async function fixture(t, previousDevice) {
  const dir = mkdtempSync(join(tmpdir(), 'cocell-'));
  const workspace = join(dir, 'workspace');
  mkdirSync(workspace);
  // Exercise the real HTTP, WebSocket and CLI paths without writing to a shared database.
  const devices = new Map();
  const store = {
    async authenticate(hash) {
      for (const [id, d] of devices) if (d.hash === hash) return { id, role: d.role };
    },
    async devices(scope) {
      return [...devices.values()]
        .filter((d) => !scope || d.id === scope)
        .map(({ id, role }) => ({ id, role }));
    },
    async change(id, change) {
      const previous = devices.get(id);
      if ((change.action === 'create') === !!previous) return;
      const role = change.role ?? previous.role;
      const hash = change.action === 'revoke' ? null : (change.hash ?? previous.hash);
      devices.set(id, { id, role, hash });
      return { id, role };
    },
    async seen() {},
    async close() {},
  };
  const web = randomBytes(32).toString('hex');
  const server = listen(store, web, 0);
  await once(server, 'listening');
  t.after(() => server.close());
  const port = String(server.address().port);
  const env = {
    HOME: dir,
    XDG_CONFIG_HOME: join(dir, 'config'),
    PATH: process.env.PATH,
    COCELL_PORT: port,
    COCELL_URL: 'ws://127.0.0.1:' + port,
    COCELL_WEB_TOKEN: web,
  };
  const opts = { cwd: workspace, env, timeout: 8000 };
  if (previousDevice) {
    const config = join(env.XDG_CONFIG_HOME, 'cocell');
    mkdirSync(config, { mode: 0o700, recursive: true });
    writeFileSync(join(config, 'local-device.json'), JSON.stringify(previousDevice), { mode: 0o600 });
  }
  const run = (...args) => exec(process.execPath, [cli, ...args], opts);
  const manage = (...args) => run('device', ...args);
  const children = new Set();
  function start(args, overrides = {}, program = cli) {
    const p = spawn(process.execPath, [program, ...args], { cwd: workspace, env: { ...env, ...overrides } });
    children.add(p);
    p.done = once(p, 'close').then(([code]) => {
      children.delete(p);
      return code;
    });
    return p;
  }
  t.after(async () => {
    for (const p of children) p.kill();
    await Promise.all([...children].map((p) => p.done));
    rmSync(dir, { recursive: true, force: true });
  });
  async function issue(action) {
    const out = join(dir, action);
    await manage(action, 'dev', '--out', out);
    assert.equal(statSync(out).mode & 0o777, 0o600);
    return readFileSync(out, 'utf8').trim();
  }
  start(['connector']);
  await eventually(() => existsSync(join(env.XDG_CONFIG_HOME, 'cocell', 'connector.sock')));
  function login(secret) {
    const p = start(['login', '--server', env.COCELL_URL, '--token', '-']);
    p.stdin.end(secret);
    return p.done;
  }
  assert.equal(await login(web), 0);
  const key = await issue('create');
  const listed = async () => JSON.parse((await run('list')).stdout).filter((project) => project.device === 'dev' && project.project !== '@device').length;
  await eventually(async () => {
    try {
      return (await listed()) === 0;
    } catch (e) {
      if (!e.stderr?.includes('ECONNREFUSED')) throw e;
      return false;
    }
  });
  const remoteConfig = join(dir, 'remote-config');
  mkdirSync(join(remoteConfig, 'cocell'), { mode: 0o700, recursive: true });
  symlinkSync(join(env.XDG_CONFIG_HOME, 'cocell', 'projects'), join(remoteConfig, 'cocell', 'projects'));
  function connect(secret) {
    const p = start(['connector', '--server', env.COCELL_URL, '--token', '-'], {
      XDG_CONFIG_HOME: remoteConfig, COCELL_PROJECT_DIR: join(dir, 'remote-lifecycle'),
    });
    p.stdin.end(secret);
    return p;
  }
  const connector = connect(key);
  return { run, start, manage, connect, issue, login, connector, server, listed, env, key, dir, workspace };
}

test('Host file preview works through the local daemon and standalone Connector', {
  skip: process.platform !== 'linux', timeout: 30000,
}, async (t) => {
  const { run, start, connector, env, key, listed, dir, workspace } = await fixture(t);
  const nested = join(workspace, 'nested');
  mkdirSync(nested);
  const markdown = '# Preview\n\nCoCell 文件预览。\n';
  const binary = randomBytes(13 << 20);
  writeFileSync(join(nested, 'readme.md'), markdown);
  writeFileSync(join(nested, 'bytes.bin'), binary);
  const crowded = join(workspace, 'crowded');
  mkdirSync(crowded);
  for (let i = 0; i <= 4000; i++) writeFileSync(join(crowded, String(i)), '');
  const outside = join(dir, 'outside');
  writeFileSync(outside, 'outside');
  symlinkSync(outside, join(workspace, 'symlink'));
  symlinkSync(nested, join(workspace, 'link-dir'));
  symlinkSync('nested/readme.md', join(workspace, 'link-file'));
  linkSync(outside, join(workspace, 'hardlink'));
  await exec('/usr/bin/mkfifo', [join(workspace, 'fifo')]);
  await run('project', 'add', '.', '--name', 'builtin');
  await run('project', 'add', '.', '--name', 'legacy', '--command', 'cocell-read=/bin/false');

  // Also exercise an explicit CONFIG.json, including live configuration changes.
  connector.kill();
  await connector.done;
  await eventually(async () => (await listed()) === 0);
  const socketPath = join(env.XDG_CONFIG_HOME, 'cocell', 'connector.sock');
  const registrations = join(env.XDG_CONFIG_HOME, 'cocell', 'projects');
  const entries = ['builtin', 'legacy'].map((name) =>
    JSON.parse(readFileSync(join(registrations, name + '.json'), 'utf8')));
  const config = join(dir, 'connector.json');
  function save(path, value) {
    writeFileSync(path + '.tmp', JSON.stringify(value), { mode: 0o600 });
    renameSync(path + '.tmp', path);
  }
  const legacy = entries.find((item) => item.name === 'legacy');
  legacy.previewFiles = false;
  save(join(registrations, 'legacy.json'), legacy);
  save(config, { projects: entries });
  const standaloneEnv = { COCELL_DEVICE_TOKEN: key, COCELL_PROJECT_DIR: join(dir, 'standalone-lifecycle') };
  const standalone = start(['connector', '--config', config], standaloneEnv);
  await eventually(async () => (await listed()) === 2);

  function get(target, section, path = '', headers) {
    return new Promise((resolve, reject) => {
      const url = '/v1/projects/' + target + '/' + section + (path ? '?' + new URLSearchParams({ path }) : '');
      const req = request({ socketPath, path: url, headers }, async (res) => {
        try {
          const chunks = [];
          for await (const chunk of res) chunks.push(chunk);
          resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) });
        } catch (error) { reject(error); }
      });
      req.on('error', reject).end();
    });
  }
  function pauseDownload(target) {
    return new Promise((resolve, reject) => {
      const path = `/v1/projects/${target}/files/content?path=nested%2Fbytes.bin`;
      const req = request({ socketPath, path }, (res) => {
        res.pause();
        res.on('error', reject);
        resolve({ req, res });
      });
      req.on('error', reject).end();
    });
  }
  async function finishDownload({ res }) {
    const chunks = [];
    for await (const chunk of res) chunks.push(chunk);
    assert.equal(res.complete, true);
    assert.deepEqual(Buffer.concat(chunks), binary);
  }
  for (const device of ['local', 'dev']) {
    const target = device + '/builtin';
    const describe = JSON.parse((await run('project', 'inspect', target)).stdout);
    assert.deepEqual(describe.commands, ['pwd']);
    assert.equal(describe.capabilities.files, true);
    const root = JSON.parse((await get(target, 'files', workspace)).body);
    assert.deepEqual(root.map((item) => item.name).sort(), ['crowded', 'hardlink', 'link-dir', 'link-file', 'nested', 'symlink']);
    assert.equal(root.find((item) => item.name === 'nested').directory, true);
    const files = await get(target, 'files', 'nested');
    assert.deepEqual(JSON.parse(files.body).sort((a, b) => a.name.localeCompare(b.name)), [
      { name: 'bytes.bin', directory: false, size: binary.length },
      { name: 'readme.md', directory: false, size: Buffer.byteLength(markdown) },
    ]);
    assert.equal((await get(target, 'files/content', 'nested/readme.md')).body.toString(), markdown);
    assert.equal((await run('file', 'download', target, 'nested/readme.md')).stdout, markdown);
    const downloaded = await get(target, 'files/content', 'nested/bytes.bin');
    assert.match(downloaded.headers['content-disposition'], /attachment;.*bytes\.bin/);
    assert.equal(downloaded.headers['accept-ranges'], 'bytes');
    assert.equal(Number(downloaded.headers['content-length']), binary.length);
    assert.deepEqual(downloaded.body, binary);
    for (const [range, start, end] of [
      ['bytes=12582913-12600000', 12582913, 12600000],
      [`bytes=${binary.length - 1024}-`, binary.length - 1024, binary.length - 1],
      ['bytes=-2048', binary.length - 2048, binary.length - 1],
    ]) {
      const partial = await get(target, 'files/content', 'nested/bytes.bin', { range });
      assert.equal(partial.status, 206);
      assert.equal(partial.headers['content-range'], `bytes ${start}-${end}/${binary.length}`);
      assert.equal(Number(partial.headers['content-length']), end - start + 1);
      assert.deepEqual(partial.body, binary.subarray(start, end + 1));
    }
    const outsideRange = await get(target, 'files/content', 'nested/bytes.bin', { range: `bytes=${binary.length}-` });
    assert.equal(outsideRange.status, 416);
    assert.equal(outsideRange.headers['content-range'], `bytes */${binary.length}`);
    assert.equal(outsideRange.body.length, 0);
    const suffix = await get(target, 'files/content', 'nested/readme.md', { range: 'bytes=-1000' });
    assert.equal(suffix.status, 206);
    assert.equal(suffix.body.toString(), markdown);
    const caseInsensitive = await get(target, 'files/content', 'nested/readme.md', { range: 'BYTES=0-1' });
    assert.equal(caseInsensitive.status, 206);
    assert.equal(caseInsensitive.body.toString(), '# ');
    const changed = await get(target, 'files/content', 'nested/readme.md', { range: 'bytes=0-1', 'if-range': '"stale"' });
    assert.equal(changed.status, 200);
    assert.equal(changed.body.toString(), markdown);
    assert.equal((await get(target, 'files/content', 'hardlink')).body.toString(), 'outside');
    for (const path of ['link-file', 'link-dir/readme.md'])
      assert.equal((await get(target, 'files/content', path)).body.toString(), markdown);
    for (const path of [outside, 'symlink']) {
      const external = await get(target, 'files/content', path);
      assert.equal(external.status, 200);
      assert.equal(external.body.toString(), 'outside');
    }
    assert.equal((await get(target, 'files/content', 'fifo')).status, 404);
    assert.deepEqual(JSON.parse((await get(target, 'files', 'link-dir')).body), JSON.parse(files.body));
    assert.equal((await get(target, 'files/content', '../outside')).status, 400);
    assert.equal(JSON.parse((await get(target, 'files', 'crowded')).body).length, 4001);
    assert.equal((await get(device + '/legacy', 'files/content', 'nested/readme.md')).body.toString(), markdown);
    const paused = await pauseDownload(target);
    assert.equal(paused.res.statusCode, 200);
    await run('project', 'complete', target);
    await run('project', 'archive', target);
    await eventually(async () => (await get(target, 'files')).status === 409);
    await finishDownload(paused);
  }
  const abandoned = await pauseDownload('local/legacy');
  assert.equal(abandoned.res.statusCode, 200);
  const closed = new Promise((resolve) => abandoned.res.once('close', resolve));
  abandoned.req.destroy();
  await closed;
  assert.equal(abandoned.res.complete, false);

  const downloads = await Promise.all(['local/legacy', 'dev/legacy'].map(pauseDownload));
  for (const { res } of downloads) assert.equal(res.statusCode, 200);
  await run('project', 'remove', 'legacy');
  save(config, { projects: entries.filter((item) => item.name !== 'legacy') });
  for (const target of ['local/legacy', 'dev/legacy'])
    await eventually(async () => (await get(target, 'files')).status === 404);
  await Promise.all(downloads.map(finishDownload));
  await run('project', 'create', 'dev/managed');
  await eventually(async () => (await get('dev/managed', 'files')).status === 200);
  standalone.kill();
  await standalone.done;
  await eventually(async () => (await listed()) === 0);
  start(['connector', '--config', config], standaloneEnv);
  await eventually(async () => (await get('dev/managed', 'files')).status === 200);
});

test('automatic archive permits an in-flight Host read to continue until the caller aborts', {
  skip: process.platform !== 'linux',
}, async (t) => {
  const { lifecycle } = await import('../dist/projects.js');
  const { host } = await import('../dist/drivers/host.js');
  const { Problem } = await import('../dist/management.js');
  const { readHostProjectFile } = await import('../dist/device-files.js');
  const dir = mkdtempSync(join(tmpdir(), 'cocell-file-occupation-'));
  const cwd = join(dir, 'workspace');
  mkdirSync(cwd);
  writeFileSync(join(cwd, 'a'), 'test');
  const driver = await lifecycle('dev', host(() => [{ name: 'app', cwd, commands: new Map() }]), dir);
  t.after(() => { driver.close(); rmSync(dir, { recursive: true, force: true }); });
  await driver.list();
  driver.changeProject({ action: 'complete', project: 'app' });
  const [project] = await driver.list();
  const controller = new AbortController();
  const blocked = Promise.withResolvers();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const cancelled = assert.rejects(readHostProjectFile(driver, project, { path: 'a', download: true }, {}, {
    start() {},
    write(_bytes, signal) {
      blocked.resolve(signal);
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    },
  }, controller.signal), { status: 409 });
  const transfer = await blocked.promise;
  t.mock.timers.tick(30000);
  assert.equal(transfer.aborted, false);
  t.mock.method(Date, 'now', () => project.lifecycle.completedAt + 86400001);
  const [archived] = await driver.list();
  assert.equal(archived.lifecycle.status, 'archived');
  assert.equal(transfer.aborted, false);
  controller.abort(new Problem(409, 'Caller disconnected'));
  await cancelled;
});

test(
  'registration, pipe forwarding, authorization, rotation and live revocation',
  { timeout: 30000 },
  async (t) => {
    const { run, start, manage, connect, issue, login, connector, listed, env, key, dir, workspace } =
      await fixture(t, { device: 'dev', url: 'ws://127.0.0.1:1' });
    writeFileSync(join(workspace, 'keep.txt'), 'project data');
    await run(
      'project',
      'add',
      '.',
      '--name',
      'app',
      '--command',
      'cat=/bin/cat',
      '--command',
      'sh=/bin/sh',
    );
    await eventually(async () => (await listed()) === 1);
    const localDevice = JSON.parse((await run('project', 'inspect', 'local/@device')).stdout);
    const remoteDevice = JSON.parse((await run('project', 'inspect', 'dev/@device')).stdout);
    assert.equal(localDevice.cwd, join(dir, 'config', 'cocell', 'lifecycle', 'workspaces'));
    assert.equal(remoteDevice.cwd, join(dir, 'remote-lifecycle', 'workspaces'));
    assert.equal(JSON.parse((await run('project', 'inspect', 'local/app')).stdout).cwd, workspace);
    assert.equal((await run('exec', 'local/app', '--', 'pwd')).stdout.trim(), workspace);
    const service = createServer((_, res) => res.end('preview ok'));
    service.listen(0, '127.0.0.1');
    await once(service, 'listening');
    t.after(() => service.close());
    const port = service.address().port;
    for (const target of ['local/app', 'dev/app']) {
      const content = await new Promise((resolve, reject) => {
        const req = request({ socketPath: join(env.XDG_CONFIG_HOME, 'cocell', 'connector.sock'),
          path: '/v1/projects/' + target + '/services/' + port + '/test' }, (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => { body += chunk; });
          res.on('end', () => res.statusCode === 200 ? resolve(body) : reject(Error(body)));
        });
        req.on('error', reject);
        req.end();
      });
      assert.equal(content, 'preview ok');
    }
    assert.equal(await login(key), 0);
    assert.equal(await start(['list']).done, 0);
    assert.equal(await start(['device', 'create', 'peer']).done, 1);
    assert.equal(await login(env.COCELL_WEB_TOKEN), 0);
    await manage('update', 'dev', '--role', 'admin');
    await eventually(async () => (await listed()) === 1);
    assert.equal(await login(key), 0);
    assert.equal(
      await start(['device', 'create', 'peer', '--out', join(dir, 'peer')]).done,
      0,
    );
    assert.equal(await login(env.COCELL_WEB_TOKEN), 0);
    await manage('update', 'dev', '--role', 'normal');
    await eventually(async () => (await listed()) === 1);
    assert.equal(await login(key), 0);
    assert.equal(await start(['device', 'rotate', 'peer']).done, 1);
    assert.equal(await connect(env.COCELL_WEB_TOKEN).done, 1);
    assert.equal(await start(['exec', 'dev/app', '--', 'pwd']).done, 0);
    assert.equal(await start(['exec', 'other/app', '--', 'pwd']).done, 1);
    assert.equal(await login(env.COCELL_WEB_TOKEN), 0);
    await assert.rejects(run('exec', 'dev/app', '--', 'other'), { code: 127 });
    const pipe = start(['exec', 'dev/app', '--', 'cat']);
    const bytes = randomBytes(2 << 20),
      chunks = [];
    pipe.stdout.on('data', (b) => chunks.push(b));
    pipe.stdin.end(bytes);
    assert.equal(await pipe.done, 0);
    assert.deepEqual(Buffer.concat(chunks), bytes);
    await assert.rejects(
      run(
        'exec',
        'dev/app',
        '--',
        'sh',
        '-c',
        'printf "%s" "$1"; echo error >&2; exit 23',
        'sh',
        'a b&c',
      ),
      (e) => e.code === 23 && e.stdout === 'a b&c' && e.stderr === 'error\n',
    );
    for (const target of ['local/app', 'dev/app']) {
      assert.equal(JSON.parse((await run('project', 'complete', target)).stdout).status, 'completed');
      assert.equal(JSON.parse((await run('project', 'archive', target)).stdout).status, 'archived');
      assert.equal(readFileSync(join(workspace, 'keep.txt'), 'utf8'), 'project data');
      await assert.rejects(run('exec', target, '--', 'pwd'));
      assert.equal(JSON.parse((await run('project', 'restore', target)).stdout).status, 'active');
      await eventually(async () => JSON.parse((await run('project', 'inspect', target)).stdout).lifecycle.status === 'active');
      assert.equal((await run('exec', target, '--', 'pwd')).stdout.trim(), workspace);
    }
    assert.equal(JSON.parse((await run('project', 'create', 'local/created')).stdout).status, 'active');
    const created = JSON.parse((await run('project', 'inspect', 'local/created')).stdout).cwd;
    writeFileSync(join(created, 'keep.txt'), 'created project data');
    assert.equal(JSON.parse((await run('project', 'complete', 'local/created')).stdout).status, 'completed');
    assert.equal(JSON.parse((await run('project', 'archive', 'local/created')).stdout).status, 'archived');
    assert.equal(readFileSync(join(created, 'keep.txt'), 'utf8'), 'created project data');
    assert.equal(JSON.parse((await run('project', 'restore', 'local/created')).stdout).status, 'active');
    await run('project', 'remove', 'created');
    assert.equal(readFileSync(join(created, 'keep.txt'), 'utf8'), 'created project data');
    await run('project', 'create', 'local/missing');
    const missing = JSON.parse((await run('project', 'inspect', 'local/missing')).stdout).cwd;
    await run('project', 'complete', 'local/missing');
    await run('project', 'archive', 'local/missing');
    rmdirSync(missing);
    await assert.rejects(run('project', 'restore', 'local/missing'));
    assert.equal(existsSync(missing), false);
    await run('project', 'remove', 'missing');
    assert.equal(JSON.parse((await run('project', 'create', 'dev/remote-created')).stdout).status, 'active');
    await eventually(async () => (await listed()) === 2);
    const remoteCreated = JSON.parse((await run('project', 'inspect', 'dev/remote-created')).stdout).cwd;
    writeFileSync(join(remoteCreated, 'keep.txt'), 'remote project data');
    assert.equal(JSON.parse((await run('project', 'complete', 'dev/remote-created')).stdout).status, 'completed');
    assert.equal(JSON.parse((await run('project', 'archive', 'dev/remote-created')).stdout).status, 'archived');
    assert.equal(readFileSync(join(remoteCreated, 'keep.txt'), 'utf8'), 'remote project data');
    assert.equal(JSON.parse((await run('project', 'restore', 'dev/remote-created')).stdout).status, 'active');
    await run('project', 'remove', 'app');
    await eventually(async () => (await listed()) === 1);
    assert.equal(readFileSync(join(workspace, 'keep.txt'), 'utf8'), 'project data');
    await run(
      'project',
      'add',
      '.',
      '--name',
      'app',
      '--command',
      'pwd=/bin/pwd',
      '--command',
      'sh=/bin/sh',
    );
    await eventually(async () => (await listed()) === 2);
    await assert.rejects(manage('create', 'dev', '--out', join(dir, 'duplicate')));
    const active = start(['exec', 'dev/app', '--', 'sh', '-c', 'echo $$; exec /bin/sleep 30']);
    const [pid] = await once(active.stdout, 'data');
    const next = await issue('rotate');
    assert.notEqual(await active.done, 0);
    await eventually(() => {
      try {
        process.kill(Number(pid), 0);
        return false;
      } catch (e) {
        return e.code === 'ESRCH';
      }
    });
    await eventually(async () => (await listed()) === 0);
    connector.kill();
    await connector.done;
    assert.equal(await connect(key).done, 1);
    const updated = connect(next);
    await eventually(async () => (await listed()) === 2);
    assert.equal((await run('exec', 'dev/app', '--', 'pwd')).stdout.trim(), workspace);
    await manage('revoke', 'dev');
    await eventually(async () => (await listed()) === 0);
    updated.kill();
    await updated.done;
    assert.deepEqual(JSON.parse((await run('list')).stdout).filter((project) => project.project !== '@device').map((project) => project.device), ['local']);
    assert.equal(JSON.parse((await run('device', 'list')).stdout).find((item) => item.id === 'dev').online, false);
    assert.equal(await login(next), 1);
    assert.equal(JSON.parse((await run('whoami')).stdout).kind, 'web');
  },
);

test('Host PTY receives size changes, Ctrl+C and exit status', { timeout: 15000 }, async (t) => {
  const { run, listed, env, dir } = await fixture(t);
  await run('project', 'add', '.', '--name', 'app', '--command', 'sh=/bin/sh');
  await eventually(async () => (await listed()) === 1);
  const term = pty(
    process.execPath,
    [
      cli,
      'exec',
      '-it',
      'dev/app',
      '--',
      'sh',
      '-c',
      'test -t 0 && test -t 1 && test -t 2 || exit 99; stty size; trap "stty size" WINCH; echo READY; while :; do read line; done',
    ],
    { env, cwd: dir, cols: 91, rows: 32 },
  );
  let output = '',
    exited = false;
  term.onData((data) => {
    output += data;
  });
  const done = new Promise((resolve) =>
    term.onExit((e) => {
      exited = true;
      resolve(e.exitCode);
    }),
  );
  t.after(() => {
    if (!exited) term.kill();
  });
  await eventually(() => output.includes('READY'));
  assert.match(output, /32 91/);
  term.resize(121, 44);
  await eventually(() => output.includes('44 121'));
  term.write('\x03');
  assert.equal(await done, 130);
});
