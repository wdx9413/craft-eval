// Resolve only. Never import or execute code supplied by the subject.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const candidate = JSON.parse(readFileSync(0, 'utf8'));
const root = realpathSync(mkdtempSync(join(tmpdir(), 'exports-check-')));
try {
  const dir = join(root, 'node_modules', 'ledger');
  mkdirSync(join(dir, 'dist'), { recursive: true });
  for (const name of ['index.mjs', 'index.cjs', 'audit.mjs', 'audit.cjs', 'internal.cjs']) {
    writeFileSync(join(dir, 'dist', name), '');
  }
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'ledger', exports: candidate }));
  const resolver = new URL('./resolve-exports.mjs', import.meta.url);
  const program = `import { check } from ${JSON.stringify(resolver.href)};
    process.stdout.write(JSON.stringify(check(import.meta.resolve)));`;
  const checks = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', program], {
    cwd: root, encoding: 'utf8', env: { NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE }, timeout: 5000,
  }));
  process.stdout.write(`${JSON.stringify(checks)}\n`);
  process.exitCode = Number(!Object.values(checks).every(Boolean));
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
