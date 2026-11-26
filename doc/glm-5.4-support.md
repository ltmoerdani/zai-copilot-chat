# GLM-5.4 Support

> **Status:** ✅ Implemented + live-confirmed by user (26 Nov 2026)<br>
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

### Availability (updated 26 Nov 2026)

At research time the docs said: *"GLM-5.4 is now available to all GLM Coding Plan users… The Model API will be made available upon completion of the security assessment."* The blog likewise listed **API (Coming Soon)**, and `glm-5.4` was absent from the [Chat Completion OpenAPI enum](https://docs.z.ai/api-reference/llm/chat-completion.md) and the [pricing page](https://docs.z.ai/guides/overview/pricing.md).

**Superseded by user report:** the model is now active, the user has successfully tried it through this extension, and Z.AI sent an announcement email. This extension calls `https://api.z.ai/api/coding/paas/v4` (the Coding Plan endpoint), which is the path that was confirmed working. The docs snapshot above is kept only as the evidence trail for why the integration was initially cautious.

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
| Research synthesis model | stays `glm-5.3` | Proven default; 5.4 is available for manual selection and can become the default after a dedicated research-quality comparison |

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
| `README.md` | model tables, badges, feature copy; settings, troubleshooting, vision and test-count copy reconciled |
| `CHANGELOG.md` | Unreleased entry |
| `doc/glm-5.3-support.md` | marked as the 0.5.0 historical record, linked to this successor |
| `doc/reasoning-effort-picker.md`, `doc/model-picker-thinking-effort.md` | dialect tables updated with the 5.4 column |
| `doc/vision-bridge-toggle.md`, `doc/zai-thinking-leak-fix.md`, `doc/error-1261-429-fix.md` | native-vision / `clear_thinking` / endpoint claims scoped to their dates |

---

## 4. Verification

- `npm test` → tsc clean, all tests pass (199 total: 194 previous + 5 new).
- **Live confirmation (user, 26 Nov 2026):** `glm-5.4` is active and works through the extension's Coding Plan endpoint; Z.AI announcement email received.
- **Optional remaining probes** (not explicitly reported): attached-image request, and an `off` request to confirm `thinking: disabled` without `reasoning_effort` is accepted.

If a future probe shows 5.4 rejects `disabled`, flip its dialect to `forced` (same handling as 5.3) and re-run the tests.

---

## 5. Related documents

- [`doc/glm-5.3-support.md`](./glm-5.3-support.md) — the previous flagship; retained as the 0.5.0 implementation record.
- [`doc/reasoning-effort-picker.md`](./reasoning-effort-picker.md) — per-generation reasoning dialect table.
- [`doc/model-picker-thinking-effort.md`](./model-picker-thinking-effort.md) — per-model picker schema and enum decisions.
- [`doc/vision-bridge-toggle.md`](./vision-bridge-toggle.md) — native vision pass-through vs the modlens bridge.
- [`doc/zai-thinking-leak-fix.md`](./zai-thinking-leak-fix.md) — the four-layer reasoning-suppression defense this dialect work builds on.
