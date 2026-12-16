// ── Context hint thresholds ─────────────────────────────────────────────
// Give early notice at half the window, capped at 128k. This is not a model
// quality or price tier.
function firstHintTokens(window: number): number {
	return Math.min(window * 0.5, 128_000);
}

export function hintPercent(window: number): number {
	if (!Number.isFinite(window) || window <= 0) return 50;
	return Math.max(1, Math.round((firstHintTokens(window) / window) * 100));
}

export function formatTokens(n: number): string {
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}m`;
	if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
	return String(n);
}

/** Context usage estimates can flag a declared tier, never invent one. */
export function contextPricingHint(tokens: number | null, cost: { tiers?: readonly { inputTokensAbove: number }[] } | undefined): string {
	if (tokens === null) return "";
	let threshold: number | undefined;
	for (const tier of cost?.tiers ?? []) if (tokens > tier.inputTokensAbove) threshold = tier.inputTokensAbove;
	return threshold === undefined ? "" : ` [est. pricing tier >${formatTokens(threshold)}]`;
}

export interface ContextUsageLike {
	tokens: number | null;
	percent: number | null;
	contextWindow: number;
}

/**
 * Use the token count when available, otherwise fall back to the percentage.
 * Throttle: skip when both deltas are below their thresholds.
 *
 * 128k → first at 64k (50%), then ~72k, 80k… (percent delta ~6k dominates)
 * 1m   → first at 128k (13%), then ~153k, 178k… (token delta ~25k dominates)
 */
export function shouldInject(
	usage: ContextUsageLike,
	last: { percent: number; tokens: number },
): boolean {
	const percent = usage.percent ?? 0;
	const tokens = usage.tokens ?? 0;
	const window = usage.contextWindow;
	if (!Number.isFinite(window) || window <= 0) return false;

	const minimumTokens = firstHintTokens(window);
	const tokensKnown = usage.tokens !== null && Number.isFinite(tokens);
	const percentKnown = usage.percent !== null && Number.isFinite(percent);
	const reachedThreshold = tokensKnown
		? tokens >= minimumTokens
		: percentKnown && percent >= hintPercent(window);

	if (!reachedThreshold) return false;
	// The first eligible hint must not be blocked by the later token-delta throttle.
	if (last.tokens === 0 && last.percent === 0) return true;

	// A model switch, tree navigation, or an unannounced context reset can lower
	// usage without emitting one of the session events that normally resets state.
	const usageRegressed =
		(usage.tokens !== null && tokens < last.tokens) ||
		(usage.percent !== null && percent < last.percent);
	if (usageRegressed) return true;

	const percentDelta = 5;
	const tokenDelta = Math.max(10_000, Math.round(Math.max(0, window) * 0.025));
	return percent - last.percent >= percentDelta || tokens - last.tokens >= tokenDelta;
}

function safeForLog(value: string): string {
	return value
		.replace(/[\u0000-\u001f\u007f-\u009f]/g, "?")
		.replace(/(authorization|api[-_ ]?key|token|secret|password)(?:\s+\w+){0,3}\s*[:=]\s*(?:bearer\s+)?\S+/gi, "$1=[redacted]")
		.replace(/([?&](?:api[-_ ]?key|key|token|secret|password)=)[^&\s]+/gi, "$1[redacted]")
		.replace(/bearer\s+\S+/gi, "Bearer [redacted]")
		.replace(/\b(?:sk|rk|xai)-[A-Za-z0-9_-]{8,}\b/gi, "[redacted]")
		.replace(/\bAIza[A-Za-z0-9_-]{20,}\b/g, "[redacted]")
		.slice(0, 160);
}

function errorStatus(error: unknown): number | undefined {
	if (typeof error !== "object" || error === null) return undefined;
	for (const key of ["status", "statusCode"]) {
		const value = (error as Record<string, unknown>)[key];
		if (typeof value === "number") return value;
	}
	return undefined;
}

export function errorSummary(error: unknown): string {
	const status = errorStatus(error);
	if (status !== undefined) return `HTTP ${status}`;
	if (error instanceof Error) return safeForLog(error.message || error.name || "provider error");
	return safeForLog(String(error));
}