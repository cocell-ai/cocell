import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

const bin = join(homedir(), '.local', 'bin');
const root = join(homedir(), '.local', 'share', 'cocell', 'client');
const programs = [['cocell', 'cli.js'], ['cocelld', 'cocelld.js']];
for (const [name] of programs) {
  const target = join(bin, name);
  const previous = lstatSync(target, { throwIfNoEntry: false });
  if (previous && (!previous.isSymbolicLink() || !readlinkSync(target).startsWith(root + '/')))
    throw new Error('Move the existing ' + target + ' aside before installing');
}
mkdirSync(bin, { recursive: true });
mkdirSync(root, { recursive: true, mode: 0o700 });
const release = mkdtempSync(join(root, 'cli-'));
cpSync('dist', join(release, 'dist'), { recursive: true });
cpSync('package.json', join(release, 'package.json'));
cpSync('pnpm-lock.yaml', join(release, 'pnpm-lock.yaml'));
execFileSync('pnpm', ['install', '--prod', '--no-optional', '--offline', '--frozen-lockfile'], {
  cwd: release,
  stdio: 'inherit',
});
const native = 'node_modules/node-pty';
const binaries = existsSync(join(native, 'build/Release/pty.node'))
  ? 'build/Release'
  : 'prebuilds/' + process.platform + '-' + process.arch;
for (const part of ['package.json', 'LICENSE', 'lib', binaries]) {
  cpSync(join(native, part), join(release, native, part), { recursive: true });
}
for (const [name, script] of programs) {
  const entry = join(release, 'dist', script);
  const code = readFileSync(entry, 'utf8').replace(/^#!.*/, () => '#!' + process.execPath);
  writeFileSync(entry, code);
  const link = join(bin, '.' + name + '-' + process.pid);
  const target = join(bin, name);
  symlinkSync(entry, link);
  renameSync(link, target);
  console.log('Installed ' + target);
}
