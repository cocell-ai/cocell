import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:https';
import { createSecureContext } from 'node:tls';
import { promisify } from 'node:util';

test(
  'client renewal keeps prior trust, waits for mTLS and skips fresh certificates',
  { skip: process.platform !== 'linux', timeout: 20000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'cocell-tls-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const read = (file) => readFileSync(join(dir, file), 'utf8');
    const write = (file, text, mode = 0o600) => writeFileSync(join(dir, file), text, { mode });
    const ssl = (...args) => execFileSync('openssl', args, { cwd: dir, stdio: 'pipe' });
    for (const name of ['ca', 'server']) {
      ssl(
        'req',
        '-x509',
        '-newkey',
        'ec',
        '-pkeyopt',
        'ec_paramgen_curve:prime256v1',
        '-nodes',
        '-days',
        '3',
        '-subj',
        '/CN=' + name,
        '-addext',
        name === 'ca' ? 'basicConstraints=critical,CA:TRUE' : 'subjectAltName=DNS:localhost',
        '-keyout',
        name + '.key',
        '-out',
        name + '.crt',
      );
    }
    ssl(
      'req',
      '-new',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-nodes',
      '-subj',
      '/CN=client',
      '-keyout',
      'client.key',
      '-out',
      'client.csr',
    );
    ssl(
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
      '1',
      '-out',
      'client.crt',
    );
    const original = read('client.crt'),
      root = read('ca.crt'),
      encoded = Buffer.from(root).toString('base64');
    write(
      'resource',
      JSON.stringify({
        metadata: { resourceVersion: '1' },
        data: { 'tls.ca': encoded, 'ca.crt': encoded },
      }),
    );
    // A local stand-in for the Secret store. Both ends of TLS use real certificates.
    write(
      'kubectl',
      `#!${process.execPath}
const fs=require('node:fs');
if(process.argv.includes('get'))process.stdout.write(fs.readFileSync('resource'));
else if(process.argv.includes('replace')){
 const obj=JSON.parse(fs.readFileSync(0));
 if(obj.metadata.resourceVersion!=='1')process.exit(2);
 obj.metadata.resourceVersion='2';fs.writeFileSync('resource',JSON.stringify(obj))
}else process.exit(1)`,
      0o700,
    );
    const bundle = () =>
      Buffer.from(JSON.parse(read('resource')).data['tls.ca'], 'base64').toString();
    const tls = { key: read('server.key'), cert: read('server.crt') };
    let seen;
    const server = createServer(
      {
        ...tls,
        requestCert: true,
        rejectUnauthorized: true,
        SNICallback: (_, cb) => cb(null, createSecureContext({ ...tls, ca: bundle() })),
      },
      (req, res) => {
        seen = req.socket.getPeerCertificate().fingerprint256;
        assert.equal(read('client.crt'), original);
        res.writeHead(426).end();
      },
    );
    server.listen(0, 'localhost');
    await once(server, 'listening');
    t.after(() => server.close());
    const run = () =>
      promisify(execFile)(
        process.execPath,
        [
          resolve('scripts/renew-client.mjs'),
          '--context',
          'fixture',
          '--namespace',
          'fixture',
          '--secret',
          'bundle',
          '--server',
          'wss://localhost:' + server.address().port,
          '--dir',
          dir,
        ],
        {
          cwd: dir,
          timeout: 12000,
          env: { PATH: dir + ':' + process.env.PATH, NODE_EXTRA_CA_CERTS: join(dir, 'server.crt') },
        },
      );
    await run();
    const renewed = new X509Certificate(read('client.crt'));
    assert.equal(renewed.fingerprint256, seen);
    assert(renewed.verify(new X509Certificate(read('ca.crt')).publicKey));
    assert(bundle().includes(root.trim()));
    await run();
    assert.equal(new X509Certificate(read('client.crt')).fingerprint256, seen);
  },
);
