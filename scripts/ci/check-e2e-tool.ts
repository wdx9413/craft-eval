/** Preflight for the cross-repository e2e tool. A missing tool is a hard failure, not a skip. */
import { existsSync } from "node:fs";
import { resolve } from "node:path";

const tool = resolve(import.meta.dirname, "..", "..", "..", ".tools", "verify-craft-coverage.mjs");
if (!existsSync(tool)) {
  console.error(`e2e tool is missing: ${tool}\nThis repository's test:e2e requires the parent workspace .tools/ checkout.`);
  process.exitCode = 1;
} else {
  console.log(`e2e tool present: ${tool}`);
}
