import { describe, expect, it } from "vitest";
import { detectDotPhrase, normalizeDotPhrases, stripDotPhrase } from "./dotPhrases";

const DOSAGE = { trigger: ".dosage" };
const SUMMARY = { trigger: ".summary" };
const PHRASES = [DOSAGE, SUMMARY];

describe("detectDotPhrase", () => {
  it("finds a trigger at the end and returns the text before it as context", () => {
    const match = detectDotPhrase("Plan: start ramipril. .dosage", PHRASES);
    expect(match?.phrase).toBe(DOSAGE);
    expect(match?.context).toBe("Plan: start ramipril.");
  });

  it("matches case-insensitively and at the start of the text", () => {
    expect(detectDotPhrase(".DOSAGE", PHRASES)?.offset).toBe(0);
  });

  it("ignores triggers glued to other text or followed by more letters", () => {
    expect(detectDotPhrase("e.g.dosage", PHRASES)).toBeNull();
    expect(detectDotPhrase("note .dosages", PHRASES)).toBeNull();
  });

  it("returns the last trigger across all phrases", () => {
    const match = detectDotPhrase("a .dosage b .summary", PHRASES);
    expect(match?.phrase).toBe(SUMMARY);
    expect(match?.context).toBe("a .dosage b");
  });

  it("returns null when nothing matches", () => {
    expect(detectDotPhrase("no command here", PHRASES)).toBeNull();
  });
});

describe("stripDotPhrase", () => {
  it("removes a trailing trigger", () => {
    const text = "Plan: metformin. .dosage";
    const match = detectDotPhrase(text, PHRASES);
    expect(stripDotPhrase(text, match)).toBe("Plan: metformin.");
  });

  it("keeps text that follows the trigger", () => {
    const text = "Plan: metformin. .dosage Follow up in 3 months.";
    const match = detectDotPhrase(text, PHRASES);
    expect(stripDotPhrase(text, match)).toBe("Plan: metformin. Follow up in 3 months.");
  });
});

describe("normalizeDotPhrases", () => {
  it("collapses a spoken '. Dosage' into the trigger", () => {
    expect(normalizeDotPhrases("Start ramipril. Dosage", PHRASES)).toBe("Start ramipril .dosage");
  });

  it("handles a leading space before the dot", () => {
    expect(normalizeDotPhrases("Start ramipril . Dosage ", PHRASES)).toBe("Start ramipril .dosage");
  });

  it("leaves other text untouched", () => {
    expect(normalizeDotPhrases("Discussed dosage with patient", PHRASES)).toBe(
      "Discussed dosage with patient",
    );
  });
});
