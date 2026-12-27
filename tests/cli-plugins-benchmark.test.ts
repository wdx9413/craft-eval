import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { spawnSync } from "node:child_process";

const build = process.env.CRAFT_PLUGIN_BUILD;
if (!build || !path.isAbsolute(build)) throw new Error('Set CRAFT_PLUGIN_BUILD to an absolute dist/plugins path');
const CRAFT_CB = path.join(build, 'craft-codebase/bin/craft-cb.mjs');
const CRAFT_VERIFY = path.join(build, 'craft-super-code/bin/craft-verify.mjs');
const CRAFT_CTX = path.join(build, 'craft-context/bin/craft-ctx.mjs');

let stateHome = '';

function runNode(scriptPath: string, args: string[], cwd: string): { status: number; stdout: string; stderr: string } {
  const res = spawnSync(process.execPath, [scriptPath, ...args], {
    cwd,
    encoding: "utf8",
    timeout: 15_000,
    env: {
      PATH: process.env.PATH,
      HOME: stateHome,
      USERPROFILE: stateHome,
      GIT_CONFIG_GLOBAL: '/dev/null',
      CRAFT_DATA_DIR: path.join(stateHome, 'craft-data'),
      CRAFT_TRACE: 'off',
    },
  });
  return { status: res.status ?? 1, stdout: res.stdout || "", stderr: res.stderr || "" };
}

test("Paired CLI Plugin Benchmark: craft-cb token savings, craft-verify dehydration & circuit breaker, craft-ctx redlines & stale decay", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "craft-eval-cli-bench-"));
  const globalCtx = fs.mkdtempSync(path.join(os.tmpdir(), "craft-eval-ctx-global-"));
  stateHome = fs.mkdtempSync(path.join(os.tmpdir(), "craft-eval-state-home-"));
  try {
    // 1. craft-cb paired benchmark: outline + slice vs full large Java file
    fs.mkdirSync(path.join(tmp, "src", "service"), { recursive: true });
    const padding = Array.from({ length: 180 }, (_, i) => `  public int helper${i}() { return ${i}; }`).join("\n");
    const javaFile = [
      "package com.example;",
      "public class BigOrderService {",
      padding,
      "  /** Must preserve atomic order creation */",
      "  @Transactional",
      "  public String createOrder(String id) {",
      "    return id;",
      "  }",
      "}",
    ].join("\n");
    fs.writeFileSync(path.join(tmp, "src", "service", "BigOrderService.java"), javaFile, "utf8");

    const sym = runNode(CRAFT_CB, ["symbol", "createOrder", "--root", tmp], tmp);
    assert.equal(sym.status, 0);
    const slice = runNode(CRAFT_CB, ["read", "src/service/BigOrderService.java:185-187", "--root", tmp], tmp);
    assert.equal(slice.status, 0);
    assert.match(slice.stdout, /@Transactional/);
    assert.match(slice.stdout, /Must preserve atomic order creation/);
    // Verify dramatic token reduction vs reading full file
    assert.ok(slice.stdout.length < javaFile.length * 0.2, `expected >80% reduction, got ${slice.stdout.length}/${javaFile.length}`);

    // 2. craft-verify benchmark: 60-line noisy failure compressed to <=35 lines + 3-strike breaker
    const noisyFailScript = path.join(tmp, "noisy-fail.mjs");
    fs.writeFileSync(noisyFailScript, [
      "for (let i = 0; i < 45; i++) console.log('  at org.springframework.aop.Proxy.invoke(Proxy.java:' + i + ')');",
      "console.log('ERROR src/service/BigOrderService.java:185 NullPointerException expected non-null');",
      "process.exit(1);",
    ].join("\n"), "utf8");

    const v1 = runNode(CRAFT_VERIFY, ["--root", tmp, "--cmd", `node "${noisyFailScript}"`, "--no-anti-gaming"], tmp);
    assert.equal(v1.status, 1);
    assert.ok(v1.stdout.split("\n").length <= 38);
    assert.match(v1.stdout, /BigOrderService\.java:185/);
    // Zero-litter: full logs live under the runtime tmp dir (~/.craft_data/.../tmp), never `<repo>/.craft/tmp`.
    assert.match(v1.stdout, /full_log: .*[/\\]tmp[/\\]verify-/u);
    assert.equal(fs.existsSync(path.join(tmp, '.craft')), false, 'craft-verify must not create .craft in repo');
    runNode(CRAFT_VERIFY, ["--root", tmp, "--cmd", `node "${noisyFailScript}"`, "--no-anti-gaming"], tmp);
    const v3 = runNode(CRAFT_VERIFY, ["--root", tmp, "--cmd", `node "${noisyFailScript}"`, "--no-anti-gaming"], tmp);
    assert.equal(v3.status, 3);
    assert.match(v3.stdout, /CIRCUIT_BREAKER_OPEN/);

    // 3. craft-ctx benchmark: redline rejection, upsert dedup, 2-fail auto-stale
    const badStatic = runNode(CRAFT_CTX, [
      "upsert", "--root", tmp, "--global-dir", globalCtx,
      "--member", "knowledge", "--kind", "fact", "--scope", "team", "--scope-tag", "repo/bench",
      "--tags", "schema", "--summary", "表 orders 包含 id 字段",
      "--conclusion", "表 orders 包含 id 字段", "--boundary", "全仓", "--verify", "读代码", "--verified", "--confirm-share",
    ], tmp);
    assert.equal(badStatic.status, 1);

    const goodCreate = runNode(CRAFT_CTX, [
      "upsert", "--root", tmp, "--global-dir", globalCtx,
      "--member", "experience", "--kind", "procedure", "--scope", "local", "--scope-tag", `repo/${path.basename(tmp).toLowerCase()}`,
      "--tags", "maven,jdk21", "--summary", "JDK21 跑 Maven 单测需加 --add-opens",
      "--conclusion", "在 pom.xml surefire argLine 添加 --add-opens java.base/java.lang=ALL-UNNAMED",
      "--boundary", "JDK 21 本地运行旧版 PowerMock 单测时", "--verify", "craft-verify 24/24 PASS", "--verified", "--json",
    ], tmp);
    assert.equal(goodCreate.status, 0);
    const createdId = JSON.parse(goodCreate.stdout).entry.id as string;

    // 2 consecutive fails demote to stale and stop injection
    runNode(CRAFT_CTX, ["feedback", "--root", tmp, "--global-dir", globalCtx, "--id", createdId, "--outcome", "fail"], tmp);
    const fb2 = runNode(CRAFT_CTX, ["feedback", "--root", tmp, "--global-dir", globalCtx, "--id", createdId, "--outcome", "fail"], tmp);
    assert.match(fb2.stdout, /STALE/);
    const searchAfter = runNode(CRAFT_CTX, ["search", "JDK21 Maven", "--root", tmp, "--global-dir", globalCtx], tmp);
    assert.equal(searchAfter.stdout.includes(createdId), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(globalCtx, { recursive: true, force: true });
    fs.rmSync(stateHome, { recursive: true, force: true, maxRetries: 5 });
  }
});
