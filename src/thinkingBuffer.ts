/**
 * Coalesces streamed reasoning deltas into fewer, larger chunks.
 *
 * WHY THIS EXISTS
 * ---------------
 * VS Code renders **one collapsible reasoning block per
 * `LanguageModelThinkingPart`**. The Z.AI stream sends `reasoning_content` as
 * tiny per-token deltas, and the extension used to forward each delta as its
 * own thinking part. Up to VS Code 1.144 the host merged consecutive thinking
 * parts into a single block; from 1.145.0 onwards each part is rendered (and
 * persisted) separately, so one answer produced 150-560 "Thought for 1s"
 * strips instead of one block. Evidence (chat session store, glm-5.3-flash):
 *
 *   29 Okt (VS Code ≤ 1.144): 52 thinking parts, each 5-7 s long, whole
 *                             paragraphs of reasoning.
 *   05 Nov (VS Code 1.145.0): 154-564 thinking parts, each ~33 ms
 *                             ("Thought for 1s" — the UI clamps <1 s to 1 s).
 *
 * Buffer the deltas and flush on a size/time budget instead, so the host
 * receives a handful of substantial parts. The extractor also passes a stable
 * thinking id, which lets the host append to the same block.
 *
 * Pure module (no `vscode` import) so it runs under plain `node:test`.
 */

/** Flush once the buffered reasoning reaches this many characters. */
export const DEFAULT_THINKING_FLUSH_CHARS = 320;

/**
 * Flush at least this often (ms) while reasoning keeps streaming, so the
 * "thinking" preview keeps moving instead of arriving in one lump.
 */
export const DEFAULT_THINKING_FLUSH_MS = 250;

/**
 * How reasoning deltas are grouped before being sent to Copilot Chat.
 *
 * - `coalesced` (default): buffer until ~320 chars / 250 ms, so the host
 *   receives a handful of substantial thinking parts.
 * - `per-delta`: emit every delta immediately (maximum step-by-step
 *   granularity). Parts still carry a stable id, so the host grows a single
 *   reasoning block instead of the "Thought for 1s" striping.
 */
export type ThinkingGranularity = "coalesced" | "per-delta";

export const DEFAULT_THINKING_GRANULARITY: ThinkingGranularity = "coalesced";

export function isThinkingGranularity(value: unknown): value is ThinkingGranularity {
  return value === "coalesced" || value === "per-delta";
}

/**
 * Budget used by `per-delta`: flush any non-empty buffered delta immediately.
 * The whitespace guards in `ThinkingBuffer` still apply, so a lone "\n" delta
 * cannot open an empty block.
 */
export const PER_DELTA_BUDGET = { minChars: 1, minIntervalMs: 0 } as const;

/**
 * Build the buffer matching a granularity setting.
 *
 * Kept here (pure) so the extractor stays a thin wrapper and both modes are
 * covered by `node:test`.
 */
export function createThinkingBuffer(
  granularity: ThinkingGranularity = DEFAULT_THINKING_GRANULARITY,
  now: () => number = () => Date.now(),
): ThinkingBuffer {
  return granularity === "per-delta"
    ? new ThinkingBuffer(PER_DELTA_BUDGET.minChars, PER_DELTA_BUDGET.minIntervalMs, now)
    : new ThinkingBuffer(DEFAULT_THINKING_FLUSH_CHARS, DEFAULT_THINKING_FLUSH_MS, now);
}

export class ThinkingBuffer {
  private pending = "";
  private pendingSince = 0;
  /** True once any non-whitespace chunk has been handed to the caller. */
  private hasEmitted = false;

  constructor(
    private readonly minChars: number = DEFAULT_THINKING_FLUSH_CHARS,
    private readonly minIntervalMs: number = DEFAULT_THINKING_FLUSH_MS,
    private readonly now: () => number = () => Date.now(),
  ) {}

  /**
   * Append a reasoning delta.
   *
   * Whitespace-only deltas are dropped only while nothing has been emitted yet:
   * an empty or whitespace-only thinking part makes the host finalize the
   * running block, which is exactly the fragmentation this module prevents.
   * Once content has been emitted they are kept, because some providers stream
   * the space between words (or a paragraph break) as its own delta.
   */
  append(delta: string): void {
    if (!delta) {
      return;
    }
    if (this.pending.length === 0) {
      if (!this.hasEmitted && !delta.trim()) {
        return;
      }
      this.pendingSince = this.now();
    }
    this.pending += delta;
  }

  /** Number of buffered characters (used for logging/tests). */
  get pendingLength(): number {
    return this.pending.length;
  }

  /**
   * Take the buffered reasoning when it is worth emitting.
   *
   * @param force flush regardless of the size/time budget — use at block
   *              boundaries (first visible content delta, `finish_reason`,
   *              end of stream, tool-call flush).
   * @returns the chunk, or `undefined` when nothing should be emitted.
   */
  take(force = false): string | undefined {
    if (this.pending.length === 0) {
      return undefined;
    }
    if (
      !force
      && this.pending.length < this.minChars
      && this.now() - this.pendingSince < this.minIntervalMs
    ) {
      return undefined;
    }

    const chunk = this.pending;
    this.pending = "";
    this.pendingSince = 0;

    // A whitespace-only chunk must never be emitted on its own (the host would
    // render an empty reasoning block and split the surrounding reasoning).
    // Carry it forward so it joins the next chunk and word spacing survives.
    if (!chunk.trim()) {
      this.pending = chunk;
      this.pendingSince = this.now();
      return undefined;
    }

    this.hasEmitted = true;
    return chunk;
  }

  /** Drop buffered reasoning (retry, cancellation, new attempt). */
  reset(): void {
    this.pending = "";
    this.pendingSince = 0;
    this.hasEmitted = false;
  }
}
