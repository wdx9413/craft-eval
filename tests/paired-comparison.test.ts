import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { comparePairedHosts, readBounded, readPairedRounds } from '../src/paired-host.js';

test('observation files reject partial reads and nonregular inputs', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paired-limits-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const input = path.join(dir, 'rows.jsonl');
  fs.writeFileSync(input, 'abc');
  await assert.rejects(readBounded(input, 2), /exceeds/);
  await assert.rejects(readBounded(process.platform === 'win32' ? '\\\\.\\NUL' : '/dev/null'), /regular paired file/);
  assert.equal(await readBounded(input, 3), 'abc');
});

const names = ['orientation', 'bug', 'handoff', 'log', 'contract', 'privacy', 'exception', 'delivery'];
const rows = names.flatMap((name, index) => ['native', 'plugins'].map((mode) => {
  const native = mode === 'native';
  return {
    name,
    mode,
    ok: index > 2 || index === Number(native),
    exit: 0,
    ms: native ? 25 : 21,
    human_interventions: native ? 1 : 0,
    usage: {
      input_tokens: native ? 18 : 20,
      cached_input_tokens: 6,
      output_tokens: native ? 3 : 4,
    },
  };
}));
const encode = (items: unknown[]) => items.map((item) => JSON.stringify(item)).join('\n');

test('pair by name and exclude unmatched success outcomes from usage deltas', () => {
  const result = comparePairedHosts(encode([...rows].reverse()));
  assert.deepEqual(result.improved, ['orientation']);
  assert.deepEqual(result.regressed, ['bug']);
  assert.deepEqual(result.bothFailed, ['handoff']);
  assert.equal(result.bothPassed.length, 5);
  assert.deepEqual(result.totals?.input, { native: 90, plugins: 100, delta: 10 });
  assert.deepEqual(result.totals?.cached, { native: 30, plugins: 30, delta: 0 });
  assert.equal(result.totals?.output.delta, 5);
  assert.equal(result.totals?.ms.delta, -20);
  assert.equal(result.totals?.humanInterventions?.delta, -5);
  assert.equal(result.bothPassed[0]?.name, 'log');
  assert.equal(result.bothPassed[0]?.metrics.input.delta, 2);
  const absent = rows.map((row) => ({ ...row, human_interventions: undefined }));
  assert.equal(comparePairedHosts(encode(absent)).totals?.humanInterventions, null);
  assert.equal(comparePairedHosts(encode(rows.map((row) => ({ ...row, ok: false })))).totals, null);
});

test('reject invalid pairs, non-measurements and unsafe sums', () => {
  assert.throws(() => comparePairedHosts('{"private-value"'), /Invalid JSON/);
  assert.throws(() => comparePairedHosts(' '.repeat(1000001)), /exceeds/);
  assert.throws(() => comparePairedHosts(encode(rows.slice(1))), /Missing/);
  assert.throws(() => comparePairedHosts(encode([...rows, rows[0]])), /Duplicate/);
  for (const patch of [{ name: 'other' }, { mode: 'test' }, { ok: 'yes' }, { exit: 1, ok: true }, { ms: -1 },
    { usage: null }, { human_interventions: -1 },
    { usage: { ...rows[0]!.usage, cached_input_tokens: 19 } }]) {
    assert.throws(() => comparePairedHosts(encode([{ ...rows[0], ...patch }, ...rows.slice(1)])), /Invalid/);
  }
  assert.throws(() => comparePairedHosts(encode(rows.map((row) => ({ ...row, ms: Number.MAX_SAFE_INTEGER })))), /overflow/);
});

test('paired-host CLI returns descriptive data and keeps malformed input private', (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'paired-host-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const file = path.join(cwd, 'sample');
  const cli = path.join(import.meta.dirname, '../src/cli.js');
  const run = () => spawnSync(process.execPath, [cli, 'paired-host', file], { encoding: 'utf8' });
  fs.writeFileSync(file, encode(rows));
  const report = run();
  assert.equal(report.status, 0, report.stderr);
  assert.equal(JSON.parse(report.stdout).causal, false);
  fs.writeFileSync(file, ' '.repeat(1_000_001));
  assert.match(run().stderr, /exceeds/u);
  fs.writeFileSync(file, 'private-value');
  const bad = run();
  assert.equal(bad.status, 2);
  assert.doesNotMatch(bad.stderr, /private-value/u);
  fs.unlinkSync(file);
  fs.mkdirSync(file);
  assert.match(run().stderr, /regular/u);
});

test('manifest pins each custom task to one model, environment and fixture, including failures', (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'paired-custom-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const cli = path.join(import.meta.dirname, '../src/cli.js');
  const files = [cli, 'paired-host', 'rows', 'manifest'];
  const run = (...extra: string[]) => spawnSync(process.execPath, [...files, ...extra], { cwd, encoding: 'utf8' });
  const write = (f: string, data: string | Buffer) => fs.writeFileSync(path.join(cwd, f), data);
  const task = {
    name: '订单回放',
    task_digest: 'a'.repeat(64),
    model_digest: 'b'.repeat(64),
    environment_digest: 'c'.repeat(64),
  };
  const second = { ...task, name: '权限检查', task_digest: 'd'.repeat(64) };
  const identities = [task, task, second, second];
  const sample = rows.slice(0, 4).map((row, i) => ({ ...row, ...identities[i] }));
  write('rows', encode(sample));
  write('manifest', JSON.stringify([second, task]));
  const response = run();
  assert.equal(response.status, 0, response.stderr);
  const report = JSON.parse(response.stdout);
  assert.equal(report.identity, 'manifest-matched');
  assert.equal(report.totals, null);
  assert.deepEqual(report.allTotals.input, { native: 36, plugins: 40, delta: 4 });
  assert.equal(report.notBothPassed[0].name, second.name);
  assert.equal(report.notBothPassed[0].metrics.ms.plugins, 21);
  assert.deepEqual(report.improved, [task.name]);
  assert.deepEqual(report.regressed, [second.name]);
  assert.equal(run('extra').status, 2);
  write('manifest', 'private-text');
  assert.match(run().stderr, /Invalid JSON/u);
  write('manifest', Buffer.from([255]));
  assert.match(run().stderr, /UTF-8/u);
  for (const invalid of [null, [], [null], [task, task], [task, { ...task, name: 'another' }],
    [{ ...task, name: ' ' }], [{ ...task, name: ' padded' }], [{ ...task, task_digest: 'bad' }], [{ ...task, environment_digest: 0 }]]) {
    assert.throws(() => comparePairedHosts(encode(sample), invalid), /Invalid manifest/u);
  }
  for (const field of ['model_digest', 'environment_digest', 'task_digest']) {
    const invalid = [{ ...sample[0], [field]: 'f'.repeat(64) }, ...sample.slice(1)];
    assert.throws(() => comparePairedHosts(encode(invalid), [task, second]), /Identity mismatch/u);
  }
  assert.throws(() => comparePairedHosts(encode(sample.slice(1)), [task, second]), /Missing/u);
  assert.throws(() => comparePairedHosts(encode(sample), [task]), /Invalid paired/u);
  const legacy = comparePairedHosts(encode(rows));
  assert.equal(legacy.identity, 'unchecked');
  assert.equal(legacy.allTotals.ms.native, 200);
  assert.equal(legacy.notBothPassed.length, 3);
});

test('observed execution coverage and full cost per successful task stay descriptive', () => {
  const manifest = ['a', 'b'].map((name) => ({
    name,
    task_digest: name.repeat(64),
    environment_digest: 'c'.repeat(64),
    model_digest: 'd'.repeat(64),
  }));
  const sample = rows.slice(0, 4).map((row, index) => ({
    ...row,
    ...manifest[Math.floor(index / 2)],
    ok: index > 0,
    executed: true,
    calls: 2,
    tool_digest: row.mode === 'plugins' ? 'e'.repeat(64) : null,
  }));
  const check = (index: number, patch: object) => comparePairedHosts(
    encode(sample.map((row, i) => (i === index ? { ...row, ...patch } : row))), manifest,
  );
  const full = check(0, {});
  assert.equal(full.causal, false);
  assert.equal(full.execution.native.executed, 2);
  assert.equal(full.execution.plugins.coverage, 1);
  assert.equal(full.execution.plugins.calls, 4);
  assert.equal(full.perSuccess.native.successes, 1);
  assert.equal(full.perSuccess.native.tokens, 42);
  assert.equal(full.perSuccess.plugins.tokens, 24);
  assert.equal(full.perSuccess.native.humanInterventions, 2);
  assert.equal(full.perSuccess.plugins.ms, 21);
  assert.equal(full.assessment.qualityAndCostImproved, true);
  assert.doesNotMatch(JSON.stringify(full), /e{64}/u);
  const missing = check(1, { tool_digest: null });
  assert.deepEqual(missing.execution.plugins.missing, ['a']);
  assert.equal(missing.execution.plugins.coverage, null);
  assert.equal(missing.assessment.qualityAndCostImproved, null);
  const skipped = check(1, { executed: false, calls: 0 });
  assert.equal(skipped.execution.plugins.coverage, 0.5);
  assert.deepEqual(skipped.execution.plugins.notExecuted, ['a']);
  assert.equal(skipped.assessment.qualityAndCostImproved, null);
  assert.equal(check(0, { calls: undefined }).execution.native.calls, null);
  assert.equal(check(0, { executed: undefined }).execution.native.coverage, null);
  const noHuman = check(1, { human_interventions: undefined });
  assert.equal(noHuman.assessment.qualityAndCostImproved, null);
  const overflow = sample.map((row) => ({ ...row,
    human_interventions: row.mode === 'native' ? Number.MAX_SAFE_INTEGER : undefined }));
  assert.throws(() => comparePairedHosts(encode(overflow), manifest), /overflow/u);
  const worse = sample.map((row, i) => ({ ...row, ok: i !== 3 }));
  assert.equal(comparePairedHosts(encode(worse), manifest).assessment.quality, 'regressed');
  assert.equal(check(1, { human_interventions: 6 }).assessment.qualityAndCostImproved, false);
  assert.equal(check(0, { ok: true }).assessment.qualityAndCostImproved, false);
  assert.equal(check(3, { ok: false }).assessment.quality, 'mixed');
  assert.equal(check(3, { ok: false }).assessment.qualityAndCostImproved, null);
  assert.equal(check(1, { ok: false }).assessment.quality, 'unchanged');
  const noSuccess = check(2, { ok: false });
  assert.equal(noSuccess.perSuccess.native.tokens, null);
  assert.equal(noSuccess.assessment.qualityAndCostImproved, null);
  const expensive = check(1, { usage: { ...rows[0]!.usage, input_tokens: 500 } });
  assert.equal(expensive.assessment.qualityAndCostImproved, false);
  const legacy = comparePairedHosts(encode(rows));
  assert.equal(legacy.execution.native.coverage, null);
  assert.equal(legacy.assessment.qualityAndCostImproved, null);
  for (const invalid of [{ calls: -1 }, { calls: 0 }, { executed: 1 }, { tool_digest: 'f'.repeat(64) }]) {
    assert.throws(() => check(0, invalid), /Invalid execution/u);
  }
  assert.throws(() => check(1, { tool_digest: 'broken' }), /Invalid execution/u);
  assert.throws(() => check(1, { calls: Number.MAX_SAFE_INTEGER }), /overflow/u);
});


test('alternating rounds include failed tasks, preserve pair differences and reject order bias', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rounds-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const manifest = path.join(dir, 'manifest');
  const tasks = names.map((name, i) => ({ name,
    task_digest: String(i).repeat(64),
    model_digest: 'a'.repeat(64),
    environment_digest: 'b'.repeat(64) }));
  fs.writeFileSync(manifest, JSON.stringify(tasks));
  const files = [0, 1, 2].map(i => {
    const file = path.join(dir, String(i));
    const samples = rows.map((row, j) => ({ ...row, ...tasks[Math.floor(j / 2)], ms: row.ms + i }));
    fs.writeFileSync(file, encode(i % 2 ? samples.reverse() : samples));
    return file;
  });
  const cli = path.join(import.meta.dirname, '../src/cli.js');
  const check = spawnSync(process.execPath, [cli, 'paired-rounds', manifest, ...files], { encoding: 'utf8' });
  assert.equal(check.status, 0, check.stderr);
  assert.equal(JSON.parse(check.stdout).rounds.length, 3);
  const result = await readPairedRounds(manifest, files);
  assert.deepEqual(result.latencyMs.native, { mean: 26, median: 26, p95: 27 });
  assert.deepEqual(result.latencyMs.delta, { mean: -4, median: -4, p95: -4 });
  assert.equal(result.rounds[0]!.bothFailed.length, 1);
  assert.equal(result.duplicateRoundInputs, 0);
  const repeated = await readPairedRounds(manifest, [files[0]!, files[1]!, files[0]!]);
  assert.equal(repeated.duplicateRoundInputs, 1);
  await assert.rejects(readPairedRounds(manifest, files.slice(1)), /round count/);
  await assert.rejects(readPairedRounds(manifest, [files[0]!, files[2]!, files[1]!]), /alternating/u);
});

test('charge failed attempts once and separate first pass from independent completion', () => {
  const first = { ...rows[0]!, attempt: 1, exit: 2, calls: 1, executed: true };
  const retry = { ...first, attempt: 2, exit: 0, ok: true, human_interventions: 0 };
  const result = (attempts: unknown[]) => comparePairedHosts(encode([...attempts, ...rows.slice(1)]));
  const report = result([first, retry]);
  assert.deepEqual(report.outcomes.native, {
    attempts: 9, nonzeroExits: 1, firstPassRate: 6 / 8, independentCompletionRate: 0,
  });
  assert.equal(report.outcomes.plugins.independentCompletionRate, 6 / 8);
  assert.equal(report.allTotals.input.native, 162);
  assert.equal(report.allTotals.cached.native, 54);
  assert.equal(report.perSuccess.native.tokens, 189 / 7);
  assert.equal(report.allTotals.ms.native, 225);
  assert.equal(result([first]).outcomes.native.nonzeroExits, 1);
  const unknown = result([{ ...first, calls: undefined, executed: undefined }, { ...retry, human_interventions: undefined }]);
  assert.equal(unknown.outcomes.native.independentCompletionRate, null);
  assert.equal(unknown.execution.native.coverage, null);
  assert.throws(() => result([retry]), /initial/);
  assert.throws(() => result([first, first]), /Duplicate/);
  assert.throws(() => result([first, retry, { ...retry, attempt: 3 }]), /Duplicate/);
  assert.throws(() => result([first, { ...retry, tool_digest: null }]), /Changed tool/);
  assert.throws(() => result([first, { ...retry, ms: Number.MAX_SAFE_INTEGER }]), /overflow/);
});

test('public probes bind inputs and scoring without printing supplied answers', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'probes-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.cpSync('examples/engineering', dir, { recursive: true });
  const file = path.join(dir, 'answers.json');
  function run(...args: string[]) {
    return spawnSync(process.execPath, [path.join(import.meta.dirname, '../src/cli.js'),
      'engineering-probes', dir, ...args], { encoding: 'utf8' });
  }
  const probes = path.join(dir, 'probes.tsv');
  const data = fs.readFileSync(probes, 'utf8').trim().split('\n');
  for (const split of ['daily', 'reserved']) {
    const batch = run(split);
    assert.equal(batch.status, 0, batch.stderr);
    const questions = JSON.parse(batch.stdout).questions;
    const selected = data.filter((_, i) => ((i + 1) % 3 === 0) === (split === 'reserved'));
    assert.equal(questions.length, selected.length);
    const answers = selected.map((line, i) => ({
      id: questions[i].id, answer: JSON.parse(line.split('\t')[2]!),
    }));
    fs.writeFileSync(file, JSON.stringify(answers));
    assert.equal(JSON.parse(run(split, file).stdout).correct, answers.length);
    const wrong = { id: answers[0]!.id, answer: 'private-response' };
    fs.writeFileSync(file, JSON.stringify([wrong]));
    const result = run(split, file);
    assert.equal(JSON.parse(result.stdout).missing.length, answers.length - 1);
    assert.deepEqual(JSON.parse(result.stdout).wrong, [wrong.id]);
    assert.ok(!result.stdout.includes(wrong.answer));
    for (const invalid of [{}, [null], [wrong, wrong], [{ id: wrong.id }]]) {
      fs.writeFileSync(file, JSON.stringify(invalid));
      assert.equal(run(split, file).status, 2);
    }
  }
  assert.equal(run('invalid').status, 2);
  for (const bad of ['', 'other\tinput\t0', 'x\tinput', data[0]!.split('\t')[0] + '\tinput']) {
    fs.writeFileSync(probes, [bad, ...data.slice(1)].join('\n'));
    assert.equal(run('daily').status, 2);
  }
  fs.writeFileSync(path.join(dir, 'tasks.tsv'), Array(120).fill('domain').join('\n'));
  assert.equal(run('reserved').status, 2);
});

test('independent review, rework, recurrence and unchanged bytes have separate denominators', () => {
  const failed = { ...rows[0]!,
    independent_review: 'not-entered',
    recurrence: 'outside',
    read_bytes: 20,
    unchanged_reread_bytes: 5,
    attempt: 1 };
  const rejected = { ...failed,
    independent_review: 'rejected',
    recurrence: 'repeated',
    attempt: 2 };
  const passed = { ...rejected,
    independent_review: 'passed',
    recurrence: 'clean',
    attempt: 3,
    ok: true };
  const rest = rows.slice(1).map(row => ({ ...row,
    read_bytes: 0,
    unchanged_reread_bytes: 0,
    recurrence: 'outside',
    independent_review: row.ok ? 'passed' : 'not-entered' }));
  const report = comparePairedHosts(encode([failed, rejected, passed, ...rest])).followUp;
  assert.deepEqual(report.native.firstAcceptance, { count: 6, total: 7, rate: 6 / 7 });
  assert.deepEqual(report.native.rework, { count: 1, total: 7, rate: 1 / 7 });
  assert.deepEqual(report.native.independentCompletion, { count: 0, total: 8, rate: 0 });
  assert.equal(report.plugins.independentCompletion!.rate, 6 / 8);
  assert.equal(report.native.recurrence!.rate, 1);
  assert.equal(report.plugins.recurrence!.rate, null);
  assert.deepEqual(report.native.unchangedReread, { count: 15, total: 60, rate: 0.25 });
  assert.equal(report.plugins.unchangedReread!.rate, null);
  assert.equal(comparePairedHosts(encode(rows)).followUp.native.rework, null);
  const check = (data: object) => comparePairedHosts(encode([{ ...failed, ...data }, ...rest]));
  assert.equal(check({ human_interventions: undefined }).followUp.native.independentCompletion, null);
  for (const invalid of [{ independent_review: 'bad' }, { independent_review: 'passed' },
    { recurrence: true }, { read_bytes: undefined }, { unchanged_reread_bytes: -1 },
    { unchanged_reread_bytes: 21 }, { unchanged_reread_bytes: undefined }]) {
    assert.throws(() => check(invalid), /Invalid/u);
  }
  assert.throws(() => comparePairedHosts(encode([{ ...failed, read_bytes: Number.MAX_SAFE_INTEGER },
    rejected, passed, ...rest])), /overflow/u);
});
