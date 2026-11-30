import { describe, expect, it } from "vitest";
import { buildMarkedNoteHtml, collectEvidence } from "./noteMarks";
import { NO_PATIENT_FACTORS } from "./patientAdjustments";
import type { ExtractedDrug } from "./types";

const drug = (over: Partial<ExtractedDrug>): ExtractedDrug => ({
  drug: "ramipril",
  ingredient: "ramipril",
  ingredientFr: "ramipril",
  indication: "hypertension",
  indicationFr: "hypertension artérielle",
  doseInText: "",
  ...over,
});

describe("collectEvidence", () => {
  it("keeps indication quotes only for drugs that will be looked up", () => {
    const marks = collectEvidence(
      [
        drug({ indicationEvidence: "hypertension" }),
        drug({ drug: "metformin", doseInText: "500 mg", indicationEvidence: "diabetes" }),
      ],
      {},
      NO_PATIENT_FACTORS,
    );
    expect(marks).toEqual([
      { quote: "hypertension", label: "Indication · ramipril", drugIndex: 0 },
    ]);
  });

  it("keeps patient quotes only for factors that were found", () => {
    const raw = {
      ageEvidence: "78-year-old",
      renalEvidence: "CrCl 25 mL/min",
      hepaticEvidence: "liver cirrhosis",
      dialysisEvidence: "on dialysis",
    };
    const marks = collectEvidence([], raw, {
      ...NO_PATIENT_FACTORS,
      crcl: { value: 25, unit: "mL/min" },
    });
    expect(marks).toEqual([{ quote: "CrCl 25 mL/min", label: "Renal function" }]);
    const withAge = collectEvidence([], raw, { ...NO_PATIENT_FACTORS, age: 78 });
    expect(withAge).toEqual([{ quote: "78-year-old", label: "Age" }]);
  });
});

describe("buildMarkedNoteHtml", () => {
  const text = "Known hypertension. CrCl 25 mL/min.\nPlan: start ramipril.";

  it("highlights the drug and underlines verbatim evidence", () => {
    const { html, found } = buildMarkedNoteHtml(
      text,
      [{ index: 0, name: "ramipril" }],
      [
        { quote: "hypertension", label: "Indication · ramipril", drugIndex: 0 },
        { quote: "crcl 25 mL/min", label: "Renal function" },
      ],
    );
    expect(found).toEqual([0]);
    expect(html).toContain('<span data-dosage-drug="0">ramipril</span>');
    expect(html).toMatch(
      /<span data-dosage-evidence data-dosage-evidence-drug="0" class="[^"]+" data-label="Indication · ramipril">hypertension<\/span>/,
    );
    // Case-insensitive match keeps the note's own casing.
    expect(html).toMatch(/data-label="Renal function">CrCl 25 mL\/min<\/span>/);
    expect(html).toContain("<br>");
  });

  it("skips quotes that aren't in the note", () => {
    const { html } = buildMarkedNoteHtml(text, [], [{ quote: "heart failure", label: "x" }]);
    expect(html).not.toContain("data-dosage-evidence");
  });

  it("never overlaps an underline with a drug highlight", () => {
    const { html } = buildMarkedNoteHtml(
      "Plan: ramipril",
      [{ index: 0, name: "ramipril" }],
      [{ quote: "ramipril", label: "x" }],
    );
    expect(html).not.toContain("data-dosage-evidence");
  });

  it("escapes note text and labels", () => {
    const { html } = buildMarkedNoteHtml("a < b", [], [{ quote: "b", label: 'say "b"' }]);
    expect(html).toContain("a &lt; ");
    expect(html).toContain('data-label="say &quot;b&quot;"');
  });
});
