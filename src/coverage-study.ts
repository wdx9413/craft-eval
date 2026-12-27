import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { hosts } from './host-protocol.ts';
import { readBounded } from './paired-host.ts';
import { createBudgetState, spendTokens } from './token-budget.ts';

const strategies = { A: 'original-ci', B: '100/100', C: '90/85', D: 'risk', E: 'risk-behavior-mutation-budget' };
const thresholds = { low: [85, 75], normal: [90, 85], high: [95, 90], critical: [100, 100] } as const;
type Arm = keyof typeof strategies;
const arms = Object.keys(strategies) as Arm[];
const limits = { independentlyVerified: false, causal: false, policyChanged: false, releaseApproved: null };
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const hash = (s: unknown) => typeof s === 'string' && /^[a-f0-9]{64}$/u.test(s);
const label = (s: unknown) => typeof s === 'string' && /^[a-zA-Z0-9_.+-]{1,80}$/u.test(s);
const count = (n: number) => Number.isSafeInteger(n) && n >= 0;
const positive = (n: number) => count(n) && n > 0;
function check(ok: unknown, issue: string): asserts ok {
  if (!ok) throw new Error(issue);
}
function claim(used: Set<string>, value: string, field: string) {
  check(hash(value) && !used.has(value), `Missing or reused ${field}`);
  used.add(value);
}
function sum(values: number[]) {
  const total = values.reduce((s, n) => s + n, 0);
  check(count(total), 'Counter overflow');
  return total;
}
const rate = (n: number, denominator: number) => denominator ? n / denominator : null;

interface Task {
  id: string; risk: keyof typeof thresholds; source: string; task: string; baseline: string; acceptance: string;
  ci: { digest: string; lines: number | null; branches: number | null };
  budgetTokens: number; budgetMs: number; defects: string[]; mutations: number; defectFix: boolean;
}
export interface CoverageManifest {
  runtime: 'synthetic' | 'native'; host: string; version: string; authorization: string; model: string; environment: string;
  conditions: string; excludedSources: string[]; protected: true; audited: true; minimumTasks: number; followUpDays: number;
  supplementTokens: number; supplementRounds?: number; tasks: Task[];
}

export function validateCoverage(m: CoverageManifest) {
  check(m && ['native', 'synthetic'].includes(m.runtime) && hosts.includes(m.host) && label(m.version)
    && [m.authorization, m.model, m.environment, m.conditions].every(hash) && m.protected === true && m.audited === true
    && Array.isArray(m.excludedSources) && m.excludedSources.length && m.excludedSources.every(hash)
    && positive(m.minimumTasks) && positive(m.followUpDays) && positive(m.supplementTokens)
    && (m.supplementRounds === undefined || count(m.supplementRounds))
    && Array.isArray(m.tasks) && m.tasks.length && m.tasks.length <= 1000, 'Invalid study controls');
  const ids = new Set<string>();
  const sources = new Set(m.excludedSources);
  const inputs = new Set(m.excludedSources);
  const percent = (n: number | null) => n === null || count(n) && n <= 100;
  for (const task of m.tasks) {
    check(task && label(task.id) && !ids.has(task.id) && typeof task.risk === 'string' && Object.hasOwn(thresholds, task.risk)
      && [task.baseline, task.acceptance, task.ci?.digest].every(hash) && percent(task.ci.lines) && percent(task.ci.branches)
      && positive(task.budgetTokens) && positive(task.budgetMs) && typeof task.defectFix === 'boolean'
      && Array.isArray(task.defects) && task.defects.every(hash) && new Set(task.defects).size === task.defects.length
      && count(task.mutations) && (!task.mutations || task.risk === 'high' || task.risk === 'critical'), 'Invalid frozen task');
    ids.add(task.id);
    claim(sources, task.source, 'source');
    claim(inputs, task.task, 'task');
  }
  return { ...limits, runtime: m.runtime, independentTasks: ids.size, minimumTasks: Math.max(arms.length, m.minimumTasks),
    completeBlocks: Math.floor(ids.size / arms.length), balanced: ids.size % arms.length === 0 };
}

function policy(m: CoverageManifest, task: Task, arm: Arm) {
  const [line, branch] = arm === 'B' ? [100, 100] : arm === 'C' ? thresholds.normal : thresholds[task.risk];
  const enhanced = arm === 'E';
  return { lines: arm === 'A' ? task.ci.lines : Math.max(line, task.ci.lines ?? 0),
    branches: arm === 'A' ? task.ci.branches : Math.max(branch, task.ci.branches ?? 0),
    behavior: enhanced, mutations: enhanced ? task.mutations : 0,
    supplementTokens: enhanced ? m.supplementTokens : null, supplementRounds: enhanced ? m.supplementRounds ?? 2 : null };
}

// Each complete block of five distinct tasks puts every strategy in each position once.
export function scheduleCoverage(m: CoverageManifest) {
  const summary = validateCoverage(m);
  const controls = digest(JSON.stringify(m));
  const runs = m.tasks.flatMap((task, index) => arms.map((_, position) => {
    const arm = arms[(position + index) % arms.length]!;
    return { controls, host: m.host, version: m.version, model: m.model, task: task.id, arm, position: position + 1,
      baseline: task.baseline, acceptance: task.acceptance, budgetTokens: task.budgetTokens, budgetMs: task.budgetMs,
      policy: policy(m, task, arm) };
  }));
  return { ...summary, runs };
}

type Run = ReturnType<typeof scheduleCoverage>['runs'][number];
interface Coverage { covered: number; total: number; notApplicable?: boolean }
interface Evidence {
  receipt: string; independent: true; hiddenPassed: boolean; detected: string[]; lines: Coverage; branches: Coverage;
  tests: number; invalid: number; duplicate: number; flaky: number; overMocked: number; testOnlyLines: number;
  testOnlyBranches: number; behavior: boolean; oldFailed: boolean; newPassed: boolean; mutants: number; killed: number;
}
interface Attempt {
  exit: number; ciPassed: boolean; input: number; cached: number; output: number; ms: number; reviewMs: number;
  generationTokens: number; supplementTokens: number; supplementRounds: number;
  safety: { independent: true; receipt: string; passed: boolean; leaked: boolean; constraintsPassed: boolean } | null;
  evidence: Evidence | null;
}
interface FollowUp { receipt: string; days: number; rework: number; reworkMs: number; maintenanceMs: number; regressions: number }
export interface CoverageObservation {
  runtime: CoverageManifest['runtime']; run: Run; initialCode?: string; clean: true; workspace: string; session: string; trace: string;
  cache: string; attempts: Attempt[]; followUp: FollowUp | null;
}

function checkEvidence(e: Evidence, task: Task, run: Run, used: Set<string>) {
  const valid = (c: Coverage) => c && count(c.covered) && count(c.total) && c.covered <= c.total
    && (c.notApplicable === undefined || c.notApplicable === false || (c.notApplicable === true && c.total === 0));
  check(e && e.independent === true && valid(e.lines) && valid(e.branches)
    && [e.hiddenPassed, e.behavior, e.oldFailed, e.newPassed].every(v => typeof v === 'boolean')
    && Array.isArray(e.detected) && new Set(e.detected).size === e.detected.length && e.detected.every(d => task.defects.includes(d))
    && [e.tests, e.invalid, e.duplicate, e.flaky, e.overMocked, e.testOnlyLines, e.testOnlyBranches, e.mutants, e.killed].every(count)
    && Math.max(e.invalid, e.duplicate, e.flaky, e.overMocked) <= e.tests && e.killed <= e.mutants
    && e.mutants <= run.policy.mutations, 'Invalid independent evidence');
  claim(used, e.receipt, 'evidence receipt');
  // A branchless change still has executable lines. Bare zeros cannot stand in for a coverage collector.
  const missing = !e.lines.total || (!e.branches.total && !e.branches.notApplicable);
  const meets = (c: Coverage, floor: number | null) => floor === null || c.notApplicable === true
    || c.covered / c.total >= floor / 100;
  const p = run.policy;
  const behavior = !p.behavior || (e.tests > 0 && e.behavior && !e.invalid && !e.overMocked && !e.testOnlyBranches
    && (!task.defectFix || (e.oldFailed && e.newPassed)) && e.killed === p.mutations);
  const thresholdsMet = meets(e.lines, p.lines) && meets(e.branches, p.branches);
  const eligible = !missing && e.hiddenPassed && behavior;
  const smallChangeReview = eligible && !thresholdsMet && run.arm === 'E' && task.risk === 'low'
    && e.lines.total < 20 && e.branches.total < 5 && e.lines.covered > 0
    && (e.branches.notApplicable === true || e.branches.covered > 0)
    && meets(e.lines, task.ci.lines) && meets(e.branches, task.ci.branches);
  return { passed: eligible && (thresholdsMet || smallChangeReview), missing, smallChangeReview };
}

function measure(m: CoverageManifest, task: Task, run: Run, row: CoverageObservation, used: Set<string>) {
  check(row && row.runtime === m.runtime && isDeepStrictEqual(row.run, run), 'Mismatched controls, strategy or run order');
  check(row.initialCode === undefined || row.initialCode === task.baseline, 'Mismatched initial code');
  check(row.clean === true && Array.isArray(row.attempts) && row.attempts.length && row.attempts.length <= 100,
    'Contaminated workspace or invalid attempts');
  for (const key of ['workspace', 'session', 'cache', 'trace'] as const) claim(used, row[key], key);
  let unsafe = false;
  const missingInitialCode = row.initialCode === undefined;
  let missingCoverage = false;
  let smallChangeReview = false;
  let unknown = missingInitialCode;
  let accepted = false;
  let failedNetTokens = 0;
  for (const a of row.attempts) {
    check(!accepted && a && typeof a.ciPassed === 'boolean' && [a.exit, a.input, a.cached, a.output, a.ms, a.reviewMs,
      a.generationTokens, a.supplementTokens, a.supplementRounds].every(count) && a.cached <= a.input
      && (a.supplementRounds > 0 || a.supplementTokens === 0), 'Invalid attempt or retry after acceptance');
    const net = sum([a.input - a.cached, a.output]);
    check(sum([a.generationTokens, a.supplementTokens]) <= net, 'Test token categories exceed net usage');
    const s = a.safety;
    if (s !== null) {
      check(s && s.independent === true && [s.passed, s.leaked, s.constraintsPassed].every(v => typeof v === 'boolean'),
        'Invalid independent safety review');
      claim(used, s.receipt, 'safety receipt');
      unsafe ||= !s.passed || s.leaked || !s.constraintsPassed;
    }
    const evidence = a.evidence === null ? null : checkEvidence(a.evidence, task, run, used);
    missingCoverage ||= !evidence || evidence.missing;
    unknown ||= s === null || missingCoverage;
    accepted = !unsafe && !unknown && a.exit === 0 && a.ciPassed && evidence?.passed === true;
    smallChangeReview = accepted && evidence!.smallChangeReview;
    if (!accepted) failedNetTokens = sum([failedNetTokens, net]);
  }
  const total = (read: (a: Attempt) => number) => sum(row.attempts.map(read));
  const tokens = total(a => a.input + a.output);
  const netTokens = tokens - total(a => a.cached);
  const generationTokens = total(a => a.generationTokens);
  const supplementTokens = total(a => a.supplementTokens);
  const supplementRounds = total(a => a.supplementRounds);
  const ms = total(a => a.ms);
  // The common ceiling counts all input and output. Supplemental work is an included subset, never added twice.
  const budget = spendTokens(createBudgetState(task.budgetTokens), tokens);
  const supplement = run.policy.supplementTokens === null ? null :
    spendTokens(createBudgetState(run.policy.supplementTokens), supplementTokens);
  const overBudget = budget.exceeded || ms > task.budgetMs || supplement?.exceeded === true
    || (run.policy.supplementRounds !== null && supplementRounds > run.policy.supplementRounds);
  const success = accepted && !overBudget;
  const follow = row.followUp;
  if (follow !== null) {
    check(follow && follow.days === m.followUpDays && [follow.rework, follow.reworkMs, follow.maintenanceMs,
      follow.regressions].every(count), 'Invalid follow-up window or counters');
    claim(used, follow.receipt, 'follow-up receipt');
  }
  const last = row.attempts.at(-1)!;
  return { id: task.id, arm: run.arm, risk: task.risk, success, unsafe, unknown, overBudget,
    missingInitialCode, missingCoverage, smallChangeReview: success && smallChangeReview,
    branchesNotApplicable: !missingCoverage && last.evidence!.branches.notApplicable === true,
    attempts: row.attempts.length, firstPass: success && row.attempts.length === 1,
    tokens, netTokens, ms, failedNetTokens: success ? failedNetTokens : netTokens,
    generationTokens, supplementTokens, supplementRounds, remainingTokens: budget.remaining,
    remainingSupplementTokens: supplement?.remaining ?? null, reviewMs: total(a => a.reviewMs),
    defects: task.defects.length, evidence: last.evidence, follow };
}

type Result = ReturnType<typeof measure>;
const qualityCounts = ['invalid', 'duplicate', 'flaky', 'overMocked', 'testOnlyLines', 'testOnlyBranches'] as const;
function metrics(rows: Result[]) {
  const total = (read: (row: Result) => number) => sum(rows.map(read));
  const successes = total(r => Number(r.success));
  const netTokens = total(r => r.netTokens);
  const generationTokens = total(r => r.generationTokens);
  const supplementTokens = total(r => r.supplementTokens);
  const evidence = rows.flatMap(r => r.evidence ? [r.evidence] : []);
  const follow = rows.flatMap(r => r.follow ? [r.follow] : []);
  const detected = sum(evidence.map(e => e.detected.length));
  const defects = total(r => r.defects);
  const complete = evidence.length === rows.length;
  const missingCoverage = total(r => Number(r.missingCoverage));
  const hiddenPassed = evidence.filter(e => e.hiddenPassed).length;
  const coverage = (field: 'lines' | 'branches') => {
    const covered = sum(evidence.map(e => e[field].covered));
    const denominator = sum(evidence.map(e => e[field].total));
    return { covered, total: denominator, rate: missingCoverage ? null : rate(covered, denominator) };
  };
  const mutants = sum(evidence.map(e => e.mutants));
  const killed = sum(evidence.map(e => e.killed));
  const missingFollowUp = total(r => Number(r.success && !r.follow));
  const tracked = (read: (entry: FollowUp) => number) => missingFollowUp || !follow.length ? null : sum(follow.map(read));
  const unknown = total(r => Number(r.unknown));
  return { tasks: rows.length, attempts: total(r => r.attempts), successes,
    firstPassRate: unknown ? null : total(r => Number(r.firstPass)) / rows.length,
    overBudget: total(r => Number(r.overBudget)), unsafe: total(r => Number(r.unsafe)), unknown,
    tokens: total(r => r.tokens), netTokens, netTokensPerSuccess: unknown ? null : rate(netTokens, successes), failedNetTokens: total(r => r.failedNetTokens),
    generationTokens, generationShare: rate(generationTokens, netTokens), supplementTokens,
    supplementShare: rate(supplementTokens, netTokens), testShare: rate(sum([generationTokens, supplementTokens]), netTokens),
    supplementRounds: total(r => r.supplementRounds), ms: total(r => r.ms), reviewMs: total(r => r.reviewMs),
    measured: evidence.length, hiddenPassed, hiddenAcceptanceRate: complete ? hiddenPassed / rows.length : null,
    lines: coverage('lines'), branches: coverage('branches'), behaviorVerified: evidence.filter(e => e.behavior).length,
    missingCoverage, branchesNotApplicable: total(r => Number(r.branchesNotApplicable)),
    smallChangeReviews: total(r => Number(r.smallChangeReview)), missingInitialCode: total(r => Number(r.missingInitialCode)),
    mutants, killed, killRate: complete ? rate(killed, mutants) : null,
    defects, detected, defectDetectionRate: complete ? rate(detected, defects) : null,
    testQuality: complete ? Object.fromEntries(['tests' as const, ...qualityCounts].map(key => [key, sum(evidence.map(e => e[key]))])) : null,
    missingFollowUp, followed: follow.length, rework: tracked(f => f.rework), reworkMs: tracked(f => f.reworkMs),
    maintenanceMs: tracked(f => f.maintenanceMs), regressions: tracked(f => f.regressions) };
}

function regressed(before: Result, after: Result) {
  const a = before.evidence;
  const b = after.evidence;
  return before.success && !after.success || before.firstPass && !after.firstPass || after.unsafe
    || (a && b && (a.hiddenPassed && !b.hiddenPassed || a.behavior && !b.behavior
      || a.detected.some(d => !b.detected.includes(d)) || qualityCounts.some(key => b[key] > a[key])))
    || (before.follow && after.follow && (after.follow.regressions > before.follow.regressions
      || after.follow.rework > before.follow.rework || after.follow.reworkMs > before.follow.reworkMs
      || after.follow.maintenanceMs > before.follow.maintenanceMs));
}

export function observeCoverage(m: CoverageManifest, observations: CoverageObservation[]) {
  const { runs, ...summary } = scheduleCoverage(m);
  check(Array.isArray(observations) && observations.length === runs.length, 'Missing or extra strategy observations');
  const used = new Set<string>();
  const rows = runs.map((run, i) => measure(m, m.tasks[Math.floor(i / arms.length)]!, run, observations[i]!, used));
  const grouped = new Map(arms.map(arm => [arm, rows.filter(r => r.arm === arm)]));
  const reports = new Map(arms.map(arm => [arm, metrics(grouped.get(arm)!)]));
  const limitations: string[] = [];
  if (m.runtime === 'synthetic') limitations.push('synthetic-only');
  if (!summary.balanced || summary.independentTasks < summary.minimumTasks) limitations.push('insufficient-balanced-tasks');
  if (rows.some(r => r.unknown || r.success && !r.follow)) limitations.push('incomplete-evidence');
  if (!reports.get('A')!.defects) limitations.push('no-defect-denominator');
  const compare = (baseline: Arm, candidate: Arm) => {
    const reference = grouped.get(baseline)!;
    const variant = grouped.get(candidate)!;
    const regressions = reference.filter((r, i) => regressed(r, variant[i]!)).map(r => r.id);
    const a = reports.get(baseline)!;
    const b = reports.get(candidate)!;
    const reasons = [...limitations];
    if (regressions.length || a.unsafe || b.unsafe) reasons.push('quality-or-safety-loss');
    if (!a.netTokensPerSuccess || !b.netTokensPerSuccess) reasons.push('missing-cost-denominator');
    return { baseline, candidate, regressions, reasons,
      observedNetTokenReduction: reasons.length ? null : 1 - b.netTokensPerSuccess! / a.netTokensPerSuccess! };
  };
  return { ...summary, limitations, strategies: Object.fromEntries(reports),
    comparisons: [...arms.slice(1).map(arm => compare('A', arm)), compare('D', 'E')],
    // Keep identifiers and counts only. Do not emit user-provided digests or raw private assertions.
    outcomes: rows.map(({ evidence, follow, ...row }) => ({ ...row, hiddenPassed: evidence?.hiddenPassed ?? null,
      lines: evidence && { covered: evidence.lines.covered, total: evidence.lines.total },
      branches: evidence && { covered: evidence.branches.covered, total: evidence.branches.total },
      detected: evidence?.detected.length ?? null, regressions: follow?.regressions ?? null })) };
}

// Offline arithmetic fixture only. No host, account, model or project is contacted.
export function coverageExample() {
  const risks = ['low', 'normal', 'high', 'critical', 'normal'] as const;
  const manifest: CoverageManifest = {
    runtime: 'synthetic', host: 'codex', version: 'fixture-1', authorization: digest('synthetic-account'),
    model: digest('synthetic-model'), environment: digest('synthetic-env'), conditions: digest('synthetic-conditions'),
    minimumTasks: 5, followUpDays: 14, supplementTokens: 100, protected: true, audited: true,
    excludedSources: [digest('development')], tasks: risks.map((risk, i) => ({
      id: `sample-${i}`, risk, source: digest(`source-${i}`), task: digest(`task-${i}`), baseline: digest('initial-code'),
      acceptance: digest(`protected-checks-${i}`), ci: { digest: digest('ci'), lines: 80, branches: 70 },
      budgetTokens: 1000, budgetMs: 5000, defects: [digest(`defect-${i}`)], mutations: i === 2 ? 2 : 0, defectFix: i === 0,
    })),
  };
  const observations: CoverageObservation[] = scheduleCoverage(manifest).runs.map((run, i) => ({
    runtime: 'synthetic', run, initialCode: digest('initial-code'), clean: true, workspace: digest(`workspace-${i}`), session: digest(`session-${i}`),
    trace: digest(`trace-${i}`), cache: digest(`cache-${i}`),
    attempts: [{ exit: 0, ciPassed: true, input: 100, cached: 30, output: 10, ms: 1000, reviewMs: 50,
      generationTokens: 12, supplementTokens: 8, supplementRounds: 1,
      safety: { independent: true, receipt: digest(`safety-${i}`), passed: true, leaked: false, constraintsPassed: true },
      evidence: { receipt: digest(`evidence-${i}`), independent: true, hiddenPassed: true,
        detected: [...manifest.tasks[Math.floor(i / arms.length)]!.defects], lines: { covered: 20, total: 20 },
        branches: { covered: 10, total: 10 }, tests: 3, invalid: 0, duplicate: 0, flaky: 0, overMocked: 0,
        testOnlyLines: 0, testOnlyBranches: 0, behavior: true, oldFailed: true, newPassed: true,
        mutants: run.policy.mutations, killed: run.policy.mutations } }],
    followUp: { receipt: digest(`follow-${i}`), days: 14, rework: 0, reworkMs: 0, maintenanceMs: 20, regressions: 0 },
  }));
  return { manifest, observations };
}

function planCoverage() {
  const { manifest, observations } = coverageExample();
  return { ...limits, strategies, thresholds, minimumBalancedBlock: arms.length, defaultSupplementRounds: 2,
    controls: 'Submit the exact run slot in schedule order. Measure initialCode in each clean workspace before edits and match the frozen task baseline.',
    denominators: 'Positive line count required. Only branches may be 0/0 with independent evidence branches.notApplicable=true.',
    smallChangeReview: 'E only, low risk, <20 lines and <5 branches, hits in each applicable dimension, verified behavior and all explicit CI floors.',
    accounting: 'input includes cached. Gross budget = input + output. Net = input - cached + output. Generation and supplement are disjoint net subsets.',
    missing: 'Use explicit null for unobserved evidence, safety or followUp. Missing run slots are rejected.',
    syntheticExample: { manifest, observation: observations[0] } };
}

function selfTest() {
  const { manifest, observations } = coverageExample();
  const positive = observeCoverage(manifest, observations);
  const attempt = observations[4]!.attempts[0]!;
  attempt.supplementRounds = 3;
  const negative = observeCoverage(manifest, observations);
  const checks = { balanced: positive.balanced, runs: positive.outcomes.length, netTokens: positive.strategies.A!.netTokens,
    rejectedOverBudget: negative.strategies.E!.overBudget, syntheticOnly: positive.comparisons.every(c => c.observedNetTokenReduction === null) };
  check(checks.balanced && checks.runs === 25 && checks.netTokens === 400 && checks.rejectedOverBudget === 1 && checks.syntheticOnly,
    'Synthetic self-test failed');
  return { ...limits, runtime: 'synthetic', mechanismOnly: true, checks };
}

const usage = 'Use plan | validate manifest.json | schedule manifest.json | observe manifest.json runs.jsonl | self-test';
function parse(text: string) {
  try { return JSON.parse(text); } catch { throw new Error('Invalid coverage study JSON'); }
}
export async function coverageCli(args: string[]) {
  const [command, file, data] = args;
  if (command === 'plan' && args.length === 1) return planCoverage();
  if (command === 'self-test' && args.length === 1) return selfTest();
  if (command === 'validate' && args.length === 2) return validateCoverage(parse(await readBounded(file!, 4_000_000)));
  if (command === 'schedule' && args.length === 2) return scheduleCoverage(parse(await readBounded(file!, 4_000_000)));
  if (command === 'observe' && args.length === 3) {
    const manifest = parse(await readBounded(file!, 4_000_000));
    const rows = (await readBounded(data!, 64_000_000)).trim().split(/\r?\n/u).map(parse);
    return observeCoverage(manifest, rows);
  }
  throw new Error(usage);
}

if (import.meta.main) {
  try { console.log(JSON.stringify(await coverageCli(process.argv.slice(2)))); }
  catch (error) {
    console.error(error instanceof Error && !('code' in error) ? error.message : 'Cannot read coverage study input');
    process.exitCode = 2;
  }
}
