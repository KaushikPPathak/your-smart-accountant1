import { describe, expect, it } from "vitest";
import { describePairProblem, isInProgress, needsDecision } from "@/lib/pc-pairing";

describe("needsDecision", () => {
  it("asks only when six words are on screen", () => {
    expect(needsDecision({ ok: true, state: "show_code", words: ["a", "b", "c", "d", "e", "f"] })).toBe(true);
    expect(needsDecision({ ok: true, state: "show_code", words: ["a"] })).toBe(false);
    expect(needsDecision({ ok: true, state: "waiting" })).toBe(false);
  });
});

describe("isInProgress", () => {
  it("keeps checking while pairing is open", () => {
    expect(isInProgress({ ok: true, state: "waiting" })).toBe(true);
    expect(isInProgress({ ok: true, state: "show_code" })).toBe(true);
    expect(isInProgress({ ok: true, state: "deciding" })).toBe(true);
    expect(isInProgress({ ok: true, state: "paired" })).toBe(false);
    expect(isInProgress(null)).toBe(false);
  });
});

describe("describePairProblem", () => {
  it("explains the common problems in plain words", () => {
    expect(describePairProblem("SYNC_NOT_RUNNING")).toContain("not running");
    expect(describePairProblem("REJECTED")).toContain("did not match");
    expect(describePairProblem(undefined)).toBe("");
    expect(describePairProblem("SOMETHING_NEW")).toContain("SOMETHING_NEW");
  });
});
