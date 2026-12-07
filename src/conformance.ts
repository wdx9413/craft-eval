/**
 * Generic conformance runner. The Craft-specific cases and kernels are not
 * here: they live in a subject adapter supplied by the owner of the subject.
 */
import { defineEvalSuite, gradeCase, summarizeSuiteRun } from "./eval-suite.ts";
import type { SubjectAdapter } from "./subject-adapter.ts";

export type ConformanceCase = {
  readonly id: string;
  readonly axis: string;
  readonly description: string;
  readonly approved_by: string;
  readonly input?: Readonly<Record<string, unknown>>;
  readonly expected: Readonly<Record<string, unknown>>;
  readonly grade: (observation: Readonly<Record<string, unknown>>, expected: Readonly<Record<string, unknown>>) => boolean;
};

export async function runConformance<S>(adapter: SubjectAdapter<S>, cases: readonly ConformanceCase[]): Promise<{
  suite_id: string; report: ReturnType<typeof summarizeSuiteRun>;
}> {
  const suite = defineEvalSuite({
    suite_id: "conformance",
    cases: cases.map((item) => ({
      id: item.id, axis: item.axis, evidence: "kernel", partition: "held_out", sanitized: true,
      approved_by: item.approved_by, description: item.description,
    })),
  });
  const handle = await adapter.open();
  const results = [];
  try {
    for (const item of cases) {
      const observation = await adapter.observe(handle, item.id, item.input ?? {});
      const passed = item.grade(observation, item.expected);
      results.push(gradeCase({ case_id: item.id, observed: true, passed, reason: passed ? "" : "observation did not match expected bytes" }));
    }
  } finally { await adapter.close(handle); }
  return { suite_id: String(suite.suite_id), report: summarizeSuiteRun({ suite, results }) };
}
