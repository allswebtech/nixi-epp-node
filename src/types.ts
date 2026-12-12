/** Public types of nixi-epp. */

export type Environment = 'production' | 'ote';

/** Deadlines in SECONDS (fractions allowed). */
export interface Timeouts {
  /** TCP connect + TLS handshake + greeting. Default 10. */
  connect?: number;
  /** One command: from sending it until its whole answer is in. Default 30. */
  read?: number;
}

export interface NixiEppOptions {
  /** `production` or `ote`: picks the registry host and the bundled server CA. */
  environment: Environment;
  /** Registrar login (client ID) from the registry console. */
  clientId: string;
  /** EPP password, 6 to 16 characters. */
  password: string;
  /** Client certificate: PEM text, base64-encoded PEM, or a file path. Leaf, leaf + chain, or full chain. */
  certificate: string;
  /** Private key of the certificate: PEM text, base64-encoded PEM, or a file path. Never quoted in a message. */
  privateKey: string;
  /** Pass phrase of an encrypted private key. */
  passphrase?: string;
  /** Server CA (PEM text, base64-encoded PEM, or a file path) instead of the bundled one. Required with `host`. */
  caFile?: string;
  /** Host override (tests, a proxy). It never uses the bundled CA: set `caFile` too. */
  host?: string;
  /** Port override. Default 700. */
  port?: number;
  timeouts?: Timeouts;
  /** Receives masked XML and timings. Never receives a password, auth code or key. */
  logger?: (event: LogEvent) => void;
  /**
   * Let documentation addresses (RFC 5737, RFC 3849, RFC 9637) through as host glue. For tests
   * against a local fake registry only: it needs `host`, and the .IN Registry refuses them.
   */
  allowDocumentationAddresses?: boolean;
  /** Start of every clTRID (letters and digits, at most 16). Default `NIXI`. */
  clTRIDPrefix?: string;
  /** Start of generated contact ids, e.g. the prefix the registry assigned you (letters and digits, at most 8). */
  contactIdPrefix?: string;
}

export interface LogEvent {
  type: 'connect' | 'command' | 'close' | 'warning' | 'error';
  /** Milliseconds the step took. */
  ms?: number;
  /** EPP command, e.g. `domain:check`. */
  command?: string;
  clTRID?: string;
  code?: number;
  /** Masked request XML. */
  request?: string;
  /** Masked response XML. */
  response?: string;
  /** Masked human-readable text. */
  message?: string;
  host?: string;
  port?: number;
}

export interface Greeting {
  serverId: string;
  /** ISO 8601 UTC. */
  serverDate: string;
  objURIs: string[];
  extURIs: string[];
}

/** Every command result carries these. */
export interface ResultMeta {
  code: number;
  message: string;
  clTRID: string;
  svTRID: string;
}

export interface CredentialReport {
  /** Subject of the client certificate, one line (e.g. `CN=example_in`). */
  subject: string | null;
  issuer: string | null;
  /** ISO 8601 UTC. */
  notBefore: string | null;
  notAfter: string | null;
  /** Whole days until `notAfter` (negative once expired). */
  daysLeft: number | null;
  keyType: string | null;
  keyBits: number | null;
  /** Certificates after the leaf in the certificate file. */
  chainCertificates: number;
  /** Works today, needs attention soon. */
  warnings: string[];
  /** Will fail: `connect()` refuses to start while any is present. */
  problems: string[];
}

export interface HealthReport {
  greeting: Greeting;
  /** Result code of the login (1000), or null when the session was already open. */
  loginCode: number | null;
  /** TCP + TLS + greeting of the current session, in ms. */
  connectMs: number;
  /** Login of the current session, in ms. */
  loginMs: number;
  /** The `<hello>` round trip, in ms. */
  helloMs: number;
  /** Everything this call did, in ms (with connect, login and logout when it opened the session itself). */
  totalMs: number;
}

// ─── domain ──────────────────────────────────────────────────────────────

export type ContactType = 'admin' | 'tech' | 'billing';

export interface DomainContacts {
  admin?: string;
  tech?: string;
  billing?: string;
}

export interface DsData {
  keyTag: number;
  alg: number;
  digestType: number;
  /** Hex. */
  digest: string;
}

export type FeeCommand = 'create' | 'renew' | 'transfer' | 'restore';

/** Ask the price of a command with `domain.check(names, { fee })` (fee-0.7). */
export interface FeeCheck {
  command: FeeCommand;
  /** Default 1. */
  years?: number;
  /** ISO 4217; the registry's default when omitted. */
  currency?: string;
}

export interface FeeItem {
  /** Decimal string as the registry sent it. */
  amount: string;
  description: string | null;
  refundable: boolean | null;
  gracePeriod: string | null;
  applied: string | null;
}

export interface FeeInfo {
  currency: string;
  command: string;
  years: number | null;
  fees: FeeItem[];
  /** Sum of `fees`, exact decimal. */
  total: string;
  /** e.g. `premium`, `standard`, when the registry sends one. */
  class: string | null;
}

/** The fee you agree to pay for a non-standard price. Send the total from `domain.check(…, { fee })`. */
export interface FeeAgreement {
  amount: string | number;
  currency?: string;
}

export interface FeeCharged {
  currency: string;
  fees: FeeItem[];
  total: string;
}

export interface DomainCheckItem {
  /** A-label form (what the registry stores). */
  name: string;
  /** Unicode form (U-labels); equal to `name` for an ASCII name. */
  uname: string;
  available: boolean;
  /** The registry's reason when not available. */
  reason: string | null;
  /** Present when the check asked for a fee. */
  fee?: FeeInfo;
}

export interface DomainCheckResult extends ResultMeta {
  /** In the order asked. A name the registry did not answer is left out (no answer is not "taken"). */
  domains: DomainCheckItem[];
}

export interface DomainDates {
  crDate: string | null;
  upDate: string | null;
  exDate: string | null;
  trDate: string | null;
}

export interface DomainInfo extends ResultMeta {
  name: string;
  uname: string;
  /** IDN table of an internationalised name (idn-1.0), when the registry returns it. */
  idnTable: string | null;
  roid: string | null;
  statuses: string[];
  /** RGP states such as `redemptionPeriod`, `autoRenewPeriod`. */
  rgpStatuses: string[];
  registrant: string | null;
  /** The first contact of each role. A role can hold more than one: `contactList` has them all. */
  contacts: DomainContacts;
  /** Every contact of every role, in the registry's order. */
  contactList: Array<{ type: ContactType; id: string }>;
  /** Name servers (host objects), lower case. */
  nameservers: string[];
  /** Subordinate hosts of this domain. */
  hosts: string[];
  /** Sponsoring registrar. */
  clID: string | null;
  /** True when the sponsoring registrar is this client. */
  sponsored: boolean;
  crID: string | null;
  upID: string | null;
  /** ISO 8601 UTC. */
  crDate: string | null;
  upDate: string | null;
  exDate: string | null;
  trDate: string | null;
  /** The same dates as YYYY-MM-DD (UTC). `date.exDate` is what `renew()` takes. */
  date: DomainDates;
  /** Only the sponsor sees it, and only when the registry returns it. */
  authInfo: string | null;
  dsData: DsData[];
}

export interface DomainCreateInput {
  name: string;
  /** 1 to 10. Default 1. */
  years?: number;
  registrant: string;
  contacts: DomainContacts;
  nameservers?: string[];
  /** Generated with `generateAuthCode()` when omitted. */
  authInfo?: string;
  /** DS records (secDNS-1.1). */
  dsData?: DsData[];
  /** For a premium or otherwise non-standard price. */
  fee?: FeeAgreement;
  /**
   * IDN table identifier (idn-1.0 `<idn:table>`) for the name's script or language. When given,
   * the idn extension (table and U-label) is sent; refused for an ASCII name. Optional: OT&E
   * refused table "hi" for .in (2004 "idn table hin_deva invalid for this tld", 12 Dec 2026).
   */
  idnTable?: string;
}

export interface DomainCreateResult extends ResultMeta {
  name: string;
  uname: string;
  crDate: string | null;
  exDate: string | null;
  date: { crDate: string | null; exDate: string | null };
  /** The auth code the domain was created with. */
  authInfo: string;
  /** Result 1001: the registry will finish later. */
  pending: boolean;
  fee: FeeCharged | null;
}

export interface DomainRenewResult extends ResultMeta {
  name: string;
  uname: string;
  exDate: string | null;
  date: { exDate: string | null };
  pending: boolean;
  fee: FeeCharged | null;
}

export interface DomainUpdate {
  add?: {
    nameservers?: string[];
    contacts?: Array<{ type: ContactType; id: string }>;
    statuses?: string[];
    dsData?: DsData[];
  };
  rem?: {
    nameservers?: string[];
    contacts?: Array<{ type: ContactType; id: string }>;
    statuses?: string[];
    /** `'all'` removes every DS record. */
    dsData?: DsData[] | 'all';
  };
  chg?: {
    registrant?: string;
    authInfo?: string;
  };
}

export interface DomainActionResult extends ResultMeta {
  name: string;
  uname: string;
  pending: boolean;
}

export interface TransferResult extends ResultMeta {
  name: string;
  uname: string;
  /** pending, clientApproved, clientCancelled, clientRejected, serverApproved, serverCancelled */
  trStatus: string | null;
  reID: string | null;
  reDate: string | null;
  acID: string | null;
  acDate: string | null;
  exDate: string | null;
  date: { reDate: string | null; acDate: string | null; exDate: string | null };
  pending: boolean;
  fee: FeeCharged | null;
}

export interface RestoreResult extends ResultMeta {
  name: string;
  uname: string;
  rgpStatuses: string[];
  pending: boolean;
  fee: FeeCharged | null;
}

/** RFC 3915 restore report. */
export interface RestoreReport {
  /** Registration data before the delete. */
  preData: string;
  /** Registration data at the restore. */
  postData: string;
  delTime: string | Date;
  resTime: string | Date;
  resReason: string;
  /** One or two statements. */
  statements: string[];
  other?: string;
}

export interface SetNameserversResult extends ResultMeta {
  name: string;
  uname: string;
  added: string[];
  removed: string[];
  hostsCreated: string[];
}

export interface SetLockResult extends ResultMeta {
  name: string;
  uname: string;
  locked: boolean;
  changed: boolean;
}

/** Each role given gets exactly these contacts (one id, or a list); roles left out stay as they are. */
export interface SetContactsInput {
  registrant?: string;
  admin?: string | string[];
  tech?: string | string[];
  billing?: string | string[];
}

/** What `domain.isOurs()` also compares, beyond "this registrar sponsors it". */
export interface IsOursMatch {
  /** The registrant contact id the create used. */
  registrant?: string;
  /** The domain was created at or after this moment (allow a few minutes for clock differences). */
  createdAfter?: Date | string;
}

export interface SetContactsResult extends ResultMeta {
  name: string;
  uname: string;
  /** Roles that changed: registrant, admin, tech, billing. */
  changed: string[];
}

export interface AuthCodeResetResult extends ResultMeta {
  name: string;
  uname: string;
  authInfo: string;
}

export interface AuthCodeResult extends ResultMeta {
  name: string;
  uname: string;
  authInfo: string | null;
  sponsored: boolean;
}

// ─── contact ─────────────────────────────────────────────────────────────

export interface ContactData {
  name: string;
  org?: string | null;
  /** 1 to 3 lines. */
  street: string[];
  city: string;
  sp?: string | null;
  pc?: string | null;
  /** ISO 3166-1 alpha-2, e.g. IN. */
  cc: string;
  /** +CC.NUMBER, e.g. +91.9876543210. */
  voice: string;
  fax?: string | null;
  email: string;
}

export interface ContactCreateInput extends ContactData {
  /** Generated from `contactIdPrefix` when omitted. */
  id?: string;
  /** Generated when omitted. */
  authInfo?: string;
}

export interface ContactCheckResult extends ResultMeta {
  contacts: Array<{ id: string; available: boolean; reason: string | null }>;
}

export interface ContactCreateResult extends ResultMeta {
  id: string;
  crDate: string | null;
  date: { crDate: string | null };
  authInfo: string;
}

export interface ContactInfo extends ResultMeta {
  id: string;
  roid: string | null;
  statuses: string[];
  name: string | null;
  org: string | null;
  street: string[];
  city: string | null;
  sp: string | null;
  pc: string | null;
  cc: string | null;
  voice: string | null;
  fax: string | null;
  email: string | null;
  clID: string | null;
  crID: string | null;
  upID: string | null;
  crDate: string | null;
  upDate: string | null;
  trDate: string | null;
  date: { crDate: string | null; upDate: string | null; trDate: string | null };
  authInfo: string | null;
}

export interface ContactUpdate {
  add?: { statuses?: string[] };
  rem?: { statuses?: string[] };
  /** Only the fields given change. `fax: ''` clears the fax. An address change needs street, city and cc. */
  chg?: Partial<ContactData> & { authInfo?: string };
}

export interface ContactActionResult extends ResultMeta {
  id: string;
}

// ─── host ────────────────────────────────────────────────────────────────

export interface HostCheckResult extends ResultMeta {
  hosts: Array<{ name: string; available: boolean; reason: string | null }>;
}

export interface HostCreateResult extends ResultMeta {
  name: string;
  crDate: string | null;
  date: { crDate: string | null };
}

export interface HostInfo extends ResultMeta {
  name: string;
  roid: string | null;
  statuses: string[];
  /** Addresses in canonical form: RFC 5952 for IPv6 (the registry writes them expanded), dotted quad for IPv4. */
  addrs: string[];
  clID: string | null;
  crID: string | null;
  upID: string | null;
  crDate: string | null;
  upDate: string | null;
  trDate: string | null;
  date: { crDate: string | null; upDate: string | null; trDate: string | null };
}

export interface HostUpdate {
  add?: { addrs?: string[]; statuses?: string[] };
  rem?: { addrs?: string[]; statuses?: string[] };
  chg?: { name?: string };
}

export interface HostActionResult extends ResultMeta {
  name: string;
}

export interface HostEnsureResult extends ResultMeta {
  /** Hosts this call created (without addresses). */
  created: string[];
  /** Hosts that already existed. */
  existing: string[];
}

export interface SetAddressesResult extends ResultMeta {
  name: string;
  /** Canonical form, like `HostInfo.addrs`. */
  added: string[];
  removed: string[];
}

// ─── poll ────────────────────────────────────────────────────────────────

export interface PollResult extends ResultMeta {
  /** Messages in the queue (0 when empty). */
  count: number;
  /** Id of this message; pass it to `poll.ack()`. */
  id: string | null;
  qDate: string | null;
  date: { qDate: string | null };
  /** The text of the queued message (`message` is the result's own text). */
  text: string | null;
  /** Transfer data, when the message is about a transfer. */
  transfer: Omit<TransferResult, keyof ResultMeta | 'pending' | 'fee'> | null;
}

export interface PollAckResult extends ResultMeta {
  count: number;
  id: string | null;
}
