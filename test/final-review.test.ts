/** Findings of the final review of f033719, one test per finding. Each failed on f033719. */
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { after, before, describe, it } from 'node:test';

import { NixiEppClient } from '../src/client.js';
import { checkCredentials } from '../src/credentials.js';
import { isNixiEppError } from '../src/errors.js';
import * as v from '../src/validate.js';
import { makePki, type Pki } from './helpers/certs.js';
import { clientFor, optionsFor } from './helpers/common.js';
import { FakeRegistry } from './helpers/fake-registry.js';

let pki: Pki;
let fake: FakeRegistry;
before(async () => {
  pki = makePki();
  fake = await FakeRegistry.start({ pki });
});
after(async () => {
  await fake.close();
  pki.cleanup();
});

const chunksOf = (s: string) => Array.from({ length: Math.floor(s.length / 10) }, (_, i) => s.slice(i * 10, i * 10 + 10));

describe('1. key material is never echoed, whatever its spacing', () => {
  const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const pkcs8 = ec.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const sec1 = ec.privateKey.export({ type: 'sec1', format: 'pem' }).toString();
  const body = (pem: string) => pem.split('\n').filter((l) => l && !l.startsWith('-----'));
  const forms = [
    ['EC P-256 PKCS#8, lines joined with spaces', body(pkcs8).join(' ')],
    ['EC P-256 SEC1, lines joined with spaces', body(sec1).join(' ')],
    ['EC P-256 PKCS#8, one line', body(pkcs8).join('')],
    ['EC P-256 SEC1, lines joined with tabs', body(sec1).join('\t')],
    ['EC P-256 PKCS#8, with the header and spaces instead of newlines', pkcs8.trim().replace(/\n/g, ' ').replace(/-----BEGIN PRIVATE KEY----- /, '')],
  ] as const;

  for (const [what, value] of forms) {
    it(`${what} (${value.length} characters) is named by its length only`, () => {
      const text = checkCredentials({ certificate: pki.client.cert, privateKey: value, caFile: pki.serverCa.cert, host: '127.0.0.1' }).problems.join('\n');
      assert.match(text, new RegExp(`^privateKey: the value given \\(${value.length} characters\\)`));
      const compact = value.replace(/\s+/g, '');
      for (const c of chunksOf(compact)) assert.ok(!text.replace(/\s+/g, '').includes(c), `key material in: ${text}`);
    });
  }

  it('and a connect() with it fails as config without it', async () => {
    const value = body(pkcs8).join(' ');
    const { client } = clientFor(fake, pki, { privateKey: value });
    const err = await client.connect().catch((e: unknown) => e);
    assert.ok(isNixiEppError(err) && err.kind === 'config', String(err));
    for (const c of chunksOf(value.replace(/\s+/g, ''))) assert.ok(!err.message.replace(/\s+/g, '').includes(c), err.message);
  });

  it('a path is still named', () => {
    const text = checkCredentials({ certificate: pki.client.cert, privateKey: '/etc/nixi epp/missing client.key', caFile: pki.serverCa.cert, host: '127.0.0.1' }).problems.join('\n');
    assert.match(text, /cannot read \/etc\/nixi epp\/missing client\.key \(ENOENT\)/);
  });
});

describe('3. LDH hyphen rules for U-labels', () => {
  for (const name of ['-परीक्षा.भारत', 'परीक्षा-.भारत', 'परीक्षा-.in', '-परीक्षा.co.in', 'xn----uud6dya0b4bl9h.xn--h2brj9c', 'xn----tud6dya0b4bl9h.in']) {
    it(`refuses ${name}`, () => {
      assert.throws(() => v.domainName(name), (e: unknown) => isNixiEppError(e) && e.kind === 'validation' && /hyphen at the start or end/.test(e.message));
    });
  }

  it('a hyphen inside a U-label is fine, and "--" at positions 3 and 4 stays refused', () => {
    assert.equal(v.domainName('प-रीक्षा.in'), 'xn----uud5dza0b4bl9h.in');
    assert.throws(() => v.domainName('हि--दी.in'), /positions 3 and 4/);
  });
});

describe('4. documentation addresses: only through an explicit test option', () => {
  it('the special-use table is the IANA one', () => {
    assert.deepEqual(
      v.SPECIAL_USE_V4.map(([net, bits]) => `${net}/${bits}`),
      ['0.0.0.0/32', '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24', '192.88.99.0/24', '192.168.0.0/16', '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/4', '240.0.0.0/4'],
    );
    assert.deepEqual(
      v.SPECIAL_USE_V6.map(([net, bits]) => `${net}/${bits}`),
      ['::/128', '::1/128', '::ffff:0:0/96', 'fc00::/7', 'fe80::/10', 'fec0::/10', 'ff00::/8', '2001:db8::/32', '3fff::/20', '2001::/32', '2001:2::/48', '2001:10::/28', '2001:20::/28'],
    );
    assert.deepEqual(
      [...v.SPECIAL_USE_V4, ...v.SPECIAL_USE_V6].filter(([, , , doc]) => doc).map(([net, bits]) => `${net}/${bits}`),
      ['192.0.2.0/24', '198.51.100.0/24', '203.0.113.0/24', '2001:db8::/32', '3fff::/20'],
    );
  });

  it('{ documentation: true } lets the documentation ranges through and nothing else', () => {
    for (const ip of ['192.0.2.1', '198.51.100.1', '203.0.113.10', '2001:db8::10', '3fff::1']) {
      assert.throws(() => v.publicAddress(ip), /documentation/);
      assert.equal(v.publicAddress(ip, 'address', { documentation: true }), ip);
    }
    for (const ip of ['10.0.0.1', '127.0.0.1', 'fe80::1', '4000::1']) assert.throws(() => v.publicAddress(ip, 'address', { documentation: true }));
  });

  it('allowDocumentationAddresses is refused without a host override (it is for a test registry)', () => {
    const o = optionsFor(fake, pki);
    delete (o as { host?: string }).host;
    assert.throws(() => new NixiEppClient({ ...o, allowDocumentationAddresses: true }), (e: unknown) => isNixiEppError(e) && e.kind === 'config' && /test registry/.test(e.message));
    assert.throws(() => new NixiEppClient({ ...optionsFor(fake, pki), allowDocumentationAddresses: 'yes' as unknown as boolean }), /true or false/);
  });

  it('with it, a host takes documentation glue; without it, the library refuses it', async () => {
    fake.seedDomain('docglue.in');
    const { client } = clientFor(fake, pki, { allowDocumentationAddresses: true });
    await client.connect();
    const r = await client.host.create('ns1.docglue.in', ['203.0.113.10', '2001:db8::10']);
    assert.equal(r.code, 1000);
    await assert.rejects(client.host.setAddresses('ns1.docglue.in', ['10.0.0.1']), /private/);
    await client.close();
    const strict = clientFor(fake, pki).client;
    await strict.connect();
    await assert.rejects(strict.host.create('ns2.docglue.in', ['203.0.113.10']), /TEST-NET-3/);
    await strict.close();
  });
});
