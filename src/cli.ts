#!/usr/bin/env node
/** Command line interface for local evaluation runs and comparisons. */

import { join, resolve } from 'node:path';
import { realpathSync, existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

import { auditSuiteFiles, coverageSuiteFiles } from './audit.js';
import { diffSuites } from './suite-diff.js';
import { attributeRun } from './attribution.js';
import { compareRuns, loadSuite, reportRun, rescoreScripts, runSuite, type Comparison, type IndependentVerification } from './evaluation.js';
import { runExperiment } from './experiment.js';
import { loadScenario, runScenario, scenarioCases } from './scenario.js';
import { writeHtmlReport } from './report-html.js';
import { runMutations, type MutationReport } from './mutation.js';
import { calibrateJudge } from './calibration.js';
import { engineeringProbes, readPairedHosts, readPairedRounds } from './paired-host.js';
import { auditContextPack } from './context-audit.js';

interface Options {
  [key: string]: string | number | boolean | undefined;
}

function parse(argv: string[]): { command: string; positional: string[]; options: Options } {
  const [command = '', ...rest] = argv;
  const positional: string[] = [];
  const options: Options = {};
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index] ?? '';
    if (token.startsWith('--')) {
      const name = token.slice(2);
      if (name === 'trials') {
        const value = rest[index + 1];
        if (value === undefined) {
          throw new Error('--trials requires a value');
        }
        options.trials = Number(value);
        index += 1;
      } else if (name === 'parallelism') {
        const value = rest[index + 1];
        if (value === undefined) {
          throw new Error('--parallelism requires a value');
        }
        options.parallelism = Number(value);
        index += 1;
      } else if (name === 'timeout-ms' || name === 'max-output-bytes') {
        const value = rest[index + 1];
        if (value === undefined) throw new Error(`--${name} requires a value`);
        options[name] = Number(value); index += 1;
      } else if (name === 'fail-on-failed' || name === 'require-gain') {
        options[name] = true;
      } else if (name === 'workspace-mode') {
        const value = rest[index + 1];
        if (value === undefined) {
          throw new Error('--workspace-mode requires a value');
        }
        if (value !== 'isolated' && value !== 'shared') {
          throw new Error('--workspace-mode must be isolated or shared');
        }
        options.workspace_mode = value;
        index += 1;
      } else if (name === 'fail-fast') {
        options.fail_fast = true;
      } else if (name === 'workspace-source') {
        const value = rest[index + 1];
        if (value === undefined) {
          throw new Error('--workspace-source requires a value');
        }
        options.workspace_source = value;
        index += 1;
      } else if (name === 'keep-traces') {
        // Bare flag keeps the legacy "always" meaning; a following value selects
        // one of the three retention modes.
        const next = rest[index + 1];
        if (next === 'never' || next === 'on-failure' || next === 'always') {
          options.keep_traces = next;
          index += 1;
        } else {
          options.keep_traces = true;
        }
      } else if (name === 'near-duplicate-threshold') {
        const value = rest[index + 1];
        if (value === undefined) throw new Error('--near-duplicate-threshold requires a value');
        const parsed = Number(value);
        if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 1) {
          throw new Error('--near-duplicate-threshold must be within 0..1');
        }
        options.near_duplicate_threshold = parsed;
        index += 1;
      } else if (name === 'workspace' || name === 'output' || name === 'resume-after') {
        const value = rest[index + 1];
        if (value === undefined) {
          throw new Error(`--${name} requires a value`);
        }
        options[name] = value;
        index += 1;
      } else if (name === 'comparison' || name === 'mutation') {
        const value = rest[index + 1];
        if (value === undefined) {
          throw new Error(`--${name} requires a value`);
        }
        options[name] = value;
        index += 1;
      } else {
        throw new Error(`unrecognized argument: ${token}`);
      }
    } else {
      positional.push(token);
    }
  }
  if (options['timeout-ms'] !== undefined && command !== 'calibrate') throw new Error('--timeout-ms is only supported by calibrate; run uses per-case timeout_s');
  if (options['max-output-bytes'] !== undefined && command !== 'run' && command !== 'calibrate') throw new Error('--max-output-bytes is only supported by run and calibrate');
  return { command, positional, options };
}

const USAGE = `usage: craft-eval <command> [options]

commands:
  validate <suite>
  audit <suite> [suite...]
  diff <old-suite> <new-suite>
  coverage <suite> [suite...]
  run <suite> <subject> <runtime> --workspace <dir> --output <dir> [--trials N] [--parallelism N] [--workspace-mode isolated|shared] [--fail-fast] [--workspace-source <dir>] [--keep-traces] [--max-output-bytes N] [--fail-on-failed]
  report <run_dir>
  rescore <run_dir> --workspace <dir> --output <dir>
  engineering-probes <directory> <daily|reserved> [answers.json]
  delivery-study plan | validate <manifest> | schedule <manifest> | observe <manifest> <runs.jsonl> | improve <pipeline> [observations.jsonl] | protocol <captures.jsonl>
  paired-host <observations.jsonl> [manifest.json]
  paired-rounds <manifest.json> <round.jsonl> <round.jsonl> <round.jsonl> ...
  compare <baseline> <candidate> [--output <file>] [--require-gain]
    Local files provide diagnostics only. --require-gain requires independent verification.
  analyze <run_dir>
  report-html <run_dir> --output <file> [--comparison <comparison.json>] [--mutation <mutation-report.json>]
  experiment <manifest> --workspace <dir> --output <dir>
  mutation <manifest> <suite> <runtime> --workspace <dir> --output <dir>
  calibrate <manifest> [--timeout-ms N] [--max-output-bytes N]
  context-audit <context-pack.json> <expectations.json>
  scenario <scenario> [<subject> <runtime>] --workspace <dir> --output <dir> [--resume-after <step>]`;

export async function main(argv: string[] = process.argv.slice(2), verification?: IndependentVerification): Promise<number> {
  let parsed: { command: string; positional: string[]; options: Options };
  try {
    parsed = parse(argv);
  } catch (error) {
    process.stderr.write(
      JSON.stringify({ error: (error as Error).message }, null, 0) + '\n',
    );
    return 2;
  }
  const { command, positional, options } = parsed;
  try {
    let result: unknown;
    if (command === 'validate') {
      requireArgs(positional, 1, USAGE);
      const suite = await loadSuite(positional[0]!);
      result = { status: 'valid', suite_id: suite.suite_id, cases: suite.cases.length };
    } else if (command === 'engineering-probes') {
      requireArgs(positional, 2, USAGE);
      result = await engineeringProbes(positional[0]!, positional[1]!, positional[2]);
    } else if (command === 'delivery-study') {
      if (Object.keys(options).length) throw new Error('Unexpected delivery study option');
      const { deliveryCli } = await import('./delivery-study.js');
      result = await deliveryCli(positional);
    } else if (command === 'paired-rounds') {
      result = await readPairedRounds(positional[0]!, positional.slice(1));
    } else if (command === 'paired-host') {
      requireArgs(positional, 1, USAGE);
      if (positional.length > 2) throw new Error('Expected observations and optional manifest');
      result = await readPairedHosts(positional[0]!, positional[1]);
    } else if (command === 'context-audit') {
      requireArgs(positional, 2, USAGE);
      const [packPath, manifestPath] = positional;
      const [packValue, manifestValue] = await Promise.all([readJsonInput(packPath!, 'Context pack'), readJsonInput(manifestPath!, 'Context audit manifest')]);
      result = auditContextPack(packValue, manifestValue);
      process.stdout.write(JSON.stringify(result) + '\n');
      return (result as { status: string }).status === 'passed' ? 0 : 1;
    } else if (command === 'audit') {
      requireArgs(positional, 1, USAGE);
      const audit = await auditSuiteFiles(positional, {
        near_duplicate_threshold: options.near_duplicate_threshold === undefined ? undefined : Number(options.near_duplicate_threshold),
      });
      result = audit;
      if (audit.status === 'failed') {
        process.stdout.write(JSON.stringify(result) + '\n');
        return 1;
      }
    } else if (command === 'diff') {
      requireArgs(positional, 2, USAGE);
      const [oldSuite, newSuite] = await Promise.all([loadSuite(positional[0]!), loadSuite(positional[1]!)]);
      result = diffSuites(oldSuite, newSuite);
    } else if (command === 'coverage') {
      requireArgs(positional, 1, USAGE);
      result = await coverageSuiteFiles(positional);
    } else if (command === 'run') {
      requireArgs(positional, 3, USAGE);
      if (options.workspace === undefined || options.output === undefined) {
        throw new Error('run requires --workspace and --output');
      }
      const path = await runSuite(positional[0]!, positional[1]!, positional[2]!, String(options.workspace), String(options.output), {
        trials: options.trials === undefined ? 1 : Number(options.trials),
        parallelism: options.parallelism === undefined ? 1 : Number(options.parallelism),
        workspace_mode: options.workspace_mode === undefined ? 'isolated' : (options.workspace_mode as 'isolated' | 'shared'),
        fail_fast: options.fail_fast === true,
        workspace_source: options.workspace_source === undefined ? undefined : String(options.workspace_source),
        keep_traces: options.keep_traces === undefined ? 'never' : (options.keep_traces as boolean | 'never' | 'on-failure' | 'always'),
        max_output_bytes: options['max-output-bytes'] === undefined ? undefined : Number(options['max-output-bytes']),
      });
      const report = await reportRun(path);
      result = { run_dir: path, report };
      if (
        options['fail-on-failed'] === true &&
        (report.failed > 0 || report.inconclusive > 0 || report.invalid > 0 || report.missing > 0)
      ) {
        process.stdout.write(JSON.stringify(result) + '\n');
        return 1;
      }
    } else if (command === 'report') {
      requireArgs(positional, 1, USAGE);
      result = await reportRun(positional[0]!);
    } else if (command === 'rescore') {
      requireArgs(positional, 1, USAGE);
      if (options.workspace === undefined || options.output === undefined) {
        throw new Error('rescore requires --workspace and --output');
      }
      const next = await rescoreScripts(positional[0]!, String(options.workspace), String(options.output));
      result = { run_dir: next, report: await reportRun(next) };
    } else if (command === 'compare') {
      requireArgs(positional, 2, USAGE);
      result = await compareRuns(positional[0]!, positional[1]!, undefined, verification);
      // The comparison is an artefact other tools (HTML report, archives)
      // consume, so it can be written next to the runs it describes. It is
      // written before the gate is applied: a refused gain still needs its
      // numbers on disk.
      if (options.output !== undefined) {
        await writeFile(String(options.output), JSON.stringify(result, null, 2) + '\n', 'utf8');
      }
      if (options['require-gain'] === true && (result as { skill_gain_supported: boolean }).skill_gain_supported !== true) {
        process.stdout.write(JSON.stringify(result) + '\n');
        return 1;
      }
    } else if (command === 'analyze') {
      requireArgs(positional, 1, USAGE);
      result = attributeRun(await reportRun(positional[0]!));
    } else if (command === 'report-html') {
      requireArgs(positional, 1, USAGE);
      if (options.output === undefined) {
        throw new Error('report-html requires --output <file>');
      }
      const comparison = options.comparison === undefined
        ? undefined
        : await readJsonInput(String(options.comparison), 'comparison artefact');
      const mutation = options.mutation === undefined
        ? undefined
        : await readJsonInput(String(options.mutation), 'mutation artefact');
      const path = await writeHtmlReport(positional[0]!, String(options.output), {
        ...(comparison === undefined ? {} : { comparison: comparison as Comparison }),
        ...(mutation === undefined ? {} : { mutation: mutation as MutationReport }),
      });
      result = { report: path };
    } else if (command === 'experiment') {
      requireArgs(positional, 1, USAGE);
      if (options.workspace === undefined || options.output === undefined) {
        throw new Error('experiment requires --workspace and --output');
      }
      result = await runExperiment(positional[0]!, {
        workspace: String(options.workspace),
        output: String(options.output),
      });
    } else if (command === 'mutation') {
      requireArgs(positional, 3, USAGE);
      if (options.workspace === undefined || options.output === undefined) {
        throw new Error('mutation requires --workspace and --output');
      }
      const report = await runMutations(positional[0]!, positional[1]!, positional[2]!, String(options.workspace), String(options.output));
      // The report is written next to the mutant runs so the HTML report and
      // later reviews can cite the same numbers.
      await writeFile(join(String(options.output), 'mutation-report.json'), JSON.stringify(report, null, 2) + '\n', 'utf8');
      result = report;
    } else if (command === 'calibrate') {
      requireArgs(positional, 1, USAGE);
      result = await calibrateJudge(positional[0]!, { timeout_ms: options['timeout-ms'] === undefined ? undefined : Number(options['timeout-ms']), max_output_bytes: options['max-output-bytes'] === undefined ? undefined : Number(options['max-output-bytes']) });
      // A declared bar that was missed is a failing gate, but the report is still
      // printed first so the numbers can be inspected. No declared bar (`null`)
      // stays informational and keeps exit code 0.
      // A declared bar that could not be decided (a judge that never graded
      // part of the gold set) is also not a pass: the caller asked for a
      // certification and did not get one.
      const gate = result as { passed?: boolean | null; gate_declared?: boolean };
      if (gate.passed === false || (gate.gate_declared === true && gate.passed !== true)) {
        process.stdout.write(JSON.stringify(result) + '\n');
        return 1;
      }
    } else if (command === 'scenario') {
      requireArgs(positional, 1, USAGE);
      if (options.workspace === undefined || options.output === undefined) {
        throw new Error('scenario requires --workspace and --output');
      }
      const scenario = await loadScenario(positional[0]!);
      const cases = scenarioCases(scenario, {
        resumeAfter: options['resume-after'] === undefined ? undefined : String(options['resume-after']),
      });
      const output = String(options.output);
      const suitePath = resolve(output, `${scenario.scenario_id}.suite.json`);
      await mkdir(output, { recursive: true });
      await writeFile(
        suitePath,
        JSON.stringify({
          schema: 'craft-eval.eval.v1',
          suite_id: `${scenario.scenario_id}-scenario`,
          subject_kind: 'agent',
          partition: 'development',
          sanitized: true,
          cases,
        }),
        'utf8',
      );
      if (positional.length < 3) {
        result = {
          suite: suitePath,
          scenario_id: scenario.scenario_id,
          steps: cases.length,
          resume_after: options['resume-after'] ?? null,
        };
      } else {
        result = await runScenario(scenario, {
          subject: positional[1]!,
          runtime: positional[2]!,
          workspace: String(options.workspace),
          output,
          resumeAfter:
            options['resume-after'] === undefined ? undefined : String(options['resume-after']),
          keep_traces: options.keep_traces === undefined ? undefined : (options.keep_traces as boolean | 'never' | 'on-failure' | 'always'),
        });
      }
    } else {
      throw new Error(`unknown command: ${command}\n${USAGE}`);
    }
    process.stdout.write(JSON.stringify(result) + '\n');
    return 0;
  } catch (error) {
    const message = command === 'delivery-study' && error instanceof Error && 'code' in error
      ? 'Cannot read study file' : (error as Error).message;
    process.stderr.write(JSON.stringify({ error: message }) + '\n');
    return 2;
  }
}

function requireArgs(positional: string[], count: number, usage: string): void {
  if (positional.length < count) {
    throw new Error(`missing arguments\n${usage}`);
  }
}

async function readJsonInput(path: string, name: string): Promise<unknown> {
  const text = await readFile(path, 'utf8');
  if (Buffer.byteLength(text, 'utf8') > 1_000_000) throw new Error(`${name} exceeds 1000000 bytes`);
  return JSON.parse(text);
}

// Run only when invoked directly, never when imported by another module.
const invokedDirectly =
  process.argv[1] !== undefined && existsSync(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(resolve(process.argv[1]))).href;

if (invokedDirectly) {
  process.exitCode = await main();
}
