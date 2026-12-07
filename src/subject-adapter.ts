/**
 * The seam between the generic evaluator and a subject under test.
 *
 * A subject adapter is supplied by the composition root (for example the Craft
 * conformance pack). The evaluator only learns the contract through this port;
 * it never imports a capability implementation.
 */
export interface SubjectAdapter<Subject = unknown> {
  /** Stable subject identity for reports and receipts. */
  readonly name: string;
  /** Open or attach to a subject; returns a handle used by observations. */
  open(): Promise<Subject>;
  /** Close any resources owned by the adapter. */
  close(handle: Subject): Promise<void>;
  /** Return true when this adapter can observe a verdict for the case. */
  supports(caseId: string): boolean;
  /** Grade one case from bytes and return a deterministic verdict body. */
  observe(handle: Subject, caseId: string, input: Readonly<Record<string, unknown>>): Promise<Record<string, unknown>>;
}
