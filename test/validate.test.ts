import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { NixiEppError } from '../src/errors.js';
import * as v from '../src/validate.js';

const refused = (fn: () => unknown, pattern?: RegExp) =>
  assert.throws(fn, (err: unknown) => {
    assert.ok(err instanceof NixiEppError, String(err));
    assert.equal(err.kind, 'validation');
    assert.equal(err.retryable, false);
    if (pattern) assert.match(err.message, pattern);
    return true;
  });

describe('domain names', () => {
  it('accepts .in and its second-level zones, normalised', () => {
    assert.equal(v.domainName('Example.IN'), 'example.in');
    assert.equal(v.domainName(' example.co.in. '), 'example.co.in');
    assert.equal(v.domainName('xn--h2brj9c.in'), 'xn--h2brj9c.in');
    assert.equal(v.domainName('a-b.firm.in'), 'a-b.firm.in');
  });

  it('refuses other TLDs and deeper names', () => {
    refused(() => v.domainName('example.com'), /not a name of the \.IN Registry/);
    refused(() => v.domainName('a.b.co.in'), /too many labels/);
    refused(() => v.domainName('in'), /two labels/);
  });

  it('enforces LDH and lengths', () => {
    refused(() => v.domainName('-bad.in'));
    refused(() => v.domainName('bad-.in'));
    refused(() => v.domainName('ba_d.in'));
    refused(() => v.domainName('exa\u0001mple.in'));
    refused(() => v.domainName(`${'a'.repeat(64)}.in`));
    assert.equal(v.domainName(`${'a'.repeat(63)}.in`).length, 66);
    refused(() => v.domainName(`${'a.'.repeat(130)}in`));
  });

  it('refuses "--" in positions 3–4 except xn--', () => {
    refused(() => v.domainName('ab--cd.in'), /positions 3 and 4/);
  });

  it('converts an internationalised name to its A-label (node:url domainToASCII)', () => {
    assert.equal(v.domainName('हिंदी.in'), 'xn--i1b6e8byah.in');
    assert.equal(v.domainName('Bücher.CO.in'), 'xn--bcher-kva.co.in');
    assert.equal(v.domainName('xn--bcher-kva.in'), 'xn--bcher-kva.in');
    assert.equal(v.toUnicode('xn--i1b6e8byah.in'), 'हिंदी.in');
    assert.equal(v.toUnicode('example.in'), 'example.in');
    assert.equal(v.isIdn('xn--i1b6e8byah.in'), true);
    assert.equal(v.isIdn('example.co.in'), false);
  });

  it('refuses an A-label that is not valid punycode', () => {
    refused(() => v.domainName('xn--zz.in'), /not a valid A-label/);
  });

  it('refuses "--" in positions 3 and 4 of a U-label (guide #10071)', () => {
    refused(() => v.domainName('हि--दी.in'), /positions 3 and 4/);
  });

  it('.भारत names: name.भारत only, in Unicode or A-labels', () => {
    assert.equal(v.domainName('उदाहरण.भारत'), 'xn--p1b6ci4b4b3a.xn--h2brj9c');
    assert.equal(v.domainName('xn--p1b6ci4b4b3a.xn--h2brj9c'), 'xn--p1b6ci4b4b3a.xn--h2brj9c');
    assert.equal(v.toUnicode('xn--p1b6ci4b4b3a.xn--h2brj9c'), 'उदाहरण.भारत');
    refused(() => v.domainName('a.उदाहरण.भारत'), /too many labels/);
    refused(() => v.domainName('example.com'), /not a name of the \.IN Registry/);
    refused(() => v.domainName('example.ভারত'), /not a name of the \.IN Registry/);
  });

  it('in-zone hosts: under .in or .भारत', () => {
    assert.equal(v.isInZone('ns1.example.in'), true);
    assert.equal(v.isInZone('ns1.example.co.in'), true);
    assert.equal(v.isInZone('ns1.xn--p1b6ci4b4b3a.xn--h2brj9c'), true);
    assert.equal(v.isInZone('ns1.example.net'), false);
    assert.equal(v.isInZone('ns1.example.in.example.net'), false);
  });

  it('IDN table identifiers are tokens', () => {
    assert.equal(v.idnTable('hi'), 'hi');
    refused(() => v.idnTable(''), /idnTable/);
    refused(() => v.idnTable('has space'), /idnTable/);
  });

  it('refuses non-strings', () => {
    refused(() => v.domainName(undefined));
    refused(() => v.domainName(42));
  });
});

describe('host names and addresses', () => {
  it('host names may be in any TLD', () => {
    assert.equal(v.hostName('NS1.Example.NET'), 'ns1.example.net');
    refused(() => v.hostName('localhost'));
    refused(() => v.hostName('ns1.example.123'));
  });

  it('IP addresses with their version, in canonical form (RFC 5952 for IPv6)', () => {
    assert.deepEqual(v.ipAddress('203.0.113.10'), { ip: '203.0.113.10', version: 'v4' });
    assert.deepEqual(v.ipAddress('2001:DB8::1'), { ip: '2001:db8::1', version: 'v6' });
    const canonical: Array<[string, string]> = [
      ['2001:db8:0:0:5:6:7:8', '2001:db8::5:6:7:8'],
      ['2001:0db8:0000:0000:0000:0000:0000:0001', '2001:db8::1'],
      ['2001:db8:0:1:0:0:0:1', '2001:db8:0:1::1'],
      ['2001:db8:0:0:1:0:0:1', '2001:db8::1:0:0:1'],
      ['2001:db8:0:1:1:1:1:1', '2001:db8:0:1:1:1:1:1'],
      ['0:0:0:0:0:0:0:0', '::'],
      ['::FFFF:192.0.2.1', '::ffff:192.0.2.1'],
    ];
    for (const [given, want] of canonical) assert.equal(v.ipAddress(given).ip, want, given);
    assert.deepEqual(v.ipAddresses(['2001:db8::53', '2001:db8:0:0:0:0:0:53']), ['2001:db8::53'], 'one address in two spellings is one address');
    assert.equal(v.canonicalIp('2001:DB8:ABCD:0:0:6:7:8'), '2001:db8:abcd::6:7:8');
    refused(() => v.ipAddress('fe80::1%eth0'), /zone/);
    refused(() => v.ipAddress('1.02.3.4'));
    refused(() => v.ipAddress('203.0.113.256'));
    refused(() => v.ipAddress('example.in'));
  });

  it('glue: only public unicast addresses (OT&E refuses 192.0.2.0/24 with 2306)', () => {
    const special: Array<[string, RegExp]> = [
      ['0.0.0.0', /unspecified/],
      ['0.1.2.3', /this network/],
      ['10.1.2.3', /private/],
      ['100.64.0.1', /carrier-grade NAT/],
      ['127.0.0.1', /loopback/],
      ['169.254.1.1', /link-local/],
      ['172.16.0.1', /private/],
      ['172.31.255.255', /private/],
      ['192.0.0.8', /IETF protocol/],
      ['192.0.2.53', /documentation \(TEST-NET-1, RFC 5737\)/],
      ['192.88.99.1', /6to4/],
      ['192.168.1.1', /private/],
      ['198.18.0.1', /benchmarking/],
      ['198.19.255.255', /benchmarking/],
      ['198.51.100.7', /TEST-NET-2/],
      ['203.0.113.10', /TEST-NET-3/],
      ['224.0.0.1', /multicast/],
      ['239.255.255.255', /multicast/],
      ['240.0.0.1', /reserved/],
      ['255.255.255.255', /reserved/],
      ['::', /unspecified/],
      ['::1', /loopback/],
      ['::ffff:192.0.2.1', /IPv4-mapped/],
      ['fc00::1', /unique local/],
      ['fd12:3456::1', /unique local/],
      ['fe80::1', /link-local/],
      ['fec0::1', /site-local/],
      ['ff02::1', /multicast/],
      ['2001:db8::53', /documentation \(RFC 3849\)/],
      ['2001:DB8:ffff::1', /documentation/],
      ['3fff::1', /documentation \(RFC 9637\)/],
      ['2001::1', /Teredo/],
      ['2001:2::1', /benchmarking/],
      ['2001:10::1', /ORCHID/],
      ['2001:20::1', /ORCHIDv2/],
      ['100::1', /not a global unicast/],
      ['64:ff9b::192.0.2.1', /not a global unicast/],
      ['4000::1', /not a global unicast/],
    ];
    for (const [ip, why] of special) refused(() => v.publicAddress(ip), why);
    // The rule table itself is checked against the IANA registries in final-review.test.ts; an
    // allowed address is shown with the test option, so no test names a routable address.
    for (const ip of ['192.0.2.1', '198.51.100.255', '203.0.113.10', '2001:db8::10', '3fff:fff::1']) assert.equal(v.publicAddress(ip, 'address', { documentation: true }), ip);
    assert.deepEqual(v.hostAddresses(['203.0.113.10', '2001:db8::10'], 'addrs', { documentation: true }), ['203.0.113.10', '2001:db8::10']);
    refused(() => v.hostAddresses(['203.0.113.10', '2001:db8::10']), /addrs 203\.0\.113\.10 is a documentation \(TEST-NET-3, RFC 5737\)/);
    // Removing a wrong address must stay possible: plain syntax only.
    assert.deepEqual(v.ipAddresses(['192.0.2.1']), ['192.0.2.1']);
  });

  it('at most 13 name servers, duplicates folded', () => {
    assert.deepEqual(v.nameservers(['ns1.example.in', 'NS1.example.in']), ['ns1.example.in']);
    refused(() => v.nameservers(Array.from({ length: 14 }, (_, i) => `ns${i}.example.in`)), /at most 13/);
  });
});

describe('contacts', () => {
  const good = { name: 'Example Person', street: ['1 Example Road'], city: 'Example City', cc: 'in', voice: '+91.9876543210', email: 'person@example.in' };

  it('contact ids: 3–16 printable characters', () => {
    assert.equal(v.contactId('EX_C1'), 'EX_C1');
    refused(() => v.contactId('ab'));
    refused(() => v.contactId('a'.repeat(17)));
    refused(() => v.contactId('has space'));
  });

  it('phone numbers are +CC.NUMBER', () => {
    assert.equal(v.phone('+91.9876543210', 'voice', true), '+91.9876543210');
    for (const bad of ['9876543210', '+91 9876543210', '+91-9876543210', '+9123.1', '+91.123456789012345']) refused(() => v.phone(bad, 'voice', true), /\+CC\.NUMBER/);
  });

  it('postal fields are ASCII only, and the error names the field', () => {
    assert.equal(v.contactData(good).cc, 'IN');
    refused(() => v.contactData({ ...good, city: 'Bengaluru é' }), /contact city must be plain ASCII/);
    refused(() => v.contactData({ ...good, name: 'नाम' }), /contact name/);
    refused(() => v.contactData({ ...good, street: ['Near O’Neil Café'] }), /contact street/);
  });

  it('needs 1 to 3 street lines, a country code and an email', () => {
    refused(() => v.contactData({ ...good, street: [] }), /1 to 3/);
    refused(() => v.contactData({ ...good, street: ['a', 'b', 'c', 'd'] }), /1 to 3/);
    refused(() => v.contactData({ ...good, cc: 'IND' }), /ISO 3166/);
    refused(() => v.contactData({ ...good, email: 'not-an-email' }), /email/);
  });

  it('email: one @, no white space, a dot inside the domain (the rule of the earlier pattern)', () => {
    for (const ok of ['a@b.c', 'first.last@example.in', 'a@b..c', 'a@.b.c', 'a@b.c.', 'x+y@sub.example.co.in', 'ü@例え.テスト']) {
      assert.equal(v.email(ok, 'email', true), ok, ok);
    }
    for (const bad of ['@b.c', 'a@b', 'a@.b', 'a@b.', 'a@bc', 'a@@b.c', 'a@b@c.d', 'a b@c.d', 'a@b\u00a0.c', 'a@b.c d', 'a.b.c']) {
      refused(() => v.email(bad, 'email', true), /not a valid email/);
    }
    assert.equal(v.email(' a@b.c\n', 'email', true), 'a@b.c', 'trimmed first');
    // Many dots, then a second @: refused at once (the old pattern backtracked on these).
    const started = Date.now();
    for (let i = 0; i < 2000; i++) refused(() => v.email(`a@${'.'.repeat(250)}@`, 'email', true));
    assert.ok(Date.now() - started < 2000);
  });

  it('an address change needs street, city and cc together', () => {
    refused(() => v.contactChange({ city: 'Example City' }), /street, city and cc/);
    assert.deepEqual(v.contactChange({ email: 'new@example.in' }), { postal: null, email: 'new@example.in' });
  });
});

describe('auth codes, passwords, dates, periods', () => {
  it('auth codes: 6–64 printable characters', () => {
    assert.equal(v.authInfo('Abc12!'), 'Abc12!');
    refused(() => v.authInfo('short'));
    refused(() => v.authInfo('a'.repeat(65)));
    refused(() => v.authInfo('with space1'));
  });

  it('passwords longer than 16 are refused with the loginSec reason', () => {
    refused(() => v.password('a'.repeat(17)), /longer than 16 characters.*Login Security extension \(RFC 8807\).*does not offer/);
    refused(() => v.password('short'), /6 to 16/);
    assert.equal(v.password('a'.repeat(16)), 'a'.repeat(16));
  });

  it('only real calendar dates', () => {
    assert.equal(v.calendarDate('2028-02-29', 'd'), '2028-02-29');
    refused(() => v.calendarDate('2027-02-29', 'd'), /real calendar date/);
    refused(() => v.calendarDate('2026-02-30', 'd'), /real calendar date/);
    refused(() => v.calendarDate('2026-13-01', 'd'));
    refused(() => v.calendarDate('2026-1-01', 'd'), /YYYY-MM-DD/);
    assert.equal(v.calendarDate(new Date(Date.UTC(2027, 0, 5)), 'd'), '2027-01-05');
  });

  it('periods are 1–10 whole years', () => {
    assert.equal(v.years(10), 10);
    for (const bad of [0, 11, 1.5, '1', Number.NaN]) refused(() => v.years(bad), /1 to 10/);
  });

  it('client statuses only', () => {
    assert.deepEqual(v.statuses(['clientHold'], v.DOMAIN_CLIENT_STATUSES), ['clientHold']);
    refused(() => v.statuses(['serverHold'], v.DOMAIN_CLIENT_STATUSES), /not a status a registrar can set/);
  });

  it('DS records: ranges and digest lengths', () => {
    const ds = { keyTag: 12345, alg: 13, digestType: 2, digest: 'ab'.repeat(32) };
    assert.equal(v.dsData([ds])[0]!.digest, 'AB'.repeat(32));
    refused(() => v.dsData([{ ...ds, keyTag: 70000 }]));
    refused(() => v.dsData([{ ...ds, digest: 'abc' }]));
    refused(() => v.dsData([{ ...ds, digest: 'ab'.repeat(20) }]), /64 hex/);
  });

  it('fee amounts are plain decimals', () => {
    assert.deepEqual(v.feeAgreement({ amount: 12.5, currency: 'USD' }), { amount: '12.5', currency: 'USD' });
    refused(() => v.feeAgreement({ amount: '-1' }));
    refused(() => v.feeAgreement({ amount: '1e3' }));
    refused(() => v.feeAgreement({ amount: '5', currency: 'usd' }));
  });
});
