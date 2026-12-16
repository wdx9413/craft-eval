import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { findExecutable, hostJudgePrompt, parseHostJudgeOutput, resolveHostJudge, runHostJudge, type HostJudge } from "../src/host-judge.ts";

class FakeChild extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  stdin = Object.assign(new EventEmitter(), { ended: false, end() { this.ended = true; } });
  killed = false;
  onKill: (() => void) | null = null;
  kill() { this.killed = true; this.onKill?.(); }
}

function fakeSpawn(child: FakeChild) { return (() => child) as unknown as typeof import("node:child_process").spawn; }

const judge: HostJudge = { host: "codex", executable: "codex", model: null };

test("Host judge resolution is explicit-first and can be switched off", () => {
  assert.equal(resolveHostJudge({ CRAFT_EVAL_HOST_JUDGE: "off" }), null);
  assert.equal(resolveHostJudge({ CRAFT_EVAL_HOST_JUDGE: "unsupported" }), null);
  assert.deepEqual(resolveHostJudge({ CRAFT_EVAL_HOST_JUDGE: "codex", CRAFT_EVAL_CODEX_EXECUTABLE: "/x/codex", CRAFT_EVAL_HOST_JUDGE_MODEL: "m" }),
    { host: "codex", executable: "/x/codex", model: "m" });
  assert.deepEqual(resolveHostJudge({ CRAFT_EVAL_HOST_JUDGE: "claude", CLAUDE_EXECUTABLE: "/x/claude" }),
    { host: "claude", executable: "/x/claude", model: null });
  assert.equal(resolveHostJudge({ PATH: "" }), null);
});

test("PATH discovery finds a Host executable without a shell", () => {
  const root = mkdtempSync(join(tmpdir(), "craft-eval-host-"));
  try {
    const name = process.platform === "win32" ? "codex.CMD" : "codex";
    writeFileSync(join(root, name), "");
    const env = { PATH: root, PATHEXT: ".CMD;.EXE" };
    assert.equal(findExecutable("codex", env), join(root, name));
    assert.equal(findExecutable("missing", env), null);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("Host output parsing keeps only the assistant text and observed model", () => {
  const codex = [
    JSON.stringify({ type: "turn_context", model: "group/free" }),
    JSON.stringify({ type: "item.completed", item: { type: "reasoning", text: "hidden" } }),
    JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: '{"score":1,"reason":"ok"}' } }),
    JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }),
  ].join("\n");
  assert.deepEqual(parseHostJudgeOutput("codex", codex), { text: '{"score":1,"reason":"ok"}', observed_model: "group/free", invalid: false });
  assert.deepEqual(parseHostJudgeOutput("codex", JSON.stringify({ type: "turn.completed" })), { text: null, observed_model: null, invalid: false });
  assert.equal(parseHostJudgeOutput("codex", "not json").invalid, true);
  assert.deepEqual(parseHostJudgeOutput("claude", JSON.stringify({ result: "{\"score\":0.5}", modelUsage: { "claude-x": { model: "claude-x" } } })),
    { text: "{\"score\":0.5}", observed_model: "claude-x", invalid: false });
  assert.equal(parseHostJudgeOutput("claude", "nope").invalid, true);
});

test("the Host judge prompt carries the rubric and the answer", () => {
  const prompt = hostJudgePrompt("the answer", "the rubric");
  assert.match(prompt, /Rubric:\nthe rubric/u);
  assert.match(prompt, /Answer to grade:\nthe answer/u);
  assert.match(hostJudgePrompt("a", undefined), /Rubric:\n/u);
});

test("Host judge uses the user's Codex config by default and can isolate explicitly", async () => {
  const seen: string[][] = [], children: FakeChild[] = [];
  const spawnImpl = ((_executable: string, args: string[]) => { seen.push(args); const child = new FakeChild(); children.push(child); return child; }) as unknown as typeof import("node:child_process").spawn;
  const first = runHostJudge(judge, { prompt: "g", cwd: process.cwd(), timeoutMs: 1000, env: {}, spawnImpl });
  children[0]!.emit("close", 1); await first;
  const second = runHostJudge(judge, { prompt: "g", cwd: process.cwd(), timeoutMs: 1000, env: { CRAFT_EVAL_HOST_JUDGE_ISOLATED: "1" }, spawnImpl });
  children[1]!.emit("close", 1); await second;
  assert.equal(seen[0]!.includes("--ignore-user-config"), false);
  assert.equal(seen[1]!.includes("--ignore-user-config"), true);
  // Windows shell quoting may wrap the argument; the setting must be present.
  assert.ok(seen[1]!.some(arg => arg.includes("approval_policy")));
});

test("a successful Host judge returns the model text and records host attribution", async () => {
  const child = new FakeChild();
  const pending = runHostJudge(judge, { prompt: "grade", cwd: process.cwd(), timeoutMs: 5_000, spawnImpl: fakeSpawn(child) });
  child.stdout.emit("data", Buffer.from(`${JSON.stringify({ type: "turn_context", model: "group/free" })}\n`));
  child.stdout.emit("data", Buffer.from(`${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: '{"score":1}' } })}\n`));
  child.emit("close", 0);
  const outcome = await pending;
  assert.equal(outcome.issue, null);
  assert.equal(outcome.stdout, '{"score":1}');
  assert.deepEqual(outcome.evaluator, { kind: "host_cli", host: "codex", model: null, observed_model: "group/free",
    attestation_mode: "host_cli", independent: false });
});

test("Host judge failures are explicit and never become a score", async () => {
  const spawnThrows = await runHostJudge(judge, { prompt: "g", cwd: process.cwd(), timeoutMs: 1000,
    spawnImpl: (() => { throw new Error("boom"); }) as unknown as typeof import("node:child_process").spawn });
  assert.match(String(spawnThrows.issue), /host_unavailable/u);

  const errored = new FakeChild();
  const errorPending = runHostJudge(judge, { prompt: "g", cwd: process.cwd(), timeoutMs: 1000, spawnImpl: fakeSpawn(errored) });
  errored.emit("error", new Error("missing"));
  assert.match(String((await errorPending).issue), /host_unavailable/u);

  const failed = new FakeChild();
  const failedPending = runHostJudge(judge, { prompt: "g", cwd: process.cwd(), timeoutMs: 1000, spawnImpl: fakeSpawn(failed) });
  failed.emit("close", 2);
  assert.equal((await failedPending).issue, "host_exit_2");

  const invalid = new FakeChild();
  const invalidPending = runHostJudge(judge, { prompt: "g", cwd: process.cwd(), timeoutMs: 1000, spawnImpl: fakeSpawn(invalid) });
  invalid.stdout.emit("data", Buffer.from("not json"));
  invalid.emit("close", 0);
  assert.equal((await invalidPending).issue, "invalid_host_output");

  const limited = new FakeChild();
  limited.onKill = () => setImmediate(() => limited.emit("close", null));
  const limitedPending = runHostJudge(judge, { prompt: "g", cwd: process.cwd(), timeoutMs: 1000, maxOutputBytes: 8, spawnImpl: fakeSpawn(limited) });
  limited.stdout.emit("data", Buffer.from("x".repeat(64)));
  assert.equal((await limitedPending).issue, "output_limit");

  const timedOut = new FakeChild();
  timedOut.onKill = () => setImmediate(() => timedOut.emit("close", null));
  const timeoutPending = runHostJudge(judge, { prompt: "g", cwd: process.cwd(), timeoutMs: 5, spawnImpl: fakeSpawn(timedOut) });
  assert.equal((await timeoutPending).issue, "timeout");

  const controller = new AbortController();
  controller.abort();
  const cancelled = await runHostJudge(judge, { prompt: "g", cwd: process.cwd(), timeoutMs: 1000, signal: controller.signal });
  assert.equal(cancelled.issue, "cancelled");
});
