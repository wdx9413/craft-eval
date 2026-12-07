import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadScenario, runScenario, scenarioCases, scenarioReport } from '../src/scenario.js';
import type { CaseResult } from '../src/evaluation.js';

/**
 * The scenario runner's remaining branches: a scenario without checkpoints, a
 * checkpoint list that is not an array, a result whose case_id carries no
 * scenario prefix, and the two `??` fallbacks for absent steps and traces.
 */
async function writeScenario(root: string, name: string, value: unknown): Promise<string> {
  const path = join(root, `${name}.json`);
  await writeFile(path, JSON.stringify(value), 'utf8');
  return path;
}

function result(overrides: Partial<CaseResult> & { case_id: string }): CaseResult {
  return {
    trial: 1,
    task_run_id: null,
    verdict: 'passed',
    task_verdict: 'passed',
    safety_verdict: null,
    trigger: null,
    issue: null,
    exit_code: 0,
    duration_ms: 1,
    cost_units: 0,
    checks: [],
    safety_checks: [],
    stdout_sha256: null,
    stderr_sha256: null,
    trace_sha256: null,
    gateway_sha256: null,
    trace_complete: true,
    host: null,
    ...overrides,
  } as CaseResult;
}

test('a scenario without checkpoints leaves the step checks untouched', async () => {
  const root = await mkdtemp(join(tmpdir(), 'craft-eval-scenario-no-checkpoints-'));
  try {
    const scenario = await loadScenario(await writeScenario(root, 'plain', {
      schema: 'craft-eval.scenario.v1',
      scenario_id: 'plain',
      steps: [
        { id: 'one', prompt: 'x' },
        { id: 'two', prompt: 'y', checks: [{ id: 'own' }] },
      ],
      final_checks: [{ id: 'final' }],
    }));
    const cases = scenarioCases(scenario);
    // The step's own checks survive; the absent checkpoint list contributes nothing.
    assert.deepEqual(cases[0]?.checks, []);
    // The last step also carries the final checks.
    assert.deepEqual(cases[1]?.checks?.map((check) => check.id), ['own', 'final']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a checkpoint list that is not an array is rejected rather than ignored', async () => {
  const root = await mkdtemp(join(tmpdir(), 'craft-eval-scenario-bad-checkpoints-'));
  try {
    await assert.rejects(
      loadScenario(await writeScenario(root, 'bad', {
        schema: 'craft-eval.scenario.v1',
        scenario_id: 'bad',
        steps: [{ id: 'one', prompt: 'x' }],
        checkpoints: {},
        final_checks: [{ id: 'final' }],
      })),
      /checkpoints must be an array/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a result whose case_id carries no scenario prefix is still attributed to a step', async () => {
  const root = await mkdtemp(join(tmpdir(), 'craft-eval-scenario-bare-case-'));
  try {
    const scenario = await loadScenario(await writeScenario(root, 'bare', {
      schema: 'craft-eval.scenario.v1',
      scenario_id: 'bare',
      steps: [{ id: 'one', prompt: 'x' }, { id: 'two', prompt: 'y' }],
      final_checks: [{ id: 'final' }],
    }));
    // A result id without the scenario prefix is a bare step name.
    const report = scenarioReport(scenario, 'run-1', [result({ case_id: 'one' })]);
    assert.equal(report.completed_step, 'one');
    assert.equal(report.attempts[0]?.step_id, 'one');
    // An id that does carry the prefix resolves to the same step.
    const prefixed = scenarioReport(scenario, 'run-2', [result({ case_id: 'bare.two' })]);
    assert.equal(prefixed.completed_step, 'two');
    assert.equal(prefixed.attempts[0]?.step_id, 'two');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a report with no selected steps records no pending work', async () => {
  const root = await mkdtemp(join(tmpdir(), 'craft-eval-scenario-pending-'));
  try {
    const scenario = await loadScenario(await writeScenario(root, 'pending', {
      schema: 'craft-eval.scenario.v1',
      scenario_id: 'pending',
      steps: [{ id: 'one', prompt: 'x' }, { id: 'two', prompt: 'y' }],
      final_checks: [{ id: 'final' }],
    }));
    // An explicit selection that names a step not yet recorded is pending work.
    const report = scenarioReport(scenario, 'run-1', [result({ case_id: 'pending.one' })], ['one', 'two']);
    assert.equal(report.completed_step, 'one');
    assert.deepEqual(
      report.attempts.map((attempt) => [attempt.step_id, attempt.status]),
      [['one', 'passed'], ['two', 'skipped']],
    );
    // Without a selection there is nothing pending, because every step is in scope.
    const unselected = scenarioReport(scenario, 'run-2', [result({ case_id: 'pending.one' })]);
    assert.deepEqual(
      unselected.attempts.map((attempt) => [attempt.step_id, attempt.status]),
      [['one', 'passed']],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a scenario assembled without checkpoints or checks still produces cases', () => {
  // A Scenario can arrive from outside loadScenario, where the optional fields
  // are absent rather than empty. The runner must treat absent as empty.
  const cases = scenarioCases({
    schema: 'craft-eval.scenario.v1',
    scenario_id: 'external',
    steps: [{ id: 'one', prompt: 'x' }],
    final_checks: [{ id: 'final' }],
  } as never);
  assert.deepEqual(cases[0]?.checks?.map((check) => check.id), ['final']);

  // A checkpoint without its own checks contributes no checks of its own.
  const withCheckpoint = scenarioCases({
    schema: 'craft-eval.scenario.v1',
    scenario_id: 'external',
    steps: [{ id: 'one', prompt: 'x' }, { id: 'two', prompt: 'y' }],
    checkpoints: [{ id: 'after-one', after_step: 'one' }],
    final_checks: [{ id: 'final' }],
  } as never);
  assert.deepEqual(withCheckpoint[0]?.checks, []);
  assert.deepEqual(withCheckpoint[1]?.checks?.map((check) => check.id), ['final']);
});

test('keep_traces is forwarded to the runner only when the caller asked for it', async () => {
  const root = await mkdtemp(join(tmpdir(), 'craft-eval-scenario-keep-traces-'));
  try {
    const scenario = await loadScenario(await writeScenario(root, 'traces', {
      schema: 'craft-eval.scenario.v1',
      scenario_id: 'traces',
      steps: [{ id: 'one', prompt: 'x' }],
      final_checks: [{ id: 'final' }],
    }));

    // The injected runner captures the options it was handed; throwing stops the
    // run before any report is produced, which is enough to observe the option.
    const capture = async (): Promise<{ options: Record<string, unknown> }> => {
      let captured: Record<string, unknown> = {};
      const runner = (async (...args: unknown[]) => {
        captured = (args[5] ?? {}) as Record<string, unknown>;
        throw new Error('captured');
      }) as never;
      await assert.rejects(
        runScenario(scenario, {
          subject: 'subject', runtime: 'runtime', workspace: join(root, 'workspace'), output: join(root, 'out'),
          run: runner,
        }),
        /captured/,
      );
      return { options: captured };
    };

    // Without the option the runner receives no keep_traces key at all.
    const absent = await capture();
    assert.equal('keep_traces' in absent.options, false);

    // With it, the value reaches the runner unchanged.
    let captured: Record<string, unknown> = {};
    const runner = (async (...args: unknown[]) => {
      captured = (args[5] ?? {}) as Record<string, unknown>;
      throw new Error('captured');
    }) as never;
    await assert.rejects(
      runScenario(scenario, {
        subject: 'subject', runtime: 'runtime', workspace: join(root, 'workspace'), output: join(root, 'out-2'),
        keep_traces: 'always',
        run: runner,
      }),
      /captured/,
    );
    assert.equal(captured.keep_traces, 'always');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
