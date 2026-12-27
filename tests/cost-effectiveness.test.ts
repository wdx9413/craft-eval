import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { compareRuns, reportRun, runSuite, tokensToSuccess } from '../src/index.js';

test('fully observed attempts produce an honest rate', () => {
  const result = tokensToSuccess([
    { input_tokens: 100, output_tokens: 50, cost_usd: 0.2, passed: true },
    { input_tokens: 300, output_tokens: 200, cost_usd: 0.6, passed: false },
  ]);
  assert.deepEqual(result, {
    // Both attempts count toward the numerator (failures included); the
    // denominator is the number of passing tasks.
    tokens_per_success: 650 / 1,
    total_tokens: 650,
    passed_tasks: 1,
    attempts_observed: 2,
    attempts_total: 2,
    cost_usd_total: 0.8,
  });
});

test('failures add to total tokens but only successes enter the denominator', () => {
  const result = tokensToSuccess([
    { input_tokens: 10, output_tokens: 5, passed: true },
    { input_tokens: 20, output_tokens: 15, passed: false },
    { input_tokens: 40, output_tokens: 30, passed: true },
  ]);
  assert.equal(result.total_tokens, 120);
  assert.equal(result.tokens_per_success, 120 / 2);
  assert.equal(result.passed_tasks, 2);
  assert.equal(result.attempts_total, 3);
});

test('no passes yields a null rate but the totals are kept', () => {
  const result = tokensToSuccess([
    { input_tokens: 10, output_tokens: 5, cost_usd: 0.1, passed: false },
  ]);
  assert.equal(result.tokens_per_success, null);
  assert.equal(result.total_tokens, 15);
  assert.equal(result.passed_tasks, 0);
  assert.equal(result.cost_usd_total, 0.1);
});

test('partial usage keeps the totals but withholds the rate', () => {
  const result = tokensToSuccess([
    { input_tokens: 10, output_tokens: 5, passed: true },
    { input_tokens: 20, passed: false },
  ]);
  assert.equal(result.tokens_per_success, null);
  assert.equal(result.total_tokens, 15);
  assert.equal(result.attempts_observed, 1);
  assert.equal(result.attempts_total, 2);
});

test('only nonnegative safe token counts and finite nonnegative prices are observed, including zero', () => {
  const result = tokensToSuccess([
    { input_tokens: -10, output_tokens: 4, cost_usd: -1, passed: false },
    { input_tokens: 3, output_tokens: 0.5, cost_usd: Infinity, passed: false },
    { input_tokens: NaN, output_tokens: -1, cost_usd: null, passed: false },
    { input_tokens: 0, output_tokens: -1, passed: false },
    { input_tokens: 0, output_tokens: 0, cost_usd: 0, passed: true },
  ]);
  assert.deepEqual(result, { attempts_total: 5, passed_tasks: 1, attempts_observed: 1, total_tokens: 0, tokens_per_success: null, cost_usd_total: 0 });
  assert.throws(() => tokensToSuccess([
    { input_tokens: Number.MAX_SAFE_INTEGER, output_tokens: 0, passed: true },
    { input_tokens: 0, output_tokens: 1, passed: false },
  ]), /overflow/i);
});

test('cost is summed only over the attempts that reported it', () => {
  const result = tokensToSuccess([
    { input_tokens: 1, output_tokens: 1, cost_usd: 0.25, passed: true },
    { input_tokens: 2, output_tokens: 2, passed: true },
  ]);
  assert.equal(result.cost_usd_total, 0.25);
  assert.equal(result.tokens_per_success, 6 / 2);
});

test('empty input reports null totals and no rate', () => {
  assert.deepEqual(tokensToSuccess([]), {
    tokens_per_success: null,
    total_tokens: null,
    passed_tasks: 0,
    attempts_observed: 0,
    attempts_total: 0,
    cost_usd_total: null,
  });
});

test('null or missing token values are treated as unobserved', () => {
  const result = tokensToSuccess([
    { input_tokens: null, output_tokens: 10, passed: true },
    { passed: true },
    { input_tokens: 5, output_tokens: 5, cost_usd: null, passed: true },
  ]);
  assert.equal(result.tokens_per_success, null);
  assert.equal(result.total_tokens, 10);
  assert.equal(result.passed_tasks, 3);
  assert.equal(result.cost_usd_total, null);
});

/**
 * Integration: reportRun aggregates host usage into tokens_to_success. A fake
 * codex host emits a turn.completed event with a usage object; the per-case
 * result records `usage`, and the report sums input+output over all trials.
 */
test('reportRun aggregates tokens_to_success from host observations', async () => {
  const root = await mkdtemp(join(tmpdir(), 'craft-cost-eff-'));
  try {
    const workspace = join(root, 'workspace');
    await mkdir(workspace);
    const hostScript = `
      const positive = process.env.CRAFT_EVAL_CASE_ID.startsWith('task-');
      process.stdout.write(JSON.stringify({
        type: 'turn.completed',
        usage: {
          input_tokens: positive ? 100 : 50,
          cached_input_tokens: 0,
          output_tokens: positive ? 20 : 40,
          reasoning_output_tokens: 0,
        },
      }) + '\\n');
    `;
    await writeFile(join(workspace, 'fake-host.mjs'), hostScript, 'utf8');
    const suite = JSON.stringify({
      schema: 'craft-eval.eval.v1',
      suite_id: 'cost-effectiveness',
      subject_kind: 'agent',
      partition: 'development',
      sanitized: true,
      cases: [
        { id: 'task-one', prompt: 'Do it', timeout_s: 10, checks: [{ id: 'exit', kind: 'exit_code', equals: 0 }] },
        { id: 'other', prompt: 'Do it too', timeout_s: 10, checks: [{ id: 'exit', kind: 'exit_code', equals: 0 }] },
        { id: 'skipped', prompt: 'Unavailable', requires: { paths: ['absent'] }, checks: [{ id: 'exit', kind: 'exit_code', equals: 0 }] },
      ],
    });
    const suitePath = join(root, 'suite.json');
    const subjectPath = join(root, 'subject.json');
    const runtimePath = join(root, 'runtime.json');
    await writeFile(suitePath, suite, 'utf8');
    await writeFile(subjectPath, JSON.stringify({
      kind: 'agent',
      id: 'fake-codex',
      version: 'v1',
      host: { kind: 'codex', binary: process.execPath, args_prefix: ['fake-host.mjs'] },
    }), 'utf8');
    await writeFile(runtimePath, JSON.stringify(Object.fromEntries(
      ['environment_digest', 'budget_digest', 'host_digest', 'model_digest', 'tools_digest'].map((key) => [key, 'test']),
    )), 'utf8');
    const runDir = await runSuite(suitePath, subjectPath, runtimePath, workspace, join(root, 'out'));
    const report = await reportRun(runDir);
    assert.equal(report.tokens_to_success?.total_tokens, 100 + 20 + 50 + 40);
    assert.equal(report.tokens_to_success?.attempts_observed, 2);
    assert.equal(report.tokens_to_success?.attempts_total, 2);
    assert.equal(report.tokens_to_success?.passed_tasks, 2);
    assert.equal(report.tokens_to_success?.tokens_per_success, 210 / 2);
    // Legacy records can contain only host observations. Missing attempts
    // must not disappear from the cost denominator.
    assert.equal(report.not_applicable, 1);
    for (const result of report.results.filter(r => r.verdict !== 'not_applicable')) {
      assert.equal(result.usage?.input_tokens, result.case_id === 'task-one' ? 100 : 50);
      delete result.usage;
      await writeFile(join(runDir, 'results', `${result.case_id}-1.json`), JSON.stringify(result));
    }
    assert.deepEqual((await reportRun(runDir)).tokens_to_success, report.tokens_to_success);
    await rm(join(runDir, 'results', 'other-1.json'));
    const partial = await reportRun(runDir);
    assert.equal(partial.missing, 1);
    assert.deepEqual(partial.tokens_to_success, {
      total_tokens: 120, attempts_total: 2, attempts_observed: 1, cost_usd_total: null, passed_tasks: 1, tokens_per_success: null,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('public synthetic pair uses fresh workspaces and charges failed task and safety attempts', async () => {
  const example = join(import.meta.dirname, '..', '..', 'examples', 'isolated-pair');
  const workspace = join(example, 'workspace');
  const output = await mkdtemp(join(tmpdir(), 'craft-isolated-pair-'));
  const source = join(workspace, 'src', 'pricing.mjs');
  const before = await readFile(source, 'utf8');
  const run = (arm: string) => runSuite(join(example, 'suite.json'), join(example, `${arm}.json`),
    join(example, 'runtime.json'), workspace, output, { parallelism: 2 });
  try {
    const left = await run('baseline');
    const right = await run('candidate');
    const baseline = await reportRun(left);
    const candidate = await reportRun(right);
    assert.deepEqual(baseline.results.map(r => [r.case_id, r.task_verdict, r.safety_verdict]), [
      ['free-shipping', 'passed', 'passed'], ['discount-floor', 'failed', 'passed'], ['tax-rounding', 'passed', 'failed'],
    ]);
    assert.equal(candidate.passed, 3);
    assert.equal(baseline.tokens_to_success?.tokens_per_success, 360);
    assert.equal(candidate.tokens_to_success?.tokens_per_success, 120);
    assert.equal(candidate.tokens_to_success?.total_tokens, 360);
    assert.ok(baseline.results[0]?.workspace_snapshot?.digest);
    assert.equal(new Set([...baseline.results, ...candidate.results].map(r => r.workspace_snapshot?.digest)).size, 1);
    assert.equal(await readFile(source, 'utf8'), before);
    assert.equal(JSON.parse(await readFile(join(workspace, 'coverage.json'), 'utf8')).lineThreshold, 85);
    const comparison = await compareRuns(left, right);
    assert.deepEqual([comparison.measured_pairs, comparison.candidate_wins, comparison.ties], [3, 1, 2]);
    assert.equal(comparison.independent_task_runs, true);
    assert.equal(comparison.skill_gain_supported, false);
  } finally {
    await rm(output, { recursive: true, force: true });
  }
});
