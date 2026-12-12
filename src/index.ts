/**
 * nixi-epp: EPP client for the .IN Registry (NIXI), whose EPP platform is operated by
 * Tucows Registry Services. Unofficial; not affiliated with or endorsed by NIXI, the .IN Registry
 * or Tucows.
 */
export { NixiEppClient } from './client.js';
export { checkCredentials } from './credentials.js';
export { NixiEppError, isNixiEppError, isRetryableEppCode, type ErrorKind } from './errors.js';
export { generateAuthCode, generateContactId } from './ids.js';
export { DEFAULT_PORT, HOSTS, NS } from './namespaces.js';
export { OTE_CA, PRODUCTION_CA } from './ca.js';
export type { CredentialOptions } from './credentials.js';
export type { DomainCommands } from './domain.js';
export type { ContactCommands } from './contact.js';
export type { HostCommands } from './host.js';
export type { PollCommands } from './poll.js';
export type * from './types.js';
