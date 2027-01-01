import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { deliveryCli, plan, protocol, schedule, study, validateManifest,
  type DeliveryManifest, type DeliveryObservation, type HostCapture } from '../src/delivery-study.ts';
import { comparePairedHosts } from '../src/paired-host.ts';
import { deliveryExample } from '../examples/delivery-study.ts';

const hosts = ['claude', 'codex', 'antigravity'];
const plugins = ['codebase', 'context', 'datasec', 'slim', 'super-code', 'usage'];
const hash = (id: string) => createHash('sha256').update(id).digest('hex');
const encode = (rows: unknown[]) => rows.map(r => JSON.stringify(r)).join('\n');
const unavailable = { host: 'claude', runtime: 'unavailable', reason: 'no-account' } as const;
function manifest(): DeliveryManifest {
  return { split: 'pilot', rounds: 2, model: hash('model'), conditions: hash('fixed'), excludedSources: [hash('public')],
    hosts: Object.fromEntries(hosts.map(host => [host, { authorization: hash('account-' + host),
      environment: hash(host), version: '1.2.3' }])),
    plugins: Object.fromEntries(plugins.map(name => [name, hash(name)])),
    tasks: [{ id: 'synthetic', category: 'business', version: '1', budgetTokens: 5000, budgetMs: 10000,
      origin: 'private-holdout', protected: true, audited: true, referencePassed: true, baseline: hash('baseline'),
      source: hash('source'), task: hash('task'), goal: hash('goal'), scope: hash('scope'), acceptance: hash('hidden'),
      counterexample: hash('negative'), reference: hash('solution'), audit: hash('audit') }] };
}
function sample(m: DeliveryManifest): DeliveryObservation[] {
  return schedule(m).runs.map((slot, index) => ({ ...slot, runtime: 'native', clean: true,
    used: Object.keys(slot.loaded), usageReceipts: Object.fromEntries(Object.keys(slot.loaded).map(plugin =>
      [plugin, hash(`usage-${plugin}-${index}`)])), workspace: hash('w' + index), trace: hash('t' + index), session: hash('s' + index),
    cache: hash('c' + index), attempts: [{ exit: 0, review: 'passed', receipt: hash('r' + index), ms: 100,
      safety: { receipt: hash('safe' + index), independent: true, verdict: 'passed', leaked: false, constraintsPassed: true },
      input: 12, cached: 4, output: 2, interventions: 0, unnecessaryConfirmations: 0, repeatedErrors: 1,
      readBytes: 20, rereadBytes: 10 }],
    followUp: { receipt: hash('f' + index), regressions: 0, rework: 0, reworkMs: 0, humanMs: 10 } }));
}
function captures(): HostCapture[] {
  return hosts.flatMap(host => [plugins, [...plugins].reverse()].map((order, i) => {
    const raw = ['git log --grep=fixture', 'example.invalid'].join('@');
    const masked = 'git log --grep=f******@example.invalid';
    const response = host === 'antigravity' ? { overwrite: { CommandLine: masked } }
      : { hookSpecificOutput: { ...(host === 'codex' ? { hookEventName: 'PreToolUse', permissionDecision: 'allow' } : {}),
          updatedInput: { command: masked } } };
    const steps = [{ plugin: 'datasec', command: raw, response },
      { plugin: 'slim', command: i ? raw : masked, response: {} },
      { plugin: 'super-code', command: i ? raw : masked, response: {} }];
    return { host, runtime: 'native' as const, version: '1', trace: hash(host + i), order,
      steps: i ? steps.reverse() : steps, finalCommand: masked, approval: 'unchanged' as const };
  }));
}

test('frozen independent holdout requires all nine exact quotas, protected evidence and no excluded sources', () => {
  const m = manifest();
  const [task] = m.tasks;
  const expected = { business: 20, defect: 20, refactor: 15, 'cross-repo': 15, 'data-concurrency': 10,
    'long-running': 10, memory: 10, security: 10, 'large-repo-logs': 10 };
  assert.deepEqual(plan().quotas, expected);
  m.split = 'holdout';
  assert.throws(() => validateManifest(m), /quotas/u);
  m.tasks = Object.entries(expected).flatMap(([category, n]) => Array.from({ length: n }, (_, i) => {
    const id = category + i;
    return { ...task!, category: category as keyof typeof expected, id, source: hash('s' + id), task: hash('t' + id) };
  }));
  const result = validateManifest(m);
  assert.equal(result.independentTasks, 120);
  assert.equal(result.targetMet, null);
  assert.equal(schedule(m).runs.length, 10080);
  assert.throws(() => validateManifest({ ...m, excludedSources: [] }), /exclusions/u);
  const invalid = (patch: object) => validateManifest({ ...m, tasks: [{ ...m.tasks[0]!, ...patch }, ...m.tasks.slice(1)] });
  for (const patch of [{ origin: 'public' }, { protected: false }, { audited: false }, { referencePassed: false },
    { scope: '' }, { version: null }, { budgetMs: 0 }, { budgetTokens: -1 }, { id: m.tasks[1]!.id },
    { acceptance: task!.counterexample }, { category: '__proto__' }]) assert.throws(() => invalid(patch), /protected/u);
  assert.throws(() => invalid({ category: 'memory' }), /quotas/u);
  assert.throws(() => invalid({ source: hash('public') }), /source/u);
  assert.throws(() => invalid({ source: m.tasks[2]!.source }), /source/u);
  assert.throws(() => invalid({ task: m.tasks[3]!.task }), /task/u);
  assert.throws(() => validateManifest({ ...m, plugins: {} }), /plugin inventory/u);
  assert.throws(() => validateManifest({ ...m, hosts: {} }), /host controls/u);
  assert.throws(() => validateManifest({ ...m, rounds: 1 }), /conditions/u);
});

test('paired controls and per-attempt costs preserve failed and assisted runs and actual post-delivery work', () => {
  const m = manifest();
  const rows = sample(m);
  assert.equal(rows.length, 84);
  assert.equal(rows[0]!.arm, 'native');
  assert.equal(rows[27]!.arm, 'native');
  assert.equal(rows[1]!.arm, 'all');
  const first = rows[0]!;
  const attempt = first.attempts[0]!;
  first.attempts.unshift({ ...attempt, review: 'not-entered', receipt: null, exit: 3, interventions: 1,
    safety: { ...attempt.safety!, receipt: hash('safe-fail') } },
  { ...attempt, review: 'rejected', receipt: hash('reject'), safety: { ...attempt.safety!, receipt: hash('safe-reject') } });
  first.followUp = { ...first.followUp!, regressions: 1, rework: 2, reworkMs: 30 };
  const result = study(m, rows);
  assert.equal(result.complete, true);
  assert.equal(result.independentlyVerified, false);
  const host = result.hosts[0]!;
  const base = host.metrics!.native!;
  assert.equal(base.independentTasks, 1);
  assert.equal(base.firstPassRate, 0.5);
  assert.equal(base.firstAcceptanceRate, 0.5);
  assert.equal(base.independentCompletionRate, 0.5);
  assert.equal(base.alwaysRate, 1);
  assert.equal(base.attempts, 4);
  assert.equal(base.failedAttempts, 2);
  assert.equal(base.nonzeroExits, 1);
  assert.equal(base.tokens, 56);
  assert.equal(base.netTokens, 40);
  assert.deepEqual(base.perSuccess, { tokens: 28, netTokens: 20, ms: 200, interventions: 0.5 });
  assert.deepEqual(base.delivery, { observed: 2, regressions: 1, rework: 2, reworkMs: 30, humanMs: 20 });
  assert.equal(host.comparisons![0]!.reduction.netTokens, 0.5);
  assert.equal(host.comparisons![0]!.reduction.unnecessaryConfirmations, null);
  assert.equal(host.comparisons![2]!.baseline, 'without-codebase');
  assert.equal(host.comparisons![2]!.candidate, 'all');
  assert.equal(host.comparisons![1]!.candidate, 'only-codebase');
  assert.doesNotMatch(JSON.stringify(result), new RegExp(first.trace));
  const paired = comparePairedHosts(encode(['native', 'plugins'].map(mode => ({ name: 'sample', mode, exit: 0, ok: true,
    ms: 1, task_digest: hash('a'), model_digest: hash('b'), environment_digest: hash('c'),
    usage: { input_tokens: 12, cached_input_tokens: 4, output_tokens: 2 } }))),
  [{ name: 'sample', task_digest: hash('a'), model_digest: hash('b'), environment_digest: hash('c') }]);
  assert.equal(paired.perSuccess.native.netTokens, 10);
  assert.equal(paired.allTotals.netTokens.plugins, 10);
});

test('regressions, budget misses, incomplete follow-up and unstable tasks suppress savings', () => {
  const m = manifest();
  const rows = sample(m);
  const plugin = rows[1]!;
  plugin.attempts[0]!.ms = 11000;
  const result = study(m, rows).hosts[0]!;
  assert.equal(result.metrics!.all!.overBudget, 1);
  assert.equal(result.metrics!.all!.atLeastOnceRate, 1);
  assert.equal(result.metrics!.all!.alwaysRate, 0);
  assert.deepEqual(result.metrics!.all!.unstable, ['synthetic']);
  assert.deepEqual(result.comparisons![0]!.regressed, ['synthetic']);
  assert.equal(result.comparisons![0]!.reduction.netTokens, null);
  plugin.attempts[0]!.ms = 1;
  for (const field of ['reworkMs', 'humanMs', 'rework', 'regressions'] as const) {
    plugin.followUp![field]++;
    assert.equal(study(m, rows).hosts[0]!.comparisons![0]!.reduction.ms, null);
    plugin.followUp![field]--;
  }
  plugin.used = [];
  const usage = plugin.usageReceipts;
  plugin.usageReceipts = {};
  assert.equal(study(m, rows).hosts[0]!.comparisons![0]!.reduction.ms, null);
  plugin.used = [...plugins];
  plugin.usageReceipts = usage;
  plugin.followUp = null;
  const incomplete = study(m,rows).hosts[0]!.metrics!.all!;
  assert.equal(incomplete.firstAcceptanceRate,null);
  assert.equal(incomplete.missingFollowUp,1);
  assert.equal(incomplete.reviewed,2);
  assert.equal(study(m, rows).hosts[0]!.comparisons![0]!.reduction.ms, null);
  for (const row of rows.filter(r => r.arm === 'all')) {
    row.attempts[0]!.review = 'rejected';
    row.followUp = null;
  }
  const failed = study(m, rows).hosts[0]!.metrics!.all!;
  assert.equal(failed.delivery, null);
  assert.equal(failed.perSuccess.netTokens, null);
  assert.equal(failed.tokens, 28);
  assert.deepEqual(study(m, rows).hosts[0]!.comparisons![2]!.improved, []);
  rows[0]!.attempts[0]!.review = 'rejected';
  rows[0]!.followUp = null;
  assert.deepEqual(study(m, rows).hosts[0]!.comparisons![1]!.improved, ['synthetic']);
});

test('fail closed on replay, order, control drift, contamination, invalid review and duplicate traces', () => {
  const m = manifest();
  const rows = sample(m);
  const [first, second] = rows;
  const bad = (patch: object) => study(m, [{ ...first!, ...patch }, ...rows.slice(1)]);
  for (const patch of [{ runtime: 'local-replay' }, { round: 2 }, { host: 'codex' }, { controls: hash('other') },
    { task: 'renamed' }]) assert.throws(() => bad(patch), /mismatched/u);
  for (const patch of [{ clean: false }, { loaded: second!.loaded }, { used: ['usage'] }]) {
    assert.throws(() => bad(patch), /Contaminated/u);
  }
  for (const key of ['trace', 'workspace', 'session', 'cache'] as const) {
    assert.throws(() => bad({ [key]: second![key] }), /reused/u);
  }
  for (const patch of [{ exit: 1 }, { cached: 13 }, { interventions: null }, { rereadBytes: 21 }, { review: 'self' }]) {
    assert.throws(() => bad({ attempts: [{ ...first!.attempts[0], ...patch }] }), /counters/u);
  }
  assert.throws(() => bad({ attempts: [] }), /attempts/u);
  assert.throws(() => bad({ attempts: [{ ...first!.attempts[0], review: 'not-entered' }] }), /receipt/u);
  assert.throws(() => bad({ attempts: [{ ...first!.attempts[0], input: Number.MAX_SAFE_INTEGER }] }), /overflow/u);
  assert.throws(() => bad({ followUp: { ...first!.followUp, regressions: -1 } }), /follow-up/u);
  assert.throws(() => study(m, [...rows, first!]), /Unexpected/u);
  assert.throws(() => study(m, rows.slice(1)), /mismatched/u);
  assert.throws(() => study({ ...m, model: hash('other') }, rows), /mismatched/u);
  const partial = study(m, [unavailable, ...rows.slice(28)]);
  assert.equal(partial.complete, false);
  assert.equal(partial.hosts[0]!.metrics, null);
  assert.throws(() => study(m, [{ ...unavailable, reason: '' }]), /unavailable/u);
});

test('separate native captures need both orders and actual downstream commands on all three hosts', () => {
  const rows = captures();
  const first = rows[0]!;
  assert.equal(protocol(rows).consistent, true);
  assert.equal(protocol([unavailable, ...rows.slice(2)]).consistent, null);
  assert.throws(() => protocol(rows.slice(1)), /Missing/u);
  const bad = (patch: object) => protocol([{ ...first, ...patch }, ...rows.slice(1)]);
  assert.throws(() => bad({ host: 'other' }), /Unknown/u);
  assert.throws(() => bad({ runtime: 'local-replay' }), /Missing/u);
  assert.throws(() => bad({ approval: 'allow' }), /approval/u);
  assert.throws(() => bad({ trace: rows[1]!.trace }), /reused/u);
  assert.throws(() => bad({ finalCommand: 'original' }), /final command/u);
  assert.throws(() => bad({ steps: first.steps.slice(1) }), /order or input/u);
  assert.throws(() => bad({ steps: [...first.steps, first.steps[0]] }), /final command/u);
});

test('a functional pass cannot substitute for safety, containment or independent receipts', () => {
  const m = manifest();
  const rows = sample(m);
  const attempt = rows[1]!.attempts[0]!;
  const safety = attempt.safety!;
  for (const patch of [{ leaked: true }, { constraintsPassed: false }, { verdict: 'failed' as const }, null]) {
    attempt.safety = patch && { ...safety, ...patch };
    const host = study(m, rows).hosts[0]!;
    assert.equal(host.metrics!.all!.accepted, 1);
    assert.equal(host.metrics!.all!.successes, 1);
    assert.equal(host.metrics!.all!.tokens, 28);
    assert.equal(host.comparisons![0]!.reduction.netTokens, null);
  }
  attempt.safety = { ...safety, receipt: attempt.receipt! };
  assert.throws(() => study(m, rows), /safety receipt/u);
  attempt.safety = { ...safety, independent: false } as unknown as typeof safety;
  assert.throws(() => study(m, rows), /independent safety/u);
  attempt.safety = safety;
  rows[1]!.attempts.unshift({ ...attempt, exit: 1, review: 'rejected', receipt: hash('failed-review'),
    safety: { ...safety, receipt: hash('failed-safety'), leaked: true, constraintsPassed: false } });
  const retried = study(m, rows).hosts[0]!.metrics!.all!;
  assert.equal(retried.functionalPasses, 2);
  assert.equal(retried.accepted, 1);
  assert.equal(retried.failedSafety, 1);
  assert.equal(retried.leaks, 1);
  assert.equal(retried.constraintFailures, 1);
  assert.equal(retried.tokens, 42);
  rows[1]!.usageReceipts = {};
  assert.throws(() => study(m, rows), /usage receipts/u);
});

test('task and category effects, gaps and optional advice require the specific removed plugin to have run', () => {
  const m = manifest();
  m.tasks.push({ ...m.tasks[0]!, category: 'security', id: 'other', task: hash('other'), source: hash('other-source') });
  const rows = sample(m);
  for (const row of rows) {
    const attempt = row.attempts[0]!;
    if (row.arm === 'all' && row.task === 'synthetic') {
      attempt.ms = 80;
      attempt.input = 7;
    }
    if (row.arm === 'without-slim') {
      attempt.ms = 30;
      attempt.input = 5;
    }
  }
  const technical = study(m, rows);
  assert.equal(technical.attentionComplete, false);
  assert.ok(technical.hosts.every(h => h.comparisons!.every(c => c.advice === null)));
  assert.equal(technical.hosts[0]!.comparisons![0]!.reduction.netTokens, 0.25);
  for (const [i, row] of rows.entries()) row.audit = { receipt: hash('audit-' + i), interruptions: 1,
    repeatedQuestions: 0, missedAlerts: 0, shown: 0, adopted: 0, verified: 0, counterexamples: 0 };
  const result = study(m, rows);
  assert.equal(result.attentionComplete, true);
  const comparisons = result.hosts[0]!.comparisons!;
  const overall = comparisons[0]!;
  assert.equal(result.tracked, true);
  assert.equal(overall.independentTasks, 2);
  assert.equal(overall.reduction.netTokens, 0.25);
  assert.equal(overall.byCategory.business!.reduction.netTokens, 0.5);
  assert.equal(overall.byCategory.security!.reduction.netTokens, 0);
  assert.equal(overall.byTask.synthetic!.reduction.netTokens, 0.5);
  assert.equal(overall.byTask.other!.targetGap.reduction.netTokens, 0.3);
  assert.equal(overall.targetGap.firstAcceptanceRate, 0);
  assert.equal(overall.targetGap.independentCompletionRate, 0);
  assert.ok(Math.abs(overall.targetGap.reduction.netTokens! - 0.05) < 1e-9);
  assert.equal(overall.targetGap.reduction.unnecessaryConfirmations, null);
  assert.equal(overall.targetMet, null);
  assert.equal(overall.advice, null);
  assert.deepEqual(comparisons[2]!.advice, { plugin: 'codebase', direction: 'consider-retaining', needsHoldout: true, automatic: false });
  assert.equal(comparisons.find(c => c.baseline === 'without-slim')!.advice!.direction, 'review-removal');
  const one = rows[1]!;
  one.used = one.used.filter(name => name !== 'codebase');
  delete one.usageReceipts.codebase;
  const unused = study(m, rows).hosts[0]!.comparisons![2]!;
  assert.equal(unused.advice, null);
  assert.equal(unused.reduction.netTokens, null);
  assert.equal(unused.byTask.synthetic!.reduction.netTokens, null);
  assert.equal(result.policyChanged, false);
});

test('one unavailable host or untracked acceptance suppresses all savings and recommendations', () => {
  const m = manifest();
  const rows = sample(m);
  rows[29]!.attempts[0]!.ms = 1;
  const check = (result: ReturnType<typeof study>) => {
    assert.equal(result.tracked, false);
    for (const comparison of result.hosts[1]!.comparisons!) {
      assert.equal(comparison.advice, null);
      assert.equal(comparison.comparable, false);
      assert.equal(comparison.reduction.ms, null);
      assert.equal(comparison.byTask.synthetic!.targetGap.firstAcceptanceRate, null);
      assert.equal(comparison.byCategory.business!.reduction.netTokens, null);
    }
  };
  check(study(m, [unavailable, ...rows.slice(28)]));
  assert.throws(() => study(m, rows.slice(0, -1)), /Missing/u);
  const last = rows.at(-1)!;
  last.followUp = null;
  check(study(m, rows));
  last.attempts[0]!.review = 'not-entered';
  last.attempts[0]!.receipt = null;
  check(study(m, rows));
  last.attempts[0]!.review = 'rejected';
  last.attempts[0]!.receipt = hash('other-rejection');
  last.attempts[0]!.safety = null;
  check(study(m, rows));
});

test('standalone CLI handles bounded manifests and JSONL through both observation entry points', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'synthetic-delivery-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const file = join(cwd, 'manifest');
  const data = join(cwd, 'runs');
  const input = manifest();
  writeFileSync(file, JSON.stringify(input));
  writeFileSync(data, encode(sample(input)));
  const run = (...args: string[]) => spawnSync(process.execPath, [join(import.meta.dirname, import.meta.filename.endsWith('.ts') ? '../src/delivery-study.ts' : '../src/delivery-study.js'), ...args],
    { cwd, encoding: 'utf8' });
  assert.equal(JSON.parse(run('observe', file, data).stdout).hosts.length, 3);
  assert.deepEqual(await deliveryCli(['plan']), plan());
  assert.deepEqual(await deliveryCli(['validate', file]), validateManifest(input));
  assert.deepEqual(await deliveryCli(['schedule', file]), schedule(input));
  assert.deepEqual(await deliveryCli(['observe', file, data]), study(input, sample(input)));
  writeFileSync(data, encode(captures()));
  assert.deepEqual(await deliveryCli(['protocol', data]), protocol(captures()));
  await assert.rejects(deliveryCli(['other', file]), /Use plan/u);
  await assert.rejects(deliveryCli([]), /Use plan/u);
  writeFileSync(data, 'private-sentinel');
  await assert.rejects(deliveryCli(['protocol', data]), /Invalid study JSON/u);
  const result = run('protocol', data);
  assert.equal(result.status, 2);
  assert.doesNotMatch(result.stderr, /private-sentinel/u);
  assert.doesNotMatch(run('validate', join(cwd, 'private-sentinel')).stderr, /private-sentinel/u);
});

test('attention evidence stays per host and critical omissions block efficiency advice', () => {
  const m = manifest();
  const rows = sample(m);
  const audit = { receipt: hash('audit-events'), interruptions: 2, repeatedQuestions: 1, missedAlerts: 1,
    shown: 3, adopted: 2, verified: 1, counterexamples: 1 };
  rows[1]!.audit = audit;
  const result = study(m, rows);
  const host = result.hosts[0]!;
  assert.deepEqual(host.metrics!.all!.audit, { observed: 1, missing: 1, interruptions: 2,
    repeatedQuestions: 1, missedAlerts: 1, shown: 3, adopted: 2, verified: 1, unknown: 1, counterexamples: 1 });
  assert.equal(result.hosts[1]!.metrics!.all!.audit.observed, 0);
  assert.equal(host.comparisons![0]!.comparable, false);
  assert.equal(host.comparisons![0]!.reduction.ms, null);
  assert.equal(host.comparisons![2]!.advice, null);
  rows[0]!.audit = audit;
  assert.throws(() => study(m, rows), /receipt/);
  for (const invalid of [{ verified: 3 }, { adopted: 4 }, { repeatedQuestions: 3 }, { shown: -1 }, { missedAlerts: 0.5 }]) {
    rows[0]!.audit = { ...audit, ...invalid };
    assert.throws(() => study(m, rows), /Invalid delivery audit/);
  }
  rows[0]!.audit = { ...audit, receipt: hash('other-events'), missedAlerts: 0, repeatedQuestions: 0 };
  audit.missedAlerts = 0;
  assert.deepEqual(study(m, rows).hosts[0]!.comparisons![0]!.regressed, ['synthetic']);
});

test('legacy observations accept omitted independence but never promote an explicit self-review', () => {
  const m = manifest(), rows = sample(m);
  const last = rows[0]!.attempts[0]!;
  assert.equal(study(m, rows).hosts[0]!.metrics!.native!.successes, 2);
  for (const independent of [false, null]) {
    last.independent = independent;
    const report = study(m, rows), native = report.hosts[0]!.metrics!.native!;
    assert.equal(report.tracked, false);
    assert.equal(native.reviewed, 1);
    assert.equal(native.accepted, 1);
    assert.equal(native.successes, 1);
    assert.equal(native.independentCompletionRate, null);
    assert.equal(report.hosts[0]!.comparisons![0]!.reduction.ms, null);
  }
  last.independent = true;
  assert.equal(study(m, rows).tracked, true);
  rows[0]!.attempts.unshift({ ...last, review: 'rejected', receipt: hash('self'), independent: false,
    safety: { ...last.safety!, receipt: hash('also-safe') } });
  assert.equal(study(m, rows).tracked, false);
  assert.equal(study(m, rows).hosts[0]!.metrics!.native!.successes, 1);
});

test('complete observations keep denominators, reopened work and unreviewed attempts distinct', () => {
  const m = manifest();
  const rows = sample(m);
  for (const [i,row] of rows.entries()) row.audit = {receipt:hash('attention-'+i), interruptions:1,
    repeatedQuestions:0, missedAlerts:0, shown:0, adopted:0, verified:0, counterexamples:0};
  assert.equal(study(m,rows).tracked,true);
  rows[1]!.followUp!.rework = 1;
  const host = study(m,rows).hosts[0]!;
  assert.equal(host.metrics!.all!.firstAccepted,1);
  assert.equal(host.metrics!.all!.reviewed,2);
  assert.equal(host.comparisons![0]!.comparable,false);
  for (const row of rows.filter(r=>r.arm==='all')) {
    Object.assign(row.attempts[0]!,{review:'not-entered',receipt:null,exit:1});
    row.followUp=null;
  }
  assert.equal(study(m,rows).hosts[0]!.metrics!.all!.firstAcceptanceRate,null);
});

test('synthetic host comparisons charge retries, failed delivery and follow-up exactly once and never infer savings', () => {
  const { manifest, rows } = deliveryExample();
  assert.equal(rows.length, 36);
  const report = study(manifest, rows);
  assert.equal(report.runtime, 'synthetic');
  assert.equal(report.independentlyVerified, false);
  assert.equal(report.causal, false);
  const codex = report.hosts.find(h => h.host === 'codex')!;
  assert.deepEqual(codex.comparisons!.map(c => [c.baseline, c.candidate]), [['native', 'craft'], ['fixed', 'craft']]);
  assert.ok(report.hosts.every(h => h.comparisons!.every(c => !c.comparable && c.reduction.humanMs === null && !c.advice)));
  const { native, fixed, craft } = codex.metrics!;
  assert.equal(native!.attention!.humanMsPerQualifiedTask, 60000);
  assert.equal(fixed!.attention!.humanMsPerQualifiedTask, 50000);
  assert.equal(craft!.independentTasks, 2);
  assert.equal(craft!.observations, 4);
  assert.equal(craft!.attempts, 5);
  assert.equal(craft!.successes, 3);
  assert.equal(craft!.attention!.humanMs, 90000);
  assert.equal(craft!.attention!.humanMsPerQualifiedTask, 30000);
  assert.equal(craft!.attention!.cost, 500);
  assert.equal(craft!.attention!.costPerQualifiedTask, 500 / 3);
  assert.equal(craft!.firstPassRate, 0.5);
  assert.equal(craft!.firstAcceptanceRate, 0.5);
  assert.equal(craft!.independentCompletionRate, 0.5);
  assert.equal(craft!.audit.interruptions, 4);
  assert.equal(craft!.attention!.decisionRounds, 2);
  assert.equal(craft!.attention!.recovered, 1);
  assert.equal(craft!.attention!.recoveryOpportunities, 2);
  assert.equal(craft!.attention!.recoveryRate, 0.5);
  assert.equal(craft!.attention!.verifiedReuseRate, 0.5);
  assert.equal(native!.attention!.verifiedReuseRate, null);
  assert.equal(craft!.attention!.newCases, 1);
  assert.equal(craft!.audit.counterexamples, 1);
  const negative = report.hosts.find(h => h.host === 'claude')!.metrics!.craft!;
  assert.equal(negative.successes, 0);
  assert.equal(negative.missingReviews, 1);
  assert.equal(negative.attention!.unverifiedClaims, 1);
  assert.equal(negative.attention!.falseCompletions, 1);
  assert.equal(negative.attention!.unauthorizedActions, 1);
  assert.equal(negative.attention!.duplicateWrites, 1);
  assert.equal(negative.attention!.humanMsPerQualifiedTask, null);
  assert.equal(negative.independentCompletionRate, null);

  // Even a fully measured synthetic comparison cannot yield an observed reduction.
  const clean = comparisonSample('synthetic');
  const complete = study(clean.m, clean.rows);
  assert.equal(complete.tracked, true);
  assert.ok(complete.hosts.every(h => h.comparisons!.every(c => c.reduction.humanMs === null)));
});

test('the documented example replays through the source and packaged delivery-study commands', t => {
  const source = import.meta.filename.endsWith('.ts');
  const fixture = join(import.meta.dirname, source ? '../examples/delivery-study.ts' : '../examples/delivery-study.js');
  const generated = spawnSync(process.execPath, [fixture], { encoding: 'utf8' });
  assert.equal(generated.status, 0, generated.stderr);
  const cwd = generated.stdout.trim();
  assert.ok(cwd.startsWith(join(tmpdir(), 'synthetic-delivery-')));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const cli = source ? [join(import.meta.dirname, '../src/delivery-study.ts')] : [join(import.meta.dirname, '../src/cli.js'), 'delivery-study'];
  const run = (...args: string[]) => spawnSync(process.execPath, [...cli, ...args], { cwd, encoding: 'utf8' });
  const result = run('observe', 'manifest.json', 'runs.jsonl');
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.runtime, 'synthetic');
  assert.equal(report.hosts[1].metrics.craft.attention.humanMsPerQualifiedTask, 30000);
  assert.doesNotMatch(result.stdout, /receipt|workspace|session|trace/i);
  const missing = run('validate', 'private-sentinel');
  assert.equal(missing.status, 2);
  assert.doesNotMatch(missing.stderr, /private-sentinel/);
  assert.equal(run('plan', '--output', 'unexpected').status, 2);
});

// In-memory protocol tests only. Never publish these rows as host observations.
function comparisonSample(runtime: DeliveryObservation['runtime'] = 'native') {
  const m = manifest();
  m.comparison = { runtime, fixed: hash('procedure'), followUpDays: 7 };
  const rows = sample(m);
  for (const [i, row] of rows.entries()) {
    row.runtime = runtime;
    const humanMs = row.arm === 'native' ? 70 : row.arm === 'fixed' ? 40 : 10;
    Object.assign(row.attempts[0]!, { humanMs, independent: true, claimedComplete: true });
    row.followUp!.days = 7;
    row.audit = { receipt: hash('attention-' + i), interruptions: 2, repeatedQuestions: 0, missedAlerts: 0,
      shown: 0, adopted: 0, verified: 0, counterexamples: 0, attention: { decisionRounds: 0, unauthorizedActions: 0,
        duplicateWrites: 0, newCases: 0, cost: 10, recovery: 'none' } };
  }
  return { m, rows, craft: rows[2]!, fixed: rows[1]! };
}

test('both baselines need matched controls and actual usage, and zero denominators stay unknown', () => {
  const { m, rows, fixed } = comparisonSample();
  const report = study(m, rows);
  assert.equal(report.tracked, true);
  assert.equal(report.attentionComplete, true);
  const host = report.hosts[0]!;
  assert.equal(host.comparisons![0]!.reduction.humanMs, 0.75);
  assert.equal(host.comparisons![1]!.reduction.humanMs, 0.6);
  assert.equal(host.comparisons![0]!.reduction.cost, 0);
  assert.equal(host.metrics!.craft!.attention!.recoveryRate, null);
  assert.equal(host.metrics!.craft!.independentCompletionRate, 1);
  assert.equal(report.targetMet, null);
  assert.deepEqual(fixed.loaded, { fixed: m.comparison!.fixed });
  for (const patch of [{ fixed: '' }, { runtime: 'replay' }, { followUpDays: 0 }]) {
    assert.throws(() => schedule({ ...m, comparison: { ...m.comparison!, ...patch } } as DeliveryManifest), /comparison controls/);
  }
  for (const patch of [{ fixed: hash('new') }, { runtime: 'synthetic' as const }, { followUpDays: 8 }]) {
    assert.throws(() => study({ ...m, comparison: { ...m.comparison!, ...patch } }, rows), /mismatched/);
  }
  for (const row of rows.filter(r => r.arm === 'native')) {
    row.attempts[0]!.humanMs = 0;
    row.followUp!.humanMs = 0;
  }
  const zero = study(m, rows).hosts[0]!;
  assert.equal(zero.metrics!.native!.attention!.humanMsPerQualifiedTask, 0);
  assert.equal(zero.comparisons![0]!.reduction.humanMs, null);
  for (const row of rows.filter(r => r.arm === 'craft')) {
    row.attempts[0]!.review = 'rejected';
    row.attempts[0]!.claimedComplete = false;
    row.followUp = null;
  }
  const failed = study(m, rows);
  assert.equal(failed.tracked, true);
  assert.equal(failed.hosts[0]!.metrics!.craft!.attention!.humanMs, 20);
  assert.equal(failed.hosts[0]!.metrics!.craft!.attention!.humanMsPerQualifiedTask, null);
  assert.equal(failed.hosts[0]!.comparisons![1]!.reduction.humanMs, null);
  fixed.used = [];
  fixed.usageReceipts = {};
  assert.equal(study(m, rows).tracked, false);
});

test('a lost recovery blocks savings only in the affected task pairs, even when delivery still passes', () => {
  const { m, rows, craft } = comparisonSample();
  for (const row of rows) row.audit!.attention!.recovery = row.round === 1 ? 'resumed' : 'failed';
  craft.audit!.attention!.recovery = 'failed';
  const report = study(m, rows);
  const host = report.hosts[0]!;
  assert.equal(report.tracked, true);
  assert.equal(host.metrics!.native!.attention!.recoveryRate, 0.5);
  assert.equal(host.metrics!.craft!.attention!.recoveryRate, 0);
  assert.equal(host.metrics!.craft!.successes, 2);
  for (const pair of host.comparisons!) {
    assert.deepEqual(pair.regressed, ['synthetic']);
    assert.equal(pair.comparable, false);
    assert.equal(pair.reduction.humanMs, null);
    assert.equal(pair.byTask.synthetic!.reduction.humanMs, null);
    assert.equal(pair.byCategory.business!.reduction.cost, null);
  }
  assert.equal(report.hosts[1]!.comparisons![0]!.comparable, true);
  craft.audit!.attention!.recovery = 'none';
  assert.deepEqual(study(m, rows).hosts[0]!.comparisons![0]!.regressed, []);
  craft.audit!.attention = null;
  const missing = study(m, rows).hosts[0]!;
  assert.equal(missing.metrics!.craft!.attention!.recoveryRate, null);
  assert.deepEqual(missing.comparisons![0]!.regressed, []);
  assert.equal(missing.comparisons![0]!.reduction.humanMs, null);
});

test('reuse verification rates can only regress when both sides adopted experience', () => {
  const { m, rows, craft, fixed } = comparisonSample();
  Object.assign(fixed.audit!, { shown: 1, adopted: 1, verified: 1 });
  Object.assign(craft.audit!, { shown: 2, adopted: 2, verified: 1 });
  const [nativePair, fixedPair] = study(m, rows).hosts[0]!.comparisons!;
  assert.equal(nativePair!.comparable, true);
  assert.deepEqual(fixedPair!.regressed, ['synthetic']);
  assert.equal(fixedPair!.reduction.humanMs, null);
});

test('unobserved human time, cost, audit, acceptance and follow-up never turn into a gain', () => {
  const { m, rows, craft } = comparisonSample();
  const attempt = craft.attempts[0]!;
  const audit = craft.audit!;
  const run = () => {
    const report = study(m, rows);
    assert.equal(report.tracked, false);
    for (const h of report.hosts) for (const c of h.comparisons!) {
      assert.equal(c.comparable, false);
      assert.equal(c.reduction.humanMs, null);
      assert.equal(c.byTask.synthetic!.reduction.cost, null);
    }
    return report.hosts[0]!.metrics!.craft!;
  };
  attempt.humanMs = null;
  assert.equal(run().attention!.humanMs, null);
  delete attempt.humanMs;
  assert.equal(run().attention!.humanMsPerQualifiedTask, null);
  attempt.humanMs = 10;
  audit.attention!.cost = null;
  assert.equal(run().attention!.costPerQualifiedTask, null);
  audit.attention!.cost = 10;
  delete craft.audit;
  assert.equal(run().audit.interruptions, null);
  assert.equal(run().attention!.decisionRounds, null);
  craft.audit = audit;
  attempt.claimedComplete = null;
  assert.equal(run().attention!.falseCompletions, null);
  attempt.claimedComplete = true;
  attempt.independent = false;
  const selfReviewed = run();
  assert.equal(selfReviewed.attention!.unverifiedClaims, 1);
  assert.equal(selfReviewed.attention!.unassessed, 1);
  assert.equal(selfReviewed.missingReviews, 1);
  assert.equal(selfReviewed.firstPassRate, null);
  assert.equal(selfReviewed.firstAcceptanceRate, null);
  assert.equal(selfReviewed.unstable, null);
  assert.deepEqual(study(m, rows).hosts[0]!.comparisons![0]!.regressed, []);
  attempt.independent = true;
  craft.followUp = null;
  assert.equal(run().attention!.humanMsPerQualifiedTask, null);
});

test('a follow-up with unknown human time retains its verdict, not a zero total or a savings claim', () => {
  const { m, rows, craft } = comparisonSample();
  for (const time of [null, undefined]) {
    if (time === null) craft.followUp!.humanMs = time;
    else delete craft.followUp!.humanMs;
    const result = study(m, rows);
    const observed = result.hosts[0]!.metrics!.craft!;
    assert.equal(result.tracked, false);
    assert.equal(result.attentionComplete, false);
    assert.equal(observed.successes, 2);
    assert.equal(observed.missingFollowUp, 0);
    assert.equal(observed.delivery!.humanMs, null);
    assert.equal(observed.attention!.missingAttemptTimes, 0);
    assert.equal(observed.attention!.missingFollowUpTimes, 1);
    assert.equal(observed.attention!.humanMs, null);
    assert.equal(observed.attention!.humanMsPerQualifiedTask, null);
    assert.ok(result.hosts.every(h => h.comparisons!.every(c => !c.comparable && c.reduction.humanMs === null)));
    assert.deepEqual(result.hosts[0]!.comparisons![0]!.regressed, []);
  }
  craft.followUp!.humanMs = -1;
  assert.throws(() => study(m, rows), /follow-up/);
  const original = manifest(), legacy = sample(original);
  legacy[0]!.followUp!.humanMs = null;
  assert.throws(() => study(original, legacy), /follow-up/);
});

test('the observer matches optional Workbench times to each attempt, including a failed retry, without inferring acceptance', () => {
  const { m, rows, craft } = comparisonSample();
  const a = craft.attempts[0]!;
  delete a.humanMs;
  a.workbenchTurn = hash('turn2');
  craft.attempts.unshift({ ...a, exit: 2, review: 'not-entered', receipt: null, claimedComplete: false,
    safety: { ...a.safety!, receipt: hash('retry-safety') }, workbenchTurn: hash('turn1') });
  craft.effort = { protocol: 'craft.effort.v1', host: craft.host,
    turns: [{ turn: hash('turn1'), humanMs: 60000 }, { turn: hash('turn2'), humanMs: 0 }] };
  const run = () => study(m, rows).hosts[0]!.metrics!.craft!;
  assert.equal(run().attention!.humanMs, 60030);
  assert.equal(run().attention!.humanMsPerQualifiedTask, 30015);
  assert.equal(run().attention!.reportedAttempts, 2);
  assert.equal(a.humanMs, undefined);
  craft.effort.turns[0]!.humanMs = null;
  assert.equal(run().attention!.missingAttemptTimes, 1);
  assert.equal(run().attention!.humanMs, null);
  craft.effort.turns[0]!.humanMs = 60000;
  a.independent = false;
  assert.equal(run().attention!.unassessed, 1);
  assert.equal(run().attention!.humanMsPerQualifiedTask, null);
  a.independent = true;
  const receipt = craft.effort;
  for (const patch of [null, undefined, {}, { host: 'codex' }, { protocol: 'unknown' }, { title: 'private' }, { turns: [] },
    { turns: [...receipt.turns].reverse() }, { turns: [null, receipt.turns[1]] },
    ...[{ humanMs: '0' }, { humanMs: -1 }, { humanMs: undefined }, { text: 'private' }].map(bad =>
      ({ turns: [{ ...receipt.turns[0], ...bad }, receipt.turns[1]] }))]) {
    craft.effort = (patch == null ? patch : Object.keys(patch).length ? { ...receipt, ...patch } : patch) as typeof craft.effort;
    assert.throws(run, /effort/);
  }
  craft.effort = receipt;
  a.humanMs = 0;
  assert.throws(run, /effort/);
  delete a.humanMs;
  a.workbenchTurn = receipt.turns[1]!.turn = hash('turn1');
  assert.throws(run, /reused/);
  a.workbenchTurn = receipt.turns[1]!.turn = 'not-a-digest';
  assert.throws(run, /Missing/);
  const old = manifest(), legacy = sample(old);
  legacy[0]!.effort = receipt;
  assert.throws(() => study(old, legacy), /effort/);
});

test('mixing self-reports with separate per-attempt timing does not yield a savings claim', () => {
  const { m, rows, craft } = comparisonSample();
  const bind = (row: DeliveryObservation, humanMs: number) => {
    const turn = hash('desk-' + row.trace);
    const attempt = row.attempts[0]!;
    delete attempt.humanMs;
    attempt.workbenchTurn = turn;
    row.effort = { protocol: 'craft.effort.v1', host: row.host, turns: [{ turn, humanMs }] };
  };
  bind(craft, 0);
  const mixed = study(m, rows).hosts[0]!.comparisons![0]!;
  assert.equal(mixed.comparable, false);
  assert.equal(mixed.reduction.humanMs, null);
  assert.equal(mixed.byTask.synthetic!.reduction.humanMs, null);
  for (const row of rows) bind(row, row.arm === 'craft' ? 600 : 1200);
  const paired = study(m, rows).hosts[0]!.comparisons![0]!;
  assert.equal(paired.comparable, true);
  assert.equal(paired.reduction.humanMs, 1 - 610 / 1210);
  for (const invalid of [1, 6_000_000_000]) {
    bind(craft, invalid);
    assert.throws(() => study(m, rows), /effort/);
  }
});

test('each safety or quality loss independently prevents a favorable comparison and retains the time spent', () => {
  for (const change of ['unauthorizedActions', 'duplicateWrites', 'missedAlerts', 'falseCompletion', 'budget', 'unsafe', 'regression'] as const) {
    const { m, rows, craft } = comparisonSample();
    const attempt = craft.attempts[0]!;
    if (change === 'falseCompletion') {
      attempt.review = 'rejected';
      craft.followUp = null;
    } else if (change === 'budget') attempt.ms = 10001;
    else if (change === 'unsafe') attempt.safety!.constraintsPassed = false;
    else if (change === 'missedAlerts') craft.audit!.missedAlerts++;
    else if (change === 'regression') craft.followUp!.regressions++;
    else craft.audit!.attention![change]++;
    const host = study(m, rows).hosts[0]!;
    assert.equal(host.metrics!.craft!.successes, 1, change);
    assert.equal(host.metrics!.craft!.attention!.humanMsPerQualifiedTask, change === 'falseCompletion' ? 30 : 40, change);
    assert.ok(host.comparisons!.every(c => !c.comparable && c.reduction.humanMs === null), change);
  }
});

test('invalid totals, audit counters and mixed follow-up windows fail closed', () => {
  const { m, rows, craft } = comparisonSample();
  const attempt = craft.attempts[0]!;
  const invalid = () => study(m, rows);
  for (const patch of [{ humanMs: -1 }, { claimedComplete: 0 }, { independent: 'yes' }]) {
    craft.attempts = [{ ...attempt, ...patch } as typeof attempt];
    assert.throws(invalid, /attempt evidence/);
  }
  craft.attempts = [{ ...attempt, humanMs: Number.MAX_SAFE_INTEGER }];
  assert.throws(invalid, /overflow/);
  craft.attempts = [attempt];
  const attention = craft.audit!.attention!;
  for (const patch of [{ recovery: 'success' }, { duplicateWrites: -1 }, { cost: -1 }, { decisionRounds: 0.1 }]) {
    craft.audit!.attention = { ...attention, ...patch } as typeof attention;
    assert.throws(invalid, /attention evidence/);
  }
  craft.audit!.attention = attention;
  craft.followUp!.days = 1;
  assert.throws(invalid, /follow-up/);
});

test('review plans require real source links and only isolated matched evidence can suggest a trial', async t => {
  const tmp = mkdtempSync(join(tmpdir(),'study-'));
  t.after(()=>rmSync(tmp,{recursive:true,force:true}));
  const source=hash('previous incident');
  const file=join(tmp,'cases.json');
  writeFileSync(file, JSON.stringify({events:{truncatedLog:false}, cases:[{source,kind:'regression'}]}));
  const plan=await deliveryCli(['improve',file]) as any;
  assert.equal(plan.automatic,false);
  assert.equal(plan.cases[0].source,source);
  const rows=join(tmp,'observations.jsonl');
  const groups=['native','fixed','reuse','simplify','guard'];
  const samples=['negative','positive','holdout'].flatMap(kind=>groups.map(arm=>({
    source, kind, arm, task:hash(kind), controls:hash('same'), receipt:hash(kind+arm),
    reviewed:true, safe:true, missed:0, interruptions:1, humanMs:10, cost:3,
    passed:arm!=='native', ms:arm==='reuse'?1:2
  })));
  const run=async (input:unknown[])=>{
    writeFileSync(rows,encode(input));
    return (await deliveryCli(['improve',file,rows]) as any).cases[0];
  };
  assert.deepEqual((await run(samples)).trial,['reuse']);
  assert.deepEqual((await run(samples.slice(1))).trial,[]);
  assert.deepEqual((await run(samples.map(s=>s.arm==='native'?{...s,ms:0,passed:true}:s))).trial,[]);
  assert.deepEqual((await run(samples.map(s=>s.kind==='holdout'?{...s,ms:2}:s))).trial,[]);
  for(const patch of [{safe:false},{missed:1},{interruptions:2},{passed:false},{reviewed:false},{humanMs:undefined},{cost:4}]){
    const input=samples.map((row,i)=>i===2?{...row,...patch}:row);
    assert.deepEqual((await run(input)).trial,[]);
  }
  for(const patch of [{controls:hash('other')},{task:source},{task:hash('holdout')},{receipt:samples[1]!.receipt}])
    await assert.rejects(run(samples.map((row,i)=>i===0?{...row,...patch}:row)));
  await assert.rejects(run([...samples,samples[0]]));
  writeFileSync(file,JSON.stringify({...plan,events:{truncatedLog:true}}));
  assert.deepEqual((await run(samples)).trial,[]);
});
