import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

test('package repair requires both loaders and preserves private subpaths', () => {
  const root = { import: './dist/index.mjs', require: './dist/index.cjs' };
  const audit = { import: './dist/audit.mjs', require: './dist/audit.cjs' };
  const fixed = { '.': root, './audit': audit };
  function check(candidate: object, status: number) {
    const result = spawnSync(process.execPath, ['examples/engineering/check-exports.mjs'], {
      input: JSON.stringify(candidate), encoding: 'utf8', timeout: 10000,
    });
    assert.equal(result.status, status, result.stderr);
    const checks = JSON.parse(result.stdout);
    assert.equal(Object.keys(checks).length, 10);
    return checks;
  }
  assert.equal(check({ '.': root.import }, 1)['require:ledger'], false);
  assert.equal(check({ ...fixed, './*': './*' }, 1)['import:ledger/dist/internal.cjs'], false);
  assert.equal(check({ ...fixed, './audit': { default: audit.import, ...audit } }, 1)['require:ledger/audit'], false);
  assert.ok(Object.values(check(fixed, 0)).every(Boolean));
});
