import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

// Web owns the proxy and its protocol. Only ship the reviewed bytes, even
// when building with a sibling Web checkout or a previous build's cache.
const web = '65a2362dae83d5a5cb1ea6c4e23ff18af6dae9c5';
const sha256 = '7895f4169bd33a0a716e03e57b4b815f687e468181a3211802e8aa523a0968a7';
const target = 'dist/manager/gemini-acp.mjs';
const valid = bytes => createHash('sha256').update(bytes).digest('hex') === sha256;
let bytes = ['../co-cell-web/host/gemini-acp', target].filter(existsSync).map(f => readFileSync(f)).find(valid);
if (!bytes) {
  const url = 'https://raw.githubusercontent.com/cocell-ai/cocell-web/' + web + '/host/gemini-acp';
  const response = await fetch(url, { signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw Error('Cannot download Gemini proxy (HTTP ' + response.status + ')');
  bytes = Buffer.from(await response.arrayBuffer());
  if (!valid(bytes)) throw Error('Gemini proxy checksum mismatch');
}
writeFileSync(target, bytes);
let revision;
try {
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  revision = git('rev-parse', 'HEAD') + (git('status', '--porcelain') ? '-dirty' : '');
} catch { revision = 'local'; }
writeFileSync('dist/build.json', JSON.stringify({ revision, geminiProxy: { web, sha256 } }) + '\n');
