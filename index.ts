import { randomUUID } from "node:crypto";
import { registerSessionResourceCleanup } from "@earendil-works/pi-ai";
import { IdleCacheExpiry } from "./expiry";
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
	type PendingCompaction = {
		instructions?: string;
		continueAfterCompaction: boolean;
		phase: "awaiting-settlement" | "compacting";
		owned?: boolean;
		// Idle requests never resume. The scheduler invalidates this guard on input,
		// model/tree changes, replacement, reload, or bare SDK disposal.
		expiry?: () => boolean;
	};
	type PendingResume = { id: string };
	let pendingCompaction: PendingCompaction | undefined;
	let pendingResume: PendingResume | undefined;
	let unregisterCleanup: (() => void) | undefined;
	const expiry = new IdleCacheExpiry(pi, () => !!(pendingCompaction || pendingResume), async (ctx, isCurrent) => {
		if (!isCurrent() || pendingCompaction || pendingResume || !ctx.isIdle() || ctx.hasPendingMessages()) return false;
		const request: PendingCompaction = { continueAfterCompaction: false, phase: "compacting", expiry: isCurrent };
		pendingCompaction = request;
		return runCompaction(request, ctx);
	});

	function resetLifecycle(): void {
		// Callback closures retain their request object. Clearing the reference
		// invalidates them without a separate generation counter.
		pendingCompaction = undefined;
		pendingResume = undefined;
	}

	function dispatchResume(message: string): void {
		const pending = { id: randomUUID() };
		pendingResume = pending;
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
			pendingResume = undefined;
			console.error(`[pi-compactor] failed to schedule resume: ${errorSummary(error)}`);
		}
	}

	async function runCompaction(request: PendingCompaction, ctx: ExtensionContext): Promise<boolean> {
		request.phase = "compacting";
		// ctx.compact is callback-based. Await its actual completion, not the
		// session_compact event (which fires before Pi clears compaction state).
		const error = await new Promise<Error | undefined>((resolve) => {
			try {
				ctx.compact({
					customInstructions: request.instructions,
					onComplete: () => resolve(undefined),
					onError: resolve,
				});
			} catch (error) {
				resolve(error instanceof Error ? error : new Error(String(error)));
			}
		});
		if (pendingCompaction !== request) return false;
		if (request.expiry) {
			pendingCompaction = undefined;
			// Let the companion's wrapper observe failure without logging provider
			// payloads or entering the tool's recovery/resume path.
			if (error) throw error;
			return true;
		}
		let message = RESUME_MESSAGE;
		if (error && !/^already compacted$/i.test(error.message.trim())) {
			console.error(`[pi-compactor] compaction failed: ${errorSummary(error)}`);
			if (error.name === "AbortError" || /cancelled/i.test(error.message)) {
				pendingCompaction = undefined;
				return false;
			}
			message = RESUME_AFTER_FAILURE_MESSAGE;
		}
		pendingCompaction = undefined;
		if (request.continueAfterCompaction) dispatchResume(message);
		return !error;
	}

	pi.on("before_agent_start", (event) => {
		if (event.messageType !== "custom" || event.message.customType !== RESUME_CUSTOM_TYPE) return;
		const resumeId = (event.message.details as { resumeId?: unknown } | undefined)?.resumeId;
		// Startup hooks run while busy; acknowledge by identity, not idle state.
		if (pendingResume && pendingResume.id === resumeId) pendingResume = undefined;
	});

	// ── Context usage awareness ──────────────────────────────────────────
	pi.on("context", (event, ctx) => {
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
		const idleRequest = pendingCompaction?.expiry;
		if (idleRequest && (!idleRequest() || ctx.hasPendingMessages())) {
			pendingCompaction = undefined;
			return { cancel: true };
		}
		if (!idleRequest) expiry.stop();
		// Claim only the first manual compaction event after ctx.compact starts.
		// A later manual event is a competing /compact request; cancel it rather
		// than letting two compactions mutate the session concurrently.
		if (event.reason === "manual" && pendingCompaction) {
			if (pendingCompaction.phase === "awaiting-settlement") {
				// A user /compact request won before the deferred tool request
				// started. Release the tool request so settlement cannot start a
				// second compaction while this one is summarizing.
				pendingCompaction = undefined;
			} else {
				if (pendingCompaction.owned) return { cancel: true };
				pendingCompaction.owned = true;
			}
		}
		// Pi owns automatic compaction and overflow recovery (including retries).
		// Release our request without adding another continuation. Let all handlers
		// observe it so behavior does not depend on extension registration order.
		if (event.reason === "threshold" || event.reason === "overflow") pendingCompaction = undefined;

		// The companion owns cached-only requests and must cancel on failure.
		// Never race it with configured-model or default-fallback summarization.
		if (idleRequest) return undefined;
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
						event.customInstructions,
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
	pi.on("session_compact", () => {
		resetThrottle();
		const request = pendingCompaction;
		// ctx.compact emits session_compact before its completion callback and while
		// Pi still rejects new prompts. The callback is the completion boundary for
		// our own request; a competing compaction has no such callback to wait for.
		if (request && !request.owned) {
			// A competing /compact or Pi compaction owns this saved result. Do not
			// emit the tool's recovery prompt for a compaction it did not start.
			pendingCompaction = undefined;
		}
	});
	pi.on("agent_settled", async (event, ctx) => {
		// A resume message clears this flag in before_agent_start. Anything still
		// pending here belongs to a delivery that never started, so clear it rather
		// than rejecting every later compact request.
		pendingResume = undefined;
		// A canceled run must not start deferred work. An already-started
		// ctx.compact owns its completion/error callback.
		if (event.aborted && pendingCompaction?.phase !== "compacting") {
			expiry.stop();
			resetLifecycle();
			return;
		}
		// Pi marks the run idle before awaiting agent_settled handlers, so compact's
		// abort/waitForIdle cannot deadlock here (unlike agent_before_settle).
		// Keep prompt() awaiting compaction; synchronous sendMessage below enters
		// Pi's deferred-settled queue, whose continuation is also awaited by Pi.
		if (pendingCompaction?.phase === "awaiting-settlement" && ctx.isIdle()) {
			await runCompaction(pendingCompaction, ctx);
		}
		if (!event.aborted && !pendingCompaction && !pendingResume) expiry.start(ctx);
	});
	pi.on("session_start", (_event, ctx) => {
		resetThrottle();
		resetLifecycle();
		expiry.reset();
		unregisterCleanup?.();
		const sessionId = ctx.sessionManager.getSessionId();
		unregisterCleanup = registerSessionResourceCleanup((id) => {
			if (id !== undefined && id !== sessionId) return;
			expiry.stop();
			resetLifecycle();
			unregisterCleanup?.();
			unregisterCleanup = undefined;
		});
		expiry.start(ctx);
	});
	// Invalidate expiry ownership without clearing an already-started request:
	// its guard cancels at session_before_compact if input arrives in Pi's abort await.
	pi.on("agent_start", () => expiry.stop());
	pi.on("input", () => { expiry.stop(); });
	pi.on("session_before_switch", () => { expiry.stop(); });
	pi.on("session_before_fork", () => { expiry.stop(); });
	pi.on("session_before_tree", () => { expiry.stop(); });
	pi.on("session_tree", () => {
		expiry.stop();
		resetThrottle();
		resetLifecycle();
	});
	pi.on("model_select", () => { expiry.stop(); resetThrottle(); });
	pi.on("session_shutdown", () => {
		expiry.stop();
		unregisterCleanup?.();
		unregisterCleanup = undefined;
		resetThrottle();
		resetLifecycle();
	});

	// ── Compact tool ─────────────────────────────────────────────────────
	pi.registerTool({
		name: "compact",
		label: "Compact",
		description: "Compact context and choose whether to continue the active user task afterward.",
		promptSnippet: "Compact context yourself at task boundaries",
		promptGuidelines: [
			"A [ctx] hint is informational, not a trigger. Finish the current edit, check, or bug-fix step before compacting; do not interrupt it merely to respond to a hint.",
			"Compact at a completed, verified task or phase boundary. The overall user request may still have unfinished authorized work; preserve its goal, next action, and blockers. A checkpoint is not completion of the user request.",
			"Set continueAfterCompaction=true to continue unfinished authorized work, including pending checks or authorized delivery, or give a still-needed final response. A recap or handoff alone does not complete unfinished work. Set false only when no follow-up turn should occur.",
			"No user permission needed; this is your context management tool.",
			"Include instructions for what to preserve: current task, changed files, decisions, blockers, and next command.",
			"After compacting, re-read active files before continuing.",
		],
		parameters: Type.Object({
			instructions: Type.Optional(
				Type.String({
					description:
						"What to preserve in the summary (e.g., 'current task, changed files, decisions, blockers, next command')",
				}),
			),
			continueAfterCompaction: Type.Boolean({
				description: "True resumes the active task from its next unfinished step, not just a recap; also use true for a still-needed final response. False starts no follow-up turn.",
			}),
		}),
		executionMode: "sequential",
		async execute(_toolCallId, params) {
			if (pendingCompaction || pendingResume) {
				// Reject before accepting another request so the failed call cannot
				// queue a second compaction.
				throw new Error("Compaction is already in progress.");
			}

			pendingCompaction = {
				instructions: params.continueAfterCompaction
					? [params.instructions, CONTINUATION_CONTEXT].filter(Boolean).join("\n\n")
					: params.instructions,
				continueAfterCompaction: params.continueAfterCompaction,
				phase: "awaiting-settlement",
			};

			return {
				content: [{
					type: "text",
					text: params.continueAfterCompaction
						? "Compaction scheduled; unfinished work will resume after it finishes."
						: "Compaction scheduled; no follow-up turn will be started.",
				}],
				details: {},
				terminate: true,
			};
		},
	});
}
