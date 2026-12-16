# pi-compactor

Pi extension that lets the LLM manage its own context compaction. The model decides when to compact based on task state, not fixed thresholds. Context hints keep it aware of usage without automatically triggering compaction; Pi's built-in threshold remains the final safety net.

## Installation

Requires Pi 1.2.0 or later. Development checks target Pi 1.10.0.

```bash
pi install npm:@nijaru/pi-compactor
```

## How it works

At a task or phase boundary, the model can compact history it no longer needs without waiting for a usage hint such as `[ctx 128k/1m]`. It calls `compact` with optional preservation instructions and a required `intent`:

- `resume`: End the run, compact, then start a hidden turn to continue unfinished work, including checks or authorized delivery.
- `after_reply`: Give the final answer on the next turn, then compact without starting another turn. A tool result alone doesn't count as an answer.

In 0.0.14, `intent` replaces `continueAfterCompaction`. Existing tool callers should use `resume` for unfinished work or `after_reply` before the final answer. More tool work cancels `after_reply`.

The extension waits for the run to settle before calling Pi's built-in compactor. It drops the request on abort, a failed or missing reply, pending input, or a competing compaction. Pi can still compact between the tool result and the reply if its threshold is crossed.

The first hint appears when usage reaches 50% of the context window or 128k tokens, whichever comes first. Later hints are throttled by both percentage and token deltas. If the model declares tiered prices, a hint such as `[est. pricing tier >272k]` marks a crossed pricing threshold; large contexts alone do not imply higher rates or trigger compaction. Pi's own automatic threshold is controlled by `compaction.reserveTokens` in Pi's `settings.json`; this extension does not add another context-pressure trigger.

## Configuration

Use a cheaper/faster model for compaction summaries via `--compaction-model`:

```bash
pi --compaction-model openrouter/deepseek/deepseek-v4-flash
```

Or configure an ordered fallback chain in `compaction-policy.json`:

```json
{
  "models": [
    "openrouter/deepseek/deepseek-v4-flash",
    "anthropic/claude-haiku-4-5"
  ]
}
```

The project file is `<pi-config-dir>/compaction-policy.json` (normally `.pi/compaction-policy.json`); the global file is Pi's agent directory (normally `~/.pi/agent/compaction-policy.json`). Project policy is read only when Pi reports the project as trusted or has an explicit saved trust decision. A policy file alone does not opt an untrusted repository into sending summaries to a remote model. SDK users with a custom agent directory can set `PI_COMPACTOR_AGENT_DIR` explicitly; normal Pi sessions derive the active directory from the session manager. Resolution order is:

1. `--compaction-model`
2. the trusted project file
3. the global file
4. Pi's default compaction model

Configured models are retried only for transient failures. Empty summaries, permanent failures, invalid selectors, and missing authentication fall back to the next configured model and finally Pi's default. When the companion [`pi-provider-compaction`](https://github.com/nijaru/pi-provider-compaction) extension is installed, leave `compaction-model` unset so its provider-native adapter can own the saved compaction details. Without a provider-native adapter, Pi's default compaction path remains available.

Pi-compactor starts compaction only when the model calls `compact`. Idle cache expiry is handled separately by the optional `pi-idle-compaction` extension.

## Development

Run `bun install` and `bun run check` (tests and typecheck). Pi loads the TypeScript source directly; no build step is needed.

## License

MIT
