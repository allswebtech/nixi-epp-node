import * as build from './build.js';
import { NixiEppError, invalid } from './errors.js';
import { generateAuthCode, generateContactId } from './ids.js';
import { NS } from './namespaces.js';
import { checkItems, dayOf, isoDate, resData, statusesOf } from './parse.js';
import { meta, type Runner } from './runner.js';
import type { ContactActionResult, ContactCheckResult, ContactCreateInput, ContactCreateResult, ContactInfo, ContactUpdate } from './types.js';
import * as v from './validate.js';
import { child, children, textOf } from './xml.js';

/** Tries for a free generated id before giving up (a collision is rare). */
const ID_ATTEMPTS = 3;

export class ContactCommands {
  readonly #r: Runner;

  constructor(runner: Runner) {
    this.#r = runner;
  }

  async check(ids: string[]): Promise<ContactCheckResult> {
    const list = v.list(ids, 'ids', v.contactId, { min: 1 });
    return this.#r.exclusive(async () => {
      const res = await this.#r.send('contact:check', (id) => build.contactCheck(list, id));
      return { ...meta(res), contacts: checkItems(res, NS.contact, 'id').map((c) => ({ id: c.key, available: c.available, reason: c.reason })) };
    });
  }

  async info(id: string, options: { authInfo?: string } = {}): Promise<ContactInfo> {
    const cid = v.contactId(id);
    const authInfo = options.authInfo === undefined ? undefined : v.authInfo(options.authInfo);
    return this.#r.exclusive(async () => {
      const res = await this.#r.send('contact:info', (t) => build.contactInfo(cid, t, authInfo));
      const d = resData(res, NS.contact, 'infData');
      if (!d) throw this.#r.fault('contact:info answered without contact:infData');
      const postal = children(d, NS.contact, 'postalInfo');
      const pi = postal.find((p) => p.attrs.type === 'int') ?? postal[0] ?? null;
      const addr = child(pi, NS.contact, 'addr');
      const iso = (k: string) => isoDate(textOf(d, NS.contact, k));
      const crDate = iso('crDate');
      const upDate = iso('upDate');
      const trDate = iso('trDate');
      return {
        ...meta(res),
        id: textOf(d, NS.contact, 'id') ?? cid,
        roid: textOf(d, NS.contact, 'roid'),
        statuses: statusesOf(d, NS.contact),
        name: textOf(pi, NS.contact, 'name'),
        org: textOf(pi, NS.contact, 'org'),
        street: children(addr, NS.contact, 'street')
          .map((s) => s.text.trim())
          .filter(Boolean),
        city: textOf(addr, NS.contact, 'city'),
        sp: textOf(addr, NS.contact, 'sp'),
        pc: textOf(addr, NS.contact, 'pc'),
        cc: textOf(addr, NS.contact, 'cc'),
        voice: textOf(d, NS.contact, 'voice'),
        fax: textOf(d, NS.contact, 'fax'),
        email: textOf(d, NS.contact, 'email'),
        clID: textOf(d, NS.contact, 'clID'),
        crID: textOf(d, NS.contact, 'crID'),
        upID: textOf(d, NS.contact, 'upID'),
        crDate,
        upDate,
        trDate,
        date: { crDate: dayOf(crDate), upDate: dayOf(upDate), trDate: dayOf(trDate) },
        authInfo: textOf(child(d, NS.contact, 'authInfo'), NS.contact, 'pw'),
      };
    });
  }

  /**
   * Create a contact. Without `id`, one is generated from the client's `contactIdPrefix`
   * (and another is drawn if the registry says it exists). Postal fields must be ASCII.
   */
  async create(input: ContactCreateInput): Promise<ContactCreateResult> {
    const data = v.contactData(input);
    const fixed = input.id === undefined ? null : v.contactId(input.id);
    const authInfo = input.authInfo === undefined ? generateAuthCode() : v.authInfo(input.authInfo);
    return this.#r.exclusive(async () => {
      for (let attempt = 1; ; attempt++) {
        const id = fixed ?? generateContactId(this.#r.contactIdPrefix);
        try {
          const res = await this.#r.send('contact:create', (t) => build.contactCreate(id, data, authInfo, t));
          const crDate = isoDate(textOf(resData(res, NS.contact, 'creData'), NS.contact, 'crDate'));
          return { ...meta(res), id: textOf(resData(res, NS.contact, 'creData'), NS.contact, 'id') ?? id, crDate, date: { crDate: dayOf(crDate) }, authInfo };
        } catch (err) {
          if (fixed !== null || attempt >= ID_ATTEMPTS || !(err instanceof NixiEppError) || err.eppCode !== 2302) throw err;
        }
      }
    });
  }

  /** Add or remove statuses; change any of the contact fields (only those given). */
  async update(id: string, changes: ContactUpdate): Promise<ContactActionResult> {
    const cid = v.contactId(id);
    if (!changes || typeof changes !== 'object') throw invalid('changes must be an object { add, rem, chg }');
    const add = changes.add?.statuses === undefined ? [] : v.statuses(changes.add.statuses, v.CONTACT_CLIENT_STATUSES, 'add.statuses');
    const rem = changes.rem?.statuses === undefined ? [] : v.statuses(changes.rem.statuses, v.CONTACT_CLIENT_STATUSES, 'rem.statuses');
    let chg: build.ContactUpdateArgs['chg'];
    if (changes.chg !== undefined) {
      const c = v.contactChange(changes.chg);
      chg = { postal: c.postal, voice: c.voice, fax: c.fax, email: c.email, authInfo: changes.chg.authInfo === undefined ? undefined : v.authInfo(changes.chg.authInfo, 'chg.authInfo') };
    }
    const hasChg = !!chg && (chg.postal || chg.voice !== undefined || chg.fax !== undefined || chg.email !== undefined || chg.authInfo !== undefined);
    if (!add.length && !rem.length && !hasChg) throw invalid('nothing to update: give add, rem or chg');
    return this.#r.exclusive(async () => {
      const res = await this.#r.send('contact:update', (t) => build.contactUpdate(cid, { add, rem, chg: hasChg ? chg : undefined }, t));
      return { ...meta(res), id: cid };
    });
  }

  async delete(id: string): Promise<ContactActionResult> {
    const cid = v.contactId(id);
    return this.#r.exclusive(async () => ({ ...meta(await this.#r.send('contact:delete', (t) => build.contactDelete(cid, t))), id: cid }));
  }
}
