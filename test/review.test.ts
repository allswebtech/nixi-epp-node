/**
 * Findings of the independent review of 0.1.0 (main @d0102ac), one test per finding. The R*
 * tests are the reviewer's proofs; each failed on d0102ac.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { checkCredentials } from '../src/credentials.js';
import { isNixiEppError } from '../src/errors.js';
import { maskText, maskXml } from '../src/mask.js';
import { XmlError, parseXml } from '../src/xml.js';
import { makePki, type Pki } from './helpers/certs.js';
import { clientFor } from './helpers/common.js';
import { CLIENT_ID, FakeRegistry, OTHER_REGISTRAR } from './helpers/fake-registry.js';

let pki: Pki;
let fake: FakeRegistry;
before(async () => {
  pki = makePki();
  fake = await FakeRegistry.start({ pki });
  fake.seedDomain('example.in');
});
after(async () => {
  await fake.close();
  pki.cleanup();
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const why = (r: PromiseSettledResult<unknown>) => (r.status === 'rejected' ? `${(r.reason as Error & { kind?: string }).kind}: ${(r.reason as Error).message}` : 'ok');

describe('1. one session shared by withSession batches, health() and connect()', () => {
  it('R1 two withSession batches on one client: the first one to end does not close the other one', async () => {
    const { client } = clientFor(fake, pki);
    const logins = fake.logins;
    const a = client.withSession(async (c) => c.domain.info('example.in'));
    const b = client.withSession(async (c) => {
      await sleep(150);
      return c.domain.info('example.in');
    });
    const [ra, rb] = await Promise.allSettled([a, b]);
    assert.equal(ra.status, 'fulfilled', why(ra));
    assert.equal(rb.status, 'fulfilled', `batch B failed: ${why(rb)}`);
    assert.equal(fake.logins, logins + 1, 'both batches used one login');
    assert.equal(client.connected, false, 'the last batch closed the session');
  });

  it("R2 health() during another caller's connect() leaves that caller's session open", async () => {
    const { client } = clientFor(fake, pki);
    const work = client.connect().then(async () => {
      await sleep(150);
      return client.domain.info('example.in');
    });
    const h = client.health();
    const [rw, rh] = await Promise.allSettled([work, h]);
    assert.equal(rw.status, 'fulfilled', `work failed: ${why(rw)}`);
    assert.equal(rh.status, 'fulfilled', why(rh));
    assert.equal(client.connected, true, 'connect() opened it, so it stays open until close()');
    await client.close();
    assert.equal(client.connected, false);
  });

  it('health() first, then connect(): the session stays open for the caller of connect()', async () => {
    const { client } = clientFor(fake, pki);
    const [h] = await Promise.all([client.health(), client.connect()]);
    assert.equal(h.greeting.serverId, 'nixi EPP Server - test');
    assert.equal(client.connected, true);
    assert.equal((await client.domain.info('example.in')).name, 'example.in');
    await client.close();
  });

  it('withSession inside a session opened with connect() leaves it open', async () => {
    const { client } = clientFor(fake, pki);
    await client.connect();
    await client.withSession((c) => c.domain.info('example.in'));
    assert.equal(client.connected, true);
    await client.close();
    assert.equal(client.connected, false);
  });

  it('close() while a withSession batch runs: the batch finishes, then the session closes', async () => {
    const { client } = clientFor(fake, pki);
    await client.connect();
    const logouts = fake.logouts;
    const batch = client.withSession(async (c) => {
      await sleep(100);
      return c.domain.info('example.in');
    });
    await sleep(20);
    await client.close();
    assert.equal((await batch).name, 'example.in');
    assert.equal(client.connected, false);
    assert.equal(fake.logouts, logouts + 1);
  });

  it('health() and withSession at the same time on a closed client', async () => {
    const { client } = clientFor(fake, pki);
    const [h, info] = await Promise.all([client.health(), client.withSession(async (c) => (await sleep(80), c.domain.info('example.in')))]);
    assert.ok(h.helloMs >= 0);
    assert.equal(info.name, 'example.in');
    assert.equal(client.connected, false);
  });
});

describe('2. key material is never echoed; base64-encoded PEM is accepted', () => {
  it('R3 a private key given base64-encoded (no PEM header) is accepted and never echoed', async () => {
    const keyB64 = Buffer.from(pki.client.key).toString('base64');
    const report = checkCredentials({ certificate: pki.client.cert, privateKey: keyB64, caFile: pki.serverCa.cert, host: '127.0.0.1' });
    assert.deepEqual(report.problems, []);
    const { client } = clientFor(fake, pki, { privateKey: keyB64 });
    await client.connect();
    assert.equal(client.connected, true);
    await client.close();
  });

  it('base64 text that is not PEM, and raw key text without its header, are named by label and length only', () => {
    const noHeader = pki.client.key.replace(/-----[A-Z ]+-----/g, '').trim();
    const notPem = Buffer.from('just some text that is not a PEM block at all, padded to look long enough').toString('base64');
    for (const value of [noHeader, noHeader.replace(/\s+/g, ''), notPem, `${noHeader.slice(0, 40)}\n${noHeader.slice(40, 80)}`]) {
      const report = checkCredentials({ certificate: pki.client.cert, privateKey: value, caFile: pki.serverCa.cert, host: '127.0.0.1' });
      const text = report.problems.join('\n');
      assert.equal(report.problems.length, 1, text);
      assert.match(text, /^privateKey: /);
      assert.match(text, new RegExp(`\\b${value.length} characters\\b`));
      for (let i = 0; i + 12 <= value.length; i += 12) assert.ok(!text.includes(value.slice(i, i + 12)), `value echoed: ${text}`);
    }
  });

  it('a connect() with such a key fails as config without the key in the message', async () => {
    const noHeader = pki.client.key.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, '');
    const { client } = clientFor(fake, pki, { privateKey: noHeader });
    const err = await client.connect().catch((e: unknown) => e);
    assert.ok(isNixiEppError(err) && err.kind === 'config', String(err));
    for (let i = 0; i + 12 <= noHeader.length; i += 12) assert.ok(!err.message.includes(noHeader.slice(i, i + 12)), err.message);
  });

  it('a file path is still named in the problem (it is not key material)', () => {
    const report = checkCredentials({ certificate: pki.client.cert, privateKey: './keys/missing-client.key', caFile: pki.serverCa.cert, host: '127.0.0.1' });
    assert.match(report.problems.join('\n'), /privateKey: cannot read \.\/keys\/missing-client\.key \(ENOENT\)/);
  });

  it('base64-encoded PEM works for the certificate and caFile too', () => {
    const b64 = (s: string) => Buffer.from(s).toString('base64');
    const report = checkCredentials({ certificate: b64(pki.client.cert), privateKey: b64(pki.client.key), caFile: b64(pki.serverCa.cert), host: '127.0.0.1' });
    assert.deepEqual(report.problems, []);
    assert.equal(report.subject?.includes('CN=example_in'), true);
  });
});

describe('3. an answer never gets our clTRID stamped onto it', () => {
  it('the result clTRID is the one the answer carries, and it equals the one sent', async () => {
    const { client, events } = clientFor(fake, pki);
    await client.connect();
    const info = await client.domain.info('example.in');
    const ev = events.find((e) => e.command === 'domain:info')!;
    assert.equal(/<clTRID>([^<]+)<\/clTRID>/.exec(ev.response!)?.[1], info.clTRID);
    assert.equal(/<clTRID>([^<]+)<\/clTRID>/.exec(ev.request!)?.[1], info.clTRID);
    await client.close();
  });

  it("an answer with another clTRID gives no EPP code and no svTRID of that answer as this command's", async () => {
    const { client } = clientFor(fake, pki);
    await client.connect();
    fake.next('wrongClTRID');
    const err = await client.domain.info('example.in').catch((e: unknown) => e);
    assert.ok(isNixiEppError(err) && err.kind === 'protocol', String(err));
    assert.equal(err.eppCode, undefined);
    assert.equal(err.svTRID, undefined);
    assert.match(err.message, /SOMEONE-ELSE-1/);
    await client.close();
  });
});

describe('4. a create that landed but timed out', () => {
  it('R8 the retry gets 2302 and isOurs() tells our own create from a name someone else holds', async () => {
    const { client } = clientFor(fake, pki, { timeouts: { connect: 5, read: 0.3 } });
    await client.connect();
    fake.seedContact('EX_C1');
    fake.next({ delayMs: 700 });
    const startedAt = new Date(Date.now() - 1000);
    const first = await client.domain.create({ name: 'retry-me.in', registrant: 'EX_C1', contacts: {} }).catch((e: unknown) => e);
    assert.ok(isNixiEppError(first) && first.kind === 'timeout' && first.retryable, String(first));
    await sleep(800);
    await client.close();
    await client.connect();
    const second = await client.domain.create({ name: 'retry-me.in', registrant: 'EX_C1', contacts: {} }).catch((e: unknown) => e);
    assert.ok(isNixiEppError(second) && second.eppCode === 2302, String(second));
    assert.equal(await client.domain.isOurs('retry-me.in', { registrant: 'EX_C1', createdAfter: startedAt }), true);
    assert.equal(await client.domain.isOurs('retry-me.in', { registrant: 'EX_OTHER1' }), false, 'another registrant: not this create');
    assert.equal(await client.domain.isOurs('retry-me.in', { createdAfter: new Date(Date.now() + 60_000) }), false, 'created before the attempt');
    fake.seedDomain('held-elsewhere.in', { clID: OTHER_REGISTRAR });
    assert.equal(await client.domain.isOurs('held-elsewhere.in'), false);
    assert.equal(await client.domain.isOurs('never-registered.in'), false);
    await client.close();
  });
});

describe('5. a secret is masked in every XML-escaped form', () => {
  it("R4 an auth code with a quote that the registry echoes (& escaped, ' raw) never reaches the logger", async () => {
    const { client, events } = clientFor(fake, pki);
    await client.connect();
    const code = "Ab1'x&yz";
    fake.next({ code: 2202, value: "<text>invalid code Ab1'x&amp;yz</text>" });
    const err = await client.domain.transferRequest('example.in', { authInfo: code }).catch((e: unknown) => e as Error);
    assert.ok(isNixiEppError(err));
    assert.ok(!err.message.includes(code), 'error message is masked');
    const leaked = events.filter((e) => (e.response ?? '').includes("Ab1'x&amp;yz"));
    assert.equal(leaked.length, 0, `logger got the auth code: ${leaked[0]?.response?.slice(-200)}`);
    await client.close();
  });

  it('R4b maskXml: secret with quote and ampersand, server escaping only &', () => {
    const out = maskXml("<reason>bad Ab1'x&amp;yz</reason>", ["Ab1'x&yz"]);
    assert.ok(!out.includes('Ab1'), out);
  });

  it('every variant: named, decimal and hex references, with leading zeros, any mix', () => {
    const secret = `Q<1>"2'&z`;
    const forms = [
      secret,
      'Q&lt;1&gt;&quot;2&apos;&amp;z',
      'Q&lt;1&gt;"2\'&amp;z',
      'Q&#60;1&#62;&#34;2&#39;&#38;z',
      'Q&#x3C;1&#x3e;&#X22;2&#x0027;&#0038;z',
      '&#81;&lt;1>&#x22;2&#039;&amp;&#x7A;',
    ];
    for (const f of forms) {
      const out = maskText(`before ${f} after`, [secret]);
      assert.equal(out, 'before **** after', f);
    }
    assert.equal(maskText('Ab1&amp;x', ['Ab1&x2']), 'Ab1&amp;x', 'a prefix of a secret is not masked');
  });
});

describe('6. a host created by someone else between check and create', () => {
  it('R5 setNameservers: host:create answers 2302, the host is ours, the helper goes on', async () => {
    const { client } = clientFor(fake, pki);
    await client.connect();
    fake.seedDomain('race-example.in');
    // info → normal, host:check → normal (available), host:create: another worker creates it first
    fake.next(undefined, undefined, { before: () => fake.seedHost('ns1.raced.example.net', CLIENT_ID) });
    const r = await client.domain.setNameservers('race-example.in', ['ns1.raced.example.net']);
    assert.deepEqual(r.added, ['ns1.raced.example.net']);
    assert.deepEqual(r.hostsCreated, []);
    assert.deepEqual((await client.domain.info('race-example.in')).nameservers, ['ns1.raced.example.net']);
    await client.close();
  });

  it('the raced host belongs to another registrar: used like a host the check reported taken', async () => {
    const { client } = clientFor(fake, pki);
    await client.connect();
    // host:check → normal (available), host:create: another registrar creates it first
    fake.next(undefined, { before: () => fake.seedHost('ns1.raced-other.example.net', OTHER_REGISTRAR) });
    const r = await client.host.ensure(['ns1.raced-other.example.net']);
    assert.deepEqual(r.existing, ['ns1.raced-other.example.net']);
    assert.deepEqual(r.created, []);
    await client.close();
  });

  it('a 2302 whose host then cannot be read is still an error', async () => {
    const { client } = clientFor(fake, pki);
    await client.connect();
    fake.next(undefined, { code: 2302, reason: 'non-unique host name' });
    await assert.rejects(client.host.ensure(['ns1.ghost.example.net']), (e: unknown) => isNixiEppError(e) && e.eppCode === 2302);
    await client.close();
  });
});

describe('7. every contact of each role', () => {
  it('R6 setContacts with two tech contacts: the result is exactly the one asked for', async () => {
    const { client } = clientFor(fake, pki);
    await client.connect();
    fake.seedContact('EX_T1');
    fake.seedContact('EX_T2');
    fake.seedContact('EX_T3');
    fake.seedDomain('two-tech.in', { contacts: [{ type: 'tech', id: 'EX_T1' }, { type: 'tech', id: 'EX_T2' }] });
    const before = await client.domain.info('two-tech.in');
    // The registry stores contact ids in lower case.
    assert.deepEqual(before.contactList, [{ type: 'tech', id: 'ex_t1' }, { type: 'tech', id: 'ex_t2' }]);
    await client.domain.setContacts('two-tech.in', { tech: 'EX_T3' });
    const info = await client.domain.info('two-tech.in');
    assert.deepEqual(info.contactList, [{ type: 'tech', id: 'ex_t3' }]);
    assert.equal(info.contacts.tech, 'ex_t3');
    assert.deepEqual(await rawTechs('two-tech.in'), ['ex_t3']);
    await client.close();
  });

  it('setContacts takes a list for a role, and sends nothing when the set is equal', async () => {
    const { client } = clientFor(fake, pki);
    await client.connect();
    fake.seedContact('EX_T4');
    fake.seedDomain('many-tech.in', { contacts: [{ type: 'admin', id: 'EX_T1' }, { type: 'tech', id: 'EX_T1' }] });
    const r = await client.domain.setContacts('many-tech.in', { tech: ['EX_T4', 'EX_T3'] });
    assert.deepEqual(r.changed, ['tech']);
    const info = await client.domain.info('many-tech.in');
    assert.deepEqual(info.contactList, [{ type: 'admin', id: 'ex_t1' }, { type: 'tech', id: 'ex_t4' }, { type: 'tech', id: 'ex_t3' }]);
    const sent = fake.commands.length;
    const again = await client.domain.setContacts('many-tech.in', { tech: ['EX_T3', 'EX_T4'], admin: 'EX_T1' });
    assert.deepEqual(again.changed, []);
    assert.deepEqual(fake.commands.slice(sent), ['domain:info']);
    await assert.rejects(client.domain.setContacts('many-tech.in', { tech: [] }), /tech needs at least 1/);
    await assert.rejects(client.domain.setContacts('many-tech.in', { tech: ['EX_T3', 'ex_t3'] }), /tech lists EX_T3 twice/i);
    await client.close();
  });
});

describe('8. namespace prefixes', () => {
  it('an unbound prefix named like an Object.prototype member is refused', () => {
    for (const p of ['constructor', 'toString', 'hasOwnProperty', '__proto__', 'valueOf']) {
      assert.throws(() => parseXml(`<${p}:x/>`), (e: unknown) => e instanceof XmlError && /unbound namespace prefix/.test(e.message), p);
      assert.throws(() => parseXml(`<a ${p}:b="1"/>`), (e: unknown) => e instanceof XmlError && /unbound namespace prefix/.test(e.message), `${p} attribute`);
    }
  });

  it('attribute maps have no prototype, so a lookup never finds an inherited member', () => {
    const el = parseXml('<a x="1"><b/></a>');
    assert.equal(el.attrs.constructor, undefined);
    assert.equal(Object.getPrototypeOf(el.attrs), null);
    assert.equal(el.attrs.x, '1');
    const p = parseXml('<a __proto__="1"/>');
    assert.equal(p.attrs.__proto__, '1');
  });

  it('a bound prefix still works, at any depth', () => {
    const el = parseXml('<constructor:a xmlns:constructor="urn:x"><constructor:b/></constructor:a>');
    assert.equal(el.ns, 'urn:x');
    assert.equal(el.children[0]!.ns, 'urn:x');
  });
});

describe('review (expected to pass)', () => {
  it('R7 10,000 commands on one session: no listener or timer growth, no warnings', async () => {
    const warnings: string[] = [];
    const onWarn = (w: Error) => warnings.push(w.name);
    process.on('warning', onWarn);
    const { client } = clientFor(fake, pki, { logger: undefined });
    await client.connect();
    await client.domain.check(['free-a.in']);
    const before = process.getActiveResourcesInfo().length;
    for (let i = 0; i < 10_000; i++) await client.hello();
    const afterRes = process.getActiveResourcesInfo().length;
    process.off('warning', onWarn);
    await client.close();
    assert.deepEqual(warnings, []);
    assert.ok(afterRes <= before + 1, `active resources ${before} → ${afterRes}`);
  });
});

/** The raw tech contacts of a domain, read from the logged answer. */
async function rawTechs(name: string): Promise<string[]> {
  const { client, events } = clientFor(fake, pki);
  await client.connect();
  await client.domain.info(name);
  await client.close();
  const xml = events.find((e) => e.command === 'domain:info')?.response ?? '';
  return [...xml.matchAll(/<domain:contact type="tech">([^<]+)<\/domain:contact>/g)].map((m) => m[1]!);
}
