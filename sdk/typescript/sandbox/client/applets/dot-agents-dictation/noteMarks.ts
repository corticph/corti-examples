/**
 * Marks written into the dictated note after extraction:
 *
 *   - each looked-up drug name becomes a reviewable span (click to review);
 *   - the exact words the extraction agent used for what the POSOS lookup
 *     needs (each drug's indication, and the age, weight, renal, hepatic,
 *     dialysis, anuria, or heart-failure status) are underlined, so the
 *     clinician sees what the dose is based on.
 *
 * Pure string → HTML helpers: no DOM, no network. Only verbatim quotes that
 * are actually in the note are marked; anything else is skipped, never guessed.
 */
import type { ExtractedDrug, PatientContext } from "./types";
import type { UiLang } from "./uiLang";

export const REVIEW_ATTR = "data-dosage-drug";
export const EVIDENCE_ATTR = "data-dosage-evidence";
/** On indication underlines: the drug index they belong to. */
export const EVIDENCE_DRUG_ATTR = "data-dosage-evidence-drug";

const EVIDENCE_CLS =
  "underline decoration-foreground/40 decoration-1 underline-offset-4 cursor-help";

/** Hover labels of the patient-status underlines, per UI language. */
type PatientStatusKey =
  | "age"
  | "weight"
  | "renal"
  | "hepatic"
  | "dialysis"
  | "anuria"
  | "heartFailure";

const EVIDENCE_LABELS: Record<UiLang, Record<PatientStatusKey, string>> = {
  en: {
    age: "Age",
    weight: "Weight",
    renal: "Renal function",
    hepatic: "Hepatic status",
    dialysis: "Dialysis",
    anuria: "Anuria",
    heartFailure: "Heart failure",
  },
  fr: {
    age: "Âge",
    weight: "Poids",
    renal: "Fonction rénale",
    hepatic: "Fonction hépatique",
    dialysis: "Dialyse",
    anuria: "Anurie",
    heartFailure: "Insuffisance cardiaque",
  },
};

/** One underline: a verbatim quote from the note and its hover label. */
export interface EvidenceMark {
  quote: string;
  /** Hover text, e.g. "Indication · ramipril" (shown instantly by the editor). */
  label: string;
  /** Set for indication marks, so they go away when that drug is dismissed. */
  drugIndex?: number;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function noteTextToHtml(text: string): string {
  return escapeHtml(text).replace(/\n/g, "<br>");
}

// A dose right after the drug name (dictated, or confirmed earlier) means
// this mention is already dosed: don't highlight it.
const ALREADY_DOSED_RE = /^[\s,:-]{0,5}\d+(?:\.\d+)?\s*(mg|mcg|micrograms?|g|ml|units?|iu)\b/i;

function hasDoseAfter(text: string, end: number): boolean {
  return ALREADY_DOSED_RE.test(text.slice(end, end + 40));
}

/** Evidence may be one phrase or a list of phrases. */
function quotesOf(value: unknown): string[] {
  const list = Array.isArray(value) ? value : [value];
  return list
    .filter((q): q is string => typeof q === "string" && q.trim() !== "")
    .map((q) => q.trim());
}

/**
 * The underlines for one run: indication quotes for the drugs that will be
 * looked up, and patient-status quotes only for factors that were found.
 * Hover labels follow `lang` (see uiLang.ts); "Indication · {drug}" is the
 * same word in both languages. Labels are baked in when the run starts —
 * switching language afterwards shows them in the run's language until the
 * next `.dosage` run.
 */
export function collectEvidence(
  drugs: ExtractedDrug[],
  rawPatient: unknown,
  patient: PatientContext,
  lang: UiLang = "en",
): EvidenceMark[] {
  const p = (rawPatient ?? {}) as Record<string, unknown>;
  const labels = EVIDENCE_LABELS[lang];
  const marks: EvidenceMark[] = [];
  drugs.forEach((d, i) => {
    if (!d.doseInText) {
      for (const quote of quotesOf(d.indicationEvidence)) {
        marks.push({ quote, label: `Indication · ${d.drug}`, drugIndex: i });
      }
    }
  });
  const kidneyValue = patient.crcl != null || patient.egfr != null || patient.creatinine != null;
  const status: [boolean, unknown, keyof typeof labels][] = [
    [patient.age != null, p.ageEvidence, "age"],
    [patient.weight != null, p.weightEvidence, "weight"],
    // Statements that rule a factor out count too: they also decide the dose.
    [kidneyValue || patient.renal !== "unknown", p.renalEvidence, "renal"],
    [
      patient.hepatic !== "unknown" || patient.hepaticSeverity != null,
      p.hepaticEvidence,
      "hepatic",
    ],
    [patient.dialysis !== "unknown", p.dialysisEvidence, "dialysis"],
    [patient.anuria !== "unknown", p.anuriaEvidence, "anuria"],
    [patient.heartFailure !== "unknown", p.heartFailureEvidence, "heartFailure"],
  ];
  for (const [found, raw, key] of status) {
    if (found) {
      for (const quote of quotesOf(raw)) {
        marks.push({ quote, label: labels[key] });
      }
    }
  }
  return marks;
}

interface Range {
  start: number;
  end: number;
  html: string;
}

function overlaps(ranges: Range[], start: number, end: number): boolean {
  return ranges.some((r) => start < r.end && end > r.start);
}

/**
 * Wrap each drug name in a reviewable span and underline the evidence quotes.
 * Drugs use the LAST mention not already followed by a dose (the plan is
 * normally the end of the note); evidence uses the first mention that doesn't
 * collide with another mark.
 */
export function buildMarkedNoteHtml(
  text: string,
  drugs: { index: number; name: string }[],
  evidence: EvidenceMark[] = [],
): { html: string; found: number[] } {
  const ranges: Range[] = [];
  const found: number[] = [];

  const drugMatches: { start: number; end: number; index: number }[] = [];
  for (const { index, name } of drugs) {
    const re = new RegExp(`\\b${escapeRegex(name)}\\b`, "gi");
    let last: { start: number; end: number } | null = null;
    for (let m = re.exec(text); m !== null; m = re.exec(text)) {
      const end = m.index + m[0].length;
      if (!hasDoseAfter(text, end)) {
        last = { start: m.index, end };
      }
    }
    if (last) {
      drugMatches.push({ ...last, index });
    }
  }
  drugMatches.sort((a, b) => a.start - b.start);
  for (const m of drugMatches) {
    if (overlaps(ranges, m.start, m.end)) {
      continue; // overlapping names: keep the first
    }
    ranges.push({
      start: m.start,
      end: m.end,
      html: `<span ${REVIEW_ATTR}="${m.index}">${escapeHtml(text.slice(m.start, m.end))}</span>`,
    });
    found.push(m.index);
  }

  const lower = text.toLowerCase();
  for (const mark of evidence) {
    const needle = mark.quote.toLowerCase();
    for (let at = lower.indexOf(needle); at >= 0; at = lower.indexOf(needle, at + 1)) {
      const end = at + needle.length;
      if (overlaps(ranges, at, end)) {
        continue;
      }
      const drugAttr = mark.drugIndex != null ? ` ${EVIDENCE_DRUG_ATTR}="${mark.drugIndex}"` : "";
      ranges.push({
        start: at,
        end,
        html: `<span ${EVIDENCE_ATTR}${drugAttr} class="${EVIDENCE_CLS}" data-label="${escapeHtml(mark.label)}">${escapeHtml(text.slice(at, end))}</span>`,
      });
      break;
    }
  }

  ranges.sort((a, b) => a.start - b.start);
  let html = "";
  let cursor = 0;
  for (const r of ranges) {
    html += noteTextToHtml(text.slice(cursor, r.start)) + r.html;
    cursor = r.end;
  }
  html += noteTextToHtml(text.slice(cursor));
  return { html, found };
}
