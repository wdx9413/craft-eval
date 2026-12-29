import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

/**
 * Isolate HOME + USERPROFILE (Windows os.homedir() uses USERPROFILE) + CRAFT_DATA_DIR per test repo.
 * State lives OUTSIDE `root` so untracked state files never pollute `git status` scope fingerprints.
 */
const stateDirs = new Map<string, string>();
process.on('exit', () => {
  for (const dir of stateDirs.values()) {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* best-effort */ }
  }
});
function isolatedEnv(root: string, extra: Record<string, string> = {}): Record<string, string> {
  let state = stateDirs.get(root);
  if (!state) {
    state = mkdtempSync(join(tmpdir(), 'craft-test-state-'));
    stateDirs.set(root, state);
  }
  return {
    PATH: process.env.PATH!,
    HOME: state,
    USERPROFILE: state,
    TMPDIR: state,
    TEMP: state,
    TMP: state,
    CRAFT_DATA_DIR: join(state, '.craft-data'),
    CRAFT_DATASEC_DIR: join(state, '.craft-datasec'),
    CRAFT_TRACE: 'off',
    ...extra,
  };
}

test('held-out partial failure: local observation, source lookup and report inspection', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'held-out-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const run = (plugin: string, bin: string, args: string[], input: string) => {
    const script = join(process.env.CRAFT_PLUGIN_BUILD!, `craft-${plugin}`, 'bin', `${bin}.mjs`);
    const child = spawnSync(process.execPath, [script, ...args], {
      input, cwd: root, encoding: 'utf8', timeout: 10000, env: isolatedEnv(root, { SC_TASK_ID: 'incident' }),
    });
    assert.equal(child.status, 0, child.stderr);
    return JSON.parse(child.stdout);
  };
  execFileSync('git', ['init', '-q'], { cwd: root });
  writeFileSync(join(root, 'billing.ts'), 'db.save(req.fee)\n');
  const marker = 'fixture-private';
  const event = (id: string) => JSON.stringify({ id,
    service: marker,
    outcome: 'failure',
    cause: 'validation',
    revision: 'older',
    file: 'billing.ts',
    line: 1 });
  const result = run('super-code', 'craft-diagnose', ['runtime', 'observe', '--total', '17', '--revision', 'deployed', '--json'],
    [event('a'), event('b'), event('b'), event('c')].join('\n'));
  assert.equal(result.missing, 14);
  assert.equal(result.revision, 'different');
  assert.equal(result.status, 'partial');
  assert.equal(result.groups[0].location, 'billing.ts:1');
  const source = run('codebase', 'craft-cb', ['dataflow', 'req.fee'], '');
  assert.ok(source.events.some((e: { path: string; line: number }) => `${e.path}:${e.line}` === result.groups[0].location));
  const report = JSON.stringify(result);
  assert.ok(!report.includes(marker));
  assert.equal(run('datasec', 'hook', ['flow', 'report'], report).decision, 'clear');
});

test('same input baseline compared with focused compression', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'compression-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const raw = Array.from({ length: 450 }, (_, i) => (i === 180 ? 'ERROR x.ts:24' : `compiled src/${i}`)).join('\n');
  const bin = join(process.env.CRAFT_PLUGIN_BUILD!, 'craft-slim/bin/craft-slim.mjs');
  const result = spawnSync(process.execPath, [bin, '--hint', 'log', '--no-save'], {
    cwd: root, input: raw, encoding: 'utf8', timeout: 10000, env: isolatedEnv(root, { CRAFT_SLIM_FOCUS: 'src/223' }),
  });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /ERROR x.ts:24/);
  assert.match(result.stdout, /compiled src\/223/);
  assert.ok(result.stdout.length < raw.length);
});

// Replay the actual runtime, keeping the change, assertion and task identities separate.
function recoveryCheck(root: string, taskId: string, marker: string, useId?: string) {
  const bin = join(process.env.CRAFT_PLUGIN_BUILD!, 'craft-super-code/bin/craft-verify.mjs');
  const env = isolatedEnv(root, { SC_TASK_ID: taskId });
  const run = (expected: number) => {
    const result = spawnSync(process.execPath, [bin, '--mode', 'test', '--cmd', 'node --test count.test.mjs',
      '--anti-gaming', '--json', ...(useId ? ['--ctx-use-id', useId] : [])],
    { cwd: root, env, encoding: 'utf8', timeout: 30000 });
    assert.equal(result.status, expected, result.stdout + result.stderr);
    const data = JSON.parse(result.stdout);
    if (expected) assert.match(data.text, /AssertionError|ERR_ASSERTION/u);
    else assert.equal(data.checks.behavior, 'pass');
    return data;
  };
  if (!useId) {
    execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=test-local', 'commit', '-qm', 'base', '--allow-empty'], { cwd: root, env });
    writeFileSync(join(root, 'count.mjs'), 'export const count = n => n + 1;');
  }
  if (!useId) {
    writeFileSync(join(root, 'count.test.mjs'), `import test from 'node:test'; import assert from 'node:assert/strict';
      import {count} from './count.mjs'; test('count one', () => { assert.equal(count(1), 1, '${marker}'); });`);
    run(1);
  }
  writeFileSync(join(root, 'count.mjs'), useId ? 'export const count = n => Math.max(0, n);' : 'export const count = n => n;');
  if (useId) {
    writeFileSync(join(root, 'boundary.test.mjs'), `import {count} from './count.mjs';
      import assert from 'node:assert/strict'; assert.equal(count(-1), 0);`);
    execFileSync(process.execPath, ['--test', 'boundary.test.mjs'], { cwd: root, env, timeout: 15000 });
  }
  assert.equal(Boolean(run(0).capturedDraft), !useId);
}

test('independent recovery receipts activate a trial and the audit omits private prompts', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'learning-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  execFileSync('git', ['init', '-q'], { cwd: root });
  const invoke = (plugin: string, tool: string, ...args: string[]) => {
    const bin = join(process.env.CRAFT_PLUGIN_BUILD!, `craft-${plugin}`, 'bin', `${tool}.mjs`);
    return JSON.parse(execFileSync(process.execPath, [bin, ...args], {
      cwd: root, timeout: 10000, input: '', encoding: 'utf8', env: isolatedEnv(root),
    }));
  };
  const ctx = (...args: string[]) => invoke('context', 'craft-ctx', ...args, '--json');
  const marker = 'synthetic-private-failure';
  const tmp = join(root, '.craft', 'tmp');
  const at = new Date().toISOString();
  const folder = join(tmp, 'tasks', 'old');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'verify-last.json'), JSON.stringify({ at, taskId: 'old', diffHash: 'legacy',
    ok: true, status: 'pass', antiGaming: true, recoveredFromFailure: true, mutatedDuringRun: false, testCommands: ['node --test'] }));
  writeFileSync(join(tmp, 'ctx-drafts.jsonl'), JSON.stringify({ taskId: 'old', at, command: 'node --test', headline: marker }));
  assert.equal(ctx('learn', '--task', 'old').trial, undefined);
  recoveryCheck(root, 'alpha', marker);
  const { trial } = ctx('learn', '--task', 'alpha');
  assert.equal(trial.trustState, 'trial');
  const { useId } = ctx('use', '--task', 'beta', '--id', trial.id, '--action', 'replay');
  recoveryCheck(root, 'beta', marker, useId);
  ctx('learn', '--task', 'beta');
  const first = ctx('history', trial.id);
  assert.equal(first.entry.trustState, 'active');
  assert.equal(first.entry.hitCount, 1);
  assert.equal(first.feedbacks.length, 1);
  assert.equal(first.feedbacks[0].useId, useId);
  ctx('learn', '--task', 'alpha');
  ctx('learn', '--task', 'beta');
  assert.equal(ctx('feedback', '--from-verify', '--task', 'beta').skipped, true);
  const { entry: learned, feedbacks } = ctx('history', trial.id);
  assert.equal(learned.hitCount, 1);
  assert.equal(learned.trustState, 'active');
  assert.deepEqual(feedbacks, first.feedbacks);
  assert.deepEqual(learned.evidenceRefs, first.entry.evidenceRefs);
  assert.ok(JSON.stringify(ctx('search', '回归验证', '--task', 'gamma')).includes(trial.id));
  const session = 'session.jsonl';
  writeFileSync(join(root, session), JSON.stringify({ type: 'USER_INPUT', text: `password=${marker}` }));
  const audit = invoke('usage', 'craft-usage', 'audit', session, '--json');
  const report = JSON.stringify({ learned, audit });
  assert.ok(!report.includes(marker));
  writeFileSync(join(root, 'report.json'), report);
  assert.equal(invoke('datasec', 'hook', 'flow', 'report', '--file', 'report.json').decision, 'clear');
});

test('packaged delivery plans tests and observes actual Slim rereads without granting verification', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'planning-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root });
  git('init', '-q', '-b', 'feature');
  git('-c', 'user.name=fixture', '-c', 'user.email=test-local', 'commit', '-qm', 'base', '--allow-empty');
  // Trace must be ON for this replay: it measures actual Slim expansions via trace records.
  const env = isolatedEnv(root, { SC_TASK_ID: 'planning', CRAFT_TRACE: 'on' });
  const invoke = (plugin: string, tool: string, args: string[], input = '') => {
    const file = join(process.env.CRAFT_PLUGIN_BUILD!, 'craft-' + plugin, 'bin', tool + '.mjs');
    return execFileSync(process.execPath, [file, ...args], { cwd: root, input, encoding: 'utf8', timeout: 30000, env });
  };
  const delivery = () => JSON.parse(invoke('super-code', 'craft-delivery', ['run', '--json']));
  const plan = invoke('super-code', 'craft-classify', ['--gate', 'plan', '--mode', 'manual', '--approve-plan',
    '--task-id', 'planning', '--files', 'pricing.ts,receipt.test.ts', '--acceptance', 'receipt', '--json']);
  assert.equal(JSON.parse(plan).action, 'IMPLEMENT');
  writeFileSync(join(root, 'pricing.ts'), 'export function computeTax() { return 1; }');
  writeFileSync(join(root, 'receipt.test.ts'), 'computeTax(); throw Error("must not run");');
  // craft-classify records lifecycle: true by default for code files; complete the
  // non-native pre-implementation stages before delivery reaches test mapping.
  for (const expected of ['requirements', 'design', 'outcomes']) {
    const next = JSON.parse(invoke('super-code', 'craft-delivery', ['advance', '--json']));
    assert.equal(next.action, expected, JSON.stringify(next));
    const row = next.stage;
    invoke('super-code', 'craft-delivery', ['stage', '--actor', 'author', '--data', JSON.stringify({
      stage: row.stage,
      binding: row.binding,
      evidence: row.criteria.map((item: string) => `${item} 已核实查询本人订单，拒绝其他用户访问`),
      result: 'pass',
    })]);
  }
  const first = delivery();
  assert.equal(first.action, 'map');
  assert.deepEqual(first.impact.candidates, ['receipt.test.ts']);
  const slim = (args: string[], input = '') => invoke('slim', 'craft-slim', args, input);
  // Explicitly request a cache for this replay; the automatic hook does not retain raw output.
  const log = JSON.parse(slim(['--json', '--save'], 'ready for retry\n'.repeat(800)));
  assert.ok(log.rawPath, JSON.stringify(log));
  for (const range of ['1:4', '20:22']) {
    assert.match(slim(['--expand', log.rawPath, '--lines', range]), /ready for retry/u);
  }
  const costs = JSON.parse(invoke('usage', 'craft-usage', ['trace', '--plugin', 'craft-slim', '--json']));
  const next = delivery();
  assert.equal(next.action, 'map');
  assert.equal(next.stop, 'no_progress');
  assert.equal(next.optimization.expansions, 2);
  assert.deepEqual(next.optimization, costs.tasks[0].optimization);
  assert.equal(next.collaboration.task_hash, costs.tasks[0].task_hash);
  assert.equal(next.collaboration.signals.verification.source, 'unknown');
});

test('three packaged hosts share one adoption and a real local test receipt, with reversible counterexamples', t => {
  const root = mkdtempSync(join(tmpdir(), 'experience-hosts-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const env = isolatedEnv(root, { SC_TASK_ID: 'original-lesson' });
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, env });
  git('init', '-q');
  git('-c', 'user.name=fixture', '-c', 'user.email=test-local', 'commit', '--allow-empty', '-qm', 'start');
  const invoke = (plugin: string, name: string, args: string[], input = '') => {
    const script = join(process.env.CRAFT_PLUGIN_BUILD!, 'craft-' + plugin, 'bin', name + '.mjs');
    const child = spawnSync(process.execPath, [script, ...args], { cwd: root, env, input, timeout: 30000, encoding: 'utf8' });
    assert.equal(child.status, 0, child.stderr + child.stdout);
    return child.stdout;
  };
  const ctx = (...args: string[]) => JSON.parse(invoke('context', 'craft-ctx', [...args, '--json']));
  const { entry } = ctx('upsert', '--member', 'experience', '--kind', 'procedure', '--summary', 'orchid retry',
    '--conclusion', 'retry orchid', '--boundary', 'local', '--verify', 'check retry count', '--verified', '--confirm-user');
  env.SC_TASK_ID = 'shared-usage';
  env.SC_SESSION_ID = 'shared';
  for (const host of ['claude', 'codex', 'antigravity']) {
    const payload = JSON.stringify({ cwd: root, prompt: 'orchid', lastUserInput: 'orchid', workspacePaths: [root], session_id: 'shared' });
    assert.match(invoke('context', 'craft-ctx-hook', [host], payload), /orchid/u);
    assert.deepEqual(JSON.parse(invoke('context', 'craft-ctx-hook', [host], payload)), {});
  }
  const quality = () => ctx('quality', '--id', entry.id, '--revision', '1');
  assert.equal(quality().displayed, 1);
  assert.deepEqual(quality().hosts, ['antigravity', 'claude', 'codex']);
  const { useId } = ctx('use', '--id', entry.id, '--action', 'check', '--task', env.SC_TASK_ID!);
  ctx('feedback', '--use-id', useId, '--outcome', 'hit', '--evidence-id', 'manual');
  assert.equal(quality().verified, 0);
  writeFileSync(join(root, 'retry.js'), 'module.exports = count => count === 2;');
  writeFileSync(join(root, 'retry.test.js'), `const test = require('node:test'); const assert = require('node:assert/strict');
    const retry = require('./retry.js');
    test('orchid retries once', () => { assert.equal(retry(1), false); assert.equal(retry(2), true); });`);
  const check = JSON.parse(invoke('super-code', 'craft-verify', ['--cmd', 'node --test retry.test.js', '--mode', 'test', '--anti-gaming', '--ctx-use-id', useId, '--task-id', env.SC_TASK_ID!, '--json']));
  assert.equal(check.checks.behavior, 'pass', JSON.stringify(check));
  const feedback = ctx('feedback', '--from-verify', '--task', env.SC_TASK_ID!);
  ctx('feedback', '--from-verify', '--task', env.SC_TASK_ID!);
  const proof = quality();
  assert.equal(proof.adopted, 1);
  assert.equal(proof.verifiedPass, 1, JSON.stringify({ check, feedback, proof }));
  const wrong = ctx('feedback', '--use-id', useId, '--outcome', 'misleading', '--counter-example', 'duplicate action', '--evidence-id', 'duplicate');
  assert.equal(wrong.paused, true);
  assert.equal(quality().verifiedPass, 0);
  assert.equal(quality().failed, 1);
  ctx('revoke', '--id', entry.id, '--event', wrong.eventId);
  assert.equal(quality().verifiedPass, 1);
  assert.equal(quality().revoked, 1);
});

test('normal recall reconciles a repair, records one independent adoption and blocks stale source use', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'auto-learning-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  execFileSync('git', ['init', '-q'], { cwd: root });
  const dir = join(process.env.CRAFT_PLUGIN_BUILD!, 'craft-context/bin');
  const env = isolatedEnv(root, { SC_TASK_ID: 'repair' });
  const ctx = (...args: string[]) => JSON.parse(execFileSync(process.execPath, [join(dir, 'craft-ctx.mjs'), ...args, '--json'],
    { cwd: root, env, timeout: 10000, encoding: 'utf8' }));
  const recall = () => execFileSync(process.execPath, [join(dir, 'craft-ctx-hook.mjs'), 'codex'], {
    cwd: root,
    env,
    timeout: 10000,
    encoding: 'utf8',
    input: JSON.stringify({ cwd: root, prompt: '回归验证' }),
  });
  recoveryCheck(root, env.SC_TASK_ID!, 'private-probe');
  assert.doesNotMatch(recall(), /private-probe/u);
  assert.equal(ctx('reconcile', '--task', 'repair').capture, 'unchanged');
  const trial = ctx('search', '回归验证').items[0].entry;
  assert.equal(trial.trustState, 'trial');
  env.SC_TASK_ID = 'adoption';
  const { useId } = ctx('use', '--task', 'adoption', '--id', trial.id, '--action', 'check');
  recoveryCheck(root, env.SC_TASK_ID, 'private-probe', useId);
  recall();
  recall();
  assert.equal(ctx('show', trial.id).entry.hitCount, 1);
  assert.equal(ctx('show', trial.id).entry.trustState, 'active');
  writeFileSync(join(root, 'rule.ts'), 'export const amountLimit = 1;\n');
  // A verified, source-cited knowledge entry (quote must match both summary and file content).
  const added = ctx('upsert', '--member', 'knowledge', '--kind', 'rule', '--summary', 'amountLimit',
    '--conclusion', 'amountLimit', '--boundary', 'test', '--verify', 'local', '--verified', '--path', 'rule.ts');
  assert.equal(added.entry.trustState, 'active', JSON.stringify(added));
  assert.equal(ctx('reconcile', '--task', 'adoption').direct, 0);
  writeFileSync(join(root, 'rule.ts'), 'export const amountLimit = 2;\n');
  assert.equal(ctx('reconcile', '--task', 'adoption').direct, 1);
});
