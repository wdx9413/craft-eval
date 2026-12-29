import assert from 'node:assert/strict';
import test from 'node:test';
import { hosts, groups, plugins, replayPreToolUse } from '../src/host-protocol.js';

test('18 ordered groups per host include empty, forward and reverse install orders', () => {
  assert.deepEqual(hosts, ['claude', 'codex', 'antigravity']);
  assert.equal(new Set(groups.map(group => group.join(','))).size, 18);
  assert.equal(groups.filter(group => group.length === 0).length, 1);
  assert.equal(groups.filter(group => group.length === 5).length, 6);
  assert.equal(groups.filter(group => group.length === 1).length, 6);
});

for (const host of ['claude', 'codex', 'antigravity']) {
  test(`${host} forwards each rewrite and preserves the host envelope in both orders`, () => {
    const ag = host === 'antigravity';
    const masked = 'git log --grep=f******@example.invalid';
    const raw = ['git log --grep=fixture', 'example.invalid'].join('@');
    const reply = ag ? { overwrite: { CommandLine: masked } } : {
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: host === 'codex' ? 'allow' : undefined, updatedInput: { command: masked } },
    };
    const run = (order: string[]) => {
      const received: string[] = [];
      const result = replayPreToolUse(host, order, 'sandbox', (plugin, input) => {
        const event = JSON.parse(input);
        assert.equal(ag ? event.workspacePaths[0] : event.cwd, 'sandbox');
        received.push(ag ? event.toolCall.args.CommandLine : event.tool_input.command);
        return plugin === 'datasec' ? reply : {};
      });
      assert.equal(result.redacted, true);
      assert.equal(result.blocked, false);
      assert.doesNotMatch(JSON.stringify(result), /example.invalid/u);
      return { received, result };
    };
    const forward = run(plugins);
    const reverse = run([...plugins].reverse());
    assert.deepEqual(forward.received, [raw, masked, masked]);
    assert.deepEqual(reverse.received, [raw, raw, raw]);
    assert.deepEqual(forward.result.steps.map(s => s.plugin), ['datasec', 'slim', 'super-code']);
    assert.equal(forward.result.steps[0]!.output, forward.result.steps[1]!.input);
    assert.equal(forward.result.finalCommandDigest, reverse.result.finalCommandDigest);
    assert.equal(replayPreToolUse(host, [], 'sandbox', () => assert.fail()).redacted, false);
    for (const incorrect of [null, [], {}, { decision: 'deny' }, { continue: false },
      { hookSpecificOutput: { permissionDecision: 'allow' } }, { overwrite: { CommandLine: raw } },
      { hookSpecificOutput: { updatedInput: { command: raw } } }, { ...reply, detail: raw }]) {
      assert.throws(() => replayPreToolUse(host, ['datasec'], 'sandbox', () => incorrect), /PreToolUse/u);
    }
    assert.throws(() => replayPreToolUse(host, ['slim'], 'sandbox', () => reply), /PreToolUse/u);
  });
}

test('Codex allow is bound to the exact DataSec command rewrite', () => {
  const updatedInput = { command: 'git log --grep=f*@example.invalid' };
  const valid = { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput };
  const check = (host: string, plugin: string, hookSpecificOutput: object) =>
    replayPreToolUse(host, [plugin], 'sandbox', () => ({ hookSpecificOutput }));
  for (const change of [{ permissionDecision: undefined }, { permissionDecision: 'deny' },
    { hookEventName: 'Other' }, { updatedInput: { ...updatedInput, extra: true } },
    { updatedInput: { command: updatedInput.command + ' --all' } }]) {
    assert.throws(() => check('codex', 'datasec', { ...valid, ...change }), /PreToolUse/u);
  }
  assert.throws(() => check('claude', 'datasec', valid), /PreToolUse/u);
  assert.throws(() => check('codex', 'slim', { permissionDecision: 'allow' }), /PreToolUse/u);
});
