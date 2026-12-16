import { sanitizeModelEgressRequest as sanitizeShared, type EgressProviderBinding, type EgressRequestBinding } from 'craft-common-base/model-compat';
import { redactionPort } from './redaction-port.js';

export type { EgressProviderBinding, EgressRequestBinding };

/**
 * Final content and destination check used immediately before a transport sends
 * bytes. The scrubbing algorithm is shared with the Craft runtime; this wrapper
 * supplies the Host-injected redaction policy as the redaction port.
 */
export function sanitizeModelEgressRequest<T extends EgressRequestBinding>(spec: EgressProviderBinding, request: T): T {
  const port = redactionPort();
  return sanitizeShared(spec, request, { text: (value: string) => port.text(value) });
}
