import { describe, expect, test } from "bun:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	hintPercent,
	shouldInject,
} from "./policy";
import registerExtension from "./index";

function fixture(overrides: Partial<ExtensionAPI> = {}) {
	const handlers = new Map<string, (...args: any[]) => any>();
	let tool: any;
	registerExtension({
		registerCommand: () => undefined,
		registerTool: (definition: any) => { tool = definition; },
		on: (event: string, handler: (...args: any[]) => any) => handlers.set(event, handler),
		...overrides,
	} as unknown as ExtensionAPI);
	return { handlers, get tool() { return tool; } };
}

test("compactor adds no slash commands", () => {
	const commands: string[] = [];
	fixture({ registerCommand: name => { commands.push(name); } });
	expect(commands).toEqual([]);
});

describe("context hints", () => {
	test.each([
		[128_000, 64_000],
		[131_072, 65_536],
		[200_000, 100_000],
		[256_000, 128_000],
		[262_144, 128_000],
	])("first hint for a %i-token window starts at %i tokens", (contextWindow, threshold) => {
		const last = { tokens: 0, percent: 0 };
		const percent = hintPercent(contextWindow);
		expect(shouldInject({ tokens: threshold - 1, percent, contextWindow }, last)).toBe(false);
		expect(shouldInject({ tokens: threshold, percent, contextWindow }, last)).toBe(true);
	});

	test("uses rounded percentages only when token counts are unavailable", () => {
		expect(hintPercent(128_000)).toBe(50);
		expect(hintPercent(1_000_000)).toBe(13);
		expect(hintPercent(200_000)).toBe(50);
		expect(hintPercent(100_000_000)).toBe(1);
		const last = { tokens: 0, percent: 0 };
		expect(shouldInject({ tokens: null, percent: 49, contextWindow: 200_000 }, last)).toBe(false);
		expect(shouldInject({ tokens: null, percent: 50, contextWindow: 200_000 }, last)).toBe(true);
		expect(shouldInject({ tokens: 128_000, percent: 1, contextWindow: 8_535_000 }, { tokens: 0, percent: 0 })).toBe(true);
		expect(shouldInject({ tokens: 127_000, percent: 12, contextWindow: 1_000_000 }, { tokens: 0, percent: 0 })).toBe(false);
		expect(shouldInject({ tokens: 128_000, percent: 12, contextWindow: 1_000_000 }, { tokens: 0, percent: 0 })).toBe(true);
	});

	test("throttles small increases and allows a reset after usage regresses", () => {
		const usage = { tokens: 70_000, percent: 54, contextWindow: 128_000 };
		expect(shouldInject(usage, { tokens: 64_000, percent: 50 })).toBe(false);
		expect(shouldInject({ ...usage, tokens: 72_000, percent: 56 }, { tokens: 64_000, percent: 50 })).toBe(true);
		expect(shouldInject({ tokens: 65_000, percent: 50, contextWindow: 128_000 }, { tokens: 70_000, percent: 55 })).toBe(true);
	});

	test.each([
		{ usage: { tokens: 210_000, percent: 21, contextWindow: 1_000_000 }, cost: undefined, text: "[ctx 210k/1.0m]" },
		{ usage: { tokens: 210_000, percent: 42, contextWindow: 500_000 }, cost: { tiers: [{ inputTokensAbove: 272_000 }] }, text: "[ctx 210k/500k]" },
		{ usage: { tokens: 272_000, percent: 54, contextWindow: 500_000 }, cost: { tiers: [{ inputTokensAbove: 272_000 }] }, text: "[ctx 272k/500k]" },
		{ usage: { tokens: 280_000, percent: 56, contextWindow: 500_000 }, cost: { tiers: [{ inputTokensAbove: 272_000 }] }, text: "[ctx 280k/500k] [est. pricing tier >272k]" },
		{ usage: { tokens: null, percent: 64, contextWindow: 200_000 }, cost: undefined, text: "[ctx ?/200k (64%)]" },
	])("context hint conveys measured usage: $text", ({ usage, cost, text }) => {
		const { handlers } = fixture();
		const event = { messages: [] as Array<{ content: string }> };
		handlers.get("context_with_system")!(event, { model: cost ? { cost } : undefined, getContextUsage: () => usage });
		expect(event.messages).toEqual([expect.objectContaining({ content: text })]);
	});
});

test("a failed resume delivery does not block the next compact request", async () => {
	const f = fixture({ sendMessage: () => { throw new Error("extension inactive"); } });
	await f.tool.execute("1", {});
	const ctx = {
		isIdle: () => true,
		hasPendingMessages: () => false,
		sessionManager: { getSessionId: () => "test" },
		ui: { setStatus: () => undefined },
		compact: ({ onComplete }: { onComplete: () => void }) => onComplete(),
	} as unknown as ExtensionContext;
	await f.handlers.get("agent_settled")!({ aborted: false }, ctx);
	await expect(f.tool.execute("2", {})).resolves.toMatchObject({
		content: [expect.objectContaining({ text: expect.stringContaining("work will resume") })],
	});
});