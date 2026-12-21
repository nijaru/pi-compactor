import { randomUUID } from "node:crypto";
import { registerSessionResourceCleanup } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	contextPricingHint,
	errorSummary,
	formatTokens,
	shouldInject,
} from "./policy";

const RESUME_CUSTOM_TYPE = "pi-compactor-resume";
const RESUME_MESSAGE =
	"Resume the active user request. Treat any compaction summary as working context, not a response to send. If authorized work remains, take its next concrete step, including pending checks or authorized delivery; a recap or handoff does not finish that work. If the request is complete, give the final response and stop. If blocked or a consequential action needs permission, report the blocker or ask the necessary question.";
const RESUME_AFTER_FAILURE_MESSAGE =
	`Compaction failed. Use the existing context without compacting again in this recovery turn. ${RESUME_MESSAGE}`;
const CONTINUATION_CONTEXT =
	"Preserve the active user request, its completion status, remaining authorized work, the next concrete action, and any blockers or missing permissions. Distinguish completed work from pending implementation, verification, or delivery. If only the final response remains, say so explicitly; do not invent more work. Compaction itself is not task completion.";

export default function (pi: ExtensionAPI) {
	const throttle = { percent: 0, tokens: 0, contextWindow: undefined as number | undefined };
	const resetThrottle = () => {
		throttle.percent = 0;
		throttle.tokens = 0;
		throttle.contextWindow = undefined;
	};
	type Deferred = { failedSummary?: AbortSignal; phase: "awaiting-settlement" | "summarized"; notes?: string };
	type Running = { failedSummary?: AbortSignal; phase: "starting" | "compacting"; aborted?: boolean };
	type Lifecycle = Deferred | Running | { phase: "resuming"; id: string; recovering: boolean };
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
		pending = { phase: "resuming", id: randomUUID(), recovering: message === RESUME_AFTER_FAILURE_MESSAGE };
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
		if (request.failedSummary) {
			if (!request.failedSummary.aborted && !ctx.hasPendingMessages()) dispatchResume(RESUME_AFTER_FAILURE_MESSAGE);
			return;
		}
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

	pi.on("session_before_compact", (event) => {
		// Pi checks the same over-threshold turn again before before_agent_start.
		// Suppress that preflight only, never overflow or a later turn.
		if (pending?.phase === "resuming" && pending.recovering && event.reason === "threshold" && !event.willRetry) {
			pending.recovering = false;
			return { cancel: true };
		}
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
		if (event.reason === "threshold" && event.aborted && isDeferred(pending) && !pending.failedSummary) {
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
		if (pending.failedSummary) {
			const { failedSummary } = pending;
			pending = undefined;
			if (!failedSummary.aborted) dispatchResume(RESUME_AFTER_FAILURE_MESSAGE);
			return;
		}
		if (pending.phase === "summarized") {
			// Threshold compaction doesn't receive the tool's preservation notes.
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
		// Pi collapses extension vetoes and user cancellation into "aborted".
		// The provider may veto before our before-compact hook even runs.
		const unsubscribe = pi.events.on("pi-provider-compaction:summary-failed", data => {
			if (!pending || pending.phase === "resuming" || !data || typeof data !== "object") return;
			const failure = data as { sessionId?: string; reason?: string; willRetry?: boolean; signal?: AbortSignal };
			if (failure.sessionId !== sessionId || !(failure.signal instanceof AbortSignal)) return;
			if (failure.willRetry || failure.reason !== (isDeferred(pending) ? "threshold" : "manual")) return;
			pending.failedSummary = failure.signal;
		});
		const removeCleanup = registerSessionResourceCleanup((id) => {
			if (id !== undefined && id !== sessionId) return;
			resetLifecycle();
			unregisterCleanup?.();
			unregisterCleanup = undefined;
		});
		unregisterCleanup = () => { unsubscribe(); removeCleanup(); };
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
