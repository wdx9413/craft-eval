import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

// Real packaged hooks with synthetic host envelopes. This checks protocol behavior only.
for (const host of ['codex', 'claude', 'antigravity']) {
  test(host + ' protects contact text while extra rules and attachment checks are opt-in', (t) => {
    const cwd = mkdtempSync(join(tmpdir(), 'contact-check-'));
    t.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 5 }));
    const hook = join(process.env.CRAFT_PLUGIN_BUILD!, 'craft-datasec/bin/hook.mjs');
    const native = host === 'antigravity';
    const event = native ? 'PreInvocation' : 'UserPromptSubmit';
    const submit = (prompt: string, extra = {}, settings = {}) => {
      const payload = native
        ? { hookEventName: event, workspacePaths: [cwd], lastUserInput: prompt }
        : { hook_event_name: event, cwd, prompt };
      const result = execFileSync(process.execPath, [hook, host, event], {
        cwd,
        encoding: 'utf8',
        timeout: 10000,
        env: { PATH: process.env.PATH, HOME: cwd, ...settings },
        input: JSON.stringify({ ...payload, ...extra }),
      });
      return JSON.parse(result);
    };
    const defaults = execFileSync(process.execPath, [hook, 'rules'], {
      cwd,
      input: '',
      encoding: 'utf8',
      timeout: 10000,
      env: { PATH: process.env.PATH, HOME: cwd },
    });
    assert.deepEqual(JSON.parse(defaults).rules.sort(), ['email', 'phone']);
    const denied = native ? 'deny' : 'block';
    const phone = '139' + '0'.repeat(8);
    const email = ['fixture', 'example.invalid'].join('@');
    for (const sample of [phone, email]) {
      const response = submit(sample);
      assert.equal(response.decision, denied);
      assert.ok(!JSON.stringify(response).includes(sample));
    }
    const optional = ['password', 'synthetic-marker'].join('=');
    assert.deepEqual(submit(optional), {});
    assert.deepEqual(submit('invoice 12345'), {});
    const attachment = { attachments: [{ type: 'image', name: 'sample.png' }] };
    assert.deepEqual(submit('check this', attachment), {});
    assert.equal(submit(phone, attachment).decision, denied);
    assert.equal(submit('check this', attachment, { CRAFT_DATASEC_ATTACHMENTS: 'on' }).decision, denied);
    assert.equal(submit(optional, {}, { CRAFT_DATASEC_PROFILE: 'strict' }).decision, denied);
    assert.equal(submit(optional, {}, { CRAFT_DATASEC_RULES: 'password' }).decision, denied);
  });
}
