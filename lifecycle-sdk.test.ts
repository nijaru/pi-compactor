import { expect, test } from "bun:test";
import { InMemoryCredentialStore, InMemoryModelsStore, fauxAssistantMessage, fauxProvider, fauxToolCall, type Message } from "@earendil-works/pi-ai";
import {
	createAgentSession,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import register from "./index";

async function fixture(extra?: ExtensionFactory, { extraFirst = false } = {}) {
	const directory = await mkdtemp(join(tmpdir(), "pi-compactor-lifecycle-sdk-"));
	const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false, keepRecentTokens: 1 } });
	const resourceLoader = new DefaultResourceLoader({
		cwd: directory, agentDir: directory, settingsManager,
		noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
		extensionFactories: extra ? (extraFirst ? [extra, register] : [register, extra]) : [register],
	});
	await resourceLoader.reload();
	expect(resourceLoader.getExtensions().errors).toEqual([]);
	const modelRuntime = await ModelRuntime.create({
		credentials: new InMemoryCredentialStore(), modelsStore: new InMemoryModelsStore(),
		modelsPath: null, refreshOnCreate: false,
	});
	const faux = fauxProvider();
	// The router checks availability before dispatch, even for test transports.
	faux.provider.auth.apiKey!.check = async () => ({ type: "api_key", source: "faux-test" });
	modelRuntime.registerNativeProvider(faux.provider);
	await modelRuntime.refresh({ allowNetwork: false, providers: [faux.provider.id] });
	const { session } = await createAgentSession({
		cwd: directory, agentDir: directory, model: faux.getModel(), modelRuntime, settingsManager,
		sessionManager: SessionManager.inMemory(directory), resourceLoader, noTools: "builtin",
	});
	const errors: unknown[] = [];
	await session.bindExtensions({ onError: error => errors.push(error) });
	return { session, faux, errors, cleanup: async () => { session.dispose(); await rm(directory, { recursive: true, force: true }); } };
}

test("SDK usage hints preserve the cached prefix across a tool change", async () => {
	const f = await fixture();
	try {
		const requests: Message[][] = [];
		const capture = ({ messages }: { messages: Message[] }) => {
			requests.push(messages);
			return fauxAssistantMessage("Done.");
		};
		f.faux.setResponses([capture, capture]);
		await f.session.prompt("First request");
		f.session.setActiveToolsByName([]);
		// Cross the faux model's half-window threshold on the next request.
		await f.session.prompt("x".repeat(280_000));
		expect(f.errors).toEqual([]);
		const [first, hinted] = requests;
		expect(hinted.at(-1)).toMatchObject({ role: "user", content: expect.stringMatching(/^\[ctx /) });
		expect(hinted.slice(0, first.length)).toEqual(first);
		expect(hinted.slice(first.length).some(message => message.role === "system")).toBe(true);
	} finally { await f.cleanup(); }
});

test("SDK resumes once after compaction", async () => {
	const preparations: Array<string | undefined> = [];
	const f = await fixture(pi => {
		pi.on("session_before_compact", event => { preparations.push(event.customInstructions); });
	});
	try {
		f.faux.setResponses([
			fauxAssistantMessage(fauxToolCall("compact", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("Preserved task state."),
			fauxAssistantMessage("Final continuation completed."),
		]);
		await f.session.prompt("Finish the task and compact.");
		// Check prompt() itself before waitForIdle can mask an early return.
		expect(f.session.sessionManager.getBranch().filter(entry => entry.type === "compaction")).toHaveLength(1);
		expect(f.session.isCompacting).toBe(false);
		const resumes = f.session.messages.filter(message => message.role === "custom" && message.customType === "pi-compactor-resume");
		expect(resumes).toHaveLength(1);
		expect(preparations).toHaveLength(1);
		expect(preparations[0]).toContain("Preserve the active user request");
		expect(preparations[0]).toContain("pending implementation, verification, or delivery");
		expect(resumes[0]).toMatchObject({ display: false, content: expect.stringContaining("a recap or handoff does not finish that work") });
		expect(f.session.getLastAssistantText()).toBe("Final continuation completed.");
		expect(f.faux.state.callCount).toBe(3);
		expect(f.errors).toEqual([]);
		await f.session.waitForIdle();
		// SDK consumers dispose immediately after prompt; no detached work may
		// subsequently touch the invalidated context or start a late turn.
		f.session.dispose();
		await new Promise(resolve => setTimeout(resolve, 10));
		expect(f.errors).toEqual([]);
	} finally { await f.cleanup(); }
});

test("SDK steering consumed before settlement cancels deferred compaction", async () => {
	const f = await fixture(pi => {
		pi.on("tool_result", event => {
			if (event.toolName === "compact") pi.sendUserMessage("Change of plans.", { deliverAs: "steer" });
		});
	});
	try {
		f.faux.setResponses([
			fauxAssistantMessage(fauxToolCall("compact", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("Addressed the new request."),
		]);
		await f.session.prompt("Finish the task.");
		expect(f.session.getLastAssistantText()).toBe("Addressed the new request.");
		expect(f.faux.state.callCount).toBe(2);
		expect(f.session.sessionManager.getBranch().some(entry => entry.type === "compaction")).toBe(false);
		expect(f.errors).toEqual([]);
	} finally { await f.cleanup(); }
});

test("SDK threshold compaction preserves notes", async () => {
	const reasons: string[] = [];
	const f = await fixture(pi => {
		pi.on("session_before_compact", event => { reasons.push(event.reason); });
	});
	try {
		f.session.settingsManager.setCompactionEnabled(true);
		const instructions = "Keep the parser checkpoint.";
		const call = fauxAssistantMessage(fauxToolCall("compact", { instructions }), { stopReason: "toolUse" });
		const requests: Message[][] = [];
		f.faux.setResponses([
			call,
			({ messages }: { messages: Message[] }) => {
				requests.push(messages);
				return fauxAssistantMessage("Threshold summary.");
			},
			({ messages }: { messages: Message[] }) => {
				requests.push(messages);
				return fauxAssistantMessage("Final answer.");
			},
		]);
		await f.session.prompt("x".repeat(f.faux.getModel().contextWindow * 4));
		expect(reasons).toEqual(["threshold"]);
		expect(requests).toHaveLength(2);
		expect(JSON.stringify(requests[1].at(-1))).toContain(instructions);
		expect(f.session.getLastAssistantText()).toBe("Final answer.");
		expect(f.errors).toEqual([]);
	} finally { await f.cleanup(); }
});

test.each(["manual", "threshold", "abort", "foreign"])("provider summary failure: %s", async mode => {
	let attempts = 0, recoveryStarted = false;
	const f = await fixture(pi => {
		pi.on("before_agent_start", event => { if (event.messageType === "custom") recoveryStarted = true; });
		pi.on("session_before_compact", (event, ctx) => {
			// The faux model stays over threshold even after answering. Ignore
			// that new turn, but allow Pi to retry during preflight if not blocked.
			if (recoveryStarted) return { cancel: true };
			if (++attempts > 1) return;
			pi.events.emit("pi-provider-compaction:summary-failed", {
				sessionId: mode === "foreign" ? "other" : ctx.sessionManager.getSessionId(),
				reason: event.reason, signal: event.signal, willRetry: event.willRetry,
			});
			if (mode === "abort") ctx.abort();
			return { cancel: true };
		});
	}, { extraFirst: true });
	try {
		const threshold = mode === "threshold";
		if (threshold) f.session.settingsManager.setCompactionEnabled(true);
		f.faux.setResponses([
			fauxAssistantMessage(fauxToolCall("compact", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("Recovered."),
		]);
		await f.session.prompt(threshold ? "x".repeat(f.faux.getModel().contextWindow * 4) : "Finish the task.");
		expect(attempts).toBe(threshold ? 2 : 1); // Pi rechecks before starting the recovery turn.
		const recover = threshold || mode === "manual";
		expect(f.faux.state.callCount).toBe(recover ? 2 : 1);
		if (recover) expect(f.session.getLastAssistantText()).toBe("Recovered.");
		expect(f.errors).toEqual([]);
	} finally { await f.cleanup(); }
});

test.each(["run", "compaction"])("SDK cancellation of %s does not dispatch a continuation", async stage => {
	const f = await fixture(pi => {
		if (stage === "run") {
			pi.on("tool_result", (event, ctx) => { if (event.toolName === "compact") ctx.abort(); });
		} else {
			pi.on("session_before_compact", () => ({ cancel: true }));
		}
	});
	try {
		f.faux.setResponses([
			fauxAssistantMessage(fauxToolCall("compact", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("Preserved task state."),
		]);
		await f.session.prompt("Finish the task and compact.");
		await f.session.waitForIdle();
		expect(f.session.sessionManager.getBranch().some(entry => entry.type === "compaction")).toBe(false);
		expect(f.session.messages.some(message => message.role === "custom" && message.customType === "pi-compactor-resume")).toBe(false);
		expect(f.faux.state.callCount).toBe(1);
		expect(f.session.isCompacting).toBe(false);
		expect(f.errors).toEqual([]);
	} finally { await f.cleanup(); }
});

// Startup is busy both before and after our acknowledgement handler. A slow
// hook must neither detach prompt completion nor cause a duplicate dispatch.
test.each([true, false])("SDK awaits busy startup hooks registered before compactor (%s)", async extraFirst => {
	let release!: () => void;
	const gate = new Promise<void>(resolve => { release = resolve; });
	let started!: () => void;
	const startup = new Promise<void>(resolve => { started = resolve; });
	let customStarts = 0;
	const f = await fixture(pi => {
		pi.on("before_agent_start", async (event, ctx) => {
			if (event.messageType !== "custom") return;
			customStarts++;
			expect(ctx.isIdle()).toBe(false);
			started();
			await gate;
		});
	}, { extraFirst });
	let prompt: Promise<void> | undefined;
	try {
		f.faux.setResponses([
			fauxAssistantMessage(fauxToolCall("compact", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("First summary."),
			fauxAssistantMessage(fauxToolCall("compact", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("Second summary."),
			// The resumed custom-message turn can be split at the retention cut.
			fauxAssistantMessage("Preserved resumed turn prefix."),
			fauxAssistantMessage("Final answer."),
		]);
		let finished = false;
		prompt = f.session.prompt("Compact, continue, then compact and finish.").then(() => { finished = true; });
		await startup;
		expect(finished).toBe(false);
		release();
		await prompt;
		await f.session.waitForIdle();
		expect(customStarts).toBe(2);
		expect(f.session.sessionManager.getBranch().filter(entry => entry.type === "compaction")).toHaveLength(2);
		// Compaction may remove the recovery message from active model context;
		// the persisted branch still proves there was one dispatch per compaction.
		expect(f.session.sessionManager.getBranch().filter(entry => entry.type === "custom_message" && entry.customType === "pi-compactor-resume")).toHaveLength(2);
		expect(f.session.getLastAssistantText()).toBe("Final answer.");
		expect(f.faux.state.callCount).toBe(6);
		expect(f.errors).toEqual([]);
	} finally {
		release();
		await prompt;
		await f.cleanup();
	}
});
