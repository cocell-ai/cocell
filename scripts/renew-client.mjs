import { execFileSync } from 'node:child_process';
import { X509Certificate, createPrivateKey, randomBytes } from 'node:crypto';
import {
  mkdtempSync,
  readFileSync,
  writeFileSync,
  renameSync,
  rmSync,
  statSync,
  existsSync,
} from 'node:fs';
import { get } from 'node:https';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { clusterOptions, secret } from './secret.mjs';

// Dedicated Traefik client CA bundle. Keep the client key local. Each signer
// is used once, and old clients retain trust until their CA expires.
function sign(key) {
  const cwd = mkdtempSync('/dev/shm/cocell-ca-');
  const run = (...args) => execFileSync('openssl', args, { cwd, stdio: 'pipe', timeout: 10000 });
  try {
    const id = randomBytes(12).toString('hex');
    run(
      'req',
      '-new',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-nodes',
      '-x509',
      '-days',
      '31',
      '-subj',
      '/CN=cocell-' + id,
      '-addext',
      'basicConstraints=critical,CA:TRUE,pathlen:0',
      '-addext',
      'keyUsage=critical,keyCertSign,cRLSign',
      '-keyout',
      'ca.key',
      '-out',
      'ca.crt',
    );
    run('req', '-new', '-key', key, '-subj', '/CN=cocell-client', '-out', 'client.csr');
    writeFileSync(
      join(cwd, 'extensions'),
      'basicConstraints=critical,CA:FALSE\nextendedKeyUsage=clientAuth\nkeyUsage=critical,digitalSignature\n',
    );
    run(
      'x509',
      '-req',
      '-in',
      'client.csr',
      '-CA',
      'ca.crt',
      '-CAkey',
      'ca.key',
      '-set_serial',
      '1',
      '-days',
      '30',
      '-extfile',
      'extensions',
      '-out',
      'client.crt',
    );
    run('verify', '-purpose', 'sslclient', '-CAfile', 'ca.crt', 'client.crt');
    return {
      ca: readFileSync(join(cwd, 'ca.crt'), 'utf8'),
      cert: readFileSync(join(cwd, 'client.crt'), 'utf8'),
    };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

// A plain HTTPS GET to the ws server must reach its upgrade-required response.
function probe(url, cert, key) {
  return new Promise((resolve) => {
    const req = get(url, { cert, key, agent: false, signal: AbortSignal.timeout(4000) }, (res) => {
      res.resume();
      resolve(res.statusCode === 426);
    });
    req.on('error', () => resolve(false));
  });
}

async function main() {
  process.umask(0o077);
  const { values: v } = parseArgs({
    options: {
      ...clusterOptions,
      dir: { type: 'string' },
      server: { type: 'string' },
      check: { type: 'boolean' },
    },
  });
  if (!v.dir || !v.server || !v.server.startsWith('wss://'))
    throw new Error('Specify --dir and --server wss://HOST');
  const url = new URL('/list', v.server);
  url.protocol = 'https:';
  if (url.username || url.password) throw new Error('Invalid server');
  const dir = resolve(v.dir),
    keyFile = join(dir, 'client.key'),
    certFile = join(dir, 'client.crt');
  if (statSync(keyFile).mode & 0o077 || statSync(dir).mode & 0o077)
    throw new Error('Require private client directory and key');
  const key = readFileSync(keyFile),
    current = new X509Certificate(readFileSync(certFile));
  if (!current.checkPrivateKey(createPrivateKey(key)))
    throw new Error('Client certificate and key mismatch');
  const due = Date.parse(current.validTo) - Date.now() <= 7 * 86400000;
  console.log('Client certificate expires', current.validTo);
  if (!due && !v.check) return;
  const store = secret(v);
  const pem = store.read('tls.ca');
  if (store.read('ca.crt') !== pem)
    throw new Error('Expected a dedicated client CA bundle with matching fields');
  const blocks = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) ?? [];
  if (blocks.join('').replace(/\s/g, '') !== pem.replace(/\s/g, ''))
    throw new Error('Unexpected CA bundle format');
  const roots = blocks.map((b) => new X509Certificate(b));
  if (roots.some((c) => !c.ca) || !roots.some((c) => current.verify(c.publicKey)))
    throw new Error('Unexpected client CA');
  if (v.check) {
    sign(keyFile);
    if (!(await probe(url, current.toString(), key)) || (await probe(url)))
      throw new Error('Client TLS check failed');
    console.log('Signing and mutual TLS checks passed. No change.');
    return;
  }
  // Reuse a staged public certificate if a previous run stopped after publishing trust.
  const pending = join(dir, 'pending.json');
  let next = existsSync(pending) ? JSON.parse(readFileSync(pending, 'utf8')) : undefined;
  if (!next || Date.parse(new X509Certificate(next.cert).validTo) - Date.now() < 7 * 86400000) {
    next = sign(keyFile);
    writeFileSync(pending, JSON.stringify(next));
  }
  const ca = new X509Certificate(next.ca),
    leaf = new X509Certificate(next.cert);
  if (!ca.ca || !leaf.verify(ca.publicKey) || !leaf.checkPrivateKey(createPrivateKey(key)))
    throw new Error('Invalid staged certificate');
  if (!roots.some((c) => c.fingerprint256 === ca.fingerprint256)) {
    const bundle = [
      ...roots.filter((c) => Date.parse(c.validTo) > Date.now() || current.verify(c.publicKey)),
      ca,
    ]
      .map((c) => c.toString().trim() + '\n')
      .join('');
    store.update({ 'tls.ca': bundle, 'ca.crt': bundle });
  }
  for (let n = 0; n < 20; n++) {
    if (await probe(url, next.cert, key)) {
      if (await probe(url)) throw new Error('Endpoint did not enforce mutual TLS');
      for (const [name, data] of [
        ['ca.crt', next.ca],
        ['client.crt', next.cert],
      ]) {
        const target = join(dir, name);
        writeFileSync(target + '.next', data);
        renameSync(target + '.next', target);
      }
      rmSync(pending);
      console.log('Renewed client certificate until', leaf.validTo);
      return;
    }
    await delay(2000);
  }
  throw new Error('New certificate not accepted. Kept current client certificate.');
}
main().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
