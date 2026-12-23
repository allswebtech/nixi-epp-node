import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { NixiEppClient } from '../src/client.js';
import { checkCredentials } from '../src/credentials.js';
import { isNixiEppError } from '../src/errors.js';
import { makePki, type Pki } from './helpers/certs.js';
import { CLIENT_ID, PASSWORD } from './helpers/fake-registry.js';

let pki: Pki;
before(() => {
  pki = makePki();
});
after(() => pki.cleanup());

const base = () => ({ certificate: pki.client.cert, privateKey: pki.client.key, environment: 'ote' as const });
const DAY = 86_400_000;

describe('checkCredentials (offline, before any connection)', () => {
  it('reports the certificate: subject, issuer, dates, key, chain', () => {
    const r = checkCredentials({ ...base(), clientId: CLIENT_ID });
    assert.deepEqual(r.problems, []);
    assert.equal(r.subject, 'CN=example_in');
    assert.equal(r.issuer, 'CN=Test EPP Client CA');
    assert.equal(r.keyType, 'EC');
    assert.equal(r.keyBits, 256);
    assert.equal(r.chainCertificates, 0);
    assert.ok(r.daysLeft! >= 29 && r.daysLeft! <= 30);
    assert.match(r.notAfter!, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  });

  it('never contains key material', () => {
    const r = JSON.stringify(checkCredentials(base()));
    assert.ok(!r.includes('PRIVATE KEY'));
    const keyBody = pki.client.key.split('\n')[1]!;
    assert.ok(!r.includes(keyBody));
  });

  it('accepts PEM text or file paths', () => {
    assert.deepEqual(checkCredentials({ certificate: pki.client.certFile, privateKey: pki.client.keyFile, environment: 'ote' }).problems, []);
  });

  it('accepts leaf, leaf + chain, and full chain', () => {
    assert.equal(checkCredentials({ ...base(), certificate: pki.client.cert + pki.clientCa.cert }).chainCertificates, 1);
    assert.deepEqual(checkCredentials({ ...base(), certificate: pki.client.cert + pki.clientCa.cert }).problems, []);
  });

  it('refuses an expired certificate', () => {
    const r = checkCredentials(base(), new Date(Date.now() + 60 * DAY));
    assert.match(r.problems.join(), /expired on/);
    assert.ok(r.daysLeft! < 0);
  });

  it('refuses a certificate expired at issue (real dates, not a moved clock)', () => {
    const old = pki.issue({ cn: CLIENT_ID, startDate: '20200101000000Z', endDate: '20210101000000Z' });
    assert.match(checkCredentials({ ...base(), certificate: old.cert, privateKey: old.key }).problems.join(), /expired on 2021-01-01/);
  });

  it('refuses a certificate that is not valid yet', () => {
    const future = pki.issue({ cn: CLIENT_ID, startDate: '20990101000000Z', endDate: '20991231000000Z' });
    assert.match(checkCredentials({ ...base(), certificate: future.cert, privateKey: future.key }).problems.join(), /not valid before 2099-01-01/);
    assert.match(checkCredentials(base(), new Date(Date.now() - 10 * DAY)).problems.join(), /not valid before/);
  });

  it('refuses a key that does not belong to the certificate', () => {
    assert.match(checkCredentials({ ...base(), privateKey: pki.rogue.key }).problems.join(), /does not belong to the certificate/);
  });

  it('refuses the chain before the leaf, saying what to do', () => {
    const r = checkCredentials({ ...base(), certificate: pki.clientCa.cert + pki.client.cert });
    assert.match(r.problems.join(), /lists the chain before the registrar certificate/);
  });

  it('refuses a CSR given as the certificate', () => {
    assert.match(checkCredentials({ ...base(), certificate: pki.csr(CLIENT_ID) }).problems.join(), /certificate signing request \(CSR\)/);
  });

  it('notices swapped certificate and key', () => {
    const r = checkCredentials({ ...base(), certificate: pki.client.key, privateKey: pki.client.cert });
    assert.match(r.problems.join(), /swapped/);
  });

  it('warns with fewer than 30 days left', () => {
    const r = checkCredentials(base(), new Date(Date.now() + 20 * DAY));
    assert.deepEqual(r.problems, []);
    assert.match(r.warnings.join(), /expires on .* \(\d+ days\)/);
  });

  it('warns on a key that is not RSA 4096', () => {
    assert.match(checkCredentials(base()).warnings.join(), /RSA keys of 4096 bits/);
    const rsa2048 = pki.issue({ cn: CLIENT_ID, key: 'rsa2048' });
    const r = checkCredentials({ ...base(), certificate: rsa2048.cert, privateKey: rsa2048.key });
    assert.equal(r.keyType, 'RSA');
    assert.equal(r.keyBits, 2048);
    assert.match(r.warnings.join(), /RSA 2048-bit/);
  });

  it('no key warning for RSA 4096', () => {
    const rsa4096 = pki.issue({ cn: CLIENT_ID, key: 'rsa4096' });
    const r = checkCredentials({ ...base(), certificate: rsa4096.cert, privateKey: rsa4096.key });
    assert.equal(r.keyBits, 4096);
    assert.ok(!r.warnings.some((w) => /bits/.test(w)), r.warnings.join());
  });

  it('warns when the common name is not the client ID', () => {
    assert.match(checkCredentials({ ...base(), clientId: 'another_in' }).warnings.join(), /common name "example_in" is not the clientId/);
  });

  it('an encrypted key needs its passphrase, and a wrong one is named as such', () => {
    const encrypted = pki.encrypt(pki.client, 'right-passphrase');
    assert.deepEqual(checkCredentials({ ...base(), privateKey: encrypted, passphrase: 'right-passphrase' }).problems, []);
    assert.match(checkCredentials({ ...base(), privateKey: encrypted }).problems.join(), /encrypted: set the passphrase/);
    for (let i = 0; i < 20; i++) {
      assert.match(checkCredentials({ ...base(), privateKey: encrypted, passphrase: `wrong-${i}` }).problems.join(), /passphrase does not open/);
    }
  });

  it('missing, unreadable and non-PEM files are named', () => {
    assert.match(checkCredentials({ ...base(), certificate: path.join(pki.dir, 'nope.pem') }).problems.join(), /cannot read .*ENOENT/);
    const der = path.join(pki.dir, 'cert.der');
    writeFileSync(der, Buffer.from([0x30, 0x82, 0x01, 0x00]));
    assert.match(checkCredentials({ ...base(), certificate: der }).problems.join(), /is not PEM/);
  });

  it('a directory or a FIFO is named as not a file, and the FIFO does not hang the check', { skip: process.platform === 'win32' ? 'no FIFOs on Windows' : false }, () => {
    assert.match(checkCredentials({ ...base(), certificate: pki.dir }).problems.join(), /is not a file/);
    const fifo = path.join(pki.dir, 'cert.fifo');
    execFileSync('mkfifo', [fifo]);
    assert.match(checkCredentials({ ...base(), certificate: fifo }).problems.join(), /is not a file/);
  });

  it('PEM blocks: one END per BEGIN of the same type, a header inside another, many headers without END within 2 seconds', () => {
    // A header without END does not hide the block that starts inside it.
    const nested = `-----BEGIN JUNK${pki.client.cert}`;
    assert.deepEqual(checkCredentials({ ...base(), certificate: nested }).problems, []);
    // An unterminated block of another type before the certificate does not hide it either.
    assert.deepEqual(checkCredentials({ ...base(), certificate: `-----BEGIN X509 CRL-----\nabc\n${pki.client.cert}` }).problems, []);
    // Two blocks with nothing between them are both found.
    assert.equal(checkCredentials({ ...base(), certificate: pki.client.cert.trim() + pki.clientCa.cert }).chainCertificates, 1);
    const started = Date.now();
    for (const many of ['-----BEGIN CERTIFICATE-----\n'.repeat(40_000), Array.from({ length: 40_000 }, (_, i) => `-----BEGIN T${i}-----\n`).join('')]) {
      assert.match(checkCredentials({ ...base(), certificate: many }).problems.join(), /no readable PEM certificate/);
    }
    assert.ok(Date.now() - started < 2000, `took ${Date.now() - started} ms`);
  });

  it('the bundled CAs are valid today; a caFile with no valid CA is refused', () => {
    assert.deepEqual(checkCredentials({ ...base(), environment: 'production' }).problems, []);
    assert.match(checkCredentials(base(), new Date(Date.UTC(2031, 5, 1))).problems.join(), /bundled ote CA holds no certificate valid today/);
    const expired = pki.issue({ cn: 'Old CA', startDate: '20200101000000Z', endDate: '20210101000000Z', ext: 'basicConstraints=critical,CA:TRUE\n' });
    assert.match(checkCredentials({ ...base(), caFile: expired.cert }).problems.join(), /caFile holds no certificate valid today/);
  });

  it('the bundled OT&E root is the issuer the OT&E server presents (measured 12 Dec 2026)', async () => {
    const { X509Certificate } = await import('node:crypto');
    const { OTE_CA, PRODUCTION_CA } = await import('../src/ca.js');
    const { HOSTS } = await import('../src/namespaces.js');
    assert.equal(HOSTS.ote, 'epp.ote.nixiregistry.in');
    const ote = new X509Certificate(OTE_CA);
    assert.match(ote.subject, /CN=TRS OT&E Server Root CA 2026/);
    assert.equal(ote.ca, true);
    assert.match(new X509Certificate(PRODUCTION_CA).subject, /CN=TRS Production Server Root CA 2026/);
  });

  it('a host override without caFile is a problem', () => {
    assert.match(checkCredentials({ ...base(), host: 'localhost' }).problems.join(), /caFile is required/);
  });
});

describe('connect() refuses bad credentials before opening a connection', () => {
  const options = (over: Record<string, unknown> = {}) => ({ environment: 'ote' as const, clientId: CLIENT_ID, password: PASSWORD, certificate: pki.client.cert, privateKey: pki.client.key, caFile: pki.serverCa.cert, host: '127.0.0.1', port: 9, ...over });

  for (const [what, over, pattern] of [
    ['an expired certificate', () => ({ certificate: pki.issue({ cn: CLIENT_ID, startDate: '20200101000000Z', endDate: '20210101000000Z' }).cert }), /expired/],
    ['a key mismatch', () => ({ privateKey: pki.rogue.key }), /does not belong/],
    ['a CSR', () => ({ certificate: pki.csr(CLIENT_ID) }), /CSR/],
    ['the chain before the leaf', () => ({ certificate: pki.clientCa.cert + pki.client.cert }), /chain before/],
  ] as const) {
    it(what, async () => {
      // Port 9 on 127.0.0.1: a connection attempt would fail with `connect`; `config` proves none was made.
      const client = new NixiEppClient(options(over()));
      await assert.rejects(client.connect(), (err: unknown) => isNixiEppError(err) && err.kind === 'config' && err.retryable === false && pattern.test(err.message));
    });
  }

  it('options are checked in the constructor, without I/O', () => {
    const bad = (over: Record<string, unknown>, pattern: RegExp) =>
      assert.throws(() => new NixiEppClient(options(over) as never), (err: unknown) => isNixiEppError(err) && err.kind === 'config' && pattern.test(err.message));
    bad({ environment: 'staging' }, /environment/);
    bad({ password: 'p'.repeat(17) }, /longer than 16 characters.*RFC 8807/);
    bad({ clientId: 'x' }, /clientId/);
    bad({ caFile: undefined }, /caFile is required/);
    bad({ port: 70000 }, /port/);
    bad({ timeouts: { read: 0 } }, /seconds/);
    bad({ certificate: '' }, /certificate is required/);
    // A missing file is not read in the constructor.
    assert.doesNotThrow(() => new NixiEppClient(options({ certificate: '/no/such/file.pem' })));
  });
});
