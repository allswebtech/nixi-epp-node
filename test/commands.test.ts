/** Every command and helper against the fake registry; then every frame sent is checked against the IETF XSDs. */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { NixiEppClient } from '../src/client.js';
import { isNixiEppError } from '../src/errors.js';
import { makePki, type Pki } from './helpers/certs.js';
import { clientFor, hasXmllint, xsdFailures } from './helpers/common.js';
import { CLIENT_ID, FakeRegistry, OTHER_REGISTRAR } from './helpers/fake-registry.js';

let pki: Pki;
let fake: FakeRegistry;
let client: NixiEppClient;

before(async () => {
  pki = makePki();
  fake = await FakeRegistry.start({ pki });
  client = clientFor(fake, pki, { contactIdPrefix: 'EX', allowDocumentationAddresses: true }).client;
  await client.connect();
});
after(async () => {
  await client.close();
  await fake.close();
  pki.cleanup();
});

const contact = {
  name: 'Example Person',
  org: 'Example Org',
  street: ['1 Example Road', 'Floor 2'],
  city: 'Example City',
  sp: 'Example State',
  pc: '110001',
  cc: 'IN',
  voice: '+91.9876543210',
  fax: '+91.9876543211',
  email: 'person@example.in',
};
const ds = { keyTag: 12345, alg: 13, digestType: 2, digest: 'AB'.repeat(32) };
/**
 * Glue: documentation addresses (RFC 5737, RFC 3849), which the shared client lets through with
 * allowDocumentationAddresses (a test registry only). The fake refuses 192.0.2.0/24, as OT&E does.
 */
const GLUE4 = '203.0.113.10';
const GLUE4B = '203.0.113.11';
const GLUE6 = '2001:db8::10';

describe('contacts', () => {
  it('check → create (generated id) → info → update → delete', async () => {
    const created = await client.contact.create(contact);
    assert.match(created.id, /^ex_[a-z0-9]{10}$/);
    assert.equal(created.authInfo.length, 16);
    assert.match(created.date.crDate!, /^\d{4}-\d{2}-\d{2}$/);
    const check = await client.contact.check([created.id, 'EX_FREE1']);
    assert.deepEqual(
      check.contacts.map((c) => [c.id, c.available]),
      [
        [created.id, false],
        ['EX_FREE1', true],
      ],
    );
    const info = await client.contact.info(created.id);
    assert.equal(info.name, 'Example Person');
    assert.deepEqual(info.street, ['1 Example Road', 'Floor 2']);
    assert.equal(info.cc, 'IN');
    assert.equal(info.authInfo, created.authInfo);
    await client.contact.update(created.id, { chg: { email: 'new@example.in', fax: '' }, add: { statuses: ['clientDeleteProhibited'] } });
    const after = await client.contact.info(created.id);
    assert.equal(after.email, 'new@example.in');
    assert.equal(after.fax, null);
    assert.ok(after.statuses.includes('clientDeleteProhibited'));
    await client.contact.update(created.id, { chg: { street: ['2 Other Road'], city: 'Other City', cc: 'IN', name: 'Renamed Person' }, rem: { statuses: ['clientDeleteProhibited'] } });
    assert.equal((await client.contact.info(created.id)).city, 'Other City');
    await client.contact.delete(created.id);
    await assert.rejects(client.contact.info(created.id), (e: unknown) => isNixiEppError(e) && e.eppCode === 2303);
  });

  it('a fixed id that exists is 2302; a generated id that collides is drawn again', async () => {
    await client.contact.create({ ...contact, id: 'EX_FIXED1' });
    await assert.rejects(client.contact.create({ ...contact, id: 'EX_FIXED1' }), (e: unknown) => isNixiEppError(e) && e.eppCode === 2302);
    fake.next({ code: 2302 });
    const again = await client.contact.create(contact);
    assert.match(again.id, /^ex_/);
  });

  it('non-ASCII postal data is refused before sending, with the field named', async () => {
    const before = fake.received.length;
    await assert.rejects(client.contact.create({ ...contact, city: 'Pune é' }), /contact city must be plain ASCII/);
    assert.equal(fake.received.length, before);
  });
});

describe('hosts', () => {
  it('create (glue v4 + v6) → info → setAddresses → update → delete', async () => {
    fake.seedDomain('hosts-example.in');
    const c = await client.host.create('ns1.hosts-example.in', [GLUE4, GLUE6]);
    assert.equal(c.name, 'ns1.hosts-example.in');
    const info = await client.host.info('NS1.hosts-example.in');
    assert.deepEqual(info.addrs, [GLUE4, GLUE6]);
    const set = await client.host.setAddresses('ns1.hosts-example.in', [GLUE4B, GLUE6]);
    assert.deepEqual(set.added, [GLUE4B]);
    assert.deepEqual(set.removed, [GLUE4]);
    const same = await client.host.setAddresses('ns1.hosts-example.in', [GLUE4B, GLUE6]);
    assert.deepEqual([same.added, same.removed], [[], []]);
    await client.host.update('ns1.hosts-example.in', { add: { statuses: ['clientUpdateProhibited'] } });
    await client.host.update('ns1.hosts-example.in', { rem: { statuses: ['clientUpdateProhibited'] }, chg: { name: 'ns2.hosts-example.in' } });
    assert.equal((await client.host.check(['ns2.hosts-example.in'])).hosts[0]!.available, false);
    await client.host.delete('ns2.hosts-example.in');
    assert.equal((await client.host.check(['ns2.hosts-example.in'])).hosts[0]!.available, true);
  });

  it('a documentation or private address is refused before sending (OT&E answers 2306 for 192.0.2.0/24)', async () => {
    fake.seedDomain('glue-example.in');
    const strict = clientFor(fake, pki).client;
    await strict.connect();
    const before = fake.received.length;
    await assert.rejects(strict.host.create('ns1.glue-example.in', ['192.0.2.53']), /192\.0\.2\.53 is a documentation \(TEST-NET-1, RFC 5737\) address/);
    await assert.rejects(strict.host.create('ns1.glue-example.in', ['2001:db8::53']), /2001:db8::53 is a documentation \(RFC 3849\) address/);
    await assert.rejects(strict.host.create('ns1.glue-example.in', ['10.0.0.53']), /private/);
    await assert.rejects(strict.host.setAddresses('ns1.glue-example.in', ['127.0.0.1']), /loopback/);
    await assert.rejects(strict.host.update('ns1.glue-example.in', { add: { addrs: ['fe80::1'] } }), /link-local/);
    await assert.rejects(client.host.create('ns1.glue-example.in', ['10.0.0.53']), /private/, 'the test option lets documentation ranges through, nothing else');
    assert.equal(fake.received.length, before);
    await strict.close();
  });

  it('a documentation address already on a host can still be removed', async () => {
    await client.host.create('ns2.glue-example.in', [GLUE4]);
    // A host that already holds a documentation address (made before this rule): it can be removed.
    fake.hosts.get('ns2.glue-example.in')!.addrs.push('192.0.2.1');
    const r = await client.host.update('ns2.glue-example.in', { rem: { addrs: ['192.0.2.1'] } });
    assert.equal(r.code, 1000);
    assert.deepEqual((await client.host.info('ns2.glue-example.in')).addrs, [GLUE4]);
  });

  it('a host inside .in needs glue: refused locally on create, and before setNameservers creates it (OT&E: 2308 "requires glue")', async () => {
    fake.seedDomain('nsglue-example.in');
    const before = fake.received.length;
    await assert.rejects(client.host.create('ns1.nsglue-example.in'), /inside a zone of the \.IN Registry, so the registry needs its addresses \(glue\)/);
    await assert.rejects(client.host.setAddresses('ns1.nsglue-example.in', []), /needs its addresses/);
    assert.equal(fake.received.length, before);
    const from = fake.commands.length;
    await assert.rejects(client.domain.setNameservers('nsglue-example.in', ['ns1.nsglue-example.in', 'ns1.glue-out.example.net']), (e: unknown) => isNixiEppError(e) && e.kind === 'validation' && /ns1\.nsglue-example\.in is inside/.test(e.message));
    assert.deepEqual(fake.commands.slice(from), ['domain:info', 'host:check'], 'no host:create and no update sent');
    await client.host.create('ns1.nsglue-example.in', [GLUE4]);
    const r = await client.domain.setNameservers('nsglue-example.in', ['ns1.nsglue-example.in', 'ns1.glue-out.example.net']);
    assert.deepEqual(r.hostsCreated, ['ns1.glue-out.example.net'], 'a host outside .in is created without addresses');
    assert.deepEqual((await client.domain.info('nsglue-example.in')).nameservers, ['ns1.nsglue-example.in', 'ns1.glue-out.example.net']);
  });

  it('the fake answers as OT&E does when the library is bypassed', async () => {
    fake.next({ code: 2308, reason: 'host ns9.nsglue-example.in requires glue' });
    const err = await client.host.create('ns9.nsglue-example.in', [GLUE4]).catch((e: unknown) => e);
    assert.ok(isNixiEppError(err) && err.eppCode === 2308);
    assert.deepEqual(err.reasons, ['host ns9.nsglue-example.in requires glue'], 'the reason is read from <result><value><msg>');
  });

  it('addresses are compared and returned in canonical form (RFC 5952); OT&E writes IPv6 back expanded', async () => {
    fake.seedDomain('canon-example.in');
    await client.host.create('ns1.canon-example.in', ['2001:DB8:0000::5:6:7:8', GLUE4]);
    const raw = (await (async () => {
      const { client: c, events } = clientFor(fake, pki);
      await c.withSession((s) => s.host.info('ns1.canon-example.in'));
      return events.find((e) => e.command === 'host:info')!.response!;
    })());
    assert.match(raw, /2001:db8:0:0:5:6:7:8/, 'the fake answers as OT&E does');
    const info = await client.host.info('ns1.canon-example.in');
    assert.deepEqual(info.addrs, ['2001:db8::5:6:7:8', GLUE4]);
    // The same addresses in another spelling: nothing to change, nothing sent but the info.
    const from = fake.commands.length;
    const same = await client.host.setAddresses('ns1.canon-example.in', ['2001:db8:0:0:5:6:7:8', GLUE4]);
    assert.deepEqual([same.added, same.removed], [[], []]);
    assert.deepEqual(fake.commands.slice(from), ['host:info']);
    // A real change: the result lists canonical addresses.
    const r = await client.host.setAddresses('ns1.canon-example.in', ['2001:db8:0:0:0:0:0:53']);
    assert.deepEqual(r.added, ['2001:db8::53']);
    assert.deepEqual(r.removed, ['2001:db8::5:6:7:8', GLUE4]);
    assert.deepEqual((await client.host.info('ns1.canon-example.in')).addrs, ['2001:db8::53']);
  });

  it('ensure creates only the missing hosts', async () => {
    await client.host.create('ns1.example.net');
    const r = await client.host.ensure(['ns1.example.net', 'ns2.example.net']);
    assert.deepEqual(r.created, ['ns2.example.net']);
    assert.deepEqual(r.existing, ['ns1.example.net']);
  });
});

describe('domains', () => {
  before(async () => {
    for (const id of ['EX_REG1', 'EX_ADM1', 'EX_TEC1', 'EX_NEW1']) await client.contact.create({ ...contact, id });
    await client.host.ensure(['ns1.example.org', 'ns2.example.org', 'ns3.example.org']);
  });

  it('check: availability in the order asked, batches of 5, unanswered names left out', async () => {
    fake.seedDomain('taken.in');
    const names = ['free1.in', 'taken.in', 'reserved.in', 'free2.co.in', 'free3.in', 'free4.in', 'free5.in'];
    const from = fake.commands.length;
    const r = await client.domain.check(names);
    assert.deepEqual(
      r.domains.map((d) => [d.name, d.available]),
      names.map((n) => [n, !['taken.in', 'reserved.in'].includes(n)]),
    );
    assert.equal(r.domains[1]!.reason, 'In use');
    assert.deepEqual(fake.commands.slice(from), ['domain:check', 'domain:check']);
  });

  it('check with a fee (fee-0.7): price per name and an exact total', async () => {
    const r = await client.domain.check(['premium.in', 'normal.in'], { fee: { command: 'create', years: 2, currency: 'INR' } });
    assert.equal(r.domains[0]!.fee!.total, '2000.00');
    assert.equal(r.domains[0]!.fee!.class, 'premium');
    assert.equal(r.domains[0]!.fee!.fees[0]!.refundable, true);
    assert.equal(r.domains[0]!.fee!.fees[0]!.gracePeriod, 'P5D');
    assert.equal(r.domains[1]!.fee!.total, '1000');
    assert.equal(r.domains[1]!.fee!.years, 2);
  });

  it('fees as OT&E answers them: INR, class standard, whole rupees (500 a year; restore 1500)', async () => {
    const got: Record<string, string> = {};
    for (const command of ['create', 'renew', 'transfer', 'restore'] as const) {
      const f = (await client.domain.check(['normal.in'], { fee: { command } })).domains[0]!.fee!;
      assert.deepEqual([f.currency, f.class], ['INR', 'standard']);
      got[command] = f.total;
    }
    assert.deepEqual(got, { create: '500', renew: '500', transfer: '500', restore: '1500' });
  });

  it('create with name servers, DS records and a generated auth code → info', async () => {
    const r = await client.domain.create({
      name: 'New-Example.IN',
      years: 2,
      registrant: 'EX_REG1',
      contacts: { admin: 'EX_ADM1', tech: 'EX_TEC1', billing: 'EX_ADM1' },
      nameservers: ['ns1.example.org', 'ns2.example.org'],
      dsData: [ds],
    });
    assert.equal(r.name, 'new-example.in');
    assert.equal(r.pending, false);
    assert.equal(r.authInfo.length, 16);
    assert.equal(Number(r.date.exDate!.slice(0, 4)) - Number(r.date.crDate!.slice(0, 4)), 2);
    const info = await client.domain.info('new-example.in');
    // The registry stores contact ids in lower case (OT&E, 12 Dec 2026).
    assert.equal(info.registrant, 'ex_reg1');
    assert.deepEqual(info.contacts, { admin: 'ex_adm1', tech: 'ex_tec1', billing: 'ex_adm1' });
    assert.deepEqual(info.nameservers, ['ns1.example.org', 'ns2.example.org']);
    assert.deepEqual(info.dsData, [ds]);
    assert.equal(info.sponsored, true);
    assert.equal(info.authInfo, r.authInfo);
    assert.equal(info.date.exDate, r.date.exDate);
  });

  it('create of a premium name needs the agreed fee', async () => {
    await assert.rejects(client.domain.create({ name: 'premium.in', registrant: 'EX_REG1', contacts: {} }), (e: unknown) => isNixiEppError(e) && e.eppCode === 2004 && /Fee extension/.test(e.message));
    const r = await client.domain.create({ name: 'premium.in', registrant: 'EX_REG1', contacts: {}, fee: { amount: '2000.00', currency: 'INR' } });
    assert.equal(r.fee!.total, '2000.00');
  });

  it('a new domain without name servers is ok + inactive in addPeriod; dates keep milliseconds', async () => {
    const r = await client.domain.create({ name: 'no-ns-example.in', registrant: 'EX_REG1', contacts: {} });
    assert.match(r.exDate!, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    const info = await client.domain.info('no-ns-example.in');
    assert.deepEqual(info.statuses, ['ok', 'inactive']);
    assert.deepEqual(info.rgpStatuses, ['addPeriod']);
    // Delete inside addPeriod: 1000 and the domain is gone at once.
    const del = await client.domain.delete('no-ns-example.in');
    assert.deepEqual([del.code, del.pending], [1000, false]);
    await assert.rejects(client.domain.info('no-ns-example.in'), (e: unknown) => isNixiEppError(e) && e.eppCode === 2303);
  });

  it('create reports 1001 as pending', async () => {
    const r = await client.domain.create({ name: 'pending-example.in', registrant: 'EX_REG1', contacts: {} });
    assert.equal(r.pending, true);
    assert.equal(r.code, 1001);
  });

  it('renew with curExpDate; a stale date is refused, so a repeat never renews twice', async () => {
    const info = await client.domain.info('new-example.in');
    const r = await client.domain.renew('new-example.in', info.date.exDate!, 1);
    assert.equal(Number(r.date.exDate!.slice(0, 4)), Number(info.date.exDate!.slice(0, 4)) + 1);
    // Measured on OT&E (12 Dec 2026): a stale curExpDate is 2004 "Parameter value range error".
    await assert.rejects(
      client.domain.renew('new-example.in', info.date.exDate!, 1),
      (e: unknown) =>
        isNixiEppError(e) &&
        e.eppCode === 2004 &&
        e.retryable === false &&
        /curExpDate is not the current expiry day/.test(e.message) &&
        /^cannot renew new-example\.in - incorrect expiry date: \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{6} vs \d{4}-\d{2}-\d{2} 00:00:00$/.test(e.reasons[0] ?? ''),
    );
    assert.ok((await client.domain.info('new-example.in')).rgpStatuses.includes('renewPeriod'));
    await assert.rejects(client.domain.renew('new-example.in', '2027-02-30', 1), /not a real calendar date/);
  });

  it('update: add/rem name servers, contacts, statuses, DS; chg registrant and auth code', async () => {
    await client.domain.update('new-example.in', {
      add: { nameservers: ['ns3.example.org'], contacts: [{ type: 'tech', id: 'EX_NEW1' }], statuses: ['clientHold'] },
      rem: { nameservers: ['ns1.example.org'], contacts: [{ type: 'tech', id: 'EX_TEC1' }], dsData: 'all' },
      chg: { registrant: 'EX_NEW1', authInfo: 'Changed-Auth1' },
    });
    const info = await client.domain.info('new-example.in');
    assert.deepEqual(info.nameservers, ['ns2.example.org', 'ns3.example.org']);
    assert.equal(info.contacts.tech, 'ex_new1');
    assert.equal(info.registrant, 'ex_new1');
    assert.ok(info.statuses.includes('clientHold'));
    assert.deepEqual(info.dsData, []);
    assert.equal(info.authInfo, 'Changed-Auth1');
    await client.domain.update('new-example.in', { rem: { statuses: ['clientHold'] }, add: { dsData: [ds] } });
    assert.deepEqual((await client.domain.info('new-example.in')).dsData, [ds]);
    await assert.rejects(client.domain.update('new-example.in', {}), /nothing to update/);
    await assert.rejects(client.domain.update('new-example.in', { add: { statuses: ['serverHold'] } }), /not a status a registrar can set/);
  });

  it('setNameservers sets an exact list, creating missing hosts', async () => {
    const r = await client.domain.setNameservers('new-example.in', ['ns3.example.org', 'ns9.example.org']);
    assert.deepEqual(r.added, ['ns9.example.org']);
    assert.deepEqual(r.removed, ['ns2.example.org']);
    assert.deepEqual(r.hostsCreated, ['ns9.example.org']);
    const same = await client.domain.setNameservers('new-example.in', ['NS9.example.org', 'ns3.example.org']);
    assert.deepEqual([same.added, same.removed, same.hostsCreated], [[], [], []]);
    await assert.rejects(client.domain.setNameservers('new-example.in', []), /at least 1/);
  });

  it('adding a name server the domain already has is the registry\'s 2302 #31016 (OT&E)', async () => {
    const err = await client.domain.update('new-example.in', { add: { nameservers: ['ns3.example.org'] } }).catch((e: unknown) => e);
    assert.ok(isNixiEppError(err) && err.eppCode === 2302, String(err));
    assert.deepEqual(err.reasons, ['#31016 - domain - host association already exists']);
    assert.match(err.message, /#31016/);
  });

  it('setLock turns the transfer lock on and off, reporting whether it changed', async () => {
    assert.deepEqual((({ locked, changed }) => ({ locked, changed }))(await client.domain.setLock('new-example.in', true)), { locked: true, changed: true });
    assert.equal((await client.domain.setLock('new-example.in', true)).changed, false);
    assert.ok((await client.domain.info('new-example.in')).statuses.includes('clientTransferProhibited'));
    assert.equal((await client.domain.setLock('new-example.in', false)).changed, true);
  });

  it('setContacts changes only the roles that differ', async () => {
    const r = await client.domain.setContacts('new-example.in', { registrant: 'EX_REG1', admin: 'EX_ADM1', tech: 'EX_TEC1' });
    assert.deepEqual(r.changed, ['registrant', 'tech']);
    const info = await client.domain.info('new-example.in');
    assert.equal(info.contacts.tech, 'ex_tec1');
    assert.equal(info.registrant, 'ex_reg1');
    assert.deepEqual((await client.domain.setContacts('new-example.in', { admin: 'EX_ADM1' })).changed, []);
  });

  it('getAuthCode and resetAuthCode (secure generator)', async () => {
    const reset = await client.domain.resetAuthCode('new-example.in');
    assert.equal(reset.authInfo.length, 16);
    const got = await client.domain.getAuthCode('new-example.in');
    assert.equal(got.authInfo, reset.authInfo);
    assert.equal(got.sponsored, true);
    assert.equal((await client.domain.resetAuthCode('new-example.in', 'Chosen-Code1')).authInfo, 'Chosen-Code1');
  });

  it('a domain of another registrar: info without its secrets, sponsored false', async () => {
    fake.seedDomain('theirs.in', { clID: OTHER_REGISTRAR, authInfo: 'Their-Code1' });
    const info = await client.domain.info('theirs.in');
    assert.equal(info.sponsored, false);
    assert.equal(info.authInfo, null);
    assert.equal((await client.domain.getAuthCode('theirs.in')).authInfo, null);
    const withCode = await client.domain.info('theirs.in', { authInfo: 'Their-Code1' });
    assert.equal(withCode.registrant, 'ex_c1');
    // Measured on OT&E: with the right auth code the registry returns it to the non-sponsor too.
    assert.equal(withCode.authInfo, 'Their-Code1');
    await assert.rejects(client.domain.info('theirs.in', { authInfo: 'Wrong-Code1' }), (e: unknown) => isNixiEppError(e) && e.eppCode === 2202);
  });

  it('transfer request → query → (losing side) approve; and reject / cancel', async () => {
    fake.seedDomain('incoming.in', { clID: OTHER_REGISTRAR, authInfo: 'Move-Code1' });
    await assert.rejects(client.domain.transferRequest('incoming.in', { authInfo: 'Wrong-Code1' }), (e: unknown) => isNixiEppError(e) && e.eppCode === 2202);
    const req = await client.domain.transferRequest('incoming.in', { authInfo: 'Move-Code1', years: 1 });
    assert.equal(req.trStatus, 'pending');
    assert.equal(req.pending, true);
    assert.equal(req.reID, CLIENT_ID);
    assert.equal(req.acID, OTHER_REGISTRAR);
    assert.equal((await client.domain.transferQuery('incoming.in')).trStatus, 'pending');
    assert.equal((await client.domain.transferCancel('incoming.in')).trStatus, 'clientCancelled');

    fake.seedDomain('outgoing.in', { transfer: { status: 'pending', reID: OTHER_REGISTRAR, reDate: new Date(), acID: CLIENT_ID, acDate: new Date() } });
    assert.equal((await client.domain.transferReject('outgoing.in')).trStatus, 'clientRejected');
    fake.seedDomain('outgoing2.in', { transfer: { status: 'pending', reID: OTHER_REGISTRAR, reDate: new Date(), acID: CLIENT_ID, acDate: new Date() } });
    const ok = await client.domain.transferApprove('outgoing2.in');
    assert.equal(ok.trStatus, 'clientApproved');
    assert.match(ok.date.exDate!, /^\d{4}-\d{2}-\d{2}$/);
  });

  it('delete → restore (RGP request) → restore report', async () => {
    fake.seedDomain('restore-me.in', { rgp: ['renewPeriod'] });
    const del = await client.domain.delete('restore-me.in');
    assert.deepEqual([del.code, del.pending], [1001, true]);
    assert.deepEqual((await client.domain.info('restore-me.in')).rgpStatuses, ['redemptionPeriod']);
    const r = await client.domain.restore('restore-me.in');
    assert.deepEqual(r.rgpStatuses, ['pendingRestore']);
    assert.equal(r.pending, true);
    await client.domain.restoreReport('restore-me.in', {
      preData: 'Registrant EX_REG1, name servers none',
      postData: 'Registrant EX_REG1, name servers none',
      delTime: new Date(Date.now() - 3_600_000),
      resTime: new Date().toISOString(),
      resReason: 'Registrant asked for the restore.',
      statements: ['This registrar has not restored the domain to assume its rights.', 'The information in this report is true to the best of our knowledge.'],
      other: 'none',
    });
    assert.deepEqual((await client.domain.info('restore-me.in')).rgpStatuses, []);
  });

  it('IDN on .भारत: the idn extension with table and U-label on create, U-label in results', async () => {
    const from = fake.received.length;
    const r = await client.domain.create({ name: 'परीक्षा.भारत', idnTable: 'hi', registrant: 'EX_REG1', contacts: {} });
    assert.equal(r.name, 'xn--11b5bs3a9aj6g.xn--h2brj9c');
    assert.equal(r.uname, 'परीक्षा.भारत');
    const sent = fake.received.slice(from).find((x) => x.includes('<domain:create'))!;
    assert.match(sent, /<domain:name>xn--11b5bs3a9aj6g\.xn--h2brj9c<\/domain:name>/);
    assert.match(sent, /<idn:data xmlns:idn="urn:ietf:params:xml:ns:idn-1\.0"><idn:table>hi<\/idn:table><idn:uname>परीक्षा\.भारत<\/idn:uname><\/idn:data>/);
    const info = await client.domain.info('परीक्षा.भारत');
    assert.equal(info.name, 'xn--11b5bs3a9aj6g.xn--h2brj9c');
    assert.equal(info.uname, 'परीक्षा.भारत');
    assert.equal(info.idnTable, 'hi');
    const check = await client.domain.check(['परीक्षा.भारत', 'example-free.in']);
    assert.deepEqual(
      check.domains.map((d) => [d.name, d.uname, d.available]),
      [
        ['xn--11b5bs3a9aj6g.xn--h2brj9c', 'परीक्षा.भारत', false],
        ['example-free.in', 'example-free.in', true],
      ],
    );
    assert.equal((await client.domain.renew('परीक्षा.भारत', info.date.exDate!, 1)).uname, 'परीक्षा.भारत');
  });

  it('IDN: uname comes from the A-label, never from the U-label the registry echoes (OT&E garbles it)', async () => {
    fake.seedDomain('xn--i1b6e8byah.in', { idn: { table: 'hi', uname: 'à¤¹à¤¿à¤‚à¤¦à¥€.in' } });
    const info = await client.domain.info('xn--i1b6e8byah.in');
    assert.equal(info.uname, 'हिंदी.in');
  });

  it('IDN on .in with table "hi" is the registry\'s 2004 "idn table hin_deva invalid for this tld" (OT&E), with a hint', async () => {
    const err = await client.domain.create({ name: 'हिंदी-परीक्षा.in', idnTable: 'hi', registrant: 'EX_REG1', contacts: {} }).catch((e: unknown) => e);
    assert.ok(isNixiEppError(err) && err.eppCode === 2004, String(err));
    assert.deepEqual(err.reasons, ['idn table hin_deva invalid for this tld']);
    assert.match(err.message, /does not take this IDN table for this TLD.*#does-it-support-internationalised-idn-domain-names$/);
  });

  it('IDN: Devanagari digits in a .भारत label are refused for table hin_deva (OT&E)', async () => {
    const err = await client.domain.create({ name: 'परीक्षा१२.भारत', idnTable: 'hi', registrant: 'EX_REG1', contacts: {} }).catch((e: unknown) => e);
    assert.ok(isNixiEppError(err) && /invalid idn .* for table hin_deva/.test(err.reasons.join(' ')), String(err));
  });

  it('IDN without idnTable is sent without the extension (not refused locally); .in answers 2004 "idn_table required for idn" (OT&E)', async () => {
    const from = fake.received.length;
    const err = await client.domain.create({ name: 'বাংলা.in', registrant: 'EX_REG1', contacts: {} }).catch((e: unknown) => e);
    const sent = fake.received.slice(from).find((x) => x.includes('<domain:create'))!;
    assert.match(sent, /<domain:name>xn--/);
    assert.doesNotMatch(sent, /idn:data/);
    assert.ok(isNixiEppError(err) && err.eppCode === 2004, String(err));
    assert.deepEqual(err.reasons, ['idn_table required for idn']);
    assert.match(err.message, /needs the idn extension for this name: pass idnTable\. .*#does-it-support-internationalised-idn-domain-names$/);
    const before = fake.received.length;
    await assert.rejects(client.domain.create({ name: 'ascii-only.in', idnTable: 'hi', registrant: 'EX_REG1', contacts: {} }), /only for an internationalised name/);
    assert.equal(fake.received.length, before);
  });

  it('IDN: a table the registry does not know is its 2308 (guide #31121)', async () => {
    await assert.rejects(client.domain.create({ name: 'বাংলা.भारत', idnTable: 'xx', registrant: 'EX_REG1', contacts: {} }), (e: unknown) => isNixiEppError(e) && e.eppCode === 2308 && /nonexistent IDN table/.test(e.message));
  });

  it('a reserved name is refused with the policy', async () => {
    await assert.rejects(client.domain.create({ name: 'reserved.in', registrant: 'EX_REG1', contacts: {} }), (e: unknown) => isNixiEppError(e) && e.eppCode === 2308 && /Reserved/.test(e.message));
  });

  it('validation runs before anything is sent', async () => {
    const before = fake.received.length;
    await assert.rejects(client.domain.create({ name: 'example.com', registrant: 'EX_REG1', contacts: {} }), /not a name of the \.IN Registry/);
    await assert.rejects(client.domain.create({ name: 'ok.in', years: 11, registrant: 'EX_REG1', contacts: {} }), /1 to 10/);
    await assert.rejects(client.domain.create({ name: 'ok.in', registrant: 'EX_REG1', contacts: {}, authInfo: 'abc' }), /6 to 64/);
    await assert.rejects(client.domain.transferRequest('ok.in', { authInfo: '' }), /authInfo/);
    await assert.rejects(client.domain.check([]), /at least 1/);
    assert.equal(fake.received.length, before);
  });
});

describe('poll', () => {
  it('request → ack until empty', async () => {
    while ((await client.poll.request()).count) await client.poll.ack((await client.poll.request()).id!);
    fake.enqueue('Transfer requested for queued.in');
    fake.enqueue('Second message');
    const first = await client.poll.request();
    assert.equal(first.code, 1301);
    assert.equal(first.count, 2);
    assert.equal(first.text, 'Transfer requested for queued.in');
    assert.match(first.date.qDate!, /^\d{4}-\d{2}-\d{2}$/);
    const ack = await client.poll.ack(first.id!);
    assert.equal(ack.count, 1);
    await client.poll.ack((await client.poll.request()).id!);
    const empty = await client.poll.request();
    assert.deepEqual([empty.code, empty.count, empty.id, empty.text], [1300, 0, null, null]);
  });

  it('a transfer message carries the transfer data of the moment it was queued (as OT&E does)', async () => {
    while ((await client.poll.request()).count) await client.poll.ack((await client.poll.request()).id!);
    // As the losing registrar: a pending request from another registrar, which we reject.
    fake.seedDomain('polled.in', { transfer: { status: 'pending', reID: OTHER_REGISTRAR, reDate: new Date(), acID: CLIENT_ID, acDate: new Date() } });
    await client.domain.transferReject('polled.in');
    const m = await client.poll.request();
    assert.equal(m.text, 'Transfer of domain: polled.in has been REJECTED');
    assert.equal(m.transfer!.name, 'polled.in');
    assert.equal(m.transfer!.trStatus, 'clientRejected');
    await client.poll.ack(m.id!);
    assert.equal(fake.queues.get(OTHER_REGISTRAR)?.at(-1)?.msg, 'Transfer of domain: polled.in has been REJECTED', 'the gaining registrar is told too');
  });
});

describe('generated XML', () => {
  it('every frame sent validates against the IETF XSDs (epp, domain, contact, host, secDNS, rgp, fee)', (t) => {
    if (!hasXmllint()) {
      if (process.env.NIXI_REQUIRE_XMLLINT) assert.fail('xmllint is required (NIXI_REQUIRE_XMLLINT is set)');
      return t.skip('xmllint is not installed');
    }
    const docs = fake.received;
    assert.ok(docs.length > 80, `only ${docs.length} frames`);
    const kinds = new Set(fake.commands);
    for (const k of ['login', 'domain:check', 'domain:create', 'domain:renew', 'domain:update', 'domain:transfer:request', 'contact:create', 'contact:update', 'host:create', 'host:update', 'poll:req', 'poll:ack']) {
      assert.ok(kinds.has(k), `no ${k} was sent`);
    }
    const failures = xsdFailures(docs);
    assert.deepEqual(failures, []);
  });
});
