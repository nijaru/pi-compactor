# pi-compactor

Pi extension that lets the LLM manage its own context compaction. The model decides when to compact based on task state, not fixed thresholds. Context hints keep it aware of usage without automatically triggering compaction; Pi's built-in threshold remains the final safety net.

## Installation

Requires Pi 1.2.0 or later. Development checks target Pi 1.10.0.

```bash
pi install npm:@nijaru/pi-compactor
```

## How it works

When a new phase of work makes most of the history stale, the model can call `compact` without waiting for a usage hint. The only argument is an optional `instructions` string describing what to preserve. If the task is complete, the model should answer normally instead.

The tool ends the current run. Once it settles, the extension calls Pi's built-in compactor and starts one hidden turn to continue the task. An intermediate checkpoint isn't a stopping point. If summarization fails, the model can continue with the existing context. If Pi automatically compacts first, the extension uses that summary and resumes without compacting again. Cancellation, new input, or a manual `/compact` can supersede the request.

The first hint appears when usage reaches 50% of the context window or 128k tokens, whichever comes first. Later hints are throttled by both percentage and token deltas. If the model declares tiered prices, a hint such as `[est. pricing tier >272k]` marks a crossed pricing threshold; large contexts alone do not imply higher rates or trigger compaction. Pi's own automatic threshold is controlled by `compaction.reserveTokens` in Pi's `settings.json`; this extension does not add another context-pressure trigger.

Pi or a provider extension generates the summary. `pi-compactor` does not select a summarization model. Idle cache expiry is handled separately by the optional `pi-idle-compaction` extension.

## Development

Run `bun install` and `bun run check` (tests and typecheck). Pi loads the TypeScript source directly; no build step is needed.

## License

MIT
