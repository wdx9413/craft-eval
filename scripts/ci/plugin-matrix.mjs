import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { contact, hosts as allHosts, plugins as names, groups, replayPreToolUse } from '../../src/host-protocol.ts';
import { checkPluginTree } from '../../src/plugin-tree.ts';

const build = process.env.CRAFT_PLUGIN_BUILD;
const market = process.env.CRAFT_MARKETPLACE;
assert.ok(build && path.isAbsolute(build), 'Set absolute CRAFT_PLUGIN_BUILD path');
assert.ok(!market || path.isAbsolute(market), 'Expected absolute CRAFT_MARKETPLACE path');
const selected = new Set(process.argv.slice(2));
const hosts = allHosts.filter(host => !selected.size || selected.has(host));
assert.ok(!selected.size || selected.size === hosts.length, 'Unknown host selection');
const pkg = (root, name) => path.join(root, `craft-${name}`);
const versionOf = file => JSON.parse(fs.readFileSync(file, 'utf8')).version;
const version = versionOf(path.join(pkg(build, names[0]), '.claude-plugin/plugin.json'));
assert.match(version, /^\d+\.\d+\.\d+$/u);
const release = market && JSON.parse(fs.readFileSync(path.join(market, 'release.json'), 'utf8'));
if (market) {
  assert.equal(release.version, version);
  const { sourceProvenance } = await import('../../../craft-marketplace/scripts/source-provenance.mjs');
  for (const name of ['craft-common', 'craft-capability']) {
    const source = sourceProvenance(path.resolve(build, '../../..', name), version);
    const recorded = release.build_inputs.find(item => item.name === name);
    assert.equal(recorded.commit, source.source_commit);
    assert.equal(recorded.snapshot, source.source_tree_digest);
  }
  assert.equal(versionOf(path.resolve(build, '../../package.json')), version);
  for (const dir of ['.agents/plugins', '.claude-plugin']) {
    assert.equal(versionOf(path.join(market, dir, 'marketplace.json')), version);
  }
}
const report = { version, node: process.version, model: null, runtime: 'local-replay', native: 'unverified',
  marketplace: market ? 'matched' : 'unchecked', causal: false, payloadDigests: {}, rows: [] };
function digest(root) {
  const hash = createHash('sha256');
  assert.ok(fs.lstatSync(root).isDirectory());
  for (const file of fs.readdirSync(root, { recursive: true }).map(f => f.split(path.sep).join('/')).sort()) {
    const full = path.join(root, file);
    const stat = fs.lstatSync(full);
    if (stat.isDirectory()) continue;
    assert.ok(stat.isFile());
    hash.update(file).update('\0').update(fs.readFileSync(full));
  }
  return hash.digest('hex');
}
function run(name, file, args, input, cwd) {
  const child = spawnSync(process.execPath, [path.join(pkg(build, name), 'bin', `${file}.mjs`), ...args], {
    cwd, input, encoding: 'utf8', timeout: 10000, windowsHide: true,
    env: {
      PATH: process.env.PATH,
      HOME: cwd, USERPROFILE: cwd, TMPDIR: cwd, TMP: cwd, TEMP: cwd,
      CRAFT_DATA_DIR: path.join(cwd, '.craft-data'),
      CRAFT_DATASEC_DIR: path.join(cwd, '.craft-datasec'),
      CRAFT_TRACE: 'off',
    },
  });
  assert.equal(child.status, 0, `${name}/${file} failed`);
  return JSON.parse(child.stdout);
}

function checkOtherEvents(host, cwd) {
  const hook = (event, data) => run('datasec', 'hook', [host, event], JSON.stringify(data), cwd);
  if (host === 'antigravity') {
    assert.deepEqual(hook('PreInvocation', { lastUserInput: contact }), {});
    assert.deepEqual(hook('PostToolUse', { toolResult: { error: contact } }), {});
    return;
  }
  const base = { cwd, session_id: 'fixture' };
  assert.deepEqual(hook('UserPromptSubmit', { ...base, hook_event_name: 'UserPromptSubmit', prompt: contact }), {});
  const post = hook('PostToolUse', { ...base, hook_event_name: 'PostToolUse', tool_response: contact });
  if (host === 'claude') {
    assert.notEqual(hook('PostToolUseFailure', { error: contact }).continue, false);
    assert.ok(post.hookSpecificOutput?.updatedToolOutput !== undefined);
  } else {
    assert.equal(post.decision, 'block');
    assert.equal(typeof post.reason, 'string');
    assert.match(post.reason, /f\*+@example\.invalid/u);
  }
  assert.ok(!JSON.stringify(post).includes(contact));
  assert.equal(post.hookSpecificOutput?.permissionDecision, undefined);
}

for (const name of names) {
  const root = pkg(build, name);
  report.payloadDigests[name] = digest(root);
  for (const host of allHosts) assert.equal(versionOf(path.join(root, `.${host}-plugin`, 'plugin.json')), version);
  if (market) {
    const expected = release.cli_plugins[`craft-${name}`].payload_digest;
    assert.equal(report.payloadDigests[name], expected);
    assert.equal(digest(pkg(path.join(market, 'plugins'), name)), expected);
  }
}
const candidate = process.env.CRAFT_PLUGIN_GIT;
if (candidate) {
  assert.ok(path.isAbsolute(candidate), 'Expected absolute CRAFT_PLUGIN_GIT path');
  report.git = checkPluginTree(candidate, build);
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'craft-matrix-'));
try {
  const outcomes = new Map();
  for (const host of hosts) {
    for (const group of groups) {
      const cwd = fs.mkdtempSync(path.join(tmp, 'case-'));
      const started = performance.now();
      const degraded = [];
      for (const name of group) {
        const result = run(name, 'craft-doctor', [host], '', cwd).reports[0];
        assert.equal(result.version, version);
        assert.equal(result.name, `craft-${name}`);
        assert.ok(['configured', 'degraded'].includes(result.status));
        if (result.status === 'degraded') degraded.push(name);
        if (name === 'context') {
          const prompt = host === 'antigravity'
            ? { hookEventName: 'PreInvocation', invocationNum: 0, lastUserInput: 'fixture', workspacePaths: [cwd] }
            : { hook_event_name: 'UserPromptSubmit', prompt: 'fixture', cwd };
          assert.deepEqual(run(name, 'craft-ctx-hook', [host], JSON.stringify(prompt), cwd), {});
        }
        if (name === 'slim') {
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
      const replay = replayPreToolUse(host, group, cwd, (name, input) => {
        if (name === 'datasec') return run(name, 'hook', [host, 'PreToolUse'], input, cwd);
        const bin = name === 'slim' ? 'craft-slim-hook' : 'bash-guard';
        return run(name, bin, ['--host', host], input, cwd);
      });
      assert.equal(replay.redacted, group.includes('datasec'));
      if (replay.redacted) checkOtherEvents(host, cwd);
      // Compare the effective command across hosts and both full installation orders.
      const key = [...group].sort().join(',');
      if (outcomes.has(key)) assert.equal(replay.finalCommandDigest, outcomes.get(key));
      outcomes.set(key, replay.finalCommandDigest);
      report.rows.push({ host, group, degraded, ...replay, ms: Math.round(performance.now() - started), native: 'unverified' });
    }
  }
  console.log(JSON.stringify(report, null, 2));
} finally { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }); }
