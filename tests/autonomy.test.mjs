import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { matrix, compare } from '../scripts/autonomy.mjs';

const digest = 'a'.repeat(64);
const task = { name: 'repair', task_digest: digest, environment_digest: digest, model_digest: digest };
const trial = { ...task,
  exit: 0,
  ms: 100,
  human_interventions: 0,
  ok: true,
  independent_review: 'passed',
  selection: 'free',
  usage: { input_tokens: 100, cached_input_tokens: 10, output_tokens: 20 },
  calls: 1,
  chosen: [],
  executed: false,
  mode: 'native' };
const candidate = { ...trial, mode: 'plugins', chosen: ['slim'], executed: true, tool_digest: digest };
const sample = { manifest: [task],
  arm: 'only-slim',
  rounds: [[trial, candidate],
    [{ ...candidate, executed: false, chosen: [], tool_digest: null }, trial],
    [trial, { ...candidate, ms: 90 }]] };

test('free selection includes unused installations, failures and alternate orders', () => {
  assert.equal(matrix.length, 21);
  assert.throws(() => compare({ ...sample, arm: 'consecutive' }));
  const altered = (change) => [[trial, { ...candidate, ...change }], ...sample.rounds.slice(1)];
  assert.throws(() => compare({ ...sample, arm: 'all', rounds: altered({ chosen: ['usage', 'slim'] }) }));
  assert.throws(() => compare({ ...sample, rounds: altered({ tool_digest: 'e'.repeat(64) }) }));
  assert.throws(() => compare({ ...sample, rounds: altered({ note: 'more', ms: 90 }) }));
  const result = compare(sample);
  assert.equal(result.selected.slim, 2);
  assert.equal(result.notSelected, 1);
  assert.equal(result.rounds[2].allTotals.ms.delta, -10);
  assert.equal(result.causal, false);
  assert.throws(() => compare({ ...sample, rounds: sample.rounds.slice(0, 2) }));
  assert.throws(() => compare({ ...sample, arm: 'without-slim' }));
  assert.throws(() => compare({ ...sample, arm: 'other' }));
  assert.throws(() => compare({ ...sample, rounds: Array(3).fill([trial, candidate]) }));
  for (const change of [{ selection: 'forced' }, { chosen: ['slim', 'slim'] }, { executed: false },
    { independent_review: undefined }, { tool_digest: null }, { model_digest: 'b'.repeat(64) }]) {
    assert.throws(() => compare({ ...sample, rounds: altered(change) }));
  }
  const failed = { ...candidate, ok: false, independent_review: 'rejected', exit: 1 };
  const regression = compare({ ...sample, rounds: altered(failed) });
  assert.deepEqual(regression.rounds[0].regressed, ['repair']);
  const rounds = [...sample.rounds.slice(0, 2), sample.rounds[0]];
  assert.throws(() => compare({ ...sample, rounds }));
  const cli = (input) => spawnSync(process.execPath, ['scripts/autonomy.mjs'],
    { input, encoding: 'utf8' });
  assert.equal(JSON.parse(cli(JSON.stringify(sample)).stdout).notSelected, 1);
  assert.equal(cli('bad').status, 2);
});

test('reordering a set of tools is not an independent observation', () => {
  const both = { ...candidate, calls: 2, chosen: ['usage', 'slim'] };
  const swap = { ...both, chosen: ['slim', 'usage'] };
  const rounds = [[trial, both], [both, trial], [trial, swap]];
  assert.throws(() => compare({ ...sample, arm: 'all', rounds }));
  swap.ms++;
  assert.equal(compare({ ...sample, arm: 'all', rounds }).selected.usage, 3);
});

test('report real free-choice runs without crediting an unused tool', async () => {
  const { readFile } = await import('node:fs/promises');
  const data = await readFile('docs/paired-observations/free-choice.json', 'utf8');
  const result = compare(JSON.parse(data));
  assert.equal(result.summary.adoption, 0);
  assert.equal(result.summary.native.tokens, 229994);
  assert.equal(result.summary.plugins.tokens, 230992);
  assert.equal(result.summary.native.passed, 6);
  assert.equal(result.summary.plugins.passed, 6);
  assert.equal(result.summary.plugins.ms, 83698);
  assert.equal(result.summary.native.ms, 84916);
  assert.equal(result.summary.allAttemptsUsedPlugins, false);
});

test('no denominator when no candidate passes', () => {
  const rounds = sample.rounds.map((rows) => rows.map((row) => (row.mode === 'native' ? row :
    { ...row, ok: false, independent_review: 'rejected', exit: 1 })));
  const { summary } = compare({ ...sample, rounds });
  assert.equal(summary.plugins.tokensPerSuccess, null);
  assert.equal(summary.adoption, 2 / 3);
});
