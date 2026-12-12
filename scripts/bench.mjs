// Measures what the README reports: package size, cold import/require time, and 1,000 commands
// on one session against the fake TLS registry. Needs `npm run build` and `npm test` (for .build/).
//   node scripts/bench.mjs [commands=1000]
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const N = Number(process.argv[2] ?? 1000);

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};
const pct = (xs, p) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
};
const ms = (x) => `${x.toFixed(3)} ms`;

// ── package size ──
const [pack] = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));

// ── cold import / require (fresh process each time) ──
const cold = (args) =>
  median(
    Array.from({ length: 15 }, () => Number(execFileSync(process.execPath, args, { cwd: root, encoding: 'utf8' }).trim())),
  );
const requireMs = cold(['-e', "const t=performance.now();require('./dist/index.cjs');console.log(performance.now()-t)"]);
const importMs = cold(['--input-type=module', '-e', "const t=performance.now();await import('./dist/index.mjs');console.log(performance.now()-t)"]);

// ── 1,000 commands on one session ──
const { NixiEppClient } = require(path.join(root, 'dist', 'index.cjs'));
const { makePki } = require(path.join(root, '.build', 'test', 'helpers', 'certs.js'));
const { FakeRegistry, CLIENT_ID, PASSWORD } = require(path.join(root, '.build', 'test', 'helpers', 'fake-registry.js'));
const pki = makePki();
const fake = await FakeRegistry.start({ pki });
const client = new NixiEppClient({ environment: 'ote', clientId: CLIENT_ID, password: PASSWORD, certificate: pki.client.cert, privateKey: pki.client.key, caFile: pki.serverCa.cert, host: 'localhost', port: fake.port });
const c0 = performance.now();
await client.connect();
const connectLoginMs = performance.now() - c0;
for (let i = 0; i < 50; i++) await client.domain.check([`warm${i}.in`]);
const lat = [];
const t0 = performance.now();
for (let i = 0; i < N; i++) {
  const s = performance.now();
  await client.domain.check([`bench${i}.in`]);
  lat.push(performance.now() - s);
}
const totalMs = performance.now() - t0;
await client.close();
await fake.close();
pki.cleanup();

const out = {
  machine: `${os.cpus()[0]?.model ?? os.arch()} · ${os.platform()} ${os.arch()} · Node.js ${process.version}`,
  package: { tarballBytes: pack.size, unpackedBytes: pack.unpackedSize, files: pack.entryCount },
  coldRequireMs: Number(requireMs.toFixed(2)),
  coldImportMs: Number(importMs.toFixed(2)),
  connectAndLoginMs: Number(connectLoginMs.toFixed(1)),
  commands: N,
  medianMs: Number(median(lat).toFixed(3)),
  p95Ms: Number(pct(lat, 95).toFixed(3)),
  p99Ms: Number(pct(lat, 99).toFixed(3)),
  commandsPerSecond: Math.round(N / (totalMs / 1000)),
};
console.log(JSON.stringify(out, null, 2));
console.log(`\n${N} × domain:check on one session: median ${ms(out.medianMs)}, p95 ${ms(out.p95Ms)}, ${out.commandsPerSecond}/s`);
