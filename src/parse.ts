/** Registry answers → plain objects. Lookups go by namespace URI, never by prefix. */
import { NS } from './namespaces.js';
import type { DsData, FeeCharged, FeeInfo, FeeItem, Greeting } from './types.js';
import { toUnicode } from './validate.js';
import { XmlError, child, children, deepText, descendants, parseXml, textOf, type XmlElement } from './xml.js';

export class ProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProtocolError';
  }
}

export interface ResultEntry {
  code: number;
  message: string;
  /** `<value>` and `<extValue><reason>` texts. */
  reasons: string[];
}

export interface Response {
  code: number;
  message: string;
  results: ResultEntry[];
  clTRID: string | null;
  svTRID: string | null;
  msgQ: { count: number; id: string | null; qDate: string | null; message: string | null } | null;
  resData: XmlElement | null;
  extension: XmlElement | null;
}

function root(xml: string): XmlElement {
  let el: XmlElement;
  try {
    el = parseXml(xml);
  } catch (err) {
    throw new ProtocolError(`the registry sent XML that cannot be read: ${err instanceof XmlError ? err.message : String(err)}`);
  }
  if (el.ns !== NS.epp || el.name !== 'epp') throw new ProtocolError(`expected an <epp> element in ${NS.epp}, got <${el.name}>`);
  return el;
}

/** ISO 8601 UTC, or null. */
export function isoDate(value: string | null): string | null {
  if (!value) return null;
  const t = Date.parse(value);
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}

export function dayOf(iso: string | null): string | null {
  return iso ? iso.slice(0, 10) : null;
}

export function parseGreeting(xml: string): Greeting {
  const greeting = child(root(xml), NS.epp, 'greeting');
  if (!greeting) throw new ProtocolError('expected the server greeting');
  const menu = child(greeting, NS.epp, 'svcMenu');
  const svDate = textOf(greeting, NS.epp, 'svDate');
  return {
    serverId: textOf(greeting, NS.epp, 'svID') ?? '',
    serverDate: isoDate(svDate) ?? svDate ?? '',
    objURIs: children(menu, NS.epp, 'objURI').map((e) => e.text.trim()),
    extURIs: children(child(menu, NS.epp, 'svcExtension'), NS.epp, 'extURI').map((e) => e.text.trim()),
  };
}

/** A secret-holding `<value>` the registry echoes is never quoted. */
function holdsSecret(el: XmlElement): boolean {
  if (el.name === 'pw' || el.name === 'newPW' || el.name === 'authInfo') return true;
  return el.children.some(holdsSecret);
}

export function parseResponse(xml: string): Response {
  const response = child(root(xml), NS.epp, 'response');
  if (!response) throw new ProtocolError('expected an EPP <response>');
  const results: ResultEntry[] = children(response, NS.epp, 'result').map((r) => {
    const code = Number(r.attrs.code);
    if (!Number.isInteger(code) || code < 1000 || code > 2999) throw new ProtocolError(`invalid result code "${String(r.attrs.code).slice(0, 10)}"`);
    const reasons: string[] = [];
    for (const v of children(r, NS.epp, 'value')) if (!holdsSecret(v)) reasons.push(deepText(v));
    for (const ev of children(r, NS.epp, 'extValue')) {
      const value = child(ev, NS.epp, 'value');
      const reason = textOf(ev, NS.epp, 'reason');
      if (reason) reasons.push(reason);
      else if (value && !holdsSecret(value)) reasons.push(deepText(value));
    }
    return { code, message: (textOf(r, NS.epp, 'msg') ?? '').replace(/\s+/g, ' '), reasons: reasons.filter(Boolean) };
  });
  if (!results.length) throw new ProtocolError('the response has no result');
  const trID = child(response, NS.epp, 'trID');
  const q = child(response, NS.epp, 'msgQ');
  return {
    code: results[0]!.code,
    message: results[0]!.message,
    results,
    clTRID: textOf(trID, NS.epp, 'clTRID'),
    svTRID: textOf(trID, NS.epp, 'svTRID'),
    msgQ: q
      ? {
          count: Number.parseInt(q.attrs.count ?? '0', 10) || 0,
          id: q.attrs.id ?? null,
          qDate: isoDate(textOf(q, NS.epp, 'qDate')),
          message: textOf(q, NS.epp, 'msg'),
        }
      : null,
    resData: child(response, NS.epp, 'resData'),
    extension: child(response, NS.epp, 'extension'),
  };
}

const truthy = (v: string | undefined) => v === '1' || v === 'true';

export function resData(res: Response, ns: string, name: string): XmlElement | null {
  return child(res.resData, ns, name);
}

export function ext(res: Response, ns: string, name: string): XmlElement | null {
  return child(res.extension, ns, name);
}

export function checkItems(res: Response, ns: string, key: 'name' | 'id'): Array<{ key: string; available: boolean; reason: string | null }> {
  return children(resData(res, ns, 'chkData'), ns, 'cd').map((cd) => {
    const el = child(cd, ns, key);
    return { key: (el?.text ?? '').trim(), available: truthy(el?.attrs.avail), reason: textOf(cd, ns, 'reason') };
  });
}

export function statusesOf(el: XmlElement | null, ns: string): string[] {
  return children(el, ns, 'status')
    .map((s) => s.attrs.s ?? '')
    .filter(Boolean);
}

export function dsDataOf(res: Response): DsData[] {
  return children(ext(res, NS.secDNS, 'infData'), NS.secDNS, 'dsData').map((d) => ({
    keyTag: Number(textOf(d, NS.secDNS, 'keyTag')),
    alg: Number(textOf(d, NS.secDNS, 'alg')),
    digestType: Number(textOf(d, NS.secDNS, 'digestType')),
    digest: (textOf(d, NS.secDNS, 'digest') ?? '').toUpperCase(),
  }));
}

export function rgpStatusesOf(res: Response): string[] {
  return descendants(res.extension, NS.rgp, 'rgpStatus')
    .map((s) => s.attrs.s ?? '')
    .filter(Boolean);
}

/** Exact decimal sum of strings such as "2000", "12.50". */
export function addDecimals(values: readonly string[]): string {
  let scale = 0;
  for (const v of values) scale = Math.max(scale, (v.split('.')[1] ?? '').length);
  let sum = 0n;
  for (const v of values) {
    const neg = v.startsWith('-');
    const [int = '0', frac = ''] = v.replace(/^[-+]/, '').split('.');
    const n = BigInt(int + frac.padEnd(scale, '0'));
    sum += neg ? -n : n;
  }
  const neg = sum < 0n;
  const digits = (neg ? -sum : sum).toString().padStart(scale + 1, '0');
  const out = scale ? `${digits.slice(0, -scale)}.${digits.slice(-scale)}` : digits;
  return neg ? `-${out}` : out;
}

function feeItems(el: XmlElement | null): FeeItem[] {
  return children(el, NS.fee, 'fee').map((f) => ({
    amount: f.text.trim(),
    description: f.attrs.description ?? null,
    refundable: f.attrs.refundable === undefined ? null : truthy(f.attrs.refundable),
    gracePeriod: f.attrs['grace-period'] ?? null,
    applied: f.attrs.applied ?? null,
  }));
}

const DECIMAL = /^-?\d+(\.\d+)?$/;

function total(fees: FeeItem[], credits: XmlElement[]): string {
  const values = [...fees.map((f) => f.amount), ...credits.map((c) => c.text.trim())].filter((v) => DECIMAL.test(v));
  return addDecimals(values.length ? values : ['0']);
}

/** fee:chkData → price per name (lower case). */
export function feeCheckData(res: Response): Map<string, FeeInfo> {
  const out = new Map<string, FeeInfo>();
  for (const cd of children(ext(res, NS.fee, 'chkData'), NS.fee, 'cd')) {
    const name = (textOf(cd, NS.fee, 'name') ?? '').toLowerCase();
    if (!name) continue;
    const fees = feeItems(cd);
    const periodText = textOf(cd, NS.fee, 'period');
    out.set(name, {
      currency: textOf(cd, NS.fee, 'currency') ?? '',
      command: textOf(cd, NS.fee, 'command') ?? '',
      years: periodText ? Number(periodText) : null,
      fees,
      total: total(fees, children(cd, NS.fee, 'credit')),
      class: textOf(cd, NS.fee, 'class'),
    });
  }
  return out;
}

/** fee:creData / renData / trnData / updData → what was charged. */
export function feeCharged(res: Response, name: 'creData' | 'renData' | 'trnData' | 'updData'): FeeCharged | null {
  const el = ext(res, NS.fee, name);
  if (!el) return null;
  const fees = feeItems(el);
  return { currency: textOf(el, NS.fee, 'currency') ?? '', fees, total: total(fees, children(el, NS.fee, 'credit')) };
}

export function transferData(el: XmlElement | null) {
  const iso = (k: string) => isoDate(textOf(el, NS.domain, k));
  const reDate = iso('reDate');
  const acDate = iso('acDate');
  const exDate = iso('exDate');
  const name = (textOf(el, NS.domain, 'name') ?? '').toLowerCase();
  return {
    name,
    uname: toUnicode(name),
    trStatus: textOf(el, NS.domain, 'trStatus'),
    reID: textOf(el, NS.domain, 'reID'),
    reDate,
    acID: textOf(el, NS.domain, 'acID'),
    acDate,
    exDate,
    date: { reDate: dayOf(reDate), acDate: dayOf(acDate), exDate: dayOf(exDate) },
  };
}
