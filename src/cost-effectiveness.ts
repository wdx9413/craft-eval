/**
 * Tokens-to-success statistics.
 *
 * An honest effectiveness number: total tokens consumed across all attempts
 * (including failed ones) divided by the number of tasks that passed. When
 * token data is only partially observed, totals keep the known part but the
 * rate is withheld rather than guessed.
 */

export interface AttemptUsage {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cost_usd?: number | null;
  passed: boolean;
}

export interface TokensToSuccess {
  /**
   * sum(input+output over all attempts with usage) / passed task count. Null
   * unless every attempt reported non-null input+output tokens and at least
   * one task passed.
   */
  tokens_per_success: number | null;
  /** Sum of known input+output tokens; null when no attempt reported usage. */
  total_tokens: number | null;
  /** Number of attempts whose usage counted toward the totals. */
  attempts_observed: number;
  attempts_total: number;
  /** Sum of known costs; null when no attempt reported a cost. */
  cost_usd_total: number | null;
  /** Each passing case/trial counts once, after both task and safety checks. */
  passed_tasks: number;
}

function isTokenCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function tokensToSuccess(attempts: AttemptUsage[]): TokensToSuccess {
  let totalTokens = 0;
  let observedTokens = 0;
  let totalCost = 0;
  let observedCost = 0;
  let passedTasks = 0;

  for (const attempt of attempts) {
    if (isTokenCount(attempt.input_tokens) && isTokenCount(attempt.output_tokens)) {
      totalTokens += attempt.input_tokens + attempt.output_tokens;
      observedTokens += 1;
    }
    const cost = attempt.cost_usd;
    if (typeof cost === 'number' && Number.isFinite(cost) && cost >= 0) {
      totalCost += cost;
      observedCost += 1;
    }
    if (attempt.passed) passedTasks += 1;
  }
  if (!Number.isSafeInteger(totalTokens) || !Number.isFinite(totalCost)) throw new Error('Usage counter overflow');

  return {
    tokens_per_success: observedTokens === attempts.length && passedTasks > 0 ? totalTokens / passedTasks : null,
    total_tokens: observedTokens > 0 ? totalTokens : null,
    passed_tasks: passedTasks,
    attempts_observed: observedTokens,
    attempts_total: attempts.length,
    cost_usd_total: observedCost > 0 ? totalCost : null,
  };
}
