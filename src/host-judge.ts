/**
 * Host CLI judge: use the coding Host already installed on this machine when
 * the suite did not configure a judge command.
 *
 * Why: requiring an endpoint, a model name and a key before a model-graded case
 * can run made "just evaluate it" impossible on a machine where Codex or Claude
 * is already authenticated. The Host owns its own auth, so no credential is read
 * or stored here.
 *
 * What it is not: an independent evaluator. The Host is usually the same model
 * family that produced the work, so evidence is recorded with
 * `attestation_mode: "host_cli"` and `independent: false`. A configured judge
 * command always wins over this fallback.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";

export type HostJudgeKind = "codex" | "claude";

export interface HostJudge {
  readonly host: HostJudgeKind;
  readonly executable: string;
  readonly model: string | null;
}

export interface HostJudgeOutcome {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  issue: string | null;
  evaluator: {
    kind: "host_cli";
    host: HostJudgeKind;
    model: string | null;
    observed_model: string | null;
    attestation_mode: "host_cli";
    independent: false;
  };
}

const HOST_ENV: Record<HostJudgeKind, readonly string[]> = {
  codex: ["CRAFT_EVAL_CODEX_EXECUTABLE", "CODEX_EXECUTABLE"],
  claude: ["CRAFT_EVAL_CLAUDE_EXECUTABLE", "CLAUDE_EXECUTABLE"],
};

/** Resolve an executable on PATH without a shell (Windows PATHEXT included). */
export function findExecutable(name: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const pathValue = env.PATH ?? env.Path ?? "";
  const extensions = process.platform === "win32"
    ? (env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean)
    : [""];
  for (const directory of pathValue.split(delimiter).filter(Boolean)) {
    for (const extension of extensions) {
      const candidate = join(directory, `${name}${extension}`);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * Which Host, if any, should judge.
 *
 * Explicit configuration wins: `CRAFT_EVAL_HOST_JUDGE=codex|claude|off`.
 * Otherwise Codex is preferred, then Claude. `off` disables the fallback even
 * when a Host is installed.
 */
export function resolveHostJudge(env: NodeJS.ProcessEnv = process.env): HostJudge | null {
  const configured = env.CRAFT_EVAL_HOST_JUDGE?.trim().toLowerCase();
  if (configured === "off") return null;
  const hosts: HostJudgeKind[] = configured === "codex" ? ["codex"] : configured === "claude" ? ["claude"] : ["codex", "claude"];
  if (configured !== undefined && configured !== "" && configured !== "codex" && configured !== "claude") return null;
  const model = env.CRAFT_EVAL_HOST_JUDGE_MODEL?.trim() || null;
  if (model !== null && !/^[A-Za-z0-9._:\/-]{1,128}$/u.test(model)) throw new Error("CRAFT_EVAL_HOST_JUDGE_MODEL is not a bounded model identifier");
  for (const host of hosts) {
    const explicit = HOST_ENV[host].map(name => env[name]?.trim()).find(Boolean);
    const executable = explicit ?? findExecutable(host, env);
    if (!executable) continue;
    return { host, executable, model };
  }
  return null;
}

function bounded(value: string, limit: number): string {
  return value.length > limit ? value.slice(0, limit) : value;
}

function lastModelField(value: unknown, depth = 0): string | null {
  if (depth > 8 || value === null || typeof value !== "object") return null;
  if (Array.isArray(value)) {
    for (const item of [...value].reverse()) { const found = lastModelField(item, depth + 1); if (found) return found; }
    return null;
  }
  const record = value as Record<string, unknown>;
  if (typeof record.model === "string" && record.model.trim()) return record.model.trim();
  for (const item of Object.values(record).reverse()) { const found = lastModelField(item, depth + 1); if (found) return found; }
  return null;
}

/** Pull the assistant text and observed model out of a Host's JSON output. */
export function parseHostJudgeOutput(host: HostJudgeKind, stdout: string): { text: string | null; observed_model: string | null; invalid: boolean } {
  if (host === "claude") {
    try {
      const body = JSON.parse(stdout) as Record<string, unknown>;
      return { text: typeof body.result === "string" ? body.result : null,
        observed_model: lastModelField(body.modelUsage ?? body.model ?? null), invalid: false };
    } catch { return { text: null, observed_model: null, invalid: true }; }
  }
  let text: string | null = null, observedModel: string | null = null, invalid = false;
  for (const line of stdout.split(/\r?\n/u).filter(Boolean)) {
    let event: Record<string, unknown>;
    try { event = JSON.parse(line) as Record<string, unknown>; }
    catch { invalid = true; break; }
    observedModel = lastModelField(event) ?? observedModel;
    const item = event.item as Record<string, unknown> | undefined;
    if (event.type === "item.completed" && item?.type === "agent_message" && typeof item.text === "string") text = item.text;
  }
  return { text, observed_model: observedModel, invalid };
}

function codexArgs(judge: HostJudge, env: NodeJS.ProcessEnv): string[] {
  // The Host's own configuration is what makes "just use codex" work: its
  // provider and login live there. An isolated run can opt out explicitly.
  return ["exec", ...(env.CRAFT_EVAL_HOST_JUDGE_ISOLATED === "1" ? ["--ignore-user-config"] : []),
    "--ephemeral", "--sandbox", "read-only", "--skip-git-repo-check",
    // Non-interactive: an approval prompt would hang the judge. Read-only
    // sandboxing still forbids writes, so "never" cannot approve a mutation.
    "-c", 'approval_policy="never"',
    "-c", "skills.max_context_tokens=1", "-c", "features.shell_tool=false", "-c", "features.view_image=false",
    "-c", 'web_search="disabled"', ...(judge.model ? ["--model", judge.model] : []), "--json", "-"];
}

function claudeArgs(judge: HostJudge): string[] {
  return ["--print", "--safe-mode", "--strict-mcp-config", "--tools", "", "--no-session-persistence",
    "--max-turns", "1", ...(judge.model ? ["--model", judge.model] : []), "--output-format", "json"];
}

/**
 * One bounded Host call. The prompt carries the answer and rubric, so the Host
 * needs no tools; a judge that cannot run returns an `issue` instead of a score.
 */
export async function runHostJudge(judge: HostJudge, input: {
  prompt: string; cwd: string; timeoutMs: number; maxOutputBytes?: number; signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  /** Test seam; production always uses the real child-process spawn. */
  spawnImpl?: typeof spawn;
}): Promise<HostJudgeOutcome> {
  const maxOutputBytes = input.maxOutputBytes ?? 1024 * 1024;
  const evaluator = { kind: "host_cli" as const, host: judge.host, model: judge.model, observed_model: null as string | null,
    attestation_mode: "host_cli" as const, independent: false as const };
  return new Promise((accept) => {
    if (input.signal?.aborted) {
      accept({ stdout: "", stderr: "", exitCode: null, issue: "cancelled", evaluator });
      return;
    }
    let child;
    try {
      // Windows Host shims are .cmd files, which Node can only launch through
      // a shell. The executable and every argument are quoted for cmd.exe;
      // arguments are fixed strings plus a validated model name.
      const shell = process.platform === "win32";
      const quote = (value: string) => (shell && /[\s"]/u.test(value) ? `"${value.replaceAll('"', '""')}"` : value);
      const argv = judge.host === "codex" ? codexArgs(judge, input.env ?? process.env) : claudeArgs(judge);
      child = (input.spawnImpl ?? spawn)(quote(judge.executable), argv.map(quote),
        { cwd: input.cwd, shell, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    } catch (error) {
      accept({ stdout: "", stderr: "", exitCode: null, issue: `host_unavailable: ${(error as Error).message}`.slice(0, 300), evaluator });
      return;
    }
    let stdout = "", stderr = "", outputLimited = false, timedOut = false, settled = false;
    const finish = (outcome: HostJudgeOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", abort);
      accept(outcome);
    };
    const stop = () => { try { child.kill("SIGKILL"); } catch { /* already exited */ } };
    const append = (current: string, chunk: Buffer): string => {
      const next = current + chunk.toString("utf8");
      if (Buffer.byteLength(next) <= maxOutputBytes) return next;
      outputLimited = true; stop();
      return Buffer.from(next).subarray(0, maxOutputBytes).toString("utf8");
    };
    child.stdout.on("data", (chunk: Buffer) => { stdout = append(stdout, chunk); });
    child.stderr.on("data", (chunk: Buffer) => { stderr = append(stderr, chunk); });
    const timer = setTimeout(() => { timedOut = true; stop(); }, Math.max(1, input.timeoutMs));
    const abort = () => stop();
    input.signal?.addEventListener("abort", abort, { once: true });
    child.on("error", (error) => finish({ stdout, stderr, exitCode: null, issue: `host_unavailable: ${error.message}`.slice(0, 300), evaluator }));
    child.stdin.on("error", () => { /* a closed stdin is reported by the exit code */ });
    child.on("close", (code) => {
      if (timedOut) return finish({ stdout, stderr, exitCode: code, issue: "timeout", evaluator });
      if (outputLimited) return finish({ stdout, stderr, exitCode: code, issue: "output_limit", evaluator });
      if (code !== 0) return finish({ stdout, stderr, exitCode: code, issue: `host_exit_${String(code)}`, evaluator });
      const parsed = parseHostJudgeOutput(judge.host, stdout);
      if (parsed.invalid || parsed.text === null) return finish({ stdout, stderr, exitCode: code, issue: "invalid_host_output", evaluator });
      finish({ stdout: parsed.text, stderr: bounded(stderr, 2_000), exitCode: code, issue: null,
        evaluator: { ...evaluator, observed_model: parsed.observed_model } });
    });
    child.stdin.end(input.prompt);
  });
}

/** The instruction shared by every Host judge: one JSON verdict, nothing else. */
export function hostJudgePrompt(answer: string, rubric: string | undefined): string {
  return [
    "You are an evaluation judge. Grade the answer against the rubric.",
    "Respond with exactly one JSON object and nothing else:",
    '{"score": <number 0..1>, "reason": "<one sentence>"}',
    "score 1 means the answer fully satisfies the rubric; 0 means it does not at all.",
    "Keep the reason under 30 words so the whole reply fits in one JSON object.",
    "Never invent facts the answer does not contain.",
    "",
    `Rubric:\n${rubric ?? ""}`,
    "",
    `Answer to grade:\n${answer}`,
  ].join("\n");
}
