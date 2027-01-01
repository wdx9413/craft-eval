import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// Source, dist/tests and temporary coverage builds must compare the same two source trees.
const root = dirname(fileURLToPath(import.meta.resolve('craft-eval/package.json')));
const craft = join(root, '..', 'craft');
const derived = [
  'src/eval-suite.ts', 'src/verification-sensor.ts', 'src/compaction.ts', 'src/token-budget.ts',
  'src/governance-pinning.ts', 'src/context-retrieval-capture.ts', 'src/trajectory-abstraction.ts',
  'src/failure-attribution.ts',
];

function source(file: string) {
  return readFileSync(file, 'utf8').replaceAll('\r\n', '\n');
}

test('Craft 专属用例留在被评测仓，Eval 只提供通用引擎', () => {
  assert.equal(existsSync(join(root, 'src/eval-cases.ts')), false);
  for (const file of derived) assert.ok(source(join(root, file)).trim(), `Missing implementation: ${file}`);
});

test('派生模块与 Craft 的判定逻辑逐行一致', { skip: !existsSync(craft) && '未检出相邻的 Craft 仓，无法核对两仓源码' }, () => {
  for (const file of derived) {
    const upstream = source(join(craft, 'core', basename(file)))
      .replace('import type { JsonObject } from "./infrastructure/store.ts";', "import type { JsonObject } from 'craft-common-store-local';");
    const local = source(join(root, file));
    // Only Eval enables noUncheckedIndexedAccess; this index is bounded by the loop.
    const actual = file === 'src/token-budget.ts' ? local.replace('const tier = TIER_ORDER[index]!;', 'const tier = TIER_ORDER[index];') : local;
    const lines = upstream.split('\n');
    const copy = actual.split('\n');
    for (let i = 0; i < Math.max(lines.length, copy.length); i++) {
      assert.equal(copy[i], lines[i], `${file}:${i + 1} differs from craft/core`);
    }
  }
});
