import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

test('six standalone packages share advisory data without loading another provider', t => {
  const build = process.env.CRAFT_PLUGIN_BUILD;
  assert.ok(build && path.isAbsolute(build));
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'craft-standalone-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'project');
  fs.mkdirSync(root);
  const env: NodeJS.ProcessEnv = { HOME: dir,
    USERPROFILE: dir,
    PATH: process.env.PATH,
    CRAFT_DATA_DIR: path.join(dir, 'craft-data'),
    TMPDIR: dir,
    SC_TASK_ID: 'fixture',
    CODEX_HOME: dir,
    CLAUDE_CONFIG_DIR: dir,
    ANTIGRAVITY_DATA_DIR: dir };
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, env });
  git('init', '-q');
  fs.writeFileSync(path.join(root, 'app.ts'), 'export function example() { return 7; }\n');
  git('add', '.');
  git('-c', 'user.name=fixture', '-c', 'user.email=test-local', 'commit', '-qm', 'base');
  const only = path.join(dir, 'only');
  const install = (name: string) => {
    fs.rmSync(only, { recursive: true, force: true });
    fs.cpSync(path.join(build, 'craft-' + name), only, { recursive: true });
  };
  const run = (cmd: string, args: string[], input = '') => {
    const result = spawnSync(process.execPath, [path.join(only, 'bin', cmd + '.mjs'), ...args], {
      env, cwd: root, input, encoding: 'utf8', timeout: 15000,
    });
    assert.equal(result.status, 0, cmd + ' ' + result.stderr);
    return result.stdout;
  };
  const doctor = () => JSON.parse(run('craft-doctor', ['codex'])).collaboration;
  install('slim');
  assert.ok(Object.values(doctor().signals).every((row: any) => row.source === 'unknown'));
  run('craft-slim', ['--no-save', '--json'], 'progress\n'.repeat(1000));
  install('context');
  run('craft-ctx-hook', ['claude'], JSON.stringify({ hook_event_name: 'UserPromptSubmit', prompt: 'fixture', cwd: root }));
  install('codebase');
  run('craft-cb', ['impact', 'example', '--json']);
  install('super-code');
  run('craft-verify', ['--root', root, '--cmd', 'node --version', '--no-anti-gaming']);
  install('datasec');
  const email = ['fixture', 'example.invalid'].join('@');
  const preInput = JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 's1', tool_name: 'Bash', tool_input: { command: 'echo ' + email }, cwd: root });
  const postInput = JSON.stringify({ hook_event_name: 'PostToolUse', session_id: 's1', tool_name: 'Bash', tool_response: email, cwd: root });
  // ADR-0005: redaction in place, never permissionDecision / prompt block.
  const preOut = JSON.parse(run('hook', ['claude', 'PreToolUse'], preInput));
  assert.equal(preOut.hookSpecificOutput?.permissionDecision, undefined);
  assert.ok(preOut.hookSpecificOutput?.updatedInput);
  assert.ok(!JSON.stringify(preOut).includes(email));
  const postOut = JSON.parse(run('hook', ['claude', 'PostToolUse'], postInput));
  assert.ok(!JSON.stringify(postOut).includes(email));
  assert.ok(postOut.hookSpecificOutput?.updatedToolOutput);
  install('usage');
  fs.mkdirSync(path.join(dir, 'sessions'));
  fs.writeFileSync(path.join(dir, 'sessions/log.jsonl'), JSON.stringify({
    type: 'token_usage_record',
    timestamp: new Date().toISOString(),
    payload: { response_id: 'id', task_id: 'fixture', usage: { input_tokens: 12 } },
  }));
  const summary = JSON.parse(run('craft-usage', ['task', 'fixture', '--host', 'codex'])).collaboration;
  assert.equal(summary.signals.usage.counts.inputTokens, 12);
  for (const role of ['recall', 'impact', 'compression', 'protection', 'verification']) {
    assert.equal(summary.signals[role].source, 'trace', role);
  }
  const replacement = path.join(dir, 'foreign.json');
  fs.writeFileSync(replacement, JSON.stringify({ schema: 'craft.observation.v1',
    role: 'impact',
    task_hash: summary.task_hash,
    at: new Date().toISOString(),
    counts: { callers: 88 } }));
  env.CRAFT_TASK_PROVIDERS = JSON.stringify({ impact: replacement, usage: false });
  assert.deepEqual(doctor().signals.impact, { source: 'external', counts: { callers: 88 } });
  assert.equal(doctor().signals.usage.source, 'disabled');
  fs.writeFileSync(replacement, 'throw new Error("never execute this file")');
  assert.equal(doctor().signals.impact.source, 'unavailable');
  // ADR-0005: DataSec redacts in place, never denies; protection activity shows as redactions.
  assert.equal(doctor().signals.protection.counts.denials, 0);
  assert.equal(doctor().signals.protection.counts.redactions, 2);
  assert.equal(JSON.parse(run('craft-usage', ['task', 'fixture'])).tokens.input_tokens, 12);
  install('datasec');
  env.CRAFT_TASK_PROVIDERS = JSON.stringify({ protection: false, verification: replacement });
  const preOutFinal = JSON.parse(run('hook', ['claude', 'PreToolUse'], preInput));
  assert.equal(preOutFinal.hookSpecificOutput?.permissionDecision, undefined);
  assert.ok(!JSON.stringify(preOutFinal).includes(email));
  const postOutFinal = JSON.parse(run('hook', ['claude', 'PostToolUse'], postInput));
  assert.ok(!JSON.stringify(postOutFinal).includes(email));
});
