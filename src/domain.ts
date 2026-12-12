import * as build from './build.js';
import { invalid, isNixiEppError } from './errors.js';
import { pickMeta, ensureHosts } from './host.js';
import { generateAuthCode } from './ids.js';
import { NS } from './namespaces.js';
import { checkItems, dayOf, dsDataOf, feeCharged, feeCheckData, isoDate, resData, rgpStatusesOf, statusesOf, transferData, type Response } from './parse.js';
import { meta, type Runner } from './runner.js';
import type {
  AuthCodeResetResult,
  AuthCodeResult,
  ContactType,
  DomainActionResult,
  DomainCheckItem,
  DomainCheckResult,
  DomainContacts,
  DomainCreateInput,
  DomainCreateResult,
  DomainInfo,
  DomainRenewResult,
  DomainUpdate,
  FeeAgreement,
  FeeCheck,
  IsOursMatch,
  RestoreReport,
  RestoreResult,
  SetContactsInput,
  SetContactsResult,
  SetLockResult,
  SetNameserversResult,
  TransferResult,
} from './types.js';
import * as v from './validate.js';
import { child, children, textOf } from './xml.js';

/** Names per `domain:check` command; longer lists are sent in several commands. */
export const CHECK_BATCH = 5;
const LOCK = 'clientTransferProhibited';
const CONTACT_TYPES: readonly ContactType[] = ['admin', 'tech', 'billing'];

function contactList(value: unknown, field: string): Array<{ type: ContactType; id: string }> {
  if (!Array.isArray(value)) throw invalid(`${field} must be an array of { type, id }`);
  return value.map((c, i) => {
    const o = (c ?? {}) as { type?: unknown; id?: unknown };
    if (!CONTACT_TYPES.includes(o.type as ContactType)) throw invalid(`${field}[${i}].type must be admin, tech or billing`);
    return { type: o.type as ContactType, id: v.contactId(o.id, `${field}[${i}].id`) };
  });
}

function feeOption(fee: FeeAgreement | undefined) {
  return fee === undefined ? undefined : v.feeAgreement(fee);
}

export class DomainCommands {
  readonly #r: Runner;

  constructor(runner: Runner) {
    this.#r = runner;
  }

  /**
   * Is each name available? With `{ fee }`, also its price (fee-0.7). Results come in the order
   * asked; a name the registry did not answer is left out, since no answer is not "taken".
   */
  async check(names: string[], options: { fee?: FeeCheck } = {}): Promise<DomainCheckResult> {
    const list = v.list(names, 'names', v.domainName, { min: 1 });
    const f = options.fee;
    const fee = f
      ? {
          command: v.feeCommand(f.command),
          years: f.years === undefined ? 1 : v.years(f.years, 'fee.years'),
          ...(f.currency !== undefined ? { currency: v.currency(f.currency, 'fee.currency') } : {}),
        }
      : undefined;
    return this.#r.exclusive(async () => {
      if (fee) this.#r.needExtension(NS.fee, 'a fee check');
      const found = new Map<string, DomainCheckItem>();
      let last: Response | null = null;
      for (let i = 0; i < list.length; i += CHECK_BATCH) {
        const chunk = list.slice(i, i + CHECK_BATCH);
        const res = await this.#r.send('domain:check', (id) => build.domainCheck(chunk, id, fee));
        last = res;
        const fees = fee ? feeCheckData(res) : null;
        for (const item of checkItems(res, NS.domain, 'name')) {
          const name = item.key.toLowerCase();
          const price = fees?.get(name);
          found.set(name, { name, uname: v.toUnicode(name), available: item.available, reason: item.reason, ...(price ? { fee: price } : {}) });
        }
      }
      return { ...meta(last!), domains: list.flatMap((n) => found.get(n) ?? []) };
    });
  }

  /** Domain details. `authInfo` lets a non-sponsor read a domain it is about to transfer. */
  async info(name: string, options: { authInfo?: string; hosts?: 'all' | 'del' | 'sub' | 'none' } = {}): Promise<DomainInfo> {
    const n = v.domainName(name);
    const authInfo = options.authInfo === undefined ? undefined : v.authInfo(options.authInfo);
    if (options.hosts !== undefined && !['all', 'del', 'sub', 'none'].includes(options.hosts)) throw invalid('hosts must be all, del, sub or none');
    return this.#r.exclusive(() => this.#info(n, { authInfo, hosts: options.hosts }));
  }

  async #info(name: string, opts: { authInfo?: string; hosts?: string } = {}): Promise<DomainInfo> {
    const res = await this.#r.send('domain:info', (id) => build.domainInfo(name, id, opts));
    const d = resData(res, NS.domain, 'infData');
    if (!d) throw this.#r.fault('domain:info answered without domain:infData');
    const contacts: DomainContacts = {};
    const contactList: Array<{ type: ContactType; id: string }> = [];
    for (const c of children(d, NS.domain, 'contact')) {
      const type = c.attrs.type as ContactType;
      const id = c.text.trim();
      if (!CONTACT_TYPES.includes(type) || !id) continue;
      contactList.push({ type, id });
      contacts[type] ??= id;
    }
    const ns = child(d, NS.domain, 'ns');
    const nameservers = [
      ...children(ns, NS.domain, 'hostObj').map((h) => h.text.trim().toLowerCase()),
      ...children(ns, NS.domain, 'hostAttr').map((h) => (textOf(h, NS.domain, 'hostName') ?? '').toLowerCase()),
    ].filter(Boolean);
    const iso = (k: string) => isoDate(textOf(d, NS.domain, k));
    const crDate = iso('crDate');
    const upDate = iso('upDate');
    const exDate = iso('exDate');
    const trDate = iso('trDate');
    const clID = textOf(d, NS.domain, 'clID');
    const infoName = (textOf(d, NS.domain, 'name') ?? name).toLowerCase();
    const idn = child(res.extension, NS.idn, 'data');
    return {
      ...meta(res),
      name: infoName,
      // From the A-label, never from the registry's <idn:uname>: OT&E echoes U-labels garbled.
      uname: v.toUnicode(infoName),
      idnTable: textOf(idn, NS.idn, 'table'),
      roid: textOf(d, NS.domain, 'roid'),
      statuses: statusesOf(d, NS.domain),
      rgpStatuses: rgpStatusesOf(res),
      registrant: textOf(d, NS.domain, 'registrant'),
      contacts,
      contactList,
      nameservers,
      hosts: children(d, NS.domain, 'host').map((h) => h.text.trim().toLowerCase()),
      clID,
      sponsored: clID !== null && clID.toLowerCase() === this.#r.clientId.toLowerCase(),
      crID: textOf(d, NS.domain, 'crID'),
      upID: textOf(d, NS.domain, 'upID'),
      crDate,
      upDate,
      exDate,
      trDate,
      date: { crDate: dayOf(crDate), upDate: dayOf(upDate), exDate: dayOf(exDate), trDate: dayOf(trDate) },
      authInfo: textOf(child(d, NS.domain, 'authInfo'), NS.domain, 'pw'),
      dsData: dsDataOf(res),
    };
  }

  /**
   * Is this name held by this registrar, and (when given) with this registrant and created at or
   * after this moment? For the retry of a create whose answer was lost (a timeout): the retry
   * answers 2302 "object exists" either because the first create landed or because someone else
   * holds the name, and only this tells them apart. A name that does not exist, or that another
   * registrar holds, is false.
   */
  async isOurs(name: string, match: IsOursMatch = {}): Promise<boolean> {
    const n = v.domainName(name);
    if (!match || typeof match !== 'object') throw invalid('match must be an object { registrant, createdAfter }');
    const registrant = match.registrant === undefined ? undefined : v.contactId(match.registrant, 'registrant');
    const after = match.createdAfter === undefined ? undefined : Date.parse(v.dateTime(match.createdAfter, 'createdAfter'));
    return this.#r.exclusive(async () => {
      let info: DomainInfo;
      try {
        info = await this.#info(n);
      } catch (err) {
        // 2303: no such domain; 2201: a registry that refuses info to a non-sponsor.
        if (isNixiEppError(err) && err.kind === 'command' && (err.eppCode === 2303 || err.eppCode === 2201)) return false;
        throw err;
      }
      if (!info.sponsored) return false;
      if (registrant !== undefined && info.registrant?.toLowerCase() !== registrant.toLowerCase()) return false;
      if (after !== undefined && (info.crDate === null || Date.parse(info.crDate) < after)) return false;
      return true;
    });
  }

  /** Register a domain. The name servers must exist as host objects (see `host.ensure`). */
  async create(input: DomainCreateInput): Promise<DomainCreateResult> {
    if (!input || typeof input !== 'object') throw invalid('create takes an object { name, years, registrant, contacts, … }');
    const name = v.domainName(input.name);
    const years = input.years === undefined ? 1 : v.years(input.years);
    const registrant = v.contactId(input.registrant, 'registrant');
    if (!input.contacts || typeof input.contacts !== 'object') throw invalid('contacts must be an object { admin, tech, billing }');
    const contacts: DomainContacts = {};
    for (const type of CONTACT_TYPES) if (input.contacts[type] !== undefined) contacts[type] = v.contactId(input.contacts[type], `contacts.${type}`);
    const nameservers = input.nameservers === undefined ? [] : v.nameservers(input.nameservers);
    const authInfo = input.authInfo === undefined ? generateAuthCode() : v.authInfo(input.authInfo);
    const dsData = input.dsData === undefined ? [] : v.dsData(input.dsData);
    const fee = feeOption(input.fee);
    let idn: { table: string; uname: string } | undefined;
    if (input.idnTable !== undefined) {
      // idn-1.0 (guide §5.3): the table and the U-label, sent only when a table is given. OT&E
      // refused table "hi" for .in (2004 "idn table hin_deva invalid for this tld", 12 Dec 2026),
      // so the library leaves the choice to the caller and the registry.
      if (!v.isIdn(name)) throw invalid('idnTable is only for an internationalised name');
      idn = { table: v.idnTable(input.idnTable), uname: v.toUnicode(name) };
    }
    return this.#r.exclusive(async () => {
      if (idn) this.#r.needExtension(NS.idn, 'an internationalised name');
      if (dsData.length) this.#r.needExtension(NS.secDNS, 'DS records');
      if (fee) this.#r.needExtension(NS.fee, 'a fee');
      const res = await this.#r.send('domain:create', (id) => build.domainCreate({ name, years, nameservers, registrant, contacts, authInfo, dsData, fee, idn }, id));
      const d = resData(res, NS.domain, 'creData');
      const crDate = isoDate(textOf(d, NS.domain, 'crDate'));
      const exDate = isoDate(textOf(d, NS.domain, 'exDate'));
      return {
        ...meta(res),
        name: (textOf(d, NS.domain, 'name') ?? name).toLowerCase(),
        uname: v.toUnicode((textOf(d, NS.domain, 'name') ?? name).toLowerCase()),
        crDate,
        exDate,
        date: { crDate: dayOf(crDate), exDate: dayOf(exDate) },
        authInfo,
        pending: res.code === 1001,
        fee: feeCharged(res, 'creData'),
      };
    });
  }

  /**
   * Renew for `years`. `curExpDate` is the current expiry day (`info.date.exDate`): the registry
   * refuses a renew whose date is stale, so a repeated call can never renew twice.
   */
  async renew(name: string, curExpDate: string | Date, years: number, options: { fee?: FeeAgreement } = {}): Promise<DomainRenewResult> {
    const n = v.domainName(name);
    const cur = v.calendarDate(curExpDate, 'curExpDate');
    const y = v.years(years);
    const fee = feeOption(options.fee);
    return this.#r.exclusive(async () => {
      if (fee) this.#r.needExtension(NS.fee, 'a fee');
      const res = await this.#r.send('domain:renew', (id) => build.domainRenew({ name: n, curExpDate: cur, years: y, fee }, id));
      const exDate = isoDate(textOf(resData(res, NS.domain, 'renData'), NS.domain, 'exDate'));
      return { ...meta(res), name: n, uname: v.toUnicode(n), exDate, date: { exDate: dayOf(exDate) }, pending: res.code === 1001, fee: feeCharged(res, 'renData') };
    });
  }

  /** Add or remove name servers, contacts, statuses and DS records; change registrant or auth code. */
  async update(name: string, changes: DomainUpdate): Promise<DomainActionResult> {
    const n = v.domainName(name);
    if (!changes || typeof changes !== 'object') throw invalid('changes must be an object { add, rem, chg }');
    const part = (p: DomainUpdate['add'] | DomainUpdate['rem'], field: 'add' | 'rem') => {
      if (p === undefined) return undefined;
      if (!p || typeof p !== 'object') throw invalid(`${field} must be an object`);
      return {
        nameservers: p.nameservers === undefined ? [] : v.nameservers(p.nameservers, `${field}.nameservers`),
        contacts: p.contacts === undefined ? [] : contactList(p.contacts, `${field}.contacts`),
        statuses: p.statuses === undefined ? [] : v.statuses(p.statuses, v.DOMAIN_CLIENT_STATUSES, `${field}.statuses`),
      };
    };
    const add = part(changes.add, 'add');
    const rem = part(changes.rem, 'rem');
    const chg = changes.chg
      ? {
          ...(changes.chg.registrant !== undefined ? { registrant: v.contactId(changes.chg.registrant, 'chg.registrant') } : {}),
          ...(changes.chg.authInfo !== undefined ? { authInfo: v.authInfo(changes.chg.authInfo, 'chg.authInfo') } : {}),
        }
      : undefined;
    const dsAdd = changes.add?.dsData === undefined ? [] : v.dsData(changes.add.dsData, 'add.dsData');
    const dsRem = changes.rem?.dsData === undefined ? undefined : changes.rem.dsData === 'all' ? ('all' as const) : v.dsData(changes.rem.dsData, 'rem.dsData');
    const any = (p?: { nameservers: string[]; contacts: unknown[]; statuses: string[] }) => !!p && (p.nameservers.length || p.contacts.length || p.statuses.length);
    if (!any(add) && !any(rem) && !chg?.registrant && !chg?.authInfo && !dsAdd.length && !dsRem) throw invalid('nothing to update: give add, rem or chg');
    const secDNS = dsAdd.length || dsRem ? { add: dsAdd, rem: dsRem } : undefined;
    return this.#r.exclusive(async () => {
      if (secDNS) this.#r.needExtension(NS.secDNS, 'DS records');
      const res = await this.#r.send('domain:update', (id) => build.domainUpdate({ name: n, add, rem, chg, secDNS }, id));
      return { ...meta(res), name: n, uname: v.toUnicode(n), pending: res.code === 1001 };
    });
  }

  async delete(name: string): Promise<DomainActionResult> {
    const n = v.domainName(name);
    return this.#r.exclusive(async () => {
      const res = await this.#r.send('domain:delete', (id) => build.domainDelete(n, id));
      return { ...meta(res), name: n, uname: v.toUnicode(n), pending: res.code === 1001 };
    });
  }

  async #transfer(op: build.TransferOp, name: string, authInfo?: string, years?: number, fee?: { amount: string; currency?: string }): Promise<TransferResult> {
    return this.#r.exclusive(async () => {
      if (fee) this.#r.needExtension(NS.fee, 'a fee');
      const res = await this.#r.send(`domain:transfer:${op}`, (id) => build.domainTransfer({ op, name, authInfo, years, fee }, id));
      const data = transferData(resData(res, NS.domain, 'trnData'));
      return { ...meta(res), ...data, name: data.name || name, uname: v.toUnicode(data.name || name), pending: res.code === 1001 || data.trStatus === 'pending', fee: feeCharged(res, 'trnData') };
    });
  }

  /** Ask to move a domain to this registrar. `authInfo` is the code from the current registrar. */
  async transferRequest(name: string, options: { authInfo: string; years?: number; fee?: FeeAgreement }): Promise<TransferResult> {
    const n = v.domainName(name);
    if (!options || typeof options !== 'object') throw invalid('transferRequest needs { authInfo }');
    const authInfo = v.authInfo(options.authInfo);
    const years = options.years === undefined ? undefined : v.years(options.years);
    return this.#transfer('request', n, authInfo, years, feeOption(options.fee));
  }

  async transferQuery(name: string, options: { authInfo?: string } = {}): Promise<TransferResult> {
    const n = v.domainName(name);
    const authInfo = options.authInfo === undefined ? undefined : v.authInfo(options.authInfo);
    return this.#transfer('query', n, authInfo);
  }

  /** As the losing registrar: let the transfer go ahead. */
  async transferApprove(name: string): Promise<TransferResult> {
    return this.#transfer('approve', v.domainName(name));
  }

  /** As the losing registrar: refuse the transfer. */
  async transferReject(name: string): Promise<TransferResult> {
    return this.#transfer('reject', v.domainName(name));
  }

  /** As the gaining registrar: withdraw the request. */
  async transferCancel(name: string): Promise<TransferResult> {
    return this.#transfer('cancel', v.domainName(name));
  }

  /** RGP restore request (RFC 3915) for a domain in redemptionPeriod. */
  async restore(name: string, options: { fee?: FeeAgreement } = {}): Promise<RestoreResult> {
    const n = v.domainName(name);
    const fee = feeOption(options.fee);
    return this.#r.exclusive(async () => {
      this.#r.needExtension(NS.rgp, 'a restore');
      if (fee) this.#r.needExtension(NS.fee, 'a fee');
      const res = await this.#r.send('domain:restore', (id) => build.domainRestore(n, id, fee));
      return { ...meta(res), name: n, uname: v.toUnicode(n), rgpStatuses: rgpStatusesOf(res), pending: res.code === 1001 || rgpStatusesOf(res).includes('pendingRestore'), fee: feeCharged(res, 'updData') };
    });
  }

  /** RGP restore report (RFC 3915), sent after `restore()` while the domain is pendingRestore. */
  async restoreReport(name: string, report: RestoreReport): Promise<DomainActionResult> {
    const n = v.domainName(name);
    const r = v.restoreReport(report);
    return this.#r.exclusive(async () => {
      this.#r.needExtension(NS.rgp, 'a restore report');
      const res = await this.#r.send('domain:restore:report', (id) => build.domainRestoreReport(n, r, id));
      return { ...meta(res), name: n, uname: v.toUnicode(n), pending: res.code === 1001 };
    });
  }

  // ─── helpers (several commands, one session) ───────────────────────────

  /**
   * Set the name servers to exactly this list: creates missing host objects, then one update
   * that adds and removes what differs. Nothing is sent after the info when the list is equal.
   */
  async setNameservers(name: string, nameservers: string[]): Promise<SetNameserversResult> {
    const n = v.domainName(name);
    const wanted = v.nameservers(nameservers);
    if (!wanted.length) throw invalid('nameservers needs at least 1 entry');
    return this.#r.exclusive(async () => {
      const info = await this.#info(n);
      const added = wanted.filter((h) => !info.nameservers.includes(h));
      const removed = info.nameservers.filter((h) => !wanted.includes(h));
      if (!added.length && !removed.length) return { ...pickMeta(info), name: n, uname: v.toUnicode(n), added, removed, hostsCreated: [] };
      const hosts = await ensureHosts(this.#r, added);
      const res = await this.#r.send('domain:update', (id) => build.domainUpdate({ name: n, add: { nameservers: added }, rem: { nameservers: removed } }, id));
      return { ...meta(res), name: n, uname: v.toUnicode(n), added, removed, hostsCreated: hosts.created };
    });
  }

  /** Transfer lock (clientTransferProhibited) on or off. `changed` is false when it already was. */
  async setLock(name: string, locked: boolean): Promise<SetLockResult> {
    const n = v.domainName(name);
    if (typeof locked !== 'boolean') throw invalid('locked must be true or false');
    return this.#r.exclusive(async () => {
      const info = await this.#info(n);
      if (info.statuses.includes(LOCK) === locked) return { ...pickMeta(info), name: n, uname: v.toUnicode(n), locked, changed: false };
      const res = await this.#r.send('domain:update', (id) => build.domainUpdate(locked ? { name: n, add: { statuses: [LOCK] } } : { name: n, rem: { statuses: [LOCK] } }, id));
      return { ...meta(res), name: n, uname: v.toUnicode(n), locked, changed: true };
    });
  }

  /**
   * Give each role exactly these contacts (one id, or a list), in one update for what differs:
   * every other contact of that role is removed. Roles left out stay as they are.
   */
  async setContacts(name: string, roles: SetContactsInput): Promise<SetContactsResult> {
    const n = v.domainName(name);
    if (!roles || typeof roles !== 'object') throw invalid('roles must be an object { registrant, admin, tech, billing }');
    const registrant = roles.registrant === undefined ? undefined : v.contactId(roles.registrant, 'registrant');
    const want: Partial<Record<ContactType, string[]>> = {};
    for (const type of CONTACT_TYPES) {
      const given = roles[type];
      if (given === undefined) continue;
      const ids = (Array.isArray(given) ? given : [given]).map((id, i) => v.contactId(id, Array.isArray(given) ? `${type}[${i}]` : type));
      if (!ids.length) throw invalid(`${type} needs at least 1 contact id`);
      const seen = new Set<string>();
      for (const id of ids) {
        if (seen.has(id.toLowerCase())) throw invalid(`${type} lists ${id} twice`);
        seen.add(id.toLowerCase());
      }
      want[type] = ids;
    }
    if (registrant === undefined && !Object.keys(want).length) throw invalid('give at least one of registrant, admin, tech, billing');
    return this.#r.exclusive(async () => {
      const info = await this.#info(n);
      const changed: string[] = [];
      const add: Array<{ type: ContactType; id: string }> = [];
      const rem: Array<{ type: ContactType; id: string }> = [];
      const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
      const chgRegistrant = registrant !== undefined && (info.registrant === null || !same(registrant, info.registrant)) ? registrant : undefined;
      if (chgRegistrant) changed.push('registrant');
      for (const type of CONTACT_TYPES) {
        const ids = want[type];
        if (ids === undefined) continue;
        const current = info.contactList.filter((c) => c.type === type).map((c) => c.id);
        const removing = current.filter((id) => !ids.some((w) => same(w, id)));
        const adding = ids.filter((id) => !current.some((c) => same(c, id)));
        if (!removing.length && !adding.length) continue;
        rem.push(...removing.map((id) => ({ type, id })));
        add.push(...adding.map((id) => ({ type, id })));
        changed.push(type);
      }
      if (!changed.length) return { ...pickMeta(info), name: n, uname: v.toUnicode(n), changed };
      const res = await this.#r.send('domain:update', (id) =>
        build.domainUpdate({ name: n, add: { contacts: add }, rem: { contacts: rem }, chg: chgRegistrant ? { registrant: chgRegistrant } : undefined }, id),
      );
      return { ...meta(res), name: n, uname: v.toUnicode(n), changed };
    });
  }

  /** The auth code, as the registry returns it to the sponsor (null when it returns none). */
  async getAuthCode(name: string): Promise<AuthCodeResult> {
    const n = v.domainName(name);
    return this.#r.exclusive(async () => {
      const info = await this.#info(n);
      return { ...pickMeta(info), name: n, uname: v.toUnicode(n), authInfo: info.sponsored ? info.authInfo : null, sponsored: info.sponsored };
    });
  }

  /** Set a new auth code: the one given, or a new one from `generateAuthCode()`. */
  async resetAuthCode(name: string, authInfo?: string): Promise<AuthCodeResetResult> {
    const n = v.domainName(name);
    const code = authInfo === undefined ? generateAuthCode() : v.authInfo(authInfo);
    return this.#r.exclusive(async () => {
      const res = await this.#r.send('domain:update', (id) => build.domainUpdate({ name: n, chg: { authInfo: code } }, id));
      return { ...meta(res), name: n, uname: v.toUnicode(n), authInfo: code };
    });
  }
}

