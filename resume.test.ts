import { expect, test } from "bun:test";
import { createEventBus, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import register from "./index";

function fixture() {
	const handlers = new Map<string, (...args: any[]) => any>();
	const requests: Array<{ customInstructions?: string; onComplete: () => void; onError: (error: Error) => void }> = [];
	const messages: any[] = [];
	let idle = true;
	let pending = false;
	let tool: any;
	const ctx = {
		isIdle: () => idle, hasPendingMessages: () => pending,
		ui: { setStatus: () => undefined },
		sessionManager: { getSessionId: () => "resume-test" },
		compact: (request: any) => { requests.push(request); },
	} as unknown as ExtensionContext;
	register({
		events: createEventBus(),
		getFlag: () => undefined,
		registerCommand: () => undefined,
		registerFlag: () => {},
		registerTool: (definition: any) => { tool = definition; },
		on: (name: string, handler: any) => handlers.set(name, handler),
		sendMessage: (message: any, options: any) => { messages.push({ ...message, options }); },
	} as unknown as ExtensionAPI);
	const emit = (name: string, event: any = {}) => handlers.get(name)?.(event, ctx);
	return { messages, requests, emit, tool, pending: () => { pending = true; }, idle: (value: boolean) => { idle = value; } };
}

test("missing or invalid intent cannot schedule compaction", async () => {
	const f = fixture();
	for (const intent of [undefined, false, "later"]) {
		await expect(f.tool.execute("compact", { intent })).rejects.toThrow("explicit compact intent");
	}
	await f.emit("agent_settled");
	expect(f.requests).toHaveLength(0);
});

test.each(["resume", "after_reply"])("pending input discards %s", async intent => {
	const f = fixture();
	await f.tool.execute("compact", { intent });
	if (intent === "after_reply") {
		f.emit("message_end", { message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Done." }] } });
	}
	f.pending();
	await f.emit("agent_settled");
	expect(f.requests).toHaveLength(0);
	await expect(f.tool.execute("next", { intent: "resume" })).resolves.toMatchObject({ terminate: true });
});

test("serializes compactions through completion and exact busy-startup acknowledgement", async () => {
	const f = fixture();
	expect(f.tool.executionMode).toBe("sequential");
	await f.tool.execute("compact", { instructions: "Preserve the pending parser fix.", intent: "resume" });
	expect(f.requests).toHaveLength(0);
	await expect(f.tool.execute("duplicate", { intent: "resume" })).rejects.toThrow("already in progress");
	const settled = f.emit("agent_settled");
	expect(f.requests).toHaveLength(1);
	expect(f.requests[0].customInstructions).toContain("Preserve the pending parser fix.");
	expect(f.requests[0].customInstructions).toContain("pending implementation, verification, or delivery");
	await f.emit("session_before_compact", { reason: "manual" });
	expect(await f.emit("session_before_compact", { reason: "manual" })).toEqual({ cancel: true });
	f.emit("session_compact");
	expect(f.messages).toHaveLength(0);
	f.requests[0].onComplete();
	await settled;
	// A repeated host callback cannot send a second continuation.
	f.requests[0].onComplete();
	expect(f.messages).toHaveLength(1);
	expect(f.messages[0]).toMatchObject({ display: false, options: { triggerTurn: true } });
	f.idle(false);
	for (const event of [
		{ messageType: "user", prompt: "unrelated" },
		{ messageType: "custom", message: { ...f.messages[0], details: { resumeId: "unrelated" } } },
	]) {
		f.emit("before_agent_start", event);
		await expect(f.tool.execute("duplicate", { intent: "resume" })).rejects.toThrow("already in progress");
	}
	f.emit("before_agent_start", { messageType: "custom", message: f.messages[0] });
	// The acknowledged continuation may itself request another compaction.
	await expect(f.tool.execute("next", { intent: "after_reply" })).resolves.toMatchObject({ terminate: false });
});

test.each(["session_start", "session_tree", "session_shutdown"])("%s fences pending and in-flight compaction callbacks", async reset => {
	const f = fixture();
	await f.tool.execute("compact", { intent: "resume" });
	f.emit(reset);
	await f.emit("agent_settled");
	expect(f.requests).toHaveLength(0);
	await f.tool.execute("compact", { intent: "resume" });
	const settled = f.emit("agent_settled");
	f.emit(reset);
	f.requests[0].onComplete();
	await settled;
	expect(f.messages).toHaveLength(0);
	await expect(f.tool.execute("next", { intent: "after_reply" })).resolves.toMatchObject({ terminate: false });
});

test("more tool work supersedes after_reply, even if the model includes text", async () => {
	const f = fixture();
	await f.tool.execute("compact", { intent: "after_reply" });
	f.emit("message_end", { message: { role: "assistant", stopReason: "toolUse", content: [{ type: "text", text: "Checking." }, { type: "toolCall" }] } });
	f.emit("message_end", { message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Done." }] } });
	await f.emit("agent_settled");
	expect(f.requests).toHaveLength(0);
	await expect(f.tool.execute("next", { intent: "resume" })).resolves.toMatchObject({ terminate: true });
});

test("after_reply compaction keeps caller instructions unchanged", async () => {
	const f = fixture();
	await f.tool.execute("compact", { instructions: "Keep the current parser state.", intent: "after_reply" });
	f.emit("message_end", { message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Done." }] } });
	const settled = f.emit("agent_settled");
	expect(f.requests[0].customInstructions).toBe("Keep the current parser state.");
	f.requests[0].onComplete();
	await settled;
	expect(f.messages).toHaveLength(0);
});

test("aborted settlement discards a tool request before compaction starts", async () => {
	const f = fixture();
	await f.tool.execute("compact", { intent: "resume" });
	await f.emit("agent_settled", { aborted: true });
	expect(f.requests).toHaveLength(0);
	expect(f.messages).toHaveLength(0);
	await expect(f.tool.execute("next", { intent: "after_reply" })).resolves.toMatchObject({ terminate: false });
});

test.each(["manual", "threshold", "overflow"])("competing %s compaction wins before settlement without a duplicate resume", async reason => {
	const f = fixture();
	await f.tool.execute("compact", { intent: "resume" });
	await f.emit("session_before_compact", { reason, willRetry: reason === "overflow" });
	f.emit("session_compact");
	await f.emit("agent_settled");
	expect(f.requests).toHaveLength(0);
	expect(f.messages).toHaveLength(0);
	await expect(f.tool.execute("next", { intent: "after_reply" })).resolves.toMatchObject({ terminate: false });
});

test("a saved competing compaction invalidates an unowned callback", async () => {
	const f = fixture();
	await f.tool.execute("compact", { intent: "resume" });
	const settled = f.emit("agent_settled");
	f.emit("session_compact");
	f.requests[0].onComplete();
	await settled;
	expect(f.messages).toHaveLength(0);
});

test.each([
	{ error: new Error("Already compacted"), resume: true, failed: false },
	{ error: new Error("provider failed"), resume: true, failed: true },
	{ error: new Error("Compaction cancelled"), resume: undefined },
	{ error: Object.assign(new Error("aborted"), { name: "AbortError" }), resume: undefined },
])("compaction outcome controls recovery: $error.message", async ({ error, resume, failed }) => {
	const f = fixture();
	await f.tool.execute("compact", { intent: "resume" });
	const settled = f.emit("agent_settled");
	f.requests[0].onError(error);
	await settled;
	expect(f.messages).toHaveLength(resume ? 1 : 0);
	if (resume) {
		expect(f.messages[0].content).toContain("a recap or handoff does not finish that work");
		expect(f.messages[0].content).toContain("authorized delivery");
		if (failed) expect(f.messages[0].content).toContain("without compacting again in this recovery turn");
	}
});
