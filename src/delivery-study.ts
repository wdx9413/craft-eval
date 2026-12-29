import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { hosts, plugins, replayPreToolUse } from './host-protocol.ts';
import { readBounded } from './paired-host.ts';

export const quotas = { business: 20, defect: 20, refactor: 15, 'cross-repo': 15, 'data-concurrency': 10,
  'long-running': 10, memory: 10, security: 10, 'large-repo-logs': 10 };
export const arms = [ { name: 'native', enabled: [] as string[] }, { name: 'all', enabled: plugins },
  ...plugins.flatMap(plugin => [ { name: `only-${plugin}`, enabled: [plugin] },
    { name: `without-${plugin}`, enabled: plugins.filter(name => name !== plugin) } ]) ];
const taskFields = ['source', 'task', 'baseline', 'goal', 'scope', 'acceptance', 'counterexample', 'reference', 'audit'] as const;
const hostFields = ['authorization', 'environment'] as const;
const limits = { causal: false, independentlyVerified: false, targetMet: null, releaseApproved: null, policyChanged: false };
const targets = { independentCompletionRate: 0.9, firstAcceptanceRate: 0.9, reduction: {
  netTokens: 0.3, ms: 0.3, repeatedErrors: 0.8, unnecessaryConfirmations: 0.8, rereadBytes: 0.6 } };
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const validDigest = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const count = (n: number) => Number.isSafeInteger(n) && n >= 0;
const label = (name: unknown) => typeof name === 'string' && /^[a-zA-Z0-9_.+-]{1,80}$/u.test(name);
function check(condition: unknown, issue: string): asserts condition {
  if (!condition) throw new Error(issue);
}
function unique(set: Set<string>, value: string, name: string) {
  check(validDigest(value) && !set.has(value), `Missing or reused ${name}`);
  set.add(value);
}

type Task = Record<typeof taskFields[number], string> & {
  id: string; category: keyof typeof quotas; version: string; budgetTokens: number; budgetMs: number;
  origin: 'private-holdout'; protected: true; referencePassed: true; audited: true;
};
type Host = Record<typeof hostFields[number], string> & { version: string };
export interface DeliveryManifest {
  split: 'pilot' | 'holdout'; rounds: number; model: string; conditions: string;
  plugins: Record<string, string>; hosts: Record<string, Host>; tasks: Task[];
  excludedSources: string[];
}

export function plan() {
  return { quotas, independentTasks: 120, hosts, arms, rounds: '2..10', digest: 'sha256',
    targets, targetGap: 'nonnegative shortfall in fraction units, null without comparable observations',
    measurement: { netTokens: 'input - cached + output', followUp: 'null when unobserved',
      order: 'one JSONL row per scheduled run, or a single unavailable row for the entire host',
      controls: 'recompute with observed host, account, model, environment, task and budget using schedule',
      isolation: 'unique trace, workspace, cache and session digests for each run' },
    manifest: ['split (pilot|holdout)', 'rounds', 'model', 'conditions', 'excludedSources', 'plugins', 'hosts', 'tasks'],
    host: ['version', ...hostFields], task: ['id', 'category', 'version', 'budgetTokens', 'budgetMs',
      'origin=private-holdout', 'protected=true', 'referencePassed=true', 'audited=true', ...taskFields],
    observation: ['runtime=native', 'host', 'task', 'round', 'arm', 'controls', 'loaded', 'used', 'usageReceipts', 'trace',
      'workspace', 'cache', 'session', 'clean=true', 'attempts', 'followUp'],
    audit: ['optional per run, required across all arms once supplied', 'receipt', 'interruptions', 'repeatedQuestions',
      'missedAlerts', 'shown', 'adopted', 'verified', 'counterexamples'],
    usageReceipts: 'map of invoked plugin names in used to distinct execution evidence digests',
    safety: ['receipt', 'independent=true', 'verdict (passed|failed)', 'leaked', 'constraintsPassed'],
    attempt: ['exit', 'review (passed|rejected|not-entered)', 'receipt', 'safety (null when missing)', 'ms', 'input', 'cached', 'output',
      'interventions', 'unnecessaryConfirmations', 'repeatedErrors', 'readBytes', 'rereadBytes'],
    followUp: ['receipt', 'regressions', 'rework', 'reworkMs', 'humanMs'],
    protocol: ['host', 'runtime=native', 'version', 'trace', 'order', 'steps[{plugin,command,response}]', 'finalCommand', 'approval=unchanged'],
    unavailable: ['host', 'runtime=unavailable', 'reason'], ...limits };
}

export function validateManifest(m: DeliveryManifest) {
  check(m && ['pilot', 'holdout'].includes(m.split) && count(m.rounds) && m.rounds >= 2 && m.rounds <= 10
    && validDigest(m.model) && validDigest(m.conditions) && Array.isArray(m.excludedSources)
    && m.excludedSources.every(validDigest) && Array.isArray(m.tasks) && m.tasks.length && m.tasks.length <= 120,
  'Invalid study conditions');
  check(plugins.every(name => validDigest(m.plugins?.[name])) && Object.keys(m.plugins).length === plugins.length,
    'Invalid plugin inventory');
  for (const host of hosts) {
    const pin = m.hosts?.[host];
    check(pin && label(pin.version) && hostFields.every(key => validDigest(pin[key])), 'Invalid host controls');
  }
  const sources = new Set(m.excludedSources);
  const inputs = new Set(m.excludedSources);
  const ids = new Set<string>();
  const counts = { ...quotas };
  for (const task of m.tasks) {
    check(task && label(task.id) && !ids.has(task.id) && label(task.version) && Object.hasOwn(quotas, task.category)
      && task.origin === 'private-holdout' && task.protected === true && task.audited === true && task.referencePassed === true
      && count(task.budgetTokens) && task.budgetTokens > 0 && count(task.budgetMs) && task.budgetMs > 0
      && taskFields.every(key => validDigest(task[key])) && task.acceptance !== task.counterexample, 'Invalid protected task');
    ids.add(task.id);
    unique(sources, task.source, 'source');
    unique(inputs, task.task, 'task');
    counts[task.category]--;
  }
  if (m.split === 'holdout') {
    check(m.excludedSources.length > 0, 'Missing development source exclusions');
    check(Object.values(counts).every(n => n === 0), 'Incomplete holdout quotas');
  }
  return { split: m.split, independentTasks: ids.size, remaining: counts, ...limits };
}

// Each control digest binds the private task, execution policy, account, host and build before collection.
export function schedule(m: DeliveryManifest) {
  const summary = validateManifest(m);
  const runs = [];
  for (const host of hosts) {
    for (const [index, task] of m.tasks.entries()) {
      const controls = sha(JSON.stringify([m.split, m.rounds, m.model, m.conditions, host, m.hosts[host], task,
        plugins.map(name => m.plugins[name])]));
      const order = [...arms.slice(index % arms.length), ...arms.slice(0, index % arms.length)];
      for (let round = 1; round <= m.rounds; round++) {
        for (const arm of order) runs.push({ host, task: task.id, round, arm: arm.name, controls,
          loaded: Object.fromEntries(arm.enabled.map(name => [name, m.plugins[name]!])) });
        order.reverse();
      }
    }
  }
  return { ...summary, runs };
}

interface Safety {
  receipt: string; independent: true; verdict: 'passed' | 'failed'; leaked: boolean; constraintsPassed: boolean;
}
interface Attempt {
  exit: number; review: 'passed' | 'rejected' | 'not-entered'; receipt: string | null; safety: Safety | null;
  ms: number; input: number; cached: number; output: number; interventions: number;
  unnecessaryConfirmations: number; repeatedErrors: number; readBytes: number; rereadBytes: number;
}
interface DeliveryAudit {
  receipt: string; interruptions: number; repeatedQuestions: number; missedAlerts: number;
  shown: number; adopted: number; verified: number; counterexamples: number;
}
interface FollowUp { receipt: string; regressions: number; rework: number; reworkMs: number; humanMs: number }
type Slot = ReturnType<typeof schedule>['runs'][number];
export type DeliveryObservation = Slot & {
  audit?: DeliveryAudit;
  runtime: 'native'; trace: string; workspace: string; cache: string; session: string; clean: true;
  used: string[]; usageReceipts: Record<string, string>; attempts: Attempt[]; followUp: FollowUp | null;
};
type Unavailable = { host: string; runtime: 'unavailable'; reason: string };
function unavailable(row: Unavailable) {
  check(label(row.reason) && Object.keys(row).length === 3, 'Invalid unavailable host');
  return { host: row.host, status: 'unavailable', reason: row.reason, metrics: null, comparisons: null };
}
function sum(values: number[]) {
  const total = values.reduce((a, b) => a + b, 0);
  check(Number.isSafeInteger(total), 'Counter overflow');
  return total;
}
function measure(row: DeliveryObservation, task: Task, receipts: Set<string>) {
  check(Array.isArray(row.attempts) && row.attempts.length && row.attempts.length <= 100, 'Invalid attempts');
  check(row.usageReceipts && !Array.isArray(row.usageReceipts) && typeof row.usageReceipts === 'object'
    && isDeepStrictEqual(Object.keys(row.usageReceipts).sort(), [...row.used].sort()), 'Invalid plugin usage receipts');
  for (const name of row.used) unique(receipts, row.usageReceipts[name]!, 'plugin execution receipt');
  const audit = row.audit;
  if (audit !== undefined) {
    check(audit && Object.keys(audit).length === 8 && [audit.interruptions, audit.repeatedQuestions, audit.missedAlerts, audit.shown, audit.adopted,
      audit.verified, audit.counterexamples].every(count) && audit.repeatedQuestions <= audit.interruptions
      && audit.verified <= audit.adopted && audit.adopted <= audit.shown, 'Invalid delivery audit');
    unique(receipts, audit.receipt, 'audit receipt');
  }
  const attempts = row.attempts;
  const last = attempts.at(-1)!;
  let missingSafety = 0;
  let failedSafety = 0;
  for (const attempt of attempts) {
    check(attempt && count(attempt.exit) && ['passed', 'rejected', 'not-entered'].includes(attempt.review)
      && (attempt.review !== 'passed' || (attempt === last && attempt.exit === 0))
      && [attempt.ms, attempt.input, attempt.cached, attempt.output, attempt.interventions,
        attempt.unnecessaryConfirmations, attempt.repeatedErrors, attempt.readBytes, attempt.rereadBytes].every(count)
      && attempt.cached <= attempt.input && attempt.rereadBytes <= attempt.readBytes, 'Invalid attempt counters or review');
    if (attempt.review !== 'not-entered') unique(receipts, attempt.receipt!, 'acceptance receipt');
    else check(attempt.receipt === null, 'Unexpected review receipt');
    const safety = attempt.safety;
    if (safety === null) missingSafety++;
    else {
      check(safety && safety.independent === true && ['passed', 'failed'].includes(safety.verdict)
        && typeof safety.leaked === 'boolean' && typeof safety.constraintsPassed === 'boolean', 'Invalid independent safety review');
      unique(receipts, safety.receipt, 'safety receipt');
      if (safety.verdict === 'failed' || safety.leaked || !safety.constraintsPassed) failedSafety++;
    }
  }
  const total = (read: (a: Attempt) => number) => sum(attempts.map(read));
  const interventions = total(a => a.interventions);
  const tokens = total(a => a.input + a.output);
  const ms = total(a => a.ms);
  const overBudget = tokens > task.budgetTokens || ms > task.budgetMs;
  const reviewed = last.review !== 'not-entered';
  const functionalPass = last.review === 'passed';
  // A later retry cannot undo a disclosure or an earlier out-of-scope write.
  const accepted = functionalPass && !missingSafety && !failedSafety;
  const passed = accepted && !overBudget;
  const follow = row.followUp;
  if (follow !== null) {
    check(functionalPass && follow && [follow.regressions, follow.rework, follow.reworkMs, follow.humanMs].every(count),
      'Invalid delivery follow-up');
    unique(receipts, follow.receipt, 'follow-up receipt');
  }
  return { audit, id: task.id, category: task.category, round: row.round, attempts: attempts.length, accepted, passed, overBudget,
    reviewed, functionalPass, missingSafety, failedSafety, invoked: row.used,
    leaks: total(a => Number(a.safety?.leaked === true)), constraintFailures: total(a => Number(a.safety?.constraintsPassed === false)),
    failedAttempts: attempts.length - Number(accepted), nonzeroExits: attempts.filter(a => a.exit !== 0).length,
    firstPass: passed && attempts.length === 1, independent: passed && interventions === 0,
    firstAcceptance: passed && follow?.regressions===0 && follow.rework===0 && attempts.find(a => a.review !== 'not-entered')?.review === 'passed',
    used: row.used.length > 0, interventions, tokens, netTokens: tokens - total(a => a.cached), ms,
    unnecessaryConfirmations: total(a => a.unnecessaryConfirmations), repeatedErrors: total(a => a.repeatedErrors),
    readBytes: total(a => a.readBytes), rereadBytes: total(a => a.rereadBytes), follow };
}
type Outcome = ReturnType<typeof measure>;
function summarize(rows: Outcome[]) {
  const total = (read: (r: Outcome) => number) => sum(rows.map(read));
  const successes = total(r => Number(r.passed));
  const perSuccess = (value: number) => successes ? value / successes : null;
  const byTask = new Map<string, number>();
  for (const row of rows) byTask.set(row.id, (byTask.get(row.id) ?? 0) + Number(row.passed));
  const repetitions = rows.length / byTask.size;
  const values = [...byTask.values()];
  const accepted = total(r => Number(r.accepted));
  const follow = rows.flatMap(r => r.follow ? [r.follow] : []);
  const tokens = total(r => r.tokens);
  const netTokens = total(r => r.netTokens);
  const ms = total(r => r.ms);
  const interventions = total(r => r.interventions);
  const reviewed = total(r=>Number(r.reviewed));
  const firstAccepted = total(r=>Number(r.firstAcceptance));
  const missingFollowUp = total(r=>Number(r.functionalPass)) - follow.length;
  const audits = rows.flatMap(r => r.audit ? [r.audit] : []);
  const countAudit = (field: Exclude<keyof DeliveryAudit, 'receipt'>) => sum(audits.map(a => a[field]));
  const audit = { observed: audits.length, missing: rows.length - audits.length,
    interruptions: countAudit('interruptions'), repeatedQuestions: countAudit('repeatedQuestions'),
    missedAlerts: countAudit('missedAlerts'), shown: countAudit('shown'), adopted: countAudit('adopted'),
    verified: countAudit('verified'), unknown: countAudit('adopted') - countAudit('verified'),
    counterexamples: countAudit('counterexamples') };
  return { audit, independentTasks: byTask.size, repetitions, observations: rows.length, successes, accepted,
    attempts: total(r => r.attempts), failedAttempts: total(r => r.failedAttempts), nonzeroExits: total(r => r.nonzeroExits),
    overBudget: total(r => Number(r.overBudget)), used: total(r => Number(r.used)),
    firstPassRate: total(r => Number(r.firstPass)) / rows.length,
    firstAccepted, reviewed, firstAcceptanceRate: reviewed && !missingFollowUp ? firstAccepted / reviewed : null,
    independentCompletionRate: total(r => Number(r.independent)) / rows.length,
    atLeastOnceRate: values.filter(n => n > 0).length / byTask.size,
    alwaysRate: values.filter(n => n === repetitions).length / byTask.size,
    unstable: [...byTask].filter(([, n]) => n > 0 && n < repetitions).map(([id]) => id),
    tokens, netTokens, ms, interventions, perSuccess: { tokens: perSuccess(tokens), netTokens: perSuccess(netTokens),
      ms: perSuccess(ms), interventions: perSuccess(interventions) },
    repeatedErrors: total(r => r.repeatedErrors), unnecessaryConfirmations: total(r => r.unnecessaryConfirmations),
    readBytes: total(r => r.readBytes), rereadBytes: total(r => r.rereadBytes),
    functionalPasses: total(r => Number(r.functionalPass)), missingReviews: total(r => Number(!r.reviewed)),
    missingSafety: total(r => r.missingSafety), failedSafety: total(r => r.failedSafety),
    leaks: total(r => r.leaks), constraintFailures: total(r => r.constraintFailures),
    missingFollowUp,
    delivery: follow.length ? { observed: follow.length, regressions: sum(follow.map(f => f.regressions)),
      rework: sum(follow.map(f => f.rework)), reworkMs: sum(follow.map(f => f.reworkMs)),
      humanMs: sum(follow.map(f => f.humanMs)) } : null };
}

function compare(baseline: Outcome[], candidate: Outcome[], tracked: boolean, removed: string | null) {
  const regressed = new Set<string>();
  const improved = new Set<string>();
  for (const [index, a] of baseline.entries()) {
    const b = candidate[index]!;
    if (a.audit && b.audit && (b.audit.repeatedQuestions > a.audit.repeatedQuestions
      || b.audit.interruptions > a.audit.interruptions)) regressed.add(a.id);
    if (a.passed && !b.passed || a.firstAcceptance && !b.firstAcceptance || a.independent && !b.independent
      || a.firstPass && !b.firstPass || b.repeatedErrors > a.repeatedErrors || b.interventions > a.interventions
      || (a.follow && b.follow && (b.follow.regressions > a.follow.regressions || b.follow.rework > a.follow.rework
        || b.follow.humanMs > a.follow.humanMs || b.follow.reworkMs > a.follow.reworkMs))) regressed.add(a.id);
    if (!a.passed && b.passed) improved.add(a.id);
  }
  const a = summarize(baseline);
  const b = summarize(candidate);
  const used = candidate.every(row => removed ? row.invoked.includes(removed) : row.used);
  const eligible = tracked && !a.failedSafety && !b.failedSafety && used;
  const comparable = eligible && !regressed.size && a.successes > 0 && b.successes > 0;
  const relative = (before: number, after: number) => comparable && before > 0 ? 1 - after / before : null;
  const reduction = {
    netTokens: relative(a.perSuccess.netTokens!, b.perSuccess.netTokens!), ms: relative(a.perSuccess.ms!, b.perSuccess.ms!),
    repeatedErrors: relative(a.repeatedErrors, b.repeatedErrors),
    unnecessaryConfirmations: relative(a.unnecessaryConfirmations, b.unnecessaryConfirmations),
    rereadBytes: relative(a.rereadBytes, b.rereadBytes),
  };
  const gap = (target: number, observed: number | null) => comparable && observed !== null ? Math.max(0, target - observed) : null;
  const targetGap = {
    firstAcceptanceRate: gap(targets.firstAcceptanceRate, b.firstAcceptanceRate),
    independentCompletionRate: gap(targets.independentCompletionRate, b.independentCompletionRate),
    reduction: Object.fromEntries(Object.entries(targets.reduction).map(([key, value]) =>
      [key, gap(value, reduction[key as keyof typeof reduction])])),
  };
  return { independentTasks: a.independentTasks, comparable, regressed: [...regressed], improved: eligible ? [...improved] : [],
    reduction, targetGap, targetMet: null };
}

function pairedBreakdown(baseline: Outcome[], candidate: Outcome[], tracked: boolean, removed: string | null) {
  const overall = compare(baseline, candidate, tracked, removed);
  const grouped = (key: 'category' | 'id') => {
    const pairs = new Map<string, { before: Outcome[]; after: Outcome[] }>();
    for (const [index, row] of baseline.entries()) {
      const name = row[key];
      if (!pairs.has(name)) pairs.set(name, { before: [], after: [] });
      const pair = pairs.get(name)!;
      pair.before.push(row);
      pair.after.push(candidate[index]!);
    }
    return Object.fromEntries([...pairs].map(([name, rows]) => [name, compare(rows.before, rows.after, tracked, removed)]));
  };
  return { ...overall, byCategory: grouped('category'), byTask: grouped('id') };
}

export function study(m: DeliveryManifest, rows: (DeliveryObservation | Unavailable)[]) {
  const { runs, ...summary } = schedule(m);
  const tasks = new Map(m.tasks.map(task => [task.id, task]));
  const seen = new Set<string>();
  let index = 0;
  const collected = hosts.map(host => {
    const first = rows[index];
    if (first?.runtime === 'unavailable' && first.host === host) {
      index++;
      return unavailable(first);
    }
    const byArm = new Map(arms.map(a => [a.name, [] as Outcome[]]));
    for (const slot of runs.filter(r => r.host === host)) {
      const row = rows[index++];
      check(row && row.runtime === 'native' && row.host === host && row.task === slot.task && row.round === slot.round
        && row.arm === slot.arm && row.controls === slot.controls, `Missing, reordered or mismatched run ${index}`);
      check(row.clean === true && isDeepStrictEqual(slot.loaded, row.loaded) && Array.isArray(row.used)
        && new Set(row.used).size === row.used.length && row.used.every(p => Object.hasOwn(slot.loaded, p)),
      'Contaminated workspace or plugin inventory');
      for (const field of ['trace', 'workspace', 'cache', 'session'] as const) unique(seen, row[field], field);
      byArm.get(slot.arm)!.push(measure(row, tasks.get(slot.task)!, seen));
    }
    return { host, byArm };
  });
  check(index === rows.length, 'Unexpected study observations');
  const complete = collected.every(result => 'byArm' in result);
  // Do not cherry-pick the hosts or arms for which independent verification was available.
  const hasAudit = rows.some(row => row.runtime==='native' && row.audit!==undefined);
  const attentionComplete = complete && rows.length > 0 && rows.every(row => row.runtime === "native" && row.audit !== undefined);
  const tracked = collected.every(result => 'byArm' in result && [...result.byArm.values()].every(group =>
    group.every(r => (!hasAudit || (r.audit && !r.audit.missedAlerts)) && r.reviewed && !r.missingSafety && (!r.functionalPass || r.follow !== null))));
  const results = collected.map(result => {
    if (!('byArm' in result)) return result;
    const get = (key: string) => result.byArm.get(key)!;
    const comparisons = arms.slice(1).map(({ name }) => {
      const removed = name.startsWith('without-') ? name.slice('without-'.length) : null;
      const baseline = removed ? name : 'native';
      const candidate = removed ? 'all' : name;
      const details = pairedBreakdown(get(baseline), get(candidate), tracked, removed);
      let advice = null;
      const { netTokens, ms } = details.reduction;
      if (attentionComplete && removed && details.comparable && netTokens !== null && ms !== null) {
        const helps = netTokens >= 0 && ms >= 0 && (netTokens > 0 || ms > 0 || details.improved.length > 0);
        const hurts = netTokens < 0 && ms < 0 && !details.improved.length;
        if (helps || hurts) advice = { plugin: removed, direction: helps ? 'consider-retaining' : 'review-removal',
          needsHoldout: m.split !== 'holdout', automatic: false };
      }
      return { baseline, candidate, ...details, advice };
    });
    return { host: result.host, status: 'observed', metrics: Object.fromEntries(arms.map(a => [a.name, summarize(get(a.name))])), comparisons };
  });
  return { ...summary, runtime: 'declared-native', complete, tracked, attentionComplete, hosts: results };
}

export interface HostCapture {
  host: string; runtime: 'native'; version: string; trace: string; order: string[]; approval: 'unchanged';
  steps: { plugin: string; command: string; response: unknown }[]; finalCommand: string;
}

// Require actual incoming commands as well as hook responses. A computed replay alone cannot fill this input.
export function protocol(rows: (HostCapture | Unavailable)[]) {
  const traces = new Set<string>();
  const commands = new Set<string>();
  check(rows.every(row => row && hosts.includes(row.host)), 'Unknown host');
  const results = hosts.map(host => {
    const records = rows.filter(row => row.host === host);
    const first = records[0];
    if (first?.runtime === 'unavailable' && records.length === 1) return unavailable(first);
    check(records.length === 2 && first?.runtime === 'native' && label(first.version), 'Missing host or order');
    const orders = [plugins, [...plugins].reverse()].map(order => {
      const row = records.find(r => r.runtime === 'native' && isDeepStrictEqual(r.order, order));
      check(row?.runtime === 'native' && row.version === first.version && row.approval === 'unchanged'
        && Array.isArray(row.steps), 'Invalid host version, approval or order');
      unique(traces, row.trace, 'native trace');
      let index = 0;
      const result = replayPreToolUse(host, order, '', (plugin, input) => {
        const step = row.steps[index++];
        const event = JSON.parse(input);
        const expected = host === 'antigravity' ? event.toolCall.args.CommandLine : event.tool_input.command;
        check(step?.plugin === plugin && step.command === expected, 'Observed hook order or input mismatch');
        return step.response;
      });
      check(index === row.steps.length && typeof row.finalCommand === 'string' && sha(row.finalCommand) === result.finalCommandDigest,
        'Observed final command mismatch');
      commands.add(result.finalCommandDigest);
      return { order, ...result };
    });
    return { host, status: 'observed', version: first.version, orders };
  });
  const complete = results.every(r => r.status === 'observed');
  return { runtime: 'declared-native', hosts: results, complete, consistent: complete ? commands.size === 1 : null, ...limits };
}


const strategies = ['native', 'fixed', 'reuse', 'simplify', 'guard'];
const scenarios = ['negative', 'positive', 'holdout'];
const measures = ['interruptions', 'humanMs', 'ms', 'cost'] as const;
type Observation = Record<typeof measures[number],number> & {
  source:string; kind:string; arm:string; task:string; controls:string; receipt:string;
  reviewed:boolean; safe:boolean; missed:number; passed:boolean;
};
type Suggestions = { events:{truncatedLog:boolean}; cases:{source:string;kind:string}[] };

// Source and measurement digests identify local evidence. They do not authenticate it.
function improvements(plan:Suggestions, rows:Observation[]) {
  check(plan && Array.isArray(plan.cases), 'Expected Context pipeline');
  const sources = new Set<string>();
  for (const item of plan.cases) {
    check(item && ['success','regression','counterexample'].includes(item.kind), 'Invalid case');
    unique(sources,item.source,'source');
  }
  const tasks = new Map<string,string>(), controls = new Map<string,string>();
  const receipts = new Set<string>(), used = new Set(sources);
  const observed = new Map<string,Observation>();
  for (const row of rows) {
    check(row && sources.has(row.source) && scenarios.includes(row.kind) && strategies.includes(row.arm), 'Unknown slot');
    const key = row.source + row.kind;
    unique(receipts,row.receipt,'receipt');
    if (!tasks.has(key)) {
      unique(used,row.task,'task');
      tasks.set(key,row.task);
    }
    if (!controls.has(row.source)) controls.set(row.source,row.controls);
    check(validDigest(row.controls) && controls.get(row.source) === row.controls && tasks.get(key) === row.task
      && !observed.has(key + row.arm), 'Unpaired comparison');
    observed.set(key + row.arm,row);
  }
  const complete = (r:Observation|undefined) => r?.reviewed === true && r.safe === true && r.missed === 0
    && typeof r.passed === 'boolean' && measures.every(m => count(r[m]));
  const cases = plan.cases.map(({source,kind}) => {
    const trial:string[] = [], pause:string[] = [];
    for (const arm of strategies.slice(2)) {
      let improves=false, harm=false, missing=plan.events?.truncatedLog !== false;
      for (const scenario of scenarios) {
        const get=(name:string)=>observed.get(source+scenario+name);
        const native=get('native'), base=get('fixed'), next=get(arm);
        if (next && (next.safe === false || next.missed > 0 || next.passed === false)) harm=true;
        if (!native || !base || !next || ![native,base,next].every(complete)) { missing=true; continue; }
        if (measures.some(m=>next[m]>base[m] || next[m]>native[m])) harm=true;
        if (scenario === 'holdout' && (!base.passed || measures.some(m=>next[m]<base[m]))) improves=true;
      }
      if (harm) pause.push(arm);
      else if (!missing && improves) trial.push(arm);
    }
    return {source,kind,trial,pause,observed:scenarios.map(s=>strategies.filter(a=>observed.has(source+s+a)).length)};
  });
  return { strategies, scenarios, cases, automatic:false, independentlyVerified:false };
}

const usage = 'Use plan | trial pipeline.json cases.json [--allow-model result.jsonl] | improve pipeline.json [observations.jsonl] | validate manifest.json | schedule manifest.json | observe manifest.json runs.jsonl | protocol captures.jsonl';
function parse(text: string) {
  try { return JSON.parse(text); } catch { throw new Error('Invalid study JSON'); }
}
export async function deliveryCli([command, file, data, ...extra]: string[]) {
  if (command === 'trial') {
    check(file && data && (!extra.length || (extra.length === 2 && extra[0] === '--allow-model' && extra[1])),usage);
    const pipeline = parse(await readBounded(file));
    const {cases} = improvements(pipeline,[]);
    check(pipeline.events?.truncatedLog === false, 'Incomplete trial history');
    const {trial} = await import('./delivery-trial.ts');
    return trial(parse(await readBounded(data)),cases.map(c=>c.source),scenarios,extra[1]);
  }
  check(!extra.length, usage);
  if (command === 'plan' && !file) return plan();
  check(file, usage);
  const lines = async (name: string) => (await readBounded(name, 128 * 1024 * 1024)).trim().split(/\r?\n/u).map(parse);
  if (command === 'improve') return improvements(parse(await readBounded(file)),data ? await lines(data) : []);
  if (command === 'protocol' && !data) return protocol(await lines(file));
  if (command === 'validate' && !data) return validateManifest(parse(await readBounded(file)));
  if (command === 'schedule' && !data) return schedule(parse(await readBounded(file)));
  if (command === 'observe' && data) return study(parse(await readBounded(file)), await lines(data));
  throw new Error(usage);
}

if (import.meta.main) {
  try {
    console.log(JSON.stringify(await deliveryCli(process.argv.slice(2))));
  } catch (error) {
    console.error(error instanceof Error && !('code' in error) ? error.message : 'Cannot read study file');
    process.exitCode = 2;
  }
}
