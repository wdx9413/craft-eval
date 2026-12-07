/**
 * Egress redaction is a policy injected by the Host, not a capability the
 * evaluator implements. `craft-eval` owns the destination check and the
 * schema/secret-key walk; the Host owns the text redaction rules.
 */
export interface RedactionPort {
  /** Redact one scalar string. Must never throw on ordinary bounded input. */
  text(value: string): string;
}

export type RedactionPortFactory = () => RedactionPort;

/** Default is identity only: a generic evaluator must not hardcode Craft rules. */
export const IDENTITY_REDACTION: RedactionPort = { text: (value) => value };

let currentFactory: RedactionPortFactory = () => IDENTITY_REDACTION;

/** Host/CLI composition root installs its policy once before evaluation starts. */
export function setRedactionPort(factory: RedactionPortFactory): void {
  currentFactory = factory;
}

export function redactionPort(): RedactionPort { return currentFactory(); }
