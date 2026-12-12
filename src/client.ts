/**
 * NixiEppClient: one EPP session to the .IN Registry, reused for many commands.
 *
 * connect() = credential check → TLS (mutual, verified) → greeting → login.
 * Commands run one at a time (EPP is strictly request/answer); calls made at the same time wait
 * their turn. Every answer must echo its command's clTRID. A desynchronised session (wrong or
 * missing clTRID, a bad or extra frame, a deadline, result 2500–2502) is closed and nothing more
 * is sent on it, not even a logout. close() logs out first whenever the session is still in step.
 *
 * One client = one session. withSession() batches and health() share it: each holds it while it
 * runs, and the last one to finish closes it, unless connect() opened it (then close() does,
 * once no batch holds it any more).
 */
import { performance } from 'node:perf_hooks';

import * as build from './build.js';
import { Connection } from './connection.js';
import { ContactCommands } from './contact.js';
import { inspectCredentials, type CredentialOptions } from './credentials.js';
import { DomainCommands } from './domain.js';
import { NixiEppError, isNixiEppError } from './errors.js';
import { HEADER_BYTES, MAX_FRAME_BYTES } from './frame.js';
import { HostCommands } from './host.js';
import { ClTRIDFactory } from './ids.js';
import { maskText, maskXml, secretsInXml } from './mask.js';
import { DEFAULT_PORT, EXTENSION_URIS, HOSTS, OBJECT_URIS } from './namespaces.js';
import { ProtocolError, parseGreeting, parseResponse, type Response } from './parse.js';
import { PollCommands } from './poll.js';
import { meta, type Runner } from './runner.js';
import type { Environment, Greeting, HealthReport, LogEvent, NixiEppOptions, ResultMeta } from './types.js';
import * as v from './validate.js';

const DEFAULT_CONNECT_S = 10;
/** The README answer on which IDN names the registry takes, per TLD (measured on OT&E). */
const IDN_FAQ = 'https://github.com/allswebtech/nixi-epp-node#does-it-support-internationalised-idn-domain-names';
const DEFAULT_READ_S = 30;

interface Resolved {
  environment: Environment;
  clientId: string;
  password: string;
  certificate: string;
  privateKey: string;
  passphrase: string | undefined;
  caFile: string | undefined;
  hostOverride: string | undefined;
  host: string;
  port: number;
  connectMs: number;
  readMs: number;
  logger: ((event: LogEvent) => void) | undefined;
  clTRIDPrefix: string;
  contactIdPrefix: string;
  allowDocumentationAddresses: boolean;
}

function asConfig<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (isNixiEppError(err) && err.kind === 'validation') throw new NixiEppError('config', err.message);
    throw err;
  }
}

function seconds(value: unknown, field: string, fallback: number): number {
  if (value === undefined) return fallback * 1000;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > 600) throw new NixiEppError('config', `${field} is in seconds: a number above 0 and at most 600`);
  return Math.round(value * 1000);
}

function resolve(o: NixiEppOptions): Resolved {
  if (!o || typeof o !== 'object') throw new NixiEppError('config', 'options must be an object');
  if (o.environment !== 'production' && o.environment !== 'ote') throw new NixiEppError('config', "environment must be 'production' or 'ote'");
  for (const k of ['certificate', 'privateKey'] as const) {
    if (typeof o[k] !== 'string' || !o[k].trim()) throw new NixiEppError('config', `${k} is required: PEM text or a file path`);
  }
  for (const k of ['passphrase', 'caFile', 'host'] as const) {
    if (o[k] !== undefined && (typeof o[k] !== 'string' || !o[k])) throw new NixiEppError('config', `${k} must be a non-empty string`);
  }
  if (o.host !== undefined && o.caFile === undefined) throw new NixiEppError('config', 'host is set, so caFile is required: a host override never uses the bundled registry CA');
  if (o.port !== undefined && (!Number.isInteger(o.port) || o.port < 1 || o.port > 65535)) throw new NixiEppError('config', 'port must be a whole number from 1 to 65535');
  if (o.logger !== undefined && typeof o.logger !== 'function') throw new NixiEppError('config', 'logger must be a function');
  if (o.timeouts !== undefined && (o.timeouts === null || typeof o.timeouts !== 'object')) throw new NixiEppError('config', 'timeouts must be an object { connect, read } in seconds');
  if (o.allowDocumentationAddresses !== undefined && typeof o.allowDocumentationAddresses !== 'boolean') throw new NixiEppError('config', 'allowDocumentationAddresses must be true or false');
  if (o.allowDocumentationAddresses && o.host === undefined) {
    throw new NixiEppError('config', 'allowDocumentationAddresses is for a test registry: it needs host (and caFile), and the .IN Registry refuses documentation addresses anyway');
  }
  return {
    environment: o.environment,
    clientId: asConfig(() => v.clientId(o.clientId)),
    password: asConfig(() => v.password(o.password)),
    certificate: o.certificate,
    privateKey: o.privateKey,
    passphrase: o.passphrase,
    caFile: o.caFile,
    hostOverride: o.host,
    host: o.host ?? HOSTS[o.environment],
    port: o.port ?? DEFAULT_PORT,
    connectMs: seconds(o.timeouts?.connect, 'timeouts.connect', DEFAULT_CONNECT_S),
    readMs: seconds(o.timeouts?.read, 'timeouts.read', DEFAULT_READ_S),
    logger: o.logger,
    clTRIDPrefix: asConfig(() => v.prefix(o.clTRIDPrefix ?? 'NIXI', 'clTRIDPrefix', 16)) || 'NIXI',
    contactIdPrefix: asConfig(() => v.prefix(o.contactIdPrefix ?? '', 'contactIdPrefix', 8)),
    allowDocumentationAddresses: o.allowDocumentationAddresses === true,
  };
}

export class NixiEppClient {
  /** Domain commands and helpers. */
  readonly domain: DomainCommands;
  /** Contact commands. */
  readonly contact: ContactCommands;
  /** Host (name server) commands and helpers. */
  readonly host: HostCommands;
  /** The registry's message queue. */
  readonly poll: PollCommands;

  readonly #o: Resolved;
  readonly #ids: ClTRIDFactory;
  readonly #secrets: string[];
  #conn: Connection | null = null;
  #greeting: Greeting | null = null;
  #extensions: string[] = [];
  #loggedIn = false;
  #closing = false;
  /** Why the current session can take no more commands. */
  #dead: NixiEppError | null = null;
  #tail: Promise<unknown> = Promise.resolve();
  #timings = { connectMs: 0, loginMs: 0, loginCode: 0 };
  #loginMeta: ResultMeta | null = null;
  /** withSession() batches and health() calls holding the session right now. */
  #leases = 0;
  /** connect() (or changePassword()) opened the session, so only close() ends it. */
  #held = false;

  /** Checks the options only; nothing is read or connected until `connect()`. */
  constructor(options: NixiEppOptions) {
    this.#o = resolve(options);
    this.#ids = new ClTRIDFactory(this.#o.clTRIDPrefix);
    this.#secrets = [this.#o.password, this.#o.passphrase ?? ''];
    const runner: Runner = {
      exclusive: (fn) => this.#exclusive(fn),
      send: (command, b) => this.#send(command, b),
      needExtension: (uri, what) => this.#needExtension(uri, what),
      fault: (message) => this.#fault(message),
      clientId: this.#o.clientId,
      contactIdPrefix: this.#o.contactIdPrefix,
      allowDocumentationAddresses: this.#o.allowDocumentationAddresses,
    };
    this.domain = new DomainCommands(runner);
    this.contact = new ContactCommands(runner);
    this.host = new HostCommands(runner);
    this.poll = new PollCommands(runner);
  }

  /** The greeting of the current (or last) session. */
  get greeting(): Greeting | null {
    return this.#greeting;
  }

  /** Logged in, and the session can take commands. */
  get connected(): boolean {
    return this.#loggedIn && !this.#dead && !!this.#conn?.open;
  }

  /** Extensions declared at login (those the greeting offered and this library uses). */
  get extensions(): readonly string[] {
    return this.#extensions;
  }

  // ─── session ───────────────────────────────────────────────────────────

  /**
   * Check the credentials, open TLS, read the greeting and log in. Returns the greeting. Does
   * nothing when already connected. The session stays open until `close()`.
   */
  connect(): Promise<Greeting> {
    return this.#exclusive(async () => {
      const greeting = await this.#connect();
      this.#held = true;
      return greeting;
    });
  }

  /**
   * Log out (when the session is still in step) and close. Never throws; safe to call twice.
   * While `withSession()` batches or `health()` still hold the session, it closes when the last
   * of them ends.
   */
  close(): Promise<void> {
    return this.#exclusive(async () => {
      this.#held = false;
      if (this.#leases === 0) await this.#close();
    });
  }

  /**
   * Run `fn` on the session: opens it when needed, and closes it afterwards, whatever fn does (a
   * failed fn still logs out when the session is in step). Batches running at the same time share
   * the one session, and the last one to finish closes it; a session opened with `connect()` stays
   * open.
   */
  async withSession<T>(fn: (client: this) => Promise<T> | T): Promise<T> {
    this.#leases++;
    try {
      await this.#exclusive(() => this.#connect());
      return await fn(this);
    } finally {
      await this.#release();
    }
  }

  /**
   * Change the EPP password: logs in with `<newPW>` (RFC 5730 §2.9.1.1). An open session is logged
   * out first; the new session stays open, and every later login uses the new password. The new
   * password follows the same rules (6 to 16 characters; the registry has no loginSec).
   */
  async changePassword(newPassword: string): Promise<ResultMeta> {
    const next = v.password(newPassword, 'newPassword');
    if (next === this.#o.password) throw new NixiEppError('validation', 'newPassword must differ from the current password');
    return this.#exclusive(async () => {
      await this.#close();
      this.#held = true;
      if (!this.#secrets.includes(next)) this.#secrets.push(next);
      try {
        await this.#connect(next);
      } catch (err) {
        if (isNixiEppError(err) && ['timeout', 'transport', 'protocol'].includes(err.kind)) {
          throw new NixiEppError(err.kind, `${err.message}. The registry may or may not have changed the password: if the current password is refused at the next connect(), the new one is in force.`, { clTRID: err.clTRID, command: err.command, retryable: err.retryable, cause: err });
        }
        throw err;
      }
      this.#o.password = next;
      return this.#loginMeta!;
    });
  }

  /** EPP `<hello>`: the registry answers with its greeting. Keeps an idle session alive (the registry ends it after 30 s). */
  hello(): Promise<Greeting> {
    return this.#exclusive(() => this.#hello());
  }

  /**
   * Greeting plus timings: connect and login of the session, and one hello. Uses the open session
   * like a `withSession()` batch would; when none is open, opens one and closes it again.
   */
  async health(): Promise<HealthReport> {
    const t0 = performance.now();
    this.#leases++;
    let opened: boolean;
    let greeting: Greeting;
    let helloMs: number;
    let timings: { connectMs: number; loginMs: number; loginCode: number };
    try {
      opened = await this.#exclusive(async () => {
        const was = this.connected;
        await this.#connect();
        return !was;
      });
      const h0 = performance.now();
      greeting = await this.hello();
      helloMs = Math.round(performance.now() - h0);
      timings = { ...this.#timings };
    } finally {
      await this.#release();
    }
    return {
      greeting,
      loginCode: opened ? timings.loginCode : null,
      connectMs: timings.connectMs,
      loginMs: timings.loginMs,
      helloMs,
      totalMs: Math.round(performance.now() - t0),
    };
  }

  // ─── internals ─────────────────────────────────────────────────────────

  /** End a withSession()/health() hold; the last one closes a session that connect() did not open. */
  #release(): Promise<void> {
    this.#leases--;
    return this.#exclusive(async () => {
      if (this.#leases === 0 && !this.#held) await this.#close();
    });
  }

  #exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#tail.then(fn, fn);
    this.#tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  #log(event: LogEvent): void {
    const logger = this.#o.logger;
    if (!logger) return;
    try {
      logger(event);
    } catch {
      // A logger that throws must not break a session.
    }
  }

  #credentialOptions(): CredentialOptions {
    const o = this.#o;
    return {
      certificate: o.certificate,
      privateKey: o.privateKey,
      environment: o.environment,
      clientId: o.clientId,
      ...(o.passphrase !== undefined ? { passphrase: o.passphrase } : {}),
      ...(o.caFile !== undefined ? { caFile: o.caFile } : {}),
      ...(o.hostOverride !== undefined ? { host: o.hostOverride } : {}),
    };
  }

  async #connect(newPassword?: string): Promise<Greeting> {
    if (this.connected) return this.#greeting!;
    this.#teardown();
    const o = this.#o;
    const loaded = inspectCredentials(this.#credentialOptions());
    for (const w of loaded.report.warnings) this.#log({ type: 'warning', message: w });
    if (loaded.report.problems.length) throw new NixiEppError('config', loaded.report.problems.join('; '));

    const t0 = performance.now();
    let opened: Awaited<ReturnType<typeof Connection.open>>;
    try {
      opened = await Connection.open({ host: o.host, port: o.port, cert: loaded.cert, key: loaded.key, passphrase: o.passphrase, ca: loaded.ca, connectTimeoutMs: o.connectMs });
    } catch (err) {
      const e = this.#masked(err);
      this.#log({ type: 'error', host: o.host, port: o.port, ms: Math.round(performance.now() - t0), message: e.message });
      throw e;
    }
    const connectMs = Math.round(performance.now() - t0);
    const { conn, greeting: greetingXml, protocol } = opened;
    this.#log({ type: 'connect', host: o.host, port: o.port, ms: connectMs, response: maskXml(greetingXml, this.#secrets), message: `TLS ${protocol ?? '?'}` });
    let greeting: Greeting;
    try {
      greeting = parseGreeting(greetingXml);
    } catch (err) {
      conn.destroy();
      throw new NixiEppError('protocol', err instanceof ProtocolError ? err.message : String(err));
    }
    this.#conn = conn;
    this.#greeting = greeting;
    this.#dead = null;
    this.#closing = false;
    conn.onIdleEnd = (err) => {
      if (this.#closing) return;
      this.#dead = err;
      this.#loggedIn = false;
      this.#log({ type: 'close', message: err.message });
    };

    const objURIs = greeting.objURIs.length ? OBJECT_URIS.filter((u) => greeting.objURIs.includes(u)) : [...OBJECT_URIS];
    const extURIs = EXTENSION_URIS.filter((u) => greeting.extURIs.includes(u));
    const l0 = performance.now();
    try {
      const res = await this.#send(
        'login',
        (id) => build.login({ clID: o.clientId, pw: o.password, ...(newPassword !== undefined ? { newPW: newPassword } : {}), objURIs: objURIs.length ? objURIs : [...OBJECT_URIS], extURIs }, id),
        'login',
      );
      this.#timings = { connectMs, loginMs: Math.round(performance.now() - l0), loginCode: res.code };
      this.#loginMeta = meta(res);
    } catch (err) {
      await conn.end(200);
      this.#conn = null;
      throw err;
    }
    this.#extensions = extURIs;
    this.#loggedIn = true;
    return greeting;
  }

  async #close(): Promise<void> {
    const conn = this.#conn;
    if (!conn) return;
    this.#closing = true;
    if (this.#loggedIn && !this.#dead && conn.open) {
      try {
        await this.#send('logout', (id) => build.logout(id));
      } catch {
        // the session is over either way
      }
    }
    this.#loggedIn = false;
    await conn.end();
    this.#conn = null;
    this.#dead = null;
    this.#extensions = [];
    this.#log({ type: 'close', message: 'session closed' });
  }

  #teardown(): void {
    this.#conn?.destroy();
    this.#conn = null;
    this.#loggedIn = false;
    this.#extensions = [];
  }

  #kill(err: NixiEppError): void {
    this.#dead ??= err;
    this.#loggedIn = false;
    this.#conn?.destroy();
  }

  #fault(message: string): NixiEppError {
    const err = new NixiEppError('protocol', `${message}: the session is closed`);
    this.#kill(err);
    return err;
  }

  #needExtension(uri: string, what: string): void {
    if (!this.#conn || !this.#loggedIn) throw new NixiEppError('config', 'not connected: call connect() first, or use withSession()');
    if (!this.#extensions.includes(uri)) throw new NixiEppError('validation', `${what} needs the EPP extension ${uri}, which the registry did not offer in its greeting`);
  }

  #masked(err: unknown): NixiEppError {
    const e = isNixiEppError(err) ? err : new NixiEppError('transport', err instanceof Error ? err.message : String(err), { cause: err });
    const message = maskText(e.message, this.#secrets);
    if (message === e.message) return e;
    return new NixiEppError(e.kind, message, { eppCode: e.eppCode, clTRID: e.clTRID, svTRID: e.svTRID, command: e.command, reasons: e.reasons, retryable: e.retryable });
  }

  async #hello(): Promise<Greeting> {
    const conn = this.#liveConnection('hello');
    const t0 = performance.now();
    let raw: string;
    try {
      raw = await conn.request(build.hello(), this.#o.readMs);
    } catch (err) {
      const e = this.#masked(err);
      this.#kill(e);
      this.#log({ type: 'error', command: 'hello', ms: Math.round(performance.now() - t0), message: e.message });
      throw e;
    }
    let greeting: Greeting;
    try {
      greeting = parseGreeting(raw);
    } catch (err) {
      throw this.#fault(`the answer to <hello> is not a greeting (${err instanceof Error ? err.message : String(err)})`);
    }
    this.#greeting = greeting;
    this.#log({ type: 'command', command: 'hello', ms: Math.round(performance.now() - t0), request: build.hello(), response: raw });
    return greeting;
  }

  #liveConnection(command: string): Connection {
    const conn = this.#conn;
    if (!conn) throw new NixiEppError('config', 'not connected: call connect() first, or use withSession()');
    if (this.#dead || !conn.open) {
      const why = this.#dead?.message ?? 'the connection is closed';
      throw new NixiEppError('protocol', `${command} not sent: the session ended (${why}). Call close() and connect() again.`);
    }
    return conn;
  }

  /** One command → its answer. Must run inside #exclusive. */
  async #send(command: string, buildXml: (clTRID: string) => string, phase: 'login' | 'command' = 'command'): Promise<Response> {
    const conn = this.#liveConnection(command);
    if (phase === 'command' && !this.#loggedIn && command !== 'logout') throw new NixiEppError('config', 'not connected: call connect() first, or use withSession()');
    const clTRID = this.#ids.next(command);
    const xml = buildXml(clTRID);
    if (Buffer.byteLength(xml, 'utf8') + HEADER_BYTES > MAX_FRAME_BYTES) throw new NixiEppError('validation', `the ${command} command is larger than the ${MAX_FRAME_BYTES}-byte frame limit`);
    const secrets = [...this.#secrets, ...secretsInXml(xml)];
    const t0 = performance.now();
    let raw: string;
    try {
      raw = await conn.request(xml, this.#o.readMs);
    } catch (err) {
      const e = this.#masked(err);
      this.#kill(e);
      this.#log({ type: 'error', command, clTRID, ms: Math.round(performance.now() - t0), request: maskXml(xml, secrets), message: e.message });
      throw new NixiEppError(e.kind, e.message, { clTRID, command, retryable: e.retryable, cause: err });
    }
    const ms = Math.round(performance.now() - t0);
    let res: Response;
    try {
      res = parseResponse(raw);
    } catch (err) {
      this.#log({ type: 'error', command, clTRID, ms, request: maskXml(xml, secrets), response: maskXml(raw, secrets), message: 'unreadable answer' });
      const e = new NixiEppError('protocol', `the answer to ${command} is not an EPP response (${err instanceof Error ? maskText(err.message, secrets) : 'unreadable'}): the session is closed`, { clTRID, command });
      this.#kill(e);
      throw e;
    }
    this.#log({ type: 'command', command, clTRID, code: res.code, ms, request: maskXml(xml, secrets), response: maskXml(raw, secrets) });
    // RFC 5730 §2.6: the answer echoes the command's clTRID. Another id is the answer to some other
    // command: reading it as this one's could turn a failed create into a "registered" one. We
    // always send one and every answer in the registry's guide echoes it, so a missing one is a
    // desync too. Nothing of such an answer (its code, its svTRID) is reported as this command's.
    if (res.clTRID !== clTRID) {
      const what = res.clTRID === null ? 'carries no clTRID' : `carries clTRID "${maskText(res.clTRID.slice(0, 64), secrets)}"`;
      const sv = res.svTRID ? ` (svTRID "${maskText(res.svTRID.slice(0, 64), secrets)}")` : '';
      const e = new NixiEppError('protocol', `the answer to ${command} ${what}${sv}, not "${clTRID}": the session is out of step and closed`, { clTRID, command });
      this.#kill(e);
      throw e;
    }
    const code = res.code;
    if (code >= 2500 && code <= 2502) {
      // The registry ends the session itself: nothing more is sent on it.
      this.#kill(new NixiEppError('command', `the registry closed the session (EPP ${code})`, { eppCode: code }));
    }
    if (code >= 2000) throw this.#commandError(res, command, clTRID, secrets, phase);
    return res;
  }

  #commandError(res: Response, command: string, clTRID: string, secrets: string[], phase: 'login' | 'command'): NixiEppError {
    const code = res.code;
    const reasons = [...new Set(res.results.flatMap((r) => r.reasons))].map((r) => maskText(r, secrets));
    const base = `${maskText(res.message || 'command failed', secrets)}${reasons.length ? `: ${reasons.join('; ')}` : ''} (EPP ${code})`;
    const details = { eppCode: code, clTRID, svTRID: res.svTRID ?? undefined, command, reasons };
    if (phase === 'login' && (code === 2200 || code === 2501)) {
      return new NixiEppError(
        'auth',
        `login refused: ${base}. Check clientId and password, and that the certificate is the one issued for this client ID. Do not retry in a loop: repeated failed logins can lock the registrar account.`,
        { ...details, retryable: false },
      );
    }
    if (code === 2502) {
      return new NixiEppError('command', `${base}. The registry allows at most 10 sessions per registrar: close idle sessions or reuse one client.`, details);
    }
    if (command === 'domain:renew' && (code === 2004 || code === 2306)) {
      // Measured on OT&E (12 Dec 2026): a stale curExpDate is 2004 "Parameter value range error",
      // reason "cannot renew <name> - incorrect expiry date: <expiry> vs <curExpDate> 00:00:00".
      return new NixiEppError(
        'command',
        `${command}: ${base}. The registry answers this when curExpDate is not the current expiry day (read it with domain.info(name).date.exDate), or when the new expiry would be more than 10 years away.`,
        details,
      );
    }
    if (command === 'domain:create' && code === 2004 && reasons.some((r) => /idn table .* invalid for this tld|idn_table required for idn/i.test(r))) {
      // Measured on OT&E (12 Dec 2026): .in answers both; .भारत takes table "hi" and needs a table.
      const required = reasons.some((r) => /idn_table required/i.test(r));
      return new NixiEppError(
        'command',
        `${command}: ${base}. ${required ? 'The registry needs the idn extension for this name: pass idnTable.' : 'The registry does not take this IDN table for this TLD: use a table it lists for the TLD.'} What the registry takes per TLD: ${IDN_FAQ}`,
        details,
      );
    }
    return new NixiEppError('command', `${command}: ${base}`, details);
  }
}
