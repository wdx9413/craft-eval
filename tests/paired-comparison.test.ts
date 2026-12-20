import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { comparePairedHosts } from '../src/paired-host.js';

const names = ['orientation', 'bug', 'handoff', 'log', 'contract', 'privacy', 'exception', 'delivery'];
const rows = names.flatMap((name, index) => ['native', 'plugins'].map((mode) => {
  const native = mode === 'native';
  return {
    name,
    mode,
    ok: index > 2 || index === Number(native),
    exit: 0,
    ms: native ? 25 : 21,
    human_interventions: native ? 1 : 0,
    usage: {
      input_tokens: native ? 18 : 20,
      cached_input_tokens: 6,
      output_tokens: native ? 3 : 4,
    },
  };
}));
const encode = (items: unknown[]) => items.map((item) => JSON.stringify(item)).join('\n');

test('pair by name and exclude unmatched success outcomes from usage deltas', () => {
  const result = comparePairedHosts(encode([...rows].reverse()));
  assert.deepEqual(result.improved, ['orientation']);
  assert.deepEqual(result.regressed, ['bug']);
  assert.deepEqual(result.bothFailed, ['handoff']);
  assert.equal(result.bothPassed.length, 5);
  assert.deepEqual(result.totals?.input, { native: 90, plugins: 100, delta: 10 });
  assert.deepEqual(result.totals?.cached, { native: 30, plugins: 30, delta: 0 });
  assert.equal(result.totals?.output.delta, 5);
  assert.equal(result.totals?.ms.delta, -20);
  assert.equal(result.totals?.humanInterventions?.delta, -5);
  assert.equal(result.bothPassed[0]?.name, 'log');
  assert.equal(result.bothPassed[0]?.metrics.input.delta, 2);
  const absent = rows.map((row) => ({ ...row, human_interventions: undefined }));
  assert.equal(comparePairedHosts(encode(absent)).totals?.humanInterventions, null);
  assert.equal(comparePairedHosts(encode(rows.map((row) => ({ ...row, ok: false })))).totals, null);
});

test('reject invalid pairs, non-measurements and unsafe sums', () => {
  assert.throws(() => comparePairedHosts('{"private-value"'), /Invalid JSON/);
  assert.throws(() => comparePairedHosts(' '.repeat(1000001)), /exceeds/);
  assert.throws(() => comparePairedHosts(encode(rows.slice(1))), /Missing/);
  assert.throws(() => comparePairedHosts(encode([...rows, rows[0]])), /Duplicate/);
  for (const patch of [{ name: 'other' }, { mode: 'test' }, { ok: 'yes' }, { exit: 1 }, { ms: -1 },
    { usage: null }, { human_interventions: -1 },
    { usage: { ...rows[0]!.usage, cached_input_tokens: 19 } }]) {
    assert.throws(() => comparePairedHosts(encode([{ ...rows[0], ...patch }, ...rows.slice(1)])), /Invalid/);
  }
  assert.throws(() => comparePairedHosts(encode(rows.map((row) => ({ ...row, ms: Number.MAX_SAFE_INTEGER })))), /overflow/);
});

test('paired-host CLI returns descriptive data and keeps malformed input private', (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'paired-host-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const file = path.join(cwd, 'sample');
  const cli = path.join(import.meta.dirname, '../src/cli.js');
  const run = () => spawnSync(process.execPath, [cli, 'paired-host', file], { encoding: 'utf8' });
  fs.writeFileSync(file, encode(rows));
  const report = run();
  assert.equal(report.status, 0, report.stderr);
  assert.equal(JSON.parse(report.stdout).causal, false);
  fs.writeFileSync(file, ' '.repeat(1_000_001));
  assert.match(run().stderr, /exceeds/u);
  fs.writeFileSync(file, 'private-value');
  const bad = run();
  assert.equal(bad.status, 2);
  assert.doesNotMatch(bad.stderr, /private-value/u);
  fs.unlinkSync(file);
  fs.mkdirSync(file);
  assert.match(run().stderr, /regular/u);
});
