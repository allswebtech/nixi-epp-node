#!/usr/bin/env node
// OT&E live suite: OPT-IN, against a real OT&E account only (never production, never in CI).
// Runs from the built dist/ with Node.js built-ins only: no npm install needed.
//   npm run build            (once, where npm is available)
//   node test/ote/run.mjs    (on the whitelisted machine; configuration from environment variables)
// See README.md, "OT&E live suite", for the variables and what each scenario records.
import { randomBytes } from 'node:crypto';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { SocketAddress, isIP } from 'node:net';
import { tmpdir } from 'node:os';
import { performance } from 'node:perf_hooks';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// ─── refuse production: the first thing this script does, before it loads anything ──────────
const PRODUCTION_HOST = 'epp.nixiregistry.in';
const OTE_HOST = 'epp.ote.nixiregistry.in';
const env = process.env;
const HOST = (env.NIXI_OTE_HOST || OTE_HOST).toLowerCase();
const PORT = Number(env.NIXI_OTE_PORT || 700);
const LOCAL = HOST === 'localhost' || HOST === '127.0.0.1' || HOST === '::1';

function die(message, code = 2) {
  console.error(`OT&E suite: ${message}`);
  process.exit(code);
}

// Only the OT&E host, a host with an "ote" label, or a local test registry. Anything else
// (the production host, an IP address, a trailing dot) is refused.
if (HOST === PRODUCTION_HOST || (!LOCAL && !HOST.split('.').some((l) => l === 'ote' || l.startsWith('ote-') || l.endsWith('-ote')))) {
  die(`refusing to run against ${HOST}: this suite runs only against OT&E (default ${OTE_HOST})`);
}
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) die('NIXI_OTE_PORT must be a port number');

const here = path.dirname(fileURLToPath(import.meta.url));
const distEntry = path.join(here, '..', '..', 'dist', 'index.mjs');
if (!existsSync(distEntry)) {
  console.error('OT&E suite: dist/ is missing: run "npm run build" first (or copy the built dist/ next to test/)');
  process.exit(2);
}
const { NixiEppClient, HOSTS, NS, PRODUCTION_CA, generateAuthCode, isNixiEppError } = await import(pathToFileURL(distEntry).href);
if (HOSTS.production !== PRODUCTION_HOST || HOSTS.ote !== OTE_HOST) die('this script and dist/ disagree on the registry hosts: rebuild dist/');

// ─── configuration ─────────────────────────────────────────────────────────
const defaultEndpoint = HOST === OTE_HOST && PORT === 700;
const CA = env.NIXI_OTE_CA || undefined;
if (!defaultEndpoint && !CA) die('NIXI_OTE_CA is required when NIXI_OTE_HOST or NIXI_OTE_PORT is not the OT&E default');
// A second guard: a CA that holds the PRODUCTION root would let a connection to production verify.
if (CA) {
  const body = (pem) => pem.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, '');
  let caText = CA;
  if (!CA.includes('-----BEGIN ')) {
    try {
      caText = existsSync(CA) ? readFileSync(CA, 'utf8') : Buffer.from(CA, 'base64').toString('utf8');
    } catch {
      caText = '';
    }
  }
  if (body(caText).includes(body(PRODUCTION_CA))) die('refusing to run: NIXI_OTE_CA holds the registry\'s PRODUCTION root CA');
}

function account(label) {
  const v = (k) => env[`NIXI_OTE_${label}_${k}`];
  const missing = ['CLIENT_ID', 'PASSWORD', 'CERT', 'KEY'].filter((k) => !v(k));
  if (missing.length) die(`set ${missing.map((k) => `NIXI_OTE_${label}_${k}`).join(', ')} (account ${label})`);
  return { label, id: v('CLIENT_ID'), password: v('PASSWORD'), cert: v('CERT'), key: v('KEY'), passphrase: v('PASSPHRASE') || undefined };
}
const A = account('A');
const B = account('B');
const PREFIX = (env.NIXI_OTE_PREFIX || 'OTE').toUpperCase();
const ONLY = new Set((env.NIXI_OTE_ONLY || '').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean));
const ALLOW_PASSWORD_CHANGE = env.NIXI_OTE_ALLOW_PASSWORD_CHANGE === '1';
const IDLE_SECONDS = Number(env.NIXI_OTE_IDLE_SECONDS || 45);
const TRANSFER_WAIT = Number(env.NIXI_OTE_TRANSFER_WAIT || 0);
const IDN_TABLE = env.NIXI_OTE_IDN_TABLE || 'hi';
// Glue for the in-zone host of S05: public addresses of a machine you control (OT&E refuses
// documentation and other special-use ranges, and an in-zone host without glue).
// Canonical form (RFC 5952 for IPv6), as the library returns addresses; OT&E writes IPv6 expanded.
const canonical = (a) => (isIP(a) ? new SocketAddress({ address: a, family: isIP(a) === 4 ? 'ipv4' : 'ipv6' }).address : a);
const GLUE = [env.NIXI_OTE_GLUE_IPV4, env.NIXI_OTE_GLUE_IPV6].filter(Boolean).map((a) => canonical(a.trim()));
const READ_TIMEOUT = Number(env.NIXI_OTE_READ_TIMEOUT || 60);

const started = new Date();
const stamp = started.toISOString().replace(/[-:T]/g, '').slice(0, 14);
// The report holds client ids, addresses and domain names: outside the repository by default, and
// readable by the operator only.
// The default folder is new and private (mkdtemp): a guessable name in the shared temp folder
// could already exist, made or linked there by another user.
const OUT = env.NIXI_OTE_OUT ? path.resolve(env.NIXI_OTE_OUT) : mkdtempSync(path.join(tmpdir(), `nixi-epp-ote-${stamp}-`));
mkdirSync(OUT, { recursive: true, mode: 0o700 });
chmodSync(OUT, 0o700);
const TRANSCRIPT = path.join(OUT, 'transcript.log');
writeFileSync(TRANSCRIPT, '', { mode: 0o600 });

// ─── clients ───────────────────────────────────────────────────────────────
function options(acc, over = {}) {
  const o = {
    environment: 'ote',
    clientId: acc.id,
    password: acc.password,
    certificate: acc.cert,
    privateKey: acc.key,
    clTRIDPrefix: PREFIX,
    contactIdPrefix: PREFIX,
    timeouts: { connect: 15, read: READ_TIMEOUT },
    // The library masks passwords, auth codes and <authInfo> before an event is built.
    logger: (e) => appendFileSync(TRANSCRIPT, JSON.stringify({ t: new Date().toISOString(), account: acc.label, ...e }) + '\n'),
    ...over,
  };
  if (acc.passphrase) o.passphrase = acc.passphrase;
  if (!defaultEndpoint) Object.assign(o, { host: HOST, port: PORT, caFile: CA });
  // For the offline test against the local fake registry only: documentation glue (RFC 5737/3849).
  if (LOCAL && env.NIXI_OTE_ALLOW_DOCUMENTATION_ADDRESSES === '1') o.allowDocumentationAddresses = true;
  else if (CA) o.caFile = CA;
  return o;
}

// Every session the suite opens goes through connect() or changePassword() of a client made here,
// so this count is the number of sessions open at the registry.
let open = 0;
let peak = 0;
const MAX_OPEN = 4;
function client(acc, over) {
  let c;
  try {
    c = new NixiEppClient(options(acc, over));
  } catch (err) {
    die(`account ${acc.label}: ${err.message}`);
  }
  const close = c.close.bind(c);
  let counted = false;
  const opening = (fn) => async (...args) => {
    if (!counted) {
      if (open >= MAX_OPEN) throw new Error(`the suite never opens more than ${MAX_OPEN} sessions at once`);
      open++;
      peak = Math.max(peak, open);
      counted = true;
    }
    try {
      return await fn(...args);
    } catch (err) {
      if (!c.connected) {
        open--;
        counted = false;
      }
      throw err;
    }
  };
  c.connect = opening(c.connect.bind(c));
  c.changePassword = opening(c.changePassword.bind(c));
  c.close = async () => {
    await close();
    if (counted) open--;
    counted = false;
  };
  return c;
}

const ca = client(A);
const cb = client(B);
async function live(c) {
  if (!c.connected) {
    await c.close();
    await c.connect();
  }
  return c;
}

// ─── steps and the report ──────────────────────────────────────────────────
const steps = [];
const report = {
  suite: 'nixi-epp OT&E live suite',
  started: started.toISOString(),
  host: HOST,
  port: PORT,
  accounts: { A: A.id, B: B.id },
  greeting: null,
  peakSessions: 0,
  steps,
  created: { A: { domains: [], hosts: [], contacts: [] }, B: { domains: [], hosts: [], contacts: [] } },
  leftovers: [],
};

const describe = (e) => (e.ok ? 'success (code < 2000)' : e.codes ? `code ${e.codes.join(' or ')}` : e.refused ? `refused (${e.refused.join(' or ')})` : e.kind ? `error kind ${e.kind}` : e.record ? 'recorded only' : 'custom check');

/**
 * Run one step. `expect`: { ok: true } | { codes: [...] } | { refused: [...] } | { kind } | { record: true },
 * plus an optional `check(result)` that returns true, or a string saying what is wrong.
 */
async function step(id, command, expect, fn) {
  const t0 = performance.now();
  let res;
  let err;
  try {
    res = await fn();
  } catch (e) {
    err = e;
  }
  const ms = Math.round(performance.now() - t0);
  const code = res?.code ?? (isNixiEppError(err) ? err.eppCode ?? null : null);
  const entry = {
    id,
    command,
    expected: describe(expect),
    code,
    msg: res?.message ?? (err ? err.message : null),
    reason: isNixiEppError(err) && err.reasons.length ? err.reasons.join('; ') : null,
    kind: isNixiEppError(err) ? err.kind : err ? 'exception' : null,
    ms,
    pass: null,
    note: null,
  };
  if (!expect.record) {
    let ok;
    if (expect.ok) ok = !err;
    else if (expect.codes) ok = code !== null && expect.codes.includes(code);
    else if (expect.refused) ok = !!err && code !== null && expect.refused.includes(code);
    else if (expect.kind) ok = isNixiEppError(err) && err.kind === expect.kind;
    else ok = !err;
    if (ok && expect.check && !err) {
      const c = expect.check(res);
      if (c !== true) {
        ok = false;
        entry.note = String(c);
      }
    }
    entry.pass = ok;
  }
  steps.push(entry);
  const mark = entry.pass === null ? 'NOTE' : entry.pass ? 'PASS' : 'FAIL';
  console.log(`${mark}  ${id.padEnd(8)} ${command.padEnd(26)} ${entry.code ?? '-'}  ${(entry.note ?? entry.msg ?? '').slice(0, 140)} (${ms} ms)`);
  return { res, err, entry };
}

const note = (id, text) => {
  steps.push({ id, command: 'note', expected: 'recorded only', code: null, msg: text, reason: null, kind: null, ms: 0, pass: null, note: null });
  console.log(`NOTE  ${id.padEnd(8)} ${text}`);
};

// ─── shared objects (created on demand, so NIXI_OTE_ONLY works) ────────────
let n = 0;
const name = (zone = 'in') => `ote-${stamp}-${++n}.${zone}`;
const nsExt = [`ns1.ote-${stamp}.example.com`, `ns2.ote-${stamp}.example.com`];
const contact = { name: 'OTE Test Person', org: 'OTE Test Org', street: ['1 Test Road'], city: 'New Delhi', sp: 'Delhi', pc: '110001', cc: 'IN', voice: '+91.1100000000', email: 'ote-test@example.com' };
const ctx = {};

async function needContacts() {
  if (ctx.registrant) return;
  const c = await live(ca);
  for (const role of ['registrant', 'tech']) {
    const { res } = await step(`setup`, 'contact:create', { ok: true }, () => c.contact.create(contact));
    if (res) {
      ctx[role] = res.id;
      report.created.A.contacts.push(res.id);
    }
  }
}

async function needHostsExt() {
  if (ctx.hostsExt) return;
  const { res } = await step('setup', 'host:ensure', { ok: true }, async () => (await live(ca)).host.ensure(nsExt));
  if (res) report.created.A.hosts.push(...res.created);
  ctx.hostsExt = true;
}

async function createDomain(id, zone = 'in', extra = {}) {
  await needContacts();
  const d = name(zone);
  const { res } = await step(id, 'domain:create', { ok: true }, async () =>
    (await live(ca)).domain.create({ name: d, years: 1, registrant: ctx.registrant, contacts: { admin: ctx.tech, tech: ctx.tech, billing: ctx.tech }, ...extra }),
  );
  if (res) report.created.A.domains.push(d);
  return res ? d : null;
}

async function needD1() {
  if (ctx.d1) return ctx.d1;
  await needHostsExt();
  ctx.d1 = await createDomain('setup', 'in', { nameservers: nsExt });
  return ctx.d1;
}

const year = (iso) => Number(String(iso).slice(0, 4));

// ─── scenarios ─────────────────────────────────────────────────────────────
const S = {};

S.S01 = async () => {
  const g = await step('S01.1', 'connect A', { ok: true }, () => ca.connect());
  if (g.res) report.greeting = g.res;
  await step('S01.2', 'connect B', { ok: true }, () => cb.connect());
  await step('S01.3', 'hello A', { ok: true }, () => ca.hello());
  await step('S01.4', 'hello B', { ok: true }, () => cb.hello());
  await step('S01.5', 'logout A', { ok: true }, () => ca.close());
  await step('S01.6', 'logout B', { ok: true }, () => cb.close());
  note('S01.7', `greeting: ${JSON.stringify(report.greeting)}`);
};

S.S02 = async () => {
  await needContacts();
  const c = await live(ca);
  await step('S02.1', 'contact:check', { ok: true, check: (r) => (r.contacts[0]?.available === false && r.contacts[1]?.available === true) || 'registrant should be taken, the other free' }, () =>
    c.contact.check([ctx.registrant, `${PREFIX}_FREE${stamp.slice(-6)}`]),
  );
  await step('S02.2', 'contact:info', { ok: true, check: (r) => r.name === contact.name || `name is ${r.name}` }, () => c.contact.info(ctx.registrant));
  await step('S02.3', 'contact:update', { ok: true }, () => c.contact.update(ctx.registrant, { chg: { street: ['2 Test Road'], city: 'Mumbai', sp: 'Maharashtra', pc: '400001', cc: 'IN', voice: '+91.2200000000' } }));
  await step('S02.4', 'contact:info', { ok: true, check: (r) => (r.city === 'Mumbai' && r.voice === '+91.2200000000') || `city ${r.city}, voice ${r.voice}` }, () => c.contact.info(ctx.registrant));
  const spare = await step('S02.5', 'contact:create', { ok: true }, () => c.contact.create(contact));
  if (spare.res) await step('S02.6', 'contact:delete (unused)', { ok: true }, () => c.contact.delete(spare.res.id));
};

S.S04 = async () => {
  await needHostsExt();
  await needContacts();
  ctx.d1 = await createDomain('S04.1', 'in', { nameservers: nsExt });
  if (!ctx.d1) return;
  const c = await live(ca);
  const info = await step('S04.2', 'domain:info', { ok: true, check: (r) => r.sponsored || `clID ${r.clID}` }, () => c.domain.info(ctx.d1));
  if (info.res) {
    ctx.d1auth = info.res.authInfo;
    note('S04.3', `exDate ${info.res.exDate}, statuses ${info.res.statuses.join(' ')}, rgp ${info.res.rgpStatuses.join(' ') || '-'}`);
  }
  if (ctx.d1auth) await step('S04.4', 'domain:info with authInfo', { ok: true, check: (r) => r.authInfo === ctx.d1auth || 'authInfo differs' }, () => c.domain.info(ctx.d1, { authInfo: ctx.d1auth }));
  // As another registrar (measured on OT&E, 12 Dec 2026): without authInfo 1000 with clID A and no
  // authInfo; a wrong one 2202; the right one 1000 WITH authInfo.
  const b = await live(cb);
  await step('S04.8', 'B domain:info (no authInfo)', { ok: true, check: (r) => (r.clID === A.id && r.authInfo === null) || `clID ${r.clID}, authInfo ${r.authInfo === null ? 'absent' : 'RETURNED'}` }, () => b.domain.info(ctx.d1));
  await step('S04.9', 'B domain:info (wrong authInfo)', { refused: [2202, 2201] }, () => b.domain.info(ctx.d1, { authInfo: 'Wrong-Code-1' }));
  if (ctx.d1auth) await step('S04.10', 'B domain:info (right authInfo)', { ok: true, check: (r) => (r.clID === A.id && r.authInfo === ctx.d1auth) || `clID ${r.clID}, authInfo ${r.authInfo === null ? 'absent' : 'differs'}` }, () => b.domain.info(ctx.d1, { authInfo: ctx.d1auth }));
  const nons = await createDomain('S04.5', 'co.in');
  if (nons) {
    const i = await step('S04.6', 'domain:info (no NS)', { ok: true }, () => c.domain.info(nons));
    if (i.res) note('S04.7', `a new .co.in domain without NS: statuses ${i.res.statuses.join(' ')}, rgp ${i.res.rgpStatuses.join(' ') || '-'}`);
  }
};

S.S03 = async () => {
  const d1 = await needD1();
  const c = await live(ca);
  const free = `ote-${stamp}-free.in`;
  await step('S03.1', 'domain:check', { ok: true, check: (r) => {
    const by = Object.fromEntries(r.domains.map((d) => [d.name, d.available]));
    return (by[free] === true && by[d1] === false) || `got ${JSON.stringify(by)}`;
  } }, () => c.domain.check([free, d1]));
  await step('S03.2', 'domain:check invalid name', { kind: 'validation' }, () => c.domain.check(['bad_name!.in']));
};

S.S05 = async () => {
  if (!GLUE.length) return note('S05', 'skipped: set NIXI_OTE_GLUE_IPV4 and NIXI_OTE_GLUE_IPV6 (public addresses) for the in-zone host');
  const d1 = await needD1();
  const c = await live(ca);
  const h = `ns1.${d1}`;
  const made = await step('S05.1', `host:create (in-zone, ${GLUE.length === 2 ? 'v4+v6' : 'one address'})`, { ok: true }, () => c.host.create(h, GLUE));
  if (made.res) report.created.A.hosts.push(h);
  else return;
  await step('S05.2', 'host:info', { ok: true, check: (r) => GLUE.every((a) => r.addrs.includes(a)) || `addrs ${r.addrs}` }, () => c.host.info(h));
  if (GLUE.length === 2) {
    await step('S05.3', 'host:update addrs (IPv4 only)', { ok: true }, () => c.host.setAddresses(h, [GLUE[0]]));
    await step('S05.4', 'host:info', { ok: true, check: (r) => (r.addrs.length === 1 && r.addrs[0] === GLUE[0]) || `addrs ${r.addrs}` }, () => c.host.info(h));
  } else note('S05.3', 'one glue address given: the address update is skipped');
  await step('S05.5', 'domain:update NS (child host)', { ok: true }, () => c.domain.setNameservers(d1, [h, nsExt[0]]));
  await step('S05.6', 'domain:info', { ok: true, check: (r) => r.nameservers.includes(h) || `NS ${r.nameservers}` }, () => c.domain.info(d1));
};

S.S06 = async () => {
  const d1 = await needD1();
  const c = await live(ca);
  await step('S06.1', 'domain:update NS exact set', { ok: true }, () => c.domain.setNameservers(d1, nsExt));
  await step('S06.2', 'domain:info', { ok: true, check: (r) => (r.nameservers.length === 2 && nsExt.every((h) => r.nameservers.includes(h))) || `NS ${r.nameservers}` }, () => c.domain.info(d1));
  await step('S06.3', 'domain:update lock on', { ok: true }, () => c.domain.setLock(d1, true));
  await step('S06.4', 'domain:info', { ok: true, check: (r) => r.statuses.includes('clientTransferProhibited') || `statuses ${r.statuses}` }, () => c.domain.info(d1));
  await step('S06.5', 'domain:update lock off', { ok: true }, () => c.domain.setLock(d1, false));
  await step('S06.6', 'domain:info', { ok: true, check: (r) => !r.statuses.includes('clientTransferProhibited') || `statuses ${r.statuses}` }, () => c.domain.info(d1));
  const other = await step('S06.7', 'contact:create', { ok: true }, () => c.contact.create(contact));
  if (other.res) {
    report.created.A.contacts.push(other.res.id);
    await step('S06.8', 'domain:update tech contact', { ok: true }, () => c.domain.setContacts(d1, { tech: other.res.id }));
    await step('S06.9', 'domain:info', { ok: true, check: (r) => r.contacts.tech === other.res.id || `tech ${r.contacts.tech}` }, () => c.domain.info(d1));
  }
  const code = generateAuthCode();
  await step('S06.10', 'domain:update authInfo', { ok: true }, () => c.domain.resetAuthCode(d1, code));
  await step('S06.11', 'domain:info', { ok: true, check: (r) => r.authInfo === code || 'authInfo not the new code' }, () => c.domain.info(d1));
};

S.S07 = async () => {
  const d1 = await needD1();
  const c = await live(ca);
  const before = (await step('S07.1', 'domain:info', { ok: true }, () => c.domain.info(d1))).res;
  if (!before) return;
  const old = before.date.exDate;
  const r1 = await step('S07.2', 'domain:renew 1y (correct)', { ok: true, check: (r) => year(r.exDate) === year(old) + 1 || `exDate ${r.exDate}` }, () => c.domain.renew(d1, old, 1));
  await step('S07.3', 'domain:renew 1y (OLD curExpDate)', { refused: [2004, 2005, 2306] }, () => c.domain.renew(d1, old, 1));
  if (r1.res) await step('S07.4', 'domain:renew 2y', { ok: true, check: (r) => year(r.exDate) === year(old) + 3 || `exDate ${r.exDate}` }, () => c.domain.renew(d1, r1.res.date.exDate, 2));
  const after = await step('S07.5', 'domain:info', { ok: true }, () => c.domain.info(d1));
  if (after.res) note('S07.6', `after renews: exDate ${after.res.exDate}, rgp ${after.res.rgpStatuses.join(' ') || '-'}`);
};

S.S08 = async () => {
  const dT = await createDomain('S08.1');
  if (!dT) return;
  const a = await live(ca);
  const code = generateAuthCode();
  await step('S08.2', 'domain:update authInfo', { ok: true }, () => a.domain.resetAuthCode(dT, code));
  await step('S08.3', 'domain:update unlock', { ok: true }, () => a.domain.setLock(dT, false));
  const b = await live(cb);
  await step('S08.4', 'B transfer request (wrong code)', { refused: [2202, 2201] }, () => b.domain.transferRequest(dT, { authInfo: 'Wrong-Code-1' }));
  await step('S08.5', 'B transfer request', { codes: [1001, 1000], check: (r) => r.trStatus === 'pending' || `trStatus ${r.trStatus}` }, () => b.domain.transferRequest(dT, { authInfo: code }));
  await step('S08.6', 'A transfer query', { ok: true, check: (r) => r.trStatus === 'pending' || `trStatus ${r.trStatus}` }, () => a.domain.transferQuery(dT));
  await step('S08.7', 'A transfer reject', { ok: true, check: (r) => r.trStatus === 'clientRejected' || `trStatus ${r.trStatus}` }, () => a.domain.transferReject(dT));
  await step('S08.8', 'B transfer request again', { codes: [1001, 1000] }, () => b.domain.transferRequest(dT, { authInfo: code }));
  const approve = await step('S08.9', 'A transfer approve', { record: true }, () => a.domain.transferApprove(dT));
  let moved = !approve.err && approve.res?.trStatus === 'clientApproved';
  if (!moved) {
    note('S08.10', `approval not done by the losing registrar (${approve.err ? approve.err.message : approve.res?.trStatus}); waiting up to ${TRANSFER_WAIT} s for the registry to approve`);
    const end = Date.now() + TRANSFER_WAIT * 1000;
    while (!moved && Date.now() < end) {
      await new Promise((r) => setTimeout(r, 30_000));
      const q = await step('S08.11', 'B transfer query', { record: true }, async () => (await live(cb)).domain.transferQuery(dT));
      moved = q.res?.trStatus === 'serverApproved' || q.res?.trStatus === 'clientApproved';
    }
  } else note('S08.10', 'approved by the losing registrar (clientApproved)');
  if (moved) {
    report.created.A.domains = report.created.A.domains.filter((d) => d !== dT);
    report.created.B.domains.push(dT);
    await step('S08.12', 'B domain:info', { ok: true, check: (r) => r.clID === B.id || `clID ${r.clID}` }, async () => (await live(cb)).domain.info(dT));
    await step('S08.13', 'A domain:info (transferred away)', { record: true }, async () => (await live(ca)).domain.info(dT));
  } else note('S08.12', 'transfer not completed: B info and A transferred-away info skipped');
  const dT2 = await createDomain('S08.14', 'co.in');
  if (dT2) {
    const code2 = generateAuthCode();
    await step('S08.15', 'domain:update authInfo', { ok: true }, async () => (await live(ca)).domain.resetAuthCode(dT2, code2));
    await step('S08.16', 'B transfer request', { codes: [1001, 1000] }, async () => (await live(cb)).domain.transferRequest(dT2, { authInfo: code2 }));
    await step('S08.17', 'B transfer cancel', { ok: true, check: (r) => r.trStatus === 'clientCancelled' || `trStatus ${r.trStatus}` }, async () => (await live(cb)).domain.transferCancel(dT2));
  }
};

S.S09 = async () => {
  for (const [label, c] of [['A', ca], ['B', cb]]) {
    for (let i = 0; i < 50; i++) {
      const m = await step(`S09.${label}`, `poll request ${label}`, { ok: true }, async () => (await live(c)).poll.request());
      if (!m.res || m.res.count === 0) break;
      note(`S09.${label}`, `message ${m.res.id}: ${m.res.text}${m.res.transfer ? ` (transfer ${m.res.transfer.name} ${m.res.transfer.trStatus})` : ''}`);
      await step(`S09.${label}`, `poll ack ${label}`, { ok: true }, async () => (await live(c)).poll.ack(m.res.id));
    }
  }
};

S.S10 = async () => {
  const fresh = await createDomain('S10.1');
  const c = await live(ca);
  if (fresh) {
    await step('S10.2', 'domain:delete (add grace)', { codes: [1000, 1001] }, () => c.domain.delete(fresh));
    const gone = await step('S10.3', 'domain:info after delete', { record: true }, () => c.domain.info(fresh));
    note('S10.4', gone.err && gone.err.eppCode === 2303 ? 'deleted inside add grace: purged at once (2303)' : `still there after delete: rgp ${gone.res?.rgpStatuses.join(' ')}, statuses ${gone.res?.statuses.join(' ')}`);
    if (gone.err && gone.err.eppCode === 2303) report.created.A.domains = report.created.A.domains.filter((d) => d !== fresh);
  }
  const older = await createDomain('S10.5');
  if (!older) return;
  const i = await step('S10.6', 'domain:info', { ok: true }, () => c.domain.info(older));
  if (i.res) await step('S10.7', 'domain:renew (leaves add grace)', { ok: true }, () => c.domain.renew(older, i.res.date.exDate, 1));
  await step('S10.8', 'domain:delete (renew grace)', { codes: [1001, 1000] }, () => c.domain.delete(older));
  const after = await step('S10.9', 'domain:info after delete', { record: true }, () => c.domain.info(older));
  if (after.res) note('S10.10', `after delete: statuses ${after.res.statuses.join(' ')}, rgp ${after.res.rgpStatuses.join(' ') || '-'}`);
  if (!c.extensions.includes(NS.rgp)) return note('S10.11', 'rgp-1.0 not offered: restore skipped');
  const restored = await step('S10.11', 'domain:restore (rgp request)', { record: true }, () => c.domain.restore(older));
  const st = await step('S10.12', 'domain:info after restore', { record: true }, () => c.domain.info(older));
  const pendingRestore = st.res?.rgpStatuses.includes('pendingRestore');
  note('S10.13', `restore answer ${restored.res?.code ?? restored.err?.eppCode}; rgp after: ${st.res?.rgpStatuses.join(' ') || '-'}; report ${pendingRestore ? 'NEEDED' : 'not needed'}`);
  if (pendingRestore) {
    await step('S10.14', 'domain:restore report', { record: true }, () =>
      c.domain.restoreReport(older, {
        preData: `Registrant ${ctx.registrant}`,
        postData: `Registrant ${ctx.registrant}`,
        delTime: new Date(Date.now() - 60_000),
        resTime: new Date(),
        resReason: 'OT&E test of the restore report.',
        statements: ['This registrar has not restored the domain name in order to assume the rights to use or sell it.', 'The information in this report is true to the best of our knowledge.'],
      }),
    );
    const fin = await step('S10.15', 'domain:info after report', { record: true }, () => c.domain.info(older));
    if (fin.res) note('S10.16', `after the report: statuses ${fin.res.statuses.join(' ')}, rgp ${fin.res.rgpStatuses.join(' ') || '-'}`);
  }
};

S.S11 = async () => {
  const c = await live(ca);
  if (!c.extensions.includes(NS.fee)) return note('S11', 'fee-0.7 not offered by the greeting');
  const d1 = await needD1();
  for (const [i, command, n2] of [[1, 'create', `ote-${stamp}-fee.in`], [2, 'renew', d1], [3, 'transfer', d1], [4, 'restore', d1]]) {
    const r = await step(`S11.${i}`, `fee check ${command}`, { ok: true }, () => c.domain.check([n2], { fee: { command, years: 1 } }));
    const f = r.res?.domains[0]?.fee;
    if (r.res) note(`S11.${i}`, f ? `${command}: ${f.total} ${f.currency}${f.class ? ` (${f.class})` : ''}` : `${command}: no fee data returned`);
  }
};

S.S12 = async () => {
  const c = await live(ca);
  if (!c.extensions.includes(NS.secDNS)) return note('S12', 'secDNS-1.1 not offered by the greeting');
  const d1 = await needD1();
  // alg 13 (ECDSA P-256), digest type 2 (SHA-256): 32 random bytes, a well-formed record for no real key.
  const ds = { keyTag: 12345, alg: 13, digestType: 2, digest: randomBytes(32).toString('hex').toUpperCase() };
  await step('S12.1', 'domain:update add dsData', { ok: true }, () => c.domain.update(d1, { add: { dsData: [ds] } }));
  await step('S12.2', 'domain:info', { ok: true, check: (r) => r.dsData.some((x) => x.keyTag === ds.keyTag && x.digest.toUpperCase() === ds.digest) || `dsData ${JSON.stringify(r.dsData)}` }, () => c.domain.info(d1));
  await step('S12.3', 'domain:update rem dsData', { ok: true }, () => c.domain.update(d1, { rem: { dsData: 'all' } }));
  await step('S12.4', 'domain:info', { ok: true, check: (r) => r.dsData.length === 0 || `dsData ${JSON.stringify(r.dsData)}` }, () => c.domain.info(d1));
};

S.S13 = async () => {
  const c = await live(ca);
  const idnOffered = c.extensions.includes(NS.idn);
  if (!idnOffered) note('S13', 'idn-1.0 not offered by the greeting');
  await needContacts();
  // Devanagari LETTERS only: OT&E refuses Devanagari digits in a label for table hin_deva. The
  // run's time picks the letters, so each run has new names. Measured on 12 Dec 2026: table "hi"
  // on .in is 2004 "idn table hin_deva invalid for this tld"; on .भारत the table is accepted.
  const LETTERS = 'कखगघचछजझटठ';
  const tail = stamp.slice(-6).replace(/\d/g, (d) => LETTERS[Number(d)]);
  const roles = { registrant: ctx.registrant, contacts: { admin: ctx.tech, tech: ctx.tech, billing: ctx.tech } };
  const keep = (r) => {
    if (r.res) report.created.A.domains.push(r.res.name);
    return r;
  };
  // uname is computed from the A-label (the registry echoes U-labels garbled).
  const sameName = (want) => (r) => r.uname === want.normalize('NFC') || `uname ${r.uname}`;
  if (idnOffered) {
    await step('S13.1', `domain:create IDN .in, table ${IDN_TABLE}`, { refused: [2004] }, async () => keep({ res: await c.domain.create({ name: `परीक्षा${tail}क.in`, idnTable: IDN_TABLE, ...roles }) }).res);
  }
  const bharat = `परीक्षा${tail}.भारत`;
  const chk = await step('S13.2', 'domain:check .भारत', { record: true }, () => c.domain.check([bharat]));
  if (chk.res) note('S13.2', `.भारत check: ${JSON.stringify(chk.res.domains.map((d) => ({ name: d.name, available: d.available, reason: d.reason })))}`);
  if (idnOffered) {
    const b = keep(await step('S13.3', `domain:create .भारत, table ${IDN_TABLE}`, { ok: true }, () => c.domain.create({ name: bharat, idnTable: IDN_TABLE, ...roles })));
    if (b.res) await step('S13.3i', 'domain:info .भारत', { ok: true, check: sameName(bharat) }, () => c.domain.info(bharat));
  }
  const onIn = `परीक्षा${tail}.in`;
  // Measured by the PHP suite on OT&E: 2004 "idn_table required for idn".
  const a = keep(await step('S13.4', 'domain:create .in, Unicode label, no idn extension', { refused: [2004] }, () => c.domain.create({ name: onIn, ...roles })));
  if (a.res) await step('S13.4i', 'domain:info .in IDN', { record: true }, () => c.domain.info(onIn));
  const bare = `परीक्षा${tail}ख.भारत`;
  // Measured on OT&E (run 2): 2004 "idn_table required for idn".
  const nb = keep(await step('S13.5', 'domain:create .भारत, no idn extension', { refused: [2004] }, () => c.domain.create({ name: bare, ...roles })));
  if (nb.res) await step('S13.5i', 'domain:info .भारत (no extension)', { record: true }, () => c.domain.info(bare));
};

S.S14 = async () => {
  await live(ca);
  const extra = [client(A), client(A)];
  await step('S14.1', 'connect A (2nd session)', { ok: true }, () => extra[0].connect());
  await step('S14.2', 'connect A (3rd session)', { ok: true }, () => extra[1].connect());
  for (const e of extra) await e.close();
  const idle = client(A);
  await step('S14.3', 'connect A (idle test)', { ok: true }, () => idle.connect());
  const t0 = Date.now();
  while (idle.connected && Date.now() - t0 < IDLE_SECONDS * 1000) await new Promise((r) => setTimeout(r, 250));
  const secs = ((Date.now() - t0) / 1000).toFixed(1);
  await step('S14.4', 'idle session closed by server', { ok: true, check: () => !idle.connected || `still open after ${IDLE_SECONDS} s` }, async () => ({ code: null, message: `closed after ${secs} s` }));
  await idle.close();
};

S.S16 = async () => {
  const wrong = client({ ...B, password: `Wrong-${stamp.slice(-8)}` });
  // Exactly one attempt: the library never retries a refused login.
  await step('S16.1', 'login B with a wrong password (once)', { kind: 'auth' }, () => wrong.connect());
  await wrong.close();
};

S.S15 = async () => {
  if (!ALLOW_PASSWORD_CHANGE) return note('S15', 'skipped: set NIXI_OTE_ALLOW_PASSWORD_CHANGE=1 to run the password change');
  const original = A.password;
  const temporary = generateAuthCode(16);
  let inForce = 'ORIGINAL';
  const recovery = path.join(OUT, 'password-recovery.txt');
  const state = () => {
    console.error(`S15 password state for ${A.id}: ${inForce === 'ORIGINAL' ? 'the ORIGINAL password (NIXI_OTE_A_PASSWORD) is in force' : inForce === 'TEMPORARY' ? `the TEMPORARY password is in force; it is in ${recovery} (mode 600)` : `UNKNOWN: try the ORIGINAL password first, then the TEMPORARY one in ${recovery} (mode 600)`}`);
  };
  writeFileSync(recovery, `${temporary}\n`, { mode: 0o600 });
  chmodSync(recovery, 0o600);
  await ca.close();
  const c1 = client(A);
  const ch = await step('S15.1', 'change password (newPW)', { ok: true }, () => c1.changePassword(temporary));
  if (ch.err) {
    inForce = ['timeout', 'transport', 'protocol'].includes(ch.err.kind) ? 'UNKNOWN' : 'ORIGINAL';
    await c1.close();
    return state();
  }
  inForce = 'TEMPORARY';
  await c1.close();
  const c2 = client({ ...A, password: temporary });
  const login = await step('S15.2', 'login with the new password', { ok: true }, () => c2.connect());
  if (login.err) {
    await c2.close();
    return state();
  }
  const back = await step('S15.3', 'change password back', { ok: true }, () => c2.changePassword(original));
  await c2.close();
  if (back.err) {
    inForce = ['timeout', 'transport', 'protocol'].includes(back.err.kind) ? 'UNKNOWN' : 'TEMPORARY';
    return state();
  }
  inForce = 'ORIGINAL';
  const c3 = client(A);
  await step('S15.4', 'login with the original password', { ok: true }, () => c3.connect());
  await c3.close();
  writeFileSync(recovery, '', { mode: 0o600 });
  state();
};

async function cleanup() {
  const tidy = async (label, c, created) => {
    try {
      await live(c);
    } catch (err) {
      report.leftovers.push(`${label}: cannot connect for cleanup (${err.message})`);
      return;
    }
    for (const d of [...created.domains].reverse()) {
      // Name servers off first, so child hosts can be deleted; then the domain.
      await step(`clean.${label}`, 'domain:update NS off', { record: true }, async () => {
        const s = await live(c);
        const info = await s.domain.info(d);
        return info.nameservers.length ? s.domain.update(d, { rem: { nameservers: info.nameservers } }) : info;
      });
      for (const h of created.hosts.filter((x) => x.endsWith(`.${d}`))) {
        const r = await step(`clean.${label}`, 'host:delete', { record: true }, async () => (await live(c)).host.delete(h));
        if (!r.err) created.hosts = created.hosts.filter((x) => x !== h);
      }
      const r = await step(`clean.${label}`, 'domain:delete', { record: true }, async () => (await live(c)).domain.delete(d));
      if (r.err && r.err.eppCode !== 2303) report.leftovers.push(`${label} domain ${d}: ${r.err.message}`);
    }
    for (const h of created.hosts) {
      const r = await step(`clean.${label}`, 'host:delete', { record: true }, async () => (await live(c)).host.delete(h));
      if (r.err) report.leftovers.push(`${label} host ${h}: ${r.err.message}`);
    }
    for (const id of created.contacts) {
      const r = await step(`clean.${label}`, 'contact:delete', { record: true }, async () => (await live(c)).contact.delete(id));
      if (r.err) report.leftovers.push(`${label} contact ${id}: ${r.err.message} (a contact of a domain in pendingDelete stays until the registry purges it)`);
    }
  };
  await tidy('B', cb, report.created.B);
  await tidy('A', ca, report.created.A);
  await ca.close();
  await cb.close();
}

// ─── run ───────────────────────────────────────────────────────────────────
const ORDER = ['S01', 'S02', 'S04', 'S03', 'S05', 'S06', 'S07', 'S11', 'S12', 'S13', 'S08', 'S09', 'S10', 'S14', 'S16'];
console.log(`OT&E suite against ${HOST}:${PORT} as A=${A.id}, B=${B.id}; report in ${OUT}`);
for (const id of ORDER) {
  if (ONLY.size && !ONLY.has(id)) continue;
  try {
    await S[id]();
  } catch (err) {
    steps.push({ id: `${id}.error`, command: 'scenario', expected: 'no exception', code: null, msg: err instanceof Error ? err.message : String(err), reason: null, kind: 'exception', ms: 0, pass: false, note: null });
    console.log(`FAIL  ${id} stopped: ${err instanceof Error ? err.message : String(err)}`);
  }
}
await cleanup();
if (!ONLY.size || ONLY.has('S15')) {
  try {
    await S.S15();
  } catch (err) {
    steps.push({ id: 'S15.error', command: 'scenario', expected: 'no exception', code: null, msg: String(err), reason: null, kind: 'exception', ms: 0, pass: false, note: null });
  }
}

report.finished = new Date().toISOString();
report.peakSessions = peak;
report.summary = { passed: steps.filter((s) => s.pass === true).length, failed: steps.filter((s) => s.pass === false).length, recorded: steps.filter((s) => s.pass === null).length, leftovers: report.leftovers.length };
writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
console.log(`\n${report.summary.passed} passed, ${report.summary.failed} failed, ${report.summary.recorded} recorded, ${report.summary.leftovers} left over. Report: ${path.join(OUT, 'report.json')}`);
for (const l of report.leftovers) console.log(`left over: ${l}`);
process.exit(report.summary.failed ? 1 : 0);
