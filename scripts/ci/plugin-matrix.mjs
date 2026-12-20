import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const build = process.env.CRAFT_PLUGIN_BUILD;
const market = process.env.CRAFT_MARKETPLACE;
assert.ok(build && market && path.isAbsolute(build) && path.isAbsolute(market),
  'Set absolute CRAFT_PLUGIN_BUILD and CRAFT_MARKETPLACE paths');
const release = JSON.parse(fs.readFileSync(path.join(market, 'release.json'), 'utf8'));
const { sourceProvenance } = await import('../../../craft-marketplace/scripts/source-provenance.mjs');
for (const name of ['craft-common', 'craft-capability']) {
  const repo = path.resolve(build, '../../..', name);
  const source = sourceProvenance(repo, release.version);
  const recorded = release.build_inputs.find((item) => item.name === name);
  assert.equal(recorded.commit, source.source_commit);
  assert.equal(recorded.snapshot, source.source_tree_digest);
}
const names = ['codebase', 'context', 'datasec', 'slim', 'super-code', 'usage'];
const selected = new Set(process.argv.slice(2));
const hosts = ['claude', 'codex', 'antigravity'].filter(host => !selected.size || selected.has(host));
assert.ok(!selected.size || selected.size === hosts.length, 'Unknown host selection');
const groups = [[], ...names.map((n) => [n]), ['context', 'super-code'], ['super-code', 'slim', 'datasec'],
  ['context', 'codebase', 'usage'], names, [...names].reverse(), ...names.map((missing) => names.filter((name) => name !== missing))];
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'craft-matrix-'));
const report = { version: release.version, node: process.version, model: null, runtime: 'local-replay', rows: [] };
const pkg = (root, name) => path.join(root, `craft-${name}`);
function digest(root) {
  const hash = createHash('sha256');
  for (const file of fs.readdirSync(root, { recursive: true }).sort()) {
    const full = path.join(root, file);
    const stat = fs.lstatSync(full);
    if (stat.isDirectory()) continue;
    assert.ok(stat.isFile());
    hash.update(file.split(path.sep).join('/')).update('\0').update(fs.readFileSync(full));
  }
  return hash.digest('hex');
}
function run(name, file, args, input, cwd) {
  const child = spawnSync(process.execPath, [path.join(pkg(build, name), 'bin', `${file}.mjs`), ...args], {
    cwd, input, encoding: 'utf8', timeout: 10000, env: { PATH: process.env.PATH, HOME: cwd, TMPDIR: cwd },
  });
  assert.equal(child.status, 0, `${name}/${file} failed`);
  return JSON.parse(child.stdout);
}
try {
  const versionOf = (file) => JSON.parse(fs.readFileSync(file, 'utf8')).version;
  assert.match(release.version, /^\d+\.\d+\.\d+$/u);
  assert.equal(release.version, versionOf(path.resolve(build, '../../package.json')));
  for (const dir of ['.agents/plugins', '.claude-plugin']) {
    assert.equal(versionOf(path.join(market, dir, 'marketplace.json')), release.version);
  }
  for (const name of names) {
    for (const host of ['claude', 'codex', 'antigravity']) {
      const file = path.join(pkg(build, name), `.${host}-plugin`, 'plugin.json');
      assert.equal(versionOf(file), release.version);
    }
    const expected = release.cli_plugins[`craft-${name}`].payload_digest;
    assert.equal(digest(pkg(build, name)), expected);
    assert.equal(digest(pkg(path.join(market, 'plugins'), name)), expected);
  }
  for (const host of hosts) {
    for (const group of groups) {
      const cwd = fs.mkdtempSync(path.join(tmp, 'case-'));
      const started = performance.now();
      const ag = host === 'antigravity';
      const contact = ['fixture', 'example.invalid'].join('@');
      const command = 'git log --grep=' + contact;
      const input = JSON.stringify(ag ? { hookEventName: 'PreToolUse',
        workspacePaths: [cwd],
        conversationId: 'fixture',
        toolCall: { name: 'run_command', args: { CommandLine: command } } } :
        { session_id: 'fixture', hook_event_name: 'PreToolUse', cwd, tool_name: 'Bash', tool_input: { command } });
      let blocked = false;
      for (const name of group) {
        const result = run(name, 'craft-doctor', [host], '', cwd).reports[0];
        assert.equal(result.version, release.version);
        assert.equal(result.name, `craft-${name}`);
        assert.ok(['configured', 'degraded'].includes(result.status));
        if (name === 'datasec') {
          const guard = run(name, 'hook', [host, 'PreToolUse'], input, cwd);
          blocked = (guard.decision ?? guard.hookSpecificOutput?.permissionDecision) === 'deny';
          assert.ok(blocked);
          assert.ok(!JSON.stringify(guard).includes(contact));
          if (host === 'claude') {
            const failure = run(name, 'hook', [host, 'PostToolUseFailure'], JSON.stringify({ error: contact }), cwd);
            assert.equal(failure.continue, false);
            assert.ok(!JSON.stringify(failure).includes(contact));
          }
          if (ag) {
            for (const [event, payload] of [['PreInvocation', { lastUserInput: contact }],
              ['PostToolUse', { toolResult: { error: contact } }]]) {
              const response = run(name, 'hook', [host, event], JSON.stringify(payload), cwd);
              assert.equal(response.decision, 'deny');
              assert.ok(!JSON.stringify(response).includes(contact));
            }
          } else {
            for (const event of ['UserPromptSubmit', 'PostToolUse']) {
              const value = contact;
              const output = run(name, 'hook', [host, event], JSON.stringify({ cwd,
                session_id: 'fixture',
                hook_event_name: event,
                prompt: value,
                tool_response: value }), cwd);
              assert.ok(output.decision === 'block' || output.hookSpecificOutput?.updatedToolOutput);
              assert.ok(!JSON.stringify(output).includes(contact));
            }
          }
        }
        if (name === 'context') {
          const prompt = ag ? { hookEventName: 'PreInvocation', invocationNum: 0, lastUserInput: 'fixture', workspacePaths: [cwd] }
            : { hook_event_name: 'UserPromptSubmit', prompt: 'fixture', cwd };
          assert.deepEqual(run(name, 'craft-ctx-hook', [host], JSON.stringify(prompt), cwd), {});
        }
        if (name === 'super-code') run(name, 'bash-guard', ['--host', host], input, cwd);
        if (name === 'slim') {
          const rewrite = run(name, 'craft-slim-hook', ['--host', host], input, cwd);
          assert.deepEqual(rewrite, {});
          const output = run(name, 'craft-slim', ['--json'], (contact + '\n').repeat(120), cwd);
          assert.equal(output.rawPath, null);
          assert.ok(!output.text.includes(contact));
        }
        if (name === 'usage') assert.equal(run(name, 'craft-usage', ['trace', '--json'], '', cwd).days, 7);
        if (name === 'codebase') {
          fs.writeFileSync(path.join(cwd, 'fixture.ts'), 'export function example() { return 7; }');
          assert.ok(run(name, 'craft-cb', ['symbol', 'example', '--json'], '', cwd).lines.length);
        }
      }
      report.rows.push({ host, group, blocked, ms: Math.round(performance.now() - started), native: 'unverified' });
    }
  }
  console.log(JSON.stringify(report, null, 2));
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
