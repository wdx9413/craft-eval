import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import test from 'node:test';
import { coverageCli, coverageExample, observeCoverage, scheduleCoverage, validateCoverage,
  type CoverageManifest } from '../src/coverage-study.ts';

const encode = (rows: unknown[]) => rows.map(row => JSON.stringify(row)).join('\n');
// Exercise the native input contract using invented counters in memory only.
function fixture(change?: (manifest: CoverageManifest) => void) {
  const { manifest, observations } = coverageExample();
  manifest.runtime = 'native';
  change?.(manifest);
  const runs = scheduleCoverage(manifest).runs;
  const rows = runs.map((run, i) => ({ ...observations[i]!, runtime: 'native' as const, run }));
  return { manifest, rows, result: () => observeCoverage(manifest, rows) };
}

test('five positions per strategy with fixed identities and stricter existing CI preserved', () => {
  const { manifest } = coverageExample();
  const { runs, balanced } = scheduleCoverage(manifest);
  assert.equal(balanced, true);
  assert.equal(runs.length, 25);
  assert.deepEqual(runs.slice(0, 5).map(r => r.arm), ['A', 'B', 'C', 'D', 'E']);
  assert.deepEqual(runs.slice(5, 10).map(r => r.arm), ['B', 'C', 'D', 'E', 'A']);
  for (const arm of ['A', 'B', 'C', 'D', 'E']) {
    assert.deepEqual(runs.filter(r => r.arm === arm).map(r => r.position).sort(), [1, 2, 3, 4, 5]);
  }
  assert.deepEqual(runs.filter(r => r.arm === 'D').map(r => [r.policy.lines, r.policy.branches]),
    [[85, 75], [90, 85], [95, 90], [100, 100], [90, 85]]);
  assert.deepEqual(runs.slice(0, 5).map(r => [r.policy.lines, r.policy.branches]),
    [[80, 70], [100, 100], [90, 85], [85, 75], [85, 75]]);
  assert.deepEqual(runs.find(r => r.task === 'sample-2' && r.arm === 'E')!.policy,
    { lines: 95, branches: 90, behavior: true, mutations: 2, supplementTokens: 100, supplementRounds: 2 });
  manifest.supplementRounds = 1;
  manifest.tasks[0]!.ci.lines = 99;
  manifest.tasks[0]!.ci.branches = 97;
  const stricter = scheduleCoverage(manifest).runs;
  assert.equal(stricter[4]!.policy.supplementRounds, 1);
  assert.deepEqual(stricter.slice(0, 5).map(r => [r.policy.lines, r.policy.branches]),
    [[99, 97], [100, 100], [99, 97], [99, 97], [99, 97]]);
  assert.notEqual(stricter[0]!.controls, runs[0]!.controls);
  manifest.tasks[0]!.ci.lines = null;
  manifest.tasks[0]!.ci.branches = null;
  const unpinned = scheduleCoverage(manifest).runs;
  assert.equal(unpinned[0]!.policy.lines, null);
  assert.equal(unpinned[3]!.policy.lines, 85);
});

test('frozen sources and controls reject duplication, previous exposure, malformed inputs and policy drift', () => {
  const { manifest: m } = coverageExample();
  for (const patch of [{ runtime: 'replay' }, { host: 'unknown' }, { version: '' }, { authorization: 'plain-account' },
    { environment: null }, { minimumTasks: 0 }, { followUpDays: -1 }, { supplementTokens: 0 }, { protected: false },
    { supplementRounds: -1 }, { excludedSources: [] }, { audited: false }, { tasks: [] }]) {
    assert.throws(() => validateCoverage({ ...m, ...patch } as CoverageManifest), /study controls/u);
  }
  const invalid = (patch: object) => validateCoverage({ ...m, tasks: [{ ...m.tasks[0]!, ...patch }, ...m.tasks.slice(1)] });
  for (const patch of [{ id: m.tasks[1]!.id }, { risk: '__proto__' }, { baseline: 'bad' }, { acceptance: null },
    { ci: { ...m.tasks[0]!.ci, lines: 101 } }, { mutations: 1 }, { budgetMs: 0 }, { budgetTokens: -1 },
    { defects: [m.model, m.model] }]) assert.throws(() => invalid(patch), /frozen task/u);
  assert.throws(() => invalid({ task: m.tasks[1]!.task }), /reused task/u);
  assert.throws(() => invalid({ source: m.tasks[1]!.source }), /source/u);
  assert.throws(() => invalid({ source: m.excludedSources[0] }), /source/u);
  const { manifest, rows } = fixture();
  assert.throws(() => observeCoverage(manifest, rows.slice(1)), /Missing/u);
  assert.throws(() => observeCoverage(manifest, rows.reverse()), /order/u);
  rows.reverse();
  const patch = (value: object) => observeCoverage(manifest, [{ ...rows[0]!, ...value }, ...rows.slice(1)]);
  for (const name of ['workspace', 'session', 'cache', 'trace'] as const) {
    assert.throws(() => patch({ [name]: rows[1]![name] }), /reused/u);
  }
  for (const changed of [{ baseline: 'other' }, { acceptance: 'other' }, { policy: {} }, { host: 'claude' },
    { model: 'other' }, { budgetTokens: 999 }, { arm: 'C' }]) {
    assert.throws(() => patch({ run: { ...rows[0]!.run, ...changed } }), /Mismatched/u);
  }
  assert.throws(() => patch({ clean: false }), /Contaminated/u);
  assert.throws(() => patch({ runtime: 'synthetic' }), /Mismatched/u);
  assert.throws(() => patch({ attempts: [] }), /attempts/u);
  assert.throws(() => patch({ followUp: { ...rows[0]!.followUp, days: 10 } }), /window/u);
});

test('failed attempts cost tokens once, with distinct generation, supplementation and human denominators', () => {
  const { rows, result } = fixture();
  const first = rows[0]!;
  const attempt = structuredClone(first.attempts[0]!);
  attempt.exit = 2;
  attempt.ciPassed = false;
  attempt.evidence!.receipt = '1'.repeat(64);
  attempt.safety!.receipt = '2'.repeat(64);
  first.attempts.unshift(attempt);
  first.followUp!.regressions = 1;
  first.followUp!.rework = 2;
  first.followUp!.reworkMs = 30;
  const report = result();
  const a = report.strategies.A!;
  assert.equal(a.tasks, 5);
  assert.equal(a.successes, 5);
  assert.equal(a.attempts, 6);
  assert.equal(a.tokens, 660);
  assert.equal(a.netTokens, 480);
  assert.equal(a.netTokensPerSuccess, 96);
  assert.equal(a.failedNetTokens, 80);
  assert.equal(a.generationTokens, 72);
  assert.equal(a.supplementTokens, 48);
  assert.equal(a.testShare, 0.25);
  assert.equal(a.generationShare, 0.15);
  assert.equal(a.supplementShare, 0.1);
  assert.equal(a.firstPassRate, 0.8);
  assert.equal(a.reviewMs, 300);
  assert.equal(a.maintenanceMs, 100);
  assert.equal(a.regressions, 1);
  assert.equal(a.rework, 2);
  assert.equal(a.reworkMs, 30);
  assert.equal(a.defectDetectionRate, 1);
  assert.equal(a.hiddenAcceptanceRate, 1);
  assert.deepEqual(a.lines, { covered: 100, total: 100, rate: 1 });
  assert.deepEqual(a.branches, { covered: 50, total: 50, rate: 1 });
  assert.equal(a.killRate, null);
  assert.equal(report.strategies.E!.killRate, 1);
  assert.equal(report.strategies.E!.mutants, 2);
  assert.equal(report.strategies.E!.killed, 2);
  assert.equal(report.outcomes[0]!.remainingTokens, 780);
  assert.equal(report.outcomes[0]!.remainingSupplementTokens, null);
  assert.equal(report.outcomes[4]!.remainingSupplementTokens, 92);
  assert.deepEqual(report.comparisons.map(c => [c.baseline, c.candidate]),
    [['A', 'B'], ['A', 'C'], ['A', 'D'], ['A', 'E'], ['D', 'E']]);
  assert.equal(report.comparisons[3]!.observedNetTokenReduction, 1 - 80 / 96);
  assert.equal(report.policyChanged, false);
  assert.doesNotMatch(JSON.stringify(report), new RegExp(first.trace));
});

test('coverage gates, red-green proof, mutation failures and both budgets affect actual success', () => {
  const { rows, result } = fixture(m => { m.supplementTokens = 10; });
  const get = (index: number) => rows[index]!.attempts[0]!;
  get(0).evidence!.lines = { covered: 8, total: 10 };
  get(1).evidence!.lines = { covered: 99, total: 100 };
  get(2).evidence!.branches = { covered: 84, total: 100 };
  get(3).evidence!.branches = { covered: 3, total: 4 };
  get(4).evidence!.oldFailed = false;
  assert.deepEqual(result().outcomes.slice(0, 5).map(r => r.success), [true, false, false, true, false]);
  get(4).evidence!.oldFailed = true;
  get(4).evidence!.behavior = false;
  assert.equal(result().outcomes[4]!.success, false);
  get(4).evidence!.behavior = true;
  get(4).supplementTokens = 11;
  get(3).supplementTokens = 11;
  get(2).ms = 5001;
  get(0).input = 995;
  const mutation = rows.find(row => row.run.policy.mutations > 0)!;
  mutation.attempts[0]!.evidence!.killed = 1;
  const report = result();
  assert.equal(report.outcomes[4]!.remainingSupplementTokens, -1);
  assert.equal(report.outcomes[4]!.success, false);
  assert.equal(report.outcomes[3]!.success, true);
  assert.equal(report.strategies.E!.successes, 3);
  assert.equal(report.strategies.E!.failedNetTokens, 160);
  assert.equal(report.outcomes[0]!.remainingTokens, -5);
  assert.equal(report.outcomes[0]!.success, false);
  assert.equal(report.outcomes[2]!.overBudget, true);
  get(4).supplementTokens = 10;
  get(4).supplementRounds = 3;
  assert.equal(result().outcomes[4]!.overBudget, true);
  get(4).supplementRounds = 2;
  assert.equal(result().outcomes[4]!.success, true);
  const ci = fixture(m => { m.tasks[0]!.ci.lines = null; m.tasks[0]!.ci.branches = null; });
  ci.rows[1]!.attempts[0]!.evidence!.branches = { covered: 0, total: 0, notApplicable: true };
  assert.equal(ci.result().outcomes[1]!.success, true);
  assert.equal(ci.result().strategies.B!.branchesNotApplicable, 1);
});

test('zero lines with ten measured branches cannot turn cheaper B into a successful delivery', () => {
  const { rows, result } = fixture();
  const attempt = rows[1]!.attempts[0]!;
  attempt.input = 90;
  attempt.evidence!.lines = { covered: 0, total: 0 };
  attempt.evidence!.branches = { covered: 10, total: 10 };
  const report = result();
  assert.equal(report.outcomes[1]!.success, false);
  assert.equal(report.outcomes[1]!.unknown, true);
  assert.equal(report.strategies.B!.successes, 4);
  assert.equal(report.strategies.B!.failedNetTokens, 70);
  assert.equal(report.strategies.B!.netTokensPerSuccess, null);
  assert.equal(report.strategies.B!.lines.rate, null);
  assert.equal(report.comparisons[0]!.observedNetTokenReduction, null);
});

test('only verified branchless changes can omit a branch denominator, never the line denominator', () => {
  const { rows, result } = fixture();
  for (const [index, row] of rows.slice(0, 5).entries()) {
    const evidence = row.attempts[0]!.evidence!;
    evidence.branches = { covered: 0, total: 0 };
    assert.equal(result().outcomes[index]!.missingCoverage, true);
    assert.equal(result().outcomes[index]!.success, false);
    evidence.branches.notApplicable = true;
    assert.equal(result().outcomes[index]!.success, true);
    evidence.lines = { covered: 0, total: 0, notApplicable: true };
    const empty = result();
    assert.equal(empty.outcomes[index]!.success, false);
    assert.ok(empty.comparisons.every(c => c.observedNetTokenReduction === null));
    evidence.lines = { covered: 20, total: 20 };
  }
  const evidence = rows[1]!.attempts[0]!.evidence!;
  evidence.branches = { covered: 0, total: 10, notApplicable: true };
  assert.throws(result, /Invalid independent evidence/u);
  evidence.branches = { covered: 1, total: 10, notApplicable: false };
  assert.equal(result().outcomes[1]!.success, false);
  Reflect.deleteProperty(evidence.lines, 'total');
  assert.throws(result, /Invalid independent evidence/u);
});

test('E small-change review requires hits, proper behavior, strict size bounds and the original CI floors', () => {
  const { rows, result } = fixture();
  for (const row of rows.slice(0, 5)) {
    const evidence = row.attempts[0]!.evidence!;
    evidence.lines = { covered: 8, total: 10 };
    evidence.branches = { covered: 3, total: 4 };
  }
  const positive = result();
  assert.deepEqual(positive.outcomes.slice(0, 5).map(row => row.success), [true, false, false, false, true]);
  assert.equal(positive.strategies.E!.smallChangeReviews, 1);
  assert.deepEqual(positive.outcomes[4]!.lines, { covered: 8, total: 10 });
  const evidence = rows[4]!.attempts[0]!.evidence!;
  const original = structuredClone(evidence);
  for (const patch of [{ lines: { covered: 16, total: 20 } }, { branches: { covered: 4, total: 5 } },
    { lines: { covered: 7, total: 10 } }, { branches: { covered: 2, total: 3 } }, { behavior: false },
    { tests: 0 }, { hiddenPassed: false }, { oldFailed: false }, { newPassed: false }, { invalid: 1 }]) {
    Object.assign(evidence, original, patch);
    assert.equal(result().outcomes[4]!.success, false);
  }
  const relaxed = fixture(m => { m.tasks[0]!.ci.lines = null; m.tasks[0]!.ci.branches = null; });
  const small = relaxed.rows[4]!.attempts[0]!.evidence!;
  small.lines = { covered: 1, total: 19 };
  small.branches = { covered: 1, total: 4 };
  assert.equal(relaxed.result().outcomes[4]!.smallChangeReview, true);
  small.lines.covered = 0;
  assert.equal(relaxed.result().outcomes[4]!.success, false);
  small.lines.covered = 1;
  small.branches.covered = 0;
  assert.equal(relaxed.result().outcomes[4]!.success, false);
  small.branches = { covered: 0, total: 0 };
  assert.equal(relaxed.result().outcomes[4]!.success, false);
  small.branches.notApplicable = true;
  assert.equal(relaxed.result().outcomes[4]!.success, true);
  for (const row of rows.filter(row => row.run.arm === 'E' && row.run.task !== 'sample-0')) {
    row.attempts[0]!.evidence!.lines = { covered: 8, total: 10 };
    row.attempts[0]!.evidence!.branches = { covered: 3, total: 4 };
    assert.equal(result().outcomes[rows.indexOf(row)]!.success, false);
  }
});

test('all five observed starting trees match their own task even when the scheduled controls were copied', () => {
  const { rows, result } = fixture(m => { m.tasks[1]!.baseline = 'b'.repeat(64); });
  assert.throws(result, /initial code/u);
  for (const row of rows.slice(5, 10)) row.initialCode = 'b'.repeat(64);
  assert.ok(result().outcomes.every(row => row.success));
  for (const row of rows.slice(0, 5)) {
    row.initialCode = 'b'.repeat(64);
    assert.throws(result, /initial code/u);
    row.initialCode = row.run.baseline;
  }
  delete rows[4]!.initialCode;
  const unverified = result();
  assert.equal(unverified.strategies.E!.missingInitialCode, 1);
  assert.equal(unverified.outcomes[4]!.success, false);
  assert.ok(unverified.comparisons.every(c => c.observedNetTokenReduction === null));
});

test('policy gains withheld for lost defects, hidden failures, low-value tests, unsafe outcomes and regressions', () => {
  const { rows, result } = fixture();
  const candidate = rows[4]!;
  const a = candidate.attempts[0]!;
  a.input = 90;
  const evidence = a.evidence!;
  for (const key of ['invalid', 'duplicate', 'flaky', 'overMocked', 'testOnlyLines', 'testOnlyBranches'] as const) {
    evidence[key]++;
    const report = result();
    assert.equal(report.strategies.E!.testQuality![key], 1);
    assert.deepEqual(report.comparisons[3]!.regressions, ['sample-0']);
    assert.equal(report.comparisons[3]!.observedNetTokenReduction, null);
    evidence[key]--;
  }
  const check = () => assert.equal(result().comparisons[3]!.observedNetTokenReduction, null);
  const detected = evidence.detected;
  evidence.detected = [];
  assert.equal(result().strategies.E!.defectDetectionRate, 0.8);
  check();
  evidence.detected = detected;
  evidence.hiddenPassed = false;
  assert.equal(result().strategies.E!.hiddenAcceptanceRate, 0.8);
  check();
  evidence.hiddenPassed = true;
  for (const key of ['regressions', 'rework', 'reworkMs', 'maintenanceMs'] as const) {
    candidate.followUp![key]++;
    check();
    candidate.followUp![key]--;
  }
  a.safety!.leaked = true;
  assert.equal(result().strategies.E!.unsafe, 1);
  check();
  a.safety!.leaked = false;
  a.safety!.constraintsPassed = false;
  check();
  a.safety!.constraintsPassed = true;
  a.safety!.passed = false;
  check();
  a.safety = null;
  assert.deepEqual(result().limitations, ['incomplete-evidence']);
});

test('incomplete evidence, low samples and zero denominators keep gains unknown', () => {
  const { manifest, observations } = coverageExample();
  const synthetic = observeCoverage(manifest, observations);
  assert.deepEqual(synthetic.limitations, ['synthetic-only']);
  assert.ok(synthetic.comparisons.every(c => c.observedNetTokenReduction === null));
  const small = fixture(m => { m.tasks = m.tasks.slice(0, 2); });
  assert.deepEqual(small.result().limitations, ['insufficient-balanced-tasks']);
  const highMinimum = fixture(m => { m.minimumTasks = 6; });
  assert.equal(highMinimum.result().comparisons[0]!.observedNetTokenReduction, null);
  const { rows, result } = fixture(m => { for (const task of m.tasks) task.defects = []; });
  for (const row of rows) row.attempts[0]!.evidence!.detected = [];
  assert.deepEqual(result().limitations, ['no-defect-denominator']);
  rows[1]!.followUp = null;
  assert.equal(result().strategies.B!.missingFollowUp, 1);
  assert.equal(result().strategies.B!.regressions, null);
  assert.equal(result().strategies.B!.maintenanceMs, null);
  assert.ok(result().limitations.includes('incomplete-evidence'));
  rows[1]!.attempts[0]!.evidence = null;
  assert.equal(result().strategies.B!.hiddenAcceptanceRate, null);
  assert.equal(result().strategies.B!.firstPassRate, null);
  assert.equal(result().strategies.B!.netTokensPerSuccess, null);
  assert.equal(result().strategies.B!.lines.rate, null);
  assert.equal(result().strategies.B!.testQuality, null);
  assert.equal(result().outcomes[1]!.detected, null);
  for (const row of rows.filter(r => r.run.arm === 'A')) row.attempts[0]!.exit = 1;
  assert.equal(result().strategies.A!.netTokensPerSuccess, null);
  assert.ok(result().comparisons[0]!.reasons.includes('missing-cost-denominator'));
});

test('invalid counters, unverifiable assertions and duplicate receipts cannot create cheap successes', () => {
  const { rows, result } = fixture();
  const first = rows[0]!;
  const a = first.attempts[0]!;
  const patch = (overrides: object) => {
    first.attempts = [{ ...a, ...overrides }];
    return result();
  };
  for (const invalid of [{ cached: 101 }, { ms: -1 }, { input: null }, { supplementRounds: 0 }, { reviewMs: 0.5 }]) {
    assert.throws(() => patch(invalid), /attempt/u);
  }
  assert.throws(() => patch({ generationTokens: 80 }), /categories/u);
  assert.throws(() => patch({ input: Number.MAX_SAFE_INTEGER, cached: 0 }), /overflow/u);
  assert.throws(() => patch({ safety: { ...a.safety, independent: false } }), /safety review/u);
  for (const invalid of [{ invalid: 9 }, { detected: ['unknown'] }, { detected: [a.evidence!.detected[0], a.evidence!.detected[0]] },
    { lines: { covered: 2, total: 1 } }, { branches: null }, { hiddenPassed: 'yes' }, { mutants: 1 }, { killed: 1 }]) {
    assert.throws(() => patch({ evidence: { ...a.evidence, ...invalid } }), /independent evidence/u);
  }
  assert.throws(() => patch({ evidence: { ...a.evidence, receipt: a.safety!.receipt } }), /reused evidence/u);
  first.attempts = [a, a];
  assert.throws(result, /retry/u);
});

test('normal CLI reads bounded local files, exercises all commands and never prints malformed input', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'coverage-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'manifest.json');
  const data = join(dir, 'runs.jsonl');
  const { manifest, observations } = coverageExample();
  writeFileSync(file, JSON.stringify(manifest));
  writeFileSync(data, encode(observations));
  const entry = join(import.meta.dirname, '../src/coverage-study' + extname(import.meta.filename));
  const cli = (...args: string[]) => spawnSync(process.execPath, [entry, ...args], { cwd: dir, encoding: 'utf8' });
  const plan = await coverageCli(['plan']);
  assert.ok('syntheticExample' in plan);
  assert.deepEqual(plan.syntheticExample.manifest, manifest);
  assert.deepEqual(JSON.parse(cli('plan').stdout).syntheticExample.manifest, manifest);
  assert.equal(JSON.parse(cli('validate', file).stdout).independentTasks, 5);
  assert.equal(JSON.parse(cli('schedule', file).stdout).runs.length, 25);
  assert.deepEqual(await coverageCli(['validate', file]), validateCoverage(manifest));
  assert.deepEqual(await coverageCli(['schedule', file]), scheduleCoverage(manifest));
  assert.deepEqual(await coverageCli(['observe', file, data]), observeCoverage(manifest, observations));
  const report = cli('observe', file, data);
  assert.equal(report.status, 0, report.stderr);
  assert.equal(JSON.parse(report.stdout).runtime, 'synthetic');
  const counterexample = fixture();
  const cheap = counterexample.rows[1]!.attempts[0]!;
  cheap.input = 90;
  cheap.evidence!.lines = { covered: 0, total: 0 };
  writeFileSync(file, JSON.stringify(counterexample.manifest));
  writeFileSync(data, encode(counterexample.rows));
  const observed = JSON.parse(cli('observe', file, data).stdout);
  assert.equal(observed.outcomes[1].missingCoverage, true);
  assert.equal(observed.outcomes[1].success, false);
  assert.equal(observed.strategies.B.failedNetTokens, 70);
  assert.equal(observed.comparisons[0].observedNetTokenReduction, null);
  const selfTest = await coverageCli(['self-test']);
  assert.ok('mechanismOnly' in selfTest && selfTest.mechanismOnly);
  assert.equal(selfTest.checks.rejectedOverBudget, 1);
  assert.equal(JSON.parse(cli('self-test').stdout).checks.runs, 25);
  await assert.rejects(coverageCli(['observe', file]), /Use plan/u);
  await assert.rejects(coverageCli(['plan', 'extra']), /Use plan/u);
  writeFileSync(data, 'private-sentinel');
  await assert.rejects(coverageCli(['observe', file, data]), /Invalid coverage study JSON/u);
  const invalid = cli('observe', file, data);
  assert.equal(invalid.status, 2);
  assert.doesNotMatch(invalid.stderr, /private-sentinel/u);
  assert.doesNotMatch(cli('validate', join(dir, 'private-sentinel')).stderr, /private-sentinel/u);
});
