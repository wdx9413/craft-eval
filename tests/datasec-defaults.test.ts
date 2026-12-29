import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

// Real packaged hooks with synthetic host envelopes. This checks protocol behavior only.
// Codex pairs updatedInput with allow. Unchanged requests must never emit it.
for (const host of ['codex', 'claude', 'antigravity']) {
  test(host + ' redacts contact text in place while extra rules and attachment checks are opt-in', (t) => {
    const cwd = mkdtempSync(join(tmpdir(), 'contact-check-'));
    t.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 5 }));
    const hook = join(process.env.CRAFT_PLUGIN_BUILD!, 'craft-datasec/bin/hook.mjs');
    const native = host === 'antigravity';
    const preEvent = 'PreToolUse';
    const invoke = (event: string, payload: Record<string, unknown>, settings: Record<string, string> = {}) => {
      const result = execFileSync(process.execPath, [hook, host, event], {
        cwd,
        encoding: 'utf8',
        timeout: 10000,
        env: {
          PATH: process.env.PATH!,
          HOME: cwd,
          USERPROFILE: cwd,
          TMPDIR: cwd,
          CRAFT_DATA_DIR: join(cwd, 'craft-data'),
          CRAFT_DATASEC_DIR: join(cwd, 'datasec'),
          CRAFT_TRACE: 'off',
          ...settings,
        },
        input: JSON.stringify(payload),
      });
      return JSON.parse(result);
    };
    const preArgs = (text: string, extra = {}, settings = {}) => {
      const payload = native
        ? { hookEventName: preEvent, workspacePaths: [cwd], conversationId: 'c1', toolCall: { name: 'run_command', args: { CommandLine: `echo ${text}` } }, ...extra }
        : { hook_event_name: preEvent, cwd, session_id: 's1', tool_name: 'Bash', tool_input: { command: `echo ${text}` }, ...extra };
      const out = invoke(preEvent, payload, settings);
      const rewritten = host === 'codex' && out.hookSpecificOutput?.updatedInput?.command !== undefined;
      assert.equal(out.decision, undefined, JSON.stringify(out));
      assert.equal(out.permissionDecision, undefined);
      assert.equal(out.hookSpecificOutput?.permissionDecision, rewritten ? 'allow' : undefined, JSON.stringify(out));
      return out;
    };
    const postText = (text: string, settings = {}) => {
      const payload = { hook_event_name: 'PostToolUse', cwd, session_id: 's1', tool_name: 'Bash', tool_response: text };
      return invoke('PostToolUse', payload, settings);
    };
    const defaults = JSON.parse(execFileSync(process.execPath, [hook, 'rules'], {
      cwd, input: '', encoding: 'utf8', timeout: 10000,
      env: { PATH: process.env.PATH!, HOME: cwd, USERPROFILE: cwd, CRAFT_DATA_DIR: join(cwd, 'craft-data') },
    }));
    assert.deepEqual(defaults.rules.sort(), ['email', 'phone']);

    const phone = '139' + '0'.repeat(8);
    const email = ['fixture', 'example.invalid'].join('@');
    for (const sample of [phone, email]) {
      const argsOut = preArgs(sample);
      const serialized = JSON.stringify(argsOut);
      assert.ok(!serialized.includes(sample), `PreToolUse must redact ${sample}: ${serialized}`);
      // Antigravity rewrites args via `overwrite`; Claude/Codex via `updatedInput`.
      assert.ok(native ? argsOut.overwrite : argsOut.hookSpecificOutput?.updatedInput, serialized);

      // UserPromptSubmit cannot be rewritten in place: default silent mode passes through without blocking.
      const promptPayload = native
        ? { hookEventName: 'PreInvocation', workspacePaths: [cwd], lastUserInput: sample }
        : { hook_event_name: 'UserPromptSubmit', cwd, prompt: sample };
      const promptOut = invoke(native ? 'PreInvocation' : 'UserPromptSubmit', promptPayload);
      assert.equal(promptOut.decision, undefined, JSON.stringify(promptOut));
      assert.notEqual(promptOut.continue, false);
      assert.ok(!JSON.stringify(promptOut).includes(sample));

      const postOut = postText(sample);
      if (native) assert.deepEqual(postOut, {});
      else if (host === 'claude') assert.ok(postOut.hookSpecificOutput?.updatedToolOutput);
      else {
        assert.equal(postOut.decision, 'block');
        assert.ok(JSON.parse(postOut.reason));
      }
      assert.ok(!JSON.stringify(postOut).includes(sample));
      assert.equal(postOut.hookSpecificOutput?.permissionDecision, undefined);
    }

    const optional = ['password', 'synthetic-marker'].join('=');
    assert.deepEqual(preArgs(optional), {});
    assert.deepEqual(preArgs('invoice 12345'), {});

    const attachment = { attachments: [{ type: 'image', name: 'sample.png' }] };
    assert.deepEqual(preArgs('check this', attachment, { CRAFT_DATASEC_ATTACHMENTS: 'on' }), {});
    for (const config of [{ CRAFT_DATASEC_PROFILE: 'strict' }, { CRAFT_DATASEC_RULES: 'password' }]) {
      const rewritten = preArgs(optional, {}, config);
      assert.ok(native ? rewritten.overwrite?.CommandLine : rewritten.hookSpecificOutput?.updatedInput?.command);
      assert.ok(!JSON.stringify(rewritten).includes('synthetic-marker'));
    }
  });
}
