/**
 * Every failure is one `NixiEppError` with a `kind` that says who must act and a `retryable`
 * flag that says whether the same call may succeed later.
 */
export type ErrorKind =
  /** Bad options or files (certificate, key, CA). Fix the setup. */
  | 'config'
  /** The registry refused our client certificate during TLS. */
  | 'client_cert'
  /** The registry's certificate did not verify (wrong CA, wrong host name, expired). */
  | 'server_cert'
  /** TCP or TLS connection failed (refused, unreachable, reset, IP not whitelisted). */
  | 'connect'
  /** No answer within the deadline. The session is closed. */
  | 'timeout'
  /** The connection broke after it was open. */
  | 'transport'
  /** The registry sent something that is not the answer we expected. The session is closed. */
  | 'protocol'
  /** Login refused (wrong client ID, password, or certificate for this client ID). */
  | 'auth'
  /** The registry answered a command with a result code of 2000 or more. */
  | 'command'
  /** Refused by this library before anything was sent. */
  | 'validation';

const RETRYABLE_KINDS: ReadonlySet<ErrorKind> = new Set<ErrorKind>(['connect', 'timeout', 'transport', 'protocol']);

/** RFC 5730 §3: only these failures may pass on a repeat. */
export function isRetryableEppCode(code: number): boolean {
  return code === 2400 || (code >= 2500 && code <= 2502);
}

export interface NixiEppErrorDetails {
  eppCode?: number;
  clTRID?: string;
  svTRID?: string;
  /** The EPP command that failed, e.g. `domain:create`. */
  command?: string;
  /** The registry's `<reason>` / `<value>` texts, masked. */
  reasons?: string[];
  /** Overrides the kind's default. */
  retryable?: boolean;
  cause?: unknown;
}

export class NixiEppError extends Error {
  readonly kind: ErrorKind;
  readonly retryable: boolean;
  readonly eppCode: number | undefined;
  readonly clTRID: string | undefined;
  readonly svTRID: string | undefined;
  readonly command: string | undefined;
  readonly reasons: string[];

  constructor(kind: ErrorKind, message: string, details: NixiEppErrorDetails = {}) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause });
    this.name = 'NixiEppError';
    this.kind = kind;
    this.eppCode = details.eppCode;
    this.clTRID = details.clTRID;
    this.svTRID = details.svTRID;
    this.command = details.command;
    this.reasons = details.reasons ?? [];
    this.retryable =
      details.retryable ??
      (kind === 'command' ? details.eppCode !== undefined && isRetryableEppCode(details.eppCode) : RETRYABLE_KINDS.has(kind));
  }
}

/**
 * True for an error thrown by this library. Prefer it to `instanceof`: an application that
 * loads both the ESM and the CommonJS build has two copies of the class.
 */
export function isNixiEppError(err: unknown): err is NixiEppError {
  return err instanceof NixiEppError || (err instanceof Error && err.name === 'NixiEppError' && typeof (err as { kind?: unknown }).kind === 'string');
}

/** Shorthand for a refusal before sending. */
export function invalid(message: string): NixiEppError {
  return new NixiEppError('validation', message);
}
