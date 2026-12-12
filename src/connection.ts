/**
 * One TLS connection to the registry (RFC 5734): mutual TLS, the greeting, then strictly one
 * answer frame per command frame. Any surprise (a bad frame, an extra frame, a deadline) ends
 * the connection: after that nothing is sent on it.
 */
import { isIP } from 'node:net';
import tls from 'node:tls';

import { NixiEppError, type ErrorKind } from './errors.js';
import { FrameDecoder, FrameError, encodeFrame } from './frame.js';

export interface ConnectionOptions {
  host: string;
  port: number;
  cert: string;
  key: string;
  passphrase?: string;
  ca: string;
  connectTimeoutMs: number;
}

const SERVER_CERT_CODES = /^(UNABLE_TO_|DEPTH_ZERO_SELF_SIGNED|SELF_SIGNED_CERT|CERT_|INVALID_CA|PATH_LENGTH_EXCEEDED|INVALID_PURPOSE|HOSTNAME_MISMATCH|ERR_TLS_CERT_ALTNAME_INVALID)/;
const CLIENT_CERT_ALERT = /ALERT_(BAD_CERTIFICATE|UNKNOWN_CA|CERTIFICATE_REQUIRED|CERTIFICATE_EXPIRED|CERTIFICATE_REVOKED|CERTIFICATE_UNKNOWN|UNSUPPORTED_CERTIFICATE|ACCESS_DENIED)$/;
const CLIENT_CERT_TEXT = /alert (bad certificate|unknown ca|certificate required|certificate expired|certificate revoked|certificate unknown|unsupported certificate|access denied)/i;
const CONNECT_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'EADDRNOTAVAIL', 'ECONNRESET', 'EPIPE', 'ECONNABORTED']);

/** Turn a socket / TLS error into an error kind an admin can act on. */
export function classifySocketError(err: unknown, phase: 'connect' | 'session', where: string): NixiEppError {
  const e = err as NodeJS.ErrnoException;
  const code = typeof e?.code === 'string' ? e.code : '';
  const msg = e instanceof Error ? e.message : String(err);
  let kind: ErrorKind;
  let text: string;
  if (SERVER_CERT_CODES.test(code) || /self[- ]signed certificate|unable to verify|certificate has expired|Hostname\/IP does not match/i.test(msg)) {
    kind = 'server_cert';
    text = `the registry's certificate at ${where} did not verify (${code || msg}): check environment, host and caFile`;
  } else if (CLIENT_CERT_ALERT.test(code) || CLIENT_CERT_TEXT.test(msg)) {
    kind = 'client_cert';
    text = `the registry refused this client certificate (${code || msg}): use the certificate the registry console issued for this client ID, with its key, and check it has not expired or been replaced`;
  } else if (code === 'ETIMEDOUT') {
    kind = 'timeout';
    text = `${where} did not answer in time (${code})`;
  } else if (phase === 'connect') {
    kind = 'connect';
    text = CONNECT_CODES.has(code)
      ? `could not connect to ${where} (${code}): is this server's IP address on the registry's whitelist?`
      : `could not connect to ${where}: ${msg}`;
  } else {
    kind = 'transport';
    text = `the connection to ${where} broke (${code || msg})`;
  }
  return new NixiEppError(kind, text, { cause: err });
}

interface Waiter {
  resolve(xml: string): void;
  reject(err: NixiEppError): void;
  timer: NodeJS.Timeout;
}

export class Connection {
  readonly where: string;
  private readonly socket: tls.TLSSocket;
  private readonly decoder = new FrameDecoder();
  private waiter: Waiter | null = null;
  private failure: NixiEppError | null = null;
  private ended = false;
  /** Called once when the connection fails or closes while no command is in flight. */
  onIdleEnd: ((err: NixiEppError) => void) | null = null;

  private constructor(socket: tls.TLSSocket, where: string) {
    this.socket = socket;
    this.where = where;
  }

  /** TCP + TLS handshake + greeting, inside one deadline. Resolves with the greeting XML. */
  static open(opts: ConnectionOptions): Promise<{ conn: Connection; greeting: string; protocol: string | null }> {
    const where = `${opts.host}:${opts.port}`;
    return new Promise((resolve, reject) => {
      let socket: tls.TLSSocket;
      try {
        socket = tls.connect({
          host: opts.host,
          port: opts.port,
          servername: isIP(opts.host) ? undefined : opts.host,
          ca: opts.ca,
          cert: opts.cert,
          key: opts.key,
          passphrase: opts.passphrase,
          minVersion: 'TLSv1.2',
          // Explicit, so NODE_TLS_REJECT_UNAUTHORIZED=0 in the environment cannot turn it off.
          rejectUnauthorized: true,
          checkServerIdentity: tls.checkServerIdentity,
        });
      } catch (err) {
        reject(new NixiEppError('config', `the certificate or private key could not be loaded: ${err instanceof Error ? err.message.replace(/^error:[0-9A-F]+:/, '') : String(err)}`, { cause: err }));
        return;
      }
      socket.setNoDelay(true);
      const conn = new Connection(socket, where);
      let settled = false;
      const timer = setTimeout(() => {
        settle(new NixiEppError('timeout', `no greeting from ${where} within ${opts.connectTimeoutMs / 1000} s: is this server's IP address on the registry's whitelist?`));
      }, opts.connectTimeoutMs);
      const settle = (err: NixiEppError | null, greeting?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        conn.waiter = null;
        if (err) {
          conn.failure = err;
          socket.destroy();
          reject(err);
        } else resolve({ conn, greeting: greeting!, protocol: socket.getProtocol() ?? null });
      };
      socket.once('secureConnect', () => {
        // rejectUnauthorized already refused an unverified peer; this is a second lock.
        if (!socket.authorized) settle(new NixiEppError('server_cert', `the registry's certificate at ${where} did not verify (${String(socket.authorizationError)})`));
      });
      conn.waiter = {
        resolve: (xml) => settle(null, xml),
        reject: (err) => settle(err),
        timer,
      };
      socket.on('data', (chunk: Buffer) => conn.onData(chunk));
      socket.on('error', (err) => conn.fail(classifySocketError(err, settled ? 'session' : 'connect', where)));
      socket.on('close', () => {
        conn.ended = true;
        conn.fail(
          !settled
            ? new NixiEppError('connect', `${where} closed the connection before its greeting: is this server's IP address on the registry's whitelist?`)
            : conn.waiter
              ? new NixiEppError('transport', `${where} closed the connection before answering`)
              : new NixiEppError('transport', `${where} closed the connection (the registry ends a session after 30 s without a command)`),
        );
      });
    });
  }

  get open(): boolean {
    return !this.failure && !this.ended;
  }

  private onData(chunk: Buffer): void {
    if (this.failure) return;
    let frames: string[];
    try {
      frames = this.decoder.push(chunk);
    } catch (err) {
      this.fail(new NixiEppError('protocol', `bad frame from ${this.where}: ${err instanceof FrameError ? err.message : String(err)}`));
      return;
    }
    for (const frame of frames) {
      const w = this.waiter;
      if (!w) {
        this.fail(new NixiEppError('protocol', `${this.where} sent a frame no command asked for: the session is out of step`));
        return;
      }
      this.waiter = null;
      clearTimeout(w.timer);
      w.resolve(frame);
    }
  }

  private fail(err: NixiEppError): void {
    if (this.failure) return;
    this.failure = err;
    const w = this.waiter;
    this.waiter = null;
    if (w) {
      clearTimeout(w.timer);
      w.reject(err);
    } else this.onIdleEnd?.(err);
    this.socket.destroy();
  }

  /** Send one frame and wait for exactly one answer frame, within `timeoutMs` for the whole answer. */
  request(xml: string, timeoutMs: number): Promise<string> {
    if (this.failure) return Promise.reject(this.failure);
    if (this.waiter) return Promise.reject(new NixiEppError('protocol', 'a command is already in flight'));
    let frame: Buffer;
    try {
      frame = encodeFrame(xml);
    } catch (err) {
      return Promise.reject(new NixiEppError('validation', err instanceof Error ? err.message : String(err)));
    }
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.fail(new NixiEppError('timeout', `${this.where} did not answer within ${timeoutMs / 1000} s: the session is closed`));
      }, timeoutMs);
      this.waiter = { resolve, reject, timer };
      this.socket.write(frame, (err) => {
        if (err) this.fail(classifySocketError(err, 'session', this.where));
      });
    });
  }

  /** Close without sending anything more. */
  destroy(): void {
    this.failure ??= new NixiEppError('transport', 'the session is closed');
    this.socket.destroy();
  }

  /** Half-close (TLS close_notify + FIN) and wait for the peer, at most `ms`. */
  end(ms = 1000): Promise<void> {
    return new Promise((resolve) => {
      if (this.ended || this.socket.destroyed) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        this.socket.destroy();
        resolve();
      }, ms);
      this.socket.once('close', () => {
        clearTimeout(timer);
        resolve();
      });
      this.failure ??= new NixiEppError('transport', 'the session is closed');
      this.socket.end();
    });
  }
}
