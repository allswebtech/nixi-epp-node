// The published package: what `npm pack` puts in the tarball loads as ESM and as CommonJS,
// imports only node: built-ins (no dynamic require, no file read at import), and still works
// after a bundler (esbuild, standing in for webpack / Turbopack in a Next.js route handler or
// server action) has inlined it. Run after `npm run build` and the TypeScript test build.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));

let work;
let installed;
before(() => {
  work = mkdtempSync(path.join(tmpdir(), 'nixi-epp-pack-'));
  const out = execFileSync('npm', ['pack', '--json', '--pack-destination', work], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const [{ filename }] = JSON.parse(out);
  installed = path.join(work, 'node_modules', 'nixi-epp');
  mkdirSync(installed, { recursive: true });
  execFileSync('tar', ['-xzf', path.join(work, filename), '-C', installed, '--strip-components=1']);
});
after(() => rmSync(work, { recursive: true, force: true }));

const PUBLIC = ['DEFAULT_PORT', 'HOSTS', 'NS', 'NixiEppClient', 'NixiEppError', 'OTE_CA', 'PRODUCTION_CA', 'checkCredentials', 'generateAuthCode', 'generateContactId', 'isNixiEppError', 'isRetryableEppCode'];

describe('package', () => {
  it('the tarball holds only dist/, README, LICENSE and package.json', () => {
    const files = [];
    const walk = (d, rel = '') => {
      for (const f of readdirSync(d, { withFileTypes: true })) {
        if (f.isDirectory()) walk(path.join(d, f.name), `${rel}${f.name}/`);
        else files.push(`${rel}${f.name}`);
      }
    };
    walk(installed);
    for (const f of files) assert.match(f, /^(dist\/|README\.md$|LICENSE$|package\.json$)/, f);
    for (const f of ['dist/index.mjs', 'dist/index.cjs', 'dist/index.d.mts', 'dist/index.d.cts', 'dist/types/index.d.ts']) assert.ok(files.includes(f), f);
  });

  it('loads as ESM with the public API', async () => {
    const m = await import(path.join(installed, 'dist', 'index.mjs'));
    assert.deepEqual(Object.keys(m).sort(), PUBLIC);
  });

  it('loads as CommonJS with the same API, by package name', () => {
    const req = createRequire(path.join(work, 'x.js'));
    const m = req('nixi-epp');
    assert.deepEqual(Object.keys(m).sort(), PUBLIC);
    assert.equal(typeof m.NixiEppClient, 'function');
    assert.equal(m.HOSTS.production, 'epp.nixiregistry.in');
  });

  it('resolves import → .mjs and require → .cjs through "exports"', () => {
    const run = (code) => execFileSync(process.execPath, ['--input-type=module', '-e', code], { cwd: work, encoding: 'utf8' }).trim();
    assert.match(run("console.log(import.meta.resolve('nixi-epp'))"), /dist\/index\.mjs$/);
    assert.match(execFileSync(process.execPath, ['-e', "console.log(require.resolve('nixi-epp'))"], { cwd: work, encoding: 'utf8' }).trim(), /dist\/index\.cjs$/);
  });

  it('imports only node: built-ins, with no dynamic require, import.meta or file path tricks', () => {
    const esm = readFileSync(path.join(installed, 'dist', 'index.mjs'), 'utf8');
    const cjs = readFileSync(path.join(installed, 'dist', 'index.cjs'), 'utf8');
    const esmImports = [...esm.matchAll(/^import\s.*?from\s+"([^"]+)"/gm)].map((m) => m[1]);
    assert.ok(esmImports.length > 0);
    for (const spec of esmImports) assert.match(spec, /^node:/, spec);
    assert.ok(!/\bimport\(/.test(esm), 'dynamic import in ESM build');
    const requires = [...cjs.matchAll(/\brequire\(([^)]*)\)/g)].map((m) => m[1]);
    for (const r of requires) assert.match(r, /^"node:[a-z_/]+"$/, `require(${r})`);
    for (const code of [esm, cjs]) {
      assert.ok(!code.includes('import.meta'), 'import.meta');
      assert.ok(!/__dirname|__filename/.test(code), '__dirname');
      assert.ok(!/readFileSync\(new URL/.test(code), 'file read by URL');
    }
  });

  it('opens no socket at import time', () => {
    const preload = path.join(work, 'no-net.cjs');
    writeFileSync(preload, "const net = require('node:net'); net.Socket.prototype.connect = function () { throw new Error('network at import'); };\n");
    const r = spawnSync(process.execPath, ['-r', preload, '-e', "require('nixi-epp'); import('nixi-epp').then(() => console.log('ok'))"], { cwd: work, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), 'ok');
  });

  it('package.json: metadata people and search engines need', () => {
    assert.equal(pkg.name, 'nixi-epp');
    assert.equal(pkg.license, 'MIT');
    assert.equal(pkg.sideEffects, false);
    assert.deepEqual(pkg.dependencies ?? {}, {});
    assert.equal(pkg.engines.node, '>=20');
    for (const k of ['nixi', 'epp', 'inregistry', 'in-registry', 'tucows-registry', 'tucowsregistry', 'nixi-registry', 'dot-in-domains', 'rfc5730', 'epp-client']) assert.ok(pkg.keywords.includes(k), k);
    assert.match(pkg.description, /\.IN Registry.*NIXI.*Tucows Registry Services/);
    assert.equal(Object.keys(pkg.exports['.'])[0], 'import', 'ESM first');
  });
});

describe('bundled into an application (Next.js server-style)', () => {
  let fake;
  let pki;
  before(async () => {
    const certs = require(path.join(root, '.build', 'test', 'helpers', 'certs.js'));
    const { FakeRegistry } = require(path.join(root, '.build', 'test', 'helpers', 'fake-registry.js'));
    pki = certs.makePki();
    fake = await FakeRegistry.start({ pki });
  });
  after(async () => {
    await fake?.close();
    pki?.cleanup();
  });

  for (const format of ['esm', 'cjs']) {
    it(`esbuild ${format} bundle runs a real session`, async () => {
      const esbuild = require('esbuild');
      const app = path.join(work, `app-${format}`);
      mkdirSync(app, { recursive: true });
      const src = path.join(app, 'route.mjs');
      // A route-handler-like module: the client is created per request, nothing at import.
      writeFileSync(
        src,
        `import { NixiEppClient, generateAuthCode, isNixiEppError } from 'nixi-epp';
export async function GET(env) {
  const client = new NixiEppClient({ environment: 'ote', clientId: 'example_in', password: env.PASSWORD, certificate: env.CERT, privateKey: env.KEY, caFile: env.CA, host: 'localhost', port: Number(env.PORT) });
  try {
    return await client.withSession(async (c) => ({ check: (await c.domain.check(['bundled.in'])).domains, code: generateAuthCode().length }));
  } catch (e) { return { error: isNixiEppError(e) ? e.kind + ': ' + e.message : String(e) }; }
}
GET(process.env).then((out) => console.log(JSON.stringify(out)));
`,
      );
      const outfile = path.join(app, format === 'esm' ? 'out.mjs' : 'out.cjs');
      await esbuild.build({
        entryPoints: [src],
        bundle: true,
        platform: 'node',
        target: 'node20',
        format,
        outfile,
        absWorkingDir: work,
        nodePaths: [path.join(work, 'node_modules')],
        conditions: [format === 'esm' ? 'import' : 'require'],
        logLevel: 'error',
      });
      const bundled = readFileSync(outfile, 'utf8');
      assert.ok(bundled.includes('TRS OT&E Server Root CA 2026') || bundled.includes('MIIF'), 'the CA PEM is inlined');
      const env = { ...process.env, PASSWORD: 'Ex4mple-Pass!', CERT: pki.client.cert, KEY: pki.client.key, CA: pki.serverCa.cert, PORT: String(fake.port) };
      const r = await new Promise((resolve) => {
        const child = require('node:child_process').execFile(process.execPath, [outfile], { env, cwd: app }, (err, stdout, stderr) => resolve({ err, stdout, stderr }));
        void child;
      });
      assert.equal(r.err, null, r.stderr);
      const out = JSON.parse(r.stdout.trim());
      assert.deepEqual(out, { check: [{ name: 'bundled.in', uname: 'bundled.in', available: true, reason: null }], code: 16 });
    });
  }
});
