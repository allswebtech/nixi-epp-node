import * as build from './build.js';
import { NixiEppError, invalid } from './errors.js';
import { NS } from './namespaces.js';
import { checkItems, dayOf, isoDate, resData, statusesOf } from './parse.js';
import { meta, type Runner } from './runner.js';
import type { HostActionResult, HostCheckResult, HostCreateResult, HostEnsureResult, HostInfo, HostUpdate, ResultMeta, SetAddressesResult } from './types.js';
import * as v from './validate.js';
import { children, textOf } from './xml.js';

/** A host inside .in or .भारत needs its addresses at the registry ("requires glue", 2308, measured on OT&E). */
function needsGlue(names: string[]): string {
  const many = names.length > 1;
  return `${names.join(', ')} ${many ? 'are' : 'is'} inside a zone of the .IN Registry, so the registry needs ${many ? 'their' : 'its'} addresses (glue): create ${many ? 'each' : 'it'} first with host.create(name, [addresses])`;
}

/**
 * Create the host objects the registry does not know yet (without addresses). A missing host
 * inside .in or .भारत cannot be created that way, so it is refused before any create is sent.
 * Inside `exclusive`.
 */
export async function ensureHosts(r: Runner, names: readonly string[]): Promise<{ created: string[]; existing: string[]; last: ResultMeta | null }> {
  if (!names.length) return { created: [], existing: [], last: null };
  const res = await r.send('host:check', (id) => build.hostCheck(names, id));
  let last = meta(res);
  const created: string[] = [];
  const existing: string[] = [];
  const answered = new Map(checkItems(res, NS.host, 'name').map((h) => [h.key.toLowerCase(), h.available]));
  const missingInZone = names.filter((n) => answered.get(n) !== false && v.isInZone(n));
  if (missingInZone.length) throw invalid(needsGlue(missingInZone));
  for (const name of names) {
    const available = answered.get(name);
    if (available === false) {
      existing.push(name);
      continue;
    }
    try {
      last = meta(await r.send('host:create', (id) => build.hostCreate(name, [], id)));
      created.push(name);
    } catch (err) {
      if (!(err instanceof NixiEppError) || err.eppCode !== 2302) throw err;
      // "Object exists": the check did not answer for it, or another worker (or registrar)
      // created it between the check and this create. Read it: once it exists, it is used just
      // as when the check answers "taken".
      try {
        last = meta(await r.send('host:info', (id) => build.hostInfo(name, id)));
      } catch (infoErr) {
        throw infoErr instanceof NixiEppError && infoErr.kind === 'command' ? err : infoErr;
      }
      existing.push(name);
    }
  }
  return { created, existing, last };
}

export class HostCommands {
  readonly #r: Runner;

  constructor(runner: Runner) {
    this.#r = runner;
  }

  async check(names: string[]): Promise<HostCheckResult> {
    const list = v.list(names, 'names', v.hostName, { min: 1 });
    return this.#r.exclusive(async () => {
      const res = await this.#r.send('host:check', (id) => build.hostCheck(list, id));
      return { ...meta(res), hosts: checkItems(res, NS.host, 'name').map((h) => ({ name: h.key.toLowerCase(), available: h.available, reason: h.reason })) };
    });
  }

  async info(name: string): Promise<HostInfo> {
    const n = v.hostName(name);
    return this.#r.exclusive(async () => (await this.#info(n)).info);
  }

  /** The host, its addresses in canonical form, and each one as the registry spelled it. */
  async #info(name: string): Promise<{ info: HostInfo; spelled: Map<string, string> }> {
    const res = await this.#r.send('host:info', (id) => build.hostInfo(name, id));
    const d = resData(res, NS.host, 'infData');
    if (!d) throw this.#r.fault('host:info answered without host:infData');
    const iso = (k: string) => isoDate(textOf(d, NS.host, k));
    const crDate = iso('crDate');
    const upDate = iso('upDate');
    const trDate = iso('trDate');
    const spelled = new Map<string, string>();
    for (const a of children(d, NS.host, 'addr')) {
      const raw = a.text.trim();
      if (raw) spelled.set(v.canonicalIp(raw) ?? raw.toLowerCase(), raw);
    }
    const info: HostInfo = {
      ...meta(res),
      name: (textOf(d, NS.host, 'name') ?? name).toLowerCase(),
      roid: textOf(d, NS.host, 'roid'),
      statuses: statusesOf(d, NS.host),
      addrs: [...spelled.keys()],
      clID: textOf(d, NS.host, 'clID'),
      crID: textOf(d, NS.host, 'crID'),
      upID: textOf(d, NS.host, 'upID'),
      crDate,
      upDate,
      trDate,
      date: { crDate: dayOf(crDate), upDate: dayOf(upDate), trDate: dayOf(trDate) },
    };
    return { info, spelled };
  }

  /**
   * Create a host. A host inside .in or .भारत needs at least one public address (glue); a host
   * outside them takes none.
   */
  async create(name: string, addrs: string[] = []): Promise<HostCreateResult> {
    const n = v.hostName(name);
    const ips = v.hostAddresses(addrs, 'addrs', { documentation: this.#r.allowDocumentationAddresses });
    if (!ips.length && v.isInZone(n)) throw invalid(needsGlue([n]));
    return this.#r.exclusive(async () => {
      const res = await this.#r.send('host:create', (id) => build.hostCreate(n, ips, id));
      const crDate = isoDate(textOf(resData(res, NS.host, 'creData'), NS.host, 'crDate'));
      return { ...meta(res), name: n, crDate, date: { crDate: dayOf(crDate) } };
    });
  }

  async update(name: string, changes: HostUpdate): Promise<HostActionResult> {
    const n = v.hostName(name);
    if (!changes || typeof changes !== 'object') throw invalid('changes must be an object { add, rem, chg }');
    // Added addresses must be public; any valid address can be removed (a wrong one included).
    const part = (p: HostUpdate['add'], field: 'add' | 'rem') =>
      p
        ? {
            addrs: p.addrs ? (field === 'add' ? v.hostAddresses(p.addrs, `${field}.addrs`, { documentation: this.#r.allowDocumentationAddresses }) : v.ipAddresses(p.addrs, `${field}.addrs`)) : [],
            statuses: p.statuses ? v.statuses(p.statuses, v.HOST_CLIENT_STATUSES, `${field}.statuses`) : [],
          }
        : undefined;
    const add = part(changes.add, 'add');
    const rem = part(changes.rem, 'rem');
    const newName = changes.chg?.name !== undefined ? v.hostName(changes.chg.name, 'chg.name') : undefined;
    if (!add?.addrs.length && !add?.statuses.length && !rem?.addrs.length && !rem?.statuses.length && !newName) throw invalid('nothing to update: give add, rem or chg');
    return this.#r.exclusive(async () => {
      const res = await this.#r.send('host:update', (id) => build.hostUpdate(n, { add, rem, chg: newName ? { name: newName } : undefined }, id));
      return { ...meta(res), name: n };
    });
  }

  async delete(name: string): Promise<HostActionResult> {
    const n = v.hostName(name);
    return this.#r.exclusive(async () => ({ ...meta(await this.#r.send('host:delete', (id) => build.hostDelete(n, id))), name: n }));
  }

  /** Make sure these hosts exist: one check, then a create for each one the registry does not know. */
  async ensure(names: string[]): Promise<HostEnsureResult> {
    const list = v.list(names, 'names', v.hostName, { min: 1, max: 50 });
    return this.#r.exclusive(async () => {
      const r = await ensureHosts(this.#r, list);
      return { ...r.last!, created: r.created, existing: r.existing };
    });
  }

  /** Set the host's addresses to exactly this list (adds and removes what differs, in one update). */
  async setAddresses(name: string, addrs: string[]): Promise<SetAddressesResult> {
    const n = v.hostName(name);
    const wanted = v.hostAddresses(addrs, 'addrs', { documentation: this.#r.allowDocumentationAddresses });
    if (!wanted.length && v.isInZone(n)) throw invalid(needsGlue([n]));
    return this.#r.exclusive(async () => {
      // Both sides canonical, so a registry that spells an address differently is no change.
      const { info, spelled } = await this.#info(n);
      const added = wanted.filter((ip) => !info.addrs.includes(ip));
      const removed = info.addrs.filter((ip) => !wanted.includes(ip));
      if (!added.length && !removed.length) return { ...pickMeta(info), name: n, added, removed };
      // A removal names the address as the registry spelled it.
      const rem = removed.map((ip) => spelled.get(ip) ?? ip);
      const res = await this.#r.send('host:update', (id) => build.hostUpdate(n, { add: { addrs: added }, rem: { addrs: rem } }, id));
      return { ...meta(res), name: n, added, removed };
    });
  }
}

export function pickMeta(m: ResultMeta): ResultMeta {
  return { code: m.code, message: m.message, clTRID: m.clTRID, svTRID: m.svTRID };
}

