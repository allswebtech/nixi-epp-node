/**
 * Throwaway TLS material for the fake registry, made with the openssl CLI in a temp dir at test
 * time: a server CA and a server certificate for localhost / 127.0.0.1, a client CA and client
 * certificates, and a rogue CA whose certificates the fake refuses. Never real registry material.
 *
 * Digest and curve are spelled out on every call: LibreSSL (macOS) defaults to SHA-1 and explicit
 * curve parameters, which Node's OpenSSL refuses.
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

export interface Issued {
  cert: string;
  key: string;
  certFile: string;
  keyFile: string;
}

export type KeyKind = 'ec' | 'rsa2048' | 'rsa4096';

export interface IssueOptions {
  cn: string;
  key?: KeyKind;
  /** Signed by this CA (default: the client CA). */
  ca?: Issued;
  /** Valid for this many days from now (default 30). */
  days?: number;
  /** Exact validity, `YYYYMMDDHHMMSSZ`. */
  startDate?: string;
  endDate?: string;
  /** Extensions file content (default: a client certificate). */
  ext?: string;
}

export interface Pki {
  dir: string;
  serverCa: Issued;
  server: Issued;
  /** A server certificate for another host name, signed by the server CA. */
  wrongHost: Issued;
  clientCa: Issued;
  client: Issued;
  rogueCa: Issued;
  rogue: Issued;
  issue(opts: IssueOptions): Issued;
  /** The key of `issued`, encrypted with `passphrase` (PKCS#8, AES-256-CBC). */
  encrypt(issued: Issued, passphrase: string): string;
  /** A CSR for a new key. */
  csr(cn: string): string;
  cleanup(): void;
}

function ossl(cwd: string, args: string[]): void {
  execFileSync('openssl', args, { cwd, stdio: ['ignore', 'ignore', 'pipe'] });
}

const CLIENT_EXT = 'basicConstraints=critical,CA:FALSE\nextendedKeyUsage=clientAuth\n';
const SERVER_EXT = (san: string) => `basicConstraints=critical,CA:FALSE\nextendedKeyUsage=serverAuth\nsubjectAltName=${san}\n`;

export function makePki(): Pki {
  const dir = mkdtempSync(path.join(tmpdir(), 'nixi-epp-test-'));
  let n = 0;
  const file = (name: string) => path.join(dir, name);
  const read = (name: string) => readFileSync(file(name), 'utf8');

  const genKey = (name: string, kind: KeyKind) => {
    if (kind === 'ec') ossl(dir, ['genpkey', '-algorithm', 'EC', '-pkeyopt', 'ec_paramgen_curve:P-256', '-pkeyopt', 'ec_param_enc:named_curve', '-out', name]);
    else ossl(dir, ['genpkey', '-algorithm', 'RSA', '-pkeyopt', `rsa_keygen_bits:${kind === 'rsa4096' ? 4096 : 2048}`, '-out', name]);
  };

  const makeCa = (cn: string): Issued => {
    const id = `ca${++n}`;
    genKey(`${id}.key`, 'ec');
    ossl(dir, ['req', '-x509', '-new', '-sha256', '-key', `${id}.key`, '-days', '30', '-subj', `/CN=${cn}`, '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign', '-out', `${id}.pem`]);
    return { cert: read(`${id}.pem`), key: read(`${id}.key`), certFile: file(`${id}.pem`), keyFile: file(`${id}.key`) };
  };

  const issueWith = (ca: Issued, opts: IssueOptions): Issued => {
    const id = `c${++n}`;
    genKey(`${id}.key`, opts.key ?? 'ec');
    ossl(dir, ['req', '-new', '-sha256', '-key', `${id}.key`, '-subj', `/CN=${opts.cn}`, '-out', `${id}.csr`]);
    writeFileSync(file(`${id}.ext`), opts.ext ?? CLIENT_EXT);
    if (opts.startDate || opts.endDate) {
      // `openssl ca` is the portable way to set exact dates (x509 -not_before is OpenSSL 3.4+).
      writeFileSync(file(`${id}.idx`), '');
      writeFileSync(file(`${id}.srl`), randomBytes(8).toString('hex') + '\n');
      writeFileSync(
        file(`${id}.cnf`),
        `[ca]\ndefault_ca=d\n[d]\ndatabase=${id}.idx\nnew_certs_dir=.\nserial=${id}.srl\ndefault_md=sha256\npolicy=p\nunique_subject=no\n[p]\ncommonName=supplied\n`,
      );
      ossl(dir, ['ca', '-batch', '-notext', '-config', `${id}.cnf`, '-cert', ca.certFile, '-keyfile', ca.keyFile, '-in', `${id}.csr`, '-out', `${id}.pem`, '-extfile', `${id}.ext`, '-startdate', opts.startDate ?? '20200101000000Z', '-enddate', opts.endDate ?? '20991231000000Z']);
    } else {
      ossl(dir, ['x509', '-req', '-sha256', '-in', `${id}.csr`, '-CA', ca.certFile, '-CAkey', ca.keyFile, '-set_serial', `0x${randomBytes(8).toString('hex')}`, '-days', String(opts.days ?? 30), '-extfile', `${id}.ext`, '-out', `${id}.pem`]);
    }
    return { cert: read(`${id}.pem`), key: read(`${id}.key`), certFile: file(`${id}.pem`), keyFile: file(`${id}.key`) };
  };

  const serverCa = makeCa('Test EPP Server CA');
  const clientCa = makeCa('Test EPP Client CA');
  const rogueCa = makeCa('Rogue CA');
  const pki: Pki = {
    dir,
    serverCa,
    server: issueWith(serverCa, { cn: 'localhost', ext: SERVER_EXT('DNS:localhost,IP:127.0.0.1') }),
    wrongHost: issueWith(serverCa, { cn: 'other.example', ext: SERVER_EXT('DNS:other.example') }),
    clientCa,
    client: issueWith(clientCa, { cn: 'example_in' }),
    rogueCa,
    rogue: issueWith(rogueCa, { cn: 'example_in' }),
    issue: (opts) => issueWith(opts.ca ?? clientCa, opts),
    encrypt: (issued, passphrase) => {
      const id = `e${++n}`;
      ossl(dir, ['pkcs8', '-topk8', '-in', issued.keyFile, '-out', `${id}.pem`, '-v2', 'aes-256-cbc', '-passout', `pass:${passphrase}`]);
      return read(`${id}.pem`);
    },
    csr: (cn) => {
      const id = `r${++n}`;
      genKey(`${id}.key`, 'ec');
      ossl(dir, ['req', '-new', '-sha256', '-key', `${id}.key`, '-subj', `/CN=${cn}`, '-out', `${id}.csr`]);
      return read(`${id}.csr`);
    },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
  return pki;
}
