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

const bin = join(homedir(), '.local', 'bin');
const target = join(bin, 'cocell');
const root = join(homedir(), '.local', 'share', 'cocell', 'client');
const previous = lstatSync(target, { throwIfNoEntry: false });
if (previous && (!previous.isSymbolicLink() || !readlinkSync(target).startsWith(root + '/')))
  throw new Error('Move the existing ' + target + ' aside before installing');
mkdirSync(bin, { recursive: true });
mkdirSync(root, { recursive: true, mode: 0o700 });
const release = mkdtempSync(join(root, 'cli-'));
cpSync('dist', join(release, 'dist'), { recursive: true });
for (const name of ['ws', 'postgres'])
  cpSync('node_modules/' + name, join(release, 'node_modules', name), {
    recursive: true,
    dereference: true,
  });
const native = 'node_modules/node-pty';
const binaries = existsSync(join(native, 'build/Release/pty.node'))
  ? 'build/Release'
  : 'prebuilds/' + process.platform + '-' + process.arch;
for (const part of ['package.json', 'LICENSE', 'lib', binaries]) {
  cpSync(join(native, part), join(release, native, part), { recursive: true });
}
cpSync('package.json', join(release, 'package.json'));
const entry = join(release, 'dist', 'cli.js');
const code = readFileSync(entry, 'utf8').replace(/^#!.*/, () => '#!' + process.execPath);
writeFileSync(entry, code);
const link = join(bin, '.cocell-' + process.pid);
symlinkSync(entry, link);
renameSync(link, target);
console.log('Installed ' + target);
