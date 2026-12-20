import { constants } from 'node:fs';
import { open } from 'node:fs/promises';

const limit = 1_000_000;
const tasks = ['orientation', 'bug', 'handoff', 'log', 'contract', 'privacy', 'exception', 'delivery'];

interface Observation {
  name: string;
  mode: string;
  exit: number;
  ok: boolean;
  ms: number;
  human_interventions?: number;
  usage: { input_tokens: number; cached_input_tokens: number; output_tokens: number };
}

function parseObservation(line: string): Observation {
  let row: Observation;
  try {
    row = JSON.parse(line);
  } catch {
    throw new Error('Invalid JSON in paired observations');
  }
  if (!tasks.includes(row?.name) || !['native', 'plugins'].includes(row.mode)
      || row.exit !== 0 || typeof row.ok !== 'boolean') {
    throw new Error('Invalid paired observation');
  }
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

export function comparePairedHosts(text: string) {
  if (Buffer.byteLength(text) > limit) throw new Error('Paired input exceeds 1000000 bytes');
  const rows = new Map<string, Observation>();
  for (const line of text.trim().split(/\r?\n/u)) {
    const row = parseObservation(line);
    const key = `${row.mode}:${row.name}`;
    if (rows.has(key)) throw new Error(`Duplicate observation: ${key}`);
    rows.set(key, row);
  }
  const improved: string[] = [];
  const regressed: string[] = [];
  const bothFailed: string[] = [];
  const passed: Pair[] = [];
  for (const name of tasks) {
    const native = rows.get(`native:${name}`);
    const plugins = rows.get(`plugins:${name}`);
    if (!native || !plugins) throw new Error(`Missing observation: ${name}`);
    if (native.ok && plugins.ok) passed.push({ native, plugins });
    else if (plugins.ok) improved.push(name);
    else if (native.ok) regressed.push(name);
    else bothFailed.push(name);
  }
  return {
    causal: false,
    improved,
    regressed,
    bothFailed,
    bothPassed: passed.map((pair) => ({ name: pair.native.name, metrics: metrics([pair]) })),
    totals: passed.length ? metrics(passed) : null,
  };
}

export async function readPairedHosts(file: string) {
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
    return comparePairedHosts(data.toString('utf8', 0, size));
  } finally {
    await handle.close();
  }
}
