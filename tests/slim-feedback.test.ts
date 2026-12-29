import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

// A deterministic CLI replay. A reader asks for the exact span only if a required row is missing.
// Count text delivered to that reader, including the two initial reads that establish the policy.
function replay(mode: 'on' | 'off', t: test.TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), 'slim-replay-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const cli = join(process.env.CRAFT_PLUGIN_BUILD!, 'craft-slim/bin/craft-slim.mjs');
  const trace = join(cwd, 'receipts');
  const start = performance.now();
  let calls = 0;
  function run(args: string[], input = '', task = 'investigate') {
    calls++;
    return execFileSync(process.execPath, [cli, ...args], {
      input,
      cwd,
      encoding: 'utf8',
      timeout: 10000,
      env: {
        HOME: cwd,
        PATH: process.env.PATH,
        SC_TASK_ID: task,
        CRAFT_TRACE_DIR: trace,
        CRAFT_SLIM_FEEDBACK: mode,
      },
    });
  }

  let summaryChars = 0;
  let expandedChars = 0;
  let expansions = 0;
  let complete = 0;
  const results = [];
  let control = '';
  for (const [source, length, first, last] of [
    ['prepare', 240, 21, 90],
    ['validate', 180, 25, 94],
    ['compile', 100, 10, 80],
    ['publish', 400, 101, 110],
  ] as const) {
    const rows = Array.from({ length }, (_, i) => `module=${source} step=${i + 1} duration=${i * 7}ms`);
    const failure = `ERROR module=${source} exit=9 source=worker.ts:52`;
    rows[length - 3] = failure;
    const raw = rows.join('\n');
    const result = JSON.parse(run(['--json', '--hint', 'log'], raw));
    const visible = new Set<string>(result.text.split('\n'));
    assert.ok(visible.has(failure));
    summaryChars += result.text.length;
    const expected = rows.slice(first - 1, last);
    const needsRead = expected.some((row) => !visible.has(row));
    if (needsRead) {
      const out = run(['--expand', result.rawPath, '--lines', `${first}:${last}`]).slice(0, -1);
      assert.equal(out, expected.join('\n'));
      expansions++;
      expandedChars += out.length;
      for (const row of out.split('\n')) visible.add(row);
    }
    assert.ok(expected.every((row) => visible.has(row)));
    complete++;
    results.push({ source, needsRead, returned: result.text.length });
    if (source === 'compile') control = raw;
  }
  const elapsedMs = Math.round(performance.now() - start);
  const measuredCalls = calls;
  // Safety and task-isolation controls are outside the cost and timing sample.
  assert.equal(JSON.parse(run(['--json'], control, 'independent')).compressed, true);
  const marker = ['sk', 'q'.repeat(30)].join('-');
  const unsafe = JSON.parse(run(['--json'], (`credential ${marker}\n`).repeat(200)));
  assert.equal(unsafe.rawPath, null);
  assert.ok(!unsafe.text.includes(marker));
  assert.match(unsafe.text, /REDACTED/u);
  for (const file of readdirSync(cwd, { recursive: true, withFileTypes: true })) {
    if (file.isFile()) {
      assert.ok(!readFileSync(join(file.parentPath, file.name), 'utf8').includes(marker));
    }
  }

  const events = readdirSync(trace).flatMap((file) =>
    readFileSync(join(trace, file), 'utf8').trim().split('\n').map((line) => JSON.parse(line)));
  const actual = events.filter((e) => e.cmd === 'expand');
  assert.equal(actual.length, expansions);
  assert.equal(actual.reduce((n, e) => n + e.metrics.expanded_chars, 0), expandedChars);
  assert.equal(events.some((e) => e.cmd === 'slim' && e.metrics?.retention_bonus_lines > 0), mode === 'on');
  assert.deepEqual(results.map((r) => r.needsRead), [true, true, mode === 'off', true]);
  return {
    mode,
    complete,
    measuredCalls,
    expansions,
    expandedChars,
    summaryChars,
    totalChars: summaryChars + expandedChars,
    elapsedMs,
    results,
  };
}

test('packaged Slim feedback compares three alternating pairs with mixed read costs', (t) => {
  const pairs = [];
  for (const first of ['off', 'on', 'off'] as const) {
    const a = replay(first, t);
    const b = replay(first === 'on' ? 'off' : 'on', t);
    const [off, on] = first === 'off' ? [a, b] : [b, a];
    assert.equal(off.complete, 4);
    assert.equal(on.complete, off.complete);
    assert.equal(on.measuredCalls, off.measuredCalls - 1);
    assert.ok(on.expandedChars < off.expandedChars);
    assert.equal(on.results[3]!.returned, off.results[3]!.returned);
    pairs.push({
      first,
      off,
      on,
      deltaChars: on.totalChars - off.totalChars,
      deltaMs: on.elapsedMs - off.elapsedMs,
    });
  }
  for (const mode of ['off', 'on'] as const) {
    const rows = pairs.map((pair) => pair[mode]);
    const times = rows.map((row) => row.elapsedMs).sort((a, b) => a - b);
    type Metric = Exclude<keyof typeof rows[number], 'mode' | 'results'>;
    const sum = (key: Metric) =>
      rows.reduce((n, row) => n + row[key], 0);
    t.diagnostic(JSON.stringify({
      mode,
      complete: sum('complete'),
      calls: sum('measuredCalls'),
      expansions: sum('expansions'),
      expandedChars: sum('expandedChars'),
      summaryChars: sum('summaryChars'),
      totalChars: sum('totalChars'),
      meanMs: sum('elapsedMs') / rows.length,
      medianMs: times[1],
      p95Ms: times[2],
    }));
  }
  t.diagnostic(JSON.stringify({ pairs }));
});
