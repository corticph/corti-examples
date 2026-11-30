/**
 * Patient-specific POSOS doses.
 *
 * POSOS dosage entries can be for patient groups (adjustmentType "Sujet âgé",
 * "Insuffisance rénale", "Insuffisance hépatique", "Insuffisance cardiaque";
 * conditions like "dialyse", "anurie", "insuffisance hépatique (Léger,
 * Modéré)"; age group "Senior") and can carry numeric criteria (age, weight,
 * CrCl, eGFR, serum creatinine). The rules:
 *
 *   - An entry for one or more groups is applied only when the note states
 *     ALL of them (an entry for "anurie" and "dialyse" needs both).
 *   - Renal entries are applied only when a stated CrCl, eGFR, or creatinine
 *     falls in the entry's range, compared in the same unit. Nothing is
 *     calculated or converted: eGFR is never compared with a CrCl range,
 *     CrCl is never derived from creatinine.
 *   - Hepatic entries that name severities (Léger, Modéré, Sévère) are
 *     applied only when the note states a matching severity.
 *   - Criteria of ONE type are matched (non-fitting entries dropped); criteria
 *     of SEVERAL types on one entry (e.g. apixaban "Senior": ≥ 80 years,
 *     ≤ 60 kg, creatinine ≥ 133 µmol/L) are conjunctive: applied only when the
 *     note states EVERY criterion and all are met — otherwise only flagged.
 *   - Elderly doses with POSOS criteria follow that same rule; elderly doses
 *     without criteria (no age threshold of our own) and doses for other
 *     conditions (e.g. "éthylisme", "métaboliseur lent du CYP2C19") are never
 *     applied, only flagged.
 *
 * Everything not applied is a check: "warn" when the note says it applies,
 * "quiet" when it doesn't say, nothing when the note rules it out.
 *
 * Pure functions: no network, no LLM.
 */
import { doseValue, entryConditions, formatNumber, normalize } from "./pososLookup";
import type {
  AdjustmentGroup,
  DoseCheck,
  FactorStatus,
  HepaticSeverity,
  Localized,
  Measure,
  PatientContext,
  PososDosage,
  PososMonograph,
} from "./types";
import type { UiLang } from "./uiLang";

export const NO_PATIENT_FACTORS: PatientContext = {
  age: null,
  weight: null,
  crcl: null,
  egfr: null,
  creatinine: null,
  renal: "unknown",
  hepatic: "unknown",
  hepaticSeverity: null,
  dialysis: "unknown",
  anuria: "unknown",
  heartFailure: "unknown",
};

/**
 * A patient group's label in the applet's UI language, e.g. en "Elderly" /
 * fr "Sujet âgé" (the check-badge text; hint sentences lowercase it). Fixed
 * vocabulary — POSOS's own wording is never re-worded here.
 */
const GROUP_LABELS: Record<UiLang, Record<DoseCheck["group"], string>> = {
  en: {
    elderly: "Elderly",
    renal: "Renal",
    hepatic: "Hepatic",
    dialysis: "Dialysis",
    anuria: "Anuria",
    cardiac: "Heart failure",
    weight: "Weight",
    other: "Other",
  },
  fr: {
    elderly: "Sujet âgé",
    renal: "Insuffisance rénale",
    hepatic: "Insuffisance hépatique",
    dialysis: "Dialyse",
    anuria: "Anurie",
    cardiac: "Insuffisance cardiaque",
    weight: "Poids",
    other: "Autre",
  },
};

export function groupLabel(group: DoseCheck["group"], lang: UiLang = "en"): string {
  return GROUP_LABELS[lang][group];
}

const GROUPS: AdjustmentGroup[] = ["elderly", "renal", "hepatic", "dialysis", "anuria", "cardiac"];

const SEVERITY_LABELS: Record<UiLang, Record<HepaticSeverity, string>> = {
  en: { mild: "mild", moderate: "moderate", severe: "severe" },
  fr: { mild: "léger", moderate: "modéré", severe: "sévère" },
};

/* ------------------------------ Parsing ------------------------------ */

function toStatus(value: unknown): FactorStatus {
  if (value === "present" || value === true) {
    return "present";
  }
  return value === "absent" ? "absent" : "unknown";
}

function toPositiveNumber(value: unknown, max = Infinity): number | null {
  const n = Number(value);
  return value != null && value !== "" && Number.isFinite(n) && n > 0 && n < max ? n : null;
}

/** Normalize a unit for comparison: "µmol/L", "umol/l" → "µmol/l"; "m²" → "m2". */
function unitKey(unit: unknown): string {
  return String(unit ?? "")
    .toLowerCase()
    .replace(/\s/g, "")
    .replace(/²/g, "2")
    .replace(/^umol/, "µmol");
}

/** A `{ value, unit }` measurement exactly as the note states it, or null. */
export function toMeasure(raw: unknown): Measure | null {
  const m = (raw ?? {}) as { value?: unknown; unit?: unknown };
  const value = toPositiveNumber(m.value);
  const unit = String(m.unit ?? "").trim();
  return value != null && unit ? { value, unit } : null;
}

/**
 * Hepatic severity from an explicitly stated Child-Pugh class or score (the
 * standard classes: A = 5–6, B = 7–9, C = 10–15 points), else from stated
 * severity words. A fixed lookup, not a calculation.
 */
export function toHepaticSeverity(childPugh: unknown, words: unknown): HepaticSeverity | null {
  const cp = String(childPugh ?? "")
    .trim()
    .toUpperCase();
  if (cp === "A" || cp === "B" || cp === "C") {
    return cp === "A" ? "mild" : cp === "B" ? "moderate" : "severe";
  }
  const points = toPositiveNumber(childPugh);
  if (points != null && Number.isInteger(points) && points >= 5 && points <= 15) {
    return points <= 6 ? "mild" : points <= 9 ? "moderate" : "severe";
  }
  return words === "mild" || words === "moderate" || words === "severe" ? words : null;
}

/** Read the extraction agent's `patient` object defensively. Nothing is converted. */
export function toPatientContext(raw: unknown): PatientContext {
  const p = (raw ?? {}) as Record<string, unknown>;
  return {
    age: toPositiveNumber(p.age, 130),
    weight: toPositiveNumber(p.weight, 400),
    crcl: toMeasure(p.crcl),
    egfr: toMeasure(p.egfr),
    creatinine: toMeasure(p.creatinine),
    renal: toStatus(p.renal),
    hepatic: toStatus(p.hepatic),
    hepaticSeverity: toHepaticSeverity(p.childPugh, p.hepaticSeverity),
    dialysis: toStatus(p.dialysis),
    anuria: toStatus(p.anuria),
    heartFailure: toStatus(p.heartFailure),
  };
}

/* ------------------------------ Criteria ----------------------------- */

type CriterionKind = "age" | "weight" | "crcl" | "egfr" | "creatinine";

interface CriterionRange {
  /** The unit as POSOS writes it, e.g. "mL/min". */
  unit: string;
  min: number;
  max: number;
}

/**
 * One band of a criterion's bounds, once per unit POSOS states it in.
 * POSOS writes a window like "15 days to 12 years" (ceftriaxone) as TWO
 * one-sided age bands — ≥ 15 j and ≤ 12 ans — and repeats each band in
 * several units (ans/mois/semaines/j).
 */
interface CriterionBand {
  ranges: CriterionRange[];
}

/** One criterion kind on an entry; its bands are conjunctive (all must fit). */
interface Criterion {
  kind: CriterionKind;
  bands: CriterionBand[];
}

const RENAL_KINDS: CriterionKind[] = ["crcl", "egfr", "creatinine"];

function kindOf(type: string): CriterionKind | null {
  const t = normalize(type);
  if (t === "age") {
    return "age";
  }
  if (t === "poids") {
    return "weight";
  }
  if (/clairance/.test(t)) {
    return "crcl";
  }
  if (/filtration glomerulaire|\bdfg\b/.test(t)) {
    return "egfr";
  }
  return /creatinine/.test(t) ? "creatinine" : null;
}

/**
 * The entry's criteria, one per kind. Each kind can have several bands
 * (a window like "15 days–12 years" is two one-sided ranges); a band ends
 * where a unit POSOS already used for it comes back, and each band keeps
 * one range per unit. Identical ranges are dropped (POSOS repeats them).
 */
export function criteriaOf(d: PososDosage): Criterion[] {
  const out = new Map<CriterionKind, Criterion>();
  const seen = new Map<CriterionKind, Set<string>>();
  for (const c of d.patient?.continuousCriteria ?? []) {
    const kind = kindOf(c.type);
    if (!kind) {
      continue;
    }
    const range = { unit: c.unit, min: c.min ?? 0, max: c.max ?? Infinity };
    const key = `${unitKey(range.unit)}|${range.min}|${range.max}`;
    const seenKeys = seen.get(kind) ?? new Set<string>();
    if (seenKeys.has(key)) {
      continue;
    }
    seenKeys.add(key);
    seen.set(kind, seenKeys);
    const criterion = out.get(kind) ?? { kind, bands: [] };
    let band = criterion.bands[criterion.bands.length - 1];
    if (!band || band.ranges.some((r) => unitKey(r.unit) === unitKey(range.unit))) {
      band = { ranges: [] };
      criterion.bands.push(band);
    }
    band.ranges.push(range);
    out.set(kind, criterion);
  }
  return [...out.values()];
}

/* --------------------- Criteria for the dropdown --------------------- */

/**
 * The criterion kinds of the dose dropdown's Conditions column, most
 * differentiating first: weight and age bands (POSOS's weight-ladder
 * entries), then the kidney values renal entries dose by. POSOS's own
 * criterion types, shortened ("Clairance de la créatinine" → "CrCl").
 */
const CRITERION_ORDER: CriterionKind[] = ["weight", "age", "crcl", "egfr", "creatinine"];
const CRITERION_LABEL: Record<CriterionKind, string> = {
  weight: "Poids",
  age: "Âge",
  crcl: "CrCl",
  egfr: "eGFR",
  creatinine: "créatinine",
};

/**
 * The entry's criteria for the dose dropdown's Conditions column, e.g.
 * "Poids 31–41 kg · Âge 8–18 ans" or "CrCl 30–50 mL/min": every band of
 * every kind, in the patient's unit when the note states one (so a band
 * POSOS repeats in mL/min and mL/s shows once, in the unit the clinician
 * is reading), otherwise in the unit POSOS lists it in first. Empty for
 * entries with no criteria.
 */
export function formatEntryCriteria(d: PososDosage, p?: PatientContext): string {
  const criteria = criteriaOf(d);
  const parts: string[] = [];
  for (const kind of CRITERION_ORDER) {
    const criterion = criteria.find((c) => c.kind === kind);
    if (!criterion) {
      continue;
    }
    const m = p ? patientMeasure(kind, p) : null;
    for (const band of criterion.bands) {
      const { unit, min, max } =
        (m && band.ranges.find((r) => unitKey(r.unit) === unitKey(m.unit))) ?? band.ranges[0];
      const label = `${CRITERION_LABEL[kind]} `;
      if (max === Infinity) {
        parts.push(`${label}≥ ${formatNumber(min)} ${unit}`);
      } else if (min <= 0) {
        parts.push(`${label}≤ ${formatNumber(max)} ${unit}`);
      } else {
        parts.push(`${label}${formatNumber(min)}–${formatNumber(max)} ${unit}`);
      }
    }
  }
  return parts.join(" · ");
}

/** The patient's value for a criterion, with the unit to compare in. */
function patientMeasure(kind: CriterionKind, p: PatientContext): Measure | null {
  if (kind === "age") {
    return p.age != null ? { value: p.age, unit: "ans" } : null;
  }
  if (kind === "weight") {
    return p.weight != null ? { value: p.weight, unit: "kg" } : null;
  }
  return p[kind];
}

/* --------------------- Interval rules for the card --------------------- */

/**
 * POSOS's interval rules that apply to a condition no matter which dosage
 * entry is chosen: the dose-less entries that carry a duration — POSOS's
 * way of stating gabapentine's 12 h spacing for epilepsy or paracétamol's
 * 4/6/8 h spacing. They can't be rows in the dose dropdown (nothing to
 * pick — no dose amount), so the review card carries them as a hint under
 * the dose. POSOS never states the direction ("at least" vs "at most"):
 * the value shows exactly as POSOS gives it, with the entry's own
 * qualifiers in parentheses (age group, adjustment conditions, criteria
 * bands — real paracétamol entries scope their 8 h rule to "insuffisance
 * rénale" with a CrCl ≤ 10 mL/min band). An entry with no indication
 * applies to the whole clinical drug (POSOS attaches some intervals to
 * the drug, not to a condition); identical hints show once.
 */
export function intervalConstraints(
  mono: PososMonograph,
  condition: string,
  p?: PatientContext,
): string[] {
  const hints = (mono.dosages ?? [])
    .filter(
      (d) =>
        doseValue(d) === undefined &&
        d.timing?.boundsDuration?.value != null &&
        ((d.indications ?? []).length === 0 ||
          (d.indications ?? []).some((i) => i.condition === condition)),
    )
    .map((d) => {
      const b = d.timing.boundsDuration;
      const duration = `${formatNumber(b.value)} ${b.unit}`;
      const qualifiers = [
        d.patient?.ageGroups?.join("/"),
        ...entryConditions(d),
        formatEntryCriteria(d, p),
      ].filter(Boolean);
      return qualifiers.length > 0 ? `${duration} (${qualifiers.join(" · ")})` : duration;
    });
  return [...new Set(hints)];
}

/**
 * true / false when the note gives a value in a unit EVERY band states
 * (bands are conjunctive: all must fit); null otherwise.
 */
function meets(c: Criterion, p: PatientContext): boolean | null {
  const m = patientMeasure(c.kind, p);
  if (!m) {
    return null;
  }
  const ranges = c.bands.map(
    (b) => b.ranges.find((r) => unitKey(r.unit) === unitKey(m.unit)) ?? null,
  );
  return ranges.some((r) => r == null)
    ? null
    : ranges.every((r) => m.value >= r.min && m.value <= r.max);
}

const UNIT_LABEL: Record<UiLang, Record<string, string>> = {
  // POSOS writes "ans"; only English spells it out.
  en: { ans: "years" },
  fr: {},
};
const KIND_SUFFIX: Record<UiLang, Partial<Record<CriterionKind, string>>> = {
  en: { creatinine: " creatinine", egfr: " eGFR" },
  fr: { creatinine: " créatinine", egfr: " eGFR" },
};

/**
 * "≥ 80 years", "41–50 kg", "≤ 30 mL/min", in the patient's unit when
 * possible. Every band is shown, joined as the conjunctive list it is
 * ("≥ 15 j and ≤ 12 years" / "≥ 15 j et ≤ 12 ans").
 */
function formatCriterion(c: Criterion, p: PatientContext, lang: UiLang = "en"): string {
  const m = patientMeasure(c.kind, p);
  return c.bands
    .map((band) => {
      const { unit, min, max } =
        (m && band.ranges.find((r) => unitKey(r.unit) === unitKey(m.unit))) ?? band.ranges[0];
      const label = `${UNIT_LABEL[lang][unit] ?? unit}${KIND_SUFFIX[lang][c.kind] ?? ""}`;
      if (max === Infinity) {
        return `≥ ${formatNumber(min)} ${label}`;
      }
      return min > 0
        ? `${formatNumber(min)}–${formatNumber(max)} ${label}`
        : `≤ ${formatNumber(max)} ${label}`;
    })
    .join(lang === "fr" ? " et " : " and ");
}

type CriteriaFit = "none" | "match" | "mismatch" | "unknown" | "combined";

/**
 * How the entry's criteria fit the patient. Several criterion types on one
 * entry are "combined": POSOS's criteria are conjunctive ("any one of" label
 * rules appear as separate entries, one per criterion — e.g. dabigatran — and
 * paediatric bands pair age with weight).
 */
export function criteriaFit(d: PososDosage, p: PatientContext): CriteriaFit {
  const criteria = criteriaOf(d);
  if (criteria.length === 0) {
    return "none";
  }
  if (criteria.length > 1) {
    return "combined";
  }
  const met = meets(criteria[0], p);
  return met == null ? "unknown" : met ? "match" : "mismatch";
}

/**
 * True only when the note states a value for EVERY criterion of the entry
 * (in a unit POSOS uses) and all are met. This is what lets a multi-criteria
 * entry apply: any unknown criterion keeps it unapplied and flagged.
 */
export function allCriteriaMet(d: PososDosage, p: PatientContext): boolean {
  const criteria = criteriaOf(d);
  return criteria.length > 0 && criteria.every((c) => meets(c, p) === true);
}

/* ------------------------------ Groups ------------------------------- */

const GROUP_PATTERNS: [AdjustmentGroup, RegExp][] = [
  ["dialysis", /dialyse/],
  ["anuria", /anurie/],
  ["elderly", /sujet age/],
  ["renal", /insuffisance renale/],
  ["hepatic", /insuffisance hepatique/],
  ["cardiac", /insuffisance cardiaque/],
];

/** Conditions that describe the treatment, not the patient. */
const NOT_PATIENT_CONDITIONS = [/traitement a doses? elevees?/];

/** Every patient group a POSOS dosage entry is for (an entry can be for several). */
export function groupsOf(d: PososDosage): AdjustmentGroup[] {
  const labels = [d.adjustmentType ?? "", ...(d.conditions ?? [])].map(normalize).join(" | ");
  const groups = GROUP_PATTERNS.filter(([, re]) => re.test(labels)).map(([g]) => g);
  if (d.patient?.ageGroups?.includes("Senior") && !groups.includes("elderly")) {
    groups.push("elderly");
  }
  return groups;
}

/** The entry's first patient group, if any. */
export function adjustmentGroup(d: PososDosage): AdjustmentGroup | null {
  return groupsOf(d)[0] ?? null;
}

/** Patient conditions POSOS lists that none of the groups cover (e.g. "éthylisme (Chronique)"). */
export function otherConditions(d: PososDosage): string[] {
  return (d.conditions ?? []).filter((c) => {
    const n = normalize(c);
    return (
      !GROUP_PATTERNS.some(([, re]) => re.test(n)) &&
      !NOT_PATIENT_CONDITIONS.some((re) => re.test(n))
    );
  });
}

/** The hepatic severities an entry is for, e.g. ["mild", "moderate"]; [] when not stated. */
export function hepaticSeverities(d: PososDosage): HepaticSeverity[] {
  if (!groupsOf(d).includes("hepatic")) {
    return [];
  }
  const text = [...(d.conditions ?? []), ...(d.modifiers ?? [])].map(normalize).join(" ");
  const found: HepaticSeverity[] = [];
  if (/\bleger\b/.test(text)) {
    found.push("mild");
  }
  if (/\bmodere\b/.test(text)) {
    found.push("moderate");
  }
  if (/\bsevere\b/.test(text)) {
    found.push("severe");
  }
  return found;
}

/** A usable regimen (not a ceiling or a free-text "Autre" entry). */
function isRegimen(d: PososDosage): boolean {
  return d.nature !== "Autre" && d.nature !== "Maximale" && doseValue(d) !== undefined;
}

/** Does the note state what this group needs for this entry? */
function satisfied(group: AdjustmentGroup, d: PososDosage, p: PatientContext): boolean {
  switch (group) {
    case "dialysis":
      return p.dialysis === "present";
    case "anuria":
      return p.anuria === "present";
    case "cardiac":
      return p.heartFailure === "present";
    case "hepatic": {
      const severities = hepaticSeverities(d);
      return (
        p.hepatic === "present" &&
        (severities.length === 0 ||
          (p.hepaticSeverity != null && severities.includes(p.hepaticSeverity)))
      );
    }
    case "renal":
      return allCriteriaMet(d, p) && criteriaOf(d).some((c) => RENAL_KINDS.includes(c.kind));
    case "elderly":
      // Only by POSOS's own criteria, all stated and met — never by an age
      // threshold of ours. An entry with no criteria stays for the clinician.
      return allCriteriaMet(d, p);
    default:
      return false; // elderly-like: never applied automatically
  }
}

/** Ranking penalty: prefer entries whose criteria are known to fit. Lower is better. */
export function criteriaPenalty(d: PososDosage, p: PatientContext): number {
  if (allCriteriaMet(d, p)) {
    return 0; // fully stated and met: no penalty, whatever the criteria types
  }
  const fit = criteriaFit(d, p);
  return fit === "combined" ? 300 : fit === "unknown" ? 60 : 0;
}

/**
 * The entries to pick the dose from. Entries that clearly don't fit are
 * dropped. Patient-specific regimens whose groups the note all states win;
 * otherwise the default regimens (no patient groups) decide. Group-specific
 * entries whose groups the note doesn't state, "Autre" ceilings and entries
 * with other conditions are never auto-picked — they stay in the card's
 * Check badges and the dose dropdown for the clinician.
 */
export function applicableDosages(
  candidates: PososDosage[],
  patient: PatientContext,
): PososDosage[] {
  const eligible = candidates.filter((d) => criteriaFit(d, patient) !== "mismatch");
  const byGroups = (wantGroups: boolean) =>
    eligible.filter((d) => {
      const groups = groupsOf(d);
      return (
        isRegimen(d) &&
        otherConditions(d).length === 0 &&
        groups.length > 0 === wantGroups &&
        groups.every((g) => satisfied(g, d, patient))
      );
    });
  const adjusted = byGroups(true);
  return adjusted.length > 0 ? adjusted : byGroups(false);
}

/* ------------------------------ Checks ------------------------------- */

/** Compare criteria of the given kinds across entries: met, not met, or not comparable. */
function criteriaStatus(entries: PososDosage[], kinds: CriterionKind[] | null, p: PatientContext) {
  const results = entries.flatMap((d) =>
    criteriaOf(d)
      .filter((c) => !kinds || kinds.includes(c.kind))
      .map((c) => meets(c, p)),
  );
  if (results.some((r) => r === true)) {
    return "present" as const;
  }
  if (results.length > 0 && results.every((r) => r === false)) {
    return "absent" as const;
  }
  return "unknown" as const;
}

function groupStatus(
  group: AdjustmentGroup,
  entries: PososDosage[],
  p: PatientContext,
): { status: FactorStatus; note?: Localized } {
  if (group === "elderly") {
    if (entries.some((d) => criteriaOf(d).length === 0)) {
      // An elderly entry without criteria: only the clinician can decide.
      return { status: "unknown" };
    }
    return { status: criteriaStatus(entries, null, p) };
  }
  if (group === "renal") {
    const comparable = entries.some((d) =>
      criteriaOf(d).some((c) => RENAL_KINDS.includes(c.kind) && meets(c, p) != null),
    );
    if (comparable) {
      return { status: criteriaStatus(entries, RENAL_KINDS, p) };
    }
    if (p.crcl == null && p.creatinine == null && p.egfr != null) {
      return {
        status: "present",
        note: {
          en: "eGFR stated, POSOS uses CrCl",
          fr: "eGFR indiqué, POSOS utilise la CrCl",
        },
      };
    }
    return { status: p.renal };
  }
  if (group === "hepatic" && p.hepatic === "present") {
    const severities = [...new Set(entries.flatMap(hepaticSeverities))];
    if (severities.length > 0 && p.hepaticSeverity == null) {
      return {
        status: "present",
        note: {
          en: "severity not in the note",
          fr: "sévérité non précisée dans la note",
        },
      };
    }
    if (severities.length > 0 && !severities.includes(p.hepaticSeverity)) {
      const covers = (lang: UiLang) => severities.map((s) => SEVERITY_LABELS[lang][s]).join("–");
      return {
        status: "present",
        note: {
          en: `POSOS hepatic dose is for ${covers("en")}`,
          fr: `La posologie hépatique POSOS couvre ${covers("fr")}`,
        },
      };
    }
    return { status: "present" };
  }
  return {
    status:
      group === "hepatic"
        ? p.hepatic
        : group === "dialysis"
          ? p.dialysis
          : group === "anuria"
            ? p.anuria
            : p.heartFailure,
  };
}

/** POSOS's own criterion for a group, if any, e.g. " (≥ 80 years, ≤ 60 kg)". */
function groupDetail(group: AdjustmentGroup, entries: PososDosage[], p: PatientContext): Localized {
  if (group === "hepatic") {
    const severities = [...new Set(entries.flatMap(hepaticSeverities))];
    const empty = { en: "", fr: "" };
    return severities.length > 0
      ? {
          en: ` (${severities.map((s) => SEVERITY_LABELS.en[s]).join(", ")})`,
          fr: ` (${severities.map((s) => SEVERITY_LABELS.fr[s]).join(", ")})`,
        }
      : empty;
  }
  const first = entries.find((d) => criteriaOf(d).length > 0);
  return first
    ? {
        en: ` (${criteriaOf(first)
          .map((c) => formatCriterion(c, p))
          .join(", ")})`,
        fr: ` (${criteriaOf(first)
          .map((c) => formatCriterion(c, p, "fr"))
          .join(", ")})`,
      }
    : { en: "", fr: "" };
}

/** The hint tail when the note doesn't state the group, e.g. "not in the note". */
function hintFor(level: DoseCheck["level"], group: AdjustmentGroup, p: PatientContext): Localized {
  if (level === "warn") {
    return { en: "in the note", fr: "dans la note" };
  }
  return group === "elderly" && p.age != null
    ? { en: `age ${p.age}`, fr: `âge ${p.age}` }
    : { en: "not in the note", fr: "non précisé dans la note" };
}

/** The criterion kind's clinical shorthand, e.g. "CrCl" / "créatinine". */
function criterionName(kind: CriterionKind, lang: UiLang): string {
  if (kind === "crcl") {
    return "CrCl";
  }
  if (kind === "egfr") {
    return "eGFR";
  }
  return lang === "fr" ? "créatinine" : "creatinine";
}

function adjustedLabel(group: AdjustmentGroup, entry: PososDosage, p: PatientContext): Localized {
  if (group === "renal") {
    const c = criteriaOf(entry).find((x) => RENAL_KINDS.includes(x.kind));
    const m = c && patientMeasure(c.kind, p);
    const value = (lang: UiLang) =>
      m ? `${criterionName(c.kind, lang)} ${m.value} ${m.unit}` : groupLabel(group, lang);
    return {
      en: `${groupLabel(group)} · ${value("en")}`,
      fr: `${groupLabel(group, "fr")} · ${value("fr")}`,
    };
  }
  if (group === "hepatic" && hepaticSeverities(entry).length > 0 && p.hepaticSeverity) {
    return {
      en: `${groupLabel(group)} · ${SEVERITY_LABELS.en[p.hepaticSeverity]}`,
      fr: `${groupLabel(group, "fr")} · ${SEVERITY_LABELS.fr[p.hepaticSeverity]}`,
    };
  }
  return { en: groupLabel(group), fr: groupLabel(group, "fr") };
}

/**
 * For the chosen entry: a short "adjusted for" label, and what the clinician
 * should still check (ruled-out items are left out). Both are per UI
 * language (see uiLang.ts) — the dose may have been picked before the
 * language was switched.
 */
export function describeAdjustment(
  candidates: PososDosage[],
  entry: PososDosage,
  patient: PatientContext,
): { adjustedFor?: Localized; check: DoseCheck[] } {
  const chosen = groupsOf(entry);
  const check: DoseCheck[] = [];
  for (const group of GROUPS) {
    const entries = candidates.filter((d) => groupsOf(d).includes(group));
    if (chosen.includes(group) || entries.length === 0) {
      continue;
    }
    const { status, note } = groupStatus(group, entries, patient);
    if (status === "absent") {
      continue;
    }
    const level = status === "present" ? "warn" : "quiet";
    const detail = groupDetail(group, entries, patient);
    const tail = note ?? hintFor(level, group, patient);
    check.push({
      group,
      level,
      hint: {
        en: `Separate POSOS ${groupLabel(group).toLowerCase()} dose${detail.en} · ${tail.en}`,
        fr: `Posologie POSOS distincte pour ${groupLabel(group, "fr").toLowerCase()}${detail.fr} · ${tail.fr}`,
      },
    });
  }

  // Doses for conditions the extraction doesn't look for: always for the clinician.
  const others = [...new Set(candidates.filter((d) => d !== entry).flatMap(otherConditions))];
  if (others.length > 0) {
    check.push({
      group: "other",
      level: "quiet",
      hint: {
        en: `Separate POSOS dose for: ${others.join(", ")}`,
        fr: `Posologie POSOS distincte pour : ${others.join(", ")}`,
      },
    });
  }

  // The chosen dose itself may assume a weight band the note doesn't give.
  const weight = criteriaOf(entry).find((c) => c.kind === "weight");
  if (weight && patient.weight == null) {
    check.push({
      group: "weight",
      level: "quiet",
      hint: {
        en: `Dose assumes ${formatCriterion(weight, patient)} · weight not in the note`,
        fr: `La posologie suppose ${formatCriterion(weight, patient, "fr")} · poids non précisé dans la note`,
      },
    });
  }

  const adjustedFor =
    chosen.length > 0
      ? {
          en: chosen.map((g) => adjustedLabel(g, entry, patient).en).join(" + "),
          fr: chosen.map((g) => adjustedLabel(g, entry, patient).fr).join(" + "),
        }
      : undefined;
  return { adjustedFor, check };
}
