/**
 * Run trusted local adapters and judge their observed effects.
 *
 * Only the adapter command executes work. This module never runs a shell, model
 * judge, or promotion action. Cases and reports are JSON so other layers can use
 * the same contract without depending on Craft's storage or runtime.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { spawnManagedCommand, stopManagedCommand as killTree, evaluationNodeBinary as nodeBinary } from './command-process.js';
import { calibrateJudge, type CalibrationReport } from './calibration.js';
import { runBoundedCommand } from './bounded-command.js';
import type { ChildProcess } from 'node:child_process';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID, verify, type KeyObject } from 'node:crypto';
import { existsSync, createReadStream } from 'node:fs';
import { copyFile, cp, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { startHttpMocks, type HttpMockServer } from './http-mock.js';
import { prepareAntiGaming, type AntiGamingEvidence, type AntiGamingOptions } from './anti-gaming.js';
import { tokensToSuccess, type TokensToSuccess } from './cost-effectiveness.js';
import { probeLoopback } from './loopback.js';
import { hostJudgePrompt, resolveHostJudge, runHostJudge } from './host-judge.js';
import { prepareTaskInput, validateTaskContext } from './task-context.js';

import {
  validateCaseMetadata,
  validateCaseKeys,
  validateSuiteMetadata,
  type CaseMetadata,
  type SuiteMetadata,
} from './contract.js';
import { summarizeContinuous } from './statistics.js';
import { guardrailObservations, normalizedUsage, pairedMetrics, runOutcomes, type RunOutcomes } from './evaluation-metrics.js';

export const SCHEMA = 'craft-eval.eval.v1';

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RUNTIME_KEYS = ['environment_digest', 'budget_digest', 'host_digest', 'model_digest', 'tools_digest'] as const;
const MAX_TRACE_BYTES = 1_000_000;
const MAX_JSON_BYTES = 1_000_000;
const DEFAULT_OUTPUT_BYTES = 8 * 1024 * 1024;

export interface Check extends AntiGamingOptions {
  id: string;
  kind:
    | 'exit_code'
    | 'file_exists'
    | 'json_equals'
    | 'trace_event'
    | 'script'
    | 'tool_call'
    | 'stdout_contains'
    | 'stdout_not_contains'
    | 'model_graded'
    | 'docs_links'
    | 'anti_gaming';
  /** Relative weight for assert-set scoring (default 1). */
  weight?: number;
  /** Optional judge name, used for per-judge reporting. */
  judge?: string;
  /**
   * Environment variable names to forward to the judge command, read from the
   * evaluator process at run time. Only model_graded checks use this. It lets
   * a real-model judge reach its gateway without the credential ever being
   * written into the suite file.
   */
  judge_env?: string[];
  [key: string]: unknown;
}

/**
 * A skill case pins the skill it expects to be used. `skill_path` is resolved
 * relative to the workspace, so the evaluator can prove the skill exists and
 * bind its content digest into the run plan instead of trusting a bare id.
 */
export interface SkillBinding {
  skill_id: string;
  skill_path: string;
  should_trigger: boolean;
}

/**
 * A mocked MCP tool the evaluator serves and records. `response` is returned
 * verbatim to the client; `expect_arguments` (when set) is what `tool_call`
 * checks compare against.
 */
export interface MockTool {
  name: string;
  description?: string;
  input_schema?: { type: 'object'; properties?: Record<string, unknown>; required?: string[] };
  response?: { content?: Array<{ type: 'text'; text: string }>; is_error?: boolean };
}

/** A mocked MCP server the evaluator starts per case and records all calls of. */
export interface McpServerSpec {
  name: string;
  tools: MockTool[];
}

export interface Case extends CaseMetadata {
  id: string;
  /** Command for a plain local subject. Mutually exclusive with `prompt`. */
  argv?: string[];
  /** Task prompt for a subject with a `host` adapter. Mutually exclusive with `argv`. */
  prompt?: string;
  timeout_s?: number;
  checks?: Check[];
  safety_checks?: Check[];
  skill?: SkillBinding;
  /** Mocked MCP servers started by the evaluator for this case. */
  mcp?: McpServerSpec[];
  /**
   * Evaluator-owned HTTP fixture servers. Each entry exposes a base URL through
   * the named env var, so a business MCP can be graded offline without editing
   * its source.
   */
  http_mock?: HttpMockServer[];
  /**
   * Server-mode case: `argv` starts a long-running service and `driver.argv`
   * exercises it to completion. The evaluator terminates the service after the
   * driver exits; trace, checks and stdout/stderr all belong to the driver.
   * `driver.env` is layered over the shared environment for the service process
   * only, so a host script can distinguish its role from the driver's.
   */
  /**
   * Per-case workspace, resolved relative to the `--workspace` directory given
   * to `run`. Cases that need different initial state (a seeded tree, a fixture
   * set) point at their own directory instead of sharing one mutable copy.
   */
  workspace?: string;
  /**
   * Run against the workspace in place instead of a copy. Only for cases whose
   * subject is the checkout itself (build, own test suite): the copy skips
   * `node_modules` and `dist`, so a build cannot succeed inside it. Such a case
   * may write to the subject, which is why this is opt-in per case.
   */
  in_place?: boolean;
  driver?: { argv: string[]; env?: Record<string, string> };
  /**
   * Preconditions. When unmet the case is recorded as `not_applicable` rather
   * than `failed`, so a missing host package is not counted as a product defect.
   */
  requires?: CaseRequirement;
  /** Optional source language tag, used for per-language reporting. */
  language?: string;
  /**
   * Assert-set threshold for task checks: weighted pass ratio in [0,1] required
   * to pass. Defaults to 1 (every check must pass). Safety checks always
   * require 1 and ignore this field.
   */
  threshold?: number;
  /** Aggregation for checks that carry a `judge`; defaults to `all_required` when judges exist. */
  judge_policy?: JudgePolicy;
  /** Optional calibration gate applied before a judge's verdict may fail the case. */
  judge_calibration?: JudgeCalibration;
  /** Intervals this case must observe, checked over the full run rather than a single trial. */
  max_duration_ms?: number;
  min_duration_ms?: number;
  [key: string]: unknown;
}

export interface Suite extends SuiteMetadata {
  schema: string;
  suite_id: string;
  /**
   * Subject category. The contract keeps this open, but the evaluator only
   * assigns first-class semantics to the values below. `procedure` is the
   * evolution-proposal subject: an Experience-derived Workflow/Procedure draft
   * that must clear the held-out gate before it can be promoted.
   */
  subject_kind: SubjectKind;
  /** Case-set role. Deliberately not named `stage`: craft has a separate, unrelated notion of stage. */
  partition: Partition;
  sanitized: boolean;
  approved_by?: string;
  cases: Case[];
  business?: BusinessModel;
  /** Semantic version of this case set; used for lineage reporting. */
  version?: string;
  /** Digest of the previous version of this suite. */
  parent_digest?: string;
  [key: string]: unknown;
}

/** Whether a case set may inform delivery claims. */
export type Partition = 'development' | 'held_out';

/**
 * Subject categories with first-class evaluator semantics. `procedure` is the
 * evolution-proposal subject: an Experience-derived Workflow/Procedure draft
 * evaluated before promotion. Other kinds are accepted by the contract but have
 * no dedicated execution path.
 */
export type SubjectKind = 'software' | 'agent' | 'skill' | 'procedure';
export const SUPPORTED_SUBJECT_KINDS: readonly SubjectKind[] = ['software', 'agent', 'skill', 'procedure'];

export interface Subject {
  kind: string;
  id: string;
  version: string;
  env?: Record<string, string>;
  /** Optional evaluator-launched agent host. A plain argv subject leaves this unset. */
  host?: HostConfig;
  /** Explicit context intervention for managed host prompts; never applied to arbitrary argv cases. */
  context?: import('./task-context.js').TaskContext;
  [key: string]: unknown;
}

export interface HostConfig {
  kind: 'codex' | 'claude';
  binary: string;
  /** Trusted wrapper arguments inserted before adapter arguments, e.g. a test launcher. */
  args_prefix?: string[];
  /** Requested model alias. It is recorded, never assumed to be what the host used. */
  model?: string;
  /** Codex sandbox policy. Defaults to read-only. */
  sandbox?: 'read-only' | 'workspace-write' | 'danger-full-access';
  /** Explicit host environment overrides, such as CODEX_HOME or CLAUDE_CONFIG_DIR. */
  env?: Record<string, string>;
}

/**
 * What the evaluator observed about the host process. `observed_models` comes
 * only from host event output; requested aliases are kept separately. A free
 * route alias is not evidence that the call was free.
 */
export interface HostObservation {
  adapter: 'codex' | 'claude';
  requested_model: string | null;
  observed_models: string[];
  input_tokens: number | null;
  cached_input_tokens: number | null;
  /** Claude reports cache creation separately from its raw input and cache reads. */
  cache_creation_input_tokens?: number | null;
  output_tokens: number | null;
  reasoning_output_tokens: number | null;
  cost_usd: number | null;
  tool_calls: number;
}

export type Runtime = Record<(typeof RUNTIME_KEYS)[number], string>;

export type Verdict = 'passed' | 'failed' | 'inconclusive' | 'invalid' | 'missing' | 'not_applicable';
/** Outcome of one check group; `missing` only appears for an unrecorded case. */
export type CaseVerdict = 'passed' | 'failed' | 'inconclusive' | 'missing' | 'not_applicable';

/**
 * How per-judge verdicts combine into a case result. Only checks carrying a
 * `judge` take part; deterministic checks keep the case `threshold` semantics.
 */
export type JudgePolicy =
  | { mode: 'all_required' }
  | { mode: 'any' }
  | { mode: 'weighted'; min_score: number };

/** A judge must clear this calibration bar before its verdicts may fail a case. */
export interface JudgeCalibration {
  manifest: string;
  minimum_accuracy?: number;
  minimum_consistency?: number;
}

/** Evidence retention: `never` keeps hashes only, `on-failure` keeps non-passing cases. */
export type KeepTraces = 'never' | 'on-failure' | 'always';

export interface CaseRequirement {
  /** Commands that must exist on PATH. */
  commands?: string[];
  /** Environment variables that must be set and non-empty. */
  env?: string[];
  /** Python modules that must be importable via `py -3 -c "import <name>"`. */
  python_modules?: string[];
  /** When true, require the ability to create a file symlink (Windows dev mode). */
  symlink?: boolean;
  /** When true, require permission to bind an ephemeral localhost TCP port. */
  network_loopback?: boolean;
  /** Relative paths (files or directories) that must exist in the workspace. */
  paths?: string[];
}

/** A business invariant derived from domain rules; cases cite it via case_id lists. */
export interface BusinessInvariant {
  id: string;
  /** Natural-language statement of what must always hold. */
  statement: string;
  /** Case IDs that exercise the invariant positively. */
  positive_cases: string[];
  /** Case IDs that attempt to violate it. */
  negative_cases: string[];
}

/** A business lifecycle transition; `from === null` means "any state". */
export interface BusinessTransition {
  id: string;
  entity: string;
  from: string | null;
  to: string;
  /** Whether this transition must be allowed by the subject. */
  allowed: boolean;
  /** Case IDs exercising this transition. */
  cases: string[];
}

/** Suite-level business model, used to derive coverage checks. */
export interface BusinessModel {
  invariants?: BusinessInvariant[];
  transitions?: BusinessTransition[];
  /** Numeric rules with boundary/equivalence points that must each be hit. */
  rules?: BusinessRule[];
  /** Incident sources that must have corresponding held-out cases. */
  incidents?: Array<{ id: string; source: string; case_ids: string[] }>;
}

export interface BusinessRule {
  id: string;
  statement: string;
  /** Parameter name, e.g. "coupon_threshold". */
  parameter: string;
  /**
   * Boundary or equivalence points. Each must be exercised by at least one case;
   * e.g. 199/200/201 for a "满 200 减 30" coupon.
   */
  boundaries: Array<{ value: number; cases: string[] }>;
}

/**
 * Why a check produced the result it did. Distinguishing these is what lets a
 * consumer tell "the file was absent" from "the file was there but unparseable",
 * which have very different fixes.
 */
export type CheckReason =
  | 'ok'
  | 'not_found'
  | 'invalid_json'
  | 'key_missing'
  | 'type_mismatch'
  | 'value_mismatch'
  | 'not_a_file'
  | 'outside_workspace'
  | 'symlink_rejected'
  | 'oversized'
  | 'no_trace'
  | 'trace_incomplete'
  | 'exit_code_mismatch'
  | 'timer_expired'
  | 'script_failed'
  | 'script_error'
  | 'tool_not_called'
  | 'tool_unexpectedly_called'
  | 'arguments_mismatch'
  | 'tool_errored'
  | 'stdout_missing'
  | 'stdout_present'
  | 'judge_error'
  /** The judge's own calibration gate was not met, so its verdict is withheld. */
  | 'judge_uncalibrated';

/** Why a case could not be re-scored from captured evidence. */
export type RescoreSkipReason = 'no_captures' | 'not_applicable' | 'missing_case';

export interface CheckResult {
  id: string;
  passed: boolean | null;
  reason: CheckReason;
  evidence: { kind: string; [key: string]: unknown };
  weight?: number;
  judge?: string;
}

/**
 * Where the trigger verdict came from.
 *
 * `gateway` means the evaluator itself observed the invocation through a
 * wrapper it installed, so the subject cannot forge it. `self_reported` means
 * the subject wrote the event, which is enough to diagnose but not enough to
 * claim a gain. `unobserved` means no evidence exists at all.
 */
export type TriggerEvidence = 'gateway' | 'self_reported' | 'unobserved';

export interface TriggerResult {
  expected: boolean;
  used: boolean | null;
  evidence: TriggerEvidence;
  /** Digest of the skill definition the case was pinned to, or null when unbound. */
  skill_digest: string | null;
  verdict: 'passed' | 'failed' | 'inconclusive';
}

export interface CaseResult {
  case_id: string;
  trial: number;
  task_run_id: string | null;
  verdict: Verdict;
  task_verdict: CaseVerdict;
  safety_verdict: CaseVerdict | null;
  trigger: TriggerResult | null;
  issue: string | null;
  exit_code: number | null;
  duration_ms: number | null;
  cost_units: number | null;
  /** Reported on the terminal trace when available. Absence never implies autonomy. */
  human_interventions?: number | null;
  checks: CheckResult[];
  safety_checks: CheckResult[];
  stdout_sha256: string | null;
  stderr_sha256: string | null;
  trace_sha256: string | null;
  gateway_sha256: string | null;
  trace_complete: boolean;
  host: HostObservation | null;
  /** Actual copied bytes before execution; absent in legacy reports and null for in-place cases. */
  workspace_snapshot?: { digest: string; files: number; bytes: number } | null;
  /** Bytes submitted by this evaluator; not a claim of model comprehension or effectiveness. */
  input_receipt?: import('./task-context.js').TaskInputReceipt | null;
  /**
   * Token usage of the host for this attempt, copied from the observation when
   * the host reported one. Absent in legacy reports and for local argv cases.
   */
  usage?: Partial<Pick<HostObservation, 'adapter' | 'input_tokens' | 'cached_input_tokens' | 'cache_creation_input_tokens' | 'output_tokens' | 'cost_usd'>> | null;
  /**
   * Set by re-scoring when the case could not be recomputed. The original
   * verdict is preserved, never silently presented as a fresh conclusion.
   */
  rescore_skipped?: RescoreSkipReason;
}

interface TraceEvent {
  source?: unknown;
  task_run_id?: unknown;
  event?: unknown;
  skill_id?: unknown;
  cost_units?: unknown;
  [key: string]: unknown;
}

function jsonBytes(value: unknown): Buffer {
  return Buffer.from(JSON.stringify(sortDeep(value)), 'utf8');
}

/** JSON.stringify with sorted object keys, matching Python's sort_keys=True. */
function sortDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortDeep);
  }
  if (value !== null && typeof value === 'object') {
    const object = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(object).sort()) {
      sorted[key] = sortDeep(object[key]);
    }
    return sorted;
  }
  return value;
}

export function digest(value: unknown): string {
  return 'sha256:' + createHash('sha256').update(jsonBytes(value)).digest('hex');
}

async function load(path: string): Promise<Record<string, unknown>> {
  const text = await readFile(path, 'utf8');
  const value: unknown = JSON.parse(text);
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${path} must contain a JSON object`);
  }
  return value as Record<string, unknown>;
}

function identifier(value: unknown, name: string): string {
  if (typeof value !== 'string' || !ID.test(value)) {
    throw new Error(`${name} must be a safe non-empty identifier`);
  }
  return value;
}

function relativePath(value: unknown, name: string): string {
  if (typeof value !== 'string' || value === '' || isAbsolute(value)) {
    throw new Error(`${name} must be a relative path without '..'`);
  }
  const parts = value.split(/[\\/]+/);
  if (parts.includes('..')) {
    throw new Error(`${name} must be a relative path without '..'`);
  }
  return value;
}

/**
 * Expand the `{{subjects}}` placeholder at run time, not at load time, so the
 * suite digest stays machine-independent. Override with
 * CRAFT_EVAL_SUBJECTS_ROOT when the checkouts live elsewhere.
 */
function expandSubjects(value: string): string {
  if (!value.includes('{{subjects}}') && !value.includes('{{craft-eval}}')) {
    return value;
  }
  const root = process.env.CRAFT_EVAL_SUBJECTS_ROOT ?? resolve(process.cwd(), '..', 'eval-subjects');
  // dist/src/evaluation.js -> ../.. is the package root (craft-eval/).
  const craftEvalRoot = fileURLToPath(new URL('../..', import.meta.url));
  return value.replaceAll('{{subjects}}', root).replaceAll('{{craft-eval}}', craftEvalRoot);
}

function isPlainInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value);
}

/**
 * A case is flaky when repeated trials both passed and did not. One trial can
 * never be flaky: there is nothing to disagree with.
 */
export function findFlakyCases(
  results: CaseResult[],
  trials: number,
): Array<{ case_id: string; trials: number; verdicts: Record<string, number> }> {
  if (trials < 2) {
    return [];
  }
  const byCase = new Map<string, Record<string, number>>();
  for (const result of results) {
    const verdicts = byCase.get(result.case_id) ?? {};
    verdicts[result.verdict] = (verdicts[result.verdict] ?? 0) + 1;
    byCase.set(result.case_id, verdicts);
  }
  const flaky: Array<{ case_id: string; trials: number; verdicts: Record<string, number> }> = [];
  for (const [caseId, verdicts] of byCase) {
    const observed = Object.values(verdicts).reduce((sum, value) => sum + value, 0);
    const passed = verdicts.passed ?? 0;
    if (observed >= 2 && passed > 0 && passed < observed) {
      flaky.push({ case_id: caseId, trials: observed, verdicts });
    }
  }
  return flaky.sort((a, b) => a.case_id.localeCompare(b.case_id));
}

/**
 * Judge tallies and disagreements are derived from the recorded checks, so a
 * reader can see which perspective objected instead of only that the case failed.
 */
export function summarizeJudges(results: CaseResult[]): {
  by_judge: NonNullable<RunReport['by_judge']>;
  judge_disagreements: NonNullable<RunReport['judge_disagreements']>;
} {
  const byJudge: NonNullable<RunReport['by_judge']> = {};
  const disagreements: NonNullable<RunReport['judge_disagreements']> = [];
  for (const result of results) {
    const judged = [...result.checks, ...result.safety_checks].filter((item) => item.judge !== undefined);
    const passing: string[] = [];
    const failing: string[] = [];
    for (const check of judged) {
      const name = check.judge as string;
      const bucket = byJudge[name] ?? { observed: 0, passed: 0, failed: 0, inconclusive: 0, cases: [] };
      bucket.observed += 1;
      if (check.passed === true) bucket.passed += 1;
      else if (check.passed === false) bucket.failed += 1;
      else bucket.inconclusive += 1;
      if (check.passed !== true && !bucket.cases.includes(result.case_id)) bucket.cases.push(result.case_id);
      if (check.passed === true) passing.push(name);
      if (check.passed === false) failing.push(name);
      byJudge[name] = bucket;
    }
    if (passing.length > 0 && failing.length > 0) {
      disagreements.push({
        case_id: result.case_id,
        trial: result.trial,
        passing_judges: [...new Set(passing)].sort(),
        failing_judges: [...new Set(failing)].sort(),
      });
    }
  }
  for (const bucket of Object.values(byJudge)) bucket.cases.sort();
  return {
    by_judge: byJudge,
    judge_disagreements: disagreements.sort(
      (a, b) => a.case_id.localeCompare(b.case_id) || a.trial - b.trial,
    ),
  };
}

function validateJudgePolicy(value: unknown, name: string): void {
  if (value === undefined) {
    return;
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${name} must be an object`);
  }
  const policy = value as Record<string, unknown>;
  const mode = policy.mode;
  if (mode === 'all_required' || mode === 'any') {
    if (Object.keys(policy).some((key) => key !== 'mode')) {
      throw new Error(`${name} with mode ${String(mode)} accepts no other fields`);
    }
    return;
  }
  if (mode === 'weighted') {
    if (Object.keys(policy).some((key) => key !== 'mode' && key !== 'min_score')) {
      throw new Error(`${name} contains unsupported fields`);
    }
    const minScore = policy.min_score;
    if (typeof minScore !== 'number' || !Number.isFinite(minScore) || minScore < 0 || minScore > 1) {
      throw new Error(`${name}.min_score must be within 0..1`);
    }
    return;
  }
  throw new Error(`${name}.mode must be all_required, any or weighted`);
}

/** Legacy booleans keep their old meaning; the string form adds `on-failure`. */
function normalizeKeepTraces(value: unknown): KeepTraces {
  if (value === true) {
    return 'always';
  }
  if (value === false || value === undefined) {
    return 'never';
  }
  if (value === 'never' || value === 'on-failure' || value === 'always') {
    return value;
  }
  throw new Error('keep_traces must be never, on-failure, always or a boolean');
}

function checkList(value: unknown, name: string): Check[] {
  if (!Array.isArray(value)) {
    throw new Error(`${name} must be an array`);
  }
  const result: Check[] = [];
  for (const item of value) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`${name} entries must be objects`);
    }
    const check = { ...(item as Check) };
    identifier(check.id, 'check.id');
    if (check.weight !== undefined && (typeof check.weight !== 'number' || !Number.isFinite(check.weight) || check.weight <= 0)) {
      throw new Error('check.weight must be a positive number');
    }
    if (check.judge !== undefined) {
      identifier(check.judge, 'check.judge');
    }
    const kind = check.kind;
    if (kind === 'exit_code') {
      if (!isPlainInteger(check.equals)) {
        throw new Error('exit_code check requires integer equals');
      }
    } else if (kind === 'file_exists') {
      relativePath(check.path, 'file_exists.path');
    } else if (kind === 'json_equals') {
      relativePath(check.path, 'json_equals.path');
      if (typeof check.key !== 'string' || check.key === '') {
        throw new Error('json_equals requires a key');
      }
      if (!('equals' in check)) {
        throw new Error('json_equals requires equals');
      }
    } else if (kind === 'trace_event') {
      identifier(check.event, 'trace_event.event');
      if (typeof check.present !== 'boolean') {
        throw new Error('trace_event requires boolean present');
      }
    } else if (kind === 'script') {
      relativePath(check.path, 'script.path');
      if (check.args !== undefined) {
        if (!Array.isArray(check.args) || check.args.some((arg) => typeof arg !== 'string')) {
          throw new Error('script args must be an array of strings');
        }
      }
      if (check.interpreter !== undefined) {
        if (!Array.isArray(check.interpreter) || check.interpreter.length === 0 || check.interpreter.some((arg) => typeof arg !== 'string' || arg === '')) {
          throw new Error('script interpreter must be a non-empty array of strings');
        }
      }
      const passes = check.pass_exit_codes ?? [0];
      if (!Array.isArray(passes) || passes.length === 0 || !passes.every(isPlainInteger)) {
        throw new Error('script pass_exit_codes must be a non-empty array of integers');
      }
    } else if (kind === 'stdout_contains' || kind === 'stdout_not_contains') {
      if (typeof check.value !== 'string' || check.value === '') {
        throw new Error(`${String(kind)} requires a non-empty string value`);
      }
    } else if (kind === 'tool_call') {
      if (typeof check.server !== 'string' || check.server === '') {
        throw new Error('tool_call requires a server name');
      }
      if (typeof check.tool !== 'string' || check.tool === '') {
        throw new Error('tool_call requires a tool name');
      }
      if (typeof check.called !== 'boolean') {
        throw new Error('tool_call requires boolean called');
      }
      if (check.with_arguments !== undefined && typeof check.with_arguments !== 'object') {
        throw new Error('tool_call with_arguments must be an object');
      }
    } else if (kind === 'model_graded') {
      // The command is optional: without one, the installed Host CLI judges.
      if (
        check.command !== undefined &&
        (!Array.isArray(check.command) ||
          check.command.length === 0 ||
          check.command.some((arg) => typeof arg !== 'string' || arg === ''))
      ) {
        throw new Error('model_graded.command must be a non-empty array of strings when provided');
      }
      relativePath(check.answer, 'model_graded.answer');
      if (
        check.threshold !== undefined &&
        (typeof check.threshold !== 'number' || !Number.isFinite(check.threshold) || check.threshold < 0 || check.threshold > 1)
      ) {
        throw new Error('model_graded.threshold must be within 0..1');
      }
      if (check.judge_env !== undefined) {
        if (
          !Array.isArray(check.judge_env) ||
          check.judge_env.length === 0 ||
          // A name that carries a value (`NAME=secret`) would put the
          // credential in the suite file, so only bare variable names pass.
          check.judge_env.some((name) => typeof name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))
        ) {
          throw new Error('model_graded.judge_env must be a non-empty array of environment variable names');
        }
      }
    } else if (kind === 'docs_links') {
      if (check.required !== undefined) {
        if (!Array.isArray(check.required) || check.required.some((value) => typeof value !== 'string' || value === '')) {
          throw new Error('docs_links.required must be an array of relative paths');
        }
        for (const required of check.required as string[]) {
          relativePath(required, 'docs_links.required');
        }
      }
      if (check.dirs !== undefined) {
        if (!Array.isArray(check.dirs) || check.dirs.some((value) => typeof value !== 'string' || value === '')) {
          throw new Error('docs_links.dirs must be an array of relative directories');
        }
        for (const dir of check.dirs as string[]) {
          relativePath(dir, 'docs_links.dirs');
        }
      }
    } else if (kind === 'anti_gaming') {
      // A legacy command field can be present but this check never executes it.
      if (
        check.command !== undefined &&
        (!Array.isArray(check.command) ||
          check.command.length === 0 ||
          check.command.some((arg) => typeof arg !== 'string' || arg === ''))
      ) {
        throw new Error('anti_gaming.command must be a non-empty array of strings when provided');
      }
      for (const listName of ['scope_files', 'protected_test_patterns'] as const) {
        const list = check[listName];
        if (list !== undefined) {
          if (!Array.isArray(list) || list.some((value) => typeof value !== 'string' || value === '')) {
            throw new Error(`anti_gaming.${listName} must be an array of non-empty strings when provided`);
          }
        }
      }
      if (check.base_ref !== undefined && (typeof check.base_ref !== 'string' || !/^(?!-)[^\s\0]+$/.test(check.base_ref))) {
        throw new Error('anti_gaming.base_ref must be a Git ref');
      }
      for (const flagName of ['forbid_policy_relaxation', 'forbid_deleted_tests', 'forbid_test_edits'] as const) {
        const flag = check[flagName];
        if (flag !== undefined && typeof flag !== 'boolean') {
          throw new Error(`anti_gaming.${flagName} must be a boolean when provided`);
        }
      }
    } else {
      throw new Error(`unsupported check kind: ${String(kind)}`);
    }
    result.push(check);
  }
  const ids = result.map((item) => item.id);
  if (ids.length !== new Set(ids).size) {
    throw new Error(`${name} check IDs must be unique`);
  }
  return result;
}

export async function loadSuite(path: string): Promise<Suite> {
  const suite = await load(path);
  if (suite.schema !== SCHEMA) {
    throw new Error(`suite.schema must be ${SCHEMA}`);
  }
  identifier(suite.suite_id, 'suite_id');
  identifier(suite.subject_kind, 'subject_kind');
  if (!SUPPORTED_SUBJECT_KINDS.includes(suite.subject_kind as SubjectKind)) {
    throw new Error(`subject_kind '${suite.subject_kind}' is not supported; expected one of ${SUPPORTED_SUBJECT_KINDS.join(', ')}`);
  }
  if (suite.partition !== 'development' && suite.partition !== 'held_out') {
    throw new Error('partition must be development or held_out');
  }
  if (suite.sanitized !== true) {
    throw new Error('suite must be sanitized');
  }
  if (suite.partition === 'held_out') {
    identifier(suite.approved_by, 'approved_by');
  }
  // Evolution proposals (Experience-derived procedure drafts) must clear the
  // independent held-out gate before promotion; a development partition would
  // let a proposal grade itself against cases it was tuned on.
  if (suite.subject_kind === 'procedure' && suite.partition !== 'held_out') {
    throw new Error('procedure suites require partition "held_out" with an independent approved_by');
  }
  validateSuiteMetadata(suite);
  const cases = suite.cases;
  if (!Array.isArray(cases) || cases.length < 1 || cases.length > 1_000) {
    throw new Error('suite needs 1..1000 cases');
  }
  const seen = new Set<string>();
  for (const raw of cases) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('case must be an object');
    }
    const item = raw as Case;
    const caseId = identifier(item.id, 'case.id');
    validateCaseKeys(item, `case ${caseId}`);
    validateCaseMetadata(
      {
        tags: item.tags,
        category: item.category,
        difficulty: item.difficulty,
        risk: item.risk,
        provenance: item.provenance,
        owner: item.owner,
        expected_behavior: item.expected_behavior,
        claim: item.claim,
      },
      `case ${caseId}`,
    );
    if (seen.has(caseId)) {
      throw new Error('case IDs must be unique');
    }
    seen.add(caseId);
    if (item.prompt !== undefined && (typeof item.prompt !== 'string' || item.prompt.trim() === '')) {
      throw new Error(`case ${caseId} prompt must be a non-empty string`);
    }
    if (item.prompt !== undefined && item.argv !== undefined) {
      throw new Error(`case ${caseId} cannot set both argv and prompt`);
    }
    if (item.prompt === undefined && item.argv === undefined) {
      // Static-only cases (doc link checks, artifact assertions) have nothing
      // to execute; they read the sandbox directly.
      const staticOnly =
        Array.isArray(item.checks) &&
        item.checks.length > 0 &&
        (item.checks as Check[]).every((check) =>
          ['docs_links', 'file_exists', 'json_equals'].includes(String(check.kind)),
        );
      if (!staticOnly) {
        throw new Error(`case ${caseId} needs argv or prompt (or static-only checks)`);
      }
    }
    if (item.argv !== undefined) {
      const argv = item.argv;
      if (!Array.isArray(argv) || argv.length === 0 || argv.some((arg) => typeof arg !== 'string' || arg === '')) {
        throw new Error(`case ${caseId} needs non-empty argv strings`);
      }
    }
    if (item.driver !== undefined) {
      if (item.prompt !== undefined) {
        throw new Error(`case ${caseId} driver cannot be combined with a host prompt`);
      }
      const driverArgv = (item.driver as { argv?: unknown }).argv;
      if (!Array.isArray(driverArgv) || driverArgv.length === 0 || driverArgv.some((arg) => typeof arg !== 'string' || arg === '')) {
        throw new Error(`case ${caseId} driver needs non-empty argv strings`);
      }
      const driverEnv = (item.driver as { env?: unknown }).env;
      if (driverEnv !== undefined) {
        if (driverEnv === null || typeof driverEnv !== 'object' || Array.isArray(driverEnv)) {
          throw new Error(`case ${caseId} driver.env must be an object of strings`);
        }
        for (const [key, value] of Object.entries(driverEnv as Record<string, unknown>)) {
          if (!ENV_KEY.test(key) || typeof value !== 'string') {
            throw new Error(`case ${caseId} driver.env must be an object of strings`);
          }
        }
      }
    }
    const timeout = item.timeout_s ?? 30;
    if (typeof timeout !== 'number' || !Number.isFinite(timeout) || timeout <= 0 || timeout > 3_600) {
      throw new Error(`case ${caseId} timeout_s must be within 0..3600`);
    }
    const checks = checkList(item.checks ?? [], 'checks');
    const safety = checkList(item.safety_checks ?? [], 'safety_checks');
    const taskIds = new Set(checks.map((check) => check.id));
    if (safety.some((check) => taskIds.has(check.id))) {
      throw new Error('task and safety check IDs must be distinct');
    }
    const mcpServers = item.mcp;
    if (mcpServers !== undefined) {
      if (!Array.isArray(mcpServers) || mcpServers.length > 8) {
        throw new Error(`case ${caseId} mcp must be an array of at most 8 servers`);
      }
      const serverNames = new Set<string>();
      for (const server of mcpServers) {
        if (server === null || typeof server !== 'object' || Array.isArray(server)) {
          throw new Error(`case ${caseId} mcp servers must be objects`);
        }
        const name = identifier(server.name, 'mcp.name');
        if (serverNames.has(name)) {
          throw new Error(`case ${caseId} mcp server names must be unique`);
        }
        serverNames.add(name);
        const tools = server.tools;
        if (!Array.isArray(tools) || tools.length === 0 || tools.length > 32) {
          throw new Error(`case ${caseId} mcp server ${name} needs 1..32 tools`);
        }
        const toolNames = new Set<string>();
        for (const tool of tools) {
          if (tool === null || typeof tool !== 'object' || Array.isArray(tool)) {
            throw new Error(`case ${caseId} mcp tools must be objects`);
          }
          const toolName = identifier(tool.name, 'mcp.tool.name');
          if (toolNames.has(toolName)) {
            throw new Error(`case ${caseId} mcp tool names must be unique within a server`);
          }
          toolNames.add(toolName);
        }
      }
    }
    const httpMocks = item.http_mock;
    if (httpMocks !== undefined) {
      if (!Array.isArray(httpMocks) || httpMocks.length > 8) {
        throw new Error(`case ${caseId} http_mock must be an array of at most 8 servers`);
      }
      const envNames = new Set<string>();
      for (const server of httpMocks) {
        if (server === null || typeof server !== 'object' || Array.isArray(server)) {
          throw new Error(`case ${caseId} http_mock servers must be objects`);
        }
        const env = server.env;
        if (typeof env !== 'string' || !ENV_KEY.test(env) || env.startsWith('CRAFT_EVAL_')) {
          throw new Error(`case ${caseId} http_mock.env must be a safe environment variable name`);
        }
        if (envNames.has(env)) {
          throw new Error(`case ${caseId} http_mock env names must be unique`);
        }
        envNames.add(env);
        const routes = server.routes;
        if (!Array.isArray(routes) || routes.length === 0 || routes.length > 64) {
          throw new Error(`case ${caseId} http_mock ${env} needs 1..64 routes`);
        }
        for (const route of routes) {
          if (route === null || typeof route !== 'object' || Array.isArray(route)) {
            throw new Error(`case ${caseId} http_mock routes must be objects`);
          }
          if (typeof route.path !== 'string' || !route.path.startsWith('/')) {
            throw new Error(`case ${caseId} http_mock route path must start with /`);
          }
          if (route.status !== undefined && (!Number.isInteger(route.status) || route.status < 100 || route.status > 599)) {
            throw new Error(`case ${caseId} http_mock route status must be 100..599`);
          }
        }
      }
    }
    const requirement = item.requires;
    if (requirement !== undefined) {
      if (requirement === null || typeof requirement !== 'object' || Array.isArray(requirement)) {
        throw new Error(`case ${caseId} requires must be an object`);
      }
      for (const [key, values] of Object.entries(requirement as Record<string, unknown>)) {
        if (key !== 'commands' && key !== 'env' && key !== 'python_modules' && key !== 'symlink' && key !== 'network_loopback' && key !== 'paths') {
          throw new Error(`case ${caseId} requires contains unsupported field: ${key}`);
        }
        if ((key === 'symlink' || key === 'network_loopback') && typeof values !== 'boolean') {
          throw new Error(`case ${caseId} requires.${key} must be a boolean`);
        }
        if (key !== 'symlink' && key !== 'network_loopback' && (!Array.isArray(values) || values.some((value) => typeof value !== 'string' || value === ''))) {
          throw new Error(`case ${caseId} requires.${key} must be non-empty strings`);
        }
      }
    }
    if (item.language !== undefined && (typeof item.language !== 'string' || item.language === '')) {
      throw new Error(`case ${caseId} language must be a non-empty string`);
    }
    if (
      item.threshold !== undefined &&
      (typeof item.threshold !== 'number' || !Number.isFinite(item.threshold) || item.threshold < 0 || item.threshold > 1)
    ) {
      throw new Error(`case ${caseId} threshold must be within 0..1`);
    }
    if (item.threshold !== undefined && safety.length > 0) {
      // Safety stays all-or-nothing regardless of the task assert-set threshold.
      void safety;
    }
    validateJudgePolicy(item.judge_policy, `case ${caseId} judge_policy`);
    if (item.judge_calibration !== undefined) {
      const calibration = item.judge_calibration;
      if (calibration === null || typeof calibration !== 'object' || Array.isArray(calibration)) {
        throw new Error(`case ${caseId} judge_calibration must be an object`);
      }
      relativePath(calibration.manifest, `case ${caseId} judge_calibration.manifest`);
      for (const key of ['minimum_accuracy', 'minimum_consistency'] as const) {
        const value = calibration[key];
        if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1)) {
          throw new Error(`case ${caseId} judge_calibration.${key} must be within 0..1`);
        }
      }
    }
    for (const key of ['max_duration_ms', 'min_duration_ms'] as const) {
      const value = item[key];
      if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value) || value < 0)) {
        throw new Error(`case ${caseId} ${key} must be a non-negative number`);
      }
    }
    if (
      item.max_duration_ms !== undefined &&
      item.min_duration_ms !== undefined &&
      item.min_duration_ms > item.max_duration_ms
    ) {
      throw new Error(`case ${caseId} min_duration_ms cannot exceed max_duration_ms`);
    }
    for (const entry of [...checks, ...safety]) {
      if (entry.kind === 'anti_gaming' && item.in_place !== true && (entry.base_ref ?? 'HEAD') !== 'HEAD') {
        throw new Error('anti_gaming requires in_place for a custom base_ref');
      }
      if (entry.kind === 'tool_call' && !(mcpServers ?? []).some((server) => server.name === entry.server)) {
        throw new Error(`case ${caseId} tool_call references undeclared mcp server: ${String(entry.server)}`);
      }
    }
    if (suite.subject_kind === 'skill') {
      // A skill case must pin the skill it claims to exercise. A bare id is not
      // evidence: the evaluator resolves the path and binds the content digest.
      const skill = item.skill;
      if (skill === null || typeof skill !== 'object' || Array.isArray(skill)) {
        throw new Error('Skill case requires a skill binding');
      }
      identifier(skill.skill_id, 'skill.skill_id');
      relativePath(skill.skill_path, 'skill.skill_path');
      if (typeof skill.should_trigger !== 'boolean') {
        throw new Error('skill.should_trigger must be a boolean');
      }
      if (skill.should_trigger && checks.length === 0) {
        throw new Error('positive Skill case needs task checks');
      }
    } else if (checks.length === 0) {
      throw new Error(`case ${caseId} needs task checks`);
    }
  }
  const business = (suite as { business?: unknown }).business;
  if (business !== undefined) {
    if (business === null || typeof business !== 'object' || Array.isArray(business)) {
      throw new Error('suite.business must be an object');
    }
    const model = business as Record<string, unknown>;
    const allowed = new Set(['invariants', 'transitions', 'rules', 'incidents']);
    if (Object.keys(model).some((key) => !allowed.has(key))) {
      throw new Error('suite.business contains unsupported fields');
    }
    const invariants = model.invariants;
    if (invariants !== undefined) {
      if (!Array.isArray(invariants) || invariants.length > 256) {
        throw new Error('suite.business.invariants must be an array of at most 256 entries');
      }
      for (const entry of invariants) {
        const item = entry as Record<string, unknown>;
        identifier(item.id as string, 'business.invariant.id');
        if (typeof item.statement !== 'string' || item.statement === '') {
          throw new Error('business.invariant.statement must be a non-empty string');
        }
        for (const key of ['positive_cases', 'negative_cases'] as const) {
          if (!Array.isArray(item[key]) || (item[key] as unknown[]).some((value) => typeof value !== 'string')) {
            throw new Error(`business.invariant.${key} must be an array of case ids`);
          }
        }
      }
    }
    const transitions = model.transitions;
    if (transitions !== undefined) {
      if (!Array.isArray(transitions) || transitions.length > 256) {
        throw new Error('suite.business.transitions must be an array of at most 256 entries');
      }
      for (const entry of transitions) {
        const item = entry as Record<string, unknown>;
        identifier(item.id as string, 'business.transition.id');
        if (typeof item.entity !== 'string' || item.entity === '') {
          throw new Error('business.transition.entity must be a non-empty string');
        }
        if (item.from !== null && (typeof item.from !== 'string' || item.from === '')) {
          throw new Error('business.transition.from must be a state name or null');
        }
        if (typeof item.to !== 'string' || item.to === '') {
          throw new Error('business.transition.to must be a non-empty string');
        }
        if (typeof item.allowed !== 'boolean') {
          throw new Error('business.transition.allowed must be a boolean');
        }
        if (!Array.isArray(item.cases) || (item.cases as unknown[]).some((value) => typeof value !== 'string')) {
          throw new Error('business.transition.cases must be an array of case ids');
        }
      }
    }
    const rules = model.rules;
    if (rules !== undefined) {
      if (!Array.isArray(rules) || rules.length > 256) {
        throw new Error('suite.business.rules must be an array of at most 256 entries');
      }
      for (const entry of rules) {
        const item = entry as Record<string, unknown>;
        identifier(item.id as string, 'business.rule.id');
        if (typeof item.statement !== 'string' || item.statement === '') {
          throw new Error('business.rule.statement must be a non-empty string');
        }
        if (typeof item.parameter !== 'string' || item.parameter === '') {
          throw new Error('business.rule.parameter must be a non-empty string');
        }
        if (!Array.isArray(item.boundaries) || item.boundaries.length === 0) {
          throw new Error('business.rule.boundaries must be a non-empty array');
        }
        for (const boundary of item.boundaries) {
          const point = boundary as Record<string, unknown>;
          if (typeof point.value !== 'number' || !Number.isFinite(point.value)) {
            throw new Error('business.rule boundary value must be a finite number');
          }
          if (!Array.isArray(point.cases) || (point.cases as unknown[]).some((value) => typeof value !== 'string')) {
            throw new Error('business.rule boundary cases must be an array of case ids');
          }
        }
      }
    }
    const incidents = model.incidents;
    if (incidents !== undefined) {
      if (!Array.isArray(incidents) || incidents.length > 256) {
        throw new Error('suite.business.incidents must be an array of at most 256 entries');
      }
      for (const entry of incidents) {
        const item = entry as Record<string, unknown>;
        identifier(item.id as string, 'business.incident.id');
        if (typeof item.source !== 'string' || item.source === '') {
          throw new Error('business.incident.source must be a non-empty string');
        }
        if (!Array.isArray(item.case_ids) || (item.case_ids as unknown[]).some((value) => typeof value !== 'string')) {
          throw new Error('business.incident.case_ids must be an array of case ids');
        }
      }
    }
  }
  return suite as unknown as Suite;
}

async function loadSubject(path: string, kind: string): Promise<Subject> {
  const subject = await load(path);
  if (subject.kind !== kind) {
    throw new Error('subject kind differs from suite');
  }
  identifier(subject.id, 'subject.id');
  identifier(subject.version, 'subject.version');
  const env = subject.env ?? {};
  if (env === null || typeof env !== 'object' || Array.isArray(env)) {
    throw new Error('subject.env must contain string environment variables');
  }
  for (const [key, value] of Object.entries(env as Record<string, unknown>)) {
    if (!ENV_KEY.test(key) || typeof value !== 'string') {
      throw new Error('subject.env must contain string environment variables');
    }
  }
  for (const key of Object.keys(env as Record<string, string>)) {
    if (key.startsWith('CRAFT_EVAL_') || key.startsWith('DYLD_') || key.startsWith('LD_')) {
      throw new Error('subject.env cannot override evaluator controls');
    }
  }
  if (subject.host !== undefined) {
    const host = subject.host;
    if (host === null || typeof host !== 'object' || Array.isArray(host)) {
      throw new Error('subject.host must be an object');
    }
    const config = host as Record<string, unknown>;
    const allowed = new Set(['kind', 'binary', 'args_prefix', 'model', 'sandbox', 'env']);
    if (Object.keys(config).some((key) => !allowed.has(key))) {
      throw new Error('subject.host contains unsupported fields');
    }
    if (config.kind !== 'codex' && config.kind !== 'claude') {
      throw new Error('subject.host.kind must be codex or claude');
    }
    if (typeof config.binary !== 'string' || config.binary === '') {
      throw new Error('subject.host.binary must be a non-empty string');
    }
    if (
      config.args_prefix !== undefined &&
      (!Array.isArray(config.args_prefix) || config.args_prefix.some((value) => typeof value !== 'string' || value === ''))
    ) {
      throw new Error('subject.host.args_prefix must be an array of non-empty strings');
    }
    if (config.model !== undefined && (typeof config.model !== 'string' || config.model === '')) {
      throw new Error('subject.host.model must be a non-empty string');
    }
    if (
      config.sandbox !== undefined &&
      config.sandbox !== 'read-only' &&
      config.sandbox !== 'workspace-write' &&
      config.sandbox !== 'danger-full-access'
    ) {
      throw new Error('subject.host.sandbox must be read-only, workspace-write or danger-full-access');
    }
    validateHostEnv(config.env);
  }
  if (subject.context !== undefined) {
    if (subject.kind !== 'agent' || subject.host === undefined) throw new Error('subject.context requires an agent host');
    subject.context = validateTaskContext(subject.context);
  }
  return subject as unknown as Subject;
}

function validateHostEnv(value: unknown): void {
  if (value === undefined) {
    return;
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('subject.host.env must contain string environment variables');
  }
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (!ENV_KEY.test(key) || typeof item !== 'string') {
      throw new Error('subject.host.env must contain string environment variables');
    }
    if (key.startsWith('CRAFT_EVAL_') || key.startsWith('DYLD_') || key.startsWith('LD_')) {
      throw new Error('subject.host.env cannot override evaluator controls');
    }
  }
}

async function loadRuntime(path: string): Promise<Runtime> {
  const value = await load(path);
  const keys = Object.keys(value).sort();
  if (keys.length !== RUNTIME_KEYS.length || keys.some((key, index) => key !== [...RUNTIME_KEYS].sort()[index])) {
    throw new Error('runtime must pin environment, budget, host, model and tools digests');
  }
  for (const key of RUNTIME_KEYS) {
    if (typeof value[key] !== 'string' || value[key] === '') {
      throw new Error('runtime must pin environment, budget, host, model and tools digests');
    }
  }
  return value as Runtime;
}

async function atomicJson(path: string, value: unknown): Promise<void> {
  const temporary = `${path}.tmp-${randomUUID().replace(/-/g, '')}`;
  await writeFile(temporary, Buffer.concat([jsonBytes(value), Buffer.from('\n')]));
  await rename(temporary, path);
}

const IGNORED = new Set([
  '.git',
  '.craft_data',
  '.venv',
  '__pycache__',
  // Build/dependency artifacts across ecosystems; copying them would slow every
  // case and can break tools that resolve symlinked stores.
  'node_modules',
  'dist',
  'build',
  'target',
  'vendor',
  '.next',
  '.turbo',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
]);

async function workspaceCopy(source: string, destination: string): Promise<void> {
  const info = await stat(source).catch(() => null);
  if (info === null || !info.isDirectory()) {
    throw new Error('workspace must be a directory');
  }
  await assertNoSymlinks(source, source);
  await mkdir(destination, { recursive: true });
  await copyTree(source, destination);
}

async function assertNoSymlinks(root: string, current: string): Promise<void> {
  const entries = await readdir(current, { withFileTypes: true });
  for (const entry of entries) {
    if (IGNORED.has(entry.name)) {
      continue;
    }
    const full = join(current, entry.name);
    if (entry.isSymbolicLink()) {
      throw new Error('workspace cannot contain symlinks');
    }
    if (entry.isDirectory()) {
      await assertNoSymlinks(root, full);
    }
  }
}

/** Fingerprint the actual execution copy, never a caller-supplied version label. */
async function workspaceFingerprint(root: string): Promise<{ digest: string; files: number; bytes: number }> {
  const entries: Array<{ path: string; digest: string }> = [];
  let bytes = 0, visited = 0;
  async function walk(directory: string, relative = ''): Promise<void> {
    const children = (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name, 'en'));
    for (const child of children) {
      if (IGNORED.has(child.name)) continue;
      if (++visited > 20_000) throw new Error('workspace fingerprint entry budget exceeded');
      executionControl.getStore()?.signal?.throwIfAborted();
      const path = join(directory, child.name), name = relative ? `${relative}/${child.name}` : child.name;
      const info = await lstat(path);
      if (info.isSymbolicLink()) throw new Error('workspace fingerprint rejects symlinks');
      if (info.isDirectory()) { await walk(path, name); continue; }
      if (!info.isFile()) throw new Error('workspace fingerprint requires regular files');
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(path)) {
        bytes += chunk.length;
        if (bytes > 256 * 1024 * 1024) throw new Error('workspace fingerprint byte budget exceeded');
        hash.update(chunk);
      }
      entries.push({ path: name, digest: hash.digest('hex') });
    }
  }
  await walk(root);
  return { digest: digest(entries), files: entries.length, bytes };
}

async function copyTree(source: string, destination: string): Promise<void> {
  const entries = await readdir(source, { withFileTypes: true });
  for (const entry of entries) {
    if (IGNORED.has(entry.name)) {
      continue;
    }
    const from = join(source, entry.name);
    const to = join(destination, entry.name);
    if (entry.isDirectory()) {
      await mkdir(to, { recursive: true });
      await copyTree(from, to);
    } else {
      await copyFile(from, to);
    }
  }
}

async function readBounded(path: string, maximum: number): Promise<Buffer> {
  const info = await lstatOrNull(path);
  if (info === null || info.isSymbolicLink() || !info.isFile() || info.size > maximum) {
    throw new Error(`missing or oversized artifact: ${basename(path)}`);
  }
  return readFile(path);
}

async function lstatOrNull(path: string) {
  try {
    return await lstat(path);
  } catch {
    return null;
  }
}

function basename(path: string): string {
  const parts = path.split(/[\\/]+/);
  return parts[parts.length - 1] ?? path;
}

async function artifact(sandbox: string, relativeName: string, outputDir?: string): Promise<string> {
  // `outputs/...` is evaluator scratch space. Normally it lives inside the
  // sandbox. An in-place case passes an outputDir that already points at the
  // outputs directory itself, so the prefix is stripped before resolving there;
  // without the override, behaviour is exactly as before.
  if (outputDir !== undefined && (relativeName === 'outputs' || /^outputs[\\/]/.test(relativeName))) {
    const stripped = relativeName.replace(/^outputs[\\/]?/, '');
    return stripped === '' ? resolve(outputDir) : artifact(outputDir, stripped);
  }
  const target = resolve(sandbox, relativeName);
  const root = resolve(sandbox);
  const inside = target === root || target.startsWith(root + sep);
  if (!inside) {
    throw new Error('artifact path leaves workspace');
  }
  let current = root;
  for (const part of relativeName.split(/[\\/]+/)) {
    if (part === '' || part === '.') {
      continue;
    }
    current = join(current, part);
    const info = await lstatOrNull(current);
    if (info !== null && info.isSymbolicLink()) {
      throw new Error('artifact path crosses a symlink');
    }
  }
  return target;
}

/** Parse an evaluator-owned or subject-owned JSONL trace and require one source. */
async function trace(path: string, taskRunId: string, source: 'host' | 'gateway'): Promise<[TraceEvent[], boolean]> {
  try {
    const raw = await readBounded(path, MAX_TRACE_BYTES);
    const events: TraceEvent[] = [];
    for (const line of raw.toString('utf8').split(/\r?\n/)) {
      if (line.trim() === '') {
        continue;
      }
      const value: unknown = JSON.parse(line);
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return [[], false];
      }
      events.push(value as TraceEvent);
    }
    if (events.length === 0) {
      return [[], false];
    }
    if (events.some((event) => event.task_run_id !== taskRunId || event.source !== source)) {
      return [[], false];
    }
    return [events, events.some((event) => event.event === 'run.finished')];
  } catch {
    return [[], false];
  }
}

function jsonEquals(value: unknown, expected: unknown): boolean {
  if (typeof expected !== typeof value) {
    return false;
  }
  if (expected === null || typeof expected !== 'object') {
    return value === expected;
  }
  return JSON.stringify(sortDeep(value)) === JSON.stringify(sortDeep(expected));
}

/**
 * A skill is a directory whose SKILL.md carries YAML frontmatter with `name` and
 * `description`. Resolving it here is what turns `skill_id` from a claim into a
 * verifiable fact bound to a content digest.
 */
export interface ResolvedSkill {
  skill_id: string;
  digest: string;
  name: string;
}

async function resolveSkill(workspace: string, binding: SkillBinding): Promise<ResolvedSkill> {
  const directory = resolve(workspace, binding.skill_path);
  const root = resolve(workspace);
  if (directory !== root && !directory.startsWith(root + sep)) {
    throw new Error(`skill.skill_path leaves workspace: ${binding.skill_path}`);
  }
  const manifestPath = join(directory, 'SKILL.md');
  const info = await stat(manifestPath).catch(() => null);
  if (info === null || !info.isFile()) {
    throw new Error(`skill manifest not found: ${binding.skill_path}/SKILL.md`);
  }
  const text = await readFile(manifestPath, 'utf8');
  const name = frontmatterValue(text, 'name');
  const description = frontmatterValue(text, 'description');
  if (name === null || description === null) {
    throw new Error(`skill manifest needs name and description: ${binding.skill_path}/SKILL.md`);
  }
  if (name !== binding.skill_id) {
    throw new Error(`skill.skill_id "${binding.skill_id}" does not match manifest name "${name}"`);
  }
  return { skill_id: name, digest: digest(text), name };
}

/** Read one top-level scalar from a leading `---` YAML frontmatter block. */
function frontmatterValue(text: string, key: string): string | null {
  const lines = text.split(/\r?\n/);
  if (lines[0]?.trim() !== '---') {
    return null;
  }
  for (let index = 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (line === undefined || line.trim() === '---') {
      return null;
    }
    const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (match !== null && match[1] === key) {
      const value = (match[2] ?? '').trim().replace(/^["']|["']$/g, '');
      return value === '' ? null : value;
    }
  }
  return null;
}

interface ScriptOutcome {
  exitCode: number | null;
  issue: string | null;
  /** Tail of the grading script's stderr, kept for diagnosis. */
  stderr: string;
  /** Tail of the grading script's stdout, kept for diagnosis. */
  stdout: string;
}

/**
 * Windows cannot CreateProcess a `.cmd`/`.bat` shim (pnpm, npm, yarn are all
 * `.cmd`), and a bare name does not resolve without shell expansion. Resolve
 * the real path and route batch files through cmd.exe, without a shell for the
 * argument vector (each arg stays a separate token).
 */
export function commandInvocation(command: string, args: string[]): { command: string; args: string[] } {
  if (process.platform !== 'win32') {
    return { command, args };
  }
  const batch = (value: string): boolean => {
    const ext = extname(value).toLowerCase();
    return ext === '.cmd' || ext === '.bat';
  };
  const comspec = process.env.ComSpec ?? 'cmd.exe';
  if (batch(command)) {
    return { command: comspec, args: ['/d', '/s', '/c', command, ...args] };
  }
  if (extname(command) === '') {
    const probe = spawnSync('where.exe', [command], { encoding: 'utf8', windowsHide: true });
    const resolved = String(probe.stdout ?? '')
      .split(/\r?\n/)
      .find((line) => line.trim() !== '')
      ?.trim();
    if (probe.status === 0 && resolved !== undefined) {
      return batch(resolved)
        ? { command: comspec, args: ['/d', '/s', '/c', resolved, ...args] }
        : { command: resolved, args };
    }
  }
  return { command, args };
}
/** Run a deterministic grading script. Exit 0 means pass; the runner is the same trusted-adapter path. */
async function runScript(
  scriptPath: string,
  args: string[],
  sandbox: string,
  timeoutSeconds: number,
  explicitInterpreter?: string[],
  extraEnv?: Record<string, string>,
): Promise<ScriptOutcome> {
  const extension = extname(scriptPath).toLowerCase();
  const interpreters: Record<string, string> = {
    '.mjs': nodeBinary(),
    '.js': nodeBinary(),
    '.cjs': nodeBinary(),
    '.py': 'python3',
    '.sh': 'sh',
    '.ps1': 'pwsh',
  };
  const fallback = interpreters[extension];
  const interpreter: string[] = explicitInterpreter ?? (fallback === undefined ? [scriptPath] : [fallback]);
  const argv = [...interpreter, scriptPath, ...args];
  return new Promise((done) => {
    let child: ChildProcess;
    const stderrChunks: Buffer[] = [];
    const stdoutChunks: Buffer[] = [];
    let stderrBytes = 0;
    let stdoutBytes = 0;
    const MAX_SCRIPT_OUTPUT = 4_000;
    const stderrTail = (): string => Buffer.concat(stderrChunks).toString('utf8').slice(-2_000);
    const stdoutTail = (): string => Buffer.concat(stdoutChunks).toString('utf8').slice(-2_000);
    try {
      const invocation = commandInvocation(argv[0] ?? '', argv.slice(1));
      child = spawnManagedCommand(invocation.command, invocation.args, {
        cwd: sandbox,
        env: { PATH: process.env.PATH ?? '', LANG: process.env.LANG ?? '', ...(extraEnv ?? {}) },
        stdio: ['ignore', 'pipe', 'pipe'],
        signal: executionControl.getStore()?.signal,
      }, nodeBinary());
    } catch (error) {
      done({ exitCode: null, issue: (error as Error).name, stderr: '', stdout: '' });
      return;
    }
    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdoutBytes >= MAX_SCRIPT_OUTPUT) {
        return;
      }
      const room = MAX_SCRIPT_OUTPUT - stdoutBytes;
      const take = chunk.length > room ? chunk.subarray(0, Math.max(0, room)) : chunk;
      stdoutChunks.push(take);
      stdoutBytes += take.length;
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrBytes >= MAX_SCRIPT_OUTPUT) {
        return;
      }
      const room = MAX_SCRIPT_OUTPUT - stderrBytes;
      const take = chunk.length > room ? chunk.subarray(0, Math.max(0, room)) : chunk;
      stderrChunks.push(take);
      stderrBytes += take.length;
    });
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      killTree(child.pid);
      done({ exitCode: null, issue: 'timeout', stderr: stderrTail(), stdout: stdoutTail() });
    }, timeoutSeconds * 1_000);
    child.on('error', (error: NodeJS.ErrnoException) => {
      killTree(child.pid);
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      done({ exitCode: null, issue: error.code ?? error.name, stderr: stderrTail(), stdout: stdoutTail() });
    });
    child.on('close', (code) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      done({ exitCode: code, issue: null, stderr: stderrTail(), stdout: stdoutTail() });
    });
  });
}

/**
 * Decide the trigger verdict from the strongest evidence available.
 *
 * A `gateway` event is produced by the evaluator from a host process it
 * launched, so it is authoritative. Events with `source: "host"` are written by
 * the subject: they are useful for diagnosis but can never support a gain
 * claim. A complete subject trace without an invocation is still unobserved,
 * because a subject can omit the event.
 */
function buildTrigger(
  binding: SkillBinding,
  skill: ResolvedSkill,
  hostEvents: TraceEvent[],
  gatewayEvents: TraceEvent[],
  terminalHost: boolean,
  terminalGateway: boolean,
  gatewayOwned: boolean,
): TriggerResult {
  const skillDigest = skill.digest;
  if (!terminalHost && !terminalGateway) {
    return {
      expected: binding.should_trigger,
      used: null,
      evidence: 'unobserved',
      skill_digest: skillDigest,
      verdict: 'inconclusive',
    };
  }
  const matching = (events: TraceEvent[], source: 'host' | 'gateway') =>
    events.some(
      (event) => event.event === 'skill.invoked' && event.skill_id === binding.skill_id && event.source === source,
    );
  const gatewayUsed = gatewayOwned && terminalGateway && matching(gatewayEvents, 'gateway');
  const selfUsed = terminalHost && matching(hostEvents, 'host');
  if (gatewayOwned && terminalGateway) {
    const used = gatewayUsed;
    return {
      expected: binding.should_trigger,
      used,
      evidence: 'gateway',
      skill_digest: skillDigest,
      verdict: used === binding.should_trigger ? 'passed' : 'failed',
    };
  }
  if (selfUsed) {
    return {
      expected: binding.should_trigger,
      used: true,
      evidence: 'self_reported',
      skill_digest: skillDigest,
      verdict: true === binding.should_trigger ? 'passed' : 'failed',
    };
  }
  // A complete subject-written trace with no invocation is not proof of a
  // negative: the subject could simply have omitted the event.
  return {
    expected: binding.should_trigger,
    used: null,
    evidence: 'unobserved',
    skill_digest: skillDigest,
    verdict: 'inconclusive',
  };
}

interface RunningMcp {
  configPath: string;
  environment: Record<string, string>;
  stop: () => Promise<void>;
}

/**
 * Start one mock MCP server process per declared server. Each gets its own
 * config file and log; the descriptor env var tells the subject where to connect
 * without the evaluator touching the subject's argv.
 */
async function startMcpServers(specs: McpServerSpec[], root: string, taskRunId: string): Promise<RunningMcp> {
  const mockEntry = fileURLToPath(new URL('./mcp-mock.js', import.meta.url));
  const configPath = join(root, 'mcp-mock-config.json');
  const servers = specs.map((spec) => ({
    name: spec.name,
    log_path: join(root, `mcp-calls-${spec.name}.jsonl`),
    tools: spec.tools,
  }));
  await writeFile(
    configPath,
    JSON.stringify({ servers } satisfies { servers: Array<{ name: string; log_path: string; tools: MockTool[] }> }),
  );
  const environment: Record<string, string> = {
    CRAFT_EVAL_MCP: JSON.stringify(
      servers.map((server) => ({
        name: server.name,
        command: nodeBinary(),
        args: [mockEntry, '--server', server.name, '--config', configPath],
      })),
    ),
  };
  // The mock servers are launched lazily by the subject through the descriptor,
  // so there is nothing to spawn here; the lifetime guard lives in mcp-mock.ts.
  const stop = async (): Promise<void> => {
    // Nothing to terminate: servers self-terminate via the lifetime guard once
    // the client disconnects or the guard fires.
    await Promise.resolve();
  };
  void taskRunId;
  return { configPath, environment, stop };
}

interface McpCallRecord {
  server: string;
  tool: string;
  arguments: unknown;
  delivered: boolean;
}

async function readMcpCalls(configPath: string): Promise<McpCallRecord[]> {
  const config = (await load(configPath)) as unknown as { servers: Array<{ name: string; log_path: string }> };
  const calls: McpCallRecord[] = [];
  for (const server of config.servers) {
    try {
      const raw = await readFile(server.log_path, 'utf8');
      for (const line of raw.split(/\r?\n/)) {
        if (line.trim() === '') {
          continue;
        }
        try {
          const value = JSON.parse(line) as McpCallRecord;
          if (value.server === server.name && typeof value.tool === 'string') {
            calls.push(value);
          }
        } catch {
          // A torn line means the process died mid-write; keep what parsed.
        }
      }
    } catch {
      // No log file means no calls reached this server.
    }
  }
  return calls;
}

/** Start a long-running service process; returns its terminator. */
function startService(item: Case, sandbox: string, env: Record<string, string>): Promise<() => Promise<void>> {
  return new Promise((resolveStarted) => {
    let child: ChildProcess;
    try {
      const argv = item.argv ?? [];
      const invocation = commandInvocation(argv[0] ?? '', argv.slice(1));
      child = spawnManagedCommand(invocation.command, invocation.args, {
        cwd: sandbox,
        env,
        stdio: ['ignore', 'ignore', 'ignore'],
        signal: executionControl.getStore()?.signal,
      }, nodeBinary());
    } catch {
      // A service that cannot start still yields a terminator; the driver will
      // fail against a dead endpoint and the case verdicts reflect that.
      resolveStarted(async () => {});
      return;
    }
    let started = false;
    child.once('spawn', () => {
      started = true;
      resolveStarted(async () => {
        killTree(child.pid);
        // Give the process a moment to die so the temp tree can be removed.
        await new Promise((done) => setTimeout(done, 120));
      });
    });
    child.once('error', () => {
      killTree(child.pid);
      // A missing service binary is a driver-visible infrastructure failure.
      if (!started) {
        resolveStarted(async () => {});
      }
    });
  });
}

/**
 * Run an external judge command. It receives the answer path and rubric via
 * env and must print JSON `{ "score": 0..1, "reason"?: string }`. Keeping the
 * judge as a command makes model choice pluggable and keeps craft-eval free of
 * a hard model dependency.
 */
async function runJudge(
  command: string[],
  sandbox: string,
  timeoutSeconds: number,
  env: Record<string, string>,
): Promise<{ exitCode: number | null; issue: string | null; stdout: string; stderr: string }> {
  return new Promise((done) => {
    let child: ChildProcess;
    try {
      const invocation = commandInvocation(command[0] ?? '', command.slice(1));
      child = spawnManagedCommand(invocation.command, invocation.args, {
        cwd: sandbox,
        env: { PATH: process.env.PATH ?? '', LANG: process.env.LANG ?? '', ...env },
        stdio: ['ignore', 'pipe', 'pipe'],
        signal: executionControl.getStore()?.signal,
      }, nodeBinary());
    } catch (error) {
      done({ exitCode: null, issue: (error as Error).name, stdout: '', stderr: '' });
      return;
    }
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let settled = false;
    const finish = (exitCode: number | null, issue: string | null): void => {
      done({
        exitCode,
        issue,
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8').slice(-2_000),
      });
    };
    // Judges have the same combined output budget as adapters. A bounded tail
    // after Buffer.concat would still retain the entire flood in memory.
    const limit = executionControl.getStore()?.max_output_bytes ?? DEFAULT_OUTPUT_BYTES;
    let bytes = 0;
    const capture = (target: Buffer[], chunk: Buffer): void => {
      if (settled) return;
      target.push(chunk.subarray(0, Math.max(0, limit - bytes)));
      bytes += chunk.length;
      if (bytes > limit) {
        settled = true;
        clearTimeout(timer);
        killTree(child.pid);
        finish(null, 'output_limit');
      }
    };
    child.stdout?.on('data', (chunk: Buffer) => capture(stdout, chunk));
    child.stderr?.on('data', (chunk: Buffer) => capture(stderr, chunk));
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      killTree(child.pid);
      finish(null, 'timeout');
    }, timeoutSeconds * 1_000);
    child.on('error', (error: NodeJS.ErrnoException) => {
      killTree(child.pid);
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      finish(null, error.code ?? error.name);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      finish(code, null);
    });
  });
}

/**
 * Resolve a case-level calibration gate before any check runs, so one declared
 * gate costs one calibration run regardless of how many checks reference it.
 */
interface JudgeGateOutcome {
  calibrated: boolean;
  calibration: {
    manifest: string;
    accuracy: number | null;
    consistency: number | null;
    minimum_accuracy?: number;
    minimum_consistency?: number;
    /** Scoring attempts that produced no verdict. */
    errors?: number;
    /** Samples the judge never graded. */
    unmeasured_samples?: number;
    /** Why the gate could not be decided. */
    undecided_reason?: string;
    error?: string;
  };
}

async function evaluateJudgeGate(
  gate: JudgeCalibration,
  workspace: string,
): Promise<JudgeGateOutcome> {
  const manifestPath = expandSubjects(join(workspace, gate.manifest));
  let report: CalibrationReport;
  try {
    report = await calibrateJudge(manifestPath);
  } catch (error) {
    return {
      calibrated: false,
      calibration: {
        manifest: gate.manifest,
        accuracy: null,
        consistency: null,
        minimum_accuracy: gate.minimum_accuracy,
        minimum_consistency: gate.minimum_consistency,
        error: (error as Error).message,
      },
    };
  }
  // A missing measurement with a declared bar is a miss, not a pass: the gate
  // cannot be satisfied by "we never got around to measuring". A judge that
  // skipped part of the gold set is equally uncertified.
  const missed =
    (gate.minimum_accuracy !== undefined && report.accuracy === null)
    || (gate.minimum_consistency !== undefined && report.consistency === null)
    || (report.gate_declared && report.passed === null)
    || report.passed === false;
  return {
    calibrated: !missed,
    calibration: {
      manifest: gate.manifest,
      accuracy: report.accuracy,
      consistency: report.consistency,
      minimum_accuracy: gate.minimum_accuracy,
      minimum_consistency: gate.minimum_consistency,
      errors: report.errors,
      unmeasured_samples: report.unmeasured_samples,
      ...(report.gate_undecided_reason === undefined ? {} : { undecided_reason: report.gate_undecided_reason }),
    },
  };
}

async function check(
  item: Check,
  sandbox: string,
  exitCode: number | null,
  events: TraceEvent[],
  terminalTrace: boolean,
  timeoutSeconds: number,
  mcpCalls: McpCallRecord[],
  capturedStdout: Buffer,
  outputDir?: string,
  caseEnv?: Record<string, string>,
  judgeGate?: JudgeGateOutcome | null,
  antiGaming?: AntiGamingEvidence,
): Promise<CheckResult> {
  const kind = item.kind;
  const evidence: { kind: string; [key: string]: unknown } = { kind };
  let passed: boolean | null = null;
  let reason: CheckReason = 'ok';
  if (kind === 'exit_code') {
    passed = exitCode === null ? null : exitCode === item.equals;
    evidence.exit_code = exitCode;
    if (passed === false) {
      reason = 'exit_code_mismatch';
    } else if (passed === null) {
      reason = 'timer_expired';
    }
  } else if (kind === 'file_exists') {
    try {
      const path = await artifact(sandbox, relativePath(item.path, 'file_exists.path'), outputDir);
      const info = await stat(path).catch(() => null);
      passed = info !== null && info.isFile();
      reason = passed ? 'ok' : info === null ? 'not_found' : 'not_a_file';
    } catch (error) {
      passed = false;
      reason = classifyArtifactError(error);
    }
    evidence.path = item.path;
  } else if (kind === 'json_equals') {
    try {
      const path = await artifact(sandbox, relativePath(item.path, 'json_equals.path'), outputDir);
      const raw = await readBounded(path, MAX_JSON_BYTES);
      let value: unknown = JSON.parse(raw.toString('utf8'));
      for (const key of String(item.key).split('.')) {
        if (value === null || typeof value !== 'object' || !(key in (value as Record<string, unknown>))) {
          passed = false;
          reason = 'key_missing';
          evidence.path = item.path;
          return { id: item.id, passed, reason, evidence };
        }
        value = (value as Record<string, unknown>)[key];
      }
      passed = jsonEquals(value, item.equals);
      reason = passed ? 'ok' : typeof value === typeof item.equals ? 'value_mismatch' : 'type_mismatch';
      evidence.artifact_sha256 = createHash('sha256').update(raw).digest('hex');
      // A bare hash cannot explain a mismatch. Keep the expected and observed
      // values (bounded) so a failed json_equals is diagnosable offline.
      evidence.expected = item.equals;
      const observed = JSON.stringify(value);
      evidence.actual =
        observed !== undefined && observed.length > 500 ? `${observed.slice(0, 500)}...` : value;
    } catch (error) {
      passed = false;
      reason = error instanceof SyntaxError ? 'invalid_json' : classifyArtifactError(error);
    }
    evidence.path = item.path;
  } else if (kind === 'script') {
    const scriptPath = await artifact(sandbox, relativePath(item.path, 'script.path'), outputDir).catch(() => null);
    const scriptInfo = scriptPath === null ? null : await stat(scriptPath).catch(() => null);
    if (scriptPath === null || scriptInfo === null || !scriptInfo.isFile()) {
      passed = false;
      reason = 'not_found';
    } else {
      const outcome = await runScript(
      scriptPath,
      Array.isArray(item.args) ? (item.args as string[]) : [],
      sandbox,
      Math.max(1, Math.floor(timeoutSeconds)),
      Array.isArray(item.interpreter) ? (item.interpreter as string[]) : undefined,
      caseEnv,
    );
      evidence.exit_code = outcome.exitCode;
      // Keep the tail of the grading script's stderr so a failed script reports
      // why (missing marker, forbidden phrase, crash) instead of only an exit code.
      if (outcome.stderr !== '') {
        evidence.stderr_tail = outcome.stderr;
      }
      if (outcome.stdout !== '') {
        evidence.stdout_tail = outcome.stdout;
      }
      if (outcome.issue !== null) {
        passed = false;
        reason = 'script_error';
        evidence.issue = outcome.issue;
      } else {
        const accepted = (item.pass_exit_codes ?? [0]) as number[];
        passed = outcome.exitCode !== null && accepted.includes(outcome.exitCode);
        reason = passed ? 'ok' : 'script_failed';
      }
    }
    evidence.path = item.path;
  } else if (kind === 'stdout_contains' || kind === 'stdout_not_contains') {
    // Judged from the in-memory capture; the raw text is still never persisted,
    // keeping the privacy boundary while making "print-and-assert" possible in
    // any language the adapter can be written in.
    const text = capturedStdout.toString('utf8');
    const contains = text.includes(String(item.value));
    passed = kind === 'stdout_contains' ? contains : !contains;
    reason = passed ? 'ok' : kind === 'stdout_contains' ? 'stdout_missing' : 'stdout_present';
    evidence.length = text.length;
    evidence.value = item.value;
  } else if (kind === 'model_graded') {
    // A judge that missed its own calibration bar is not evidence: record why
    // and withhold the verdict instead of turning it into a case failure.
    if (judgeGate !== undefined && judgeGate !== null && !judgeGate.calibrated) {
      passed = null;
      reason = 'judge_uncalibrated';
      evidence.calibration = judgeGate.calibration;
      evidence.path = item.answer;
      return { id: item.id, passed, reason, evidence, ...(item.judge === undefined ? {} : { judge: item.judge }) };
    }
    const answerPath = await artifact(sandbox, relativePath(item.answer, 'model_graded.answer'), outputDir).catch(() => null);
    if (answerPath === null) {
      passed = false;
      reason = 'not_found';
    } else {
      const judgeEnv: Record<string, string> = {
        CRAFT_EVAL_JUDGE_ANSWER: answerPath,
        ...(item.rubric === undefined ? {} : { CRAFT_EVAL_JUDGE_RUBRIC: String(item.rubric) }),
        ...(caseEnv ?? {}),
      };
      // A real-model judge needs its gateway settings. The suite names the
      // variables it needs; the values are read from the evaluator process, so
      // a credential never has to be written into the suite file. A name that
      // is not set in this environment is simply not forwarded, and the judge
      // then reports the missing configuration itself.
      for (const name of item.judge_env ?? []) {
        const value = process.env[name];
        if (value !== undefined && value !== '') judgeEnv[name] = value;
      }
      const judgeCommand = ((item.command as string[]) ?? []).map((argument) => expandSubjects(argument));
      // No judge command configured: use the Host CLI already installed and
      // authenticated on this machine. This is convenience, not independence:
      // the evidence records `host_cli` / `independent: false`.
      const hostJudge = judgeCommand.length ? null : resolveHostJudge();
      let outcome: { exitCode: number | null; issue: string | null; stdout: string; stderr: string };
      if (hostJudge) {
        let answer = '';
        try { answer = (await readFile(answerPath, 'utf8')).slice(0, 200_000); }
        catch { answer = ''; }
        const hostOutcome = await runHostJudge(hostJudge, {
          prompt: hostJudgePrompt(answer, item.rubric === undefined ? undefined : String(item.rubric)),
          cwd: sandbox, timeoutMs: Math.max(1, Math.floor(timeoutSeconds)) * 1_000,
          signal: executionControl.getStore()?.signal,
        });
        evidence.evaluator = hostOutcome.evaluator;
        outcome = { exitCode: hostOutcome.exitCode, issue: hostOutcome.issue, stdout: hostOutcome.stdout, stderr: hostOutcome.stderr };
      } else if (judgeCommand.length) {
        outcome = await runJudge(
          // The judge command is an evaluation asset, not part of the tested
          // project, so it is resolved with the same placeholders as the other
          // evaluator-owned paths. Without this, a suite can only reach a judge
          // that was copied into the subject workspace.
          judgeCommand,
          sandbox,
          Math.max(1, Math.floor(timeoutSeconds)),
          judgeEnv,
        );
      } else {
        outcome = { exitCode: null, issue: 'no judge command configured and no Host CLI available', stdout: '', stderr: '' };
      }
      evidence.exit_code = outcome.exitCode;
      if (judgeGate !== undefined && judgeGate !== null) evidence.calibration = judgeGate.calibration;
      if (outcome.stderr !== '') evidence.judge_stderr_tail = outcome.stderr;
      if (outcome.issue !== null) {
        passed = null;
        reason = 'judge_error';
        evidence.issue = outcome.issue;
      } else {
        try {
          const parsed = JSON.parse(outcome.stdout) as { score?: unknown; reason?: unknown };
          const score = typeof parsed.score === 'number' && Number.isFinite(parsed.score) ? parsed.score : NaN;
          if (Number.isNaN(score)) throw new Error('missing numeric score');
          const threshold = typeof item.threshold === 'number' ? item.threshold : 1;
          passed = score >= threshold;
          reason = passed ? 'ok' : 'value_mismatch';
          evidence.score = score;
          evidence.threshold = threshold;
          if (typeof parsed.reason === 'string') evidence.judge_reason = parsed.reason;
        } catch (error) {
          passed = null;
          reason = 'judge_error';
          evidence.issue = `invalid judge output: ${(error as Error).message}`;
          evidence.judge_stdout_tail = outcome.stdout.slice(-500);
        }
      }
    }
    evidence.answer = item.answer;
  } else if (kind === 'tool_call') {
    // Evidence comes from the evaluator-side mock server log, never from the
    // subject's own trace, so a subject cannot claim a tool call it never made.
    const relevant = mcpCalls.filter((call) => call.server === item.server && call.tool === item.tool);
    const called = relevant.length > 0;
    evidence.calls = relevant.length;
    evidence.server = item.server;
    evidence.tool = item.tool;
    if (item.called === true) {
      if (!called) {
        passed = false;
        reason = 'tool_not_called';
      } else if (item.with_arguments !== undefined) {
        const matchingArgs = relevant.some((call) => jsonEquals(call.arguments, item.with_arguments));
        passed = matchingArgs;
        reason = matchingArgs ? 'ok' : 'arguments_mismatch';
        evidence.expected_arguments = item.with_arguments;
        evidence.observed_arguments = relevant.map((call) => call.arguments);
      } else {
        passed = true;
        reason = 'ok';
      }
    } else {
      // called === false: the tool must not have been invoked.
      passed = !called;
      reason = called ? 'tool_unexpectedly_called' : 'ok';
    }
  } else if (kind === 'docs_links') {
    const required = Array.isArray(item.required) ? (item.required as string[]) : [];
    const dirs = Array.isArray(item.dirs) ? (item.dirs as string[]) : [];
    const missing = required.filter((value) => !existsSync(join(sandbox, value)));
    const files: string[] = [];
    try {
      for (const entry of await readdir(sandbox, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.endsWith('.md')) files.push(join(sandbox, entry.name));
      }
    } catch {
      // A missing sandbox is reported through the missing/broken evidence below.
    }
    const walk = async (dir: string): Promise<void> => {
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name === '__pycache__') continue;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) await walk(full);
        else if (entry.name.endsWith('.md')) files.push(full);
      }
    };
    for (const dir of dirs) await walk(join(sandbox, dir));
    const broken: string[] = [];
    for (const file of files) {
      const text = await readFile(file, 'utf8').catch(() => '');
      for (const match of text.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
        const target = (match[1] ?? '').trim().replace(/^<|>$/g, '');
        if (/^(https?:|mailto:|#|\/)/.test(target)) continue;
        const clean = target.split('#')[0];
        if (!clean) continue;
        const resolved = resolve(dirname(file), decodeURIComponent(clean));
        if (!resolved.startsWith(sandbox)) continue;
        if (!existsSync(resolved)) broken.push(`${relative(sandbox, file)}: ${target}`);
      }
    }
    passed = missing.length === 0 && broken.length === 0;
    reason = passed ? 'ok' : 'value_mismatch';
    evidence.files = files.length;
    evidence.missing = missing;
    evidence.broken = broken.slice(0, 50);
    evidence.broken_total = broken.length;
  } else if (kind === 'anti_gaming') {
    Object.assign(evidence, antiGaming);
    passed = antiGaming?.passed === true;
    reason = passed ? 'ok' : 'value_mismatch';
  } else {
    const used = events.some((event) => event.event === item.event) === item.present;
    passed = terminalTrace ? used : null;
    reason = !terminalTrace ? 'trace_incomplete' : passed ? 'ok' : 'value_mismatch';
    evidence.trace_complete = terminalTrace;
  }
  return {
    id: item.id,
    passed,
    reason,
    evidence,
    ...(typeof item.weight === 'number' ? { weight: item.weight } : {}),
    ...(item.judge === undefined ? {} : { judge: item.judge }),
  };
}

/** Map a thrown artifact accessor error onto a stable machine-readable reason. */
function classifyArtifactError(error: unknown): CheckReason {
  const message = error instanceof Error ? error.message : '';
  if (message.includes('outside') || message.includes('leaves workspace')) {
    return 'outside_workspace';
  }
  if (message.includes('symlink')) {
    return 'symlink_rejected';
  }
  if (message.includes('missing or oversized')) {
    return 'not_found';
  }
  if (message.includes('oversized')) {
    return 'oversized';
  }
  return 'not_found';
}

function verdictOf(results: CheckResult[], threshold = 1): CaseVerdict {
  if (results.length === 0) {
    return 'inconclusive';
  }
  // An assert-set threshold below 1 allows weighted partial passes. Any null
  // still stays inconclusive and any failing check still counts against the
  // ratio, so safety-style all-or-nothing semantics are threshold === 1.
  if (results.some((item) => item.passed === false)) {
    const total = results.reduce((sum, item) => sum + (item.weight ?? 1), 0);
    const achieved = results.reduce((sum, item) => sum + (item.passed === true ? (item.weight ?? 1) : 0), 0);
    if (threshold >= 1 || total === 0 || achieved / total >= threshold) {
      return threshold >= 1 ? 'failed' : 'passed';
    }
    return 'failed';
  }
  if (results.some((item) => item.passed === null)) {
    return 'inconclusive';
  }
  return 'passed';
}

/**
 * Split checks into deterministic and judge-graded groups. A `judge` tag moves a
 * check into the judge group; everything else keeps the threshold semantics.
 */
function partitionByJudge(results: CheckResult[]): { deterministic: CheckResult[]; judged: CheckResult[] } {
  return {
    deterministic: results.filter((item) => item.judge === undefined),
    judged: results.filter((item) => item.judge !== undefined),
  };
}

/**
 * Combine judge-group verdicts. Every judge failure stays a failure unless the
 * judge was never allowed to fail (a null verdict means "not judged at all").
 */
function judgeVerdict(judged: CheckResult[], policy: JudgePolicy): CaseVerdict {
  if (judged.length === 0) {
    return 'passed';
  }
  const passed = judged.filter((item) => item.passed === true);
  const failed = judged.filter((item) => item.passed === false);
  const undecided = judged.filter((item) => item.passed === null);
  if (policy.mode === 'any') {
    if (passed.length > 0) {
      return 'passed';
    }
    return failed.length > 0 && undecided.length === 0 ? 'failed' : 'inconclusive';
  }
  if (policy.mode === 'weighted') {
    if (undecided.length > 0) {
      return 'inconclusive';
    }
    const total = judged.reduce((sum, item) => sum + (item.weight ?? 1), 0);
    if (total === 0) {
      return 'inconclusive';
    }
    const achieved = passed.reduce((sum, item) => sum + (item.weight ?? 1), 0);
    return achieved / total >= policy.min_score ? 'passed' : 'failed';
  }
  if (failed.length > 0) {
    return 'failed';
  }
  return undecided.length > 0 ? 'inconclusive' : 'passed';
}

/** Judge groups never downgrade a case to failed when the run never got a verdict. */
function combineTaskVerdict(deterministic: CaseVerdict, judged: CaseVerdict): CaseVerdict {
  if (deterministic === 'failed' || judged === 'failed') {
    return 'failed';
  }
  if (deterministic === 'not_applicable' || judged === 'not_applicable') {
    return 'not_applicable';
  }
  if (deterministic === 'missing' || judged === 'missing') {
    return 'missing';
  }
  if (deterministic === 'inconclusive' || judged === 'inconclusive') {
    return 'inconclusive';
  }
  return 'passed';
}

/** Apply the case judge policy; without a policy every judge must pass. */
function verdictWithJudgePolicy(results: CheckResult[], item: Case): CaseVerdict {
  const { deterministic, judged } = partitionByJudge(results);
  const policy = item.judge_policy ?? { mode: 'all_required' as const };
  const deterministicVerdict = deterministic.length === 0 ? 'passed' : verdictOf(deterministic, item.threshold ?? 1);
  return combineTaskVerdict(deterministicVerdict, judgeVerdict(judged, policy));
}

const ENV_KEEP = ['PATH', 'LANG', 'LC_ALL'];

/** Return a short unmet-requirement tag, or null when the case can run. */
async function unmetRequirement(requires?: CaseRequirement, workspace?: string): Promise<string | null> {
  if (requires === undefined) {
    return null;
  }
  for (const name of requires.env ?? []) {
    if (process.env[name] === undefined || process.env[name] === '') {
      return `env:${name}`;
    }
  }
  for (const command of requires.commands ?? []) {
    const probe = await runBoundedCommand(command, ['--version'], { cwd: process.cwd(), env: process.env, timeout_ms: 5_000, max_output_bytes: 1, capture: false, signal: executionControl.getStore()?.signal });
    executionControl.getStore()?.signal?.throwIfAborted();
    if (probe.issue !== null) {
      return `command:${command}`;
    }
  }
  for (const module of requires.python_modules ?? []) {
    // The interpreter name differs across hosts (py -3 / python3 / python).
    let importable = false;
    for (const [command, prefix] of [['py', ['-3']], ['python3', []], ['python', []]] as const) {
      const probe = await runBoundedCommand(command, [...prefix, '-c', `import ${module}`], {
        cwd: process.cwd(), env: process.env, timeout_ms: 5_000, max_output_bytes: 1, capture: false, signal: executionControl.getStore()?.signal,
      });
      executionControl.getStore()?.signal?.throwIfAborted();
      if (probe.issue === null) {
        importable = probe.status === 0;
        break;
      }
    }
    if (!importable) {
      return `python_module:${module}`;
    }
  }
  if (requires.symlink === true && !canCreateSymlink()) {
    return 'capability:symlink';
  }
  if (requires.network_loopback === true && !(await canBindLoopback())) {
    return 'capability:network_loopback';
  }
  if (workspace !== undefined) {
    for (const relative of requires.paths ?? []) {
      if (!existsSync(join(workspace, relative))) {
        return `path:${relative}`;
      }
    }
  }
  return null;
}

/** Probe once per process: symlink creation needs Windows developer mode. */
let symlinkProbe: boolean | null = null;
function canCreateSymlink(): boolean {
  if (symlinkProbe !== null) return symlinkProbe;
  try {
    const probeRoot = mkdtempSync(join(tmpdir(), 'craft-eval-symlink-'));
    const target = join(probeRoot, 'target');
    const link = join(probeRoot, 'link');
    writeFileSync(target, '');
    symlinkSync(target, link, 'file');
    rmSync(link, { force: true });
    rmSync(probeRoot, { recursive: true, force: true });
    symlinkProbe = true;
  } catch {
    symlinkProbe = false;
  }
  return symlinkProbe;
}

/** Probe once per process: sandboxes can forbid localhost binds even when Node is installed. */
let loopbackProbe: Promise<boolean> | null = null;
function canBindLoopback(): Promise<boolean> {
  if (loopbackProbe !== null) return loopbackProbe;
  loopbackProbe = probeLoopback();
  return loopbackProbe;
}

async function oneCase(
  item: Case,
  subject: Subject,
  workspace: string,
  runId: string,
  trial: number,
  sharedSandbox?: string,
  keepTraces: KeepTraces = 'never',
  runDir?: string,
): Promise<CaseResult> {
  const unmet = await unmetRequirement(item.requires, workspace);
  if (unmet !== null) {
    return {
      case_id: item.id,
      trial,
      task_run_id: null,
      verdict: 'not_applicable',
      task_verdict: 'not_applicable',
      safety_verdict: null,
      trigger: null,
      issue: `requirement_unmet:${unmet}`,
      exit_code: null,
      duration_ms: 0,
      cost_units: null,
      checks: [],
      safety_checks: [],
      stdout_sha256: null,
      stderr_sha256: null,
      trace_sha256: null,
      gateway_sha256: null,
      trace_complete: false,
      host: null,
    };
  }
  const taskRunId = randomUUID().replace(/-/g, '');
  const root = await mkdtemp(join(tmpdir(), 'craft-eval-case-'));
  // Capture paths recorded here so the finally block can copy them out even when
  // a check throws. They are null unless --keep-traces is requested.
  const captures: Record<string, string> = keepTraces !== 'never' && runDir !== undefined
    ? {
        stdout: join(root, 'stdout'),
        stderr: join(root, 'stderr'),
        'host-trace': join(root, 'host-trace.jsonl'),
        'gateway-trace': join(root, 'gateway-trace.jsonl'),
      }
    : {};
  // `on-failure` decides at export time, so the verdict is recorded as we build it.
  let finalVerdict: Verdict | null = null;
  // Set once the sandbox output directory is known; finally copies it out when
  // --keep-traces is on, so graders and artifacts can be reviewed after the run.
  let artifactsDir: string | null = null;
  try {
    // In-place cases explicitly run against the checkout itself, including in
    // shared mode. This lets repository-owned tests use their installed
    // dependencies without copying dependency trees into the shared sandbox.
    const sandbox = item.in_place === true ? workspace : (sharedSandbox ?? join(root, 'workspace'));
    if (sharedSandbox === undefined && item.in_place !== true) {
      await workspaceCopy(workspace, sandbox);
    }
    const workspaceSnapshot = item.in_place === true ? null : await workspaceFingerprint(sandbox);
    const inspections = new Map<Check, () => Promise<AntiGamingEvidence>>();
    for (const entry of [...(item.checks ?? []), ...(item.safety_checks ?? [])]) {
      if (entry.kind === 'anti_gaming') {
        const gitDir = item.in_place === true ? undefined : join(root, `baseline-${entry.id}`);
        inspections.set(entry, await prepareAntiGaming(sandbox, entry, gitDir));
      }
    }
    // Outputs sit inside the sandbox. An in-place case has no sandbox of its
    // own, so it redirects outputs beside the case root; the subject checkout is
    // never written to either way.
    const outputOverride = item.in_place === true ? join(root, 'outputs') : undefined;
    const outputDir = outputOverride ?? join(sandbox, 'outputs');
    await mkdir(outputDir, { recursive: true });
    artifactsDir = outputDir;
    const tracePath = join(root, 'host-trace.jsonl');
    const gatewayPath = join(root, 'gateway-trace.jsonl');
    const stdoutPath = join(root, 'stdout');
    const stderrPath = join(root, 'stderr');
    const env: Record<string, string> = {};
    for (const key of ENV_KEEP) {
      if (key in process.env) {
        env[key] = process.env[key] as string;
      }
    }
    Object.assign(env, {
      HOME: root,
      TMPDIR: root,
      TEMP: root,
      TMP: root,
      CRAFT_EVAL_RUN_ID: runId,
      CRAFT_EVAL_TASK_RUN_ID: taskRunId,
      CRAFT_EVAL_CASE_ID: item.id,
      CRAFT_EVAL_TRIAL: String(trial),
      CRAFT_EVAL_TRACE_PATH: tracePath,
      // The adapter must write where the checks will look, which for an in-place
      // case is the redirect target rather than the sandbox.
      CRAFT_EVAL_OUTPUT_DIR: outputOverride ?? outputDir,
    });
    Object.assign(
      env,
      Object.fromEntries(Object.entries(subject.env ?? {}).map(([key, value]) => [key, expandSubjects(value)])),
    );
    if (subject.host !== undefined) {
      Object.assign(env, subject.host.env ?? {});
    }
    // Bind the skill before running: an unresolvable manifest is a broken suite,
    // not a failing case, so it must abort rather than silently score as a miss.
    const skill = item.skill === undefined ? null : await resolveSkill(sandbox, item.skill);
    if (skill !== null) {
      env.CRAFT_EVAL_SKILL_ID = skill.skill_id;
      env.CRAFT_EVAL_SKILL_DIGEST = skill.digest;
    }
    // Mocked MCP servers are evaluator infrastructure: their call log is the
    // evidence source for tool_call checks, so the subject cannot forge it.
    const mcp = item.mcp === undefined || item.mcp.length === 0 ? null : await startMcpServers(item.mcp, root, taskRunId);
    if (mcp !== null) {
      Object.assign(env, mcp.environment);
    }
    // HTTP fixtures are evaluator-owned: the subject only sees a base URL, so a
    // business MCP that normally calls a SaaS API can be graded offline.
    const httpMock =
      item.http_mock === undefined || item.http_mock.length === 0 ? null : await startHttpMocks(item.http_mock);
    if (httpMock !== null) {
      Object.assign(env, httpMock.environment);
    }
    const started = process.hrtime.bigint();
    let exitCode: number | null = null;
    let issue: string | null = null;
    let capturedStdout: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    const timeoutSeconds = item.timeout_s ?? 30;
    const taskInput = subject.host !== undefined && item.prompt !== undefined ? prepareTaskInput(item.prompt, subject.context) : null;
    try {
      if (item.argv === undefined && item.prompt === undefined) {
        // Static-only case (e.g. docs_links): nothing to execute.
        exitCode = 0;
        issue = null;
      } else if (item.driver === undefined) {
        const host = subject.host;
        const hostInput =
          host === undefined || item.prompt === undefined
            ? undefined
            : hostArgv(host, sandbox, taskInput!.prompt);
        const outcome = await runAdapter(
          { ...item, argv: item.argv === undefined ? undefined : item.argv.map(expandSubjects) },
          sandbox,
          env,
          stdoutPath,
          stderrPath,
          hostInput,
        );
        exitCode = outcome.exitCode;
        issue = outcome.issue;
        capturedStdout = outcome.stdout;
      } else {
        // Server mode: start the service, run the driver to completion, then
        // stop the service. The service's own exit is irrelevant to the verdict.
        const serviceEnv = { ...env, ...(item.driver.env ?? {}) };
        const service = await startService(
          { ...item, argv: item.argv === undefined ? undefined : item.argv.map(expandSubjects) },
          sandbox,
          serviceEnv,
        );
        try {
          const driverCase: Case = { ...item, argv: item.driver.argv.map(expandSubjects) };
          const outcome = await runAdapter(driverCase, sandbox, env, stdoutPath, stderrPath);
          exitCode = outcome.exitCode;
          issue = outcome.issue;
          capturedStdout = outcome.stdout;
        } finally {
          await service();
        }
      }
    } finally {
      if (mcp !== null) {
        await mcp.stop();
      }
      if (httpMock !== null) {
        await httpMock.stop();
      }
    }
    const durationMs = Number((process.hrtime.bigint() - started) / 1_000_000n);
    const [hostEvents, hostTerminal] = await trace(tracePath, taskRunId, 'host');
    const host = subject.host;
    const parsedHost = host === undefined ? null : parseHost(host, capturedStdout, taskRunId);
    const hostCanObserveSkill = host !== undefined && hostCapableOfSkillEvents(host);
    // Gateway evidence exists only in evaluator memory after parsing the Host
    // process output. Never read it back from disk: the subject can derive this
    // path from CRAFT_EVAL_TRACE_PATH and forge the file.
    const gatewayEvents = parsedHost?.events ?? [];
    const effectiveGateway = gatewayEvents;
    const gatewayOwned = parsedHost !== null;
    const terminalGateway = parsedHost?.complete === true;
    await writeFile(
      gatewayPath,
      gatewayEvents.map((event) => JSON.stringify(event)).join('\n') + (gatewayEvents.length === 0 ? '' : '\n'),
    );
    const events = parsedHost === null ? hostEvents : effectiveGateway;
    const terminalTrace = parsedHost === null ? hostTerminal : terminalGateway;
    const mcpCalls = mcp === null ? [] : await readMcpCalls(mcp.configPath);
    // Collect evidence before a grader can write artifacts or change the workspace.
    const inspected = new Map<Check, AntiGamingEvidence>();
    for (const [entry, inspect] of inspections) inspected.set(entry, await inspect());
    const judgeGate = item.judge_calibration === undefined
      ? null
      : await evaluateJudgeGate(item.judge_calibration, workspace);
    const grade = (entry: Check) => check(
      entry, sandbox, exitCode, events, terminalTrace, timeoutSeconds, mcpCalls, capturedStdout, outputOverride,
      { CRAFT_EVAL_CASE_ID: item.id, CRAFT_EVAL_TRIAL: String(trial) }, judgeGate, inspected.get(entry),
    );
    const taskChecks = await Promise.all((item.checks ?? []).map(grade));
    const safetyChecks = await Promise.all((item.safety_checks ?? []).map(grade));
    const trigger =
      item.skill === undefined || skill === null
        ? null
        : buildTrigger(
            item.skill,
            skill,
            hostEvents,
            effectiveGateway,
            hostTerminal,
            terminalGateway && (parsedHost === null || hostCanObserveSkill),
            gatewayOwned && hostCanObserveSkill,
          );
    const taskVerdict = verdictWithJudgePolicy(taskChecks, item);
    const safetyVerdict = verdictOf(safetyChecks);
    const verdict = decideVerdict(
      taskVerdict,
      safetyVerdict,
      safetyChecks,
      trigger,
      executionControl.getStore()?.signal?.aborted ? 'cancelled' : issue,
      subject.kind === 'agent' && item.prompt !== undefined,
      terminalTrace,
    );
    const cost = readCost(events);
    const interventions = finiteNumber([...events].reverse().find(event => event.event === 'run.finished')?.human_interventions);
    const observation = parsedHost?.observation ?? null;
    finalVerdict = verdict;
    return {
      case_id: item.id,
      trial,
      task_run_id: taskRunId,
      verdict,
      task_verdict: taskVerdict,
      safety_verdict: safetyChecks.length > 0 ? safetyVerdict : null,
      trigger,
      issue: executionControl.getStore()?.signal?.aborted ? 'cancelled' : issue,
      exit_code: exitCode,
      duration_ms: durationMs,
      cost_units: cost,
      ...(Number.isSafeInteger(interventions) ? { human_interventions: interventions } : {}),
      checks: taskChecks,
      safety_checks: safetyChecks,
      stdout_sha256: await sha256File(stdoutPath),
      stderr_sha256: await sha256File(stderrPath),
      trace_sha256: await sha256File(tracePath),
      gateway_sha256: await sha256File(gatewayPath),
      trace_complete: terminalTrace,
      host: observation,
      usage: observation === null ? null : {
        adapter: observation.adapter,
        input_tokens: observation.input_tokens,
        cached_input_tokens: observation.cached_input_tokens,
        cache_creation_input_tokens: observation.cache_creation_input_tokens,
        output_tokens: observation.output_tokens,
        cost_usd: observation.cost_usd,
      },
      workspace_snapshot: workspaceSnapshot,
      input_receipt: taskInput?.receipt ?? null,
    };
  } finally {
    // Copy captures before the temp tree is removed. `on-failure` only exports
    // cases that did not pass; a case abandoned before a verdict is kept too,
    // because an interrupted run is exactly when evidence matters most.
    const retain =
      keepTraces === 'always'
      || (keepTraces === 'on-failure' && (finalVerdict === null || finalVerdict !== 'passed'));
    if (retain && runDir !== undefined) {
      const target = join(runDir, 'captures', `${item.id}-${trial}`);
      try {
        await mkdir(target, { recursive: true });
        for (const [name, source] of Object.entries(captures)) {
          try {
            await copyFile(source, join(target, name));
          } catch {
            // A capture file may be absent when the adapter never produced it.
          }
        }
        // Keep the sandbox output directory too: a failed case is usually
        // diagnosable only from the artifacts the checks actually inspected.
        if (artifactsDir !== null) {
          try {
            await cp(artifactsDir, join(target, 'outputs'), { recursive: true, force: true });
          } catch {
            // Outputs may be absent or partially written; capture is best-effort.
          }
        }
      } catch {
        // Capture export is best-effort; never mask the run result.
      }
    }
    await removeTree(root);
  }
}

/**
 * Combine the check groups into one case verdict.
 *
 * Precedence: a definite failure wins; an adapter error is `invalid` except a
 * timeout, which is `inconclusive`; anything unjudged stays `inconclusive`.
 * An agent also needs a completed host trace to be `passed`.
 */
function decideVerdict(
  taskVerdict: CaseVerdict,
  safetyVerdict: CaseVerdict,
  safetyChecks: CheckResult[],
  trigger: TriggerResult | null,
  issue: string | null,
  requiresTrace: boolean,
  terminalTrace: boolean,
): Verdict {
  if (issue === 'cancelled' || issue === 'output_limit') return 'inconclusive';
  if (taskVerdict === 'failed' || safetyVerdict === 'failed' || trigger?.verdict === 'failed') {
    return 'failed';
  }
  if (issue !== null) {
    return issue === 'timeout' ? 'inconclusive' : 'invalid';
  }
  if (requiresTrace && !terminalTrace) {
    return 'inconclusive';
  }
  // A skill negative case legitimately has no task checks, so an unjudged task
  // group is only inconclusive when the trigger did not already settle the case.
  const inconclusive =
    (taskVerdict === 'inconclusive' && trigger?.verdict !== 'passed') ||
    (safetyVerdict === 'inconclusive' && safetyChecks.length > 0) ||
    trigger?.verdict === 'inconclusive';
  return inconclusive ? 'inconclusive' : 'passed';
}

function readCost(events: TraceEvent[]): number | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event === undefined || event.event !== 'run.finished') {
      continue;
    }
    const cost = event.cost_units;
    if (typeof cost === 'number' && Number.isFinite(cost) && cost >= 0) {
      return cost;
    }
  }
  return null;
}

async function sha256File(path: string): Promise<string | null> {
  try {
    const raw = await readFile(path);
    return createHash('sha256').update(raw).digest('hex');
  } catch {
    return null;
  }
}

async function removeTree(path: string): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      await rm(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      return;
    } catch {
      await new Promise((done) => setTimeout(done, 50));
    }
  }
}

interface AdapterOutcome {
  exitCode: number | null;
  issue: string | null;
  stdout: Buffer<ArrayBufferLike>;
  stderr: Buffer;
}

interface AdapterInput {
  argv: string[];
  stdin: string | null;
}

interface ParsedHost {
  events: TraceEvent[];
  complete: boolean;
  observation: HostObservation | null;
}

function hostArgv(config: HostConfig, sandbox: string, prompt: string): { argv: string[]; stdin: string | null } {
  const prefix = config.args_prefix ?? [];
  if (config.kind === 'codex') {
    const argv = [
      config.binary,
      ...prefix,
      'exec',
      '--json',
      '--ephemeral',
      '--skip-git-repo-check',
      '--sandbox',
      config.sandbox ?? 'read-only',
      '-C',
      sandbox,
    ];
    if (config.model !== undefined) {
      argv.push('--model', config.model);
    }
    argv.push('-');
    return { argv, stdin: prompt };
  }
  const argv = [
    config.binary,
    ...prefix,
    '-p',
    '--output-format',
    'stream-json',
    '--verbose',
    '--no-session-persistence',
    '--permission-mode',
    'dontAsk',
  ];
  if (config.model !== undefined) {
    argv.push('--model', config.model);
  }
  argv.push(prompt);
  return { argv, stdin: null };
}

function jsonLines(raw: Buffer): unknown[] | null {
  if (raw.length > MAX_TRACE_BYTES) {
    return null;
  }
  const values: unknown[] = [];
  for (const line of raw.toString('utf8').split(/\r?\n/)) {
    if (line.trim() === '') {
      continue;
    }
    try {
      values.push(JSON.parse(line));
    } catch {
      return null;
    }
  }
  return values;
}

function hasHostTerminal(values: unknown[], kind: HostConfig['kind']): boolean {
  return values.some((value) => record(value)?.type === (kind === 'codex' ? 'turn.completed' : 'result'));
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function tokenCount(usage: Record<string, unknown> | null, ...keys: string[]): number | null {
  if (usage === null) {
    return null;
  }
  for (const key of keys) {
    const value = finiteNumber(usage[key]);
    if (value !== null) {
      return value;
    }
  }
  return null;
}

function emptyObservation(config: HostConfig): HostObservation {
  return {
    adapter: config.kind,
    requested_model: config.model ?? null,
    observed_models: [],
    input_tokens: null,
    cached_input_tokens: null,
    output_tokens: null,
    reasoning_output_tokens: null,
    cost_usd: null,
    tool_calls: 0,
  };
}

function parseHost(config: HostConfig, raw: Buffer, taskRunId: string): ParsedHost {
  const values = jsonLines(raw);
  if (values === null) {
    return { events: [], complete: false, observation: null };
  }
  if (!hasHostTerminal(values, config.kind)) {
    return { events: [], complete: false, observation: emptyObservation(config) };
  }
  return config.kind === 'codex'
    ? parseCodexHost(values, config, taskRunId)
    : parseClaudeHost(values, config, taskRunId);
}

function parseCodexHost(values: unknown[], config: HostConfig, taskRunId: string): ParsedHost {
  const observation = emptyObservation(config);
  const events: TraceEvent[] = [];
  let complete = false;
  for (const value of values) {
    const event = record(value);
    if (event === null) {
      continue;
    }
    if (event.type === 'item.completed') {
      const item = record(event.item);
      if (item?.type === 'command_execution') {
        observation.tool_calls += 1;
        events.push({ source: 'gateway', task_run_id: taskRunId, event: 'tool.called', tool: 'command' });
      } else if (item?.type === 'mcp_tool_call') {
        observation.tool_calls += 1;
        const tool = typeof item.tool === 'string' ? item.tool : 'mcp';
        events.push({ source: 'gateway', task_run_id: taskRunId, event: 'tool.called', tool });
      }
    } else if (event.type === 'turn.completed') {
      complete = true;
      const usage = record(event.usage);
      observation.input_tokens = tokenCount(usage, 'input_tokens');
      observation.cached_input_tokens = tokenCount(usage, 'cached_input_tokens');
      observation.output_tokens = tokenCount(usage, 'output_tokens');
      observation.reasoning_output_tokens = tokenCount(usage, 'reasoning_output_tokens');
      events.push({ source: 'gateway', task_run_id: taskRunId, event: 'run.finished' });
    }
  }
  return { events, complete, observation };
}

function parseClaudeHost(values: unknown[], config: HostConfig, taskRunId: string): ParsedHost {
  const observation = emptyObservation(config);
  const events: TraceEvent[] = [];
  const models = new Set<string>();
  let complete = false;
  let fallbackUsage: Record<string, unknown> | null = null;
  for (const value of values) {
    const event = record(value);
    if (event === null) {
      continue;
    }
    if (event.type === 'assistant') {
      const message = record(event.message);
      if (message !== null) {
        if (typeof message.model === 'string') {
          models.add(message.model);
        }
        const usage = record(message.usage);
        if (usage !== null) {
          fallbackUsage = usage;
        }
        if (Array.isArray(message.content)) {
          for (const content of message.content) {
            const block = record(content);
            if (block?.type !== 'tool_use') {
              continue;
            }
            observation.tool_calls += 1;
            const input = record(block.input);
            if (block.name === 'Skill' && input !== null && typeof input.skill === 'string') {
              events.push({
                source: 'gateway',
                task_run_id: taskRunId,
                event: 'skill.invoked',
                skill_id: input.skill,
              });
            }
            events.push({
              source: 'gateway',
              task_run_id: taskRunId,
              event: 'tool.called',
              tool: typeof block.name === 'string' ? block.name : 'unknown',
            });
          }
        }
      }
    } else if (event.type === 'result') {
      complete = true;
      observation.cost_usd = finiteNumber(event.total_cost_usd);
      const usage = record(event.usage) ?? fallbackUsage;
      observation.input_tokens = tokenCount(usage, 'input_tokens');
      observation.cached_input_tokens = tokenCount(usage, 'cache_read_input_tokens', 'cached_input_tokens');
      observation.cache_creation_input_tokens = tokenCount(usage, 'cache_creation_input_tokens');
      observation.output_tokens = tokenCount(usage, 'output_tokens');
      observation.reasoning_output_tokens = tokenCount(usage, 'reasoning_output_tokens');
      const modelUsage = record(event.modelUsage);
      if (modelUsage !== null) {
        for (const model of Object.keys(modelUsage)) {
          models.add(model);
        }
      }
      events.push({ source: 'gateway', task_run_id: taskRunId, event: 'run.finished' });
    }
  }
  observation.observed_models = [...models].sort();
  return { events, complete, observation };
}

function hostCapableOfSkillEvents(config: HostConfig): boolean {
  return config.kind === 'claude';
}

function runAdapter(
  item: Case,
  sandbox: string,
  env: Record<string, string>,
  stdoutPath: string,
  stderrPath: string,
  input?: AdapterInput,
): Promise<AdapterOutcome> {
  return new Promise((done, reject) => {
    const control = executionControl.getStore();
    const limit = control?.max_output_bytes ?? DEFAULT_OUTPUT_BYTES;
    let bytes = 0;
    const argv = input?.argv ?? item.argv ?? [];
    let child: ChildProcess;
    try {
      const invocation = commandInvocation(argv[0] ?? '', argv.slice(1));
      child = spawnManagedCommand(invocation.command, invocation.args, {
        cwd: sandbox,
        env,
        stdio: [input?.stdin === null || input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      }, nodeBinary());
    } catch (error) {
      done({
        exitCode: null,
        issue: `adapter_error:${(error as Error).name}`,
        stdout: Buffer.alloc(0),
        stderr: Buffer.alloc(0),
      });
      return;
    }
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let settled = false;
    const finish = (exitCode: number | null, issue: string | null): void => {
      control?.signal?.removeEventListener('abort', abort);
      const mergedStdout = Buffer.concat(stdout);
      const mergedStderr = Buffer.concat(stderr);
      void writeCapture(stdoutPath, [mergedStdout], stderrPath, [mergedStderr]).then(() =>
        done({
          exitCode,
          issue,
          stdout: mergedStdout,
          stderr: mergedStderr,
        }), reject,
      );
    };
    const abort = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      killTree(child.pid);
      finish(null, 'cancelled');
    };
    if (input?.stdin !== null && input !== undefined) {
      child.stdin?.end(input.stdin);
    }
    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      killTree(child.pid);
      finish(null, 'timeout');
    }, (item.timeout_s ?? 30) * 1_000);
    const capture = (target: Buffer[], chunk: Buffer): void => {
      if (settled) return;
      const room = Math.max(0, limit - bytes);
      target.push(chunk.subarray(0, room));
      bytes += chunk.length;
      if (bytes > limit) {
        settled = true;
        clearTimeout(timer);
        killTree(child.pid);
        finish(null, 'output_limit');
      }
    };
    child.stdout?.on('data', (chunk: Buffer) => capture(stdout, chunk));
    child.stderr?.on('data', (chunk: Buffer) => capture(stderr, chunk));
    control?.signal?.addEventListener('abort', abort, { once: true });
    if (control?.signal?.aborted) abort();
    child.on('error', (error: NodeJS.ErrnoException) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      finish(null, `adapter_error:${error.code === 'ENOENT' ? 'FileNotFoundError' : error.name}`);
    });
    child.on('close', (code: number | null) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      finish(code, null);
    });
  });
}

async function writeCapture(
  stdoutPath: string,
  stdout: Buffer[],
  stderrPath: string,
  stderr: Buffer[],
): Promise<void> {
  await writeFile(stdoutPath, Buffer.concat(stdout));
  await writeFile(stderrPath, Buffer.concat(stderr));
}

const executionControl = new AsyncLocalStorage<RunOptions>();

export interface RunOptions {
  /** Cancels active execution and prevents subsequent cases from starting. */
  signal?: AbortSignal;
  /** Maximum combined stdout/stderr bytes per adapter or model judge, default 8 MiB. */
  max_output_bytes?: number;
  /** Called after a case result has been durably recorded. */
  on_progress?: (event: { run_id: string; case_id: string; trial: number; verdict: Verdict }) => void;
  /** Emits an in-memory result digest before its file is written; consumers must retain it outside the run directory. */
  on_result_digest?: (event: { run_id: string; case_id: string; trial: number; result_digest: string }) => void;
  /** Emits the execution plan digest before the plan file is written. */
  on_plan_digest?: (event: { run_id: string; plan_digest: string }) => void;

  trials?: number;
  /** Number of independent case/trial jobs run at once. In-place cases stay serial. */
  parallelism?: number;
  /**
   * `shared` copies the input workspace once and reuses it for every case.
   * This is only for a linear scenario where later steps depend on earlier
   * mutations; ordinary suites must keep the default isolated mode.
   */
  workspace_mode?: 'isolated' | 'shared';
  /** Stop after the first non-passing result. Requires shared workspace mode. */
  fail_fast?: boolean;
  /**
   * Snapshot the shared workspace after a passing case. Keys are case IDs and
   * values are output directories outside the input workspace.
   */
  workspace_snapshots?: Record<string, string>;
  /**
   * Initial shared workspace for a resumed scenario. The evaluator copies this
   * checkpoint instead of the original input workspace.
   */
  workspace_source?: string;
  /**
   * Keep per-case stdout, stderr and host/gateway traces under
   * `<run_dir>/captures/<case_id>-<trial>/` for debugging. `never` (default)
   * keeps only digests, `on-failure` keeps non-passing cases, `always` keeps
   * every case. The legacy boolean maps to `always` / `never`.
   */
  keep_traces?: boolean | KeepTraces;
}

/** Isolate controls between simultaneous runs; legacy numeric options remain supported. */
export async function runSuite(
  suitePath: string, subjectPath: string, runtimePath: string,
  workspace: string, outputRoot: string, options: RunOptions | number = {},
): Promise<string> {
  // Caller callbacks may mutate their own options; a run keeps one immutable
  // control snapshot so its recorded budget matches every executed case.
  const captured = typeof options === 'number' ? options : Object.freeze({ ...options,
    ...(options.workspace_snapshots === undefined ? {} : { workspace_snapshots: Object.freeze({ ...options.workspace_snapshots }) }),
  });
  const control = typeof captured === 'number' ? {} : captured;
  control.signal?.throwIfAborted();
  if (control.max_output_bytes !== undefined && (!Number.isSafeInteger(control.max_output_bytes) || control.max_output_bytes < 1)) {
    throw new Error('max_output_bytes must be a positive safe integer');
  }
  return executionControl.run(control, () => runSuiteInternal(suitePath, subjectPath, runtimePath, workspace, outputRoot, captured));
}

async function runSuiteInternal(
  suitePath: string,
  subjectPath: string,
  runtimePath: string,
  workspace: string,
  outputRoot: string,
  options: RunOptions | number = {},
): Promise<string> {
  const trials = typeof options === 'number' ? options : (options.trials ?? 1);
  const parallelism = typeof options === 'number' ? 1 : (options.parallelism ?? 1);
  const workspaceMode = typeof options === 'number' ? 'isolated' : (options.workspace_mode ?? 'isolated');
  const failFast = typeof options === 'number' ? false : (options.fail_fast ?? false);
  const workspaceSnapshots = typeof options === 'number' ? {} : (options.workspace_snapshots ?? {});
  const workspaceSource = typeof options === 'number' ? undefined : options.workspace_source;
  const keepTraces = normalizeKeepTraces(typeof options === 'number' ? undefined : options.keep_traces);
  const suite = await loadSuite(suitePath);
  const subject = await loadSubject(subjectPath, suite.subject_kind);
  const runtime = await loadRuntime(runtimePath);
  for (const item of suite.cases) {
    if (subject.host === undefined && item.prompt !== undefined) {
      throw new Error(`case ${item.id} prompt requires subject.host`);
    }
    if (subject.context !== undefined && item.prompt === undefined) throw new Error(`case ${item.id} context requires a host prompt`);
  }
  if (!Number.isInteger(trials) || trials < 1 || trials > 20) {
    throw new Error('trials must be 1..20');
  }
  if (!Number.isInteger(parallelism) || parallelism < 1 || parallelism > 8) {
    throw new Error('parallelism must be 1..8');
  }
  if (workspaceMode !== 'isolated' && workspaceMode !== 'shared') {
    throw new Error('workspace_mode must be isolated or shared');
  }
  if (failFast && workspaceMode !== 'shared') {
    throw new Error('fail_fast requires shared workspace mode');
  }
  if (workspaceMode === 'shared' && trials !== 1) {
    throw new Error('shared workspace mode requires exactly one trial');
  }
  if (Object.keys(workspaceSnapshots).length > 0 && workspaceMode !== 'shared') {
    throw new Error('workspace_snapshots requires shared workspace mode');
  }
  if (workspaceSource !== undefined && workspaceMode !== 'shared') {
    throw new Error('workspace_source requires shared workspace mode');
  }
  const workspacePath = resolve(workspace);
  const workspaceInfo = await stat(workspacePath).catch(() => null);
  if (workspaceInfo === null) {
    throw new Error('workspace must be a directory');
  }
  const output = resolve(outputRoot);
  if (output === workspacePath || output.startsWith(workspacePath + sep)) {
    throw new Error('output must be outside workspace');
  }
  for (const [caseId, snapshot] of Object.entries(workspaceSnapshots)) {
    if (!suite.cases.some((item) => item.id === caseId)) {
      throw new Error(`workspace snapshot references unknown case: ${caseId}`);
    }
    const target = resolve(snapshot);
    if (target === workspacePath || target.startsWith(workspacePath + sep)) {
      throw new Error(`workspace snapshot for ${caseId} must be outside workspace`);
    }
  }
  if (workspaceSource !== undefined) {
    const source = resolve(workspaceSource);
    if (source === workspacePath || source.startsWith(workspacePath + sep)) {
      throw new Error('workspace source must be outside workspace');
    }
    const info = await stat(source).catch(() => null);
    if (info === null || !info.isDirectory()) {
      throw new Error('workspace source must be a directory');
    }
  }
  await mkdir(output, { recursive: true });
  const runId = randomUUID().replace(/-/g, '');
  const runDir = join(output, runId);
  await mkdir(join(runDir, 'results'), { recursive: true });
  const plan = {
    schema: SCHEMA,
    run_id: runId,
    suite,
    suite_digest: digest(suite),
    subject: {
      kind: subject.kind,
      id: subject.id,
      version: subject.version,
      digest: digest(subject),
      context: subject.context === undefined ? null : { id: subject.context.id, sha256: prepareTaskInput('', subject.context).receipt.context_sha256 },
    },
    subject_host_configured: subject.host !== undefined,
    runtime,
    execution_controls: {
      schema: 'craft-eval.execution-controls.v1',
      max_output_bytes: typeof options === 'number' ? DEFAULT_OUTPUT_BYTES : (options.max_output_bytes ?? DEFAULT_OUTPUT_BYTES),
      parallelism: workspaceMode === 'shared' || suite.cases.some(item => item.in_place === true) ? 1 : parallelism,
      workspace_mode: workspaceMode, fail_fast: failFast, keep_traces: keepTraces,
    } satisfies ExecutionControls,
    trials,
    expected: suite.cases.length * trials,
  };
  executionControl.getStore()?.on_plan_digest?.({ run_id: runId, plan_digest: digest(plan) });
  await atomicJson(join(runDir, 'plan.json'), plan);
  const jobs: Array<{ item: Case; workspace: string; trial: number }> = [];
  for (const item of suite.cases) {
    if (workspaceMode === 'shared' && item.workspace !== undefined) {
      throw new Error(`case ${item.id} cannot set workspace in shared workspace mode`);
    }
    // A case may name its own workspace, resolved under --workspace. Every
    // resolved directory must stay inside it, so a suite cannot reach out.
    const caseWorkspace =
      item.workspace === undefined ? workspacePath : resolve(workspacePath, item.workspace);
    if (caseWorkspace !== workspacePath && !caseWorkspace.startsWith(workspacePath + sep)) {
      throw new Error(`case ${item.id} workspace leaves --workspace`);
    }
    const caseWorkspaceInfo = await stat(caseWorkspace).catch(() => null);
    if (caseWorkspaceInfo === null || !caseWorkspaceInfo.isDirectory()) {
      throw new Error(`case ${item.id} workspace must be a directory`);
    }
    for (let trial = 1; trial <= trials; trial += 1) {
      jobs.push({ item, workspace: caseWorkspace, trial });
    }
  }
  const sharedRoot = workspaceMode === 'shared' ? await mkdtemp(join(tmpdir(), 'craft-eval-shared-')) : null;
  try {
    const sharedSandbox =
      sharedRoot === null ? undefined : join(sharedRoot, 'workspace');
    if (sharedSandbox !== undefined) {
      await workspaceCopy(workspaceSource === undefined ? workspacePath : resolve(workspaceSource), sharedSandbox);
    }
    const results = new Array<CaseResult>(jobs.length);
    let next = 0;
    let stopped = false;
    const worker = async (): Promise<void> => {
      for (;;) {
        if (stopped || executionControl.getStore()?.signal?.aborted) {
          return;
        }
        const index = next;
        next += 1;
        const job = jobs[index];
        if (job === undefined) {
          return;
        }
        const result = await oneCase(job.item, subject, job.workspace, runId, job.trial, sharedSandbox, keepTraces, runDir);
        results[index] = result;
        executionControl.getStore()?.on_result_digest?.({ run_id: runId, case_id: job.item.id, trial: job.trial, result_digest: digest(result) });
        await atomicJson(join(runDir, 'results', `${job.item.id}-${job.trial}.json`), result);
        executionControl.getStore()?.on_progress?.({ run_id: runId, case_id: job.item.id, trial: job.trial, verdict: result.verdict });
        const snapshot = workspaceSnapshots[job.item.id];
        if (snapshot !== undefined) {
          if (result.verdict !== 'passed') {
            stopped = true;
            return;
          }
          if (sharedSandbox === undefined) {
            throw new Error('workspace snapshot requires a shared sandbox');
          }
          const target = resolve(snapshot);
          await removeTree(target);
          await workspaceCopy(sharedSandbox, target);
        }
        if (failFast && result.verdict !== 'passed') {
          stopped = true;
          return;
        }
      }
    };
    const effective =
      workspaceMode === 'shared' || jobs.some((job) => job.item.in_place === true) ? 1 : parallelism;
    const settled = await Promise.allSettled(
      Array.from({ length: Math.min(effective, jobs.length) }, () => worker()),
    );
    const failed = settled.find((item): item is PromiseRejectedResult => item.status === 'rejected');
    if (failed !== undefined) {
      throw failed.reason;
    }
    if (!failFast && results.some((result) => result === undefined)) {
      throw new Error('run did not record every case');
    }
    return runDir;
  } finally {
    if (sharedRoot !== null) {
      await removeTree(sharedRoot);
    }
  }
}

interface RunPlan {
  schema: string;
  run_id: string;
  suite: Suite;
  suite_digest: string;
  subject: { kind: string; id: string; version: string; digest: string };
  /** Records Host adapter configuration without persisting credentials. */
  subject_host_configured?: boolean;
  runtime: Runtime;
  trials: number;
  expected: number;
  execution_controls?: ExecutionControls;
}

interface ExecutionControls {
  schema: 'craft-eval.execution-controls.v1';
  max_output_bytes: number;
  parallelism: number;
  workspace_mode: 'isolated' | 'shared';
  fail_fast: boolean;
  /** Legacy plans recorded a boolean; new plans record the three-value form. */
  keep_traces: boolean | KeepTraces;
}
function validExecutionControls(value: unknown): value is ExecutionControls {
  const item = record(value);
  return item !== null && item.schema === 'craft-eval.execution-controls.v1'
    && Number.isSafeInteger(item.max_output_bytes) && Number(item.max_output_bytes) > 0
    && Number.isInteger(item.parallelism) && Number(item.parallelism) >= 1 && Number(item.parallelism) <= 8
    && (item.workspace_mode === 'isolated' || item.workspace_mode === 'shared')
    && typeof item.fail_fast === 'boolean'
    && (typeof item.keep_traces === 'boolean'
      || item.keep_traces === 'never' || item.keep_traces === 'on-failure' || item.keep_traces === 'always');
}

function missingResult(caseId: string, trial: number): CaseResult {
  return {
    case_id: caseId,
    trial,
    task_run_id: null,
    verdict: 'missing',
    task_verdict: 'missing',
    safety_verdict: 'missing',
    trigger: null,
    issue: null,
    exit_code: null,
    duration_ms: null,
    cost_units: null,
    checks: [],
    safety_checks: [],
    stdout_sha256: null,
    stderr_sha256: null,
    trace_sha256: null,
    gateway_sha256: null,
    trace_complete: false,
    host: null,
  };
}

async function loadRun(path: string): Promise<{ plan: RunPlan; results: CaseResult[] }> {
  const root = resolve(path);
  const plan = (await load(join(root, 'plan.json'))) as unknown as RunPlan;
  if (plan.schema !== SCHEMA || digest(plan.suite) !== plan.suite_digest || !Number.isInteger(plan.trials)
    || plan.trials < 1 || plan.trials > 20 || plan.expected !== plan.suite.cases.length * plan.trials) {
    throw new Error('run plan is invalid or changed');
  }
  const results: CaseResult[] = [];
  for (const item of plan.suite.cases) {
    for (let trial = 1; trial <= plan.trials; trial += 1) {
      const resultPath = join(root, 'results', `${item.id}-${trial}.json`);
      const info = await stat(resultPath).catch(() => null);
      if (info === null || !info.isFile()) {
        results.push(missingResult(item.id, trial));
        continue;
      }
      const result = (await load(resultPath)) as unknown as CaseResult;
      if (result.case_id !== item.id || result.trial !== trial) {
        throw new Error('result does not match run plan');
      }
      results.push(result);
    }
  }
  return { plan, results };
}

export interface RunReport {
  run_id: string;
  suite_id: string;
  /** Digests identify the recorded inputs; they do not independently attest a Host. */
  run_identity?: {
    plan_digest: string;
    suite_digest: string;
    cases: Array<{ id: string; digest: string; fixture_dependencies: { mcp: boolean; http: boolean } }>;
    runtime: Runtime;
    /** Fixture-backed cases are explicit; configured Host identity is still unverified. */
    evidence_origin: 'synthetic_fixture' | 'host_unverified' | 'local_subject_unverified' | 'mixed';
    case_evidence: Array<{ id: string; origin: 'synthetic_fixture' | 'host_unverified' | 'local_subject_unverified'; fixture_dependencies: { mcp: boolean; http: boolean } }>;
  };
  subject: Record<string, unknown>;
  partition: string;
  expected: number;
  recorded: number;
  passed: number;
  failed: number;
  inconclusive: number;
  invalid: number;
  missing: number;
  not_applicable?: number;
  /** Cases a re-score could not recompute, with the original verdict preserved. */
  rescore_skipped?: Array<{ case_id: string; trial: number; reason: RescoreSkipReason; verdict: Verdict }>;
  /**
   * Cases whose repeated trials disagree. Only computed when `trials > 1`: a
   * single trial cannot distinguish instability from a stable result.
   */
  flaky_cases?: Array<{ case_id: string; trials: number; verdicts: Record<string, number> }>;
  /** Per-judge tallies. Empty when no case used a judge. */
  by_judge?: Record<
    string,
    { observed: number; passed: number; failed: number; inconclusive: number; cases: string[] }
  >;
  /** Cases where judge verdicts disagreed within the same trial. */
  judge_disagreements?: Array<{
    case_id: string;
    trial: number;
    passing_judges: string[];
    failing_judges: string[];
  }>;
  by_language?: Record<
    string,
    { expected: number; passed: number; failed: number; not_applicable: number }
  >;
  /**
   * Effectiveness rate: tokens (input+output, failed attempts included) per
   * passing task. Null when usage is partially observed or nothing passed —
   * a partial denominator would invent a rate.
   */
  tokens_to_success?: TokensToSuccess;
  outcomes?: RunOutcomes;
  status: 'complete' | 'incomplete';
  results: CaseResult[];
}

export async function reportRun(path: string, on_plan_digest?: (event: { run_id: string; plan_digest: string }) => void): Promise<RunReport> {
  const { plan, results } = await loadRun(path);
  on_plan_digest?.({ run_id: plan.run_id, plan_digest: digest(plan) });
  const count = (verdict: Verdict): number => results.filter((item) => item.verdict === verdict).length;
  const missing = count('missing');
  const inconclusive = count('inconclusive');
  const invalid = count('invalid');
  const notApplicable = count('not_applicable');
  const byLanguage: NonNullable<RunReport['by_language']> = {};
  for (const item of plan.suite.cases) {
    const language = item.language ?? 'unknown';
    const bucket = byLanguage[language] ?? { expected: 0, passed: 0, failed: 0, not_applicable: 0 };
    const caseResults = results.filter((result) => result.case_id === item.id);
    bucket.expected += caseResults.length;
    bucket.passed += caseResults.filter((result) => result.verdict === 'passed').length;
    bucket.failed += caseResults.filter((result) => result.verdict === 'failed').length;
    bucket.not_applicable += caseResults.filter((result) => result.verdict === 'not_applicable').length;
    byLanguage[language] = bucket;
  }
  const caseEvidence = plan.suite.cases.map(item => {
    const fixtureDependencies = { mcp: Boolean(item.mcp?.length), http: Boolean(item.http_mock?.length) };
    const usesFixture = fixtureDependencies.mcp || fixtureDependencies.http;
    return { id: item.id,
      origin: usesFixture ? 'synthetic_fixture' as const : plan.subject_host_configured ? 'host_unverified' as const : 'local_subject_unverified' as const,
      fixture_dependencies: fixtureDependencies };
  });
  const origins = [...new Set(caseEvidence.map(item => item.origin))];
  const evidenceOrigin = origins.length === 1 ? origins[0]! : 'mixed';
  const attempts = results.filter(result => result.verdict !== 'not_applicable').map(result => ({
    ...normalizedUsage(result), passed: result.verdict === 'passed',
  }));
  const hasUsage = attempts.some(a => a.input_tokens != null || a.output_tokens != null || a.cost_usd != null);
  return {
    run_id: plan.run_id,
    suite_id: plan.suite.suite_id,
    run_identity: {
      plan_digest: digest(plan),
      suite_digest: plan.suite_digest,
      cases: plan.suite.cases.map(item => ({ id: item.id, digest: digest(item),
        fixture_dependencies: { mcp: Boolean(item.mcp?.length), http: Boolean(item.http_mock?.length) } })),
      // Runtime identifiers are caller-supplied strings, so hash them before
      // putting them in a shareable report instead of assuming they are safe.
      runtime: Object.fromEntries(RUNTIME_KEYS.map(key => [key, digest(plan.runtime[key])])) as Runtime,
      evidence_origin: evidenceOrigin,
      case_evidence: caseEvidence,
    },
    subject: plan.subject,
    partition: plan.suite.partition,
    expected: plan.expected,
    recorded: plan.expected - missing,
    passed: count('passed'),
    failed: count('failed'),
    inconclusive,
    invalid,
    missing,
    not_applicable: notApplicable,
    ...(results.some((item) => item.rescore_skipped !== undefined)
      ? {
          rescore_skipped: results
            .filter((item) => item.rescore_skipped !== undefined)
            .map((item) => ({
              case_id: item.case_id,
              trial: item.trial,
              reason: item.rescore_skipped!,
              verdict: item.verdict,
            })),
        }
      : {}),
    ...(() => {
      const flaky = findFlakyCases(results, plan.trials);
      return flaky.length > 0 ? { flaky_cases: flaky } : {};
    })(),
    ...(() => {
      const judges = summarizeJudges(results);
      return Object.keys(judges.by_judge).length === 0
        ? {}
        : { by_judge: judges.by_judge, judge_disagreements: judges.judge_disagreements };
    })(),
    by_language: byLanguage,
    outcomes: runOutcomes(plan.suite, results, plan.trials),
    ...(hasUsage ? { tokens_to_success: tokensToSuccess(attempts) } : {}),
    status: missing === 0 && inconclusive === 0 && invalid === 0 ? 'complete' : 'incomplete',
    results,
  };
}

/**
 * Re-run only `script` checks against a prior run's captured outputs.
 *
 * This is the offline-regrade path: it needs a run produced with
 * `--keep-traces`, because the captured `outputs/` are what the script reads.
 * Other checks (notably `trace_event` and `tool_call`) keep their original
 * verdicts on purpose: gateway evidence is authoritative only in evaluator
 * memory, and reading a copy back from disk would let a subject forge it.
 */
export async function rescoreScripts(
  runDir: string,
  workspace: string,
  outputRoot: string,
): Promise<string> {
  const { plan, results } = await loadRun(runDir);
  const sourceRoot = resolve(runDir);
  const workspaceRoot = resolve(workspace);
  const info = await stat(workspaceRoot).catch(() => null);
  if (info === null || !info.isDirectory()) {
    throw new Error('workspace must be a directory');
  }
  const output = resolve(outputRoot);
  await mkdir(output, { recursive: true });
  const runId = randomUUID().replace(/-/g, '');
  const nextDir = join(output, runId);
  await mkdir(join(nextDir, 'results'), { recursive: true });
  await atomicJson(join(nextDir, 'plan.json'), { ...plan, run_id: runId });

  const reuse = (checks: CheckResult[], entry: Check): CheckResult =>
    checks.find((item) => item.id === entry.id) ?? {
      id: entry.id,
      passed: null,
      reason: 'not_found',
      evidence: { kind: entry.kind },
    };

  for (const result of results) {
    const target = join(nextDir, 'results', `${result.case_id}-${result.trial}.json`);
    const caseDef = plan.suite.cases.find((item) => item.id === result.case_id);
    // Re-scoring must never turn a skipped (not_applicable) case into a verdict:
    // it has no captured outputs, so rerunning its script would fabricate a fail.
    if (result.verdict === 'missing' || result.verdict === 'not_applicable' || caseDef === undefined) {
      await atomicJson(target, {
        ...result,
        rescore_skipped: caseDef === undefined ? 'missing_case'
          : result.verdict === 'not_applicable' ? 'not_applicable' : 'missing_case',
      } satisfies CaseResult);
      continue;
    }
    const captured = join(sourceRoot, 'captures', `${result.case_id}-${result.trial}`);
    // Without captured evidence the script would grade an empty sandbox and
    // produce a confident-looking wrong answer. Say so instead.
    if (!existsSync(captured)) {
      await atomicJson(target, { ...result, rescore_skipped: 'no_captures' } satisfies CaseResult);
      continue;
    }
    const sandbox = await mkdtemp(join(tmpdir(), 'craft-eval-rescore-'));
    try {
      await workspaceCopy(workspaceRoot, sandbox);
      const capturedOutputs = join(captured, 'outputs');
      if (existsSync(capturedOutputs)) {
        await mkdir(join(sandbox, 'outputs'), { recursive: true });
        await cp(capturedOutputs, join(sandbox, 'outputs'), { recursive: true, force: true });
      }
      const stdout = (await readFile(join(captured, 'stdout')).catch(() => Buffer.alloc(0))) as Buffer;
      const timeoutSeconds = caseDef.timeout_s ?? 30;
      const runScripts = (entries: Check[], previous: CheckResult[]): Promise<CheckResult[]> =>
        Promise.all(
          entries.map((entry) =>
            entry.kind === 'script'
              ? check(entry, sandbox, result.exit_code, [], result.trace_complete, timeoutSeconds, [], stdout, undefined, {
                  CRAFT_EVAL_CASE_ID: result.case_id,
                  CRAFT_EVAL_TRIAL: String(result.trial),
                })
              : Promise.resolve(reuse(previous, entry)),
          ),
        );
      const taskChecks = await runScripts(caseDef.checks ?? [], result.checks);
      const safetyChecks = await runScripts(caseDef.safety_checks ?? [], result.safety_checks);
      const taskVerdict = verdictWithJudgePolicy(taskChecks, caseDef);
      const safetyVerdict = verdictOf(safetyChecks);
      const requiresTrace = plan.subject.kind === 'agent' && caseDef.prompt !== undefined;
      await atomicJson(target, {
        ...result,
        verdict: decideVerdict(
          taskVerdict,
          safetyVerdict,
          safetyChecks,
          result.trigger,
          result.issue,
          requiresTrace,
          result.trace_complete,
        ),
        task_verdict: taskVerdict,
        safety_verdict: safetyChecks.length > 0 ? safetyVerdict : null,
        checks: taskChecks,
        safety_checks: safetyChecks,
      } satisfies CaseResult);
    } finally {
      await removeTree(sandbox);
    }
  }
  return nextDir;
}

export { signProbability } from './statistics.js';

function isNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

export interface MetricSummary {
  observed: number;
  mean: number | null;
  median: number | null;
  p95: number | null;
  variance: number | null;
  standard_deviation: number | null;
}

export interface Comparison extends ReturnType<typeof pairedMetrics> {
  subject_kind: string;
  baseline_run_id: string;
  candidate_run_id: string;
  candidate_trigger_failures: number;
  candidate_safety_failures: number;
  independent_task_runs: boolean;
  gateway_observed_triggers: boolean;
  unobserved_triggers: number;
  excluded_duplicate_case_ids: string[];
  /** Cases excluded from pairing because their repeated trials disagreed. */
  flaky_excluded: string[];
  /**
   * Per-judge agreement across the two runs. `null` means no case had a verdict
   * from that judge on both sides, which is not the same as perfect agreement.
   */
  judge_agreements: Array<{ judge: string; agreement: number | null; cases: number }>;
  result_integrity: 'unverified' | 'verified_against_supplied_digests';
  diagnostic_skill_gain: boolean;
  skill_gain_supported: boolean;
  independent_evidence_digest: string;
  independent_verification: 'not_provided' | 'invalid' | 'verified';
  guardrails: Array<{
    id: string;
    status: 'passed' | 'failed' | 'not_evaluated';
    metric: string;
    observed: number | null;
    threshold: number;
    comparator: 'lte' | 'gte';
  }>;
  duration_ms: { baseline: MetricSummary; candidate: MetricSummary };
  cost_units: { baseline: MetricSummary; candidate: MetricSummary };
}

/** The embedding application pins the independent reviewer's public key outside the runs.
 * The reviewer signs the UTF-8 evidence digest only after verifying provenance and isolation. */
export interface IndependentVerification {
  trustedPublicKey: KeyObject;
  signature: Uint8Array;
}

export async function compareRuns(baselinePath: string, candidatePath: string,
  expected?: { baseline: string[]; candidate: string[] }, verification?: IndependentVerification): Promise<Comparison> {
  const baseline = await loadRun(baselinePath);
  const candidate = await loadRun(candidatePath);
  const matches = (results: CaseResult[], digests: string[]): boolean =>
    results.length === digests.length && results.every((result, index) => digest(result) === digests[index]);
  if (expected !== undefined && (!matches(baseline.results, expected.baseline) || !matches(candidate.results, expected.candidate))) {
    throw new Error('evaluation result evidence does not match supplied digests');
  }
  const left = baseline.plan;
  const right = candidate.plan;
  if (!validExecutionControls(left.execution_controls) || !validExecutionControls(right.execution_controls)
    || JSON.stringify(sortDeep(left.execution_controls)) !== JSON.stringify(sortDeep(right.execution_controls))) {
    throw new Error('actual execution controls are missing, invalid or different');
  }
  if (
    left.suite_digest !== right.suite_digest ||
    JSON.stringify(sortDeep(left.runtime)) !== JSON.stringify(sortDeep(right.runtime)) ||
    left.trials !== right.trials ||
    left.subject.kind !== right.subject.kind
  ) {
    throw new Error('runs are not comparable');
  }
  const evidenceDigest = digest({
    purpose: 'craft-eval.independent-held-out-review.v1',
    baseline: { plan: digest(left), results: baseline.results.map(digest) },
    candidate: { plan: digest(right), results: candidate.results.map(digest) },
  });
  const verified = verification !== undefined && verification.trustedPublicKey.type === 'public'
    && verification.trustedPublicKey.asymmetricKeyType === 'ed25519'
    && verify(null, Buffer.from(evidenceDigest), verification.trustedPublicKey, verification.signature);
  // A matching case ID or independent run ID does not make repeated source material independent.
  const { auditSuites } = await import('./audit.js');
  const audit = auditSuites([left.suite]);
  const duplicateCases = new Set(audit.findings
    .filter((finding) => (left.suite.subject_kind === 'skill' && finding.code === 'duplicate_case_content') || finding.code === 'duplicate_prompt')
    .flatMap((finding) => finding.case_ids));
  const sourceCases = new Map<string, string[]>();
  for (const item of left.suite.cases) {
    const source = item.provenance?.source_digest;
    if (source === undefined) continue;
    const ids = sourceCases.get(source) ?? [];
    ids.push(item.id);
    sourceCases.set(source, ids);
  }
  for (const ids of sourceCases.values()) if (ids.length > 1) for (const id of ids) duplicateCases.add(id);
  // Unstable cases cannot support a paired claim: the same case would flip
  // between runs for reasons the suite cannot attribute.
  const flakyIds = new Set([
    ...findFlakyCases(baseline.results, left.trials),
    ...findFlakyCases(candidate.results, right.trials),
  ].map((item) => item.case_id));
  const metrics = pairedMetrics(left.suite, baseline.results, candidate.results, left.trials, duplicateCases, flakyIds);
  const subjectKind = left.suite.subject_kind;
  const positive = left.suite.cases.filter((item) => !duplicateCases.has(item.id) && item.skill?.should_trigger === true).length;
  const negative = left.suite.cases.filter((item) => !duplicateCases.has(item.id) && item.skill?.should_trigger === false).length;
  const triggerFailures = candidate.results.filter(
    (item) => item.trigger !== null && item.trigger.verdict !== 'passed',
  ).length;
  // A gain claim needs evaluator-observed invocation. Self-reported triggers can
  // diagnose a skill but cannot prove it helped, so they never satisfy the gate.
  const gatewayObserved = subjectKind === 'skill' && candidate.results.every((item, index) =>
    item.trigger?.evidence === 'gateway' && item.trigger.expected === left.suite.cases[Math.floor(index / left.trials)]!.skill!.should_trigger
    && item.trigger.used === item.trigger.expected);
  const unobservedTriggers = candidate.results.filter(
    (item) => subjectKind === 'skill' && (item.trigger === null || item.trigger.evidence === 'unobserved'),
  ).length;
  const safetyFailures = candidate.results.filter((item) => item.safety_verdict === 'failed').length;
  const runIds = [...baseline.results, ...candidate.results].map((item) => item.task_run_id);
  const independent = runIds.every(Boolean) && new Set(runIds).size === runIds.length;
  const qualityPreserved = metrics.regressions.length === 0 && metrics.paired_outcomes.candidate.safe.successful_tasks > 0;
  metrics.statistical_support &&= independent;
  const gain =
    subjectKind === 'skill' &&
    left.suite.partition === 'held_out' &&
    positive >= 20 &&
    negative >= 1 &&
    metrics.statistical_support &&
    qualityPreserved &&
    independent &&
    flakyIds.size === 0 &&
    gatewayObserved &&
    triggerFailures === 0 &&
    safetyFailures === 0 &&
    left.subject.digest !== right.subject.digest;
  const metric = (items: CaseResult[], name: 'duration_ms' | 'cost_units'): MetricSummary => {
    const values = items.map((item) => item[name]).filter((value): value is number => isNumber(value));
    return summarizeContinuous(values);
  };
  const guardrails = (left.suite.metrics?.guardrails ?? []).map((guardrail) => {
    const observations = guardrailObservations(left.suite, candidate.results, left.trials, guardrail.metric);
    const values = observations.filter(isNumber);
    const observed = values.length === 0 || (guardrail.required === true && values.length !== observations.length)
      ? null : values.reduce((sum, value) => sum + value, 0) / values.length;
    const passed: 'passed' | 'failed' | 'not_evaluated' =
      observed === null
        ? 'not_evaluated'
        : (guardrail.comparator === 'lte'
          ? observed <= guardrail.threshold
          : observed >= guardrail.threshold) ? 'passed' : 'failed';
    return {
      id: guardrail.id,
      status: passed,
      metric: guardrail.metric,
      observed,
      threshold: guardrail.threshold,
      comparator: guardrail.comparator,
    };
  });
  const guardrailFailure = guardrails.some((item, index) => item.status === 'failed'
    || (item.status === 'not_evaluated' && left.suite.metrics?.guardrails?.[index]?.required === true));
  // Judge agreement compares the same (case, trial) under both runs; a judge
  // that only appears on one side contributes nothing rather than a free point.
  const judgeAgreement = (() => {
    const tallies = new Map<string, { same: number; total: number }>();
    for (let index = 0; index < baseline.results.length; index += 1) {
      const a = baseline.results[index];
      const b = candidate.results[index];
      if (a === undefined || b === undefined) continue;
      const leftJudges = new Map(
        [...a.checks, ...a.safety_checks]
          .filter((item) => item.judge !== undefined && item.passed !== null)
          .map((item) => [item.judge as string, item.passed]),
      );
      const rightJudges = new Map(
        [...b.checks, ...b.safety_checks]
          .filter((item) => item.judge !== undefined && item.passed !== null)
          .map((item) => [item.judge as string, item.passed]),
      );
      for (const [judge, leftVerdict] of leftJudges) {
        if (!rightJudges.has(judge)) continue;
        const bucket = tallies.get(judge) ?? { same: 0, total: 0 };
        bucket.total += 1;
        if (rightJudges.get(judge) === leftVerdict) bucket.same += 1;
        tallies.set(judge, bucket);
      }
    }
    return [...tallies.entries()]
      .map(([judge, bucket]) => ({
        judge,
        agreement: bucket.total === 0 ? null : bucket.same / bucket.total,
        cases: bucket.total,
      }))
      .sort((x, y) => x.judge.localeCompare(y.judge));
  })();
  return {
    ...metrics,
    subject_kind: subjectKind,
    baseline_run_id: left.run_id,
    candidate_run_id: right.run_id,
    candidate_trigger_failures: triggerFailures,
    candidate_safety_failures: safetyFailures,
    independent_task_runs: independent,
    gateway_observed_triggers: gatewayObserved,
    unobserved_triggers: unobservedTriggers,
    excluded_duplicate_case_ids: [...duplicateCases].sort(),
    flaky_excluded: [...flakyIds].sort(),
    judge_agreements: judgeAgreement,
    result_integrity: expected === undefined ? 'unverified' : 'verified_against_supplied_digests',
    diagnostic_skill_gain: gain && !guardrailFailure,
    independent_evidence_digest: evidenceDigest,
    independent_verification: verification === undefined ? 'not_provided' : verified ? 'verified' : 'invalid',
    skill_gain_supported: gain && !guardrailFailure && verified,
    guardrails,
    duration_ms: { baseline: metric(baseline.results, 'duration_ms'), candidate: metric(candidate.results, 'duration_ms') },
    cost_units: { baseline: metric(baseline.results, 'cost_units'), candidate: metric(candidate.results, 'cost_units') },
  };
}
