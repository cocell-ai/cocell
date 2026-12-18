import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, lstatSync, realpathSync } from 'node:fs';
import { lstat, mkdir, readdir, readFile, rename, rm, open } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
export type Snapshot = { id: string; sha256: string; tree: string };

export function identity(path: string) {
  const info = lstatSync(path, { bigint: true });
  if (!info.isDirectory() || realpathSync(path) !== path) throw Error('Invalid managed directory');
  return [info.dev, info.ino, info.birthtimeNs].join(':');
}

async function digest(file: string) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

// Never silently skip mounted trees, sockets or device files.
async function checkTree(root: string) {
  if (process.platform !== 'linux') throw Error('Managed archives require Linux');
  const mounts = await readFile('/proc/self/mountinfo', 'utf8');
  for (const line of mounts.trim().split('\n')) {
    const path = line
      .split(' ')[4]
      .replace(/\\([0-7]{3})/g, (_, n) => String.fromCharCode(parseInt(n, 8)));
    if (path === root || path.startsWith(root + '/')) throw Error('Nested mount');
  }
  const manifest = createHash('sha256');
  async function visit(path: string) {
    for (const name of (await readdir(path)).sort()) {
      const child = join(path, name);
      const stat = await lstat(child, { bigint: true });
      manifest.update(
        JSON.stringify([
          child.slice(root.length),
          ...[stat.dev, stat.ino, stat.size, stat.ctimeNs].map(String),
        ]),
      );
      if (stat.isDirectory()) await visit(child);
      else if (!stat.isFile() && !stat.isSymbolicLink()) throw Error('Unsupported file type');
    }
  }
  await visit(root);
  return manifest.digest('hex');
}

async function tar(...args: string[]) {
  const { stderr } = await run('tar', args, {
    env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
    timeout: 900_000,
    killSignal: 'SIGKILL',
  });
  if (stderr) throw Error('Archive warnings');
}

export async function snapshot(cwd: string, dir: string): Promise<Snapshot> {
  const tree = await checkTree(cwd);
  const id = randomUUID();
  const file = join(dir, id + '.tar.gz');
  try {
    await tar('--acls', '--xattrs', '--sparse', '-czf', file, '-C', cwd, '.');
    const fd = await open(file, 'r');
    try {
      await fd.sync();
    } finally {
      await fd.close();
    }
    await tar('-dzf', file, '-C', cwd);
    const directory = await open(dir, 'r');
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
    return { id, sha256: await digest(file), tree };
  } catch (error) {
    await rm(file, { force: true });
    throw error;
  }
}

function archive(dir: string, snap: Snapshot) {
  if (!/^[a-f0-9-]{36}$/.test(snap.id)) throw Error('Invalid archive');
  return join(dir, snap.id + '.tar.gz');
}

export async function release(cwd: string, key: string, dir: string, snap: Snapshot) {
  const file = archive(dir, snap);
  if (identity(cwd) !== key || (await digest(file)) !== snap.sha256)
    throw Error('Identity changed');
  const staged = join(dirname(cwd), '.release-' + snap.id);
  await rename(cwd, staged);
  try {
    if (identity(staged) !== key) throw Error('Directory changed');
    await tar('-dzf', file, '-C', staged);
    if ((await checkTree(staged)) !== snap.tree) throw Error('Workspace changed');
  } catch (error) {
    await rename(staged, cwd);
    throw error;
  }
  await rm(staged, { recursive: true });
}

export async function recover(cwd: string, dir: string, snap: Snapshot) {
  const file = archive(dir, snap);
  if ((await digest(file)) !== snap.sha256) throw Error('Damaged archive');
  const temp = join(dirname(cwd), '.recover-' + randomUUID());
  await mkdir(temp, { mode: 0o700 });
  try {
    await tar('--acls', '--xattrs', '-xzf', file, '-C', temp);
    await tar('-dzf', file, '-C', temp);
    // Reserve the original name exclusively; never merge into a replacement directory.
    await mkdir(cwd, { mode: 0o700 });
    await rename(temp, cwd);
    return identity(cwd);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
