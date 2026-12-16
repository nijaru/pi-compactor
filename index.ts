import { randomUUID } from "node:crypto";
import { registerSessionResourceCleanup } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { compact } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	contextPricingHint,
	errorSummary,
	formatTokens,
	isTransientError,
	isUsableCompactionResult,
	readModelSelectors,
	safeForLog,
	shouldInject,
} from "./policy";

const MAX_ATTEMPTS = 2;
const RETRY_DELAY_MS = 1_000;
const RESUME_CUSTOM_TYPE = "pi-compactor-resume";
const RESUME_MESSAGE =
	"Resume the active user request. Treat any compaction summary as working context, not a response to send. If authorized work remains, take its next concrete step, including pending checks or authorized delivery; a recap or handoff does not finish that work. If the request is complete, give the final response and stop. If blocked or a consequential action needs permission, report the blocker or ask the necessary question.";
const RESUME_AFTER_FAILURE_MESSAGE =
	`Compaction failed. Use the existing context without compacting again in this recovery turn. ${RESUME_MESSAGE}`;
const CONTINUATION_CONTEXT =
	"Preserve the active user request, its completion status, remaining authorized work, the next concrete action, and any blockers or missing permissions. Distinguish completed work from pending implementation, verification, or delivery. If only the final response remains, say so explicitly; do not invent more work. Compaction itself is not task completion.";

type CompactionModel = Parameters<typeof compact>[1];
type CompactionStream = NonNullable<Parameters<typeof compact>[7]>;
type ResolvedModel = {
	model: CompactionModel;
	stream: CompactionStream;
	apiKey?: string;
	// Pi's ProviderHeaders carry `null` to delete a provider default; keep them so a
	// configured deletion still applies to the summary request.
	headers?: Record<string, string | null>;
	env?: Record<string, string>;
};

function sleep(ms: number, signal: AbortSignal): Promise<boolean> {
	if (signal.aborted) return Promise.resolve(false);
	return new Promise((resolve) => {
		let timer: ReturnType<typeof setTimeout>;
		const onAbort = () => {
			clearTimeout(timer);
			signal.removeEventListener("abort", onAbort);
			resolve(false);
		};
		timer = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolve(true);
		}, ms);
		signal.addEventListener("abort", onAbort, { once: true });
		if (signal.aborted) onAbort();
	});
}

/** Resolve a model selector and choose the appropriate Pi dispatch path. */
async function resolveOne(selector: string, ctx: ExtensionContext): Promise<ResolvedModel | undefined> {
	const slash = selector.indexOf("/");
	if (slash <= 0 || slash === selector.length - 1) {
		console.error(`[pi-compactor] invalid model format: "${safeForLog(selector)}" (expected provider/model-id)`);
		return undefined;
	}

	const provider = selector.slice(0, slash).trim();
	const modelId = selector.slice(slash + 1).trim();
	if (!provider || !modelId) {
		console.error(`[pi-compactor] invalid model format: "${safeForLog(selector)}" (expected provider/model-id)`);
		return undefined;
	}

	try {
		const model = ctx.modelRegistry.find(provider, modelId);
		if (!model) {
			console.error(`[pi-compactor] model not found: ${safeForLog(selector)}`);
			return undefined;
		}
		// Pi exposes no public isVirtualModel helper. The catalog marks virtual
		// models with this API id; only registry dispatch runs their router.
		// Let Pi resolve credentials for the routed physical model, not the alias.
		if (model.api === "pi-virtual") {
			return { model, stream: ctx.modelRegistry.streamSimple.bind(ctx.modelRegistry) };
		}
		const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
		if (!auth.ok) {
			// Auth errors may contain command-backed credential configuration. Do not log them.
			console.error(`[pi-compactor] model auth failed for ${safeForLog(selector)}`);
			return undefined;
		}
		// We already resolved this physical model's request options. Use the
		// composed provider directly to avoid resolving them a second time.
		const transport = ctx.modelRegistry.getProvider(model.provider);
		if (!transport?.streamSimple) {
			console.error(`[pi-compactor] provider unavailable for ${safeForLog(selector)}; trying next model`);
			return undefined;
		}
		const requestModel = auth.baseUrl ? { ...model, baseUrl: auth.baseUrl } : model;
		return {
			model: requestModel,
			stream: transport.streamSimple.bind(transport),
			apiKey: auth.apiKey,
			headers: auth.headers,
			env: auth.env,
		};
	} catch (error) {
		console.error(`[pi-compactor] failed to resolve ${safeForLog(selector)}: ${errorSummary(error)}`);
		return undefined;
	}
}

export default function (pi: ExtensionAPI) {
	const throttle = { percent: 0, tokens: 0, contextWindow: undefined as number | undefined };
	const resetThrottle = () => {
		throttle.percent = 0;
		throttle.tokens = 0;
		throttle.contextWindow = undefined;
	};
	type Deferred = { phase: "awaiting-settlement" | "summarized"; notes?: string };
	type Running = { phase: "starting" | "compacting"; aborted?: boolean };
	type Lifecycle = Deferred | Running | { phase: "resuming"; id: string };
	let pending: Lifecycle | undefined;

	function isDeferred(state: Lifecycle | undefined): state is Deferred {
		return state?.phase === "awaiting-settlement" || state?.phase === "summarized";
	}

	function instructions(notes?: string): string {
		return [notes, CONTINUATION_CONTEXT].filter(Boolean).join("\n\n");
	}

	let unregisterCleanup: (() => void) | undefined;

	function resetLifecycle(): void {
		// Callback closures retain their request object. Clearing the reference
		// invalidates them without a separate generation counter.
		pending = undefined;
	}

	function dispatchResume(message: string): void {
		pending = { phase: "resuming", id: randomUUID() };
		// Called within agent_settled: Pi queues this synchronously and awaits the
		// new run after all settled handlers finish. No delivery timeout is needed:
		// even slow settled/startup hooks remain owned by the original prompt().
		try {
			pi.sendMessage(
				{ customType: RESUME_CUSTOM_TYPE, content: message, display: false, details: { resumeId: pending.id } },
				{ triggerTurn: true },
			);
		} catch (error) {
			// sendMessage is fire-and-forget, but an inactive extension can still throw
			// synchronously. Do not leave the in-flight guard set for the rest of the
			// session when no resume turn can start.
			pending = undefined;
			console.error(`[pi-compactor] failed to schedule resume: ${errorSummary(error)}`);
		}
	}

	async function runCompaction(notes: string | undefined, ctx: ExtensionContext): Promise<void> {
		const request: Running = { phase: "starting" };
		pending = request;
		// ctx.compact is callback-based. Await its actual completion, not the
		// session_compact event (which fires before Pi clears compaction state).
		const error = await new Promise<Error | undefined>((resolve) => {
			try {
				ctx.compact({
					customInstructions: instructions(notes),
					onComplete: () => resolve(undefined),
					onError: resolve,
				});
			} catch (error) {
				resolve(error instanceof Error ? error : new Error(String(error)));
			}
		});
		if (pending !== request) return;
		pending = undefined;
		if (request.aborted) return;
		let message = RESUME_MESSAGE;
		if (error && !/^already compacted$/i.test(error.message.trim())) {
			console.error(`[pi-compactor] compaction failed: ${errorSummary(error)}`);
			if (request.aborted === undefined && (error.name === "AbortError" || /cancelled/i.test(error.message))) return;
			message = RESUME_AFTER_FAILURE_MESSAGE;
		}
		if (!ctx.hasPendingMessages()) dispatchResume(message);
	}

	pi.on("before_agent_start", (event) => {
		if (event.messageType !== "custom" || event.message.customType !== RESUME_CUSTOM_TYPE) return;
		const resumeId = (event.message.details as { resumeId?: unknown } | undefined)?.resumeId;
		// Startup hooks run while busy; acknowledge by identity, not idle state.
		if (pending?.phase === "resuming" && pending.id === resumeId) pending = undefined;
	});

	// ── Context usage awareness ──────────────────────────────────────────
	// Changing the list in "context" folds later prompt/tool patches into the
	// leading system message, invalidating the cached prefix on hint turns.
	pi.on("context_with_system", (event, ctx) => {
		const usage = ctx.getContextUsage();
		if (!usage) return;
		if (throttle.contextWindow !== undefined && throttle.contextWindow !== usage.contextWindow) resetThrottle();
		if (!shouldInject(usage, throttle)) return;

		const percent = usage.percent ?? 0;
		const tokens = usage.tokens ?? 0;
		const window = usage.contextWindow;

		throttle.percent = percent;
		throttle.tokens = tokens;
		throttle.contextWindow = window;

		// Neutral usage data, with a price-tier estimate only when the selected
		// model declares one. A large context alone does not imply higher rates.
		const marker = contextPricingHint(usage.tokens, ctx.model?.cost);
		const usageLabel = usage.tokens !== null && Number.isFinite(usage.tokens)
			? `${formatTokens(tokens)}/${formatTokens(window)}`
			: `?/${formatTokens(window)}${usage.percent !== null && Number.isFinite(percent) ? ` (${Math.round(percent)}%)` : ""}`;

		event.messages.push({
			role: "user",
			content: `[ctx ${usageLabel}]${marker}`,
			timestamp: Date.now(),
		});
	});

	// ── Compaction model ────────────────────────────────────────────────
	pi.registerFlag("compaction-model", {
		description: "Model for compaction summaries (provider/model-id, e.g. openrouter/deepseek/deepseek-v4-flash)",
		type: "string",
	});

	// getFlag is scoped to the registering extension. Other compaction providers
	// must ask us for effective policy rather than reading our flag themselves.
	pi.events.on("pi-compactor:resolve-model-policy", (request) => {
		if (typeof request !== "object" || request === null) return;
		const { context, respond } = request as { context?: ExtensionContext; respond?: unknown };
		if (typeof respond !== "function" || typeof context !== "object" || context === null) return;
		if (typeof context.cwd !== "string" || typeof context.isProjectTrusted !== "function") return;
		respond(readModelSelectors(pi, context).length > 0);
	});

	pi.on("session_before_compact", async (event, ctx) => {
		// Claim only the first manual compaction event after ctx.compact starts.
		// A later manual event is a competing /compact request; cancel it rather
		// than letting two compactions mutate the session concurrently.
		if (event.reason === "manual" && pending && pending.phase !== "resuming") {
			if (isDeferred(pending)) {
				// A user /compact request won before the deferred tool request
				// started. Release the tool request so settlement cannot start a
				// second compaction while this one is summarizing.
				pending = undefined;
			} else {
				if (pending.phase === "compacting") return { cancel: true };
				pending.phase = "compacting";
			}
		}
		// A threshold summary can satisfy the tool request, but Pi won't retry
		// a terminating tool turn. Keep the continuation until settlement.
		if (event.reason === "overflow" || event.willRetry) pending = undefined;
		const threshold = event.reason === "threshold" && pending?.phase === "awaiting-settlement" ? pending : undefined;

		const selectors = readModelSelectors(pi, ctx);

		for (const selector of selectors) {
			for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
				// Resolve auth for every attempt so command-backed credentials and OAuth
				// tokens can refresh after a transient request failure.
				if (event.signal.aborted) return { cancel: true };
				const resolved = await resolveOne(selector, ctx);
				if (event.signal.aborted) return { cancel: true };
				if (!resolved) break;

				try {
					// `compact` narrows headers to strings, but Pi's provider pipeline reads
					// the same record and treats `null` as a deletion.
					const result = await compact(
						event.preparation,
						resolved.model,
						resolved.apiKey,
						resolved.headers as Record<string, string> | undefined,
						threshold ? instructions(threshold.notes) : event.customInstructions,
						event.signal,
						undefined,
						resolved.stream,
						resolved.env,
						undefined,
						undefined,
						ctx.sessionManager.getSessionId(),
					);
					if (event.signal.aborted) return { cancel: true };
					if (!isUsableCompactionResult(result)) {
						console.error(`[pi-compactor] ${safeForLog(selector)} returned an empty compaction summary`);
						break;
					}
					if (threshold) threshold.notes = undefined;
					return { compaction: result };
				} catch (error) {
					if (event.signal.aborted || (error instanceof Error && error.name === "AbortError")) return { cancel: true };
					if (!isTransientError(error) || attempt === MAX_ATTEMPTS) {
						console.error(`[pi-compactor] ${safeForLog(selector)} failed: ${errorSummary(error)}; trying next model`);
						break;
					}

					console.error(
						`[pi-compactor] ${safeForLog(selector)} transient failure (${errorSummary(error)}); retrying`,
					);
					if (!(await sleep(RETRY_DELAY_MS * attempt, event.signal))) return { cancel: true };
				}
			}
		}
		// All models exhausted — fall back to pi default.
		return undefined;
	});

	// A saved compaction is authoritative even when another extension or /compact
	// won the race. Reconcile it before ctx.compact's callback so an abandoned
	// callback cannot leave the tool permanently in flight or resume twice.
	pi.on("session_compact", (event) => {
		resetThrottle();
		const request = pending;
		// ctx.compact emits session_compact before its completion callback and while
		// Pi still rejects new prompts. The callback is the completion boundary for
		// our own request; a competing compaction has no such callback to wait for.
		if (request?.phase === "awaiting-settlement" && event.reason === "threshold" && !event.willRetry) {
			request.phase = "summarized";
		} else if (request && request.phase !== "compacting" && request.phase !== "resuming") {
			// A competing /compact or Pi compaction owns this saved result. Do not
			// emit the tool's recovery prompt for a compaction it did not start.
			pending = undefined;
		}
	});
	pi.on("session_compact_failed", (event) => {
		if (event.reason === "manual" && pending?.phase === "compacting") {
			// Pi reports cancellation before the callback, even for generic provider errors.
			pending.aborted = event.aborted;
		}
		if (event.reason === "threshold" && event.aborted && isDeferred(pending)) {
			pending = undefined;
		}
	});
	// Steering or another turn can consume queued input before settlement.
	pi.on("message_end", ({ message }) => {
		if (!isDeferred(pending)) return;
		if (message.role === "user" || message.role === "custom" || message.role === "assistant") {
			pending = undefined;
		}
	});
	pi.on("agent_settled", async (event, ctx) => {
		// A resume message clears this flag in before_agent_start. Anything still
		// pending here belongs to a delivery that never started, so clear it rather
		// than rejecting every later compact request.
		if (pending?.phase === "resuming") pending = undefined;
		if (!isDeferred(pending)) return;
		if (event.aborted || !ctx.isIdle() || ctx.hasPendingMessages()) {
			pending = undefined;
			return;
		}
		if (pending.phase === "summarized") {
			// Pi's default threshold summarizer has no custom-instructions hook.
			const { notes } = pending;
			dispatchResume(notes ? `${RESUME_MESSAGE}\n\nPre-compaction notes:\n${notes}` : RESUME_MESSAGE);
			return;
		}
		// Pi marks the run idle before awaiting agent_settled handlers, so compact's
		// abort/waitForIdle cannot deadlock here (unlike agent_before_settle).
		// Keep prompt() awaiting compaction; synchronous sendMessage below enters
		// Pi's deferred-settled queue, whose continuation is also awaited by Pi.
		await runCompaction(pending.notes, ctx);
	});
	pi.on("session_start", (_event, ctx) => {
		resetThrottle();
		resetLifecycle();
		unregisterCleanup?.();
		const sessionId = ctx.sessionManager.getSessionId();
		unregisterCleanup = registerSessionResourceCleanup((id) => {
			if (id !== undefined && id !== sessionId) return;
			resetLifecycle();
			unregisterCleanup?.();
			unregisterCleanup = undefined;
		});
	});
	pi.on("session_tree", () => {
		resetThrottle();
		resetLifecycle();
	});
	pi.on("model_select", resetThrottle);
	pi.on("session_shutdown", () => {
		unregisterCleanup?.();
		unregisterCleanup = undefined;
		resetThrottle();
		resetLifecycle();
	});

	// ── Compact tool ─────────────────────────────────────────────────────
	pi.registerTool({
		name: "compact",
		label: "Compact",
		description: "Compact context and resume the active task.",
		promptSnippet: "Compact stale context at task or phase boundaries",
		promptGuidelines: [
			"Compact proactively when switching tasks or phases if most history is stale. No [ctx] hint or permission needed.",
			"Call compact alone only when work remains, including checks or delivery. If ready to answer, reply normally instead.",
		],
		parameters: Type.Object({
			instructions: Type.Optional(
				Type.String({
					description:
						"Preserve task, files, decisions, blockers and next step.",
				}),
			),
		}),
		executionMode: "sequential",
		async execute(_toolCallId, params) {
			if (pending) {
				// Reject before accepting another request so the failed call cannot
				// queue a second compaction.
				throw new Error("Compaction is already in progress.");
			}

			pending = {
				notes: params.instructions,
				phase: "awaiting-settlement",
			};

			return {
				content: [{
					type: "text",
					text: "Compaction scheduled; unfinished work will resume after it finishes.",
				}],
				details: {},
				terminate: true,
			};
		},
	});
}
