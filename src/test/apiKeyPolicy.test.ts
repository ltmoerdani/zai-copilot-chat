/**
 * Unit tests for the API-key policy.
 *
 * CONTRACT: `apiKeyPolicy.ts` is pure (no `vscode` import), so these run under
 * plain `node:test` like the other pure-module suites.
 *
 * Regression anchors: the 2026-09-14 401 incident — a 49-character key was
 * replaced in SecretStorage by a 32-character value that VS Code handed over,
 * after which the models/quota/chat endpoints all answered
 * `{"error":{"code":"401","message":"token expired or incorrect"}}`.
 * The rules asserted here exist to make that value unwritable and, when it is
 * already stored, to describe it well enough to act on.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";

import {
  MAX_API_KEY_LENGTH,
  MIN_API_KEY_LENGTH,
  coerceByokAdoptionState,
  decideByokAdoption,
  describeApiKey,
  describeApiKeyProblem,
  fingerprintApiKey,
  formatApiKeyShape,
  initialByokAdoptionState,
  isPlausibleApiKey,
  markExtensionWrite,
  markKeyForgotten,
} from "../apiKeyPolicy.js";

/** The user's real key shape: `<32-char id>.<16-char secret>`. */
const REAL_KEY = `${"a1b2c3d4".repeat(4)}.${"f9e8d7c6b5a49382"}`;

// ---------------------------------------------------------------------------
// isPlausibleApiKey
// ---------------------------------------------------------------------------
test("accepts a documented-shaped Z.AI key", () => {
  assert.equal(REAL_KEY.length, 49);
  assert.equal(isPlausibleApiKey(REAL_KEY), true);
});

test("rejects empty, whitespace-only and missing values", () => {
  for (const value of ["", "   ", undefined, null]) {
    assert.equal(isPlausibleApiKey(value), false, `rejects ${JSON.stringify(value)}`);
  }
});

test("rejects unresolved VS Code secret placeholders", () => {
  // Both the full placeholder and its bare secret name must never be stored.
  for (const value of [
    "${input:chat.lm.secret.-7242db30}",
    "${input:chat.lm.secret.zai-1a09c0f5e9b}",
    "chat.lm.secret.-7242db30",
    "${input:someOtherVariable}",
  ]) {
    assert.equal(isPlausibleApiKey(value), false, `rejects ${value}`);
  }
});

test("rejects values containing inner whitespace or newlines", () => {
  assert.equal(isPlausibleApiKey(`${REAL_KEY}\n`), true, "trailing newline is trimmed");
  assert.equal(isPlausibleApiKey(`${REAL_KEY.slice(0, 20)} ${REAL_KEY.slice(20)}`), false);
});

test("rejects values outside the plausible length range", () => {
  assert.equal(isPlausibleApiKey("a".repeat(MIN_API_KEY_LENGTH - 1)), false);
  assert.equal(isPlausibleApiKey("a".repeat(MIN_API_KEY_LENGTH)), true);
  assert.equal(isPlausibleApiKey("a".repeat(MAX_API_KEY_LENGTH)), true);
  assert.equal(isPlausibleApiKey("a".repeat(MAX_API_KEY_LENGTH + 1)), false);
});

// ---------------------------------------------------------------------------
// describeApiKey
// ---------------------------------------------------------------------------
test("describes a real key without exposing it", () => {
  const shape = describeApiKey(REAL_KEY);
  assert.equal(shape.present, true);
  assert.equal(shape.length, 49);
  assert.equal(shape.hasDot, true);
  assert.equal(shape.matchesZaiShape, true);
  assert.equal(shape.plausible, true);
  assert.equal(shape.looksLikePlaceholder, false);
  assert.equal(shape.fingerprint.length, 12);
  assert.ok(!REAL_KEY.includes(shape.fingerprint));
  assert.ok(!formatApiKeyShape(shape).includes(REAL_KEY));
});

test("fingerprints are stable and value-dependent", () => {
  assert.equal(fingerprintApiKey(REAL_KEY), fingerprintApiKey(` ${REAL_KEY} `));
  assert.notEqual(fingerprintApiKey(REAL_KEY), fingerprintApiKey(`${REAL_KEY}x`));
  assert.equal(fingerprintApiKey(undefined), "");
});

// ---------------------------------------------------------------------------
// describeApiKeyProblem — the incident's error text
// ---------------------------------------------------------------------------
test("flags the 32-character truncated value seen in the incident", () => {
  const shape = describeApiKey("a1b2c3d4".repeat(4)); // 32 chars, no dot
  assert.equal(shape.length, 32);
  assert.equal(shape.hasDot, false);
  assert.equal(shape.plausible, true, "length alone is plausible — the shape is the tell");
  const problem = describeApiKeyProblem(shape);
  assert.ok(problem && /truncated/.test(problem), `got: ${problem}`);
});

test("flags a placeholder as the problem before anything else", () => {
  const shape = describeApiKey("${input:chat.lm.secret.104ec641}");
  const problem = describeApiKeyProblem(shape);
  assert.ok(problem && /placeholder/.test(problem), `got: ${problem}`);
});

test("reports no problem for a well-formed key", () => {
  assert.equal(describeApiKeyProblem(describeApiKey(REAL_KEY)), undefined);
});

// ---------------------------------------------------------------------------
// BYOK adoption policy
// ---------------------------------------------------------------------------
const KEY_A = "a".repeat(32) + "." + "b".repeat(16);
const KEY_B = "c".repeat(32) + "." + "d".repeat(16);
const FP_A = fingerprintApiKey(KEY_A);
const FP_B = fingerprintApiKey(KEY_B);

test("adopts the first BYOK key (user configured Z.AI in Language Models)", () => {
  const decision = decideByokAdoption(initialByokAdoptionState(), FP_A);
  assert.equal(decision.adopt, true);
  assert.equal(decision.reason, "first-byok-key");
  assert.equal(decision.state.appliedSource, "byok");
  assert.equal(decision.state.appliedFingerprint, FP_A);
});

test("adopts a changed BYOK key (user updated the key in VS Code)", () => {
  const first = decideByokAdoption(initialByokAdoptionState(), FP_A);
  const second = decideByokAdoption(first.state, FP_B);
  assert.equal(second.adopt, true);
  assert.equal(second.reason, "byok-key-changed");
  assert.equal(second.state.appliedFingerprint, FP_B);
});

test("does not re-adopt an unchanged BYOK key over an extension-prompt key", () => {
  // 1. VS Code supplies KEY_A once → adopted.
  const adopted = decideByokAdoption(initialByokAdoptionState(), FP_A).state;
  // 2. User replaces the key through the extension's own prompt.
  const afterPrompt = markExtensionWrite(adopted, FP_B);
  assert.equal(afterPrompt.appliedSource, "extension");
  assert.equal(afterPrompt.appliedFingerprint, FP_B);
  // 3. VS Code re-reads the same stale group key on every model refresh.
  const again = decideByokAdoption(afterPrompt, FP_A);
  assert.equal(again.adopt, false);
  assert.equal(again.reason, "unchanged-byok-value");
  assert.equal(again.state.appliedFingerprint, FP_B, "the user's key must survive");
});

test("ignores one unseen BYOK value when the prompt ran before any BYOK read", () => {
  const afterPrompt = markExtensionWrite(initialByokAdoptionState(), FP_A);
  assert.equal(afterPrompt.suppressByokUntilChanged, true);
  // The pre-existing group key arrives afterwards…
  const suppressed = decideByokAdoption(afterPrompt, FP_B);
  assert.equal(suppressed.adopt, false);
  assert.equal(suppressed.reason, "suppressed-after-extension-write");
  assert.equal(suppressed.state.appliedFingerprint, FP_A);
  // …but a genuine later change is adopted again.
  const changed = decideByokAdoption(suppressed.state, "e".repeat(12));
  assert.equal(changed.adopt, true);
});

test("is a no-op when the BYOK value already equals the applied key", () => {
  const state = { ...initialByokAdoptionState(), appliedSource: "byok" as const, appliedFingerprint: FP_A };
  const decision = decideByokAdoption(state, FP_A);
  assert.equal(decision.adopt, false);
  assert.equal(decision.reason, "same-key");
});

test("forgetting the key clears the applied fingerprint but remembers the BYOK value", () => {
  const adopted = decideByokAdoption(initialByokAdoptionState(), FP_A).state;
  const forgotten = markKeyForgotten(adopted);
  assert.equal(forgotten.appliedSource, "none");
  assert.equal(forgotten.appliedFingerprint, "");
  assert.equal(forgotten.seenByokFingerprint, FP_A);
  // After a reset the next BYOK value is genuinely new information.
  assert.equal(decideByokAdoption(forgotten, FP_A).adopt, false);
  assert.equal(decideByokAdoption(forgotten, FP_B).adopt, true);
});

test("coerces corrupt persisted state back to a safe default", () => {
  assert.deepEqual(coerceByokAdoptionState(undefined), initialByokAdoptionState());
  assert.deepEqual(coerceByokAdoptionState("nonsense"), initialByokAdoptionState());
  assert.deepEqual(coerceByokAdoptionState({ appliedSource: "evil" }), initialByokAdoptionState());
  const partial = coerceByokAdoptionState({ appliedSource: "byok", appliedFingerprint: FP_A });
  assert.equal(partial.appliedSource, "byok");
  assert.equal(partial.appliedFingerprint, FP_A);
  assert.equal(partial.seenByokFingerprint, "");
});
