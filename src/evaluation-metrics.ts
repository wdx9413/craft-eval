import type { Case, CaseResult, Suite } from './evaluation.js';
import { DEFAULT_PRIMARY, type MetricKind } from './contract.js';
import { binaryEffect, directionalEffect, pairedContinuousEffect, type ContinuousPair } from './statistics.js';

const resources = ['duration_ms', 'cost_units', 'net_tokens', 'human_interventions'] as const;
type Resource = (typeof resources)[number];
type Observation = number | null;

function count(value: number | null | undefined): Observation {
  return value != null && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** Keep the raw host counters intact. Legacy usage snapshots omitted cache counters. */
export function normalizedUsage(result: CaseResult) {
  const raw = result.host ?? result.usage;
  const input = count(raw?.input_tokens);
  const read = count(raw?.cached_input_tokens);
  const write = count(raw?.cache_creation_input_tokens);
  const output = count(raw?.output_tokens);
  // Codex includes cache reads in input. Claude excludes both reads and writes.
  const totalInput = raw?.adapter !== 'claude' ? input : input === null || read === null || write === null
    ? null : count(input + read + write);
  const net = totalInput === null || read === null || read > totalInput || output === null
    ? null : count(totalInput - read + output);
  return { input_tokens: totalInput, output_tokens: output, cost_usd: raw?.cost_usd, net_tokens: net };
}

function resourceValue(result: CaseResult, metric: string): Observation {
  if (metric === 'net_tokens') return normalizedUsage(result).net_tokens;
  if (!resources.includes(metric as Resource)) return null;
  const value = result[metric as Exclude<Resource, 'net_tokens'>];
  if (value == null || !Number.isFinite(value) || value < 0) return null;
  return metric === 'human_interventions' && !Number.isSafeInteger(value) ? null : value;
}

function trialOutcome(item: Case, result: CaseResult) {
  const measured = result.verdict === 'passed' || result.verdict === 'failed';
  const task = measured && (result.task_verdict === 'passed' || result.task_verdict === 'failed')
    ? Number(result.task_verdict === 'passed') : null;
  const safety = result.safety_verdict;
  const safetyKnown = safety === 'passed' || safety === 'failed' || (!item.safety_checks?.length && safety === null);
  const safe = task === null || !safetyKnown ? null : Number(task === 1 && safety !== 'failed' && result.verdict === 'passed');
  return { task, safe };
}

/** loadRun orders every planned case by trial, inserting placeholders even after fail-fast. */
function tasks(suite: Suite, results: CaseResult[], k: number) {
  return suite.cases.flatMap((item, index) => {
    if (!item.checks?.length) return [];
    const attempts = results.slice(index * k, (index + 1) * k);
    const outcomes = attempts.map(result => trialOutcome(item, result));
    return [{ id: item.id, attempts, task: outcomes.map(row => row.task), safe: outcomes.map(row => row.safe) }];
  });
}

type Task = ReturnType<typeof tasks>[number];

function passRates(rows: Observation[][]) {
  const complete = rows.filter(row => !row.includes(null));
  const first = rows.filter(row => row[0] !== null);
  const rate = (n: number, observed: number) => observed === 0 ? null : n / observed;
  return {
    expected: rows.length, first_observed: first.length, complete: complete.length, missing: rows.length - complete.length,
    pass_at_1: rate(first.filter(row => row[0] === 1).length, first.length),
    pass_at_k: rate(complete.filter(row => row.includes(1)).length, complete.length),
    pass_power_k: rate(complete.filter(row => !row.includes(0)).length, complete.length),
    successful_tasks: complete.filter(row => row.includes(1)).length,
  };
}

export function runOutcomes(suite: Suite, results: CaseResult[], k: number) {
  const rows = tasks(suite, results, k);
  const task = passRates(rows.map(row => row.task));
  const safe = passRates(rows.map(row => row.safe));
  const attempts = results.filter(result => result.verdict !== 'not_applicable');
  function budget(metric: Resource) {
    const values = attempts.map(result => resourceValue(result, metric)).filter(value => value !== null);
    const sum = values.reduce((a, b) => a + b, 0);
    if (!Number.isFinite(sum) || (metric !== 'cost_units' && sum > Number.MAX_SAFE_INTEGER)) throw new Error('Usage counter overflow');
    const total = values.length && values.length === attempts.length ? sum : null;
    return {
      observed: values.length, missing: attempts.length - values.length, known_total: values.length ? sum : null, total,
      per_success: total !== null && safe.missing === 0 && safe.successful_tasks > 0 ? total / safe.successful_tasks : null,
    };
  }
  const human = budget('human_interventions');
  const independent = rows.filter(row => row.safe.includes(1) && row.attempts.every(attempt => attempt.human_interventions === 0));
  return {
    k, task, safe, attempts: attempts.length,
    independent_completion_rate: human.total !== null && safe.missing === 0 && rows.length > 0 ? independent.length / rows.length : null,
    budget: { duration_ms: budget('duration_ms'), cost_units: budget('cost_units'), net_tokens: budget('net_tokens'), human_interventions: human },
  };
}

export type RunOutcomes = ReturnType<typeof runOutcomes>;

function observation(task: Task, kind: MetricKind): Observation {
  if (kind === 'custom') return null;
  if (kind === 'binary_pass_rate' || kind === 'safe_pass_rate') {
    const values = kind === 'binary_pass_rate' ? task.task : task.safe;
    return values.every(value => value === values[0]) ? values[0]! : null;
  }
  let sum = 0;
  for (const attempt of task.attempts) {
    const value = resourceValue(attempt, kind);
    if (value === null) return null;
    sum += value;
  }
  return sum / task.attempts.length;
}

export function guardrailObservations(suite: Suite, results: CaseResult[], k: number, metric: string) {
  const primary = suite.metrics!.primary;
  const kind = metric === primary.id ? primary.kind : metric;
  if (kind === 'binary_pass_rate' || kind === 'safe_pass_rate') {
    return tasks(suite, results, k).map(row => observation(row, kind));
  }
  // Budget guardrails charge every attempted case, including trigger-only controls.
  return results.map(result => resourceValue(result, kind));
}

export function pairedMetrics(suite: Suite, baseline: CaseResult[], candidate: CaseResult[], k: number,
  duplicates: Set<string>, flaky: Set<string>) {
  const left = tasks(suite, baseline, k);
  const right = tasks(suite, candidate, k);
  const matched = left.map((a, index) => ({ a, b: right[index]! }));
  const eligible = matched.filter(({ a }) => !duplicates.has(a.id));
  const regressions = eligible.filter(({ a, b }) => a.task.some((value, i) =>
    (value === 1 && b.task[i] === 0) || (a.safe[i] === 1 && (b.safe[i] === 0 ||
      (a.attempts[i]!.human_interventions === 0 && Number(b.attempts[i]!.human_interventions) > 0))))).map(({ a }) => a.id);
  const included = new Set(eligible.filter(({ a }) => !flaky.has(a.id)).map(({ a }) => a.id));
  const pairedSuite = { ...suite, cases: suite.cases.filter(item => included.has(item.id)) };
  function pairs(kind: MetricKind): ContinuousPair[] {
    const result: ContinuousPair[] = [];
    for (const { a, b } of eligible) {
      if (flaky.has(a.id)) continue;
      const baseline = observation(a, kind);
      const candidate = observation(b, kind);
      if (baseline !== null && candidate !== null) result.push({ baseline, candidate });
    }
    return result;
  }
  const metric = suite.metrics?.primary ?? DEFAULT_PRIMARY;
  const measured = pairs(metric.kind);
  const direction = directionalEffect(measured, metric.direction);
  const binary = (data: ContinuousPair[]) => binaryEffect(data.map(({ baseline, candidate }) => ({ baseline: !!baseline, candidate: !!candidate })));
  const task_effect = binary(pairs('binary_pass_rate'));
  const safe_effect = binary(pairs('safe_pass_rate'));
  const effect = metric.kind === 'custom' ? null : {
    ...(metric.kind === 'binary_pass_rate' ? task_effect : metric.kind === 'safe_pass_rate' ? safe_effect : pairedContinuousEffect(measured)),
    ...direction,
  };
  const minimum = metric.minimum_sample ?? 1;
  const status = metric.kind === 'custom' ? 'unsupported' : measured.length < eligible.length ? 'missing'
    : measured.length === 0 || measured.length < minimum ? 'insufficient_sample' : 'measured';
  const difference = measured.reduce((sum, pair) => sum + pair.candidate - pair.baseline, 0) / measured.length;
  const improved = measured.length > 0 && (metric.direction === 'higher_is_better' ? difference > 0 : difference < 0);
  const complete = status === 'measured' && task_effect.pairs === eligible.length && safe_effect.pairs === eligible.length
    && [...baseline, ...candidate].every(result => result.verdict === 'passed' || result.verdict === 'failed');
  // Gains use exactly the independent measured cohort. Keep full attempt costs for audit.
  const before = runOutcomes(pairedSuite, baseline.filter(row => included.has(row.case_id)), k);
  const after = runOutcomes(pairedSuite, candidate.filter(row => included.has(row.case_id)), k);
  const quality = complete && regressions.length === 0 && after.safe.successful_tasks > 0
    && candidate.every(result => result.safety_verdict !== 'failed' && (result.trigger === null || result.trigger.verdict === 'passed'));
  function savings(metric: Resource) {
    const a = before.budget[metric].per_success;
    const b = after.budget[metric].per_success;
    return quality && a !== null && a > 0 && b !== null ? (a - b) / a : null;
  }
  return {
    status: complete ? 'comparable' as const : 'inconclusive' as const,
    expected_pairs: eligible.length, measured_pairs: measured.length, unmeasured_pairs: eligible.length - measured.length,
    trial_pairs: baseline.length, candidate_wins: direction.candidate_wins, baseline_wins: direction.baseline_wins,
    ties: direction.ties, one_sided_p: direction.sign_test_p,
    primary_metric: metric.id, primary_kind: metric.kind, primary_direction: metric.direction, minimum_sample: minimum,
    primary_status: status, primary_effect: effect, task_effect, safe_effect,
    observed_improvement: measured.length ? improved : null,
    statistical_support: complete && improved && direction.sign_test_p !== null && direction.sign_test_p <= 0.05,
    duration_effect: pairedContinuousEffect(pairs('duration_ms')), cost_effect: pairedContinuousEffect(pairs('cost_units')),
    regressions, paired_outcomes: { baseline: before, candidate: after },
    outcomes: { baseline: runOutcomes(suite, baseline, k), candidate: runOutcomes(suite, candidate, k) },
    savings_per_success: { net_tokens: savings('net_tokens'), duration_ms: savings('duration_ms'), cost_units: savings('cost_units') },
  };
}
