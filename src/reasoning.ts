/**
 * Reasoning-effort resolution for Z.AI GLM models.
 *
 * CONTRACT: pure only — no `vscode` import, no side effects. Unit-testable.
 *
 * The single `zai.reasoningEffort` setting (off | low | medium | high | max)
 * is translated into request fields per model generation, because each GLM
 * generation speaks a different reasoning dialect:
 *
 * | Generation | `thinking.type`        | `reasoning_effort`                          |
 * | ---------- | ---------------------- | ------------------------------------------- |
 * | glm-5.4+   | `enabled` \| `disabled`| `low` \| `high` \| `max` (medium → high); `clear_thinking: false` |
 * | glm-5.3    | `enabled` only (forced)| `low` \| `high` \| `max` (no medium/off)    |
 * | glm-5.2    | `enabled` \| `disabled`| extended: `none`/`minimal` skip thinking, `low`/`medium` → high, `xhigh` → max |
 * | glm ≤ 5.1  | `enabled` \| `disabled`| NOT supported (toggle only)                 |
 *
 * Evidence (retrieved 2026-08-19):
 * - https://docs.z.ai/guides/overview/concept-param.md — `reasoning_effort`
 *   "only supported by GLM-5.2 and above"; allowed values `max`, `high`,
 *   `low`; GLM-5.2 note: "`none` or `minimal` will cause the model to skip
 *   thinking; `low` and `medium` will be mapped to `high`"; GLM-5.3 note:
 *   "only supports `max`, `high`, `low`".
 * - https://docs.z.ai/guides/llm/glm-5.3.md — GLM-5.3 forced thinking;
 *   migration notice: replace `thinking.type: "disabled"` with `enabled` +
 *   `reasoning_effort: "low"`, otherwise the request FAILS.
 * - https://docs.z.ai/guides/capabilities/thinking-mode.md — thinking enabled
 *   by default on GLM-5.x/4.7; `disabled` turns it off (except GLM-5.3).
 *
 * Evidence for GLM-5.4 (retrieved 2026-11-26):
 * - https://docs.z.ai/guides/llm/glm-5.4.md — 1M context / 128K output,
 *   multimodal input, thinking supported; preserved thinking (`clear_thinking:
 *   false`) is the default starting from GLM-5.4 on all endpoints.
 * - https://docs.z.ai/api-reference/llm/chat-completion.md — `ChatThinking`
 *   marks only the GLM-5.3 / GLM-5.3-FLASH series as forced-enabled; 5.4 is
 *   not listed there, so `disabled` is kept available. `reasoning_effort` is
 *   supported by GLM-5.2 and above.
 * - https://docs.z.ai/guides/capabilities/thinking-mode.md — preserved thinking
 *   requires the full, unmodified `reasoning_content` history to be replayed.
 */

/** User-selectable reasoning effort levels (picker + setting enum). */
export type ReasoningEffort = "off" | "low" | "medium" | "high" | "max";

/** All valid setting values, cheapest first. */
export const REASONING_EFFORTS: readonly ReasoningEffort[] = [
  "off",
  "low",
  "medium",
  "high",
  "max",
];

/** Type guard for values read from workspace configuration. */
export function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return typeof value === "string" && (REASONING_EFFORTS as readonly string[]).includes(value);
}

/** Thinking object shape sent to the Z.AI chat-completions endpoint. */
export interface ReasoningThinking {
  type: "enabled" | "disabled";
  /** Coding Plan default: do not preserve reasoning in replayed context. */
  clear_thinking: boolean;
}

/** Result of resolving a user effort level for one model. */
export interface ResolvedReasoning {
  /** `thinking` request field; `undefined` for non-GLM models. */
  thinking?: ReasoningThinking;
  /** `reasoning_effort` request field; `undefined` when unsupported/omitted. */
  reasoningEffort?: string;
  /** Human-readable note when the requested level had to be translated. */
  notice?: string;
}

export type GlmReasoningDialect =
  | "forced"
  | "standard-effort"
  | "extended-effort"
  | "toggle-only";

/** Parse `glm-5.4`, `glm-5.3-flash`, `glm-5`, `glm-4.6v` into a version pair. */
function parseGlmVersion(modelId: string): { major: number; minor: number } | undefined {
  const match = /^glm-(\d+)(?:\.(\d+))?/.exec(modelId);
  return match ? { major: Number(match[1]), minor: Number(match[2] ?? 0) } : undefined;
}

/**
 * Classify a GLM model id into its reasoning dialect.
 *
 * Version-based instead of `startsWith("glm-5.3")` so a newly bundled model
 * (glm-5.4) cannot silently fall through to the <= 5.1 toggle-only branch.
 * Unknown GLM ids stay toggle-only — the safest, historically valid shape.
 */
export function glmReasoningDialect(modelId: string): GlmReasoningDialect | undefined {
  if (!modelId.startsWith("glm-")) {
    return undefined;
  }
  const version = parseGlmVersion(modelId);
  if (!version) {
    return "toggle-only";
  }
  if (version.major === 5 && version.minor === 3) {
    return "forced";
  }
  if (version.major === 5 && version.minor === 2) {
    return "extended-effort";
  }
  if (version.major > 5 || (version.major === 5 && version.minor >= 4)) {
    return "standard-effort";
  }
  return "toggle-only";
}

/** GLM-5.3 (and its flash variants) reject `thinking.type: "disabled"`. */
export function isForcedThinkingModel(modelId: string): boolean {
  return glmReasoningDialect(modelId) === "forced";
}

/**
 * Translate a user reasoning level into request fields for one model.
 *
 * Non-GLM models get no reasoning fields at all (the endpoint is GLM-only,
 * but the function stays total so it can be reused for future models).
 */
export function resolveReasoningParams(
  modelId: string,
  effort: ReasoningEffort,
): ResolvedReasoning {
  const dialect = glmReasoningDialect(modelId);
  if (!dialect) {
    return {};
  }

  // GLM-5.4+ defaults to preserved thinking; earlier models keep the
  // historical `clear_thinking: true` (Coding Plan default).
  const preserve = dialect === "standard-effort";
  const enabled: ReasoningThinking = { type: "enabled", clear_thinking: !preserve };
  const disabled: ReasoningThinking = { type: "disabled", clear_thinking: !preserve };

  // "off" — disable thinking wherever the model allows it.
  if (effort === "off") {
    if (dialect === "forced") {
      // GLM-5.3 rejects `thinking.type: "disabled"` with a hard failure.
      // Official migration guidance: enabled + reasoning_effort "low".
      return {
        thinking: enabled,
        reasoningEffort: "low",
        notice:
          "glm-5.3 cannot disable thinking — 'off' was sent as reasoning_effort 'low' (lightweight reasoning).",
      };
    }
    if (dialect === "standard-effort") {
      // 5.4 is not documented as forced; `none` is only verified for 5.2, so
      // omit reasoning_effort rather than send an unconfirmed value.
      return {
        thinking: disabled,
        notice:
          "glm-5.4 thinking can be disabled — effort levels low/high/max apply when thinking is enabled.",
      };
    }
    // GLM 5.2 / ≤ 5.1: `thinking: disabled` + the `none` backup (verified shape).
    return { thinking: disabled, reasoningEffort: "none" };
  }

  if (dialect === "forced" || dialect === "standard-effort") {
    // GLM-5.3 and 5.4 expose low | high | max; medium is translated.
    if (effort === "medium") {
      return {
        thinking: enabled,
        reasoningEffort: "high",
        notice: `${modelId} has no 'medium' effort — sent as 'high' (enhanced reasoning).`,
      };
    }
    return { thinking: enabled, reasoningEffort: effort };
  }

  if (dialect === "extended-effort") {
    // GLM-5.2 accepts the full extended value set; the server maps
    // low/medium → high and treats xhigh → max, transparently.
    return { thinking: enabled, reasoningEffort: effort };
  }

  // GLM ≤ 5.1: toggle-only — reasoning_effort is not supported.
  return {
    thinking: enabled,
    notice:
      "glm-5.1 and below only support thinking on/off — the effort level was ignored.",
  };
}

/**
 * JSON-schema-like `reasoningEffort` property for the model picker's
 * per-model configuration popup ("Thinking Effort" chips, same mechanism the
 * OpenCode extension uses). Attached by `extension.ts` as
 * `configurationSchema` on each advertised model; VS Code persists the user's
 * pick and replays it per request via `options.modelConfiguration`.
 *
 * The enum is generation-aware — never offers a value whose wire translation
 * would be surprising when a closer value exists:
 * - glm-5.3+: forced thinking, but `off` is still offered and translated to
 *   `low` (lightweight reasoning) — matches our quota-saving default.
 * - other GLM: the full level set.
 * - non-GLM: `undefined` — no options rendered (endpoint is GLM-only).
 *
 * Contract: pure — no `vscode` import; the returned object is plain JSON so
 * it can be spread straight into `configurationSchema`.
 */
export function effortSchemaProperty(modelId: string):
  | Record<string, unknown>
  | undefined {
  if (!modelId.startsWith("glm-")) {
    return undefined;
  }
  const dialect = glmReasoningDialect(modelId);
  const efforts = dialect === "forced" || dialect === "standard-effort"
    ? (["off", "low", "high", "max"] as const)
    : REASONING_EFFORTS;
  return {
    type: "string",
    title: "Thinking Effort",
    enum: [...efforts],
    enumItemLabels: efforts.map(capitalize),
    enumDescriptions: efforts.map((effort) => EFFORT_DESCRIPTIONS[effort]),
    default: "off",
    group: "navigation",
  };
}

function capitalize(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

const EFFORT_DESCRIPTIONS: Readonly<Record<ReasoningEffort, string>> = {
  off: "Fastest responses",
  low: "Lightweight reasoning",
  medium: "Balanced reasoning and speed",
  high: "Greater reasoning depth but slower",
  max: "Maximum reasoning effort (server default)",
};

/**
 * Short human-readable status of what will actually be sent for one model +
 * effort pair. Used for the model picker `detail` line so the active thinking
 * level is visible without opening settings.
 */
export function describeReasoning(modelId: string, effort: ReasoningEffort): string {
  const resolved = resolveReasoningParams(modelId, effort);
  if (!resolved.thinking) {
    return "reasoning: n/a";
  }
  if (resolved.thinking.type === "disabled") {
    return "thinking off";
  }
  const label = resolved.reasoningEffort !== undefined
    ? `thinking: ${resolved.reasoningEffort}`
    : "thinking: on";
  return resolved.notice ? `${label} (adjusted)` : label;
}
