#!/usr/bin/env node
/**
 * Web-research gate over the production scenario runner.
 *
 * The gate measures production code (dist/src/scenario.js), not the test files
 * themselves, and holds lines, functions and branches to 100%. The scenario
 * suites, the validation fixtures and the runtime-branch fixtures together
 * reach that ceiling; a validator that loses a branch fails the gate.
 */
import { spawnSync } from "node:child_process";

const tests = [
  "dist/tests/craft-web-research-fixtures.test.js",
  "dist/tests/craft-install-demo.test.js",
  "dist/tests/craft-local-markdown-scenario.test.js",
  "dist/tests/extensions.test.js",
  "dist/tests/scenario-validation.test.js",
  "dist/tests/scenario-runtime-branches.test.js",
];
const args = [
  "--test", "--experimental-test-coverage",
  "--test-coverage-lines=100", "--test-coverage-functions=100", "--test-coverage-branches=100",
  "--test-coverage-include=dist/src/scenario.js", ...tests,
];
const result = spawnSync(process.execPath, args, { stdio: "inherit" });
process.exitCode = result.error ? 1 : (result.status ?? 1);
