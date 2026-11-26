/**
 * Unit tests for the reasoning coalescer.
 *
 * CONTRACT: one `LanguageModelThinkingPart` = one collapsible block in Copilot
 * Chat (VS Code 1.145+). `thinkingBuffer.ts` is pure, so these run under plain
 * `node:test`.
 *
 * Regression anchor: a single glm-5.3-flash answer produced 564 thinking parts
 * of ~33 ms each (all rendered as "Thought for 1s") because every SSE delta was
 * forwarded as its own thinking part.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";

import {
  DEFAULT_THINKING_FLUSH_CHARS,
  DEFAULT_THINKING_FLUSH_MS,
  DEFAULT_THINKING_GRANULARITY,
  ThinkingBuffer,
  createThinkingBuffer,
  isThinkingGranularity,
} from "../thinkingBuffer.js";

function fakeClock() {
  let current = 1_000;
  return {
    now: () => current,
    advance: (ms: number) => {
      current += ms;
    },
  };
}

test("ThinkingBuffer: accumulates deltas below the budget", () => {
  const clock = fakeClock();
  const buffer = new ThinkingBuffer(DEFAULT_THINKING_FLUSH_CHARS, DEFAULT_THINKING_FLUSH_MS, clock.now);

  buffer.append("Ah");
  buffer.append(", \"clean\" = one stack");

  assert.equal(buffer.take(), undefined);
  assert.equal(buffer.pendingLength, 23);
});

test("ThinkingBuffer: flushes once the character budget is reached", () => {
  const clock = fakeClock();
  const buffer = new ThinkingBuffer(10, DEFAULT_THINKING_FLUSH_MS, clock.now);

  buffer.append("0123456789");

  assert.equal(buffer.take(), "0123456789");
  assert.equal(buffer.pendingLength, 0);
});

test("ThinkingBuffer: flushes on age even when the char budget is not met", () => {
  const clock = fakeClock();
  const buffer = new ThinkingBuffer(DEFAULT_THINKING_FLUSH_CHARS, 100, clock.now);

  buffer.append("slow tokens");
  clock.advance(99);
  assert.equal(buffer.take(), undefined);

  clock.advance(1);
  assert.equal(buffer.take(), "slow tokens");
});

test("ThinkingBuffer: forced flush ignores the budget (block boundary)", () => {
  const clock = fakeClock();
  const buffer = new ThinkingBuffer(DEFAULT_THINKING_FLUSH_CHARS, DEFAULT_THINKING_FLUSH_MS, clock.now);

  buffer.append("final thought");

  assert.equal(buffer.take(true), "final thought");
});

test("ThinkingBuffer: whitespace-only deltas never open a block", () => {
  const clock = fakeClock();
  const buffer = new ThinkingBuffer(1, 1, clock.now);

  buffer.append("\n");
  buffer.append("  ");

  assert.equal(buffer.pendingLength, 0);
  assert.equal(buffer.take(true), undefined);
});

test("ThinkingBuffer: a whitespace-padded chunk still carries real content", () => {
  const clock = fakeClock();
  const buffer = new ThinkingBuffer(2, 1, clock.now);

  // Opened by real text, then padded with whitespace only.
  buffer.append("a");
  buffer.append("\n\n");

  assert.equal(buffer.take(), "a\n\n");
  assert.equal(buffer.pendingLength, 0);
  // An already-empty buffer never emits anything.
  assert.equal(buffer.take(true), undefined);
});

test("ThinkingBuffer: keeps interior whitespace when a chunk is emitted", () => {
  const clock = fakeClock();
  const buffer = new ThinkingBuffer(3, DEFAULT_THINKING_FLUSH_MS, clock.now);

  buffer.append("one\n\n");
  buffer.append("two");

  assert.equal(buffer.take(), "one\n\ntwo");
});

test("ThinkingBuffer: reset drops pending reasoning (retry path)", () => {
  const clock = fakeClock();
  const buffer = new ThinkingBuffer(DEFAULT_THINKING_FLUSH_CHARS, DEFAULT_THINKING_FLUSH_MS, clock.now);

  buffer.append("abandoned attempt");
  buffer.reset();

  assert.equal(buffer.pendingLength, 0);
  assert.equal(buffer.take(true), undefined);
});

test("ThinkingBuffer: new window starts after a flush", () => {
  const clock = fakeClock();
  const buffer = new ThinkingBuffer(5, DEFAULT_THINKING_FLUSH_MS, clock.now);

  buffer.append("12345");
  assert.equal(buffer.take(), "12345");

  clock.advance(DEFAULT_THINKING_FLUSH_MS);
  buffer.append("next");
  // Fresh window: age is measured from the append, not from the last flush.
  assert.equal(buffer.take(), undefined);
});

// ---------------------------------------------------------------------------
// Granularity setting
// ---------------------------------------------------------------------------

test("isThinkingGranularity: accepts only the documented values", () => {
  assert.equal(isThinkingGranularity("coalesced"), true);
  assert.equal(isThinkingGranularity("per-delta"), true);
  assert.equal(isThinkingGranularity("perDelta"), false);
  assert.equal(isThinkingGranularity(undefined), false);
  assert.equal(isThinkingGranularity(true), false);
});

test("createThinkingBuffer: defaults to the coalesced budget", () => {
  const clock = fakeClock();
  const buffer = createThinkingBuffer(DEFAULT_THINKING_GRANULARITY, clock.now);

  buffer.append("short delta");
  assert.equal(buffer.take(), undefined);
  assert.equal(buffer.take(true), "short delta");
});

test("createThinkingBuffer: per-delta flushes every delta immediately", () => {
  const clock = fakeClock();
  const buffer = createThinkingBuffer("per-delta", clock.now);

  buffer.append("Ah");
  assert.equal(buffer.take(), "Ah");

  // No clock advance: the per-delta budget ignores the time window.
  buffer.append(", \"clean\" = one stack");
  assert.equal(buffer.take(), ", \"clean\" = one stack");
});

test("createThinkingBuffer: per-delta still never opens a block on whitespace", () => {
  const clock = fakeClock();
  const buffer = createThinkingBuffer("per-delta", clock.now);

  buffer.append("\n");
  buffer.append("   ");

  assert.equal(buffer.pendingLength, 0);
  assert.equal(buffer.take(true), undefined);
});

// ---------------------------------------------------------------------------
// Content preservation — coalescing must never drop reasoning characters
// ---------------------------------------------------------------------------

/**
 * Replays a realistic token stream through the extractor's flush pattern and
 * returns everything that would have been emitted.
 *
 * Regression anchor: "thinking text tidak muncul" reports are about VOLUME
 * (effort level), never about characters lost in the coalescer. This test
 * pins that contract for both granularity modes.
 */
function replay(deltas: string[], granularity: "coalesced" | "per-delta"): string {
  const clock = fakeClock();
  const buffer = createThinkingBuffer(granularity, clock.now);
  const emitted: string[] = [];

  deltas.forEach((delta, index) => {
    buffer.append(delta);
    const chunk = buffer.take(false);
    if (chunk) {
      emitted.push(chunk);
    }
    if (index % 7 === 6) {
      clock.advance(300); // let the age window elapse mid-stream
    }
  });

  const tail = buffer.take(true);
  if (tail) {
    emitted.push(tail);
  }
  return emitted.join("");
}

const STREAM = [
  "Ah",
  ", \"clean\" = one stack",
  " (",
  "Drupal",
  ") to",
  " avoid",
  " many",
  " tech",
  " stacks.\n\nSo",
  " answer",
  ": yes",
  ",\nunify",
  " on Drupal 11",
  " — both ipii.org and anggota in one platform.",
];

for (const granularity of ["coalesced", "per-delta"] as const) {
  test(`replay[${granularity}]: emitted text equals the full reasoning stream`, () => {
    const expected = STREAM.join("");
    assert.equal(replay(STREAM, granularity), expected);
  });

  test(`replay[${granularity}]: never emits an empty or whitespace-only chunk`, () => {
    const clock = fakeClock();
    const buffer = createThinkingBuffer(granularity, clock.now);
    const chunks: string[] = [];

    for (const delta of ["", " ", "\n", "Real", " ", "text", "\n\n"]) {
      buffer.append(delta);
      const chunk = buffer.take(false);
      if (chunk !== undefined) {
        chunks.push(chunk);
      }
    }
    const tail = buffer.take(true);
    if (tail !== undefined) {
      chunks.push(tail);
    }

    assert.ok(chunks.every((chunk) => chunk.trim().length > 0), JSON.stringify(chunks));
    // Interior spacing between words must survive in both modes. A trailing
    // whitespace tail is kept by coalesced (single chunk) and dropped by
    // per-delta (it never opens a block on its own), so compare trimmed.
    assert.equal(chunks.join("").trim(), "Real text");
  });
}
