# Changelog

All notable changes to the **Z.AI Copilot Chat** extension are documented here.

## 0.8.0 — 2026-11-26

### Added

- **GLM-5.4 support** — the new flagship (`glm-5.4`, announced 23 Nov 2026) is bundled with its official **1M context / 128K output** limits and native image/video/file input. It is advertised even when the live `/models` call fails, and routed through the same Coding Plan endpoint as the rest of the lineup. Live-confirmed working by the user on 26 Nov 2026 (Z.AI announcement email received). Full research and integration notes: [`doc/glm-5.4-support.md`](./doc/glm-5.4-support.md).

- **`zai.thinkingGranularity` setting (`coalesced` | `per-delta`)** — controls how streamed reasoning is grouped before it reaches Copilot Chat. `coalesced` (default) buffers until ~320 chars or 250 ms, so a long answer produces a handful of blocks. `per-delta` forwards every `reasoning_content` delta immediately for the most granular live view; because parts share a stable id, they still grow a single reasoning block instead of reproducing the old `Thought for 1s` striping. Only applies when `#zai.showThinking#` is on; takes effect on the next request without a reload. Implemented in the pure `ThinkingBuffer` module (`createThinkingBuffer`), so both modes are unit-tested.

### Changed

- **Reasoning dialect detection is now version-based** — `src/reasoning.ts` classifies GLM ids into forced (5.3), standard-effort (5.4+), extended-effort (5.2) and toggle-only (≤5.1) instead of `startsWith("glm-5.3")`. This prevents a newly bundled model from silently falling into the ≤5.1 branch (no `reasoning_effort`, `off` → `none`). GLM-5.4 sends `clear_thinking: false` per Z.AI's new default; earlier models keep `true`. Five new unit tests cover the 5.4 mapping.

- **Documentation reconciled for the new flagship** — `doc/glm-5.3-support.md` is marked as the 0.5.0 historical record and linked to its 5.4 successor; the reasoning, model-picker, vision-bridge and thinking-leak notes now describe the 5.4 dialect and native-vision behaviour. README settings/troubleshooting copy and the stale test count were corrected.

### Fixed

- **Reasoning rendered as hundreds of "Thought for 1s" strips** — VS Code **1.145.0** renders (and persists) **one collapsible block per `LanguageModelThinkingPart`** instead of merging consecutive parts as it did up to 1.144. The extension forwarded every `reasoning_content` SSE delta as its own thinking part, so one answer produced 154–564 blocks, each under a second long — and the UI clamps sub-second durations to `1s`, yielding `Thought for 1s` per token fragment. Evidence from the chat session store (same extension, same `glm-5.3-flash`): 29 Okt (VS Code ≤ 1.144) = 52 thinking parts of 5–7 s containing whole paragraphs; 05 Nov (1.145.0) = 564 parts of ~33 ms containing 1–3 tokens. **Fix:** reasoning deltas are now coalesced by a new pure module (`src/thinkingBuffer.ts`, 320 chars / 250 ms budget) and flushed at block boundaries (first visible content delta, `finish_reason`, tool-call flush, end of stream); whitespace-only deltas never open a block; and every thinking part of a response carries a **stable id** so the host appends to the same collapsible block. Failed attempts reset the buffer so reasoning cannot leak into a retry. Verified: `tsc` clean, 194/194 tests. Write-up: [`doc/vscode-145-thinking-fragmentation.md`](./doc/vscode-145-thinking-fragmentation.md).

- **Word spacing lost in the reasoning buffer** — a delta that contained only a space or a paragraph break (`" "`, `"\n\n"`) was discarded, so text could come out as `Realtext` instead of `Real text`. Whitespace-only deltas are now **carried forward** and merged into the next chunk; they are only dropped when they would open an empty reasoning block (nothing emitted yet, or a trailing tail at end of stream).

## 0.7.0 — 2026-10-14

### Added

- **Per-model "Thinking Effort" picker in the VS Code model picker** — every advertised Z.AI model now carries a `configurationSchema` declaring a `reasoningEffort` option, so the model picker details popup renders **Thinking Effort** chips (`off` / `low` / `high` / `max`; `medium` included for glm ≤ 5.2) — the same native VS Code UX the OpenCode extension uses. VS Code persists the pick per model and replays it on every request via `options.modelConfiguration`; the request handler validates it with `isReasoningEffort` and it **overrides the global `zai.reasoningEffort` setting**, with the override logged to the output channel. Implemented without any proposed API: `src/vscode.proposed.chatProvider.d.ts` is a local type shim for the stable-but-undeclared fields (`configurationSchema`, `modelConfiguration`), following OpenCode's approach. The schema is generation-aware (`src/reasoning.ts::effortSchemaProperty`, pure + unit-tested): glm-5.3 offers the forced-thinking set (its `off` still translates to `low` — lightweight reasoning), other GLM models the full level set, non-GLM models get no options. The legacy `configuration` shape is accepted only when it carries a `reasoningEffort` key, so an auth configuration object is never mistaken for model settings. Verified: `tsc` clean, 177/177 tests. Full research + implementation record: [`doc/model-picker-thinking-effort.md`](./doc/model-picker-thinking-effort.md).

- **`zai.verboseLogs` setting (default `false`)** — output-channel log cleanup. Essential lines always show (errors, retries, timeouts, quota, reasoning notices, one `[usage]` line per request); verbose diagnostics now require the flag: model-advertisement calls (the biggest source of log spam — VS Code calls `provideLanguageModelChatInformation` dozens of times per session), `Request:` / `Request completed:` lines, token-budget and timeout-configuration dumps, test-connection traces. Duplicate `[usage]` lines and the redundant `[response-summary]` line were removed.

### Changed

- **Dropped the deprecated `managementCommand` from the `zai` provider contribution** — VS Code deprecation warning removed. With the `configuration` schema declared, VS Code provides the built-in manage UI; the `Z.AI: Manage Provider` command itself remains available from the Command Palette.

## 0.6.4 — 2026-09-14

### Fixed

- **CRITICAL: `401 {"code":"401","message":"token expired or incorrect"}` on every request after updating the API key** — 0.6.3 made the Language Models group actions work, and started persisting `options.configuration.apiKey` (the key VS Code resolves for the `zai` group) into this extension's `SecretStorage` **on every model refresh**, while `provideLanguageModelChatResponse` still *prefers* `SecretStorage` over every other source. That turned one store into a write-target for a value the extension does not control, with no validation. Field evidence: `SecretStorage "zai.apiKey": present (len=49)` for months, then `len=32` in the same session, followed by `Model list endpoint returned 401, using bundled fallback` and `ERROR: Z.AI API request failed (401)` on chat, models **and** quota. **Fix:** keys are now validated before they are stored or sent (`src/apiKeyPolicy.ts`) and a BYOK key is adopted **only when it changes** — a stale group key re-read on each refresh can no longer overwrite the key the user just entered. A rejected key now produces an actionable message naming the length, shape and fingerprint of the value that was sent.

- **`token expired or incorrect` is a misleading dead end** — Z.AI's coding endpoint returns that same generic body for *any* unrecognised token (verified by probing four malformed tokens); Z.AI API keys do not expire, only the optional JWT auth mode carries an `exp` (`id, secret = apikey.split(".")` per docs.z.ai). The extension now says so in the error, instead of leaving the impression that a non-expiring key expired.

- **Writing VS Code's `chatLanguageModels.json` is removed** — 0.6.3 wrote a `zai` group there and mirrored the key into a `${input:chat.lm.secret.*}` placeholder. That can never resolve: VS Code reads those placeholders from its **application-scoped** secret storage (`secret://chat.lm.secret.<hex>`), while `context.secrets` writes the **extension-scoped** namespace (`secret://{"extensionId":"ltmoerdani.zai-copilot-chat","key":"chat.lm.secret.zai-1a09c0f5e9b"}`). VS Code therefore resolved the group's key to `undefined` — which is how an unresolved placeholder ended up being handed back to this extension. The group is now created only through VS Code itself (`+ Add Models…`), which is the only path that produces a resolvable secret.

- **Silent model-list fallback no longer hides a broken key** — `Model list endpoint returned 401` used to be a bare warning before falling back to the bundled model list (which is why the picker looked healthy while chat failed). The log line now includes the rejected key's length/shape/fingerprint and the likely cause.

### Added

- **`Z.AI: Show stored key info`** (also in `Manage Provider`) — reports the stored key's length, whether it matches Z.AI's documented `id.secret` shape, an assessment, and a one-way SHA-256 fingerprint prefix. Enough to spot a truncated or replaced key at a glance, without exposing the secret.

- **`Z.AI: Forget stored API key`** — deletes the stored key and resets the BYOK adoption bookkeeping, so a value that cannot be recovered is not left behind silently.

- **Key-shape validation on entry** — the key prompt now rejects placeholders, embedded whitespace and obvious partial pastes, and asks for confirmation when a key does not match Z.AI's `id.secret` shape.

- **Activation diagnostics report the key's shape** — `SecretStorage "zai.apiKey": len=… dot=… fp=…` plus a `⚠ stored key looks wrong` line with the concrete problem, replacing the bare `len=` that made the `len=49 → len=32` change invisible.

- **`doc/api-key-401-token-expired.md`** — full forensic write-up (evidence chain, Z.AI error semantics, what was ruled out).

## 0.6.3 — 2026-09-14

### Fixed

- **CRITICAL: every action in the Z.AI Language Models group was inert** — **Open in Language Models (JSON)**, **Rename Group**, **Update API Key**, and **Delete** all did nothing when clicked. VS Code synthesizes a group for any vendor that has models but no stored group, naming it after the vendor's `displayName` (`addVendorModels`: `group: n.group ?? { vendor: e.vendor, name: e.displayName }`). The gear menu is built from that **synthesized** name (`"Z.AI"`), but every handler looks the group up in the **real** `chatLanguageModels.json` (`find(a => a.vendor === o && a.name === e)`) — where no `zai` entry existed. The lookup returned `undefined`, the handler threw `Language model provider group Z.AI for vendor zai not found.`, and the surrounding `catch (a) { if (Li(a)) return; throw a }` swallowed it (it only matches cancellation). Result: a fully populated menu where every item silently did nothing. **Fix:** `ZaiProvider.ensureLanguageModelsGroup()` now writes a real `zai` group into `chatLanguageModels.json` (key mirrored into VS Code's secret storage as a `${input:chat.lm.secret.*}` placeholder, 4-space indent preserved, idempotent, tolerant of a missing/malformed file). It runs from `Z.AI: Set / Update API Key` and, for users who already have a key, automatically on activation. Full write-up: [`doc/vscode-language-models-byok.md`](./doc/vscode-language-models-byok.md).

- **Z.AI could not be updated or removed in Language Models** — the API key lived only in `SecretStorage`, so VS Code never wrote a `zai` entry to `chatLanguageModels.json` and therefore had no configuration group to manage. VS Code builds a group's gear-menu actions only when the group carries a stored `configuration` (`if (!configuration) return []` in `workbench.desktop.main.js`), and resolves models in two passes — groupless, then one call per configured group. A `SecretStorage`-only key only ever satisfies the groupless pass. Evidence: every other BYOK vendor in the reporting profile (MiMo, Cline, OpenCode Go/Zen, ZenMux) had a `chatLanguageModels.json` entry; `zai` did not.

- **Every Z.AI model was listed twice once a BYOK group existed** — `provideLanguageModelChatInformation` served the full model list on both the groupless call and each per-group call. Group calls that carry a `configuration` but no `apiKey` (per-model settings such as `reasoningEffort`) now return `[]`, and the groupless call is suppressed once a BYOK group has been observed.

- **Model family was unique per model** — `family: \`zai-${modelId}\`` gave every model its own family, which breaks VS Code's family-based grouping/selection and produced an ungroupable entry per model. All models now share the stable family `"glm"`.

- **CRITICAL: 429 rate limits were never retried** — the retryability guard `isNonRetryableHttpError` used the regex `/\(4[0-8]\d\)/`, whose character class applies to the *second* digit, so `429` (4, 2∈[0-8], 9) **matched** and every rate-limit response (`429` / Z.AI error `1302` "Rate limit reached for requests") threw immediately on the first attempt. The entire backoff/retry path was dead code for 429; the ~1.5s re-attempts users saw were VS Code's own outer provider retries. Now `429` is explicitly retryable before the 4xx regex runs. Verified live: `Retry 1/4 in 3008ms (rate limit)` → `4/4 in 15483ms` chains now execute and recover. Full forensic write-up: [`doc/error-1261-429-fix.md`](./doc/error-1261-429-fix.md).

### Added

- **Rate-limit-aware backoff** — 429/1302 errors now retry with a longer cadence (3s → 6s → 12s → 15s cap, +jitter, **+2 extra attempts** up to 5 total) because the Z.AI limiter window outlasts the old 1s/2s cadence (observed: 4 consecutive failures within 6s). Transient 5xx keeps the fast 1s-based cadence.

- **Overload-aware backoff (1305)** — Z.AI error 1305 ("service temporarily overloaded") is treated separately from 1302 rate limits with a longer, flatter cadence (4s → 20s cap, **+3 extra attempts** up to 6 total, ~90s total window) because observed overloads outlast the 3s/15s rate-limit chain (glm-4.6v-flash, 2026-09-13: overload persisted >1 minute). Exhaustion surfaces a friendly guidance message instead of a raw JSON dump.

- **Global request-start throttle** — VS Code fires 3–4 requests in parallel per turn (small utility/title-generation calls + the main request), which tripped the coding endpoint's request-rate limiter as a burst. Request *starts* are now spaced ≥750ms apart globally (`MIN_REQUEST_GAP_MS`); streaming responses still run in parallel. Log evidence: two same-second requests (messages=5/6) completed with zero 429s after the fix.

- **Z.AI error 1261 handler ("Prompt exceeds max length")** — when the server-side prompt limit is exceeded, the extension retries once with historical `reasoning_content` stripped (the largest safely-removable overhead), and on failure surfaces an actionable message (start a new chat / clear history / lower `zai.maxInputTokens`) instead of a raw 400 dump.

### Changed

- **`Z.AI: Set API Key` → `Z.AI: Set / Update API Key`** — prompts for a key, stores it in `SecretStorage`, creates the `zai` group in `chatLanguageModels.json`, and refreshes models. `Manage Provider` now offers **Set / Update API Key (stored by this extension)**, **Open Language Models (BYOK)…**, **Clear Legacy API Key (SecretStorage)**, Test Connection, Refresh Models, and Show Quota.

- **`zai` vendor declares `managementCommand: zai.manage`** — gives VS Code a working fallback action for the vendor.

- **`chatLanguageModels.json` path now derives from `context.globalStorageUri`** — replaces hand-rolled `process.env` / `process.platform` probing, which missed portable installs and custom `--user-data-dir` and produced `Cannot find name 'process'` diagnostics in editors whose TypeScript service did not auto-include `@types/node`. File I/O uses `TextEncoder` / `TextDecoder` instead of `Buffer`. `tsconfig.json` now declares `"types": ["node", "vscode"]` so Node globals resolve consistently in the editor and on the command line.

- **`SecretStorage` is retained as an internal mirror** so agent-host variants, cold-start requests, and `@z-research` can still resolve the key. `Test Connection`, `Show Quota`, the activation toast, the `@z-research` pre-flight, and the output-channel log now all point at a working key-entry path when no key is configured.

- **Token estimator recalibrated** — `estimateTokenCount` no longer collapses internal whitespace (tokenizers count indentation in code/JSON tool results; collapsing under-counted 20–30%) and uses `chars ÷ 3.5` (was `÷ 4`). Calibrated against real server telemetry: `÷3` + 1.15× multiplier over-counted 1.59× (est 106K vs real `promptTokens` 66.7K); `÷3.5` without the multiplier lands ≈1.4× high — safely conservative without triggering premature compaction.

- **Tools schemas now counted in the token budget** — the request-level `tools` array (easily 10–20K tokens in agent mode) is included in `estimateTotalTokens` at both budget sites (`max_tokens` clamping and context-window tracking).

- **Advertised input window capped at 75% for 128K-tier models** — `glm-4.5`-series and friends now advertise ~96K max input to VS Code instead of 111.6K, so conversation compaction happens before the server-side prompt limit (error 1261) can be hit. 200K/1M-tier models are unaffected.

## 0.6.2 — 2026-09-12

### Added

- **Native image pass-through for vision models** — attached/pasted images on `glm-5.3-flash`, `glm-5v-turbo`, `glm-4.6v`, and `glm-4.6v-flash` are now forwarded to the multimodal endpoint as-is instead of being silently stripped. Previously these models advertised image input but the pixels never reached the API (the blanket `content.type: text` strip applied to every model, a leftover from the glm-4.6v era), so the model would honestly answer "I don't see any image". Vision-bridge evidence conversion is skipped for these models — no modlens, no latency. Safety net: if the endpoint ever rejects inline images, the request automatically retries once without them and points to the vision bridge. Log line `images=inline(image_url)` confirms a native image send.

- **`Z.AI: Toggle Vision Bridge` command** — one-command on/off switch for image reading. Toggle OFF: attached images are no longer read by modlens — the "👁 Reading N attached image(s)…" pre-pass and its 5–45 s latency disappear, effective on the next request with no reload. Toggle ON: image input is advertised to all GLM models again (with a one-click Reload Window so the picker refreshes capabilities). Flips `zai.visionBridge.enabled` (Global); engine config and the evidence cache survive the cycle. Native vision models are unaffected by this toggle. Feature doc: [`doc/vision-bridge-toggle.md`](./doc/vision-bridge-toggle.md).

## 0.6.1 — 2026-08-28

### Added

- **GLM-5.3-Flash support** — GLM-5.3-Flash (model ID `glm-5.3-flash`) is the first native multimodal model in the GLM-5 series: 320B total / 18B activated params, 1M context, 128K max output, visual coding loop, and Office/document task support. Registered as a bundled vision model alongside GLM-5V-Turbo and GLM-4.6V. Always-thinking semantics apply (same `reasoning_effort` control as GLM-5.3). Available on the GLM Coding Plan with 3× the quota of GLM-5.3.

### Changed

- **Model count** — 15+ Z.AI GLM models bundled (was 14+).

## 0.6.0 — 2026-08-19

### Added

- **Vision bridge (beta) — images for every GLM model via modlens** — text-only GLM models (and the `-v` models, whose pixels the coding endpoint actually rejects) can now "see" images pasted or attached in Copilot Chat. Attached images are converted to structured text evidence (summary, OCR, layout regions, entities/relations, uncertainty) by the [modlens](https://github.com/liustack/modlens) CLI before each request; the Z.AI endpoint still receives pure text, so request compatibility is unchanged. Opt-in via `zai.visionBridge.enabled`; run **Z.AI: Setup Vision Bridge** first (checks `modlens --version` + `modlens doctor`, guides engine setup, enables the setting). Evaluation + architecture: [`doc/modlens-vision-bridge-evaluation.md`](./doc/modlens-vision-bridge-evaluation.md).

- **Seamless first-run (npx bypass + auto-provision)** — when the configured `bin` is unavailable (modlens not installed globally), the bridge automatically fetches modlens through npx on first use (`zai.visionBridge.npxBypass`, default on), then auto-provisions a vision engine: it runs `modlens doctor --json`, and if a local agent CLI (opencode/codex) already holds vision it grants `reuse.<harness>` automatically (`zai.visionBridge.autoReuse`, default `["opencode","codex"]`). This is the zero-API-key path — no manual install, no Gemini key needed when a reusable CLI exists. Paid-subscription reuse (`claude`/`pi`/`grok`) stays opt-in for consent.

- **Two-tier image-evidence cache** — memory LRU (64 entries) + persistent JSON sidecars in `globalStorage/vision-cache/`, keyed by `sha256(image bytes + prompt override)` with a 24 h TTL (`zai.visionBridge.cacheTtlHours`). VS Code replays the whole conversation every turn, so caching is what keeps follow-up messages from re-reading (and re-billing) images you already sent.

- **`Z.AI: Setup Vision Bridge` command** — probes modlens through npx (works even with no global install), runs `modlens doctor --json`, renders a readiness report (engine state, reusable CLIs, install/engine instructions), and enables the bridge with a one-click window reload.

- **`Z.AI: Vision Bridge Status` command** — settings summary plus cache stats (memory hits/misses/evictions, persistent entries and size).

- **9 new `zai.visionBridge.*` settings** — `enabled`, `bin`, `npxBypass`, `autoReuse`, `provider`, `timeoutMs` (120 s default), `maxEvidenceChars` (16 000 default), `announce`, `promptTemplate`, `cacheTtlHours`.

- **Reasoning-effort picker with `off` / `low` / `medium` / `high` / `max`** — the single biggest quota lever, now user-selectable per request. Previously only `low|high|max` existed and only affected glm-5.3, with thinking force-disabled everywhere else. The new `zai.reasoningEffort` setting (default `off`) is translated per model generation by the new pure `src/reasoning.ts` module, following the same dialect table z.ai documents ([concept-param](https://docs.z.ai/guides/overview/concept-param.md)):

  | Level | glm-5.3+ (forced thinking) | glm-5.2 | glm ≤ 5.1 (toggle only) |
  | --- | --- | --- | --- |
  | `off` | `reasoning_effort: low` (5.3 rejects `disabled`) | `thinking: disabled` | `thinking: disabled` |
  | `low` | `low` | `low` | thinking on |
  | `medium` | `high` (5.3 has no medium) | `medium` (server maps to high) | thinking on |
  | `high` | `high` | `high` | thinking on |
  | `max` | `max` | `max` | thinking on |

  Whenever a level had to be translated (e.g. `off` on glm-5.3), a note is written to the Z.AI output channel so the mapping is never silent.

- **`Z.AI: Set Reasoning Effort` command** — QuickPick with cost-oriented descriptions for each level; persists globally and applies to the next request (no reload needed).

### Changed

- **Image-input capability advertisement** — with the vision bridge enabled, all GLM models advertise `imageInput`/`supportsImageToText` so VS Code shows the attach/paste UI (without this the bridge could never fire — the same trap Codex hits with `input_modalities: ["text"]`). Toggling the setting fires a provider model-list refresh; a window reload makes the picker pick it up immediately.

- **Images are never silently dropped when the bridge is on** — if a read fails (modlens missing, engine timeout, quota), a short notice replaces the image so the model knows an image exists and can tell the user honestly, plus a once-per-session warning toast with a Set Up action. When auto-provision is pending, the notice asks the user to re-send so the freshly-provisioned engine can read it. The chat request itself never breaks.

- **Default reasoning effort is now `off`** — glm-5.2 and below keep the exact request shape they always had (thinking disabled); glm-5.3 drops from `high` to `low`, which is the official z.ai migration target for disabled thinking and the biggest quota saver on the always-thinking flagship. Pick `high`/`max` when you want full-depth coding reasoning.

### Technical

- New `src/vision/` module family following the repo's pure/wrapper convention: `modlensTypes.ts` (schema v2 types + defensive normalizer), `modlensArgs.ts` (CLI argv + bin resolution), `modlensOutput.ts` (parser + budgeted evidence formatter with prompt-injection trust note), `modlensDoctor.ts` (doctor parser + reuse-target selection), `evidenceCache.ts` (pure LRU/TTL cache) — all `vscode`-free and unit-tested; `visionBridge.ts` is the only VS Code-aware file (request pre-pass, subprocess spawning with timeout/cancellation, 3-way semaphore, npx bypass + auto-provision, sidecar persistence).
- 45 new unit tests (`src/test/vision/`).
- New pure module `src/reasoning.ts` (`resolveReasoningParams`, `isReasoningEffort`, `REASONING_EFFORTS`) — `vscode`-free, doc-evidence-annotated, unit-tested in `src/test/reasoning.test.ts` (generation matrix incl. glm-5.3 variants, glm-5.2 extended values, toggle-only models, non-GLM passthrough). Feature doc: [`doc/reasoning-effort-picker.md`](./doc/reasoning-effort-picker.md).
- Fixed the test npm script glob (`out/test/**/*.test.js` is not recursive under `sh`), so top-level test files (`quota`, `apiKeyState`, `reasoning`) actually run — the full suite is genuinely 151 passing, not 118.

## 0.5.0 — 2026-08-15

### Added

- **GLM-5.3 support** — Z.AI released GLM-5.3, the new flagship: 1M context, 128K max output, coding +50% vs GLM-5.2 on Z.ai Code Bench, open-source SOTA on Terminal-Bench 3.0, and emergent cybersecurity capability (CyberGym 84.5%). The model is bundled at the top of the model list (`glm-5.3`) and is available immediately on the GLM Coding Plan endpoint this extension already uses. Note: Z.AI auto-routes `glm-5.2`/`glm-5.1` requests to GLM-5.3 server-side, so existing selections keep working.

- **`zai.reasoningEffort` setting** (`low` | `high` | `max`, default `high`) — GLM-5.3 removed the ability to disable thinking: `thinking.type: "disabled"` and `reasoning_effort: "none"` are rejected and the request fails. The extension now sends `thinking: { type: "enabled" }` + the configured `reasoning_effort` for GLM-5.3+ (older models keep thinking fully disabled, as before). Reasoning output is still captured and never rendered in chat; enable `zai.debugReasoning` to inspect it.

### Changed

- **Research synthesis model default** — `zai.research.synthesisModel` now defaults to `glm-5.3` (was `glm-5.2`). Research pipeline LLM calls (query planning, chunk summaries) pin `reasoning_effort: "low"` for GLM-5.3+ to stay fast and cheap.

- **Timeout hint + flagship multiplier docs** — the timeout troubleshooting message and 1.5× flagship multiplier comments now mention `glm-5.3` (1M context qualifies automatically).

- **Marketplace metadata** — `displayName` now reads "BYOK 14+ GLM Models", the description leads with GLM-5.3, and `glm-5.3` was added to keywords.

### Documentation

- New research + implementation note: [`doc/glm-5.3-support.md`](./doc/glm-5.3-support.md) — official specs, the always-on-thinking breaking change, request-shape comparison, and the migration decisions taken.

## 0.4.0 — 2026-07-18

### Fixed

- **Diagnostics banner dropped the `setContext` log line** — the first integration test in an isolated `--user-data-dir` environment revealed that the `set 'github.copilot.clientByokEnabled' = true` log line was missing from the activation banner, even though the `setContext` call itself was running. Root cause: the `lines.push(...)` for the setContext result was placed after `channel.appendLine(lines.join("\n"))`, so the line was added to the array after the snapshot had already been flushed. Reordered so the `setContext` block runs before the final `appendLine`. After rebuilding and reinstalling in the fresh env, the line appears in the banner as expected.

### Investigated

- **Z.AI models not appearing in the Copilot Chat model picker on fresh devices** — a user reported that after running `Z.AI: Set API Key` on a second Mac, no Z.AI models appeared in the picker. Investigated by reproducing in an isolated `--user-data-dir` environment. Findings: VS Code's `registerLanguageModelProvider` source (verified in `workbench.desktop.main.js`) requires the vendor id to be present in the `_vendors` map, which is populated **only** from `package.json` `languageModelChatProviders` contributions. Without the declarative contribution, VS Code logs `"Chat model provider uses UNKNOWN vendor zai"` and the programmatic registration silently fails. Conclusion: both paths must coexist — the declarative contribution registers the vendor id, and the programmatic provider supplies the model list. The contribution is **retained**. The root cause on the second Mac was an empty SecretStorage (`zai.apiKey` not set on that machine); SecretStorage is per-device and is not synced by VS Code Settings Sync.

- **Gear icon / "Manage Models…" in the model picker does nothing when clicked** — investigated via VS Code source analysis. The `workbench.action.chat.manage` command has precondition `chatIsEnabled AND (Copilot entitlement OR github.copilot.clientByokEnabled)`. `chatIsEnabled` defaults to `false` and is set to `true` only by GitHub Copilot Chat after the user signs in. On a second device where auth state did not sync, the precondition fails and the gear icon is a silent no-op. The `clientByokEnabled` context key defaults to `true` but is not always set until the Copilot extension first touches the context service.

### Added

- **Activation diagnostics banner** — on activation the extension now writes a one-shot diagnostics block to the `Z.AI` output channel: VS Code version, SecretStorage API key presence/absence, and how many models VS Code reports via `selectChatModels({ vendor: "zai" })` (polled at 0/500/1500 ms because VS Code queries the provider asynchronously). When the API key is missing a user-visible warning toast with a `Set API Key` action button is shown so users know exactly why the picker is empty on a new machine.

- **`provideLanguageModelChatInformation` logging** — the provider now logs to the `Z.AI` output channel when it returns `[]` because the API key is missing, when cancelled, and how many models it advertises to VS Code. Closes the previous blind spot where VS Code silently reported 0 models with no trace.

- **`github.copilot.clientByokEnabled` context key workaround** — when at least one Z.AI model is registered, the extension now explicitly runs `setContext` to set `github.copilot.clientByokEnabled = true`. This satisfies the OR-branch of the `workbench.action.chat.manage` precondition and keeps the gear icon / "Manage Models…" entry in the picker clickable even when the user is not signed in to Copilot (e.g. on a fresh device where Settings Sync did not carry the auth state).

### Documentation

- New section §10 in `doc/vscode-128-byok-utility-model.md` documenting the declarative + programmatic coexistence, the `UNKNOWN vendor` failure mode, and how to use the new activation banner to diagnose "Z.AI missing from picker" reports across devices.

- New section §11 in the same doc with the full VS Code source analysis of the `Manage Models` precondition and the BYOK context key workaround.

- New section §12 in the same doc with the full fresh-env smoke test report (test methodology, 9-row verification matrix, captured activation banner, the bug-discovered-during-test note, files changed, and the final ordered runbook).

- New troubleshooting entry in `README.md` for the "gear icon does nothing" symptom, explaining that the definitive fix is to sign in to GitHub Copilot Chat (free tier is enough).

### Build artifact

```
zai-copilot-chat-0.4.0.vsix (79 files, 208 KB)
SHA-256: 5026a005cebc6470d5a3cddd964ad1524ee183083bbe8f6a773d5da251cdcf8f
```

## 0.3.3 — 2026-07-08

### Fixed

- **VS Code 1.128 utility model auto-fix** — VS Code 1.128 changed the default behavior for BYOK models: background utility flows (chat title generation, commit messages, intent detection) no longer fall back to a Copilot-provided utility model automatically. When neither `chat.byokUtilityModelDefault` nor `chat.utilitySmallModel` is configured, VS Code shows `"No utility model is configured for 'copilot-utility-small' while the selected main agent model is BYOK"`. The extension now **automatically sets** `chat.byokUtilityModelDefault = "mainAgent"` globally on VS Code 1.128+ if no utility model is already configured, so background tasks use the Z.AI BYOK model. A one-time toast confirms what was changed. Existing explicit configurations are never overwritten.

- **Duplicate research participant registration** — `registerResearchFeatures(context)` was accidentally called twice in `activate()`, registering the `@z-research` participant and its output channel twice. Fixed to a single call.

## 0.3.2 — 2026-07-04

### Changed (marketplace SEO + README polish)

- **`displayName`** — now pain-first with model count and hook: `"Z.AI Copilot Chat: BYOK 13+ GLM Models"`.
- **`description`** — rewritten to follow the `[Action] [N] models ([brands]) in [tool]. [Hook]` formula. Now leads with GLM-5.2 1M context, GLM-4.7, free Flash + Vision, and the `@z-research` agent.
- **`keywords`** — expanded from 13 to 32. Added brand-model keywords (`glm-5.2`, `glm-4.7`, `glm-5`, `glm-4.6`, `glm-4.5`, `zhipu`), pain keywords (`free-models`, `free-tier`, `byok`, `bring-your-own-key`), trend keywords (`reasoning`, `thinking`, `agent`, `vision`, `coding-agent`, `1m-context`), and tool keywords (`copilot-chat`, `language-models`, `openai-compatible`).
- **`tags`** — added `["language-models"]` so the extension appears in the `@tag:language-models` search from the [VS Code BYOK blog](https://code.visualstudio.com/blogs/2026/06/18/byok-vscode).
- **`categories`** — expanded from `["AI"]` to `["AI", "Machine Learning", "Education", "Other"]` for broader marketplace visibility.

### Added (README)

- Centered header with emoji, value proposition subtitle, and nav links (Why → Quick Start → Models → Compare → FAQ → Community).
- Badges row: License, VS Code, Z.AI, Models count, Free Tier.
- **"The pitch"** blockquote — pain-first elevator pitch.
- **"Why bother"** feature matrix table with emoji + concrete pricing.
- **"GitHub Copilot vs This Extension"** comparison table (Copilot Free / Pro / Pro+ / This Extension) — social proof + economic value.
- **FAQ** section — 6 objection-handling Q&As (Copilot Pro needed? official? free? web search difference? agent mode? standalone use?).
- **Community** section — issue/PR links, star CTA, marketplace review CTA, cross-promotion to OpenCode Copilot Chat.

## 0.3.1 — 2026-06-27

### Fixed (critical — MCP tools leaked to Copilot Agent)

This release fixes a critical regression where Z.AI's MCP tools (`web_search_prime`, `webReader`) were visible to **all** Copilot Agent sessions, not just `@z-research`. When the user asked Copilot Agent to do research in a normal chat, the agent auto-discovered the tools, spawned sub-agents to invoke them, and got stuck on slow MCP calls.

**What was broken (v0.3.0):**

1. **Global `mcp.json` entries** — The `Z.AI: Setup MCP Servers` command wrote `zai-web-search-prime` and `zai-web-reader` to the user's global `mcp.json`. VS Code's tool infrastructure discovers all servers in `mcp.json` and makes them available to every chat participant, including the default Copilot Agent.

2. **`mcpServerDefinitionProvider` (intermediate attempt)** — The first fix attempt replaced `mcp.json` with a scoped `vscode.lm.registerMcpServerDefinitionProvider`. However, **any** MCP registration — whether via `mcp.json` or via the API — makes the tools discoverable by VS Code's tool infrastructure. There is no "register but hide from Agent" mode. Copilot Agent still auto-discovered and invoked the tools.

**The fix — direct HTTP, zero VS Code MCP registration:**

`McpToolInvoker` now calls the Z.AI Streamable HTTP MCP endpoints **directly via `fetch()`**, completely bypassing VS Code's MCP tool infrastructure:

```
POST https://api.z.ai/api/mcp/web_search_prime/mcp
Content-Type: application/json
Authorization: Bearer <api-key from SecretStorage>

{"jsonrpc":"2.0","method":"tools/call","params":{"name":"web_search_prime","arguments":{...}}}
```

The tools are now **completely invisible** to VS Code's tool infrastructure. Only `@z-research` can invoke them. Regular Copilot Agent chat is 100% unaffected — no sub-agents, no stuck sessions.

**What was removed:**
- `Z.AI: Setup MCP Servers` command (no longer writes `mcp.json`)
- `contributes.mcpServerDefinitionProviders` in `package.json`
- `vscode.lm.registerMcpServerDefinitionProvider` in `index.ts`
- `vscode.lm.invokeTool` and `vscode.lm.tools` in `mcpTools.ts`
- `toolInvocationToken` threading through the orchestrator (no longer needed)
- `resolveToolName()` fuzzy matching (no longer needed — tool names are static)
- `listAvailableTools()` method (no VS Code tool list to query)
- `mcpToolNameResolver.ts` is now dead code (kept for historical reference)

**What was changed:**
- `McpToolInvoker.webSearch()` and `webRead()` now call `fetch()` directly
- `McpToolInvoker.isReady()` is now `async` — checks API key in SecretStorage instead of `vscode.lm.tools`
- `McpToolInvokerOptions` requires a `secrets: vscode.SecretStorage` field
- SSE response parsing for `text/event-stream` responses (Streamable HTTP transport)
- `researchParticipant.ts` updated for async `isReady()` and simpler error message

### Migration
- If you previously ran `Z.AI: Setup MCP Servers`, remove the `zai-web-search-prime` and `zai-web-reader` entries from your `~/Library/Application Support/Code/User/mcp.json` (macOS), `%APPDATA%\Code\User\mcp.json` (Windows), or `~/.config/Code/User/mcp.json` (Linux). The extension now calls the Z.AI MCP HTTP endpoints directly — these servers no longer need to be in the global config.

### Lesson learned
**VS Code MCP infrastructure is globally discoverable.** There is no way to register an MCP server that is visible to one chat participant but hidden from another. If you need scoped MCP tools (only invocable by your extension, not by Copilot Agent), you must call the MCP server's HTTP endpoint directly via `fetch()` and bypass `vscode.lm` entirely.

## 0.3.0 — 2026-06-26

### Added
- **Deep research via `@z-research` chat participant** — orchestrates Z.AI's MCP Web Search and Web Reader tools across multiple iterations to produce cited research reports with hundreds of sources, far beyond Copilot's 2-3 link limit.
- **5-phase orchestrator** — plan queries → parallel search → read top URLs → rank by BM25+recency → map-reduce synthesize with inline `[n]` citations.
- **Real-time progress reporting** — `parallelSearch` is an async generator that yields a phase per completed query, so the chat shows progress as each search finishes instead of one big batch update.
- **`Z.AI: Setup MCP Servers` command** — one-time setup that writes the user's `mcp.json` with Z.AI's official Web Search + Web Reader Streamable HTTP servers. No more dropdown noise from auto-registered MCP servers.
- **Quick / Deep mode** — keyword-based mode detection (`deep`, `thorough`, `comprehensive`, `lengkap`, `menyeluruh` trigger deep mode). Deep mode = up to 100 sources, 5 iterations. Quick mode = ~20 sources, 1-2 iterations.
- **Two-tier caching** — in-memory + persistent workspace cache for search results and read content. TTL configurable via `zai.research.cacheTTL`.
- **Retry with exponential backoff for rate limits** — automatic retry on Z.AI MCP -429 (`Rate limit reached`), with 1s/2s/4s backoff (max 2 retries per call).
- **Per-call timeout** — `withTimeout()` wrapper around `vscode.lm.invokeTool` (30s default). Failed calls return `[]` (search) or stub (read) so a hung query never blocks the whole run.
- **Junk URL filter** — `isJunkUrl()` drops obvious junk patterns (Instagram / TikTok / YouTube / Facebook, asset CDNs, "how to host" guides, regional selection pages) at the candidate stage. Saves up to 30s per junk URL.
- **URL dedup in candidates** — same URL across multiple queries is collapsed via `normalizeUrlForDedupe()` before `webRead` is called.
- **Top-K source cap for synthesis** — only the top 25 most-relevant sources are sent to the synthesis LLM, not all read sources. Bounded chunk count → bounded chunk-summary LLM calls.
- **Quality-first planning & expand prompts** — planner LLM is given criteria for "what makes a good query" (concrete entities, action-oriented, varied phrasings, 3-8 keyword sweet spot) and **gap-analysis context** (top-20 results from previous round) for expansion queries. Generic for all topics, not overfit to any domain.
- **Pure modules for unit testing** — 9 `vscode`-free modules: `mcpToolNameResolver`, `mcpResponseParser`, `mcpInputBuilders`, `mcpRateLimit`, `mcpTimeout`, `junkUrlFilter`, `ranker`, `budget`, `cache`.
- **75 unit tests** — covering BM25 ranking, budget guards, caching, fuzzy MCP tool name resolution, MCP envelope unwrapping, double-encoded JSON parsing, rate limit detection, per-call timeout, input field name contracts, URL dedup, and junk URL filtering.

### Settings
- `zai.research.maxSources` (default `100`) — max sources in deep mode
- `zai.research.maxIterations` (default `5`) — max query-expansion iterations
- `zai.research.concurrency` (default `3`) — parallel MCP calls (safe for rate limit)
- `zai.research.cacheTTL` (default `3600`) — search/read cache TTL in seconds
- `zai.research.synthesisModel` (default `glm-5.2`) — LLM for planning + synthesis
- `zai.research.webSearchToolName` (default `web_search_prime`) — override for VS Code MCP tool name format changes
- `zai.research.webReaderToolName` (default `webReader`) — override for VS Code MCP tool name format changes

### Fixed (during deep research development)
- **"search_query cannot be empty" (-400)** — was sending `{ query, count }` instead of `{ search_query, count }`. Extracted `buildWebSearchInput` / `buildWebReadInput` to a pure module with field-name contract tests.
- **Tool confirmation modal on every call** — was hard-coding `toolInvocationToken: undefined`. Now forwards `request.toolInvocationToken` from the chat request through the orchestrator to `McpToolInvoker`, so VS Code treats calls as user-authorized.
- **"0 URLs considered" despite successful MCP calls** — Z.AI MCP server double-encodes responses (text field value is a stringified JSON array). New `tryJsonParseDeep()` peels up to 3 layers of stringification.
- **Rate limit -429 with no recovery** — added `RateLimitError` detection (regex on `MCP error -429` / `Rate limit`) and exponential backoff in `McpToolInvoker.webSearch`. Also reduced default concurrency from 10 to 3.
- **"MCP not connected" with tools visible** — VS Code exposes MCP tools as `mcp_<server-truncated>_<toolname>` (e.g. `mcp_mcp-web-searc_web_search_prime`), not bare names. New fuzzy name resolver (3 strategies: exact → last-segment with snake/camel conversion → substring).
- **Participant disappeared from `@z` autocomplete** — VS Code chat picker matches on `name`, not `id`. Renamed `research` → `z-research` (kebab-case starting with `z`).
- **Dropdown noise from MCP definition provider** — registering `mcpServerDefinitionProviders` added 4 picker entries. Removed in favor of one-time `zai.setupMcp` command for a single clean `@z-research` entry.
- **"Stuck chat" on hung MCP call** — `vscode.lm.invokeTool` doesn't support `AbortSignal`, so wrapped each call in `withTimeout(thenable, 30s)`. Failed calls return `[]` so the orchestrator continues.
- **40+ LLM calls per research run** — chunk size 8K was too small (25 chunks for 100 sources). Increased to 16K (halves chunk count) and added a top-25 source cap for synthesis. ~60% fewer LLM calls per run.
- **Duplicate sources list in output** — the synthesis LLM already produces a `## Sources` section; the participant handler was appending a second `### Sources` list. Removed the duplicate.
- **Junk URLs wasting 30s timeouts** — Instagram / TikTok / YouTube / asset CDNs / "how to host" guides filtered at the candidate stage before `webRead` is called.

### Removed
- **`zai_webSearch` / `zai_webRead` Language Model Tools** — built in Phase 1, then deleted. The hybrid A+B (tools + participant) approach added picker noise for marginal benefit. Single chat participant UX is cleaner.
- **`zaiApiClient.ts`** — REST API client for Z.AI's `/api/paas/v4/tools/web_search` endpoint. The endpoint doesn't exist for Coding Plan users; we use MCP instead.

### Critical regression — extension would not load (fixed)
- **Extension crashed at activation: `MODULE_NOT_FOUND: p-limit`** — The deep research orchestrator imported `p-limit` from `node_modules`, but `vsce package` does not bundle `node_modules/`. When VS Code loaded the extension, `activate()` → `registerResearchFeatures()` → `require("p-limit")` threw, which took the entire extension host down — no Z.AI models appeared in the Language Models list and no model picker entries were registered.
  **Fix:** inlined a tiny concurrency limiter as `src/research/pLimit.ts` (~40 lines, no npm deps). Removed `p-limit` and `robots-parser` from `dependencies` so the extension is fully self-contained.
- **Model picker regression reverted** — During the deep research work, two non-API fields (`category`, `isUserSelectable`) were stripped from the model info object in `provideLanguageModelChatInformation`. Both are read by VS Code's `chatModelPicker.ts` (though they are not in the public `.d.ts`). Removing them caused the picker to silently switch back to the GitHub Copilot default model whenever the user selected a Z.AI model. Both fields are restored to match commit `ed26b28`.

### Performance (real user runs, 3 iterations)
- **Initial run:** 8 queries · 30 URLs · 11 sources · 1 iteration · 217s
- **Optimized run:** 15 queries · 129 URLs · 25 sources · 2 iterations · 250s (~10× more sources than the built-in Copilot web search)
- **Final (with all optimizations):** 13 queries · 110 URLs · 25 sources · 2 iterations · 214s

### Regressions fixed
- **Model picker regression — non-API fields stripped from `LanguageModelChatInformation`** — The previous build had two regressions from the working v0.2.5/ed26b28 baseline:
  1. **`category: "Z.AI"` and `isUserSelectable: true` were removed** — both are valid fields in VS Code's `LanguageModelChatInformation` (since 1.90). Removing them caused the chat model picker to silently switch back to the GitHub Copilot default model when the user picked a Z.AI model. Both fields are restored.
  2. **`isDefault: true` and a longer tooltip with `toLocaleString()` were added** — the `isDefault` flag and the formatted tooltip were assumed to be safe additions. Either change alone (or together) caused picker misbehaviour. Both are removed.
- **Lesson learned** — `LanguageModelChatInformation` accepts several non-obvious fields (`category`, `isUserSelectable`, `endpointKind`) that are not in the public `.d.ts` but ARE used by the chat model picker. Always test picker behaviour with the real VS Code build before removing or adding fields; the public API reference alone is not enough.

> **See [`doc/deep-research-journey.md`](./doc/deep-research-journey.md) for the full build log** — phases, rolled-back approaches, 25 production bugs with root-cause analysis, and lessons learned for future maintainers.

## 0.2.5 — 2026-06-24

### Fixed
- **Model picker crash on VS Code 1.126** (`a.charAt is not a function`) — the `provideLanguageModelChatInformation()` provider returned `category` as an object `{ label, order }`, but VS Code 1.126's `chatModelPicker.ts` sorts model entries by calling `a.charAt()` on the `category` value, expecting a **string**. Sending an object caused a `TypeError` every time the picker popup was opened, making the dropdown completely unresponsive. The `category` field is now a plain string (`"Z.AI"`).

## 0.2.4 — 2026-06-17

### Added
- **Z.AI Coding Plan quota tracking** — when your API key belongs to a Z.AI Coding Plan subscription, the extension now fetches quota usage from `https://api.z.ai/api/monitor/usage/quota/limit` and displays it in the VS Code status bar. Auto-refreshes every 5 minutes (configurable via `zai.quotaRefreshInterval`). ([PR #2](https://github.com/ltmoerdani/zai-copilot-chat/pull/2) — @nik13513513)
- **Graphical quota tooltip** — hovering the quota status bar item shows a compact, centered SVG donut chart with two concentric rings: the outer ring represents the weekly quota, the inner ring the rolling 5-hour quota. Each ring is colour-coded: blue (normal), yellow (≥80%), red (≥95%). Below the chart: usage percentages and human-readable reset countdowns. ([PR #2](https://github.com/ltmoerdani/zai-copilot-chat/pull/2))
- **Quota status bar indicator** — new `$(graph) Z · NN%` status bar item (right side, priority 95) showing the current 5-hour or weekly quota usage percentage. Click to toggle between views. Background turns yellow at 80% and red at 95%. ([PR #2](https://github.com/ltmoerdani/zai-copilot-chat/pull/2))
- **New commands** — `Z.AI: Show Quota` opens a detailed markdown report of all quota windows; `Z.AI: Toggle Quota View` switches the status bar between 5-hour and weekly display. ([PR #2](https://github.com/ltmoerdani/zai-copilot-chat/pull/2))
- **New settings** — `zai.showQuotaStatusBar` (default `true`) and `zai.quotaRefreshInterval` (default `5` minutes; `0` disables auto-refresh). ([PR #2](https://github.com/ltmoerdani/zai-copilot-chat/pull/2))
- **Quota auth error class** — new `QuotaAuthError` sentinel error (with HTTP status) replaces brittle substring matching in the quota fetch retry loop, so auth failures (401/403) are detected reliably across both `Bearer` and raw-key auth attempts. ([PR #3](https://github.com/ltmoerdani/zai-copilot-chat/pull/3) — @nik13513513)
- **Markdown escaping** — new `escapeMarkdown()` helper safely escapes API-sourced strings (plan level, window names) before interpolating them into the quota tooltip, preventing Markdown injection rendering glitches. ([PR #3](https://github.com/ltmoerdani/zai-copilot-chat/pull/3))
- **Quota test suite** — new `src/test/quota.test.ts` (217 lines, 10 test cases) covering `parseQuotaSnapshot`, `pickHourlyQuota`/`pickWeeklyQuota`, `formatResetCountdown`, `quotaDonutSvg` (including clamping & undefined handling), `escapeMarkdown`, `QuotaAuthError` detection, and `fetchQuotaSnapshot` auth-retry flow with a mocked `globalThis.fetch`. ([PR #3](https://github.com/ltmoerdani/zai-copilot-chat/pull/3))
- **New module** — `src/quota.ts` (389 lines) with full quota parsing, formatting, SVG generation, and fetch logic. ([PR #2](https://github.com/ltmoerdani/zai-copilot-chat/pull/2))

### Changed
- **Status bar fallback** — when quota data is unavailable (no API key, fetch failed), the status bar now shows a persistent `$(graph) Z.AI quota` item with a helpful tooltip instead of hiding silently. ([PR #3](https://github.com/ltmoerdani/zai-copilot-chat/pull/3))
- **Retry loop clarity** — `fetchQuotaSnapshot`'s catch block now uses `isQuotaAuthError()` for branching instead of regex-matching error messages. ([PR #3](https://github.com/ltmoerdani/zai-copilot-chat/pull/3))

## 0.2.3 — 2026-06-14

### Added
- **GLM-5.2** — Z.AI's new flagship model is now bundled and available in the model picker. Features 1M-token context window, 128K max output tokens, and enhanced coding and long-horizon task capabilities. Automatically benefits from the 1.5× timeout multiplier used by all 200K+ context flagship models.

## 0.2.2 — 2026-06-09

### Fixed
- **"messages.content.type is invalid, allowed values: ['text']" (400)** — Z.AI's API rejects content arrays containing non-text parts (e.g. `image_url`). When VS Code sends conversation history containing `LanguageModelDataPart` instances (screenshots, image attachments), the extension previously forwarded them as `image_url` content parts, causing a hard 400 error. The `convertMessage()` function now strips unsupported content types and always produces plain-string content for Z.AI, eliminating the error.

## 0.2.1 — 2026-06-04

### Fixed
- **"Connection timed out after 120000ms" on flagship 200K models** — `glm-5.1`, `glm-5`, `glm-5-turbo`, and `glm-4.7` (200K-context flagship models) frequently timed out on long or cold requests because the default `zai.requestTimeout` (120s) and inactivity window (60s) were too aggressive for their cold-start latency.
- **Per-model timeout scaling** — the connection timeout and inactivity timer now auto-scale to **1.5×** for 200K-context flagship models (so a 180s base becomes 270s connection / 135s inactivity), while smaller 128K models keep 1× scaling. Effective ceiling is clamped to 300000ms (5 min) as the hard upper bound.
- **Inactivity timer floor raised to 90s** — the minimum inactivity window is now 90s (was 30s), so a slow first-token or large-context prefill won't kill the request mid-stream. Maximum is 180s.
- **Default `zai.requestTimeout` raised from 120000 → 180000ms** — 3 minutes is the new default, which is more realistic for flagship Z.AI models on busy or cold sessions.
- **Improved timeout error message** — when a timeout occurs, the error now includes a concrete hint when a flagship model is in use, and lists four actionable steps: (1) retry, (2) raise `zai.requestTimeout`, (3) try `glm-4.5-flash`, or (4) clear chat history.
- **Timeout-config logging** — each request now logs `[Timeout config: model=X flagship=Y multiplier=Z× connectionTimeout=…]` to the Z.AI Output channel, so you can see exactly which budget was applied per request.

## 0.2.0 — 2026-06-04

### Added
- **Token usage tracking** — each Z.AI API response now captures prompt, completion, and total token counts from the streaming response's final usage event
- **Usage status bar** — new `zai.showUsageStatusBar` setting (default `true`) shows a compact token summary in the VS Code status bar after each response (format: `Z.AI N→M (total) tok`). Hover to see full breakdown including cached tokens and model name.
- **Usage data emission** — token usage is emitted as `LanguageModelDataPart` into the Copilot Chat response stream. Includes both Copilot-native `usage` MIME type and Z.AI-specific `application/vnd.zai.usage+json`.
- **Experimental Copilot Chat context indicator** — new `zai.experimentalContextIndicator` setting (default `false`, opt-in) attempts to inject real Z.AI token usage into the Copilot Chat footer context display. Uses VS Code internal APIs and may break across updates.
- **Usage logging** — each request logs `[usage]` and `[response-summary]` lines to the Z.AI Output channel for diagnostics.

### Changed
- **Status bar auto-update** — the Z.AI status bar appears on the right side (priority 95) only after a response is received, and resets on new request start
- **Config change reactivity** — the extension now listens for `onDidChangeConfiguration` to toggle the status bar and experimental context indicator in real time

## 0.1.2 — 2026-05-31

### Changed
- **Extension icon redesigned** — replaced generic `</>` code symbol with a bold **Z** lettermark using the Z.AI brand gradient (violet → indigo → cyan) on a dark purple background, with a glow halo and cyan accent dot referencing the "Z." brand mark
- **Request timeout** — configurable timeout (default 120s) via `zai.requestTimeout` setting. Prevents requests from hanging indefinitely when the Z.AI API is slow or unresponsive.
- **Automatic retry with exponential backoff** — transient errors (network failure, timeout, 5xx, 429) are automatically retried up to `zai.maxRetries` times (default 2) with backoff: 1s → 2s → capped 10s.
- **Error classification** — `isRetryableError()` / `isNonRetryableHttpError()` helpers distinguish between transient and permanent errors. Client 4xx errors (except 429) are never retried. 5xx and 429 are retried.
- **New settings** — `zai.requestTimeout` (10,000–300,000ms) and `zai.maxRetries` (0–5) added to VS Code configuration.

### Fixed
- **"fetch failed" with no recovery** — network-level errors (connection reset, DNS failure, server timeout) previously crashed the request immediately. Now they are retried with backoff before surfacing to the user.
- **5-minute silent hangs** — `fetch()` previously had no timeout, so a hanging Z.AI API could block for up to ~5 minutes (VS Code's internal timeout). Now defaults to 120s with a clear `TimeoutError`.

## 0.1.1 — 2026-05-24

### Fixed
- **Context window overflow** — `advertisedMaxInputTokens` was inflated (328K) beyond the actual Z.AI model limit (200K), causing VS Code to delay conversation compaction until too late, resulting in repeated "Recovered from a request error" and "Sorry, no response was returned" failures during long chat sessions
- Corrected `modelLimits()` calculation: `advertisedMaxInputTokens = contextWindow - outputReserve` (184K for GLM-5/5.1) instead of `contextWindow + maxOutputTokens - UI_RESERVE`
- Replaced `UI_OUTPUT_TOKEN_RESERVE` (8K) with `OUTPUT_TOKEN_RESERVE` (16K) for safer compaction threshold
- **Corrected all model context windows and max output tokens** to match official [Z.AI docs](https://docs.bigmodel.cn/cn/guide/start/model-overview) — previously all values were inflated (e.g. 204,800 instead of 200,000 for context, 131,072 instead of 128,000 for output)
- **Added missing models** to `MODEL_LIMITS` and `BUNDLED_MODELS`: `glm-5-turbo`, `glm-4.6`, `glm-4.5`, `glm-4.5-airx`
- `DEFAULT_MODEL_LIMITS` fallback reduced from 204,800/131,072 to 128,000/128,000 (safe conservative default)

### Added
- **Request-time token budgeting** — estimates input tokens before each API call and dynamically adjusts `max_tokens` to fit within the context window (`min(maxOutputTokens, contextWindow - inputTokens)`)
- `estimateTotalTokens()` helper — counts tokens across text, tool calls, and reasoning content
- **Token budget logging** — each request logs `input≈N maxOut=M contextWindow=W` to the Z.AI Output channel
- **Overflow warning** — logs a `WARNING` when estimated input tokens approach or exceed the context window

### Model specs (from [Z.AI docs](https://docs.bigmodel.cn/cn/guide/start/model-overview))
| Model | Context | Max Output |
|---|---|---|
| GLM-5.1 / 5 / 5-Turbo / 4.7 / 4.6 | 200K | 128K |
| GLM-4.5 / 4.5-Air / 4.5-AirX / 4.5-Flash | 128K | 96K |
| GLM-5V-Turbo | 200K | 128K |
| GLM-4.6V / 4.6V-Flash | 128K | 32K |

## 0.1.0 — 2026-05-14

### Added
- Initial release of **Z.AI Copilot Chat** on VS Code Marketplace
- Z.AI GLM models registered via Language Model Chat Provider API
- Live model list fetched from Z.AI API on activation
- Bundled fallback model metadata table (context window + max output tokens per model)
- OpenAI-compatible chat completions endpoint with streaming support
- Tool-calling support for Copilot Agent mode
- **Vision/image support** — GLM-5V-Turbo, GLM-4.6V, and GLM-4.6V-Flash can receive images from Copilot Chat
- `Z.AI: Manage Provider` command — manage API key, refresh models, test connection
- `Z.AI: Set API Key` command — stores API key in VS Code Secret Storage
- `Z.AI: Diagnostics` command — renders a markdown report of all registered models
- Settings: `zai.temperature`, `zai.maxTokens`, `zai.maxInputTokens`, `zai.debugReasoning`
- Per-model token limit overrides via `zai.maxInputTokens` and `zai.maxTokens`
- `thinking: { type: "disabled" }` for GLM models to ensure normal text output
