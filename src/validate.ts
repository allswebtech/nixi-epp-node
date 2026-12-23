/**
 * Checks made before anything is sent. Each failure is a `validation` error that names the field,
 * so a mistake costs no registry session and no registry error code.
 */
import { BlockList, SocketAddress, isIP } from 'node:net';
import { domainToASCII, domainToUnicode } from 'node:url';

import { invalid } from './errors.js';
import type { ContactData, DsData, FeeAgreement, FeeCommand, RestoreReport } from './types.js';

const LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001F\u007F]/;
const PRINTABLE_ASCII = /^[\x20-\x7E]*$/;
const PHONE = /^\+[0-9]{1,3}\.[0-9]{1,14}$/;
/**
 * local@domain: no white space, exactly one "@", something before it, and a "." in the domain
 * that is neither its first nor its last character. Written without a regex: the pattern
 * `[^\s@]+\.[^\s@]+` is ambiguous on dots (CodeQL js/polynomial-redos).
 */
function isEmail(v: string): boolean {
  if (/\s/.test(v)) return false;
  const at = v.indexOf('@');
  if (at < 1 || v.indexOf('@', at + 1) >= 0) return false;
  return v.slice(at + 2, -1).includes('.');
}

function str(v: unknown, field: string): string {
  if (typeof v !== 'string') throw invalid(`${field} must be a string`);
  return v;
}

function hostLike(value: unknown, field: string): string {
  const raw = str(value, field);
  let h = raw.trim().replace(/\.$/, '');
  const shown = raw.slice(0, 80);
  if (/[^\x00-\x7F]/.test(h)) {
    // An internationalised name: UTS #46 mapping and Punycode by the WHATWG URL rules (node:url).
    const ascii = domainToASCII(h);
    if (!ascii) throw invalid(`${field} "${shown}" is not a valid internationalised domain name`);
    h = ascii;
  }
  h = h.toLowerCase();
  if (!h || h.length > 253) throw invalid(`${field} must be 1 to 253 characters`);
  const labels = h.split('.');
  for (const l of labels) {
    if (!LABEL.test(l)) throw invalid(`${field} "${shown}" is not a valid name (letters, digits and hyphens, 1–63 per label, no hyphen at either end)`);
    if (l.startsWith('xn--')) {
      const u = domainToUnicode(l);
      if (!u || u === l) throw invalid(`${field} "${shown}" has "${l}", which is not a valid A-label (Punycode)`);
      const cp = [...u];
      // The LDH hyphen rules hold for U-labels too (RFC 5891 §4.2.3.1).
      if (u.startsWith('-') || u.endsWith('-')) throw invalid(`${field} "${shown}" has a hyphen at the start or end of a label`);
      // Registry guide, message #10071: "--" in positions 3 and 4 of a U-label (RFC 5890 §2.3.1).
      if (cp[2] === '-' && cp[3] === '-') throw invalid(`${field} "${shown}" has "--" in positions 3 and 4 of a label, which the registry refuses (guide message #10071)`);
    } else if (l.length >= 4 && l[2] === '-' && l[3] === '-') {
      throw invalid(`${field} "${shown}" has "--" in positions 3 and 4, which only an "xn--" label may have`);
    }
  }
  if (labels.length < 2) throw invalid(`${field} "${shown}" needs at least two labels`);
  if (/^[0-9]+$/.test(labels[labels.length - 1]!)) throw invalid(`${field} "${shown}" ends in a numeric label`);
  return h;
}

/** True when a (validated, A-label) name holds an internationalised label. */
export function isIdn(name: string): boolean {
  return name.split('.').some((l) => l.startsWith('xn--'));
}

/** The Unicode form (U-labels, NFC) of a validated name; the name itself when it is plain ASCII. */
export function toUnicode(name: string): string {
  return isIdn(name) ? domainToUnicode(name) || name : name;
}

/** An IDN table identifier as the registry names it (idn-1.0 `<idn:table>`), e.g. `hi`. */
export function idnTable(value: unknown, field = 'idnTable'): string {
  const v = typeof value === 'string' ? value : '';
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(v)) throw invalid(`${field} must be the IDN table identifier the registry gave you, e.g. "hi" (letters, digits, ".", "_" or "-")`);
  return v;
}

/** .भारत (Bharat, Devanagari), the IDN ccTLD of the .IN Registry; A-label form. */
export const BHARAT_TLD = 'xn--h2brj9c';

/**
 * A domain name of the .IN Registry, in ASCII or Unicode: `example.in` or `example.co.in` (any
 * second-level zone of .in), or `उदाहरण.भारत`. Returned as its A-label form, lower-cased,
 * trailing dot removed. Other TLDs are refused.
 */
export function domainName(value: unknown, field = 'domain name'): string {
  const h = hostLike(value, field);
  const labels = h.split('.');
  const tld = labels[labels.length - 1];
  if (tld === BHARAT_TLD) {
    if (labels.length !== 2) throw invalid(`${field} "${h}" has too many labels (a .भारत domain is name.भारत)`);
    return h;
  }
  if (tld !== 'in') throw invalid(`${field} "${h}" is not a name of the .IN Registry (.in, its zones such as .co.in, and .भारत)`);
  if (labels.length > 3) throw invalid(`${field} "${h}" has too many labels (a .IN domain is example.in or example.co.in)`);
  return h;
}

/** True when a host name lies inside a TLD of this registry, so the registry needs its addresses (glue). */
export function isInZone(host: string): boolean {
  const tld = host.slice(host.lastIndexOf('.') + 1);
  return tld === 'in' || tld === BHARAT_TLD;
}

/** A host (name server) name, in any TLD. */
export function hostName(value: unknown, field = 'host name'): string {
  return hostLike(value, field);
}

export function list<T>(value: unknown, field: string, each: (v: unknown, field: string) => T, opts: { min?: number; max?: number } = {}): T[] {
  if (!Array.isArray(value)) throw invalid(`${field} must be an array`);
  const out = [...new Set(value.map((v) => each(v, field)))];
  if (opts.min !== undefined && out.length < opts.min) throw invalid(`${field} needs at least ${opts.min} ${opts.min === 1 ? 'entry' : 'entries'}`);
  if (opts.max !== undefined && out.length > opts.max) throw invalid(`${field} takes at most ${opts.max} entries`);
  return out;
}

/** Name servers per domain (13, the common registry limit). */
export const MAX_NAMESERVERS = 13;

export function nameservers(value: unknown, field = 'nameservers'): string[] {
  return list(value, field, hostName, { max: MAX_NAMESERVERS });
}

/** RFC 5730 clIDType: 3–16 characters; printable ASCII without spaces. */
export function contactId(value: unknown, field = 'contact id'): string {
  const v = str(value, field);
  if (!/^[\x21-\x7E]{3,16}$/.test(v)) throw invalid(`${field} must be 3 to 16 characters: letters, digits and punctuation, no spaces`);
  return v;
}

export function clientId(value: unknown): string {
  return contactId(value, 'clientId');
}

/** The login password: RFC 5730 allows 6–16 characters; longer needs loginSec (RFC 8807). */
export function password(value: unknown, field = 'password'): string {
  const v = str(value, field);
  if ([...v].length > 16) {
    throw invalid(
      `${field} is longer than 16 characters. EPP allows at most 16 (RFC 5730), and longer passwords need the Login Security extension (RFC 8807), which the .IN Registry does not offer. Set a password of 6 to 16 characters in the registry console.`,
    );
  }
  if ([...v].length < 6) throw invalid(`${field} must be 6 to 16 characters (RFC 5730)`);
  if (CONTROL.test(v) || v !== v.trim() || / {2}/.test(v)) throw invalid(`${field} must not hold control characters, leading or trailing spaces, or double spaces`);
  return v;
}

/** Auth codes (transfer secrets): 6–64 printable ASCII characters, no spaces. */
export function authInfo(value: unknown, field = 'authInfo'): string {
  const v = str(value, field);
  if (!/^[\x21-\x7E]{6,64}$/.test(v)) throw invalid(`${field} must be 6 to 64 characters: letters, digits and punctuation, no spaces`);
  return v;
}

export function years(value: unknown, field = 'years'): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 10) throw invalid(`${field} must be a whole number from 1 to 10`);
  return value;
}

/** A real calendar day, `YYYY-MM-DD` (or a Date, read in UTC). */
export function calendarDate(value: unknown, field: string): string {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw invalid(`${field} is an invalid Date`);
    return value.toISOString().slice(0, 10);
  }
  const v = str(value, field);
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if (!m) throw invalid(`${field} must be YYYY-MM-DD`);
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const t = new Date(Date.UTC(y, mo - 1, d));
  if (y < 1000 || t.getUTCFullYear() !== y || t.getUTCMonth() !== mo - 1 || t.getUTCDate() !== d) throw invalid(`${field} ${v} is not a real calendar date`);
  return v;
}

/** An instant: a Date or an ISO 8601 string with a time zone. Returned in UTC ISO form. */
export function dateTime(value: unknown, field: string): string {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw invalid(`${field} is an invalid Date`);
    return value.toISOString();
  }
  const v = str(value, field);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(v)) throw invalid(`${field} must be an ISO 8601 date and time with a time zone, e.g. 2026-12-01T10:00:00Z`);
  calendarDate(v.slice(0, 10), field);
  const t = Date.parse(v);
  if (Number.isNaN(t)) throw invalid(`${field} is not a valid date and time`);
  return new Date(t).toISOString();
}

/**
 * The canonical text of an IP address, so that two spellings of one address compare equal:
 * RFC 5952 for IPv6 (lower case, "::" for the longest run of zero groups, no leading zeros) and
 * the dotted quad for IPv4. Null when the value is not an address. OT&E writes IPv6 back with
 * every group (2001:db8:0:0:5:6:7:8 for 2001:db8::5:6:7:8), so a plain string comparison would see a change.
 */
export function canonicalIp(value: string): string | null {
  const kind = isIP(value);
  if (kind === 0 || value.includes('%')) return null;
  return new SocketAddress({ address: value, family: kind === 4 ? 'ipv4' : 'ipv6' }).address;
}

/** An IP address, returned in canonical form (see `canonicalIp`). */
export function ipAddress(value: unknown, field = 'address'): { ip: string; version: 'v4' | 'v6' } {
  const v = str(value, field).trim();
  if (v.includes('%') && isIP(v) === 6) throw invalid(`${field} "${v.slice(0, 50)}" has a zone index ("%…"), which a name server address cannot have`);
  const ip = canonicalIp(v);
  if (ip === null) throw invalid(`${field} "${v.slice(0, 50)}" is not an IP address`);
  return { ip, version: isIP(ip) === 4 ? 'v4' : 'v6' };
}

export function ipAddresses(value: unknown, field = 'addrs'): string[] {
  return list(value, field, (v, f) => ipAddress(v, f).ip, { max: 13 });
}

/**
 * Address ranges a name server cannot use (IANA special-purpose registries, RFC 6890 and later):
 * [network, prefix length, what it is, documentation range?].
 */
export const SPECIAL_USE_V4: ReadonlyArray<readonly [string, number, string, boolean]> = [
  ['0.0.0.0', 32, 'the unspecified', false],
  ['0.0.0.0', 8, 'a "this network" (RFC 791)', false],
  ['10.0.0.0', 8, 'a private (RFC 1918)', false],
  ['100.64.0.0', 10, 'a shared, carrier-grade NAT (RFC 6598)', false],
  ['127.0.0.0', 8, 'a loopback', false],
  ['169.254.0.0', 16, 'a link-local', false],
  ['172.16.0.0', 12, 'a private (RFC 1918)', false],
  ['192.0.0.0', 24, 'an IETF protocol assignment (RFC 6890)', false],
  ['192.0.2.0', 24, 'a documentation (TEST-NET-1, RFC 5737)', true],
  ['192.88.99.0', 24, 'a retired 6to4 relay (RFC 7526)', false],
  ['192.168.0.0', 16, 'a private (RFC 1918)', false],
  ['198.18.0.0', 15, 'a benchmarking (RFC 2544)', false],
  ['198.51.100.0', 24, 'a documentation (TEST-NET-2, RFC 5737)', true],
  ['203.0.113.0', 24, 'a documentation (TEST-NET-3, RFC 5737)', true],
  ['224.0.0.0', 4, 'a multicast', false],
  ['240.0.0.0', 4, 'a reserved (RFC 1112)', false],
];

export const SPECIAL_USE_V6: ReadonlyArray<readonly [string, number, string, boolean]> = [
  ['::', 128, 'the unspecified', false],
  ['::1', 128, 'the loopback', false],
  ['::ffff:0:0', 96, 'an IPv4-mapped', false],
  ['fc00::', 7, 'a unique local (private, RFC 4193)', false],
  ['fe80::', 10, 'a link-local', false],
  ['fec0::', 10, 'a site-local (retired, RFC 3879)', false],
  ['ff00::', 8, 'a multicast', false],
  ['2001:db8::', 32, 'a documentation (RFC 3849)', true],
  ['3fff::', 20, 'a documentation (RFC 9637)', true],
  ['2001::', 32, 'a Teredo (RFC 4380)', false],
  ['2001:2::', 48, 'a benchmarking (RFC 5180)', false],
  ['2001:10::', 28, 'an ORCHID (RFC 4843)', false],
  ['2001:20::', 28, 'an ORCHIDv2 (RFC 7343)', false],
];

type Rule = [list: BlockList, what: string, documentation: boolean];
let rules: { v4: Rule[]; v6: Rule[]; global6: BlockList } | null = null;

/** The tables above as BlockLists. Built on first use. */
function specialUse(): NonNullable<typeof rules> {
  if (rules) return rules;
  const build = (type: 'ipv4' | 'ipv6', table: typeof SPECIAL_USE_V4): Rule[] =>
    table.map(([net, bits, what, doc]) => {
      const b = new BlockList();
      b.addSubnet(net, bits, type);
      return [b, what, doc];
    });
  const global6 = new BlockList();
  global6.addSubnet('2000::', 3, 'ipv6');
  rules = { v4: build('ipv4', SPECIAL_USE_V4), v6: build('ipv6', SPECIAL_USE_V6), global6 };
  return rules;
}

/**
 * A name server's address: a public unicast address, in canonical form. Private, loopback,
 * link-local, multicast, documentation, benchmarking, reserved and unspecified addresses are
 * refused here (the registry refuses them too: 2306 "address … forbidden by rule for
 * 192.0.2.0/24", measured on OT&E). `{ documentation: true }` lets the documentation ranges
 * (RFC 5737, RFC 3849, RFC 9637) through, for tests against a local fake registry only.
 */
export function publicAddress(value: unknown, field = 'address', opts: { documentation?: boolean } = {}): string {
  const { ip, version } = ipAddress(value, field);
  const r = specialUse();
  const type = version === 'v4' ? 'ipv4' : 'ipv6';
  for (const [list, what, doc] of version === 'v4' ? r.v4 : r.v6) {
    if (doc && opts.documentation) continue;
    if (list.check(ip, type)) throw invalid(`${field} ${ip} is ${what} address; a name server needs a public address`);
  }
  if (version === 'v6' && !r.global6.check(ip, 'ipv6')) throw invalid(`${field} ${ip} is not a global unicast address (2000::/3); a name server needs a public address`);
  return ip;
}

/** Addresses (glue) to give a host: public unicast IPv4 or IPv6, at most 13. */
export function hostAddresses(value: unknown, field = 'addrs', opts: { documentation?: boolean } = {}): string[] {
  return list(value, field, (x, f) => publicAddress(x, f, opts), { max: 13 });
}

function text(value: unknown, field: string, max: number, opts: { ascii: boolean; required: boolean }): string | null {
  if (value === undefined || value === null || value === '') {
    if (opts.required) throw invalid(`${field} is required`);
    return null;
  }
  const v = str(value, field).trim();
  if (!v) {
    if (opts.required) throw invalid(`${field} is required`);
    return null;
  }
  if ([...v].length > max) throw invalid(`${field} is longer than ${max} characters`);
  if (opts.ascii && !PRINTABLE_ASCII.test(v)) {
    throw invalid(`${field} must be plain ASCII letters, digits and punctuation: the registry refuses other characters in the international postal address (EPP 2005, "string contains non-ASCII characters")`);
  }
  if (CONTROL.test(v)) throw invalid(`${field} holds control characters`);
  return v;
}

export function phone(value: unknown, field: string, required: boolean): string | null {
  const v = text(value, field, 64, { ascii: true, required });
  if (v !== null && (!PHONE.test(v) || v.length > 17)) throw invalid(`${field} must be in EPP format +CC.NUMBER (at most 17 characters), e.g. +91.9876543210`);
  return v;
}

export interface CheckedPostal {
  name?: string;
  org?: string | null;
  street?: string[];
  city?: string;
  sp?: string | null;
  pc?: string | null;
  cc?: string;
}

function street(value: unknown): string[] {
  if (!Array.isArray(value)) throw invalid('contact street must be an array of 1 to 3 lines');
  const lines = value.map((s) => text(s, 'contact street', 255, { ascii: true, required: false })).filter((s): s is string => s !== null);
  if (lines.length < 1 || lines.length > 3) throw invalid('contact street needs 1 to 3 lines');
  return lines;
}

function countryCode(value: unknown): string {
  const cc = str(value ?? '', 'contact cc').trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(cc)) throw invalid('contact cc must be an ISO 3166-1 alpha-2 country code, e.g. IN');
  return cc;
}

export function email(value: unknown, field: string, required: boolean): string | null {
  const v = text(value, field, 255, { ascii: false, required });
  if (v !== null && !isEmail(v)) throw invalid(`${field} is not a valid email address`);
  return v;
}

/** A full contact for create. Postal fields are ASCII only (they go out as postalInfo type="int"). */
export function contactData(c: unknown): Required<Pick<ContactData, 'name' | 'street' | 'city' | 'cc' | 'voice' | 'email'>> & { org: string | null; sp: string | null; pc: string | null; fax: string | null } {
  if (!c || typeof c !== 'object') throw invalid('contact must be an object');
  const o = c as Record<string, unknown>;
  return {
    name: text(o.name, 'contact name', 255, { ascii: true, required: true })!,
    org: text(o.org, 'contact org', 255, { ascii: true, required: false }),
    street: street(o.street),
    city: text(o.city, 'contact city', 255, { ascii: true, required: true })!,
    sp: text(o.sp, 'contact sp', 255, { ascii: true, required: false }),
    pc: text(o.pc, 'contact pc', 16, { ascii: true, required: false }),
    cc: countryCode(o.cc),
    voice: phone(o.voice, 'contact voice', true)!,
    fax: phone(o.fax, 'contact fax', false),
    email: email(o.email, 'contact email', true)!,
  };
}

/** A partial contact for update: only the fields given change. An address change needs street, city and cc together. */
export function contactChange(c: unknown): {
  postal: CheckedPostal | null;
  voice?: string;
  fax?: string;
  email?: string;
} {
  if (!c || typeof c !== 'object') throw invalid('chg must be an object');
  const o = c as Record<string, unknown>;
  const has = (k: string) => o[k] !== undefined && o[k] !== null;
  const postal: CheckedPostal = {};
  if (has('name')) postal.name = text(o.name, 'contact name', 255, { ascii: true, required: true })!;
  if (has('org')) postal.org = text(o.org, 'contact org', 255, { ascii: true, required: false });
  const addrKeys = ['street', 'city', 'sp', 'pc', 'cc'].filter(has);
  if (addrKeys.length) {
    if (!has('street') || !has('city') || !has('cc')) throw invalid('an address change needs street, city and cc together (sp and pc are optional)');
    postal.street = street(o.street);
    postal.city = text(o.city, 'contact city', 255, { ascii: true, required: true })!;
    postal.sp = text(o.sp, 'contact sp', 255, { ascii: true, required: false });
    postal.pc = text(o.pc, 'contact pc', 16, { ascii: true, required: false });
    postal.cc = countryCode(o.cc);
  }
  const out: { postal: CheckedPostal | null; voice?: string; fax?: string; email?: string } = { postal: Object.keys(postal).length ? postal : null };
  if (has('voice')) out.voice = phone(o.voice, 'contact voice', true)!;
  if (has('fax')) out.fax = o.fax === '' ? '' : phone(o.fax, 'contact fax', true)!;
  if (has('email')) out.email = email(o.email, 'contact email', true)!;
  return out;
}

export const DOMAIN_CLIENT_STATUSES = ['clientDeleteProhibited', 'clientHold', 'clientRenewProhibited', 'clientTransferProhibited', 'clientUpdateProhibited'] as const;
export const CONTACT_CLIENT_STATUSES = ['clientDeleteProhibited', 'clientTransferProhibited', 'clientUpdateProhibited'] as const;
export const HOST_CLIENT_STATUSES = ['clientDeleteProhibited', 'clientUpdateProhibited'] as const;

export function statuses(value: unknown, allowed: readonly string[], field = 'statuses'): string[] {
  return list(value, field, (v, f) => {
    const s = str(v, f);
    if (!allowed.includes(s)) throw invalid(`${f}: "${s.slice(0, 40)}" is not a status a registrar can set (allowed: ${allowed.join(', ')})`);
    return s;
  });
}

const DIGEST_HEX_LENGTH: Record<number, number> = { 1: 40, 2: 64, 4: 96 };

export function dsData(value: unknown, field = 'dsData'): DsData[] {
  if (!Array.isArray(value)) throw invalid(`${field} must be an array`);
  if (value.length > 8) throw invalid(`${field} takes at most 8 records`);
  return value.map((d, i) => {
    if (!d || typeof d !== 'object') throw invalid(`${field}[${i}] must be an object`);
    const o = d as Record<string, unknown>;
    const int = (k: string, max: number) => {
      const n = o[k];
      if (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n > max) throw invalid(`${field}[${i}].${k} must be a whole number from 0 to ${max}`);
      return n;
    };
    const keyTag = int('keyTag', 65535);
    const alg = int('alg', 255);
    const digestType = int('digestType', 255);
    const digest = str(o.digest, `${field}[${i}].digest`).replace(/\s+/g, '').toUpperCase();
    if (!/^[0-9A-F]+$/.test(digest) || digest.length % 2) throw invalid(`${field}[${i}].digest must be hexadecimal`);
    const want = DIGEST_HEX_LENGTH[digestType];
    if (want && digest.length !== want) throw invalid(`${field}[${i}].digest must be ${want} hex characters for digest type ${digestType}`);
    return { keyTag, alg, digestType, digest };
  });
}

const FEE_COMMANDS: readonly FeeCommand[] = ['create', 'renew', 'transfer', 'restore'];

export function feeCommand(value: unknown): FeeCommand {
  if (!FEE_COMMANDS.includes(value as FeeCommand)) throw invalid(`fee.command must be one of ${FEE_COMMANDS.join(', ')}`);
  return value as FeeCommand;
}

export function currency(value: unknown, field = 'currency'): string {
  const v = str(value, field);
  if (!/^[A-Z]{3}$/.test(v)) throw invalid(`${field} must be a three-letter ISO 4217 code, e.g. USD`);
  return v;
}

export function feeAgreement(value: unknown): FeeAgreement & { amount: string } {
  if (!value || typeof value !== 'object') throw invalid('fee must be an object { amount, currency? }');
  const o = value as Record<string, unknown>;
  const raw = typeof o.amount === 'number' ? String(o.amount) : o.amount;
  const amount = str(raw, 'fee.amount');
  if (!/^\d{1,12}(\.\d{1,6})?$/.test(amount)) throw invalid('fee.amount must be a non-negative decimal such as "2000" or "12.50"');
  return { amount, ...(o.currency !== undefined ? { currency: currency(o.currency, 'fee.currency') } : {}) };
}

export function restoreReport(value: unknown): Required<Omit<RestoreReport, 'other'>> & { other: string | null; delTime: string; resTime: string } {
  if (!value || typeof value !== 'object') throw invalid('report must be an object');
  const o = value as Record<string, unknown>;
  const req = (k: string, max = 2000) => text(o[k], `report.${k}`, max, { ascii: false, required: true })!;
  const statementsRaw = o.statements;
  if (!Array.isArray(statementsRaw) || statementsRaw.length < 1 || statementsRaw.length > 2) throw invalid('report.statements must hold 1 or 2 statements (RFC 3915)');
  return {
    preData: req('preData'),
    postData: req('postData'),
    delTime: dateTime(o.delTime, 'report.delTime'),
    resTime: dateTime(o.resTime, 'report.resTime'),
    resReason: req('resReason'),
    statements: statementsRaw.map((s, i) => text(s, `report.statements[${i}]`, 2000, { ascii: false, required: true })!),
    other: text(o.other, 'report.other', 2000, { ascii: false, required: false }),
  };
}

/** clTRID / contact-id prefixes: letters and digits only. */
export function prefix(value: unknown, field: string, max: number): string {
  const v = str(value, field);
  if (!/^[A-Za-z0-9]*$/.test(v) || v.length > max) throw invalid(`${field} must be at most ${max} letters and digits`);
  return v;
}
