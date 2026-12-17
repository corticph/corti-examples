/**
 * Types for the `.dosage` pipeline: extraction → POSOS lookup → dose
 * selection. POSOS shapes mirror what the POSOS MCP tools actually return
 * (see server/lib/pososMcp.ts); they're kept loose where the payload varies.
 */

import type { EvidenceMark } from "./noteMarks";

/* ---------------------------- Extraction ---------------------------- */

/** One drug the extraction agent found in the note's plan section. */
export interface ExtractedDrug {
  /** The drug name exactly as written in the note (used for highlighting). */
  drug: string;
  /** English INN, e.g. "atorvastatin". */
  ingredient: string;
  /** French DCI as used by POSOS, e.g. "atorvastatine". */
  ingredientFr: string;
  /** Indication in English, as understood from the note. */
  indication: string;
  /** Indication as a French clinical term, e.g. "hypertension artérielle". */
  indicationFr: string;
  /** Dose already written next to the drug in the note ("" if none). */
  doseInText: string;
  /** Verbatim words from the note the indication is based on ("" if none). */
  indicationEvidence?: string | string[];
}

/** What the note says about a patient factor. */
export type FactorStatus = "present" | "absent" | "unknown";

/** A value with its unit exactly as the note states it. */
export interface Measure {
  value: number;
  unit: string;
}

/** Patient factors from the note that change which POSOS dose applies. */
export interface PatientContext {
  /** Age in years, only when the note states it. Never changes the dose on its own. */
  age: number | null;
  /** Body weight in kg, only when the note states it in kg (POSOS uses kg). */
  weight: number | null;
  /** Creatinine clearance as stated, e.g. 25 mL/min (what French labels dose by). */
  crcl: Measure | null;
  /** eGFR as stated, e.g. 25 mL/min/1.73m². Only compared with POSOS eGFR criteria, never with CrCl. */
  egfr: Measure | null;
  /** Serum creatinine as stated, e.g. 150 µmol/L or 1.7 mg/dL. Never converted. */
  creatinine: Measure | null;
  renal: FactorStatus;
  hepatic: FactorStatus;
  /** Only when the note states it in words or as a Child-Pugh class/score. */
  hepaticSeverity: HepaticSeverity | null;
  dialysis: FactorStatus;
  anuria: FactorStatus;
  heartFailure: FactorStatus;
}

export type HepaticSeverity = "mild" | "moderate" | "severe";

/** Patient groups POSOS can have a separate dose for. */
export type AdjustmentGroup = "elderly" | "renal" | "hepatic" | "dialysis" | "anuria" | "cardiac";

/**
 * Something the applet shows or writes in both UI languages (see uiLang.ts),
 * e.g. the dose text for the note: en "1.25 mg once daily", fr
 * "1.25 mg 1 fois par jour". Computed up front by the pure helpers so the
 * language can be switched after a run without re-running them.
 */
export interface Localized {
  en: string;
  fr: string;
}

/**
 * Something on the chosen dose for the clinician to check: a separate POSOS
 * dose that wasn't applied, or a weight band the dose assumes. "warn": the
 * note says it applies; "quiet": the note doesn't say. Ruled-out items are
 * not listed at all.
 */
export interface DoseCheck {
  group: AdjustmentGroup | "weight" | "other";
  level: "warn" | "quiet";
  /** Hover text per UI language, e.g. en "Separate POSOS elderly dose
   *  (≥ 80 years) · not in the note". */
  hint: Localized;
}

/* ------------------------------- POSOS ------------------------------ */

export interface PososAutocompleteCandidate {
  id: { code: string };
  name: string;
  type: "INGREDIENT" | "BRANDED_DRUG" | "CLINICAL_DRUG" | string;
  similarity?: number;
  ingredients?: string[];
  atc?: string;
}

export interface PososAutocompleteResult {
  query: string;
  candidates: PososAutocompleteCandidate[];
}

export interface PososQuantity {
  value: number;
  unit: string;
}

export interface PososIndication {
  condition: string;
  therapeuticUse?: string[];
  /** POSOS states demographics per indication (clomifène: gender "Femme"). */
  patient?: { ageGroups?: string[]; gender?: string } | null;
  comment?: string | null;
}

export interface PososDosage {
  nature?: string;
  /** Route of administration, French (e.g. "Voie intraveineuse"), only when
   *  POSOS distinguishes one for this entry (absent for e.g. oral tablets). */
  pathway?: string | null;
  adjustmentType?: string | null;
  indications?: PososIndication[];
  conditions?: string[];
  modifiers?: string[];
  patient?: {
    ageGroups?: string[];
    gender?: string;
    /** Numeric ranges the entry applies to, e.g. creatinine clearance 10–30 mL/min. */
    continuousCriteria?: { type: string; min?: number; max?: number; unit: string }[];
  } | null;
  dose?: {
    range?: { low?: PososQuantity; high?: PososQuantity };
    quantity?: PososQuantity;
  };
  timing?: {
    frequency?: number;
    period?: number;
    periodUnit?: string;
    times?: string[];
    /** Treatment duration, e.g. { value: 10, unit: "jour(s)" }. */
    boundsDuration?: PososQuantity;
  };
  instructions?: string[];
  comment?: string | null;
}

export interface PososMonograph {
  designation: string;
  indications: PososIndication[];
  dosages: PososDosage[];
  alerts?: unknown[];
  adverseEffects?: unknown[];
  drugClasses?: unknown[];
}

/** One raw POSOS tool call, kept for the transparency panel. */
export interface PososCallRecord {
  tool: string;
  arguments: Record<string, unknown>;
  response: unknown;
  ms: number;
}

/* ----------------------------- Pipeline ----------------------------- */

export type StepStatus = "pending" | "running" | "done" | "failed" | "skipped";

/** A labelled value shown under a step (text, a list, or raw JSON). */
export type StepDetail =
  | { kind: "text"; label: string; value: string }
  | { kind: "list"; label: string; items: string[] }
  | { kind: "json"; label: string; value: unknown };

export interface PipelineStep {
  id: string;
  title: string;
  status: StepStatus;
  startedAt?: number;
  endedAt?: number;
  /** One-line outcome, e.g. "Found MV00000803 — Ramipril 5 mg comprimé". */
  summary?: string;
  details: StepDetail[];
}

export interface DoseSelection {
  /** The dose text for the note ("Final" line), per UI language, e.g.
   *  en "1.25 mg once daily" / fr "1.25 mg 1 fois par jour". */
  dosage: Localized;
  /** Exact value the clinician picked within the entry's dose range. */
  amount?: number;
  mvCode: string;
  designation: string;
  /** The POSOS condition the dose was selected for. */
  condition: string;
  /** The POSOS dosage entry the dose came from, verbatim. */
  entry: PososDosage;
  /** Why this entry was picked over the others. */
  reason: string;
  /** Short label when the dose is a patient-specific one, per UI language,
   *  e.g. en "Renal · 25 mL/min" / fr "Insuffisance rénale · 25 mL/min". */
  adjustedFor?: Localized;
  /** POSOS interval rules for the indication, independent of the chosen
   *  entry, e.g. ["12 h"] (gabapentine) or ["8 h (insuffisance rénale · CrCl
   *  ≤ 10 mL/min)"] (paracétamol). Not pickable entries, so shown as a hint. */
  intervals?: string[];
  /** Separate POSOS doses that weren't applied: for the clinician to check. */
  check: DoseCheck[];
  /** Set when the ranker agent (dosageAgents.ts) judged this entry the most
   *  probable one — the deterministic rules couldn't decide (a pending
   *  candidate, no entry the note applies, see rankDose in
   *  dosagePipeline.ts). The dropdown shows it amber-filled with a "?"
   *  instead of green. `reason` is the agent's one-sentence rationale
   *  (English, like the trace), `missingFact` the single fact that would
   *  most change the answer. A clinician's own pick never carries it. */
  agentPick?: { reason: string; missingFact?: string };
}

/** A monograph fetched during a drug's lookup, kept so the clinician can
 * re-pick the indication without another POSOS round trip. */
export interface FetchedMonograph {
  mvCode: string;
  monograph: PososMonograph;
  /** The monograph's indication conditions (see monographConditions). */
  conditions: string[];
}

export interface DrugRun {
  drug: ExtractedDrug;
  status: StepStatus;
  steps: PipelineStep[];
  result?: DoseSelection;
  /** Why the drug has no dose, shown in the review card's Dose line, per
   * UI language — e.g. en "No indication found for this drug in the note.
   * Choose an indication to get a dose." / fr "Aucune indication trouvée
   * pour ce médicament dans la note. Choisissez une indication pour
   * obtenir une posologie." Computed when the pipeline fails so the
   * language can be switched afterwards; the trace's step summaries keep
   * the English text (the `en` side). */
  error?: Localized;
  /** Every monograph fetched for this drug, in the order they were tried. */
  monographs?: FetchedMonograph[];
  /** Set when the clinician picked the indication instead of the matcher. */
  indicationChosenByClinician?: boolean;
  /** Set when the clinician picked the dosage entry instead of the rules. */
  doseChosenByClinician?: boolean;
}

export interface DosageRun {
  id: string;
  status: "running" | "done" | "failed";
  startedAt: number;
  endedAt?: number;
  /** Note text sent to the extraction agent. */
  context: string;
  /** Patient factors the extraction agent found in the note. */
  patient: PatientContext;
  /** Words in the note to underline: what the POSOS lookup is based on. */
  evidence: EvidenceMark[];
  extraction: PipelineStep;
  drugs: DrugRun[];
  error?: string;
}
