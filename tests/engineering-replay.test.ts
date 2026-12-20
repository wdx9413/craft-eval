import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

test('held-out partial failure: local observation, source lookup and report inspection', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'held-out-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const run = (plugin: string, bin: string, args: string[], input: string) => {
    const script = join(process.env.CRAFT_PLUGIN_BUILD!, `craft-${plugin}`, 'bin', `${bin}.mjs`);
    const child = spawnSync(process.execPath, [script, ...args], {
      input, cwd: root, encoding: 'utf8', timeout: 10000, env: { HOME: root, PATH: process.env.PATH, SC_TASK_ID: 'incident' },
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
    cwd: root, input: raw, encoding: 'utf8', timeout: 10000, env: { HOME: root, PATH: process.env.PATH, CRAFT_SLIM_FOCUS: 'src/223' },
  });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /ERROR x.ts:24/);
  assert.match(result.stdout, /compiled src\/223/);
  assert.ok(result.stdout.length < raw.length);
});

test('independent recovery receipts activate a trial and the audit omits private prompts', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'learning-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  execFileSync('git', ['init', '-q'], { cwd: root });
  const invoke = (plugin: string, tool: string, ...args: string[]) => {
    const bin = join(process.env.CRAFT_PLUGIN_BUILD!, `craft-${plugin}`, 'bin', `${tool}.mjs`);
    return JSON.parse(execFileSync(process.execPath, [bin, ...args], {
      cwd: root, timeout: 10000, input: '', encoding: 'utf8', env: { PATH: process.env.PATH, HOME: root },
    }));
  };
  const ctx = (...args: string[]) => invoke('context', 'craft-ctx', ...args, '--json');
  const marker = 'synthetic-private-failure';
  const at = new Date().toISOString();
  const tmp = join(root, '.craft', 'tmp');
  const receipt = (taskId: string, verifiedAt: string, ctxUseId?: string) => {
    const dir = join(tmp, 'tasks', taskId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'verify-last.json'), JSON.stringify({ at: verifiedAt,
      taskId,
      ctxUseId,
      recoveredFromFailure: !ctxUseId,
      ok: true,
      status: 'pass',
      antiGaming: true,
      mutatedDuringRun: false,
      diffHash: `held-out-${taskId}`,
      testCommands: ['node --test'] }));
  };
  receipt('alpha', at);
  writeFileSync(join(tmp, 'ctx-drafts.jsonl'), JSON.stringify({ taskId: 'alpha', at, command: 'node --test', headline: marker }));
  const { trial } = ctx('learn', '--task', 'alpha');
  assert.equal(trial.trustState, 'trial');
  const { useId } = ctx('use', '--task', 'beta', '--id', trial.id, '--action', 'replay');
  receipt('beta', new Date().toISOString(), useId);
  ctx('learn', '--task', 'beta');
  const learned = ctx('show', trial.id).entry;
  assert.equal(learned.trustState, 'active');
  assert.ok(JSON.stringify(ctx('search', '回归验证', '--task', 'gamma')).includes(trial.id));
  const session = 'session.jsonl';
  writeFileSync(join(root, session), JSON.stringify({ type: 'USER_INPUT', text: `password=${marker}` }));
  const audit = invoke('usage', 'craft-usage', 'audit', session, '--json');
  const report = JSON.stringify({ learned, audit });
  assert.ok(!report.includes(marker));
  writeFileSync(join(root, 'report.json'), report);
  assert.equal(invoke('datasec', 'hook', 'flow', 'report', '--file', 'report.json').decision, 'clear');
});
