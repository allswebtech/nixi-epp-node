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
    refused(() => v.domainName('example.com'), /not a \.in name/);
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

  it('refuses IDN TLDs such as .भारत (the registry guide documents .in zones only)', () => {
    refused(() => v.domainName('example.भारत'), /not a \.in name/);
    refused(() => v.domainName('example.xn--h2brj9c'), /not a \.in name/);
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

  it('IP addresses with their version', () => {
    assert.deepEqual(v.ipAddress('203.0.113.10'), { ip: '203.0.113.10', version: 'v4' });
    assert.deepEqual(v.ipAddress('2001:DB8::1'), { ip: '2001:db8::1', version: 'v6' });
    refused(() => v.ipAddress('203.0.113.256'));
    refused(() => v.ipAddress('example.in'));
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
