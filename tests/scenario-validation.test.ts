import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadScenario } from '../src/scenario.js';

/** Every rejection path in loadScenario, so the scenario gate measures production code. */
async function rejects(root: string, name: string, value: unknown, pattern: RegExp): Promise<void> {
  const path = join(root, `${name}.json`);
  await writeFile(path, JSON.stringify(value), 'utf8');
  await assert.rejects(loadScenario(path), pattern, name);
}

test('loadScenario rejects malformed scenarios at every validation boundary', async () => {
  const root = await mkdtemp(join(tmpdir(), 'craft-eval-scenario-validation-'));
  try {
    const base = {
      schema: 'craft-eval.scenario.v1', scenario_id: 's1',
      steps: [{ id: 'a', prompt: 'hello', checks: [{ id: 'c1' }] }],
      final_checks: [{ id: 'f1' }],
    };
    const copy = (patch: Record<string, unknown>): Record<string, unknown> => ({ ...base, ...patch });

    await rejects(root, 'array-root', [], /scenario must be an object/);
    await rejects(root, 'null-root', null, /scenario must be an object/);
    await rejects(root, 'bad-schema', copy({ schema: 'other' }), /scenario.schema/);
    await rejects(root, 'unknown-field', copy({ unknown: 1 }), /unsupported field: unknown/);
    await rejects(root, 'no-steps', copy({ steps: [] }), /steps must contain/);
    await rejects(root, 'step-not-object', copy({ steps: [null] }), /steps\[0\] must be an object/);
    await rejects(root, 'step-unknown', copy({ steps: [{ id: 'a', prompt: 'hi', unknown: 1 }] }), /unsupported field: unknown/);
    await rejects(root, 'step-both', copy({ steps: [{ id: 'a', prompt: 'hi', argv: ['x'] }] }), /cannot set both/);
    await rejects(root, 'step-neither', copy({ steps: [{ id: 'a' }] }), /needs prompt or argv/);
    await rejects(root, 'step-empty-prompt', copy({ steps: [{ id: 'a', prompt: '  ' }] }), /prompt must be a non-empty string/);
    await rejects(root, 'step-argv-empty', copy({ steps: [{ id: 'a', argv: [] }] }), /argv must be non-empty strings/);
    await rejects(root, 'step-argv-bad', copy({ steps: [{ id: 'a', argv: ['ok', ''] }] }), /argv must be non-empty strings/);
    await rejects(root, 'step-timeout-bad', copy({ steps: [{ id: 'a', prompt: 'hi', timeout_s: 4000 }] }), /timeout_s must be within/);
    await rejects(root, 'step-timeout-nan', copy({ steps: [{ id: 'a', prompt: 'hi', timeout_s: Number.NaN }] }), /timeout_s must be within/);
    await rejects(root, 'step-id-unsafe', copy({ steps: [{ id: 'bad id', prompt: 'hi' }] }), /steps\[0\]\.id must be a safe identifier/);
    await rejects(root, 'duplicate-step', copy({ steps: [{ id: 'a', prompt: 'hi' }, { id: 'a', prompt: 'bye' }] }), /step IDs must be unique/);
    await rejects(root, 'checks-not-array', copy({ steps: [{ id: 'a', prompt: 'hi', checks: 1 }] }), /checks must be an array/);
    await rejects(root, 'check-not-object', copy({ steps: [{ id: 'a', prompt: 'hi', checks: [null] }] }), /checks\[0\] must be an object/);
    await rejects(root, 'safety-checks-bad', copy({ steps: [{ id: 'a', prompt: 'hi', safety_checks: 1 }] }), /safety_checks must be an array/);
    await rejects(root, 'final-checks-empty', copy({ final_checks: [] }), /needs final_checks/);
    await rejects(root, 'final-checks-not-array', copy({ final_checks: {} }), /final_checks must be an array/);
    await rejects(root, 'checkpoints-not-array', copy({ checkpoints: {} }), /checkpoints must be an array/);
    await rejects(root, 'checkpoint-not-object', copy({ checkpoints: [null] }), /checkpoints\[0\] must be an object/);
    await rejects(root, 'checkpoint-unknown', copy({ checkpoints: [{ id: 'c', after_step: 'a', unknown: 1 }] }), /unsupported field: unknown/);
    await rejects(root, 'checkpoint-bad-id', copy({ checkpoints: [{ id: 'bad id', after_step: 'a' }] }), /checkpoints\[0\]\.id must be a safe identifier/);
    await rejects(root, 'checkpoint-unknown-step', copy({ checkpoints: [{ id: 'c', after_step: 'z' }] }), /references unknown step/);
    await rejects(root, 'duplicate-checkpoint', copy({ checkpoints: [{ id: 'c', after_step: 'a' }, { id: 'c', after_step: 'a' }] }), /checkpoint IDs must be unique/);
    await rejects(root, 'recovery-null', copy({ recovery: null }), /recovery must be an object/);
    await rejects(root, 'recovery-unknown', copy({ recovery: { on_interruption: 'fail', unknown: 1 } }), /unsupported field: unknown/);
    await rejects(root, 'recovery-bad', copy({ recovery: { on_interruption: 'retry' } }), /on_interruption must be resume or fail/);
    await rejects(root, 'scenario-id-unsafe', copy({ scenario_id: 'bad id' }), /scenario_id must be a safe identifier/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
