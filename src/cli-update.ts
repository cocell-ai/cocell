import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  lstatSync, mkdtempSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const cliLink = join(homedir(), '.local', 'bin', 'cocell');
const releaseRoot = join(homedir(), '.local', 'share', 'cocell', 'client');
const npmEntry = 'node_modules/@cocell/cli/dist/cli.js';
const repository = 'cocell-ai/cocell';

export function managedCliEntry(path: string) {
  if (!path.startsWith(releaseRoot + '/')) return false;
  return /^(?:release-[a-f0-9]{12,64}(?:-local-[a-f0-9]{12})?\/node_modules\/@cocell\/cli|cli-[\w-]+)\/dist\/cli\.js$/.test(
    path.slice(releaseRoot.length + 1),
  );
}

async function download(url: string) {
  const response = await fetch(url, { signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw Error('CoCell release request failed (HTTP ' + response.status + ')');
  return response;
}

function hasPty(entry: string) {
  try {
    createRequire(entry)('node-pty');
    return true;
  } catch {
    return false;
  }
}

export async function updateCli() {
  const link = lstatSync(cliLink, { throwIfNoEntry: false });
  if (!link?.isSymbolicLink() || link.uid !== process.getuid?.())
    throw Error('Use the original installer to update this CoCell installation');
  const current = readlinkSync(cliLink);
  const root = lstatSync(releaseRoot);
  if (!managedCliEntry(current) || !root.isDirectory() || root.uid !== process.getuid?.() || root.mode & 0o077)
    throw Error('Expected an owner-only CoCell installation');

  const release = await (await download('https://api.github.com/repos/' + repository + '/releases/latest')).json() as {
    tag_name?: unknown; prerelease?: unknown; draft?: unknown;
  } | null;
  const tag = release?.tag_name;
  if (typeof tag !== 'string' || !/^cli-[a-f0-9]{40}$/.test(tag) ||
      release?.prerelease !== false || release.draft !== false)
    throw Error('Expected an official stable CoCell CLI release');
  const revision = tag.slice(4);
  const destination = join(releaseRoot, 'release-' + revision);
  const entry = join(destination, npmEntry);
  if (current.startsWith(destination + '-local-')) {
    console.log('This local build is based on the latest CoCell CLI release (' + tag + ')');
    return;
  }
  if (current === entry || current === join(releaseRoot, 'release-' + revision.slice(0, 12), npmEntry)) {
    console.log('CoCell CLI is up to date (' + tag + ')');
    return;
  }

  const temp = mkdtempSync(join(releaseRoot, '.update-'));
  const temporaryLink = join(dirname(cliLink), '.cocell-' + process.pid);
  try {
    if (!lstatSync(destination, { throwIfNoEntry: false })) {
      const base = `https://github.com/${repository}/releases/download/${tag}/`;
      const checksum = /^([a-f0-9]{64}) [ *]cocell-cli\.tgz\s*$/.exec(
        await (await download(base + 'cocell-cli.tgz.sha256')).text(),
      )?.[1];
      if (!checksum) throw Error('Invalid CoCell release checksum');
      const payload = Buffer.from(await (await download(base + 'cocell-cli.tgz')).arrayBuffer());
      if (createHash('sha256').update(payload).digest('hex') !== checksum)
        throw Error('CoCell release checksum mismatch');
      const archive = join(temp, 'cocell-cli.tgz');
      const install = join(temp, 'installation');
      writeFileSync(archive, payload, { mode: 0o600 });
      execFileSync('npm', [
        'install', '--prefix', install, '--no-audit', '--no-fund', archive,
      ], { timeout: 120000, stdio: 'inherit' });
      validateInstall(join(install, npmEntry), current);
      renameSync(install, destination);
    } else validateInstall(entry, current);
    if (readlinkSync(cliLink) !== current) throw Error('CoCell installation changed during the update');
    symlinkSync(entry, temporaryLink);
    renameSync(temporaryLink, cliLink);
    console.log('Installed CoCell CLI ' + tag);
  } finally {
    rmSync(temp, { recursive: true, force: true });
    rmSync(temporaryLink, { force: true });
  }
}

function validateInstall(entry: string, previous: string) {
  execFileSync(process.execPath, [entry, '--version'], { timeout: 10000, stdio: 'ignore' });
  if (hasPty(previous)) createRequire(entry)('node-pty');
}
