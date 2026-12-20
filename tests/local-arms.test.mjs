import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { matrix, compare } from '../scripts/autonomy.mjs';
import fs from 'node:fs';

test('all local configurations isolate packages and verify individual outputs', () => {
  const cmd = path.resolve(import.meta.dirname, '../scripts/ci/local-arms.mjs');
  const root = path.resolve(import.meta.dirname, '../../craft-marketplace');
  const probe = spawnSync(process.execPath, [cmd, root], { encoding: 'utf8', timeout: 60000 });
  assert.equal(probe.status, 0, probe.stderr);
  const result = JSON.parse(probe.stdout);
  const named = result.rows.slice(0, matrix.length);
  assert.deepEqual(named.map((row) => row.name), matrix.map((row) => row.name));
  for (const [i, row] of result.rows.entries()) {
    if (i < matrix.length) assert.deepEqual(row.executed, matrix[i].available);
    assert.equal(row.missing.length + row.executed.length, 6);
  }
  assert.deepEqual(result.rows[2].history, ['observe', 'trial', 'suspend']);
  assert.equal(result.rows.filter((row) => row.replacement).length, 6);
  const subsets = result.rows.filter((row) => !row.replacement);
  assert.equal(new Set(subsets.map((row) => row.executed.join())).size, 64);
  assert.equal(result.rows.length, 71);
  assert.equal(result.causal, false);
  const invalid = spawnSync(process.execPath, [cmd, import.meta.dirname]);
  assert.notEqual(invalid.status, 0);
});

test('final free selection counts all six unused opportunities', () => {
  const sample = new URL('../docs/paired-observations/final-choice.json', import.meta.url);
  const report = compare(JSON.parse(fs.readFileSync(sample, 'utf8')));
  assert.equal(report.notSelected, 6);
  assert.equal(report.summary.adoption, 0);
  assert.equal(report.summary.native.tokens, 231270);
  assert.equal(report.summary.plugins.tokens, 230734);
  assert.equal(report.causal, false);
});
