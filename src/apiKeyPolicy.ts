/**
 * API-key validation, fingerprinting and BYOK adoption policy.
 *
 * WHY THIS EXISTS (incident 2026-09-14, v0.6.3 → v0.6.4)
 * ------------------------------------------------------
 * 0.6.3 started persisting `options.configuration.apiKey` — the key VS Code
 * resolves for a BYOK provider group — into this extension's SecretStorage
 * (`zai.apiKey`), while `provideLanguageModelChatResponse` still *prefers*
 * SecretStorage over every other source. That made SecretStorage a write-target
 * for a value the extension does not control, with no validation. Consequences
 * observed in the field:
 *
 *   [activate] SecretStorage "zai.apiKey": present (len=49)   ← real key
 *   ... same session, later window ...
 *   [activate] SecretStorage "zai.apiKey": present (len=32)   ← value replaced
 *   Model list endpoint returned 401, using bundled fallback
 *   ERROR model=glm-5.3-flash: Z.AI API request failed (401):
 *     {"error":{"code":"401","message":"token expired or incorrect"}}
 *
 * Every Z.AI endpoint (models, quota, chat) failed from that moment, because
 * every request reads that one stored value. Z.AI API keys do not expire
 * (only the optional JWT auth mode does — docs.z.ai "HTTP API Calls" shows
 * `id, secret = apikey.split(".")` plus an explicit `exp` for JWT only), and
 * the coding endpoint answers *any* unrecognised token with that same generic
 * body (verified by probing four malformed tokens). So the message means
 * "this is not a valid key", not "your key expired".
 *
 * The rules below keep that class of failure out of the key store:
 *
 *  1. Never store or send a value that cannot be a Z.AI API key — most
 *     importantly an unresolved `${input:chat.lm.secret.*}` placeholder.
 *     VS Code's own group secrets live in the *application* secret namespace
 *     (`secret://chat.lm.secret.<hex>`), which an extension cannot write;
 *     `context.secrets.store("chat.lm.secret.x", …)` writes the
 *     *extension-scoped* namespace instead (`secret://{"extensionId":…}`), so
 *     such a mirrored secret is unreadable by VS Code and an extension-written
 *     group can never resolve. Any placeholder reaching us is therefore
 *     unresolved by definition.
 *  2. Adopt a BYOK key only when it actually *changes*. A stale group key that
 *     is re-read on every model refresh must not overwrite a key the user just
 *     entered through the extension's own prompt.
 *
 * This module is pure (no `vscode` import) so the rules stay unit-testable.
 */
import { createHash } from "node:crypto";

/** Shape/fingerprint of a candidate key. Never contains the key itself. */
export interface ApiKeyShape {
  /** True when a non-empty value was supplied. */
  present: boolean;
  /** Length of the trimmed value. */
  length: number;
  /** True when the value contains a "." separator (Z.AI keys are `id.secret`). */
  hasDot: boolean;
  /** True when the value matches Z.AI's documented `id.secret` shape. */
  matchesZaiShape: boolean;
  /** True when the value looks like an unresolved VS Code secret placeholder. */
  looksLikePlaceholder: boolean;
  /** True when the value contains whitespace after trimming. */
  hasInnerWhitespace: boolean;
  /** Short, non-reversible fingerprint (first 12 hex chars of SHA-256). */
  fingerprint: string;
  /** `true` when the value may be stored/sent; see {@link isPlausibleApiKey}. */
  plausible: boolean;
}

/** Minimum plausible key length. A real Z.AI key is far longer (~49 chars). */
export const MIN_API_KEY_LENGTH = 16;
/** Maximum plausible key length (guards against pasted blobs). */
export const MAX_API_KEY_LENGTH = 256;

const PLACEHOLDER_PATTERN = /\$\{|input:|chat\.lm\.secret/i;

/** `id.secret` where both halves are non-empty token characters. */
const ZAI_KEY_PATTERN = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

/** Short fingerprint of a key. Deterministic, non-reversible, log-safe. */
export function fingerprintApiKey(value: string | undefined | null): string {
  const trimmed = value?.trim();
  if (!trimmed) {
    return "";
  }
  return createHash("sha256").update(trimmed, "utf8").digest("hex").slice(0, 12);
}

/**
 * A value may be stored/sent only when it is a real-looking secret: non-empty,
 * free of whitespace, not a placeholder, and within a sane length range.
 *
 * Deliberately permissive about the `id.secret` shape (returned separately as
 * {@link ApiKeyShape.hasDot}) because Z.AI has shipped more than one key format
 * across plans; a missing dot is reported to the user, not used as a hard gate.
 */
export function isPlausibleApiKey(value: string | undefined | null): boolean {
  const trimmed = value?.trim();
  if (!trimmed) {
    return false;
  }
  if (trimmed.length < MIN_API_KEY_LENGTH || trimmed.length > MAX_API_KEY_LENGTH) {
    return false;
  }
  if (/\s/.test(trimmed)) {
    return false;
  }
  return !PLACEHOLDER_PATTERN.test(trimmed);
}

/** Describe a candidate key without ever exposing it. */
export function describeApiKey(value: string | undefined | null): ApiKeyShape {
  const trimmed = value?.trim() ?? "";
  const present = trimmed.length > 0;
  return {
    present,
    length: trimmed.length,
    hasDot: trimmed.includes("."),
    matchesZaiShape: ZAI_KEY_PATTERN.test(trimmed),
    looksLikePlaceholder: PLACEHOLDER_PATTERN.test(trimmed),
    hasInnerWhitespace: /\s/.test(trimmed),
    fingerprint: fingerprintApiKey(trimmed),
    plausible: isPlausibleApiKey(trimmed),
  };
}

/** Single-line, log-safe description of a key. */
export function formatApiKeyShape(shape: ApiKeyShape, source?: string): string {
  if (!shape.present) {
    return `${source ? `${source}: ` : ""}MISSING`;
  }
  const flags = [
    `len=${shape.length}`,
    `dot=${shape.hasDot ? "yes" : "no"}`,
    `fp=${shape.fingerprint}`,
  ];
  if (shape.looksLikePlaceholder) {
    flags.push("PLACEHOLDER");
  }
  if (shape.hasInnerWhitespace) {
    flags.push("HAS-WHITESPACE");
  }
  return `${source ? `${source}: ` : ""}${flags.join(" ")}`;
}

/**
 * Explain why a stored key is unusable, in terms the user can act on — or
 * `undefined` when the value looks fine. Used for error banners and 401 hints.
 */
export function describeApiKeyProblem(shape: ApiKeyShape): string | undefined {
  if (!shape.present) {
    return "no API key is stored";
  }
  if (shape.looksLikePlaceholder) {
    return "the stored value is an unresolved VS Code secret placeholder, not a key";
  }
  if (shape.hasInnerWhitespace) {
    return "the stored value contains whitespace";
  }
  if (shape.length < MIN_API_KEY_LENGTH) {
    return `the stored value is only ${shape.length} characters long`;
  }
  if (shape.length > MAX_API_KEY_LENGTH) {
    return `the stored value is ${shape.length} characters long, longer than any Z.AI key`;
  }
  if (!shape.hasDot && isLeftHalfOfZaiKey(shape.length)) {
    return (
      `the stored value is ${shape.length} characters with no "." separator — ` +
      "that is the first half of a Z.AI key (`id.secret`), so it looks truncated"
    );
  }
  if (!shape.matchesZaiShape) {
    return 'the stored value has no "." separator; Z.AI keys look like `id.secret`';
  }
  return undefined;
}

/** A Z.AI key's `id` half is 32 characters; `id.secret` is ~49. */
function isLeftHalfOfZaiKey(length: number): boolean {
  return length === 32;
}

// ---------------------------------------------------------------------------
// BYOK adoption policy
// ---------------------------------------------------------------------------

/** Which store the currently applied key came from. */
export type ApiKeySource = "extension" | "byok" | "none";

/**
 * Persisted adoption state.
 *
 * `appliedFingerprint` is the key currently in SecretStorage.
 * `seenByokFingerprint` is the last BYOK value observed, adopted or not — the
 * signal that distinguishes "the user changed the key in VS Code" from "VS Code
 * re-read the same stale group key".
 */
export interface ByokAdoptionState {
  appliedSource: ApiKeySource;
  appliedFingerprint: string;
  seenByokFingerprint: string;
  /** See {@link markExtensionWrite}: ignore the next unseen BYOK value once. */
  suppressByokUntilChanged: boolean;
}

export function initialByokAdoptionState(): ByokAdoptionState {
  return {
    appliedSource: "none",
    appliedFingerprint: "",
    seenByokFingerprint: "",
    suppressByokUntilChanged: false,
  };
}

/** Tolerate garbage from `globalState` (older versions, hand-edited state). */
export function coerceByokAdoptionState(value: unknown): ByokAdoptionState {
  const base = initialByokAdoptionState();
  if (!value || typeof value !== "object") {
    return base;
  }
  const raw = value as Partial<ByokAdoptionState>;
  const source: ApiKeySource =
    raw.appliedSource === "extension" || raw.appliedSource === "byok"
      ? raw.appliedSource
      : "none";
  return {
    appliedSource: source,
    appliedFingerprint: typeof raw.appliedFingerprint === "string" ? raw.appliedFingerprint : "",
    seenByokFingerprint: typeof raw.seenByokFingerprint === "string" ? raw.seenByokFingerprint : "",
    suppressByokUntilChanged: raw.suppressByokUntilChanged === true,
  };
}

export interface ByokAdoptionDecision {
  /** When true the caller should write `byokKey` into SecretStorage. */
  adopt: boolean;
  /** Reason, for logging (never contains key material). */
  reason: "first-byok-key" | "byok-key-changed" | "same-key" | "unchanged-byok-value" | "suppressed-after-extension-write";
  /** State to persist. */
  state: ByokAdoptionState;
}

/**
 * Decide whether a BYOK-sourced key should overwrite the stored key.
 *
 * Adopt only when the BYOK value is *new information*:
 *  - never seen before  → the user just configured Z.AI in Language Models
 *  - changed since last seen → the user updated the key in VS Code
 * Anything else is a re-read of the same group key and must not win over a key
 * the user entered through the extension's own prompt.
 */
export function decideByokAdoption(
  state: ByokAdoptionState,
  byokFingerprint: string,
): ByokAdoptionDecision {
  if (!byokFingerprint) {
    return { adopt: false, reason: "same-key", state };
  }
  if (byokFingerprint === state.appliedFingerprint) {
    return { adopt: false, reason: "same-key", state };
  }
  if (byokFingerprint === state.seenByokFingerprint) {
    // The group's key has not changed; a key entered via the extension's own
    // prompt keeps priority.
    return { adopt: false, reason: "unchanged-byok-value", state };
  }
  if (state.suppressByokUntilChanged) {
    return {
      adopt: false,
      reason: "suppressed-after-extension-write",
      state: { ...state, seenByokFingerprint: byokFingerprint, suppressByokUntilChanged: false },
    };
  }
  return {
    adopt: true,
    reason: state.seenByokFingerprint ? "byok-key-changed" : "first-byok-key",
    state: {
      appliedSource: "byok",
      appliedFingerprint: byokFingerprint,
      seenByokFingerprint: byokFingerprint,
      suppressByokUntilChanged: false,
    },
  };
}

/**
 * Record a key written through the extension's own prompt.
 *
 * When no BYOK value has ever been observed, the first BYOK value seen
 * afterwards is by definition the pre-existing group key (VS Code has not been
 * touched), so it is recorded without being adopted — otherwise it would
 * immediately clobber the key the user just typed.
 */
export function markExtensionWrite(
  state: ByokAdoptionState,
  extensionFingerprint: string,
  observedByokFingerprint?: string,
): ByokAdoptionState {
  const seen = observedByokFingerprint || state.seenByokFingerprint;
  return {
    appliedSource: "extension",
    appliedFingerprint: extensionFingerprint,
    seenByokFingerprint: seen,
    suppressByokUntilChanged: !seen,
  };
}

/** Forget the applied key (failed health check, user-forced reset). */
export function markKeyForgotten(
  state: ByokAdoptionState,
  byokFingerprint = state.seenByokFingerprint,
): ByokAdoptionState {
  return {
    appliedSource: "none",
    appliedFingerprint: "",
    seenByokFingerprint: byokFingerprint,
    // After a reset the next BYOK value is genuinely new information.
    suppressByokUntilChanged: false,
  };
}
