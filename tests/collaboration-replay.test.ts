import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

function fixture(t: TestContext, installed: string[]) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'collaboration-')));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  const cwd = join(home, 'repo');
  mkdirSync(cwd);
  const env = {
    HOME: home,
    USERPROFILE: home,
    PATH: process.env.PATH,
    CRAFT_DATA_DIR: join(home, 'craft-data'),
    CRAFT_TRACE_DIR: join(home, 'trace'),
    SC_TASK_ID: 'first',
    CRAFT_TASK_PROVIDERS: '{}',
    SC_RUNTIME_SOURCE: 'on',
  };
  for (const name of installed) {
    cpSync(join(process.env.CRAFT_PLUGIN_BUILD!, 'craft-' + name), join(home, name), { recursive: true });
  }
  const bin = (name: string, tool: string) => join(home, name, 'bin', tool + '.mjs');
  const git = (...args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  const write = (file: string, data: string) => writeFileSync(join(cwd, file), data);
  git('init', '-qb', 'feature');
  write('calc.mjs', 'export function price() { return 1; }\n');
  write('calc.test.mjs', "import {price} from './calc.mjs'; import assert from 'node:assert'; assert.equal(price(), 1);");
  git('add', '.');
  git('-c', 'user.name=fixture', '-c', 'user.email=test-local', 'commit', '-qm', 'initial');
  const invoke = (name: string, tool: string, args: string[], input = '', expected = 0) => {
    const result = spawnSync(process.execPath, [bin(name, tool), ...args], { cwd, env, input, encoding: 'utf8', timeout: 15000 });
    assert.equal(result.status, expected, tool + result.stderr + result.stdout);
    return result.stdout;
  };
  const plan = (files = 'calc.mjs,calc.test.mjs') => JSON.parse(invoke('super-code', 'craft-classify', [
    '--gate', 'plan', '--approve-plan', '--files', files,
    '--task-id', env.SC_TASK_ID, '--acceptance', 'price', '--json',
  ]));
  const run = () => JSON.parse(invoke('super-code', 'craft-delivery', ['run', '--json']));
  // `craft-classify` enables `lifecycle: true` by default for code files; complete
  // non-native pre-implementation stages (requirements, design, outcomes) first.
  const passPreImplementationStages = () => {
    for (let guard = 0; guard < 6; guard++) {
      const next = JSON.parse(invoke('super-code', 'craft-delivery', ['advance', '--json']));
      const row = next.stage;
      if (!row || next.action === 'map' || next.action === 'implement' || row.native) return next;
      invoke('super-code', 'craft-delivery', ['stage', '--actor', 'author', '--data', JSON.stringify({
        stage: row.stage,
        binding: row.binding,
        evidence: row.criteria.map((item: string) => `${item} 已核实查询本人订单，拒绝其他用户访问`),
        result: 'pass',
      })]);
    }
    return run();
  };
  return { home, cwd, env, bin, git, write, invoke, plan, run, passPreImplementationStages };
}

function failedPriceCheck(t: TestContext) {
  const { invoke, write, env, cwd, plan } = fixture(t, ['super-code', 'context', 'datasec']);
  const ctx = (...args: string[]) => JSON.parse(invoke('context', 'craft-ctx', [...args, '--json']));
  const verify = (file: string, exit: 0 | 1, useId?: string) => {
    const result = JSON.parse(invoke('super-code', 'craft-verify', [
      '--mode', 'test', '--cmd', `node --test ${file}`, '--anti-gaming', '--task-id', env.SC_TASK_ID, '--json',
      ...(useId ? ['--ctx-use-id', useId] : []),
    ], '', exit));
    if (exit === 0) assert.equal(result.checks.behavior, 'pass', result.text);
    else assert.match(result.text, /AssertionError|ERR_ASSERTION/u);
    return result;
  };
  const files = 'calc.mjs,calc.test.mjs,zero.test.mjs';
  plan(files);
  write('zero.test.mjs', "import {price} from './calc.mjs'; import assert from 'node:assert'; assert.equal(price(0), 0);");
  write('calc.mjs', 'export function price(quantity = 1) { return 2 * quantity; }');
  verify('calc.test.mjs', 1);
  const repair = () => {
    write('calc.mjs', 'export function price(quantity = 1) { return quantity; }');
    const result = verify('calc.test.mjs', 0);
    assert.equal(result.capturedDraft?.command, 'node --test calc.test.mjs');
  };
  const adopt = (id: string) => {
    env.SC_TASK_ID = 'second';
    plan(files);
    const { useId } = ctx('use', '--task', env.SC_TASK_ID, '--id', id, '--action', 'recheck');
    assert.match(useId, /\S/u);
    return useId;
  };
  return { invoke, write, cwd, ctx, verify, repair, adopt };
}

test('standalone delivery plans tests and accepts only current scoped provider observations', (t) => {
  const { plan, run, write, env, home, passPreImplementationStages } = fixture(t, ['super-code']);
  assert.equal(plan().approved, true);
  write('calc.mjs', 'export function price() { return 2; }');
  passPreImplementationStages();
  const start = run();
  assert.equal(start.action, 'map');
  assert.deepEqual(start.impact.candidates, ['calc.test.mjs']);
  assert.equal(start.collaboration.signals.compression.source, 'unknown');
  const file = join(home, 'provider.json');
  env.CRAFT_TASK_PROVIDERS = JSON.stringify({ compression: file });
  const snapshot = {
    schema: 'craft.observation.v1',
    role: 'compression',
    task_hash: start.collaboration.task_hash,
    at: new Date().toISOString(),
    counts: { expansions: 3, expandedChars: 77 },
  };
  writeFileSync(file, JSON.stringify(snapshot));
  const replaced = run();
  assert.equal(replaced.collaboration.signals.compression.source, 'external');
  assert.equal(replaced.optimization.expandedChars, 77);
  assert.equal(run().optimization.expansions, 3);
  for (const change of [{ at: '2001-01-01T00:00:00Z' }, { task_hash: 'other' }, { counts: { command: 1 } }]) {
    writeFileSync(file, JSON.stringify({ ...snapshot, ...change }));
    const result = run();
    assert.equal(result.collaboration.signals.compression.source, 'unavailable');
    assert.equal(result.optimization, undefined);
  }
});

test('Slim rereads reach Usage and delivery exactly once under replay', (t) => {
  const { plan, run, invoke, env, cwd } = fixture(t, ['super-code', 'slim', 'usage', 'context']);
  plan();
  const slim = JSON.parse(invoke('slim', 'craft-slim', ['--json'], 'line\n'.repeat(1000)));
  const expand = () => invoke('slim', 'craft-slim', ['--expand', slim.rawPath, '--lines', '1:2']);
  expand();
  expand();
  const trace = () => JSON.parse(invoke('usage', 'craft-usage', ['trace', '--plugin', 'craft-slim', '--json']));
  const first = trace();
  assert.equal(first.total_events, 3);
  assert.equal(first.tasks[0].optimization.expansions, 2);
  for (const file of readdirSync(env.CRAFT_TRACE_DIR)) {
    const path = join(env.CRAFT_TRACE_DIR, file);
    appendFileSync(path, readFileSync(path));
  }
  const result = run();
  assert.equal(trace().total_events, 3);
  assert.equal(result.collaboration.task_hash, first.tasks[0].task_hash);
  assert.deepEqual(result.optimization, first.tasks[0].optimization);
  const trial = JSON.parse(invoke('context', 'craft-ctx', ['reconcile', '--task', 'first', '--json'])).optimization;
  assert.equal(trial.stage, 'trial');
  assert.equal(trial.expandedChars, result.optimization.expandedChars);
  const recall = () => invoke('context', 'craft-ctx-hook', ['codex'],
    JSON.stringify({ cwd, hook_event_name: 'UserPromptSubmit', prompt: 'help' }));
  assert.match(recall(), /试用建议/u);
  assert.deepEqual(JSON.parse(recall()), {});
});

test('a standalone runtime maps committed source, distinguishes stale revisions and bounds stalled stdin', async (t) => {
  const { git, env, invoke, bin, cwd } = fixture(t, ['super-code']);
  const attr = (key: string, stringValue: string) => ({ key, value: { stringValue } });
  const map = (revision: string) => {
    const resource = { attributes: [
      attr('service.version', revision), attr('service.name', 'billing'), attr('deployment.environment.name', 'dev'),
    ] };
    const span = {
      traceId: 'synthetic',
      spanId: 'call',
      status: { code: 2 },
      startTimeUnixNano: '1',
      endTimeUnixNano: '3',
      attributes: [attr('code.file.path', 'calc.mjs'), { key: 'code.line.number', value: { intValue: '1' } }],
    };
    const input = JSON.stringify({ resourceSpans: [{ resource, scopeSpans: [{ spans: [span] }] }] });
    return JSON.parse(invoke('super-code', 'craft-diagnose', ['runtime', 'trace', '--json'], input)).sourceMap;
  };
  const head = git('rev-parse', 'HEAD');
  assert.equal(map(head).status, 'mapped');
  assert.equal(map('old').status, 'revision_mismatch');
  env.SC_RUNTIME_SOURCE = 'off';
  assert.equal(map(head).status, 'disabled');
  const child = spawn(process.execPath, [bin('super-code', 'craft-diagnose'), 'runtime', 'trace', '--json'],
    { cwd, env, timeout: 12000 });
  // Keep the real pipe open without supplying a document, so the inner reader must time out.
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  const [exit] = await once(child, 'close');
  assert.equal(exit, 3);
  assert.equal(JSON.parse(output).status, 'failed');
});

test('Codebase and Context both observe a changed source without invalidating unrelated knowledge', (t) => {
  const { invoke, write } = fixture(t, ['codebase', 'context']);
  const ctx = (...args: string[]) => JSON.parse(invoke('context', 'craft-ctx', [...args, '--json']));
  const save = (summary: string, ...source: string[]) => ctx('upsert', '--member', 'knowledge',
    '--kind', 'rule', '--summary', summary, '--conclusion', summary, '--boundary', 'billing',
    '--verify', 'fixture', '--verified', '--confirm-user', '--force-new', ...source).entry.id;
  const base = save('billing rule', '--path', 'calc.mjs');
  save('derived rule', '--derives-from', base);
  save('independent rule', '--path', 'calc.test.mjs');
  const check = () => ctx('reconcile', '--task', 'first');
  assert.equal(check().direct, 0);
  write('calc.mjs', 'export function newPrice() { return 3; }');
  const source = invoke('codebase', 'craft-cb', ['symbol', 'newPrice', '--json']);
  assert.match(source, /newPrice/u);
  const result = check();
  assert.equal(result.direct, 1);
  assert.equal(result.derived, 1);
});

test('a passing zero-quantity test cannot recover a failed unit price check', (t) => {
  const { ctx, verify, repair } = failedPriceCheck(t);
  const other = verify('zero.test.mjs', 0);
  const learn = () => ctx('learn', '--task', 'first').trial;
  assert.deepEqual({ draft: !!other.capturedDraft, trial: !!learn() }, { draft: false, trial: false });
  assert.deepEqual(ctx('search', '回归验证').items, []);
  repair();
  const trial = learn();
  assert.equal(trial?.trustState, 'trial');
  learn();
  assert.deepEqual(ctx('search', '回归验证').items.map(({ entry }: { entry: { id: string } }) => entry.id), [trial.id]);
});

test('a new task ID alone cannot promote the original recovery', (t) => {
  const { ctx, verify, repair, adopt } = failedPriceCheck(t);
  repair();
  const { trial } = ctx('learn', '--task', 'first');
  assert.equal(trial?.trustState, 'trial');
  verify('calc.test.mjs', 0, adopt(trial.id));
  ctx('feedback', '--from-verify', '--task', 'second');
  const history = ctx('history', trial.id);
  assert.equal(history.entry.trustState, 'trial');
  assert.equal(history.entry.hitCount, 0);
  assert.deepEqual(history.feedbacks, []);
});

test('real verification and recovery feed a trial, independent adoption and bounded feedback', (t) => {
  const { invoke, write, cwd, ctx, verify, repair, adopt } = failedPriceCheck(t);
  const recall = () => invoke('context', 'craft-ctx-hook', ['codex'],
    JSON.stringify({ cwd, hook_event_name: 'UserPromptSubmit', prompt: '回归验证' }));
  repair();
  recall();
  const trial = ctx('search', '回归验证').items[0].entry;
  assert.equal(trial.trustState, 'trial');
  const useId = adopt(trial.id);
  write('calc.mjs', 'export function price(quantity = 1) { return Math.max(0, quantity); }');
  // The negative-quantity check is new evidence; the original price check stays byte-for-byte identical.
  appendFileSync(join(cwd, 'zero.test.mjs'), '\nassert.equal(price(-2), 0);\n');
  verify('zero.test.mjs', 0, useId);
  assert.equal(ctx('feedback', '--from-verify', '--task', 'second').skipped, true);
  assert.equal(ctx('show', trial.id).entry.trustState, 'trial');
  verify('calc.test.mjs', 0, useId);
  recall();
  recall();
  assert.equal(ctx('feedback', '--from-verify', '--task', 'second').skipped, true);
  const { entry: learned, feedbacks } = ctx('history', trial.id);
  assert.equal(learned.hitCount, 1);
  assert.equal(learned.trustState, 'active');
  assert.equal(feedbacks.length, 1);
  assert.equal(feedbacks[0].useId, useId);
  for (const target of ['context', 'evaluation', 'handoff', 'subagent']) {
    const decision = invoke('datasec', 'hook', ['flow', target], JSON.stringify(learned), 0);
    assert.equal(JSON.parse(decision).decision, 'clear');
    const rejected = invoke('datasec', 'hook', ['flow', target], 'opaque\0content', 2);
    assert.doesNotMatch(rejected, /opaque/u);
    assert.equal(JSON.parse(rejected).recommendation, 'block');
  }
});
