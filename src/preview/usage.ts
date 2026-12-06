// Per-run AI usage reported by a provider (Claude Agent SDK or the Gemini CLI):
// model id, token counts, and dollar cost. Nulls mean "not reported".
export type ClaudeUsage = {
  model: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  /** Part of inputTokens served from the prompt cache (Claude; Gemini when reported). */
  cacheReadTokens?: number | null;
  costUsd: number | null;
};

/**
 * Combines per-run AI usage across the initial run + repair runs. Tokens are
 * per-run and add up. costUsd differs by provider: Claude reports the
 * CUMULATIVE conversation total per run (a resumed run's total includes every
 * prior run), so latest wins; Gemini reports PER-RUN cost, so repair runs are
 * summed. `sumCost` picks the mode.
 */
export const addUsage = (
  a: ClaudeUsage,
  b: ClaudeUsage,
  sumCost = false
): ClaudeUsage => ({
  model: b.model ?? a.model,
  inputTokens:
    a.inputTokens === null && b.inputTokens === null
      ? null
      : (a.inputTokens ?? 0) + (b.inputTokens ?? 0),
  outputTokens:
    a.outputTokens === null && b.outputTokens === null
      ? null
      : (a.outputTokens ?? 0) + (b.outputTokens ?? 0),
  cacheReadTokens:
    (a.cacheReadTokens ?? null) === null && (b.cacheReadTokens ?? null) === null
      ? null
      : (a.cacheReadTokens ?? 0) + (b.cacheReadTokens ?? 0),
  costUsd: sumCost
    ? a.costUsd === null && b.costUsd === null
      ? null
      : (a.costUsd ?? 0) + (b.costUsd ?? 0)
    : (b.costUsd ?? a.costUsd),
});

/**
 * Converts a run's reported cost into the per-message cost to store, plus the
 * new cumulative total to persist on the session. Claude's total_cost_usd is
 * CUMULATIVE for the resumed conversation, so the per-message cost is the delta
 * against the session's last-seen total when the run resumed that
 * conversation; a run that started fresh (`resumed` false, or a total that
 * dropped below the baseline) reports the message's whole cost. Gemini's cost
 * is already per-message, so it is stored as-is and simply added to the
 * running session total.
 */
export const resolveMessageCost = (
  runCost: number,
  prevSessionTotal: number,
  costIsCumulative: boolean,
  // Whether the run actually continued the conversation the session total
  // belongs to. A fresh conversation (first message, reset, stale-resume
  // retry, transcript missing) reports its own cost as the cumulative total,
  // so the delta against the old baseline would under-count it. 2026-12-06:
  // a $0.073 message was stored as $0.0188 this way.
  resumed = true
): { messageCost: number; newSessionTotal: number } => {
  if (costIsCumulative) {
    if (!resumed) return { messageCost: runCost, newSessionTotal: runCost };
    const messageCost =
      runCost >= prevSessionTotal ? runCost - prevSessionTotal : runCost;
    return { messageCost, newSessionTotal: runCost };
  }
  return {
    messageCost: runCost,
    newSessionTotal: prevSessionTotal + runCost,
  };
};
