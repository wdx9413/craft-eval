import { isUtf8 } from 'node:buffer';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';

const limit = 1_000_000;
const tasks = ['orientation', 'bug', 'handoff', 'log', 'contract', 'privacy', 'exception', 'delivery'];

const fields = ['task_digest', 'model_digest', 'environment_digest'] as const;
type Identity = Record<typeof fields[number], string>;

function expectedTasks(manifest: unknown) {
  const expected = new Map<string, Identity | null>();
  if (manifest === undefined) {
    for (const name of tasks) expected.set(name, null);
    return expected;
  }
  if (!Array.isArray(manifest) || !manifest.length) throw new Error('Invalid manifest');
  const validDigest = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
  const seen = new Set<string>();
  for (const task of manifest) {
    const name = task?.name;
    if (typeof name !== 'string' || !name.trim() || name.trim() !== name || expected.has(name)
        || seen.has(task.task_digest) || !fields.every((key) => validDigest(task[key]))) {
      throw new Error('Invalid manifest task');
    }
    expected.set(name, task);
    seen.add(task.task_digest);
  }
  return expected;
}

interface Observation extends Partial<Identity> {
  name: string;
  mode: string;
  exit: number;
  ok: boolean;
  ms: number;
  executed?: boolean;
  calls?: number;
  tool_digest?: string | null;
  human_interventions?: number;
  usage: { input_tokens: number; cached_input_tokens: number; output_tokens: number };
}

function parseJson(line: string) {
  try {
    return JSON.parse(line);
  } catch {
    throw new Error('Invalid JSON in paired input');
  }
}

function parseObservation(line: string, expected: Map<string, Identity | null>): Observation {
  const row: Observation = parseJson(line);
  const identity = expected.get(row?.name);
  if (identity === undefined || !['native', 'plugins'].includes(row.mode)
      || row.exit !== 0 || typeof row.ok !== 'boolean') {
    throw new Error('Invalid paired observation');
  }
  if (identity && fields.some((key) => row[key] !== identity[key])) throw new Error('Identity mismatch');
  if ((row.executed !== undefined && typeof row.executed !== 'boolean')
      || (row.calls !== undefined && (!Number.isSafeInteger(row.calls) || row.calls < 0))
      || (row.executed && row.calls === 0)
      || (row.tool_digest != null && (row.mode !== 'plugins' || typeof row.tool_digest !== 'string'
        || !/^[a-f0-9]{64}$/u.test(row.tool_digest)))) throw new Error('Invalid execution evidence');
  const usage = row.usage ?? {};
  const { input_tokens: input, cached_input_tokens: cached, output_tokens: output } = usage;
  const values = [input, cached, output, row.ms];
  if (row.human_interventions !== undefined) values.push(row.human_interventions);
  if (!values.every((n) => Number.isSafeInteger(n) && n >= 0) || cached > input) throw new Error('Invalid counters');
  return row;
}

interface Pair { native: Observation; plugins: Observation }

function metrics(pairs: Pair[]) {
  function counter(read: (row: Observation) => number) {
    const native = pairs.reduce((sum, pair) => sum + read(pair.native), 0);
    const plugins = pairs.reduce((sum, pair) => sum + read(pair.plugins), 0);
    if (![native, plugins].every(Number.isSafeInteger)) throw new Error('Counter overflow');
    return { native, plugins, delta: plugins - native };
  }
  const complete = pairs.every(({ native, plugins }) =>
    native.human_interventions !== undefined && plugins.human_interventions !== undefined);
  return {
    input: counter((row) => row.usage.input_tokens),
    cached: counter((row) => row.usage.cached_input_tokens),
    output: counter((row) => row.usage.output_tokens),
    ms: counter((row) => row.ms),
    humanInterventions: complete ? counter((row) => row.human_interventions!) : null,
  };
}

function summarizeSide(pairs: Pair[], side: keyof Pair, totals: ReturnType<typeof metrics>) {
  const rows = pairs.map((pair) => pair[side]);
  const missing: string[] = [];
  const notExecuted: string[] = [];
  let executed = 0;
  for (const row of rows) {
    if (row.executed === undefined || row.calls === undefined
      || (row.executed && side === 'plugins' && !row.tool_digest)) missing.push(row.name);
    else if (row.executed) executed++;
    else notExecuted.push(row.name);
  }
  const calls = rows.every((row) => row.calls !== undefined)
    ? rows.reduce((sum, row) => sum + row.calls!, 0) : null;
  const tokens = totals.input[side] + totals.output[side];
  if (!Number.isSafeInteger(tokens) || (calls !== null && !Number.isSafeInteger(calls))) {
    throw new Error('Counter overflow');
  }
  const successes = rows.filter((row) => row.ok).length;
  const perPass = (value: number) => (successes ? value / successes : null);
  const interventions = rows.every((row) => row.human_interventions !== undefined)
    ? rows.reduce((sum, row) => sum + row.human_interventions!, 0) : null;
  if (interventions !== null && !Number.isSafeInteger(interventions)) throw new Error('Counter overflow');
  return {
    execution: {
      tasks: rows.length,
      executed,
      calls,
      missing,
      notExecuted,
      coverage: missing.length ? null : executed / rows.length,
    },
    perSuccess: {
      successes,
      tokens: perPass(tokens),
      input: perPass(totals.input[side]),
      cached: perPass(totals.cached[side]),
      output: perPass(totals.output[side]),
      ms: perPass(totals.ms[side]),
      humanInterventions: interventions === null ? null : perPass(interventions),
    },
  };
}

export function comparePairedHosts(text: string, manifest?: unknown) {
  if (Buffer.byteLength(text) > limit) throw new Error('Paired input exceeds 1000000 bytes');
  const expected = expectedTasks(manifest);
  const rows = new Map<string, Observation>();
  for (const line of text.trim().split(/\r?\n/u)) {
    const row = parseObservation(line, expected);
    const key = `${row.mode}:${row.name}`;
    if (rows.has(key)) throw new Error(`Duplicate observation: ${key}`);
    rows.set(key, row);
  }
  const improved: string[] = [];
  const regressed: string[] = [];
  const bothFailed: string[] = [];
  const passed: Pair[] = [];
  const all: Pair[] = [];
  for (const name of expected.keys()) {
    const native = rows.get(`native:${name}`);
    const plugins = rows.get(`plugins:${name}`);
    if (!native || !plugins) throw new Error(`Missing observation: ${name}`);
    all.push({ native, plugins });
    if (native.ok && plugins.ok) passed.push({ native, plugins });
    else if (plugins.ok) improved.push(name);
    else if (native.ok) regressed.push(name);
    else bothFailed.push(name);
  }
  const allTotals = metrics(all);
  const native = summarizeSide(all, 'native', allTotals);
  const plugins = summarizeSide(all, 'plugins', allTotals);
  const baseline = native.perSuccess;
  const candidate = plugins.perSuccess;
  let quality = 'unchanged';
  if (improved.length) quality = 'improved';
  if (regressed.length) quality = improved.length ? 'mixed' : 'regressed';
  const limitations: string[] = [];
  if (manifest === undefined) limitations.push('identity-unchecked');
  if (native.execution.coverage !== 1 || plugins.execution.coverage !== 1) limitations.push('execution-incomplete');
  if (quality === 'mixed') limitations.push('mixed-quality');
  if (!baseline.successes || !candidate.successes) limitations.push('no-success-denominator');
  if (!allTotals.humanInterventions) limitations.push('missing-interventions');
  const qualityAndCostImproved = limitations.length ? null : quality === 'improved'
    && candidate.tokens! < baseline.tokens!
    && candidate.humanInterventions! <= baseline.humanInterventions!;
  const describe = (pair: Pair) => ({ name: pair.native.name, metrics: metrics([pair]) });
  return {
    identity: manifest === undefined ? 'unchecked' : 'manifest-matched',
    allTotals,
    execution: { native: native.execution, plugins: plugins.execution },
    perSuccess: { native: baseline, plugins: candidate },
    assessment: { quality, qualityAndCostImproved, limitations },
    notBothPassed: all.filter((pair) => !pair.native.ok || !pair.plugins.ok).map(describe),
    causal: false,
    improved,
    regressed,
    bothFailed,
    bothPassed: passed.map(describe),
    totals: passed.length ? metrics(passed) : null,
  };
}

async function readBounded(file: string) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    if (!(await handle.stat()).isFile()) throw new Error('Expected regular paired file');
    const data = Buffer.alloc(limit + 1);
    let size = 0;
    while (size <= limit) {
      const { bytesRead } = await handle.read(data, size, data.length - size);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size > limit) throw new Error('Paired input exceeds 1000000 bytes');
    if (!isUtf8(data.subarray(0, size))) throw new Error('Invalid UTF-8 in paired input');
    return data.toString('utf8', 0, size);
  } finally {
    await handle.close();
  }
}

export async function readPairedHosts(file: string, manifest?: string) {
  const expected = manifest === undefined ? undefined : parseJson(await readBounded(manifest));
  return comparePairedHosts(await readBounded(file), expected);
}

function distribution(values: number[]) {
  const sorted = values.sort((a, b) => a - b);
  const n = sorted.length;
  return {
    mean: sorted.reduce((sum, ms) => sum + ms, 0) / n,
    median: (sorted[Math.floor((n - 1) / 2)]! + sorted[Math.floor(n / 2)]!) / 2,
    p95: sorted[Math.ceil(n * 0.95) - 1]!,
  };
}

// Input order is the runner's declared execution order, never proof of execution.
export async function readPairedRounds(manifest: string, files: string[]) {
  if (files.length < 3 || files.length > 30) throw new Error('Invalid round count');
  const roundTasks = parseJson(await readBounded(manifest));
  const previous = new Map<string, string>();
  const rounds = [];
  const timings = [];
  for (const file of files) {
    const text = await readBounded(file);
    const result = comparePairedHosts(text, roundTasks);
    const seen = new Set<string>();
    for (const line of text.trim().split(/\r?\n/u)) {
      const row: Observation = parseJson(line);
      if (seen.has(row.name)) continue;
      if (previous.get(row.name) === row.mode) throw new Error('Expected alternating order');
      previous.set(row.name, row.mode);
      seen.add(row.name);
    }
    rounds.push(result);
    for (const pair of [...result.bothPassed, ...result.notBothPassed]) timings.push(pair.metrics.ms);
  }
  return { rounds,
    causal: false,
    latencyMs: {
      native: distribution(timings.map(t => t.native)),
      plugins: distribution(timings.map(t => t.plugins)),
      delta: distribution(timings.map(t => t.delta)),
    } };
}
