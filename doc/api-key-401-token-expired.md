# Patch: `401 token expired or incorrect` on Every Z.AI Request After Updating the API Key

> **Status:** ✅ RESOLVED
> **Date:** September 14, 2026
> **Extension version:** 0.6.4 (regression introduced in 0.6.3)
> **Severity:** Critical — chat, model list, quota and connection test all failed with a generic 401 the moment the key store was touched
> **Root Cause:** `provideLanguageModelChatInformation` persisted `options.configuration.apiKey` — whatever VS Code resolved for the BYOK group — into this extension's `SecretStorage` on every model refresh, while `provideLanguageModelChatResponse` preferred `SecretStorage` over every other source. A single unresolved/foreign value therefore replaced the user's real key and was then used for every request.

---

## Table of Contents

1. [Summary](#1-summary)
2. [Symptom](#2-symptom)
3. [Evidence](#3-evidence)
4. [Root Cause](#4-root-cause)
5. [What `token expired or incorrect` Actually Means](#5-what-token-expired-or-incorrect-actually-means)
6. [Fix](#6-fix)
7. [Recovery for Affected Users](#7-recovery-for-affected-users)
8. [Prevention](#8-prevention)

---

## 1. Summary

After 0.6.3 made the Z.AI group actions in **Chat → Language Models** functional, updating the API key through VS Code appeared to succeed ("the key can be updated and saved") but every request then failed:

```
Reason: Z.AI API request failed (401):
{"error":{"code":"401","message":"token expired or incorrect"}}
```

Two independent defects combined:

1. **The extension wrote VS Code's key into its own key store.** `provideLanguageModelChatInformation` read `options.configuration.apiKey` and stored it into `SecretStorage` ("so it survives restarts"), overwriting whatever was there. Since `provideLanguageModelChatResponse` resolved keys as `SecretStorage ?? byok ?? cachedModelKey`, that written value immediately became the key for **all** requests.
2. **The extension wrote a BYOK group whose secret VS Code could never read.** `ensureLanguageModelsGroup()` mirrored the key with `context.secrets.store("chat.lm.secret.zai-…")` and referenced it as `${input:chat.lm.secret.zai-…}`. Extension secrets are namespaced, so VS Code's application-scoped resolver returned `undefined` for it — the group's configuration was unresolvable by construction.

The net effect: a value the extension does not control, never validated, could replace the user's key and only manifest as an opaque 401.

## 2. Symptom

| Surface | Behaviour |
|---|---|
| Chat request | `401 {"code":"401","message":"token expired or incorrect"}` |
| Model list | `Model list endpoint returned 401, using bundled fallback` |
| Quota status bar | `Refreshed quota: (no fields)` |
| Language Models dialog | Key can be entered and saved, with no error |

The model list falling back to `BUNDLED_MODELS` is why the picker still showed 15 models and the failure looked like a chat-only problem.

## 3. Evidence

### 3.1 The stored key changed length mid-session

Output channel (`~/Library/Application Support/Code/logs/<session>/window*/exthost/**/*-Z.AI.log`):

```
[activate] SecretStorage "zai.apiKey": present (len=49)   ← every activation, Sep 9 → Sep 13
[activate] SecretStorage "zai.apiKey": present (len=32)   ← window62 @18:42Z, window65 @18:54Z
```

181 activation records logged `len=49` (a real Z.AI key is `<32-char id>.<16-char secret>` = 49). The `len=32` readings appear only in windows running the 0.6.3 build, and every one of those windows logs 401s. The 49-character key worked earlier the same day (quota refreshed normally at 08:11Z).

### 3.2 Every endpoint failed with the same generic body

`Model list endpoint returned 401` and `Refreshed quota: (no fields)` appear alongside the chat 401 — i.e. the *value being sent* was rejected, not the request shape.

### 3.3 The mirrored secret landed in the wrong namespace

`state.vscdb` (VS Code global storage) shows two distinct key formats:

```
secret://chat.lm.secret.-7242db30                                          ← VS Code's own (application scope)
secret://{"extensionId":"ltmoerdani.zai-copilot-chat",
          "key":"chat.lm.secret.zai-1a09c0f5e9b"}                          ← written by ensureLanguageModelsGroup()
```

`0x1a09c0f5e9b` decodes to `2026-09-13T18:37:28Z` — the moment the extension created its own `zai` group. VS Code resolves placeholders with `_secretStorageService.get(name)` against the **un-namespaced** key, so the extension's mirrored secret was unreadable by design.

### 3.4 Stored-value sizes in `state.vscdb`

Ciphertext sizes cluster exactly by plaintext length:

| Bytes | Secrets | Plaintext |
|---|---|---|
| 83 | Cline / OpenCode Go / Zen / ZenMux group secrets | ~64+ chars |
| 67 | `kilocode.zaiApiKey`, `ryosuke-asano…zai.apiKey`, `oaicopilot.apiKey.zai`, **the extension's mirrored secret (49-char key)** | ~49 chars |
| 51 | `chat.lm.secret.-7242db30` (VS Code's Z.AI group), **`ltmoerdani.zai-copilot-chat` → `zai.apiKey`**, `chat.lm.secret.-1789e22a` | ~32-33 chars |

Two conclusions:

- Three unrelated extensions hold ~49-character Z.AI keys — the documented `id.secret` shape.
- This profile's Z.AI key store and the VS Code group secret are **the same length and in the short bucket**, i.e. the extension's store holds the value that came through VS Code's group — not the user's 49-character key.

### 3.5 Ruled out

| Hypothesis | Verdict |
|---|---|
| Z.AI rotated/expired the key | ❌ API keys have no expiry; the same key worked hours earlier |
| Wrong endpoint | ❌ `https://api.z.ai/api/coding/paas/v4` matches the Coding Plan docs |
| Malformed request body | ❌ the *model list* endpoint is a plain `GET /models` and also 401s |
| Quota/plan exhausted | ❌ that returns `429`/error `1113`, not `401` |

## 4. Root Cause

```ts
// 0.6.3 — provideLanguageModelChatInformation
let apiKey = opts?.configuration?.apiKey?.trim() || undefined;   // ← whatever VS Code resolved
...
if (apiKey) {                                                   // ← no validation at all
  const existing = await this.context.secrets.get(SECRET_KEY);
  if (existing !== apiKey) {
    await this.context.secrets.store(SECRET_KEY, apiKey);       // ← overwrites the user's key
  }
}

// provideLanguageModelChatResponse
const secretApiKey = await this.context.secrets.get(SECRET_KEY);
const apiKey = secretApiKey ?? this.apiKeysByModelId.get(model.id);   // ← SecretStorage always wins
```

Any value VS Code hands over — including one produced by a group whose secret this extension cannot read — becomes the single key used everywhere. Combined with `ensureLanguageModelsGroup()` writing an unresolvable `${input:chat.lm.secret.*}` placeholder, the regression was self-inflicted: the extension created the very condition that fed it a bad value.

## 5. What `token expired or incorrect` Actually Means

Z.AI documents four 401 cases on the general endpoint — `1000` "Authentication Failed", `1001` "Authentication parameter not received", `1003` "Authentication Token expired", `1005` "Need Two-Factor Authentication" (`docs.z.ai/api-reference/api-code.md`). The coding endpoint instead returns a bare `{"error":{"code":"401","message":"token expired or incorrect"}}`.

Probing the coding endpoint with four malformed tokens reproduces that exact body every time:

| Token sent | Response |
|---|---|
| `${input:chat.lm.secret.104ec641}` | `401 {"code":"401","message":"token expired or incorrect"}` |
| `abcdef0123456789abcdef0123456789` | identical |
| `chat.lm.secret.104ec641` | identical |
| `${input:chat.lm.secret.-7242db30}` | identical |

So the message is Z.AI's generic "this token is not a valid key" response. **Z.AI API keys do not expire** — only the optional JWT auth mode carries an `exp` (`payload = {"api_key": id, "exp": …}`, `docs.z.ai/guides/develop/http/introduction`), and key rotation is a manual action in the console.

## 6. Fix

`src/apiKeyPolicy.ts` (new, pure, unit-tested):

- `describeApiKey()` / `isPlausibleApiKey()` — length, `id.secret` shape, whitespace and placeholder detection, plus a log-safe SHA-256 fingerprint prefix. A `${input:…}` / `chat.lm.secret` value is **never** storable or sendable.
- `describeApiKeyProblem()` — turns a shape into one actionable sentence ("32 characters with no `.` separator — that is the first half of a Z.AI key, so it looks truncated").
- `decideByokAdoption()` — adopts a BYOK key only when it is new information (first time seen, or changed since last seen). Re-reads of the same group value are ignored, and a prompt-entered key is protected from being overwritten by `markExtensionWrite()`.

`src/extension.ts`:

- `storeApiKey()` is the single write path for `zai.apiKey`; it refuses unusable values and records the source.
- `resolveRequestApiKey()` validates **every** candidate (`SecretStorage` → BYOK → model cache) and reports which source and shape were used, so the request path can no longer send an unchecked value.
- 401/403 responses (chat and model list) now name the rejected key's length, dot-presence and fingerprint, and state that Z.AI keys do not expire.
- `ensureLanguageModelsGroup()`, its activation hook and all `chatLanguageModels.json` I/O are **removed**; the group is created only through VS Code's own `+ Add Models…` flow, which is the only path that produces a resolvable secret.
- New `Z.AI: Show stored key info` and `Z.AI: Forget stored API key` actions; activation diagnostics print the shape instead of a bare length.

## 7. Recovery for Affected Users

1. Run **`Z.AI: Set / Update API Key`** and paste the current key from the Z.AI console — the prompt validates it and reports its length/shape on save.
2. If requests still fail, run **`Z.AI: Show stored key info`** and compare the reported length with the key in the console (a genuine key is ~49 characters and contains a dot).
3. Use **`Z.AI: Forget stored API key`** if you want to clear the store completely before re-entering, or delete the Z.AI group in **Language Models** and re-add it with `+ Add Models…`.

## 8. Prevention

- **Validated write path.** No value reaches the key store without passing `isPlausibleApiKey()`.
- **One writer per concern.** The BYOK group belongs to VS Code; this extension never writes `chatLanguageModels.json` again.
- **Change-detected adoption.** A BYOK key replaces the stored key only when it changes, so neither store can silently win over a newer value from the other.
- **Diagnosable failures.** Key length, shape and fingerprint are logged at activation, on 401, and on demand. The `len=49 → len=32` transition that took hours to reconstruct from logs is now visible at a glance.
- **Regression tests.** `src/test/apiKeyPolicy.test.ts` pins placeholder rejection, the 32-character truncated-key assessment, stale-value protection and the corrupt-state coercion path.
