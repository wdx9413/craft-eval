import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const tasks = ['orientation', 'bug', 'handoff', 'log', 'contract', 'privacy', 'exception', 'delivery'];
interface Row {
  name: string;
  mode: string;
  ok: boolean;
  exit: number;
  ms: number;
  usage: { input_tokens: number; cached_input_tokens: number; output_tokens: number };
}

function summarize(rows: Row[], mode: string) {
  assert.deepEqual(rows.map((row) => row.name).sort(), [...tasks].sort());
  const total = { matches: 0, input: 0, cached: 0, output: 0, ms: 0 };
  for (const row of rows) {
    assert.equal(row.mode, mode);
    assert.equal(row.exit, 0);
    assert.equal(typeof row.ok, 'boolean');
    const { input_tokens: input, cached_input_tokens: cached, output_tokens: output } = row.usage;
    assert.ok([input, cached, output, row.ms].every((n) => Number.isSafeInteger(n) && n >= 0));
    assert.ok(cached <= input);
    total.matches += Number(row.ok);
    total.input += input;
    total.cached += cached;
    total.output += output;
    total.ms += row.ms;
  }
  return total;
}

test('eight paired host samples require complete, nonduplicated observations and real counters', () => {
  const rows = tasks.map((name) => ({ name,
    mode: 'native',
    ok: true,
    exit: 0,
    ms: 1,
    usage: { input_tokens: 12, cached_input_tokens: 9, output_tokens: 3 } }));
  assert.deepEqual(summarize(rows, 'native'), { matches: 8, input: 96, cached: 72, output: 24, ms: 8 });
  assert.throws(() => summarize(rows.slice(1), 'native'));
  assert.throws(() => summarize(rows.concat(rows), 'native'));
  assert.throws(() => summarize(rows, 'plugins'));
  rows[0]!.usage.input_tokens = 0;
  assert.throws(() => summarize(rows, 'native'));
});

if (process.env.CRAFT_PAIRED_RESULTS) {
  test('report raw paired host totals without inferring savings', () => {
    const lines = fs.readFileSync(process.env.CRAFT_PAIRED_RESULTS!, 'utf8').trim().split(/\r?\n/u);
    const rows = lines.map((line) => JSON.parse(line) as Row);
    assert.equal(rows.length, tasks.length * 2);
    for (const mode of ['native', 'plugins']) {
      console.log(mode, JSON.stringify(summarize(rows.filter((row) => row.mode === mode), mode)));
    }
  });
}
