/**
 * The client certificate, its key and the server CA, checked offline before any connection.
 * The registry answers a bad certificate with a bare TLS alert, and OpenSSL's own errors say
 * little, so every fault an admin can fix is named here first. The report holds dates, sizes and
 * names: never key material.
 */
import { X509Certificate, createPrivateKey, type KeyObject } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';

import { OTE_CA, PRODUCTION_CA } from './ca.js';
import type { CredentialReport, Environment } from './types.js';

/** A certificate this close to its end is reported (days). */
export const WARN_DAYS = 30;
/** The registry console signs client certificates for RSA keys of at least this size (Dec 2026). */
export const REGISTRY_RSA_BITS = 4096;
const MAX_FILE_BYTES = 1024 * 1024;
const DAY_MS = 86_400_000;

export interface CredentialOptions {
  certificate: string;
  privateKey: string;
  passphrase?: string;
  caFile?: string;
  environment?: Environment;
  host?: string;
  /** When given, a certificate whose common name differs is reported. */
  clientId?: string;
}

/** What `connect()` hands to TLS once the report has no problems. */
export interface LoadedCredentials {
  report: CredentialReport;
  cert: string;
  key: string;
  ca: string;
}

const PEM_BEGIN = /-----BEGIN ([A-Z0-9 ]+)-----/g;
const PEM_END = /-----END ([A-Z0-9 ]+)-----/g;

function isPem(v: string): boolean {
  return v.includes('-----BEGIN ');
}

const BASE64 = /^[A-Za-z0-9+/_-]+={0,2}$/;
/** Longer than any path this library reads (PATH_MAX on Linux). */
const MAX_PATH = 4096;

/** Base64-encoded PEM (how an environment variable often holds it), decoded; null when it is not that. */
function fromBase64(value: string): string | null {
  const compact = value.replace(/\s+/g, '');
  if (compact.length < 32 || !BASE64.test(compact)) return null;
  const text = Buffer.from(compact, 'base64').toString('utf8');
  return isPem(text) ? text : null;
}

/**
 * How a value is named in a problem. Key material must never reach a message, so a value is
 * quoted only when it cannot be base64 or PEM in any spacing: one short line that, with all its
 * white space taken out, still has a character neither uses (".", "~", "\\", ":"), and no
 * "-----". Anything else is named by its length only.
 */
function shown(value: string): string {
  const compact = value.replace(/\s+/g, '');
  // eslint-disable-next-line no-control-regex
  const quotable = value.length <= 255 && !/[\x00-\x1f\x7f]/.test(value) && !value.includes('-----') && /[^A-Za-z0-9+/=_-]/.test(compact);
  return quotable ? value : `the value given (${value.length} characters)`;
}

/**
 * PEM text as given, base64-encoded PEM, or the file a path names. Returns an error sentence
 * instead of throwing; the sentence never holds the value unless it can only be a path.
 */
function readPem(value: unknown, label: string): { text: string } | { error: string } {
  if (typeof value !== 'string' || value.trim() === '') return { error: `${label} is missing (PEM text, base64-encoded PEM or a file path)` };
  if (isPem(value)) return { text: value };
  const decoded = fromBase64(value);
  if (decoded !== null) return { text: decoded };
  const what = 'not PEM text ("-----BEGIN …-----"), not base64-encoded PEM, and not the path of a readable file';
  // eslint-disable-next-line no-control-regex
  if (value.length > MAX_PATH || /[\x00-\x1f\x7f]/.test(value)) return { error: `${label}: ${shown(value)} is ${what}` };
  let fd: number | null = null;
  try {
    // One descriptor for the check and the read, so the file checked is the file read.
    // Non-blocking: opening a FIFO must not wait for a writer before fstat can refuse it.
    fd = openSync(value, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const st = fstatSync(fd);
    // It exists, so it is a path and naming it reveals nothing.
    if (!st.isFile()) return { error: `${label}: ${value} is not a file` };
    if (st.size > MAX_FILE_BYTES) return { error: `${label}: ${value} is larger than 1 MiB, so it is not a PEM file` };
    const text = readFileSync(fd, 'utf8');
    if (!isPem(text)) return { error: `${label}: ${value} is not PEM (it must hold "-----BEGIN …-----"; convert a DER file with: openssl x509 -inform der -in file.crt -out file.pem)` };
    return { text };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? 'error';
    // Windows cannot open a directory as a file.
    if (code === 'EISDIR') return { error: `${label}: ${value} is not a file` };
    const name = shown(value);
    return { error: name === value ? `${label}: cannot read ${value} (${code})` : `${label}: ${name} is ${what} (${code})` };
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/** Every match of a global `re` in `s`, overlapping ones included (each search starts one past the last match). */
function* matchesFrom(re: RegExp, s: string): Generator<RegExpExecArray> {
  re.lastIndex = 0;
  for (let m = re.exec(s); m; m = re.exec(s)) {
    yield m;
    re.lastIndex = m.index + 1;
  }
}

/**
 * The PEM blocks in order: each BEGIN header up to the first END of the same type that starts
 * at least one character after it; the search goes on after the block, or one character after
 * a header that has no END. Linear in the text: the END positions are found once, and each
 * type's list is walked forward only (headers come in order), however many headers have no END.
 */
function blocks(pem: string): Array<{ type: string; text: string }> {
  const ends = new Map<string, number[]>();
  for (const m of matchesFrom(PEM_END, pem)) {
    const list = ends.get(m[1]!);
    if (list) list.push(m.index);
    else ends.set(m[1]!, [m.index]);
  }
  const next = new Map<string, number>();
  const out: Array<{ type: string; text: string }> = [];
  PEM_BEGIN.lastIndex = 0;
  for (let m = PEM_BEGIN.exec(pem); m; m = PEM_BEGIN.exec(pem)) {
    const type = m[1]!;
    const list = ends.get(type) ?? [];
    let k = next.get(type) ?? 0;
    while (k < list.length && list[k]! < m.index + m[0].length + 1) k++;
    next.set(type, k);
    if (k === list.length) {
      PEM_BEGIN.lastIndex = m.index + 1;
      continue;
    }
    const stop = list[k]! + `-----END ${type}-----`.length;
    out.push({ type, text: pem.slice(m.index, stop) });
    PEM_BEGIN.lastIndex = stop;
  }
  return out;
}

function parseCerts(pem: string): X509Certificate[] {
  const out: X509Certificate[] = [];
  for (const b of blocks(pem)) {
    if (b.type !== 'CERTIFICATE') continue;
    try {
      out.push(new X509Certificate(b.text));
    } catch {
      // reported by the caller as "no certificate" when none parses
    }
  }
  return out;
}

function validFrom(c: X509Certificate): number {
  const d = (c as X509Certificate & { validFromDate?: Date }).validFromDate;
  return d instanceof Date ? d.getTime() : Date.parse(c.validFrom);
}

function validTo(c: X509Certificate): number {
  const d = (c as X509Certificate & { validToDate?: Date }).validToDate;
  return d instanceof Date ? d.getTime() : Date.parse(c.validTo);
}

const iso = (t: number) => new Date(t).toISOString().replace('.000Z', 'Z');
const day = (t: number) => new Date(t).toISOString().slice(0, 10);

/** `C=CA\nO=…\nCN=…` → `C=CA, O=…, CN=…`. */
function oneLine(dn: string): string {
  return dn.split('\n').filter(Boolean).join(', ');
}

function commonName(dn: string): string | null {
  for (const line of dn.split('\n')) if (line.startsWith('CN=')) return line.slice(3);
  return null;
}

function keyDetails(key: KeyObject): { type: string; bits: number | null } {
  const t = key.asymmetricKeyType ?? 'unknown';
  const d = key.asymmetricKeyDetails ?? {};
  if (t === 'rsa' || t === 'rsa-pss') return { type: t === 'rsa' ? 'RSA' : 'RSA-PSS', bits: d.modulusLength ?? null };
  if (t === 'ec') {
    const curveBits: Record<string, number> = { prime256v1: 256, 'P-256': 256, secp384r1: 384, 'P-384': 384, secp521r1: 521, 'P-521': 521 };
    return { type: 'EC', bits: d.namedCurve ? (curveBits[d.namedCurve] ?? null) : null };
  }
  return { type: t.toUpperCase(), bits: null };
}

/** The bundled server CA for an environment. */
export function bundledCa(environment: Environment): string {
  return environment === 'ote' ? OTE_CA : PRODUCTION_CA;
}

/**
 * Inspect the certificate, key and CA. `at` is the moment the certificate is judged at
 * (default now): pass a future date to ask "will it still work then?".
 */
export function inspectCredentials(options: CredentialOptions, at: Date = new Date()): LoadedCredentials {
  const now = at.getTime();
  const report: CredentialReport = {
    subject: null,
    issuer: null,
    notBefore: null,
    notAfter: null,
    daysLeft: null,
    keyType: null,
    keyBits: null,
    chainCertificates: 0,
    warnings: [],
    problems: [],
  };
  const out: LoadedCredentials = { report, cert: '', key: '', ca: '' };
  const problem = (s: string) => report.problems.push(s);
  const warn = (s: string) => report.warnings.push(s);

  // ── certificate ──
  const certRead = readPem(options.certificate, 'certificate');
  let certs: X509Certificate[] = [];
  if ('error' in certRead) problem(certRead.error);
  else {
    const types = blocks(certRead.text).map((b) => b.type);
    certs = parseCerts(certRead.text);
    if (!certs.length) {
      if (types.some((t) => t.includes('CERTIFICATE REQUEST'))) {
        problem('certificate is a certificate signing request (CSR), not a certificate: upload the CSR in the registry console (EPP Certificates > New) and use the certificate it gives you');
      } else if (types.some((t) => t.includes('PRIVATE KEY'))) {
        problem('certificate holds a private key, not a certificate: the certificate and privateKey options are swapped');
      } else problem('certificate holds no readable PEM certificate ("-----BEGIN CERTIFICATE-----")');
    } else out.cert = certs.map((c) => c.toString()).join('');
  }

  // ── key ──
  const keyRead = readPem(options.privateKey, 'privateKey');
  let key: KeyObject | null = null;
  if ('error' in keyRead) problem(keyRead.error);
  else {
    const types = blocks(keyRead.text).map((b) => b.type);
    const keyBlock = blocks(keyRead.text).find((b) => b.type.endsWith('PRIVATE KEY'));
    if (!keyBlock) {
      problem(types.includes('CERTIFICATE') ? 'privateKey holds a certificate, not a private key: the certificate and privateKey options are swapped' : 'privateKey holds no PEM private key ("-----BEGIN … PRIVATE KEY-----")');
    } else {
      const encrypted = keyBlock.type === 'ENCRYPTED PRIVATE KEY' || /Proc-Type:\s*4,ENCRYPTED/.test(keyBlock.text);
      try {
        key = createPrivateKey({ key: keyBlock.text, format: 'pem', ...(options.passphrase ? { passphrase: options.passphrase } : {}) });
        out.key = keyBlock.text;
      } catch {
        // A wrong pass phrase is not always "bad decrypt": about 1 time in 256 the decrypted
        // garbage fails as "unsupported". For an encrypted key every failure is the pass phrase.
        if (encrypted) problem(options.passphrase ? 'the passphrase does not open the private key' : 'the private key is encrypted: set the passphrase option');
        else problem('privateKey is not a valid private key');
      }
    }
  }

  // ── certificate ↔ key, dates, sizes ──
  const leaf = certs[0];
  if (leaf) {
    report.subject = oneLine(leaf.subject);
    report.issuer = oneLine(leaf.issuer);
    const from = validFrom(leaf);
    const to = validTo(leaf);
    report.notBefore = iso(from);
    report.notAfter = iso(to);
    report.daysLeft = Math.floor((to - now) / DAY_MS);
    report.chainCertificates = certs.length - 1;
    if (from > now) problem(`the client certificate is not valid before ${iso(from)}: check this computer's clock, or wait`);
    if (to <= now) problem(`the client certificate expired on ${iso(to)}: issue a new one in the registry console (EPP Certificates > New) and use it with its key`);
    else if (to - now <= WARN_DAYS * DAY_MS) warn(`the client certificate expires on ${day(to)} (${report.daysLeft} days): issue the next one in the registry console now`);
    if (leaf.ca) warn('the first certificate in the certificate file is a CA certificate; the registrar certificate should come first');
    for (const c of certs.slice(1)) {
      const end = validTo(c);
      if (end - now <= WARN_DAYS * DAY_MS) {
        warn(`the chain in the certificate file holds "${commonName(c.subject) ?? oneLine(c.subject)}", which ${end <= now ? 'expired' : 'expires'} on ${day(end)}`);
      }
    }
    const cn = commonName(leaf.subject);
    if (options.clientId && cn && cn.toLowerCase() !== options.clientId.toLowerCase()) {
      warn(`the certificate's common name "${cn}" is not the clientId "${options.clientId}": the registry refuses a login whose client ID does not match its certificate (EPP 2200)`);
    }
  }
  if (key) {
    const d = keyDetails(key);
    report.keyType = d.type;
    report.keyBits = d.bits;
    if (d.type !== 'RSA' || (d.bits ?? 0) < REGISTRY_RSA_BITS) {
      warn(`the client key is ${d.type}${d.bits ? ` ${d.bits}-bit` : ''}; the registry console signs certificates for RSA keys of ${REGISTRY_RSA_BITS} bits or more, so make the next CSR with such a key`);
    }
  }
  if (leaf && key && !leaf.checkPrivateKey(key)) {
    const other = certs.slice(1).findIndex((c) => c.checkPrivateKey(key!));
    if (other >= 0) problem('the certificate file lists the chain before the registrar certificate: put the registrar certificate first, then the chain');
    else problem('the private key does not belong to the certificate');
  }

  // ── server CA ──
  const environment = options.environment ?? 'production';
  if (options.host !== undefined && options.caFile === undefined) {
    problem('host is set, so caFile is required: a host override never uses the bundled registry CA');
  }
  let caText: string | null = null;
  let caLabel = `the bundled ${environment} CA`;
  if (options.caFile !== undefined) {
    const caRead = readPem(options.caFile, 'caFile');
    caLabel = 'caFile';
    if ('error' in caRead) problem(caRead.error);
    else caText = caRead.text;
  } else if (options.host === undefined) caText = bundledCa(environment);
  if (caText !== null) {
    const cas = parseCerts(caText);
    const valid = cas.filter((c) => validFrom(c) <= now && validTo(c) > now);
    if (!cas.length) problem(`${caLabel} holds no PEM certificate`);
    else if (!valid.length) problem(`${caLabel} holds no certificate valid today: use the CA the registry's server certificate chains to now${options.caFile === undefined ? ' (update nixi-epp)' : ''}`);
    else {
      const last = Math.max(...valid.map(validTo));
      if (last - now <= WARN_DAYS * DAY_MS) warn(`${caLabel} expires on ${day(last)}: replace it before then`);
      out.ca = valid.map((c) => c.toString()).join('');
    }
  }
  return out;
}

/**
 * Check the certificate, key and CA offline, before any connection. Returns a report with
 * `warnings` (works today) and `problems` (will fail). Never contains key material.
 */
export function checkCredentials(options: CredentialOptions, at?: Date): CredentialReport {
  return inspectCredentials(options, at).report;
}
