import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { NixiEppClient } from '../../src/client.js';
import type { LogEvent, NixiEppOptions } from '../../src/types.js';
import type { Pki } from './certs.js';
import { CLIENT_ID, PASSWORD, type FakeRegistry } from './fake-registry.js';

/** The repository root (tests run from .build/test/…). */
export const ROOT = path.resolve(__dirname, '..', '..', '..');

export function optionsFor(fake: FakeRegistry, pki: Pki, over: Partial<NixiEppOptions> = {}): NixiEppOptions {
  return {
    environment: 'ote',
    clientId: CLIENT_ID,
    password: PASSWORD,
    certificate: pki.client.cert,
    privateKey: pki.client.key,
    caFile: pki.serverCa.cert,
    host: fake.host,
    port: fake.port,
    timeouts: { connect: 5, read: 5 },
    ...over,
  };
}

export function clientFor(fake: FakeRegistry, pki: Pki, over: Partial<NixiEppOptions> = {}): { client: NixiEppClient; events: LogEvent[] } {
  const events: LogEvent[] = [];
  const client = new NixiEppClient(optionsFor(fake, pki, { logger: (e) => events.push(e), ...over }));
  return { client, events };
}

/** Wait until `cond` is true (polling), at most `ms`. */
export async function until(cond: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 10));
  }
}

let xmllintChecked: boolean | null = null;

export function hasXmllint(): boolean {
  if (xmllintChecked === null) xmllintChecked = spawnSync('xmllint', ['--version'], { stdio: 'ignore' }).status === 0;
  return xmllintChecked;
}

/** Validate each document against the IETF schemas with xmllint. Returns the failures. */
export function xsdFailures(docs: readonly string[]): string[] {
  const dir = mkdtempSync(path.join(tmpdir(), 'nixi-epp-xsd-'));
  try {
    const files = docs.map((d, i) => {
      const f = path.join(dir, `doc${String(i).padStart(4, '0')}.xml`);
      writeFileSync(f, d);
      return f;
    });
    const schema = path.join(ROOT, 'test', 'xsd', 'all.xsd');
    const failures: string[] = [];
    // One xmllint run per 200 documents.
    for (let i = 0; i < files.length; i += 200) {
      const batch = files.slice(i, i + 200);
      try {
        execFileSync('xmllint', ['--noout', '--schema', schema, ...batch], { stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (err) {
        const out = String((err as { stderr?: Buffer }).stderr ?? '');
        for (const line of out.split('\n')) {
          const m = /doc(\d{4})\.xml/.exec(line);
          if (m && !/validates$/.test(line)) failures.push(`${line}\n  ${docs[Number(m[1])]!.slice(0, 600)}`);
        }
      }
    }
    return failures;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
