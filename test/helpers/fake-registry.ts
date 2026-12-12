/**
 * A fake .IN registry for the tests: real RFC 5734 framing over real TLS with mutual
 * authentication (the handshake REQUIRES a client certificate signed by the test client CA),
 * listening on 127.0.0.1 only. State lives in memory: domains, contacts, hosts, transfers, the
 * poll queue. `next()` scripts the answer to the next command (desync, slow frames, bad frames,
 * error codes). `received` holds every frame the client sent, for the XSD check.
 */
import { randomBytes } from 'node:crypto';
import { SocketAddress, type AddressInfo } from 'node:net';
import tls from 'node:tls';

import { NS } from '../../src/namespaces.js';
import { child, children, esc, parseXml, textOf, type XmlElement } from '../../src/xml.js';
import type { Issued, Pki } from './certs.js';

export const CLIENT_ID = 'example_in';
export const PASSWORD = 'Ex4mple-Pass!';
export const OTHER_REGISTRAR = 'other_in';

export const DEFAULT_EXT = [NS.secDNS, NS.rgp, NS.idn, NS.fee, 'urn:ietf:params:xml:ns:launch-1.0'];
/** IDN tables the fake knows (a real registry publishes its own list). */
export const IDN_TABLES = new Set(['hi', 'bn']);
/** The registry's own names for them ("idn table hin_deva invalid for this tld" answered table "hi"). */
const IDN_TABLE_NAMES: Record<string, string> = { hi: 'hin_deva', bn: 'ben_beng' };
export const DEFAULT_OBJ = [NS.domain, NS.contact, NS.host];

export type Step =
  | 'wrongClTRID'
  | 'noClTRID'
  | 'garbage'
  | 'doctype'
  | 'oversize'
  | 'tinyFrame'
  | 'extraFrame'
  | 'silent'
  | 'close'
  | 'greetingAsAnswer'
  | { delayMs: number }
  | { trickleMs: number }
  | { code: number; msg?: string; reason?: string; value?: string }
  /** Run `fn` when the command arrives (another worker acting in between), then answer normally. */
  | { before: () => void };

interface Domain {
  name: string;
  roid: string;
  clID: string;
  registrant: string;
  contacts: Array<{ type: string; id: string }>;
  ns: string[];
  statuses: string[];
  rgp: string[];
  authInfo: string;
  crDate: Date;
  exDate: Date;
  upDate: Date | null;
  ds: Array<{ keyTag: string; alg: string; digestType: string; digest: string }>;
  transfer: { status: string; reID: string; reDate: Date; acID: string; acDate: Date } | null;
  idn: { table: string; uname: string } | null;
}

interface Contact {
  id: string;
  roid: string;
  clID: string;
  fields: Record<string, string | string[]>;
  statuses: string[];
  authInfo: string;
  crDate: Date;
}

interface Host {
  name: string;
  roid: string;
  clID: string;
  addrs: string[];
  statuses: string[];
  crDate: Date;
}

interface Session {
  socket: tls.TLSSocket;
  peerCN: string | null;
  clID: string | null;
  ext: Set<string>;
}

export interface FakeOptions {
  pki: Pki;
  serverCert?: Issued;
  extURIs?: string[];
  objURIs?: string[];
  maxSessions?: number;
  /** TLS server overrides (e.g. maxVersion). */
  tls?: tls.TlsOptions;
  /** Accept TCP but never answer TLS. */
  blackhole?: boolean;
  /** Registrar accounts (client ID → password); default: the test registrar only. */
  accounts?: Record<string, string>;
  /** Close a session after this many seconds without a frame (the registry's idle timeout); default off. */
  idleSeconds?: number;
}

const MSG: Record<number, string> = {
  1000: 'Command completed successfully',
  1001: 'Command completed successfully; action pending',
  1300: 'Command completed successfully; no messages',
  1301: 'Command completed successfully; ack to dequeue',
  1500: 'Command completed successfully; ending session',
  2001: 'Command syntax error',
  2002: 'Command use error',
  2003: 'Required parameter missing',
  2004: 'Parameter value range error',
  2005: 'Parameter value syntax error',
  2104: 'Billing failure',
  2106: 'Object is not eligible for transfer',
  2200: 'Authentication error',
  2201: 'Authorization error',
  2202: 'Invalid authorization information',
  2301: 'Object not pending transfer',
  2302: 'Object exists',
  2303: 'Object does not exist',
  2304: 'Object status prohibits operation',
  2305: 'Object association prohibits operation',
  2306: 'Parameter value policy error',
  2308: 'Data management policy violation',
  2400: 'Command failed',
  2500: 'Command failed; server closing connection',
  2501: 'Authentication error; server closing connection',
  2502: 'Session limit exceeded; server closing connection',
};

class Refusal extends Error {
  readonly code: number;
  readonly reason: string | undefined;
  constructor(code: number, reason?: string) {
    super(MSG[code] ?? 'error');
    this.code = code;
    this.reason = reason;
  }
}

const iso = (d: Date) => d.toISOString();
/** The registry keeps addresses parsed: any spelling of one address is the same address. */
const ipKey = (a: string) => {
  try {
    return new SocketAddress({ address: a, family: a.includes(':') ? 'ipv6' : 'ipv4' }).address;
  } catch {
    return a.toLowerCase();
  }
};
/** How OT&E writes an IPv6 address back: all eight groups, no "::" (2400:1234:0:0:5:6:7:8 for 2400:1234::5:6:7:8, run 2 of 12 Dec 2026). */
const expanded = (a: string) => {
  const k = ipKey(a);
  if (!k.includes(':') || k.includes('.')) return k;
  const [head = '', tail = ''] = k.split('::');
  const h = head ? head.split(':') : [];
  const t = k.includes('::') ? (tail ? tail.split(':') : []) : [];
  return [...h, ...Array<string>(8 - h.length - t.length).fill('0'), ...t].join(':');
};
const day = (d: Date) => d.toISOString().slice(0, 10);
const addYears = (d: Date, y: number) => {
  const out = new Date(d.getTime());
  out.setUTCFullYear(out.getUTCFullYear() + y);
  return out;
};

function frame(xml: string): Buffer {
  const body = Buffer.from(xml, 'utf8');
  const header = Buffer.alloc(4);
  header.writeUInt32BE(body.length + 4, 0);
  return Buffer.concat([header, body]);
}

export class FakeRegistry {
  readonly received: string[] = [];
  readonly commands: string[] = [];
  readonly domains = new Map<string, Domain>();
  readonly contacts = new Map<string, Contact>();
  readonly hosts = new Map<string, Host>();
  /** Poll queues by registrar. A message keeps the transfer data of the moment it was queued (as OT&E does). */
  readonly queues = new Map<string, Array<{ id: string; qDate: Date; msg: string; trnData: string }>>();
  readonly reserved = new Set<string>(['reserved.in']);
  /** Premium names and their create price (INR, the registry's currency). */
  readonly premium = new Map<string, string>([['premium.in', '2000.00']]);
  readonly sessions = new Set<Session>();
  extURIs: string[];
  objURIs: string[];
  maxSessions: number;
  port = 0;
  readonly host = 'localhost';
  private readonly server: tls.Server;
  private readonly steps: Array<Step | undefined> = [];
  private seq = 1000;
  private msgSeq = 1;
  /** Logins seen, for "did it log out / did it send anything after the fault". */
  logins = 0;
  logouts = 0;
  /** Registrar accounts: client ID → EPP password. A login with <newPW> changes the password. */
  readonly accounts: Map<string, string>;
  idleMs: number;

  /** The test registrar's EPP password. */
  get password(): string {
    return this.accounts.get(CLIENT_ID) ?? '';
  }

  set password(value: string) {
    this.accounts.set(CLIENT_ID, value);
  }

  private constructor(opts: FakeOptions) {
    this.extURIs = opts.extURIs ?? DEFAULT_EXT;
    this.objURIs = opts.objURIs ?? DEFAULT_OBJ;
    this.maxSessions = opts.maxSessions ?? 10;
    this.accounts = new Map(Object.entries(opts.accounts ?? { [CLIENT_ID]: PASSWORD }));
    this.idleMs = (opts.idleSeconds ?? 0) * 1000;
    const cert = opts.serverCert ?? opts.pki.server;
    this.server = tls.createServer({
      key: cert.key,
      cert: cert.cert,
      ca: opts.pki.clientCa.cert,
      requestCert: true,
      rejectUnauthorized: true,
      minVersion: 'TLSv1.2',
      ...opts.tls,
    });
    this.server.on('tlsClientError', () => undefined);
    this.server.on('secureConnection', (socket) => this.accept(socket));
  }

  static async start(opts: FakeOptions): Promise<FakeRegistry> {
    const fake = new FakeRegistry(opts);
    if (opts.blackhole) {
      // Replace TLS with a plain TCP listener that never speaks.
      const net = await import('node:net');
      const sockets = new Set<import('node:net').Socket>();
      const srv = net.createServer((s) => {
        sockets.add(s);
        s.on('error', () => undefined);
      });
      await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
      fake.port = (srv.address() as AddressInfo).port;
      fake.close = async () => {
        for (const s of sockets) s.destroy();
        await new Promise<void>((r) => srv.close(() => r()));
      };
      return fake;
    }
    await new Promise<void>((r) => fake.server.listen(0, '127.0.0.1', r));
    fake.port = (fake.server.address() as AddressInfo).port;
    return fake;
  }

  /** Script the answers to the next commands, in order (`undefined` = answer normally). */
  next(...steps: Array<Step | undefined>): void {
    this.steps.push(...steps);
  }

  /** Close every open session from the server side (an idle timeout). */
  dropSessions(): void {
    for (const s of this.sessions) s.socket.destroy();
  }

  async close(): Promise<void> {
    this.dropSessions();
    await new Promise<void>((r) => this.server.close(() => r()));
  }

  /** Add a domain directly (sponsor defaults to the test registrar). */
  seedDomain(name: string, over: Partial<Domain> = {}): Domain {
    const now = new Date();
    const d: Domain = {
      name,
      // The registry's form, as OT&E shows it: DO_<32 hex>-NIXI.
      roid: `DO_${randomBytes(16).toString('hex')}-NIXI`,
      clID: CLIENT_ID,
      registrant: 'ex_c1',
      contacts: [],
      ns: [],
      statuses: ['ok'],
      rgp: [],
      authInfo: 'Seed-Auth1!',
      crDate: now,
      exDate: addYears(now, 1),
      upDate: null,
      ds: [],
      transfer: null,
      idn: null,
      ...over,
    };
    // Contact ids are stored in lower case (OT&E, 12 Dec 2026).
    d.registrant = d.registrant.toLowerCase();
    d.contacts = d.contacts.map((c) => ({ type: c.type, id: c.id.toLowerCase() }));
    this.domains.set(name, d);
    return d;
  }

  seedContact(id: string, clID = CLIENT_ID): void {
    id = id.toLowerCase();
    this.contacts.set(id, { id, roid: `C${++this.seq}-IN`, clID, fields: { name: 'Seed Person', street: ['1 Example Road'], city: 'Example City', cc: 'IN', voice: '+91.1234567890', email: 'seed@example.in' }, statuses: ['ok'], authInfo: 'Seed-Auth1!', crDate: new Date() });
  }

  /** Add a host object directly (sponsor defaults to the test registrar). */
  seedHost(name: string, clID = CLIENT_ID, addrs: string[] = []): void {
    this.hosts.set(name, { name, roid: `H${++this.seq}-IN`, clID, addrs, statuses: ['ok'], crDate: new Date() });
  }

  /** Queue a poll message for a registrar (default: the test registrar). */
  enqueue(msg: string, clID = CLIENT_ID, trnData = ''): void {
    const q = this.queues.get(clID) ?? [];
    q.push({ id: String(this.msgSeq++), qDate: new Date(), msg, trnData });
    this.queues.set(clID, q);
  }

  /** The messages OT&E queues for a transfer: to the gaining registrar first, then to the losing one. */
  private transferNotice(d: Domain, verb: 'REJECTED' | 'COMPLETED' | 'ABORTED', gaining: string, losing: string): void {
    const t = this.trnData(d);
    for (const to of [gaining, losing]) this.enqueue(`Transfer of domain: ${d.name} has been ${verb}`, to, t);
  }

  // ─── wire ──────────────────────────────────────────────────────────────

  private greeting(): string {
    const obj = this.objURIs.map((u) => `<objURI>${u}</objURI>`).join('');
    const ext = this.extURIs.length ? `<svcExtension>${this.extURIs.map((u) => `<extURI>${u}</extURI>`).join('')}</svcExtension>` : '';
    return `<?xml version="1.0" encoding="UTF-8"?><epp xmlns="${NS.epp}"><greeting><svID>nixi EPP Server - test</svID><svDate>${iso(new Date())}</svDate><svcMenu><version>1.0</version><lang>en</lang>${obj}${ext}</svcMenu><dcp><access><all/></access><statement><purpose><admin/><prov/></purpose><recipient><ours/></recipient><retention><stated/></retention></statement></dcp></greeting></epp>`;
  }

  private accept(socket: tls.TLSSocket): void {
    const peer = socket.getPeerCertificate();
    const session: Session = { socket, peerCN: (peer?.subject?.CN as string | undefined) ?? null, clID: null, ext: new Set() };
    this.sessions.add(session);
    let idle: NodeJS.Timeout | null = null;
    const arm = () => {
      if (idle) clearTimeout(idle);
      if (this.idleMs > 0) idle = setTimeout(() => socket.end(), this.idleMs);
    };
    socket.on('close', () => {
      if (idle) clearTimeout(idle);
      this.sessions.delete(session);
    });
    socket.on('error', () => undefined);
    socket.write(frame(this.greeting()));
    arm();
    let buf = Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => {
      arm();
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 4) {
        const total = buf.readUInt32BE(0);
        if (buf.length < total) break;
        const xml = buf.subarray(4, total).toString('utf8');
        buf = buf.subarray(total);
        this.received.push(xml);
        this.onFrame(session, xml);
      }
    });
  }

  private onFrame(session: Session, xml: string): void {
    let root: XmlElement;
    try {
      root = parseXml(xml);
    } catch {
      this.send(session, this.response(2001, null));
      return;
    }
    if (child(root, NS.epp, 'hello')) {
      this.send(session, this.greeting());
      return;
    }
    const cmd = child(root, NS.epp, 'command');
    const clTRID = textOf(cmd, NS.epp, 'clTRID');
    const opEl = cmd?.children.find((c) => c.ns === NS.epp && c.name !== 'clTRID' && c.name !== 'extension') ?? null;
    const extEl = child(cmd, NS.epp, 'extension');
    const name = this.commandName(opEl);
    this.commands.push(name);
    let step = this.steps.shift();
    if (step && typeof step === 'object' && 'before' in step) {
      step.before();
      step = undefined;
    }
    let answer: string;
    if (step && typeof step === 'object' && 'code' in step) {
      answer = this.response(step.code, clTRID, '', '', step.reason, step.msg, step.value);
    } else {
      try {
        answer = this.dispatch(session, name, opEl, extEl, clTRID);
      } catch (err) {
        if (err instanceof Refusal) answer = this.response(err.code, clTRID, '', '', err.reason);
        else throw err;
      }
    }
    this.deliver(session, answer, step, clTRID);
  }

  private deliver(session: Session, answer: string, step: Step | undefined, clTRID: string | null): void {
    const s = session.socket;
    if (step === undefined || (typeof step === 'object' && 'code' in step)) {
      this.send(session, answer);
      if (step && typeof step === 'object' && 'code' in step && step.code >= 2500) s.end();
      return;
    }
    if (step === 'wrongClTRID') this.send(session, clTRID ? answer.replace(`<clTRID>${esc(clTRID)}</clTRID>`, '<clTRID>SOMEONE-ELSE-1</clTRID>') : answer);
    else if (step === 'noClTRID') this.send(session, clTRID ? answer.replace(`<clTRID>${esc(clTRID)}</clTRID>`, '') : answer);
    else if (step === 'garbage') this.send(session, 'this is not XML <<<');
    else if (step === 'doctype') this.send(session, `<?xml version="1.0"?><!DOCTYPE epp [<!ENTITY x SYSTEM "file:///etc/passwd">]><epp xmlns="${NS.epp}"><response><result code="1000"><msg>&x;</msg></result></response></epp>`);
    else if (step === 'oversize') {
      const h = Buffer.alloc(4);
      h.writeUInt32BE(5 * 1024 * 1024, 0);
      s.write(Buffer.concat([h, Buffer.from('<epp')]));
    } else if (step === 'tinyFrame') {
      const h = Buffer.alloc(4);
      h.writeUInt32BE(3, 0);
      s.write(h);
    } else if (step === 'extraFrame') {
      this.send(session, answer);
      this.send(session, answer);
    } else if (step === 'silent') {
      // never answer
    } else if (step === 'close') s.destroy();
    else if (step === 'greetingAsAnswer') this.send(session, this.greeting());
    else if ('delayMs' in step) setTimeout(() => this.send(session, answer), step.delayMs);
    else if ('trickleMs' in step) {
      const bytes = frame(answer);
      let i = 0;
      const tick = () => {
        if (s.destroyed || i >= bytes.length) return;
        s.write(bytes.subarray(i, i + 1));
        i++;
        setTimeout(tick, step.trickleMs);
      };
      tick();
    }
  }

  private send(session: Session, xml: string): void {
    if (!session.socket.destroyed) session.socket.write(frame(xml));
  }

  private commandName(op: XmlElement | null): string {
    if (!op) return 'unknown';
    if (op.name === 'login' || op.name === 'logout' || op.name === 'poll') return op.name === 'poll' ? `poll:${op.attrs.op}` : op.name;
    const obj = op.children[0];
    const objName = obj?.ns === NS.domain ? 'domain' : obj?.ns === NS.contact ? 'contact' : obj?.ns === NS.host ? 'host' : 'unknown';
    return op.name === 'transfer' ? `${objName}:transfer:${op.attrs.op}` : `${objName}:${op.name}`;
  }

  response(code: number, clTRID: string | null, resData = '', extension = '', reason?: string, msg?: string, value?: string, msgQ = ''): string {
    // OT&E puts its reason in <result><value><msg> (measured 12 Dec 2026).
    const val = `${value ? `<value>${value}</value>` : ''}${reason ? `<value><msg>${esc(reason)}</msg></value>` : ''}`;
    return `<?xml version="1.0" encoding="UTF-8"?><epp xmlns="${NS.epp}"><response><result code="${code}"><msg>${esc(msg ?? MSG[code] ?? 'error')}</msg>${val}</result>${msgQ}${resData ? `<resData>${resData}</resData>` : ''}${extension ? `<extension>${extension}</extension>` : ''}<trID>${clTRID ? `<clTRID>${esc(clTRID)}</clTRID>` : ''}<svTRID>SV-${randomBytes(6).toString('hex')}</svTRID></trID></response></epp>`;
  }

  // ─── commands ──────────────────────────────────────────────────────────

  private dispatch(s: Session, name: string, op: XmlElement | null, ext: XmlElement | null, clTRID: string | null): string {
    if (name === 'login') return this.login(s, op!, clTRID);
    if (!s.clID) throw new Refusal(2002, 'log in first');
    if (name === 'logout') {
      this.logouts++;
      const out = this.response(1500, clTRID);
      setImmediate(() => s.socket.end());
      return out;
    }
    const obj = op?.children[0] ?? null;
    const me = s.clID;
    const fee = (n: string) => (s.ext.has(NS.fee) ? child(ext, NS.fee, n) : null);
    switch (name) {
      case 'domain:check': {
        const names = children(obj, NS.domain, 'name').map((e) => e.text.trim());
        const cd = names
          .map((n) => {
            const taken = this.domains.has(n) || this.reserved.has(n);
            return `<domain:cd><domain:name avail="${taken ? 0 : 1}">${esc(n)}</domain:name>${taken ? `<domain:reason>${this.reserved.has(n) ? 'Reserved' : 'In use'}</domain:reason>` : ''}</domain:cd>`;
          })
          .join('');
        const fc = fee('check');
        let feeExt = '';
        if (fc) {
          const cds = children(fc, NS.fee, 'domain')
            .map((d) => {
              const n = textOf(d, NS.fee, 'name') ?? '';
              const command = textOf(d, NS.fee, 'command') ?? 'create';
              const years = Number(textOf(d, NS.fee, 'period') ?? '1');
              const premium = this.premium.get(n);
              // Measured on OT&E (12 Dec 2026): INR, class standard, whole rupees: 500 a year for
              // create, renew and transfer, 1500 for a restore. Descriptions as in the guide.
              const what: Record<string, string> = { create: 'Domain registration (per year)', renew: 'Domain renewal (per year)', transfer: 'Domain transfer (per year)', restore: 'Domain Restore' };
              const fees =
                premium && command === 'create'
                  ? `<fee:fee description="Domain registration (per year)" refundable="1" grace-period="P5D">${premium}</fee:fee>`
                  : `<fee:fee description="${what[command] ?? 'Fee'}">${command === 'restore' ? 1500 : 500 * years}</fee:fee>`;
              return `<fee:cd><fee:name>${esc(n)}</fee:name><fee:currency>INR</fee:currency><fee:command>${esc(command)}</fee:command><fee:period unit="y">${years}</fee:period>${fees}<fee:class>${premium && command === 'create' ? 'premium' : 'standard'}</fee:class></fee:cd>`;
            })
            .join('');
          feeExt = `<fee:chkData xmlns:fee="${NS.fee}">${cds}</fee:chkData>`;
        }
        return this.response(1000, clTRID, `<domain:chkData xmlns:domain="${NS.domain}">${cd}</domain:chkData>`, feeExt);
      }
      case 'domain:info': {
        const n = textOf(obj, NS.domain, 'name') ?? '';
        const d = this.domains.get(n);
        if (!d) throw new Refusal(2303, '#20008 - domain object not found using search term');
        const pw = textOf(child(obj, NS.domain, 'authInfo'), NS.domain, 'pw');
        const sponsor = d.clID === me;
        if (!sponsor && pw !== null && pw !== d.authInfo) throw new Refusal(2202);
        const full = sponsor || pw === d.authInfo;
        const status = d.statuses.map((x) => `<domain:status s="${x}"/>`).join('');
        const contacts = full ? d.contacts.map((c) => `<domain:contact type="${c.type}">${esc(c.id)}</domain:contact>`).join('') : '';
        const ns = full && d.ns.length ? `<domain:ns>${d.ns.map((h) => `<domain:hostObj>${esc(h)}</domain:hostObj>`).join('')}</domain:ns>` : '';
        const subs = [...this.hosts.values()].filter((h) => h.name.endsWith(`.${d.name}`)).map((h) => `<domain:host>${esc(h.name)}</domain:host>`).join('');
        const body = `<domain:infData xmlns:domain="${NS.domain}"><domain:name>${esc(d.name)}</domain:name><domain:roid>${d.roid}</domain:roid>${status}${full ? `<domain:registrant>${esc(d.registrant)}</domain:registrant>` : ''}${contacts}${ns}${full ? subs : ''}<domain:clID>${esc(d.clID)}</domain:clID><domain:crID>${esc(d.clID)}</domain:crID><domain:crDate>${iso(d.crDate)}</domain:crDate>${d.upDate ? `<domain:upID>${esc(d.clID)}</domain:upID><domain:upDate>${iso(d.upDate)}</domain:upDate>` : ''}<domain:exDate>${iso(d.exDate)}</domain:exDate>${full ? `<domain:authInfo><domain:pw>${esc(d.authInfo)}</domain:pw></domain:authInfo>` : ''}</domain:infData>`;
        let extOut = '';
        if (d.ds.length && s.ext.has(NS.secDNS)) {
          extOut += `<secDNS:infData xmlns:secDNS="${NS.secDNS}">${d.ds.map((r) => `<secDNS:dsData><secDNS:keyTag>${r.keyTag}</secDNS:keyTag><secDNS:alg>${r.alg}</secDNS:alg><secDNS:digestType>${r.digestType}</secDNS:digestType><secDNS:digest>${r.digest}</secDNS:digest></secDNS:dsData>`).join('')}</secDNS:infData>`;
        }
        if (d.idn && s.ext.has(NS.idn)) extOut += `<idn:data xmlns:idn="${NS.idn}"><idn:table>${esc(d.idn.table)}</idn:table><idn:uname>${esc(d.idn.uname)}</idn:uname></idn:data>`;
        if (d.rgp.length && s.ext.has(NS.rgp)) extOut += `<rgp:infData xmlns:rgp="${NS.rgp}">${d.rgp.map((x) => `<rgp:rgpStatus s="${x}"/>`).join('')}</rgp:infData>`;
        return this.response(1000, clTRID, body, extOut);
      }
      case 'domain:create': {
        const n = textOf(obj, NS.domain, 'name') ?? '';
        if (this.domains.has(n)) throw new Refusal(2302, 'this domain name already exists in the registry');
        if (this.reserved.has(n)) throw new Refusal(2308, `registration of domain ${n} is restricted by policy "Reserved"`);
        const years = Number(textOf(obj, NS.domain, 'period') ?? '1');
        const registrant = (textOf(obj, NS.domain, 'registrant') ?? '').toLowerCase();
        if (!this.contacts.has(registrant)) throw new Refusal(2308, 'domain registrant references a nonexistent contact id');
        const contacts = children(obj, NS.domain, 'contact').map((c) => ({ type: c.attrs.type ?? '', id: c.text.trim().toLowerCase() }));
        for (const c of contacts) if (!this.contacts.has(c.id)) throw new Refusal(2303, `contact object not found using ${c.id}`);
        const ns = children(child(obj, NS.domain, 'ns'), NS.domain, 'hostObj').map((h) => h.text.trim());
        for (const h of ns) if (!this.hosts.has(h)) throw new Refusal(2308, 'host association mapping references a nonexistent host name');
        const idnData = child(ext, NS.idn, 'data');
        const tld = n.slice(n.lastIndexOf('.') + 1);
        if (idnData) {
          const table = textOf(idnData, NS.idn, 'table') ?? '';
          if (!IDN_TABLES.has(table)) throw new Refusal(2308, 'domain creation request references a nonexistent IDN table');
          // Measured on OT&E (12 Dec 2026): .in refuses table "hi", which the registry calls hin_deva;
          // .भारत takes it, but not Devanagari digits in the label (that code was not reported: 2004 here).
          if (tld === 'in') throw new Refusal(2004, `idn table ${IDN_TABLE_NAMES[table] ?? table} invalid for this tld`);
          const uname = textOf(idnData, NS.idn, 'uname') ?? '';
          if (/[\u0966-\u096F]/.test(uname)) throw new Refusal(2004, `invalid idn ${uname} for table ${IDN_TABLE_NAMES[table] ?? table}`);
        } else if (n.split('.').some((l) => l.startsWith('xn--'))) {
          // Measured on OT&E for .in and .भारत (12 Dec 2026).
          throw new Refusal(2004, 'idn_table required for idn');
        }
        const premium = this.premium.get(n);
        const fc = fee('create');
        if (premium) {
          if (!fc) throw new Refusal(2004, 'Must pass Fee extension data to complete this operation');
          const given = children(fc, NS.fee, 'fee').reduce((a, f) => a + Number(f.text), 0);
          if (given < Number(premium)) throw new Refusal(2004, `Fee mismatch. Server assessed a total fee of ${premium} INR, client provided ${given} INR.`);
        }
        const now = new Date();
        const d = this.seedDomain(n, {
          clID: me,
          registrant,
          contacts,
          ns,
          authInfo: textOf(child(obj, NS.domain, 'authInfo'), NS.domain, 'pw') ?? '',
          crDate: now,
          exDate: addYears(now, years),
          // Measured on OT&E: a new domain without name servers is ok + inactive, in addPeriod.
          statuses: n.startsWith('pending-') ? ['pendingCreate'] : ns.length ? ['ok'] : ['ok', 'inactive'],
          rgp: ['addPeriod'],
          idn: idnData ? { table: textOf(idnData, NS.idn, 'table') ?? '', uname: textOf(idnData, NS.idn, 'uname') ?? '' } : null,
          ds: children(child(ext, NS.secDNS, 'create'), NS.secDNS, 'dsData').map((r) => ({
            keyTag: textOf(r, NS.secDNS, 'keyTag') ?? '',
            alg: textOf(r, NS.secDNS, 'alg') ?? '',
            digestType: textOf(r, NS.secDNS, 'digestType') ?? '',
            digest: textOf(r, NS.secDNS, 'digest') ?? '',
          })),
        });
        const feeOut = premium && fc ? `<fee:creData xmlns:fee="${NS.fee}"><fee:currency>INR</fee:currency><fee:fee applied="immediate" description="Registration fee">${premium}</fee:fee></fee:creData>` : '';
        return this.response(n.startsWith('pending-') ? 1001 : 1000, clTRID, `<domain:creData xmlns:domain="${NS.domain}"><domain:name>${esc(n)}</domain:name><domain:crDate>${iso(d.crDate)}</domain:crDate><domain:exDate>${iso(d.exDate)}</domain:exDate></domain:creData>`, feeOut);
      }
      case 'domain:renew': {
        const d = this.sponsored(obj, me);
        const cur = textOf(obj, NS.domain, 'curExpDate');
        // Measured on OT&E (12 Dec 2026): a stale curExpDate is 2004 with this reason.
        if (cur !== day(d.exDate)) throw new Refusal(2004, `cannot renew ${d.name} - incorrect expiry date: ${d.exDate.toISOString().replace('T', ' ').replace('Z', '')}000 vs ${cur} 00:00:00`);
        const years = Number(textOf(obj, NS.domain, 'period') ?? '1');
        const ex = addYears(d.exDate, years);
        if (ex.getTime() > addYears(new Date(), 10).getTime()) throw new Refusal(2004);
        d.exDate = ex;
        d.rgp = ['renewPeriod'];
        return this.response(1000, clTRID, `<domain:renData xmlns:domain="${NS.domain}"><domain:name>${esc(d.name)}</domain:name><domain:exDate>${iso(d.exDate)}</domain:exDate></domain:renData>`);
      }
      case 'domain:update':
        return this.domainUpdate(obj, ext, s, clTRID);
      case 'domain:delete': {
        const d = this.sponsored(obj, me);
        if (d.statuses.includes('clientDeleteProhibited')) throw new Refusal(2304);
        // Measured on OT&E: inside addPeriod the delete is 1000 and the name is gone; otherwise 1001.
        if (d.rgp.includes('addPeriod')) {
          this.domains.delete(d.name);
          return this.response(1000, clTRID);
        }
        // Measured on OT&E: these statuses (inactive stays when the domain has no name server).
        d.statuses = ['serverUpdateProhibited', 'serverTransferProhibited', 'serverHold', 'pendingDelete', ...(d.ns.length ? [] : ['inactive'])];
        d.rgp = ['redemptionPeriod'];
        return this.response(1001, clTRID);
      }
      case 'domain:transfer:request': {
        const n = textOf(obj, NS.domain, 'name') ?? '';
        const d = this.domains.get(n);
        if (!d) throw new Refusal(2303);
        if (d.clID === me) throw new Refusal(2106, 'the domain is already sponsored by this registrar');
        if (textOf(child(obj, NS.domain, 'authInfo'), NS.domain, 'pw') !== d.authInfo) throw new Refusal(2202);
        if (d.statuses.includes('clientTransferProhibited')) throw new Refusal(2304);
        const now = new Date();
        d.transfer = { status: 'pending', reID: me, reDate: now, acID: d.clID, acDate: new Date(now.getTime() + 5 * 86_400_000) };
        // Measured on OT&E: only the losing registrar is told of a request.
        this.enqueue(`Transfer request (${n} / ${d.roid}).`, d.clID, this.trnData(d));
        return this.response(1001, clTRID, this.trnData(d));
      }
      case 'domain:transfer:query': {
        const d = this.domains.get(textOf(obj, NS.domain, 'name') ?? '');
        if (!d) throw new Refusal(2303);
        if (!d.transfer) throw new Refusal(2301);
        return this.response(1000, clTRID, this.trnData(d));
      }
      case 'domain:transfer:approve':
      case 'domain:transfer:reject': {
        const d = this.sponsored(obj, me);
        if (!d.transfer || d.transfer.status !== 'pending') throw new Refusal(2301);
        const losing = d.clID;
        if (name.endsWith('approve')) {
          d.transfer.status = 'clientApproved';
          d.clID = d.transfer.reID;
          d.exDate = addYears(d.exDate, 1);
          // A transferred domain is out of its add grace: its delete is 1001 (measured on OT&E).
          d.rgp = [];
          this.transferNotice(d, 'COMPLETED', d.transfer.reID, losing);
        } else {
          d.transfer.status = 'clientRejected';
          this.transferNotice(d, 'REJECTED', d.transfer.reID, losing);
        }
        return this.response(1000, clTRID, this.trnData(d));
      }
      case 'domain:transfer:cancel': {
        const d = this.domains.get(textOf(obj, NS.domain, 'name') ?? '');
        if (!d) throw new Refusal(2303);
        if (!d.transfer || d.transfer.status !== 'pending' || d.transfer.reID !== me) throw new Refusal(2301);
        d.transfer.status = 'clientCancelled';
        this.transferNotice(d, 'ABORTED', me, d.clID);
        return this.response(1000, clTRID, this.trnData(d));
      }
      case 'contact:check': {
        const ids = children(obj, NS.contact, 'id').map((e) => e.text.trim());
        const cd = ids.map((id) => `<contact:cd><contact:id avail="${this.contacts.has(id.toLowerCase()) ? 0 : 1}">${esc(id)}</contact:id></contact:cd>`).join('');
        return this.response(1000, clTRID, `<contact:chkData xmlns:contact="${NS.contact}">${cd}</contact:chkData>`);
      }
      case 'contact:create': {
        // Stored, and answered, in lower case (OT&E: OK_V2XZ… came back as ok_v2xz…).
        const id = (textOf(obj, NS.contact, 'id') ?? '').toLowerCase();
        if (this.contacts.has(id)) throw new Refusal(2302, 'non-unique contact-id');
        const pi = child(obj, NS.contact, 'postalInfo');
        const addr = child(pi, NS.contact, 'addr');
        for (const t of [...addr!.children, ...pi!.children]) {
          if (t.children.length === 0 && /[^\x20-\x7E]/.test(t.text)) throw new Refusal(2005, `${t.name}: string contains non-ASCII characters`);
        }
        const fields: Record<string, string | string[]> = { street: children(addr, NS.contact, 'street').map((x) => x.text) };
        for (const k of ['name', 'org']) if (textOf(pi, NS.contact, k)) fields[k] = textOf(pi, NS.contact, k)!;
        for (const k of ['city', 'sp', 'pc', 'cc']) if (textOf(addr, NS.contact, k)) fields[k] = textOf(addr, NS.contact, k)!;
        for (const k of ['voice', 'fax', 'email']) if (textOf(obj, NS.contact, k)) fields[k] = textOf(obj, NS.contact, k)!;
        const c: Contact = { id, roid: `C${++this.seq}-IN`, clID: me, fields, statuses: ['ok'], authInfo: textOf(child(obj, NS.contact, 'authInfo'), NS.contact, 'pw') ?? '', crDate: new Date() };
        this.contacts.set(id, c);
        return this.response(1000, clTRID, `<contact:creData xmlns:contact="${NS.contact}"><contact:id>${esc(id)}</contact:id><contact:crDate>${iso(c.crDate)}</contact:crDate></contact:creData>`);
      }
      case 'contact:info': {
        const c = this.contacts.get((textOf(obj, NS.contact, 'id') ?? '').toLowerCase());
        if (!c) throw new Refusal(2303, 'contact object not found');
        const f = c.fields;
        const opt = (k: string) => (f[k] ? `<contact:${k}>${esc(String(f[k]))}</contact:${k}>` : '');
        const street = ((f.street as string[]) ?? []).map((x) => `<contact:street>${esc(x)}</contact:street>`).join('');
        const body = `<contact:infData xmlns:contact="${NS.contact}"><contact:id>${esc(c.id)}</contact:id><contact:roid>${c.roid}</contact:roid>${c.statuses.map((x) => `<contact:status s="${x}"/>`).join('')}<contact:postalInfo type="int">${opt('name')}${opt('org')}<contact:addr>${street}${opt('city')}${opt('sp')}${opt('pc')}${opt('cc')}</contact:addr></contact:postalInfo>${opt('voice')}${opt('fax')}${opt('email')}<contact:clID>${esc(c.clID)}</contact:clID><contact:crID>${esc(c.clID)}</contact:crID><contact:crDate>${iso(c.crDate)}</contact:crDate>${c.clID === me ? `<contact:authInfo><contact:pw>${esc(c.authInfo)}</contact:pw></contact:authInfo>` : ''}</contact:infData>`;
        return this.response(1000, clTRID, body);
      }
      case 'contact:update': {
        const c = this.contacts.get((textOf(obj, NS.contact, 'id') ?? '').toLowerCase());
        if (!c) throw new Refusal(2303);
        if (c.clID !== me) throw new Refusal(2201);
        for (const st of children(child(obj, NS.contact, 'rem'), NS.contact, 'status')) c.statuses = c.statuses.filter((x) => x !== st.attrs.s);
        for (const st of children(child(obj, NS.contact, 'add'), NS.contact, 'status')) c.statuses.push(st.attrs.s!);
        const chg = child(obj, NS.contact, 'chg');
        const pi = child(chg, NS.contact, 'postalInfo');
        if (pi) {
          for (const k of ['name', 'org']) if (child(pi, NS.contact, k)) c.fields[k] = textOf(pi, NS.contact, k) ?? '';
          const addr = child(pi, NS.contact, 'addr');
          if (addr) {
            c.fields.street = children(addr, NS.contact, 'street').map((x) => x.text);
            for (const k of ['city', 'sp', 'pc', 'cc']) c.fields[k] = textOf(addr, NS.contact, k) ?? '';
          }
        }
        for (const k of ['voice', 'fax', 'email']) if (child(chg, NS.contact, k)) c.fields[k] = textOf(chg, NS.contact, k) ?? '';
        const pw = textOf(child(chg, NS.contact, 'authInfo'), NS.contact, 'pw');
        if (pw) c.authInfo = pw;
        return this.response(1000, clTRID);
      }
      case 'contact:delete': {
        const id = (textOf(obj, NS.contact, 'id') ?? '').toLowerCase();
        const c = this.contacts.get(id);
        if (!c) throw new Refusal(2303);
        // Measured on OT&E: the reason names the contact.
        for (const d of this.domains.values()) if (d.registrant === id || d.contacts.some((x) => x.id === id)) throw new Refusal(2305, `object ${id} is still in use`);
        this.contacts.delete(id);
        return this.response(1000, clTRID);
      }
      case 'host:check': {
        const names = children(obj, NS.host, 'name').map((e) => e.text.trim());
        const cd = names.map((n) => `<host:cd><host:name avail="${this.hosts.has(n) ? 0 : 1}">${esc(n)}</host:name></host:cd>`).join('');
        return this.response(1000, clTRID, `<host:chkData xmlns:host="${NS.host}">${cd}</host:chkData>`);
      }
      case 'host:create': {
        const n = textOf(obj, NS.host, 'name') ?? '';
        if (this.hosts.has(n)) throw new Refusal(2302, 'non-unique host name');
        const addrs = children(obj, NS.host, 'addr').map((a) => a.text.trim());
        // Measured on OT&E (12 Dec 2026).
        for (const a of addrs) if (a.startsWith('192.0.2.')) throw new Refusal(2306, `address ${a} forbidden by rule for 192.0.2.0/24, Reserved for TEST-NET-1 RFC5737`);
        if (!addrs.length && (n.endsWith('.in') || n.endsWith('.xn--h2brj9c'))) throw new Refusal(2308, `host ${n} requires glue`);
        const h: Host = { name: n, roid: `H${++this.seq}-IN`, clID: me, addrs, statuses: ['ok'], crDate: new Date() };
        this.hosts.set(n, h);
        return this.response(1000, clTRID, `<host:creData xmlns:host="${NS.host}"><host:name>${esc(n)}</host:name><host:crDate>${iso(h.crDate)}</host:crDate></host:creData>`);
      }
      case 'host:info': {
        const h = this.hosts.get(textOf(obj, NS.host, 'name') ?? '');
        if (!h) throw new Refusal(2303, '#20014 - host object not found using search term');
        const addrs = h.addrs.map((a) => `<host:addr ip="${a.includes(':') ? 'v6' : 'v4'}">${expanded(a)}</host:addr>`).join('');
        return this.response(1000, clTRID, `<host:infData xmlns:host="${NS.host}"><host:name>${esc(h.name)}</host:name><host:roid>${h.roid}</host:roid>${h.statuses.map((x) => `<host:status s="${x}"/>`).join('')}${addrs}<host:clID>${esc(h.clID)}</host:clID><host:crID>${esc(h.clID)}</host:crID><host:crDate>${iso(h.crDate)}</host:crDate></host:infData>`);
      }
      case 'host:update': {
        const h = this.hosts.get(textOf(obj, NS.host, 'name') ?? '');
        if (!h) throw new Refusal(2303);
        for (const a of children(child(obj, NS.host, 'rem'), NS.host, 'addr')) h.addrs = h.addrs.filter((x) => ipKey(x) !== ipKey(a.text.trim()));
        for (const a of children(child(obj, NS.host, 'add'), NS.host, 'addr')) {
          if (h.addrs.some((x) => ipKey(x) === ipKey(a.text.trim()))) throw new Refusal(2302, 'host - address association already exists');
          h.addrs.push(a.text.trim());
        }
        for (const st of children(child(obj, NS.host, 'rem'), NS.host, 'status')) h.statuses = h.statuses.filter((x) => x !== st.attrs.s);
        for (const st of children(child(obj, NS.host, 'add'), NS.host, 'status')) h.statuses.push(st.attrs.s!);
        const newName = textOf(child(obj, NS.host, 'chg'), NS.host, 'name');
        if (newName) {
          this.hosts.delete(h.name);
          h.name = newName;
          this.hosts.set(newName, h);
        }
        return this.response(1000, clTRID);
      }
      case 'host:delete': {
        const n = textOf(obj, NS.host, 'name') ?? '';
        if (!this.hosts.has(n)) throw new Refusal(2303);
        for (const d of this.domains.values()) if (d.ns.includes(n)) throw new Refusal(2305, 'host is still in use');
        this.hosts.delete(n);
        return this.response(1000, clTRID);
      }
      case 'poll:req': {
        const q = this.queues.get(me) ?? [];
        const m = q[0];
        if (!m) return this.response(1300, clTRID);
        return this.response(1301, clTRID, m.trnData, '', undefined, undefined, undefined, `<msgQ count="${q.length}" id="${m.id}"><qDate>${iso(m.qDate)}</qDate><msg>${esc(m.msg)}</msg></msgQ>`);
      }
      case 'poll:ack': {
        const id = op!.attrs.msgID;
        const q = this.queues.get(me) ?? [];
        const i = q.findIndex((m) => m.id === id);
        if (i < 0) throw new Refusal(2303, 'message not found');
        q.splice(i, 1);
        const next = q[0];
        return this.response(1000, clTRID, '', '', undefined, undefined, undefined, `<msgQ count="${q.length}"${next ? ` id="${next.id}"` : ''}/>`);
      }
      default:
        throw new Refusal(2101, `unimplemented ${name}`);
    }
  }

  private login(s: Session, op: XmlElement, clTRID: string | null): string {
    if (s.clID) throw new Refusal(2002, 'already logged in');
    const clID = textOf(op, NS.epp, 'clID');
    const pw = textOf(op, NS.epp, 'pw');
    const loggedIn = [...this.sessions].filter((x) => x.clID).length;
    if (loggedIn >= this.maxSessions) {
      setImmediate(() => s.socket.end());
      return this.response(2502, clTRID);
    }
    if (clID === null || !this.accounts.has(clID) || pw !== this.accounts.get(clID)) return this.response(2200, clTRID);
    const newPW = textOf(op, NS.epp, 'newPW');
    if (newPW !== null && (newPW.length < 6 || newPW.length > 16)) return this.response(2005, clTRID, '', '', 'newPW must be 6 to 16 characters');
    if (s.peerCN !== clID) return this.response(2200, clTRID, '', '', undefined, 'clID provided does not match certificate commonName field');
    if (newPW !== null) this.accounts.set(clID, newPW);
    s.clID = clID;
    s.ext = new Set(children(child(child(op, NS.epp, 'svcs'), NS.epp, 'svcExtension'), NS.epp, 'extURI').map((e) => e.text.trim()));
    this.logins++;
    return this.response(1000, clTRID);
  }

  private sponsored(obj: XmlElement | null, me: string): Domain {
    const d = this.domains.get(textOf(obj, NS.domain, 'name') ?? '');
    if (!d) throw new Refusal(2303, 'domain object not found');
    if (d.clID !== me) throw new Refusal(2201, 'not authorized to access domain object');
    return d;
  }

  private trnData(d: Domain): string {
    const t = d.transfer!;
    return `<domain:trnData xmlns:domain="${NS.domain}"><domain:name>${esc(d.name)}</domain:name><domain:trStatus>${t.status}</domain:trStatus><domain:reID>${esc(t.reID)}</domain:reID><domain:reDate>${iso(t.reDate)}</domain:reDate><domain:acID>${esc(t.acID)}</domain:acID><domain:acDate>${iso(t.acDate)}</domain:acDate><domain:exDate>${iso(d.exDate)}</domain:exDate></domain:trnData>`;
  }

  private domainUpdate(obj: XmlElement | null, ext: XmlElement | null, s: Session, clTRID: string | null): string {
    const d = this.sponsored(obj, s.clID!);
    const add = child(obj, NS.domain, 'add');
    const rem = child(obj, NS.domain, 'rem');
    const chg = child(obj, NS.domain, 'chg');
    const rgp = child(child(ext, NS.rgp, 'update'), NS.rgp, 'restore');
    if (rgp) {
      if (rgp.attrs.op === 'request') {
        if (!d.rgp.includes('redemptionPeriod')) throw new Refusal(2304, 'the domain is not in redemptionPeriod');
        d.rgp = ['pendingRestore'];
        return this.response(1000, clTRID, '', s.ext.has(NS.rgp) ? `<rgp:upData xmlns:rgp="${NS.rgp}"><rgp:rgpStatus s="pendingRestore"/></rgp:upData>` : '');
      }
      if (!d.rgp.includes('pendingRestore')) throw new Refusal(2304, 'the domain is not pendingRestore');
      d.rgp = [];
      // Measured on OT&E: ok, plus inactive for a domain without name servers.
      d.statuses = d.ns.length ? ['ok'] : ['ok', 'inactive'];
      return this.response(1000, clTRID);
    }
    if (d.statuses.includes('serverUpdateProhibited')) throw new Refusal(2304, 'object status prohibits operation');
    const removing = children(rem, NS.domain, 'status').map((x) => x.attrs.s);
    if (d.statuses.includes('clientUpdateProhibited') && !removing.includes('clientUpdateProhibited')) throw new Refusal(2304);
    // The registry's order: removals, then changes, then additions.
    for (const st of removing) d.statuses = d.statuses.filter((x) => x !== st);
    for (const h of children(child(rem, NS.domain, 'ns'), NS.domain, 'hostObj')) d.ns = d.ns.filter((x) => x !== h.text.trim());
    for (const c of children(rem, NS.domain, 'contact')) d.contacts = d.contacts.filter((x) => !(x.type === c.attrs.type && x.id === c.text.trim().toLowerCase()));
    const registrant = textOf(chg, NS.domain, 'registrant')?.toLowerCase();
    if (registrant) {
      if (!this.contacts.has(registrant)) throw new Refusal(2303);
      d.registrant = registrant;
    }
    const pw = textOf(child(chg, NS.domain, 'authInfo'), NS.domain, 'pw');
    if (pw) d.authInfo = pw;
    for (const h of children(child(add, NS.domain, 'ns'), NS.domain, 'hostObj')) {
      // Measured on OT&E: adding a name server the domain already has.
      if (d.ns.includes(h.text.trim())) throw new Refusal(2302, '#31016 - domain - host association already exists');
      if (!this.hosts.has(h.text.trim())) throw new Refusal(2308, 'host association mapping references a nonexistent host name');
      d.ns.push(h.text.trim());
      d.statuses = d.statuses.filter((x) => x !== 'inactive');
    }
    for (const c of children(add, NS.domain, 'contact')) {
      const id = c.text.trim().toLowerCase();
      if (d.contacts.some((x) => x.type === c.attrs.type && x.id === id)) throw new Refusal(2302, 'domain - contact association already exists');
      if (!this.contacts.has(id)) throw new Refusal(2303, `contact object not found using ${id}`);
      d.contacts.push({ type: c.attrs.type!, id });
    }
    for (const st of children(add, NS.domain, 'status')) {
      if (d.statuses.includes(st.attrs.s!)) throw new Refusal(2302, 'EPP domain status code already present');
      d.statuses = d.statuses.filter((x) => x !== 'ok');
      d.statuses.push(st.attrs.s!);
    }
    if (!d.statuses.length) d.statuses = ['ok'];
    const sec = child(ext, NS.secDNS, 'update');
    if (sec) {
      const r = child(sec, NS.secDNS, 'rem');
      if (textOf(r, NS.secDNS, 'all') === 'true') d.ds = [];
      for (const x of children(r, NS.secDNS, 'dsData')) d.ds = d.ds.filter((y) => y.keyTag !== textOf(x, NS.secDNS, 'keyTag'));
      for (const x of children(child(sec, NS.secDNS, 'add'), NS.secDNS, 'dsData')) {
        d.ds.push({ keyTag: textOf(x, NS.secDNS, 'keyTag') ?? '', alg: textOf(x, NS.secDNS, 'alg') ?? '', digestType: textOf(x, NS.secDNS, 'digestType') ?? '', digest: textOf(x, NS.secDNS, 'digest') ?? '' });
      }
    }
    d.upDate = new Date();
    return this.response(1000, clTRID);
  }
}
