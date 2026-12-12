import type { Response } from './parse.js';
import type { ResultMeta } from './types.js';

/** What the command groups need from the client. Internal. */
export interface Runner {
  /** Run `fn` with the session to itself (commands of other callers wait). */
  exclusive<T>(fn: () => Promise<T>): Promise<T>;
  /** Send one command inside `exclusive`. Throws on result ≥ 2000 and on any transport failure. */
  send(command: string, build: (clTRID: string) => string): Promise<Response>;
  /** Throws unless connected and the extension was negotiated at login. */
  needExtension(extURI: string, what: string): void;
  /** Ends the session (protocol fault) and returns the error to throw. */
  fault(message: string): Error;
  readonly clientId: string;
  readonly contactIdPrefix: string;
  /** Let documentation addresses through as glue (a test registry only; see NixiEppOptions). */
  readonly allowDocumentationAddresses: boolean;
}

export function meta(res: Response): ResultMeta {
  return { code: res.code, message: res.message, clTRID: res.clTRID ?? '', svTRID: res.svTRID ?? '' };
}
