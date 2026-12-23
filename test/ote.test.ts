/**
 * The OT&E live suite (test/ote/run.mjs), run offline against the fake registry with two
 * registrar accounts, from the built dist/ exactly as an operator runs it. Plus its refusal to
 * start against production, under a preload that makes every socket connection throw.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { PRODUCTION_CA } from '../src/ca.js';
import { makePki, type Issued, type Pki } from './helpers/certs.js';
import { ROOT } from './helpers/common.js';
import { CLIENT_ID, FakeRegistry, PASSWORD } from './helpers/fake-registry.js';

const RUN = path.join(ROOT, 'test', 'ote', 'run.mjs');
const NO_NETWORK = path.join(ROOT, 'test', 'ote', 'no-network.cjs');
const built = existsSync(path.join(ROOT, 'dist', 'index.mjs'));
const B_ID = 'other_in';
const B_PASSWORD = 'B-Pass-0001!';

/** Run the suite in a child process (the fake keeps answering in this one). */
function runSuite(env: Record<string, string>, preload = false): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('NIXI_OTE_')));
    const child = spawn(process.execPath, [...(preload ? ['--require', NO_NETWORK] : []), RUN], { cwd: ROOT, env: { ...clean, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => (stdout += d));
    child.stderr.on('data', (d: Buffer) => (stderr += d));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

describe('OT&E live suite: refuses production before any connection', () => {
  for (const host of ['epp.nixiregistry.in', 'EPP.NIXIREGISTRY.IN', 'epp.nixiregistry.in.', 'nixiregistry.in', '203.0.113.10']) {
    it(`refuses ${host}`, async () => {
      const r = await runSuite({ NIXI_OTE_HOST: host, NIXI_OTE_A_CLIENT_ID: 'example_in', NIXI_OTE_A_PASSWORD: 'x', NIXI_OTE_A_CERT: '/nonexistent/a.crt', NIXI_OTE_A_KEY: '/nonexistent/a.key' }, true);
      assert.equal(r.code, 2, r.stdout + r.stderr);
      assert.match(r.stderr, /refusing to run against/);
      assert.doesNotMatch(r.stderr + r.stdout, /NETWORK BLOCKED/);
    });
  }

  it('refuses a CA holding the production root, even for a host that looks like OT&E', { skip: built ? false : 'dist/ is not built' }, async () => {
    const r = await runSuite({ NIXI_OTE_HOST: 'epp.ote.example.test', NIXI_OTE_CA: PRODUCTION_CA }, true);
    assert.equal(r.code, 2, r.stdout + r.stderr);
    assert.match(r.stderr, /PRODUCTION root CA/);
  });

  it('names the missing variables', { skip: built ? false : 'dist/ is not built' }, async () => {
    const r = await runSuite({}, true);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /set NIXI_OTE_A_CLIENT_ID, NIXI_OTE_A_PASSWORD, NIXI_OTE_A_CERT, NIXI_OTE_A_KEY/);
  });

  it('the preload really blocks a connection (the guard above is not what stopped it)', async () => {
    const r = await new Promise<{ code: number | null; stderr: string }>((resolve) => {
      const child = spawn(process.execPath, ['--require', NO_NETWORK, '-e', "require('node:net').connect(9, '127.0.0.1')"], { stdio: ['ignore', 'ignore', 'pipe'] });
      let stderr = '';
      child.stderr.on('data', (d: Buffer) => (stderr += d));
      child.on('close', (code) => resolve({ code, stderr }));
    });
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /NETWORK BLOCKED/);
  });
});

describe('OT&E live suite: every scenario against the fake registry', { skip: built ? false : 'dist/ is not built' }, () => {
  let pki: Pki;
  let fake: FakeRegistry;
  let clientB: Issued;
  let out: string;
  before(async () => {
    pki = makePki();
    clientB = pki.issue({ cn: B_ID, days: 365 });
    fake = await FakeRegistry.start({ pki, accounts: { [CLIENT_ID]: PASSWORD, [B_ID]: B_PASSWORD }, idleSeconds: 2 });
    out = mkdtempSync(path.join(tmpdir(), 'nixi-epp-ote-'));
  });
  after(async () => {
    await fake.close();
    pki.cleanup();
    rmSync(out, { recursive: true, force: true });
  });

  const accountEnv = () => ({
    NIXI_OTE_HOST: 'localhost',
    NIXI_OTE_PORT: String(fake.port),
    NIXI_OTE_CA: pki.serverCa.cert,
    NIXI_OTE_A_CLIENT_ID: CLIENT_ID,
    NIXI_OTE_A_PASSWORD: PASSWORD,
    NIXI_OTE_A_CERT: pki.client.cert,
    NIXI_OTE_A_KEY: pki.client.key,
    NIXI_OTE_B_CLIENT_ID: B_ID,
    NIXI_OTE_B_PASSWORD: B_PASSWORD,
    NIXI_OTE_B_CERT: clientB.cert,
    NIXI_OTE_B_KEY: clientB.key,
  });

  it('S05 is skipped with a note when no glue addresses are given', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'nixi-epp-ote-'));
    try {
      const r = await runSuite({ ...accountEnv(), NIXI_OTE_ONLY: 'S05', NIXI_OTE_OUT: dir });
      assert.equal(r.code, 0, r.stdout + r.stderr);
      assert.match(r.stdout, /S05 +skipped: set NIXI_OTE_GLUE_IPV4 and NIXI_OTE_GLUE_IPV6/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('without NIXI_OTE_OUT the report goes to the system temp folder, never into the repository', async () => {
    const before = readdirSync(ROOT).filter((f) => f.startsWith('ote-report-'));
    const r = await runSuite({ ...accountEnv(), NIXI_OTE_ONLY: 'S05' });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const dir = /report in (\S+)/.exec(r.stdout)?.[1];
    assert.ok(dir && dir.startsWith(path.join(tmpdir(), 'nixi-epp-ote-')), `report folder ${dir}`);
    try {
      assert.ok(existsSync(path.join(dir, 'report.json')));
      assert.equal(statSync(dir).mode & 0o777, 0o700, 'only the operator can read it');
      assert.equal(statSync(path.join(dir, 'report.json')).mode & 0o777, 0o600);
      assert.deepEqual(readdirSync(ROOT).filter((f) => f.startsWith('ote-report-')), before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('without NIXI_OTE_OUT the report folder is new: a folder already at a guessable name is not used', async () => {
    // The names the suite would have used before (nixi-epp-ote-<UTC time to the second>), planted for the next minute
    // in a temp folder of this test's own, which the suite gets as its temp folder.
    const temp = mkdtempSync(path.join(tmpdir(), 'nixi-epp-ote-test-'));
    const planted: string[] = [];
    for (let s = -2; s < 60; s++) {
      const stamp = new Date(Date.now() + s * 1000).toISOString().replace(/[-:T]/g, '').slice(0, 14);
      const dir = path.join(temp, `nixi-epp-ote-${stamp}`);
      if (existsSync(dir)) continue;
      mkdirSync(dir, { mode: 0o700 });
      writeFileSync(path.join(dir, 'planted'), '');
      planted.push(dir);
    }
    let dir: string | undefined;
    try {
      const r = await runSuite({ ...accountEnv(), NIXI_OTE_ONLY: 'S05', TMPDIR: temp, TMP: temp, TEMP: temp });
      assert.equal(r.code, 0, r.stdout + r.stderr);
      dir = /report in (\S+)/.exec(r.stdout)?.[1];
      assert.ok(dir && !planted.includes(dir), `report folder ${dir}`);
      assert.equal(path.dirname(dir), temp, 'the suite used the temp folder it was given');
      assert.ok(!existsSync(path.join(dir, 'planted')));
      assert.equal(statSync(dir).mode & 0o777, 0o700);
    } finally {
      rmSync(temp, { recursive: true, force: true });
      if (dir && path.dirname(dir) !== temp) rmSync(dir, { recursive: true, force: true });
    }
  });

  it('.gitignore covers a report folder written inside the repository', () => {
    assert.match(readFileSync(path.join(ROOT, '.gitignore'), 'utf8'), /^ote-report-\*\/$/m);
  });

  it('runs S01 to S16 and the cleanup, all steps pass, secrets masked', { timeout: 120_000 }, async () => {
    const r = await runSuite({
      ...accountEnv(),
      // Documentation addresses (RFC 5737, RFC 3849), let through for the local fake only. The IPv6
      // one is written expanded, as an operator might: the suite and the library compare canonical forms.
      NIXI_OTE_ALLOW_DOCUMENTATION_ADDRESSES: '1',
      NIXI_OTE_GLUE_IPV4: '203.0.113.53',
      NIXI_OTE_GLUE_IPV6: '2001:db8:0:0:0:0:0:53',
      NIXI_OTE_PREFIX: 'OTE',
      NIXI_OTE_OUT: out,
      NIXI_OTE_IDLE_SECONDS: '8',
      NIXI_OTE_ALLOW_PASSWORD_CHANGE: '1',
    });
    assert.equal(r.code, 0, `exit ${r.code}\n${r.stdout.split('\n').filter((l) => l.startsWith('FAIL')).join('\n')}\n${r.stderr}`);

    type Step = { id: string; command: string; code: number | null; pass: boolean | null; msg: string | null };
    const report = JSON.parse(readFileSync(path.join(out, 'report.json'), 'utf8')) as {
      steps: Step[];
      summary: { passed: number; failed: number };
      leftovers: string[];
      peakSessions: number;
      greeting: { serverId: string };
    };
    assert.equal(report.summary.failed, 0);
    assert.ok(report.summary.passed > 80, `passed ${report.summary.passed}`);
    for (let i = 1; i <= 16; i++) {
      const id = `S${String(i).padStart(2, '0')}`;
      assert.ok(report.steps.some((s) => s.id === id || s.id.startsWith(`${id}.`)), `${id} ran`);
    }
    assert.equal(report.greeting.serverId, 'nixi EPP Server - test');
    const byId = (id: string) => report.steps.find((s) => s.id === id)!;
    for (const id of ['S05.1', 'S05.2', 'S05.3', 'S05.4', 'S05.5', 'S05.6']) assert.equal(byId(id).pass, true, `${id} with glue`);
    assert.equal(byId('S07.3').code, 2004, 'the stale renew is refused with 2004');
    assert.equal(byId('S13.1').code, 2004, '.in refuses table hi');
    assert.equal(byId('S13.3').pass, true, '.भारत takes table hi');
    assert.equal(byId('S13.3i').pass, true, 'uname from the A-label');
    assert.equal(byId('S13.4').code, 2004, '.in without the idn extension is refused');
    assert.equal(byId('S13.5').code, 2004, '.भारत without the idn extension is refused');
    assert.ok(report.steps.some((s) => s.id === 'S13.2'), 'the .भारत check ran');
    assert.equal(byId('S08.4').code, 2202);
    assert.equal(byId('S08.5').code, 1001);
    assert.equal(byId('S08.12').pass, true, 'B sponsors the domain after the approval');
    assert.equal(byId('S10.2').code, 1000, 'a delete inside add grace purges');
    assert.equal(byId('S10.8').code, 1001);
    assert.equal(byId('S14.4').pass, true, 'the idle session was closed by the server');
    assert.equal(byId('S15.4').pass, true, 'the original password works again');
    assert.equal(byId('S16.1').code, 2200);
    assert.ok(report.peakSessions <= 4 && report.peakSessions >= 3, `peak sessions ${report.peakSessions}`);

    // The password is back, and the run left nothing but what the registry keeps itself.
    assert.equal(fake.password, PASSWORD);
    assert.equal(fake.accounts.get(B_ID), B_PASSWORD);
    const stamp = /ote-(\d{14})-/.exec(r.stdout + JSON.stringify(report))?.[1];
    assert.ok(stamp);
    for (const d of fake.domains.values()) if (d.name.includes(stamp)) assert.ok(d.statuses.includes('pendingDelete'), `${d.name} left active`);
    assert.deepEqual([...fake.hosts.keys()].filter((h) => h.includes(stamp)), []);
    for (const l of report.leftovers) assert.match(l, /contact .*still in use/, l);

    // The transcript is masked.
    const transcript = readFileSync(path.join(out, 'transcript.log'), 'utf8');
    assert.ok(transcript.length > 10_000);
    for (const secret of [PASSWORD, B_PASSWORD]) assert.ok(!transcript.includes(secret), 'a password in the transcript');
    assert.doesNotMatch(transcript, /<(?:\w+:)?(?:pw|newPW)>(?!\*\*\*\*<)/, 'an unmasked <pw> or <newPW>');
    assert.equal(readFileSync(path.join(out, 'password-recovery.txt'), 'utf8'), '', 'the recovery file is emptied once the original password is back');
  });
});
