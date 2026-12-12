// Build: type declarations with tsc, then one ESM and one CommonJS bundle with esbuild.
// Output: dist/index.mjs, dist/index.cjs, dist/index.d.mts, dist/index.d.cts, dist/types/*.d.ts
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const dist = path.join(root, 'dist');
rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });

const tsc = spawnSync(process.execPath, [path.join(root, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', path.join(root, 'tsconfig.build.json')], { stdio: 'inherit' });
if (tsc.status !== 0) process.exit(tsc.status ?? 1);

// Keep only the declaration files the public entry reaches; internal modules stay out of the package.
const typesDir = path.join(dist, 'types');
const reached = new Set();
const visit = (file) => {
  if (reached.has(file)) return;
  reached.add(file);
  const text = readFileSync(path.join(typesDir, file), 'utf8');
  for (const m of text.matchAll(/(?:from\s+|import\()['"]\.\/([\w-]+)\.js['"]/g)) visit(`${m[1]}.d.ts`);
};
visit('index.d.ts');
for (const f of readdirSync(typesDir)) if (!reached.has(f)) rmSync(path.join(typesDir, f));

const esbuild = require('esbuild');
const common = {
  entryPoints: [path.join(root, 'src/index.ts')],
  bundle: true,
  platform: 'node',
  target: 'node20',
  packages: 'external',
  legalComments: 'none',
  sourcemap: false,
  logLevel: 'warning',
};
await esbuild.build({ ...common, format: 'esm', outfile: path.join(dist, 'index.mjs') });
await esbuild.build({ ...common, format: 'cjs', outfile: path.join(dist, 'index.cjs') });

// One declaration tree (CommonJS-format, as the package type is commonjs), re-exported for
// both entry points so each condition gets a types file of its own format.
const shim = "export * from './types/index.js';\n";
writeFileSync(path.join(dist, 'index.d.mts'), shim);
writeFileSync(path.join(dist, 'index.d.cts'), shim);
console.log('built dist/');
