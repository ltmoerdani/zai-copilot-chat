# Bug Fix: Reasoning Rendered as Hundreds of "Thought for 1s" Strips

> **Status:** ✅ RESOLVED (verified by unit tests; live check pending reload)  
> **Date:** November 5, 2026  
> **Extension version:** 0.8.0 (shipped 2026-11-26)<br>
> **Severity:** Medium — no data loss, but reasoning output becomes unreadable  
> **Trigger:** VS Code **1.145.0** (installed 4 Nov 2026 06:30)  
> **Root Cause:** VS Code 1.145 renders **one collapsible block per `LanguageModelThinkingPart`** instead of merging consecutive parts; the extension forwarded every `reasoning_content` SSE delta as its own thinking part.

---

## 1. Symptom

Thinking output looked like a striping artifact instead of one reasoning block:

```
Thought for 1s
Ah
Thought for 1s
, "clean" = one stack
Thought for 1s
(
Thought for 1s
Drupal
Thought for 1s
)
```

Every fragment got its own `Thought for 1s` header. A single answer produced hundreds of them.

## 2. Evidence

The chat session store (`~/Library/Application Support/Code/User/workspaceStorage/*/chatSessions/*.jsonl`)
persists the response parts verbatim, so the fragmentation is measurable rather than inferred.

Same extension (0.7.0), same model (`zai/Z.AI/glm-5.3-flash`):

| Date | VS Code | Thinking parts / response | Part content | Duration |
|---|---|---|---|---|
| 29 Okt 2026 | ≤ 1.144 | 52 (whole answer) | paragraph: `"Excellent! Key findings:\n\n1. **gh CLI is authenticated..."` | 5 218 ms, 7 035 ms |
| 5 Nov 2026 | 1.145.0 | 154 – 564 | `"Ah"`, `" pass"`, `"("`, `", \"clean\" = one stack"` | ~33 ms |

A stored part from the reported conversation:

```json
{"kind":"thinking","value":", \"clean\" = one stack","id":"1793883391356",
 "reasoningStartedAt":1793883391344,"reasoningDurationMs":33}
```

Two host behaviours explain the labels:

1. `renderThinkingPart` gives each thinking element its own collapsible container, whose title comes from the element's `reasoningDurationMs`.
2. The title formatter clamps to a **minimum of 1 second**:

```js
function t3n(ms) { const s = Math.max(1, Math.ceil(ms / 1000)); /* "Thought for {s}s" */ }
```

`33 ms → 1 → "Thought for 1s"`. The same pattern was observed with every per-chunk provider
(Z.AI, OpenCode, etc.), which rules out an API-side change.

## 3. Root Cause

Pre-1.145, the host merged consecutive thinking parts into one growing block, so per-delta emission
was invisible. From 1.145 the chat response model keeps each part as its own element — the merge
branch only appends to a part with the **same `id`** (and, once the host stamps timing, only for
parts carrying provider reasoning timing). `src/extension.ts` emitted:

```ts
// before
const part = createThinkingPart(reasoningDelta); // no id, one part per SSE delta
```

→ one block per token, each finalised within milliseconds.

## 4. Fix

### 4.1 Coalescing buffer (new pure module)

`src/thinkingBuffer.ts` accumulates deltas and releases them on a budget:

- flush when ≥ **320 characters** (`DEFAULT_THINKING_FLUSH_CHARS`)
- or when ≥ **250 ms** old (`DEFAULT_THINKING_FLUSH_MS`)
- `take(true)` forces a flush at block boundaries
- whitespace-only deltas never open a block, and a whitespace-only buffer never emits
  (an empty part is exactly what makes the host finalise a block)
- whitespace-only deltas that arrive **after** content has been emitted are carried
  forward and merged into the next chunk — otherwise word spacing would be lost
  (`"Real"` + `" "` + `"text"` → `Realtext`). Only a trailing whitespace tail at
  end of stream is dropped.

`createThinkingBuffer(granularity)` picks the budget from the **`zai.thinkingGranularity`**
setting:

| Value | Budget | Intent |
|---|---|---|
| `coalesced` (default) | 320 chars / 250 ms | few substantial blocks, low render overhead |
| `per-delta` | every non-empty delta | maximum step-by-step granularity |

Both modes keep the stable id (4.3), so `per-delta` streams token by token into **one** growing
block rather than re-creating the striping.

### 4.2 Boundary flushes in the extractor

`OpenAiResponseExtractor.flushThinkingParts(force)` is called:

| Event | force |
|---|---|
| each reasoning delta | `false` (budget-gated) |
| first visible `content` delta | `true` (close the reasoning block before text) |
| `finish_reason: "tool_calls"` | `true` (before the tool-call parts) |
| `finish_reason: "stop"` | `true` |
| end of stream (`flush` hook) | `true` |

The transport calls `extractStreamParts.flush()` after the read loop, and
`extractStreamParts.reset()` before each retry attempt so buffered reasoning from a failed
attempt cannot leak into the retry.

### 4.3 Stable thinking id

Every thinking part of one response now shares an id (`zai-thinking-<base36>-<n>`), passed as the
second `LanguageModelThinkingPart` constructor argument. The host's merge branch matches by id, so
even the remaining ~5–10 parts collapse into a single collapsible reasoning block. Falls back to the
single-argument constructor on hosts that reject the extra parameter.

## 5. Files

| File | Change |
|---|---|
| `src/thinkingBuffer.ts` | new — coalescing buffer + `ThinkingGranularity` / `createThinkingBuffer` (pure, no `vscode` import) |
| `src/test/thinkingBuffer.test.ts` | new — 17 unit tests (budget, age, forced flush, whitespace, reset, both granularity modes) |
| `src/extension.ts` | `StreamPartsExtractor` type (`flush`/`reset`), buffer + stable id in the extractor, boundary flushes, transport flush/reset, `thinkingGranularity` in `ApiSettings` |
| `package.json` | new `zai.thinkingGranularity` setting (`coalesced` default, `per-delta`) |

## 6. Verification

- `npm test` → **tsc clean, 194/194 tests at the time** (177 pre-existing + 17 new; 199 today after the GLM-5.4 tests).
- No change for hosts without `LanguageModelThinkingPart`: reasoning is still dropped rather than
  emitted as raw `<think>` text.
- `zai.debugReasoning` still logs the **complete** reasoning (`reasoningContent` accumulation is
  untouched by the buffer).

## 7. Follow-up

- After reloading the extension, confirm in a live turn that the reasoning panel shows **one**
  block (`Thinking…` / `Thought for Ns`) instead of striping.
- If a future VS Code build stops honouring the part `id`, the buffer alone caps the block count
  at `ceil(reasoningChars / 320)` — still an order of magnitude below the regression.
