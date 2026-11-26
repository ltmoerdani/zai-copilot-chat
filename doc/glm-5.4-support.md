# GLM-5.4 Support

> **Status:** ✅ Implemented (live API probe still pending)<br>
> **Date:** 26 November 2026<br>
> **Extension version:** 0.7.0 (unreleased addition)<br>
> **Sources:** official Z.AI docs + blog, retrieved 2026-11-26

---

## 1. What changed upstream

GLM-5.4 was announced on **2026-11-23** ([blog](https://z.ai/blog/glm-5.4)) as Z.ai's new flagship — the first model built on the **Loop Transformer** architecture (28 shared GLM-5 layers run twice), reaching intelligence comparable to 2T–3T parameter models. It starts the "Generalized Coding" era: code is used to produce video, games, 3D scenes and CAD models, not just software.

| Property | Value | Source |
|---|---|---|
| Model ID | `glm-5.4` | [How to Switch Models](https://docs.z.ai/devpack/latest-model.md) (`glm-5.4[1m]` in Claude Code; `glm-5.4` in OpenAI-compatible tools) |
| Context window | **1M** | [GLM-5.4 docs](https://docs.z.ai/guides/llm/glm-5.4.md) |
| Max output | **128K** | same |
| Input modality | Video / Image / Text / File | same |
| Output modality | Text | same |
| Thinking | Supported; part of the reasoning moves into implicit loop depth | same |
| Preserved thinking | `clear_thinking` defaults to **`false`** starting with GLM-5.4 on all endpoints | [Thinking Mode](https://docs.z.ai/guides/capabilities/thinking-mode.md), [Chat Completion OpenAPI](https://docs.z.ai/api-reference/llm/chat-completion.md) |
| Throughput | up to 200 tok/s off-peak, 70–80 tok/s at peak | GLM-5.4 docs |
| Coding Plan quota | 1.5× GLM-5.3 on weekly plans | GLM-5.4 docs |

### Availability caveat

The GLM-5.4 docs say: *"GLM-5.4 is now available to all GLM Coding Plan users… The Model API will be made available upon completion of the security assessment."* The blog likewise lists **API (Coming Soon)**. Consistently, `glm-5.4` is **not** in the [Chat Completion OpenAPI enum](https://docs.z.ai/api-reference/llm/chat-completion.md) (which still tops out at `glm-5.3` / `glm-5.3-flashx`) and is absent from the [pricing page](https://docs.z.ai/guides/overview/pricing.md).

This extension calls `https://api.z.ai/api/coding/paas/v4` — the **Coding Plan** endpoint — so the model is expected to work for Coding Plan subscribers. A live probe with a real key is still required before claiming general Model API availability.

---

## 2. Integration decisions

| Area | Decision | Rationale |
|---|---|---|
| `MODEL_LIMITS` | `glm-5.4` → 1M / 128K | Official spec; prevents fallback to `DEFAULT_MODEL_LIMITS` |
| `VISION_MODELS` | added | 5.4 accepts image/video/file input natively; no modlens bridge needed |
| `BUNDLED_MODELS` | added | Advertise even when `/models` is unreachable |
| Reasoning dialect | **standard-effort**, not forced | The OpenAPI `ChatThinking` schema marks only GLM-5.3 / GLM-5.3-FLASH as forced-enabled; 5.4 is not listed. `reasoning_effort` is supported by GLM-5.2+ |
| `off` | `thinking: disabled`, **no** `reasoning_effort` | `none`/`minimal` are only verified for 5.2; avoid sending an unconfirmed value to 5.4 |
| `medium` | translated to `high` with a notice | 5.3 exposes only `low`/`high`/`max`; conservative for 5.4 until probed |
| `clear_thinking` | **`false`** for 5.4+ | Official default from 5.4 onward; earlier models keep `true` |
| Research synthesis model | stays `glm-5.3` | Avoid depending on a model whose Model API is still "coming soon" |

The old `startsWith("glm-5.3")` check was replaced by a version-based classifier (`glmReasoningDialect`) in the pure `src/reasoning.ts` module. Without this, `glm-5.4` would have fallen into the ≤5.1 toggle-only branch: no `reasoning_effort`, and `off` would have sent `reasoning_effort: "none"`.

### Preserved thinking

`clear_thinking: false` requires the **full, unmodified, correctly ordered** `reasoning_content` from prior assistant turns to be replayed. The extension already carries `reasoning_content` on assistant messages that have tool calls (`convertMessage` → `reasoningForToolCalls`), and strips it only on the error-1261 retry path. Plain text-only turns still rely on VS Code's chat history, which does not expose reasoning parts — so preserved thinking is best-effort until the host exposes them. Missing blocks degrade the feature but do not fail the request.

---

## 3. Files changed

| File | Change |
|---|---|
| `src/extension.ts` | 5.4 in `MODEL_LIMITS`, `VISION_MODELS`, `BUNDLED_MODELS`; timeout/error copy updated; dead duplicate classifier removed |
| `src/reasoning.ts` | version-based `glmReasoningDialect`, 5.4 standard-effort branch, `clear_thinking: false` for 5.4+ |
| `src/test/reasoning.test.ts` | 5 new tests (off / low-high-max / medium / enum / describeReasoning) |
| `package.json` | 16+ model count, 5.4 keywords + copy |
| `README.md` | model tables, badges, feature copy |
| `CHANGELOG.md` | Unreleased entry |

---

## 4. Verification

- `npm test` → tsc clean, all tests pass (199 total: 194 previous + 5 new).
- **Pending live probe** (needs a Coding Plan key):
  1. `GET https://api.z.ai/api/coding/paas/v4/models` → confirm `glm-5.4` is listed.
  2. One streaming chat request with `reasoning_effort: high` → confirm no "model not found" and `reasoning_content` arrives.
  3. One request with an attached image → confirm native multimodal input is accepted.
  4. One `off` request → confirm `thinking: disabled` without `reasoning_effort` is accepted.

If the probe shows 5.4 rejects `disabled`, flip its dialect to `forced` (same handling as 5.3) and re-run the tests.
