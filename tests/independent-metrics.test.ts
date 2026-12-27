import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { generateKeyPairSync, sign } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { compareRuns, digest, reportRun, runSuite, SCHEMA, type CaseResult, type MetricDefinition, type Suite } from '../src/index.js';

const primary: MetricDefinition = { id: 'latency', kind: 'duration_ms', direction: 'lower_is_better', minimum_sample: 2 };
async function fixture(t: TestContext, count = 1, trials = 2, metric = primary, skill = false) {
  const root = await mkdtemp(join(tmpdir(), 'craft-metrics-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const baseline = join(root, 'baseline');
  const candidate = join(root, 'candidate');
  const suite: Suite = {
    schema: SCHEMA, suite_id: 'metrics', subject_kind: skill ? 'skill' : 'software', partition: 'held_out',
    approved_by: 'reviewer', sanitized: true, metrics: { primary: metric },
    cases: Array.from({ length: count + Number(skill) }, (_, i) => ({
      id: `q${i}`, prompt: `Solve ${i}`, checks: i === count ? [] : [{ kind: 'exit_code', id: 'ok', equals: 0 }],
      provenance: { source: `source-${i}`, source_digest: `source-${i}`, independent_of_training: true, reviewed_by: 'reviewer' },
      ...(skill ? { skill: { skill_id: 'demo', skill_path: 'demo', should_trigger: i < count } } : {}),
    })),
  };
  const savePlan = async (dir: string) => writeFile(join(dir, 'plan.json'), JSON.stringify({
    schema: SCHEMA, run_id: dir === baseline ? 'before' : 'after', suite, suite_digest: digest(suite),
    subject: { kind: suite.subject_kind, id: 'subject', version: '1', digest: digest(dir) },
    runtime: { environment_digest: 'e', budget_digest: 'b', host_digest: 'h', model_digest: 'm', tools_digest: 't' },
    execution_controls: { schema: 'craft-eval.execution-controls.v1', max_output_bytes: 100, parallelism: 1, workspace_mode: 'isolated', fail_fast: false, keep_traces: 'never' },
    trials, expected: suite.cases.length * trials,
  }));
  const change = async (dir: string, id: string, patch: Partial<CaseResult>) => {
    const file = join(dir, 'results', `${id}.json`);
    await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, 'utf8')), ...patch }));
  };
  for (const dir of [baseline, candidate]) {
    await mkdir(join(dir, 'results'), { recursive: true });
    await savePlan(dir);
    for (const item of suite.cases) {
      for (let trial = 1; trial <= trials; trial++) {
        const expected = item.skill?.should_trigger;
        const passed = dir === candidate || expected === false;
        const verdict = passed ? 'passed' : 'failed';
        await writeFile(join(dir, 'results', `${item.id}-${trial}.json`), JSON.stringify({
          case_id: item.id, trial, task_run_id: `${dir}-${item.id}-${trial}`, verdict,
          task_verdict: expected === false ? 'inconclusive' : verdict, safety_verdict: null,
          trigger: expected === undefined ? null : { expected, used: expected, verdict: 'passed', evidence: 'gateway', skill_digest: 'skill' },
          checks: [{ id: 'ok', passed }], safety_checks: [], trace_complete: true, issue: null,
          duration_ms: dir === candidate ? 5 * trial : 10 * trial, cost_units: dir === candidate ? 2 : 1,
          usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 5 }, human_interventions: 0,
        }));
      }
    }
  }
  const update = async () => { await savePlan(baseline); await savePlan(candidate); };
  return { baseline, candidate, suite, change, update, compare: () => compareRuns(baseline, candidate) };
}

test('one repeated task contributes one pair and cannot satisfy minimum_sample=2', async t => {
  const f = await fixture(t);
  const result = await f.compare();
  assert.equal(result.measured_pairs, 1);
  assert.equal(result.status, 'inconclusive');
  assert.equal(result.duration_effect.mean_difference, -7.5);
  assert.equal(result.duration_effect.pairs, 1);
});

test('declared cost direction overrides task wins and custom does not fall back to binary', async t => {
  const f = await fixture(t, 2, 1, { ...primary, kind: 'cost_units' });
  const cost = await f.compare();
  assert.equal(cost.baseline_wins, 2);
  assert.equal(cost.one_sided_p, 1);
  f.suite.metrics!.primary.kind = 'custom';
  await f.update();
  const custom = await f.compare();
  assert.equal(custom.status, 'inconclusive');
  assert.equal(custom.measured_pairs, 0);
  assert.equal(custom.primary_effect, null);
  assert.equal(custom.one_sided_p, null);
  assert.equal(custom.primary_status, 'unsupported');
  assert.equal(custom.observed_improvement, null);
});

test('trial stability retains failed costs, distinguishes unsafe success, and withholds missing values', async t => {
  const f = await fixture(t, 2, 2, { ...primary, kind: 'safe_pass_rate', direction: 'higher_is_better' });
  await f.change(f.candidate, 'q0-1', { task_verdict: 'failed', verdict: 'failed', human_interventions: 1 });
  await f.change(f.candidate, 'q1-2', { safety_verdict: 'failed', verdict: 'failed' });
  const comparison = await f.compare();
  assert.deepEqual(comparison.flaky_excluded, ['q0', 'q1']);
  assert.equal(comparison.statistical_support, false);
  const { task, safe, budget, independent_completion_rate } = comparison.outcomes.candidate;
  assert.deepEqual([task.pass_at_1, task.pass_at_k, task.pass_power_k], [0.5, 1, 0.5]);
  assert.deepEqual([safe.pass_at_1, safe.pass_at_k, safe.pass_power_k], [0.5, 1, 0]);
  assert.equal(independent_completion_rate, 0.5);
  assert.equal(budget.net_tokens.per_success, 30);
  assert.equal(budget.duration_ms.per_success, 15);
  assert.equal(budget.human_interventions.total, 1);
  await rm(join(f.candidate, 'results', 'q0-1.json'));
  const partial = await reportRun(f.candidate);
  assert.equal(partial.outcomes?.safe.missing, 1);
  assert.equal(partial.outcomes?.safe.first_observed, 1);
  assert.equal(partial.outcomes?.independent_completion_rate, null);
  assert.deepEqual(partial.outcomes?.budget.net_tokens, { observed: 3, missing: 1, known_total: 45, total: null, per_success: null });
});

test('lower latency across tasks does not imply savings when quality regresses', async t => {
  const f = await fixture(t, 6, 1);
  await f.change(f.baseline, 'q0-1', { verdict: 'passed', task_verdict: 'passed' });
  const better = await f.compare();
  assert.equal(better.statistical_support, true);
  assert.equal(better.savings_per_success.net_tokens, 5 / 6);
  assert.equal(better.savings_per_success.duration_ms, 55 / 60);
  await f.change(f.candidate, 'q0-1', { verdict: 'failed', task_verdict: 'failed' });
  const loss = await f.compare();
  assert.deepEqual(loss.regressions, ['q0']);
  assert.equal(loss.savings_per_success.net_tokens, null);
  assert.equal(loss.savings_per_success.duration_ms, null);
  await f.change(f.baseline, 'q2-1', { duration_ms: null });
  const partial = await f.compare();
  assert.equal(partial.primary_status, 'missing');
  assert.equal(partial.unmeasured_pairs, 1);
  assert.equal(partial.statistical_support, false);
  assert.equal(partial.measured_pairs, 5);
});

test('duplicate-only successes cannot qualify a faster set of independently failed tasks', async t => {
  const f = await fixture(t, 22, 1, primary, true);
  f.suite.cases[21]!.provenance!.source_digest = f.suite.cases[20]!.provenance!.source_digest;
  await f.update();
  for (let i = 0; i < 20; i++) await f.change(f.candidate, `q${i}-1`, { task_verdict: 'failed', verdict: 'failed' });
  for (const i of [20, 21]) await f.change(f.baseline, `q${i}-1`, { task_verdict: 'passed', verdict: 'passed' });
  const comparison = await f.compare();
  assert.equal(comparison.measured_pairs, 20);
  assert.equal(comparison.outcomes.candidate.safe.successful_tasks, 2);
  assert.equal(comparison.paired_outcomes.candidate.safe.successful_tasks, 0);
  assert.equal(comparison.diagnostic_skill_gain, false);
  assert.equal(comparison.savings_per_success.duration_ms, null);
});

test('a formerly independent success that needs assistance is a quality regression', async t => {
  const f = await fixture(t, 1, 1, { ...primary, minimum_sample: 1 });
  await f.change(f.baseline, 'q0-1', { task_verdict: 'passed', verdict: 'passed' });
  await f.change(f.candidate, 'q0-1', { human_interventions: 1 });
  const result = await f.compare();
  assert.equal(result.duration_effect.mean_difference, -5);
  assert.deepEqual(result.regressions, ['q0']);
  assert.equal(result.savings_per_success.duration_ms, null);
});

test('only a pinned independent reviewer can attest both ordered plans and every outcome', async t => {
  const f = await fixture(t, 20, 1, { id: 'success', kind: 'binary_pass_rate', direction: 'higher_is_better' }, true);
  const diagnostic = await f.compare();
  assert.equal(diagnostic.diagnostic_skill_gain, true);
  assert.equal(diagnostic.skill_gain_supported, false);
  assert.equal(diagnostic.independent_verification, 'not_provided');
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const verification = { trustedPublicKey: publicKey, signature: sign(null, Buffer.from(diagnostic.independent_evidence_digest), privateKey) };
  const check = () => compareRuns(f.baseline, f.candidate, undefined, verification);
  const verified = await check();
  assert.equal(verified.independent_verification, 'verified');
  assert.equal(verified.skill_gain_supported, true);
  const other = await compareRuns(f.baseline, f.candidate, undefined, { ...verification, trustedPublicKey: generateKeyPairSync('ed25519').publicKey });
  assert.equal(other.independent_verification, 'invalid');
  assert.equal(other.skill_gain_supported, false);
  await writeFile(join(f.candidate, 'verification.json'), JSON.stringify({ ...verification, verified: true }));
  const cli = spawnSync(process.execPath, [join(import.meta.dirname, '../src/cli.js'), 'compare', f.baseline, f.candidate, '--require-gain'], { encoding: 'utf8' });
  assert.equal(cli.status, 1, cli.stderr);
  assert.equal(JSON.parse(cli.stdout).independent_verification, 'not_provided');
  await f.change(f.candidate, 'q0-1', { duration_ms: 12 });
  assert.equal((await check()).independent_verification, 'invalid');
  await f.change(f.candidate, 'q0-1', { duration_ms: 5 });
  f.suite.metrics!.primary.minimum_sample = 21;
  await f.update();
  const short = await check();
  assert.equal(short.independent_verification, 'invalid');
  assert.equal(short.diagnostic_skill_gain, false);
  assert.equal(short.primary_status, 'insufficient_sample');
  f.suite.metrics!.primary.minimum_sample = 20;
  await f.update();
  await f.change(f.candidate, 'q0-1', { trigger: null });
  assert.equal((await check()).diagnostic_skill_gain, false);
});

test('validated run reads interventions and a declared resource guardrail from a terminal event', async t => {
  const root = await mkdtemp(join(tmpdir(), 'craft-metric-real-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'work');
  await mkdir(workspace);
  const file = async (name: string, content: unknown) => {
    const path = join(root, name);
    await writeFile(path, JSON.stringify(content));
    return path;
  };
  const code = `require('fs').writeFileSync(process.env.CRAFT_EVAL_TRACE_PATH, JSON.stringify({ source: 'host', task_run_id: process.env.CRAFT_EVAL_TASK_RUN_ID, event: 'run.finished', human_interventions: 2, cost_units: 7 })+'\\n')`;
  const suite = await file('suite.json', { schema: SCHEMA, suite_id: 'trace', subject_kind: 'agent', partition: 'development', sanitized: true,
    metrics: { primary: { ...primary, kind: 'human_interventions', minimum_sample: 1 }, guardrails: [{ id: 'review', metric: 'human_interventions', comparator: 'lte', threshold: 1 }] },
    cases: [{ id: 'q', argv: [process.execPath, '-e', code], checks: [{ kind: 'exit_code', id: 'exit', equals: 0 }] }],
  });
  const subject = await file('subject.json', { kind: 'agent', id: 'agent', version: '1' });
  const runtime = await file('runtime.json', { environment_digest: 'e', budget_digest: 'b', host_digest: 'h', model_digest: 'm', tools_digest: 't' });
  const dir = await runSuite(suite, subject, runtime, workspace, join(root, 'out'));
  const compared = await compareRuns(dir, dir);
  assert.equal(compared.guardrails[0]?.status, 'failed');
  assert.equal(compared.outcomes.candidate.budget.cost_units.total, 7);
  assert.equal(compared.outcomes.candidate.independent_completion_rate, 0);
  assert.equal(compared.ties, 1);
  const source = JSON.parse(await readFile(suite, 'utf8'));
  source.metrics.primary.kind = 'typo';
  await file('suite.json', source);
  await assert.rejects(runSuite(suite, subject, runtime, workspace, join(root, 'out')), /kind is unsupported/);
  delete source.metrics;
  source.cases[0].argv = [process.execPath, '-e', 'process.exit(0)'];
  await file('suite.json', source);
  const simple = await runSuite(suite, subject, runtime, workspace, join(root, 'out'));
  const legacy = await compareRuns(simple, simple);
  assert.equal(legacy.primary_metric, 'binary_pass_rate');
  assert.equal(legacy.outcomes.baseline.independent_completion_rate, null);
});

test('missing safety, inconsistent task trials, and overflow cannot become wins', async t => {
  const f = await fixture(t, 1, 2, { ...primary, kind: 'net_tokens', minimum_sample: 1 });
  f.suite.metrics!.guardrails = [{ id: 'unknown', metric: 'unknown', comparator: 'lte', threshold: 2, required: true }];
  f.suite.cases[0]!.safety_checks = [{ id: 'safe', kind: 'exit_code', equals: 0 }];
  await f.update();
  await f.change(f.baseline, 'q0-2', { task_verdict: 'passed', safety_verdict: 'failed' });
  await f.change(f.candidate, 'q0-1', { human_interventions: 1.5 });
  const result = await f.compare();
  assert.equal(result.task_effect.pairs, 0);
  assert.equal(result.guardrails[0]?.status, 'not_evaluated');
  assert.equal(result.outcomes.candidate.budget.human_interventions.missing, 1);
  assert.equal(result.outcomes.candidate.safe.pass_at_k, null);
  assert.equal(result.outcomes.candidate.safe.pass_at_1, null);
  assert.equal(result.status, 'inconclusive');
  assert.equal(result.ties, 1);
  await f.change(f.candidate, 'q0-2', { usage: { input_tokens: Number.MAX_SAFE_INTEGER, cached_input_tokens: 0, output_tokens: 0 } });
  await assert.rejects(f.compare(), /Usage counter overflow/);
});

test('native Codex and Claude counters agree on total and net usage, including cache writes', async t => {
  const root = await mkdtemp(join(tmpdir(), 'craft-host-metrics-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const work = join(root, 'work');
  await mkdir(work);
  const suite = join(root, 'suite.json');
  const runtime = join(root, 'runtime.json');
  const subject = join(root, 'subject.json');
  await writeFile(suite, JSON.stringify({ schema: SCHEMA, suite_id: 'tokens', subject_kind: 'agent', partition: 'development', sanitized: true,
    metrics: { primary: { id: 'net', kind: 'net_tokens', direction: 'lower_is_better' },
      guardrails: ['net_tokens', 'net'].map(metric => ({ id: metric, metric, comparator: 'lte', threshold: 60, required: true })) },
    cases: [{ id: 'one', prompt: 'One task', checks: [{ id: 'exit', kind: 'exit_code', equals: 0 }] }],
  }));
  await writeFile(runtime, JSON.stringify({ environment_digest: 'e', budget_digest: 'b', host_digest: 'h', model_digest: 'm', tools_digest: 't' }));
  async function run(kind: 'codex' | 'claude', usage: Record<string, number>) {
    const event = { type: kind === 'claude' ? 'result' : 'turn.completed', usage };
    await writeFile(join(work, 'host.mjs'), `process.stdin.resume(); process.stdin.on('end', () => console.log(JSON.stringify(${JSON.stringify(event)})));`);
    await writeFile(subject, JSON.stringify({ kind: 'agent', id: kind, version: '1', host: { kind, binary: process.execPath, args_prefix: ['host.mjs'] } }));
    return runSuite(suite, subject, runtime, work, join(root, 'out'));
  }
  const codex = await run('codex', { input_tokens: 100, cached_input_tokens: 60, output_tokens: 20, reasoning_output_tokens: 5 });
  const claude = await run('claude', { input_tokens: 30, cache_read_input_tokens: 60, cache_creation_input_tokens: 10, output_tokens: 20 });
  for (const dir of [codex, claude]) {
    const report = await reportRun(dir);
    assert.equal(report.results[0]!.host?.input_tokens, dir === codex ? 100 : 30);
    assert.equal(report.tokens_to_success?.total_tokens, 120);
    assert.equal(report.outcomes?.budget.net_tokens.total, 60);
    assert.equal(report.outcomes?.budget.net_tokens.per_success, 60);
    const legacy = report.results[0]!;
    const file = join(dir, 'results', 'one-1.json');
    await writeFile(file, JSON.stringify({ ...legacy, host: null }));
    const usageOnly = await reportRun(dir);
    assert.equal(usageOnly.tokens_to_success?.total_tokens, 120);
    assert.equal(usageOnly.outcomes?.budget.net_tokens.total, 60);
    delete legacy.usage;
    await writeFile(file, JSON.stringify(legacy));
    assert.equal((await reportRun(dir)).tokens_to_success?.tokens_per_success, 120);
  }
  const same = await compareRuns(codex, claude);
  assert.equal(same.ties, 1);
  assert.deepEqual(same.guardrails.map(g => [g.observed, g.status]), [[60, 'passed'], [60, 'passed']]);
  const noWrite = await run('claude', { input_tokens: 30, cache_read_input_tokens: 60, output_tokens: 20 });
  const noRead = await run('codex', { input_tokens: 100, output_tokens: 20 });
  assert.equal((await reportRun(noWrite)).tokens_to_success?.total_tokens, null);
  assert.equal((await reportRun(noRead)).tokens_to_success?.total_tokens, 120);
  for (const dir of [noWrite, noRead]) {
    const partial = await compareRuns(codex, dir);
    assert.equal(partial.primary_status, 'missing');
    assert.equal(partial.outcomes.candidate.budget.net_tokens.total, null);
    assert.ok(partial.guardrails.every(g => g.status === 'not_evaluated'));
  }
});

test('legacy totals survive absent cache data and invalid cache counters never create net savings', async t => {
  const f = await fixture(t, 1, 1, { id: 'net', kind: 'net_tokens', direction: 'lower_is_better' });
  const usage = { input_tokens: 12, output_tokens: 3 };
  for (const cached_input_tokens of [undefined, -1, 0.5, 13]) {
    await f.change(f.candidate, 'q0-1', { usage: { ...usage, cached_input_tokens } });
    const result = await reportRun(f.candidate);
    assert.equal(result.tokens_to_success?.total_tokens, 15);
    assert.equal(result.outcomes?.budget.net_tokens.total, null);
    assert.equal((await f.compare()).measured_pairs, 0);
  }
  await f.change(f.candidate, 'q0-1', { usage: { ...usage, cached_input_tokens: 0 } });
  assert.equal((await reportRun(f.candidate)).outcomes?.budget.net_tokens.total, 15);
});

test('binary guardrails resolve the primary id and keep unsafe successes separate', async t => {
  const f = await fixture(t, 2, 1, { kind: 'safe_pass_rate', id: 'approved', direction: 'higher_is_better' });
  f.suite.metrics!.guardrails = ['approved', 'safe_pass_rate', 'binary_pass_rate'].map(metric => ({ id: metric, metric, comparator: 'gte', threshold: 1, required: true }));
  await f.update();
  await f.change(f.candidate, 'q0-1', { verdict: 'failed', safety_verdict: 'failed' });
  const compared = await f.compare();
  assert.equal(compared.candidate_wins, 1);
  assert.deepEqual(compared.guardrails.map(g => [g.observed, g.status]), [[0.5, 'failed'], [0.5, 'failed'], [1, 'passed']]);
});
