/**
 * EPP command XML. Every value is escaped by `esc`; tag names are constants. The output is
 * compact (no white space between elements) and byte-stable, so the shared test vectors can pin
 * it. Inputs here are already validated: these functions only write.
 */
import { NS } from './namespaces.js';
import type { ContactType, DsData } from './types.js';
import { esc } from './xml.js';

const HEAD = `<?xml version="1.0" encoding="UTF-8" standalone="no"?><epp xmlns="${NS.epp}">`;

function command(body: string, clTRID: string, extension = ''): string {
  return `${HEAD}<command>${body}${extension ? `<extension>${extension}</extension>` : ''}<clTRID>${esc(clTRID)}</clTRID></command></epp>`;
}

const t = (tag: string, value: string | number) => `<${tag}>${esc(value)}</${tag}>`;
const each = (tag: string, values: readonly string[] = []) => values.map((v) => t(tag, v)).join('');
const period = (prefix: string, years: number) => `<${prefix}:period unit="y">${esc(years)}</${prefix}:period>`;
const pw = (prefix: string, value: string) => `<${prefix}:authInfo><${prefix}:pw>${esc(value)}</${prefix}:pw></${prefix}:authInfo>`;
const xmlns = (prefix: keyof typeof NS) => ` xmlns:${prefix}="${NS[prefix]}"`;

export function hello(): string {
  return `${HEAD}<hello/></epp>`;
}

export function login(args: { clID: string; pw: string; newPW?: string; objURIs: readonly string[]; extURIs: readonly string[] }, clTRID: string): string {
  const ext = args.extURIs.length ? `<svcExtension>${each('extURI', args.extURIs)}</svcExtension>` : '';
  return command(
    `<login>${t('clID', args.clID)}${t('pw', args.pw)}${args.newPW !== undefined ? t('newPW', args.newPW) : ''}<options><version>1.0</version><lang>en</lang></options><svcs>${each('objURI', args.objURIs)}${ext}</svcs></login>`,
    clTRID,
  );
}

export function logout(clTRID: string): string {
  return command('<logout/>', clTRID);
}

// ─── fee-0.7 ─────────────────────────────────────────────────────────────

export interface FeeCheckArgs {
  command: string;
  years: number;
  currency?: string;
}

function feeCheck(names: readonly string[], fee: FeeCheckArgs): string {
  const domains = names
    .map((n) => `<fee:domain>${t('fee:name', n)}${fee.currency ? t('fee:currency', fee.currency) : ''}${t('fee:command', fee.command)}${period('fee', fee.years)}</fee:domain>`)
    .join('');
  return `<fee:check${xmlns('fee')}>${domains}</fee:check>`;
}

/** `<fee:create>` / `<fee:renew>` / `<fee:transfer>` / `<fee:update>`: the amount the registrar agrees to. */
function feeTransform(element: 'create' | 'renew' | 'transfer' | 'update', fee: { amount: string; currency?: string } | undefined): string {
  if (!fee) return '';
  return `<fee:${element}${xmlns('fee')}>${fee.currency ? t('fee:currency', fee.currency) : ''}${t('fee:fee', fee.amount)}</fee:${element}>`;
}

// ─── domain ──────────────────────────────────────────────────────────────

const D = `<domain:%s${xmlns('domain')}>`;
const open = (tmpl: string, op: string) => tmpl.replace('%s', op);

export function domainCheck(names: readonly string[], clTRID: string, fee?: FeeCheckArgs): string {
  return command(`<check>${open(D, 'check')}${each('domain:name', names)}</domain:check></check>`, clTRID, fee ? feeCheck(names, fee) : '');
}

export function domainInfo(name: string, clTRID: string, opts: { authInfo?: string; hosts?: string } = {}): string {
  const nameEl = opts.hosts ? `<domain:name hosts="${esc(opts.hosts)}">${esc(name)}</domain:name>` : t('domain:name', name);
  return command(`<info>${open(D, 'info')}${nameEl}${opts.authInfo ? pw('domain', opts.authInfo) : ''}</domain:info></info>`, clTRID);
}

const nsBlock = (hosts: readonly string[] | undefined) => (hosts && hosts.length ? `<domain:ns>${each('domain:hostObj', hosts)}</domain:ns>` : '');
const contactEls = (contacts: ReadonlyArray<{ type: ContactType; id: string }> = []) =>
  contacts.map((c) => `<domain:contact type="${esc(c.type)}">${esc(c.id)}</domain:contact>`).join('');
const dsEls = (ds: readonly DsData[]) =>
  ds.map((d) => `<secDNS:dsData>${t('secDNS:keyTag', d.keyTag)}${t('secDNS:alg', d.alg)}${t('secDNS:digestType', d.digestType)}${t('secDNS:digest', d.digest)}</secDNS:dsData>`).join('');

export interface DomainCreateArgs {
  name: string;
  years: number;
  nameservers?: readonly string[];
  registrant: string;
  contacts: { admin?: string; tech?: string; billing?: string };
  authInfo: string;
  dsData?: readonly DsData[];
  fee?: { amount: string; currency?: string };
  /** idn-1.0 data for an internationalised name. */
  idn?: { table: string; uname: string };
}

export function domainCreate(a: DomainCreateArgs, clTRID: string): string {
  const contacts = (['admin', 'tech', 'billing'] as const).flatMap((type) => (a.contacts[type] ? [{ type, id: a.contacts[type]! }] : []));
  const ext =
    (a.dsData && a.dsData.length ? `<secDNS:create${xmlns('secDNS')}>${dsEls(a.dsData)}</secDNS:create>` : '') +
    (a.idn ? `<idn:data${xmlns('idn')}>${t('idn:table', a.idn.table)}${t('idn:uname', a.idn.uname)}</idn:data>` : '') +
    feeTransform('create', a.fee);
  return command(
    `<create>${open(D, 'create')}${t('domain:name', a.name)}${period('domain', a.years)}${nsBlock(a.nameservers)}${t('domain:registrant', a.registrant)}${contactEls(contacts)}${pw('domain', a.authInfo)}</domain:create></create>`,
    clTRID,
    ext,
  );
}

export function domainRenew(a: { name: string; curExpDate: string; years: number; fee?: { amount: string; currency?: string } }, clTRID: string): string {
  return command(
    `<renew>${open(D, 'renew')}${t('domain:name', a.name)}${t('domain:curExpDate', a.curExpDate)}${period('domain', a.years)}</domain:renew></renew>`,
    clTRID,
    feeTransform('renew', a.fee),
  );
}

export type TransferOp = 'request' | 'query' | 'approve' | 'reject' | 'cancel';

export function domainTransfer(
  a: { op: TransferOp; name: string; authInfo?: string | null; years?: number | null; fee?: { amount: string; currency?: string } },
  clTRID: string,
): string {
  return command(
    `<transfer op="${esc(a.op)}">${open(D, 'transfer')}${t('domain:name', a.name)}${a.years ? period('domain', a.years) : ''}${a.authInfo ? pw('domain', a.authInfo) : ''}</domain:transfer></transfer>`,
    clTRID,
    a.op === 'request' ? feeTransform('transfer', a.fee) : '',
  );
}

export interface DomainUpdateArgs {
  name: string;
  add?: { nameservers?: readonly string[]; contacts?: ReadonlyArray<{ type: ContactType; id: string }>; statuses?: readonly string[] };
  rem?: { nameservers?: readonly string[]; contacts?: ReadonlyArray<{ type: ContactType; id: string }>; statuses?: readonly string[] };
  chg?: { registrant?: string; authInfo?: string };
  /** Always write `<domain:chg/>` (an RGP restore sends an empty one). */
  emptyChg?: boolean;
  secDNS?: { add?: readonly DsData[]; rem?: readonly DsData[] | 'all' };
  /** Raw extension XML (rgp, fee) appended after secDNS. */
  extension?: string;
}

function addRem(tag: 'add' | 'rem', part: DomainUpdateArgs['add']): string {
  if (!part) return '';
  const body = nsBlock(part.nameservers) + contactEls(part.contacts) + (part.statuses ?? []).map((s) => `<domain:status s="${esc(s)}"/>`).join('');
  return body ? `<domain:${tag}>${body}</domain:${tag}>` : '';
}

export function domainUpdate(a: DomainUpdateArgs, clTRID: string): string {
  const chgBody = (a.chg?.registrant !== undefined ? t('domain:registrant', a.chg.registrant) : '') + (a.chg?.authInfo !== undefined ? pw('domain', a.chg.authInfo) : '');
  const chg = chgBody ? `<domain:chg>${chgBody}</domain:chg>` : a.emptyChg ? '<domain:chg/>' : '';
  let sec = '';
  if (a.secDNS && (a.secDNS.add?.length || a.secDNS.rem)) {
    const rem = a.secDNS.rem === 'all' ? '<secDNS:rem><secDNS:all>true</secDNS:all></secDNS:rem>' : a.secDNS.rem?.length ? `<secDNS:rem>${dsEls(a.secDNS.rem)}</secDNS:rem>` : '';
    const add = a.secDNS.add?.length ? `<secDNS:add>${dsEls(a.secDNS.add)}</secDNS:add>` : '';
    sec = `<secDNS:update${xmlns('secDNS')}>${rem}${add}</secDNS:update>`;
  }
  return command(`<update>${open(D, 'update')}${t('domain:name', a.name)}${addRem('add', a.add)}${addRem('rem', a.rem)}${chg}</domain:update></update>`, clTRID, sec + (a.extension ?? ''));
}

export function domainDelete(name: string, clTRID: string): string {
  return command(`<delete>${open(D, 'delete')}${t('domain:name', name)}</domain:delete></delete>`, clTRID);
}

export function domainRestore(name: string, clTRID: string, fee?: { amount: string; currency?: string }): string {
  return domainUpdate({ name, emptyChg: true, extension: `<rgp:update${xmlns('rgp')}><rgp:restore op="request"/></rgp:update>${feeTransform('update', fee)}` }, clTRID);
}

export interface RestoreReportArgs {
  preData: string;
  postData: string;
  delTime: string;
  resTime: string;
  resReason: string;
  statements: readonly string[];
  other: string | null;
}

export function domainRestoreReport(name: string, r: RestoreReportArgs, clTRID: string): string {
  const report =
    t('rgp:preData', r.preData) +
    t('rgp:postData', r.postData) +
    t('rgp:delTime', r.delTime) +
    t('rgp:resTime', r.resTime) +
    t('rgp:resReason', r.resReason) +
    r.statements.map((s) => `<rgp:statement lang="en">${esc(s)}</rgp:statement>`).join('') +
    (r.other ? t('rgp:other', r.other) : '');
  return domainUpdate({ name, emptyChg: true, extension: `<rgp:update${xmlns('rgp')}><rgp:restore op="report"><rgp:report>${report}</rgp:report></rgp:restore></rgp:update>` }, clTRID);
}

// ─── contact ─────────────────────────────────────────────────────────────

const C = `<contact:%s${xmlns('contact')}>`;

export function contactCheck(ids: readonly string[], clTRID: string): string {
  return command(`<check>${open(C, 'check')}${each('contact:id', ids)}</contact:check></check>`, clTRID);
}

export interface PostalArgs {
  name?: string;
  org?: string | null;
  street?: readonly string[];
  city?: string;
  sp?: string | null;
  pc?: string | null;
  cc?: string;
}

function postalInfo(p: PostalArgs): string {
  const addr = p.city !== undefined && p.cc !== undefined ? `<contact:addr>${each('contact:street', p.street)}${t('contact:city', p.city)}${p.sp ? t('contact:sp', p.sp) : ''}${p.pc ? t('contact:pc', p.pc) : ''}${t('contact:cc', p.cc)}</contact:addr>` : '';
  return `<contact:postalInfo type="int">${p.name !== undefined ? t('contact:name', p.name) : ''}${p.org ? t('contact:org', p.org) : ''}${addr}</contact:postalInfo>`;
}

export interface ContactArgs {
  name: string;
  org?: string | null;
  street: readonly string[];
  city: string;
  sp?: string | null;
  pc?: string | null;
  cc: string;
  voice: string;
  fax?: string | null;
  email: string;
}

export function contactCreate(id: string, c: ContactArgs, authInfo: string, clTRID: string): string {
  return command(
    `<create>${open(C, 'create')}${t('contact:id', id)}${postalInfo(c)}${t('contact:voice', c.voice)}${c.fax ? t('contact:fax', c.fax) : ''}${t('contact:email', c.email)}${pw('contact', authInfo)}</contact:create></create>`,
    clTRID,
  );
}

export function contactInfo(id: string, clTRID: string, authInfo?: string): string {
  return command(`<info>${open(C, 'info')}${t('contact:id', id)}${authInfo ? pw('contact', authInfo) : ''}</contact:info></info>`, clTRID);
}

export interface ContactUpdateArgs {
  add?: readonly string[];
  rem?: readonly string[];
  chg?: { postal?: PostalArgs | null; voice?: string; fax?: string; email?: string; authInfo?: string };
}

export function contactUpdate(id: string, u: ContactUpdateArgs, clTRID: string): string {
  const status = (tag: 'add' | 'rem', list?: readonly string[]) => (list && list.length ? `<contact:${tag}>${list.map((s) => `<contact:status s="${esc(s)}"/>`).join('')}</contact:${tag}>` : '');
  const c = u.chg;
  const chgBody = c
    ? (c.postal ? postalInfo(c.postal) : '') +
      (c.voice !== undefined ? t('contact:voice', c.voice) : '') +
      (c.fax !== undefined ? (c.fax === '' ? '<contact:fax/>' : t('contact:fax', c.fax)) : '') +
      (c.email !== undefined ? t('contact:email', c.email) : '') +
      (c.authInfo !== undefined ? pw('contact', c.authInfo) : '')
    : '';
  return command(
    `<update>${open(C, 'update')}${t('contact:id', id)}${status('add', u.add)}${status('rem', u.rem)}${chgBody ? `<contact:chg>${chgBody}</contact:chg>` : ''}</contact:update></update>`,
    clTRID,
  );
}

export function contactDelete(id: string, clTRID: string): string {
  return command(`<delete>${open(C, 'delete')}${t('contact:id', id)}</contact:delete></delete>`, clTRID);
}

// ─── host ────────────────────────────────────────────────────────────────

const H = `<host:%s${xmlns('host')}>`;
const ipVersion = (ip: string) => (ip.includes(':') ? 'v6' : 'v4');
const addrEls = (addrs: readonly string[] = []) => addrs.map((ip) => `<host:addr ip="${ipVersion(ip)}">${esc(ip)}</host:addr>`).join('');

export function hostCheck(names: readonly string[], clTRID: string): string {
  return command(`<check>${open(H, 'check')}${each('host:name', names)}</host:check></check>`, clTRID);
}

export function hostCreate(name: string, addrs: readonly string[], clTRID: string): string {
  return command(`<create>${open(H, 'create')}${t('host:name', name)}${addrEls(addrs)}</host:create></create>`, clTRID);
}

export function hostInfo(name: string, clTRID: string): string {
  return command(`<info>${open(H, 'info')}${t('host:name', name)}</host:info></info>`, clTRID);
}

export interface HostUpdateArgs {
  add?: { addrs?: readonly string[]; statuses?: readonly string[] };
  rem?: { addrs?: readonly string[]; statuses?: readonly string[] };
  chg?: { name?: string };
}

export function hostUpdate(name: string, u: HostUpdateArgs, clTRID: string): string {
  const part = (tag: 'add' | 'rem', p?: { addrs?: readonly string[]; statuses?: readonly string[] }) => {
    const body = addrEls(p?.addrs) + (p?.statuses ?? []).map((s) => `<host:status s="${esc(s)}"/>`).join('');
    return body ? `<host:${tag}>${body}</host:${tag}>` : '';
  };
  const chg = u.chg?.name ? `<host:chg>${t('host:name', u.chg.name)}</host:chg>` : '';
  return command(`<update>${open(H, 'update')}${t('host:name', name)}${part('add', u.add)}${part('rem', u.rem)}${chg}</host:update></update>`, clTRID);
}

export function hostDelete(name: string, clTRID: string): string {
  return command(`<delete>${open(H, 'delete')}${t('host:name', name)}</host:delete></delete>`, clTRID);
}

// ─── poll ────────────────────────────────────────────────────────────────

export function poll(op: 'req' | 'ack', msgId: string | null, clTRID: string): string {
  return command(op === 'ack' ? `<poll op="ack" msgID="${esc(msgId ?? '')}"/>` : '<poll op="req"/>', clTRID);
}
