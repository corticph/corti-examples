/**
 * The POSOS `.dosage` pipeline — explicit steps instead of one opaque agent:
 *
 *   1. Extract (LLM, no tools): plan drugs + indications, the patient
 *      factors the dose depends on, and the note's words for each.
 *   Then, for every drug in parallel:
 *   2. Find ingredient (POSOS search_drugs): French name, strengths, forms.
 *   3. Find clinical drug (POSOS search_drugs, batched): the MV… code.
 *   4. Fetch monograph (POSOS get_drug_monograph).
 *   5. Match indication: text match against the monograph's conditions,
 *      falling back to a small LLM call only when ambiguous.
 *   6. Select dose: deterministic pick of the adult starting/standard dose,
 *      or a patient-specific dose when the note states what it is for
 *      (patientAdjustments.ts); anything not applied becomes a check badge.
 *      When the rules can't decide — a candidate the note points toward
 *      without completing its criteria, and the fallback default pick —
 *      a third tool-less agent judges the most probable entry instead
 *      (rankDose below): a probabilistic suggestion, shown differently
 *      from the rules' own picks.
 *
 * Every step records what went in, what came back (raw POSOS responses
 * verbatim) and how long it took, so the panel can show exactly what
 * happened. State lives in a tiny external store (useSyncExternalStore).
 * Monographs are kept per drug so the clinician can re-pick the indication
 * afterwards (chooseIndication) without another POSOS call.
 */
import { useSyncExternalStore } from "react";
import { EXTRACTION_AGENT, MATCH_AGENT, RANK_AGENT } from "./dosageAgents";
import type { AgentRunner } from "./helperAgents";
import { collectEvidence } from "./noteMarks";
import { parseJsonReply } from "./parseJsonReply";
import {
  applicableDosages,
  appliedToPatient,
  criteriaPenalty,
  describeAdjustment,
  doseRowFit,
  groupLabel,
  intervalConstraints,
  NO_PATIENT_FACTORS,
  pendingAdjustment,
  toPatientContext,
} from "./patientAdjustments";
import {
  brandLevelClinicalDrugs,
  buildClinicalDrugQueries,
  collectHints,
  declaredIngredients,
  describeDosage,
  dosagesForCondition,
  doseRange,
  formatDose,
  formatDoseFr,
  formatDoseRange,
  formatDoseRangeFr,
  matchConditionByText,
  monographConditions,
  pickClinicalDrugs,
  routeShortLabel,
  selectDosage,
} from "./pososLookup";
import type {
  DosageRun,
  DoseSelection,
  DrugRun,
  ExtractedDrug,
  FetchedMonograph,
  Localized,
  PatientContext,
  PipelineStep,
  PososAutocompleteResult,
  PososCallRecord,
  PososDosage,
  PososMonograph,
  StepDetail,
} from "./types";
import type { UiLang } from "./uiLang";

/* ------------------------------- Store ------------------------------- */

let run: DosageRun | null = null;
const listeners = new Set<() => void>();

function emit() {
  for (const l of listeners) {
    l();
  }
}

function subscribe(l: () => void) {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
}

export function useDosageRun(): DosageRun | null {
  return useSyncExternalStore(
    subscribe,
    () => run,
    () => run,
  );
}

export function clearDosageRun() {
  run = null;
  emit();
}

/** Apply an immutable update to the current run (ignored if superseded). */
function update(runId: string, fn: (r: DosageRun) => DosageRun) {
  if (!run || run.id !== runId) {
    return;
  }
  run = fn(run);
  emit();
}

function newStep(id: string, title: string): PipelineStep {
  return { id, title, status: "pending", details: [] };
}

/* ----------------------------- Utilities ----------------------------- */

async function callPosos(tool: string, args: Record<string, unknown>): Promise<PososCallRecord> {
  const started = Date.now();
  const res = await fetch(`/api/posos/tools/${encodeURIComponent(tool)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ arguments: args }),
  });
  const body = (await res.json().catch(() => ({}))) as {
    data?: unknown;
    isError?: boolean;
    error?: string;
  };
  if (!res.ok) {
    throw new Error(body.error ?? `POSOS ${tool} failed (${res.status})`);
  }
  if (body.isError) {
    throw new Error(
      `POSOS ${tool} returned an error: ${typeof body.data === "string" ? body.data : JSON.stringify(body.data)}`,
    );
  }
  return {
    tool,
    arguments: args,
    response: body.data,
    ms: Date.now() - started,
  };
}

/**
 * `search_drugs` answers `{ results: [{ query, candidates }] }`; accept a bare
 * array too so trimmed responses keep working.
 */
function asAutocomplete(data: unknown): PososAutocompleteResult[] {
  const results = (data as { results?: unknown })?.results;
  if (Array.isArray(results)) {
    return results as PososAutocompleteResult[];
  }
  return Array.isArray(data) ? (data as PososAutocompleteResult[]) : [];
}

function callDetails(label: string, call: PososCallRecord): StepDetail[] {
  return [
    {
      kind: "json",
      label: `${label} — sent to POSOS (${call.tool})`,
      value: call.arguments,
    },
    {
      kind: "json",
      label: `${label} — POSOS response (verbatim, ${call.ms} ms)`,
      value: call.response,
    },
  ];
}

/* ------------------------------ Pipeline ------------------------------ */

/**
 * Run the full pipeline for `context` (the note text before `.dosage`).
 * Resolves with the finished run; progress is observable via useDosageRun().
 * `lang` only sets the evidence hover labels' language (see noteMarks.ts);
 * the pipeline's own steps, summaries and reasons stay English —
 * they are the technical record of what happened (the trace), not UI
 * chrome. The one exception is a drug's failure message (DrugRun.error):
 * the review card shows it to the clinician, so it is localized (en/fr,
 * see types.ts), with its English side doubling as the trace's text.
 */
export async function runDosagePipeline(
  context: string,
  runAgent: AgentRunner,
  lang: UiLang = "en",
): Promise<DosageRun> {
  const id = crypto.randomUUID();
  run = {
    id,
    status: "running",
    startedAt: Date.now(),
    context,
    patient: NO_PATIENT_FACTORS,
    evidence: [],
    extraction: newStep("extract", "Extract drugs and indications from the note"),
    drugs: [],
  };
  emit();

  const setExtraction = (patch: Partial<PipelineStep>) =>
    update(id, (r) => ({ ...r, extraction: { ...r.extraction, ...patch } }));

  // ---- Step 1: extraction ------------------------------------------------
  let drugs: ExtractedDrug[];
  let patient: PatientContext = NO_PATIENT_FACTORS;
  setExtraction({ status: "running", startedAt: Date.now() });
  try {
    const reply = await runAgent(EXTRACTION_AGENT, context);
    const parsed = parseJsonReply<{ drugs?: ExtractedDrug[]; patient?: unknown }>(reply);
    if (!parsed || !Array.isArray(parsed.drugs)) {
      throw new Error(`Extraction agent didn't return the expected JSON: ${reply.slice(0, 300)}`);
    }
    drugs = parsed.drugs.filter((d) => d?.drug);
    patient = toPatientContext(parsed.patient);
    const evidence = collectEvidence(drugs, parsed.patient, patient, lang);
    update(id, (r) => ({ ...r, patient, evidence }));
    setExtraction({
      status: "done",
      endedAt: Date.now(),
      summary:
        drugs.length === 0
          ? "No drugs found in the plan section"
          : `Found ${drugs.length} drug${drugs.length === 1 ? "" : "s"}: ${drugs.map((d) => d.drug).join(", ")}`,
      details: [
        {
          kind: "list",
          label: "Extracted",
          items: drugs.map(
            (d) =>
              `${d.drug} → ${d.ingredientFr || d.ingredient} · for ${d.indication}${d.indicationFr ? ` (${d.indicationFr})` : ""}${d.doseInText ? ` · dose already in note: ${d.doseInText}` : ""}`,
          ),
        },
        { kind: "text", label: "Patient factors", value: describePatient(patient) },
        {
          kind: "list",
          label: "Underlined in the note",
          items: evidence.map((m) => `${m.label}: "${m.quote}"`),
        },
        {
          kind: "json",
          label: "Extraction agent reply (raw)",
          value: reply,
        },
      ],
    });
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    setExtraction({ status: "failed", endedAt: Date.now(), summary: message });
    update(id, (r) => ({
      ...r,
      status: "failed",
      endedAt: Date.now(),
      error: message,
    }));
    return run;
  }

  // ---- Steps 2–6: per drug, in parallel -----------------------------------
  update(id, (r) => ({
    ...r,
    drugs: drugs.map(
      (drug): DrugRun => ({
        drug,
        status: drug.doseInText ? "skipped" : "pending",
        error: drug.doseInText
          ? {
              en: `Dose already in note (${drug.doseInText})`,
              fr: `Posologie déjà présente dans la note (${drug.doseInText})`,
            }
          : undefined,
        steps: drug.doseInText
          ? []
          : [
              newStep("ingredient", "Find the ingredient in POSOS"),
              newStep("clinical-drug", "Find the POSOS clinical drug (MV code)"),
              newStep("monograph", "Fetch the POSOS monograph"),
              newStep("indication", "Match the indication to the monograph"),
              newStep("dose", "Select the dose"),
            ],
      }),
    ),
  }));

  await Promise.all(
    drugs.map((drug, i) =>
      drug.doseInText ? undefined : lookupDrug(id, i, drug, runAgent, patient),
    ),
  );

  update(id, (r) => ({ ...r, status: "done", endedAt: Date.now() }));
  return run;
}

const MAX_MONOGRAPH_ATTEMPTS = 4;

/** Step 6 for one monograph + condition: the dose, or why there isn't one.
 * The why (`error`) is what the review card shows, in both UI languages;
 * `summary` stays the trace's English line. */
function pickDose(
  source: Pick<FetchedMonograph, "mvCode" | "monograph">,
  condition: string,
  patient: PatientContext,
): { result?: DoseSelection; summary: string; error?: Localized; details: StepDetail[] } {
  const mono = source.monograph;
  const candidates = dosagesForCondition(mono, condition);
  const picked = selectDosage(applicableDosages(candidates, patient), (d) =>
    criteriaPenalty(d, patient),
  );
  if (!picked) {
    const summary = `POSOS lists no dose for "${condition}"`;
    return {
      summary,
      error: {
        en: summary,
        fr: `POSOS ne liste aucune posologie pour « ${condition} »`,
      },
      details: [
        {
          kind: "list",
          label: "All dosage entries",
          items: mono.dosages.map(describeDosage),
        },
      ],
    };
  }
  return doseOutcome(source, condition, candidates, picked.entry, picked.reason, patient);
}

/**
 * Step 6b: the rules couldn't decide — a candidate is pending (the note
 * points toward it without completing its criteria, see doseRowFit) and
 * the deterministic pick would be the plain default. Ask the ranker agent
 * (dosageAgents.ts) for the most probable entry instead: a judgment the
 * rules can't make, never an override — RULED OUT entries are withheld
 * from it, and its answer is dropped unless it survives the rules' own
 * validation. Returns:
 *   - "picked": the validated suggestion (doseOutcome carries agentPick
 *     and the agent's trace details).
 *   - "dropped": the agent was asked but its answer didn't survive — the
 *     rules' pick stands and the trace records what the agent was given
 *     and replied, because a silent drop would be undiagnosable (and the
 *     dropdown shows nothing: pending rows carry no mark of their own).
 *   - null: never asked — no runner, no pending entry, or the rules
 *     decided on their own (the pick applies to the patient).
 */
async function rankDose(
  runAgent: AgentRunner | null,
  source: Pick<FetchedMonograph, "mvCode" | "monograph">,
  condition: string,
  patient: PatientContext,
  rules: { result?: DoseSelection },
): Promise<
  | { kind: "picked"; outcome: { result: DoseSelection; summary: string; details: StepDetail[] } }
  | { kind: "dropped"; details: StepDetail[] }
  | null
> {
  const candidates = dosagesForCondition(source.monograph, condition);
  // Ceilings and free-text entries are limits to check, not regimens to
  // pick — the same entries applicableDosages keeps out of the auto-pick.
  const regimens = candidates.filter((d) => d.nature !== "Maximale" && d.nature !== "Autre");
  const pending = candidates.filter((d) => pendingAdjustment(d, patient));
  if (
    !runAgent ||
    !rules.result ||
    pending.length === 0 ||
    regimens.length === 0 ||
    appliedToPatient(rules.result.entry, patient)
  ) {
    return null;
  }
  const verdict = (d: PososDosage) => {
    const fit = doseRowFit(d, patient);
    if (fit.tone === "ruledOut") {
      return `RULED OUT — ${fit.conflicts.map((c) => c.en).join("; ")}`;
    }
    if (fit.tone === "pending") {
      return `PENDING — the note points toward it, missing: ${fit.missing.map((m) => m.en).join("; ")}`;
    }
    return "default — no patient-specific criteria decided";
  };
  const lines = regimens.map((d, i) => `${i + 1}. ${describeDosage(d)} — ${verdict(d)}`);
  const reply = await runAgent(
    RANK_AGENT,
    `Patient factors stated in the note: ${describePatient(patient)}\n\nDosage entries for "${condition}":\n${lines.join("\n")}`,
  );
  const parsed = parseJsonReply<{ index?: number; reason?: string; missingFact?: string }>(reply);
  const entry =
    parsed?.index != null && Number.isInteger(parsed.index)
      ? regimens[parsed.index - 1]
      : undefined;
  if (!entry || doseRowFit(entry, patient).tone === "ruledOut") {
    const why = !reply.trim()
      ? "the agent replied with no text"
      : !parsed
        ? "the reply contained no JSON object"
        : parsed.index == null || !Number.isInteger(parsed.index)
          ? "the reply named no entry index"
          : !entry
            ? `the reply's index ${parsed.index} is out of range (1-${regimens.length})`
            : "the entry it named is ruled out by the note";
    return {
      kind: "dropped",
      details: [
        {
          kind: "text",
          label: "Why the rules can't decide",
          value: `The note points toward ${pending.length === 1 ? "one entry" : `${pending.length} entries`} without completing their criteria; the deterministic pick would be the default regimen`,
        },
        {
          kind: "list",
          label: "Entries given to the ranker agent (with the rules' verdicts)",
          items: lines,
        },
        {
          kind: "text",
          label: "Ranker agent answer dropped",
          value: `${why} — no suggestion is shown (a pending entry withdrew the rules' own)`,
        },
        { kind: "json", label: "Ranker agent reply (raw)", value: reply },
      ],
    };
  }
  const reason = parsed?.reason?.trim() || "Ranked most probable for this patient.";
  const missingFact = parsed?.missingFact?.trim();
  return {
    kind: "picked",
    outcome: doseOutcome(source, condition, candidates, entry, reason, patient, {
      reason,
      ...(missingFact ? { missingFact } : {}),
      details: [
        {
          kind: "text",
          label: "Why the rules can't decide",
          value: `The note points toward ${pending.length === 1 ? "one entry" : `${pending.length} entries`} without completing their criteria; the deterministic pick would be the default regimen`,
        },
        {
          kind: "list",
          label: "Entries given to the ranker agent (with the rules' verdicts)",
          items: lines,
        },
        ...(missingFact
          ? [
              {
                kind: "text" as const,
                label: "Fact that would change the answer",
                value: missingFact,
              },
            ]
          : []),
        {
          kind: "json",
          label: "Ranker agent reply (raw)",
          value: reply,
        },
      ],
    }),
  };
}

/** One line for the trace, e.g. "renal function 25 mL/min, dialysis". */
function describePatient(p: PatientContext): string {
  const parts = [
    p.age != null ? `age ${p.age}` : "",
    p.weight != null ? `weight ${p.weight} kg` : "",
    p.crcl != null ? `CrCl ${p.crcl.value} ${p.crcl.unit}` : "",
    p.egfr != null ? `eGFR ${p.egfr.value} ${p.egfr.unit}` : "",
    p.creatinine != null ? `creatinine ${p.creatinine.value} ${p.creatinine.unit}` : "",
    p.renal !== "unknown" ? `renal impairment ${p.renal}` : "",
    p.hepatic !== "unknown" ? `hepatic impairment ${p.hepatic}` : "",
    p.hepaticSeverity ? `hepatic severity ${p.hepaticSeverity}` : "",
    p.dialysis !== "unknown" ? `dialysis ${p.dialysis}` : "",
    p.anuria !== "unknown" ? `anuria ${p.anuria}` : "",
    p.heartFailure !== "unknown" ? `heart failure ${p.heartFailure}` : "",
  ].filter(Boolean);
  return parts.join(", ") || "none stated in the note";
}

/**
 * The dose text for the note ("Final" line), with the route of
 * administration when POSOS states one for the entry ("1 g twice daily IV" /
 * "1 g 2 fois par jour IV"), in both UI languages at once — the language can
 * be switched between the run and Confirm, so both variants are pre-computed
 * and the note keeps whichever was current when the clinician confirmed.
 * A ranged entry shows its range ("1–2 g once daily") until the clinician
 * types an exact value — no value is picked automatically.
 */
function doseWithRoute(entry: PososDosage, amount?: number): Localized {
  const ranged = amount == null && doseRange(entry) != null;
  const withRoute = (doseText: string, route: string | undefined) =>
    route ? `${doseText} ${route}` : doseText;
  return {
    en: withRoute(
      ranged ? formatDoseRange(entry) : formatDose(entry, amount),
      routeShortLabel(entry.pathway),
    ),
    fr: withRoute(
      ranged ? formatDoseRangeFr(entry) : formatDoseFr(entry, amount),
      routeShortLabel(entry.pathway, "fr"),
    ),
  };
}

/** The result + dose-step record for one chosen dosage entry. `agent` set
 *  marks a ranker-agent suggestion (see rankDose): the entry is a judgment,
 *  not a rule's conclusion, so the result carries `agentPick` and the trace
 *  gains the verdicts, the pick, and the raw reply. */
function doseOutcome(
  source: Pick<FetchedMonograph, "mvCode" | "monograph">,
  condition: string,
  candidates: PososDosage[],
  entry: PososDosage,
  reason: string,
  patient: PatientContext,
  agent?: {
    reason: string;
    missingFact?: string;
    /** Trace: why the rules can't decide, the verdicts, the raw reply. */
    details: StepDetail[];
  },
): { result: DoseSelection; summary: string; details: StepDetail[] } {
  const dosage = doseWithRoute(entry);
  const { adjustedFor, check } = describeAdjustment(candidates, entry, patient);
  // POSOS's interval rules for the indication (gabapentine's 12 h
  // spacing) apply whichever entry is chosen — a hint on the card, not a
  // dropdown row (they carry no dose to pick).
  const intervals = intervalConstraints(source.monograph, condition, patient);
  return {
    result: {
      dosage,
      mvCode: source.mvCode,
      designation: source.monograph.designation,
      condition,
      entry,
      reason,
      adjustedFor,
      ...(intervals.length > 0 ? { intervals } : {}),
      check,
      ...(agent
        ? {
            agentPick: {
              reason: agent.reason,
              ...(agent.missingFact ? { missingFact: agent.missingFact } : {}),
            },
          }
        : {}),
    },
    summary: agent
      ? `${dosage.en} (most probable per the ranker agent)`
      : adjustedFor
        ? `${dosage.en} (${adjustedFor.en})`
        : dosage.en,
    details: [
      { kind: "text", label: "Why this entry", value: reason },
      { kind: "text", label: "Patient factors", value: describePatient(patient) },
      ...(check.length > 0
        ? [
            {
              kind: "text" as const,
              label: "Separate POSOS doses to check",
              value: check.map((c) => `${groupLabel(c.group)}: ${c.hint.en}`).join("; "),
            },
          ]
        : []),
      ...(intervals.length > 0
        ? [
            {
              kind: "text" as const,
              label: "POSOS interval rules for this indication",
              value: intervals.join(" · "),
            },
          ]
        : []),
      {
        kind: "list",
        label: `Dosage entries for "${condition}"`,
        items: candidates.map((d) => `${d === entry ? "✓ " : ""}${describeDosage(d)}`),
      },
      {
        kind: "json",
        label: "Chosen POSOS dosage entry (verbatim)",
        value: entry,
      },
      ...(agent?.details ?? []),
    ],
  };
}

/** The monograph the drug's current dose came from. */
function resultSource(drugRun: DrugRun): FetchedMonograph | undefined {
  const mvCode = drugRun.result?.mvCode;
  return drugRun.monographs?.find((m) => m.mvCode === mvCode);
}

/**
 * Every POSOS dosage entry the clinician can pick for the drug's current
 * indication, ceiling doses ("Maximale") included: the dropdown is where
 * the clinician sees POSOS's limits; only the automatic pick keeps them
 * out (applicableDosages). Entries are the monograph's own objects, so the
 * current `result.entry` is found by identity.
 */
export function selectableDosages(drugRun: DrugRun): PososDosage[] {
  const source = resultSource(drugRun);
  if (!source || !drugRun.result) {
    return [];
  }
  return dosagesForCondition(source.monograph, drugRun.result.condition);
}

/*
 * Clinician overrides. These change only the drug's final result (what the
 * card shows and what Confirm writes into the note). The pipeline steps are
 * deliberately left untouched: they stay the record of what the agent and
 * POSOS concluded, so the technical view always shows the original reasoning.
 */

/** The clinician picked another POSOS dosage entry for drug `index`. */
export function chooseDosage(index: number, entry: PososDosage) {
  if (!run) {
    return;
  }
  const drugRun = run.drugs[index];
  const source = drugRun && resultSource(drugRun);
  if (!drugRun?.result || !source) {
    return;
  }
  const candidates = selectableDosages(drugRun);
  if (!candidates.includes(entry)) {
    return;
  }
  const { result } = doseOutcome(
    source,
    drugRun.result.condition,
    candidates,
    entry,
    "Chosen by clinician from the POSOS dosage entries.",
    run.patient,
  );
  update(run.id, (r) => ({
    ...r,
    drugs: r.drugs.map((d, i) => (i === index ? { ...d, result, doseChosenByClinician: true } : d)),
  }));
}

/** The clinician picked an exact value within the entry's dose range. */
export function chooseDoseAmount(index: number, amount: number) {
  if (!run) {
    return;
  }
  const result = run.drugs[index]?.result;
  const range = result && doseRange(result.entry);
  if (!range || !(amount >= range.low && amount <= range.high)) {
    return;
  }
  update(run.id, (r) => ({
    ...r,
    drugs: r.drugs.map((d, i) =>
      i === index
        ? {
            ...d,
            result: {
              ...result,
              amount,
              dosage: doseWithRoute(result.entry, amount),
            },
            doseChosenByClinician: true,
          }
        : d,
    ),
  }));
}

/** The clinician-editable part of a drug run (see chooseIndication etc.). */
export type DrugChoice = Pick<
  DrugRun,
  "status" | "result" | "error" | "indicationChosenByClinician" | "doseChosenByClinician"
>;

export function snapshotChoice(drugRun: DrugRun): DrugChoice {
  const { status, result, error, indicationChosenByClinician, doseChosenByClinician } = drugRun;
  return {
    status,
    result,
    error,
    indicationChosenByClinician,
    doseChosenByClinician,
  };
}

/** Put back a snapshot, e.g. when the clinician cancels an edit. */
export function restoreChoice(index: number, choice: DrugChoice) {
  if (!run) {
    return;
  }
  update(run.id, (r) => ({
    ...r,
    drugs: r.drugs.map((d, i) => (i === index ? { ...d, ...choice } : d)),
  }));
}

/** Every POSOS indication the clinician can pick for a drug (deduplicated). */
export function selectableConditions(drugRun: DrugRun): string[] {
  return [...new Set((drugRun.monographs ?? []).flatMap((m) => m.conditions))];
}

/**
 * The clinician picked a different POSOS indication for drug `index`:
 * re-select the dose from the monographs already fetched (no POSOS call).
 * When the rules can't decide, the ranker agent (`runAgent`, when the app
 * is connected) re-judges the most probable entry in the background and
 * replaces the suggestion; without it the rules' fallback suggestion
 * stands, uncolored.
 */
export function chooseIndication(
  index: number,
  condition: string,
  runAgent: AgentRunner | null = null,
) {
  if (!run) {
    return;
  }
  const drugRun = run.drugs[index];
  const source = drugRun?.monographs?.find((m) => m.conditions.includes(condition));
  if (!drugRun || !source) {
    return;
  }
  const runId = run.id;
  const pick = pickDose(source, condition, run.patient);
  update(runId, (r) => ({
    ...r,
    drugs: r.drugs.map((d, i) =>
      i === index
        ? {
            ...d,
            status: pick.result ? "done" : "failed",
            result: pick.result,
            error: pick.result ? undefined : pick.error,
            indicationChosenByClinician: true,
            doseChosenByClinician: false,
          }
        : d,
    ),
  }));
  void rankDose(runAgent, source, condition, run.patient, pick)
    .then((ranked) => {
      // Only a validated suggestion replaces the result; a dropped answer
      // keeps the rules' pick (its trace details belong to the lookup's dose
      // step, which this background path doesn't rewrite).
      if (!ranked || ranked.kind !== "picked") {
        return;
      }
      const outcome = ranked.outcome;
      update(runId, (r) => {
        const d = r.drugs[index];
        // The clinician moved on — another indication, or a dosage already
        // picked: keep their state, drop the stale suggestion.
        if (!d?.result || d.result.condition !== condition || d.doseChosenByClinician) {
          return r;
        }
        return {
          ...r,
          drugs: r.drugs.map((x, i) => (i === index ? { ...x, result: outcome.result } : x)),
        };
      });
    })
    .catch((e) => {
      // The background ranker call failed (agent or network): record it in
      // the drug's dose step instead of surfacing an unhandled rejection —
      // a silent failure here would be undiagnosable.
      const message = e instanceof Error ? e.message : String(e);
      update(runId, (r) => ({
        ...r,
        drugs: r.drugs.map((d, i) =>
          i === index
            ? {
                ...d,
                steps: d.steps.map((s) =>
                  s.id === "dose"
                    ? {
                        ...s,
                        details: [
                          ...s.details,
                          { kind: "text" as const, label: "Ranker agent failed", value: message },
                        ],
                      }
                    : s,
                ),
              }
            : d,
        ),
      }));
    });
}

/** Text match first; ask the matching agent only when that's inconclusive. */
async function matchIndication(
  runAgent: AgentRunner,
  drug: ExtractedDrug,
  indicationTerms: string[],
  conditions: string[],
): Promise<{ condition?: string; method: string; details: StepDetail[] }> {
  const textMatch = matchConditionByText(indicationTerms, conditions);
  const details: StepDetail[] = [
    {
      kind: "list",
      label: "Text match — condition words found in the note's indication (all must match)",
      items: textMatch.scores.slice(0, 6).map((s) => `${s.overlap}/${s.size} · ${s.condition}`),
    },
  ];
  if (textMatch.condition) {
    return { condition: textMatch.condition, method: "text match", details };
  }
  if (conditions.length === 1 && /unspecified/i.test(drug.indication)) {
    return {
      condition: conditions[0],
      method: "only indication in the monograph",
      details,
    };
  }
  const numbered = conditions.map((c, i) => `${i + 1}. ${c}`).join("\n");
  const reply = await runAgent(
    MATCH_AGENT,
    `Indication: ${drug.indication}${drug.indicationFr ? ` (${drug.indicationFr})` : ""}\nDrug: ${drug.ingredient}\n\nConditions:\n${numbered}`,
  );
  const parsed = parseJsonReply<{ index: number | null; reason?: string }>(reply);
  details.push({
    kind: "json",
    label: "Matching agent reply (raw)",
    value: reply,
  });
  // A null index is a legitimate "no match" (the prompt allows it); anything
  // that isn't an integer in range is unusable — say so in the trace instead
  // of indexing the array by coercion (rankDose validates the same way).
  const index = parsed?.index;
  if (index != null && (!Number.isInteger(index) || index < 1 || index > conditions.length)) {
    details.push({
      kind: "text",
      label: "Matching agent answer unusable",
      value: !Number.isInteger(index)
        ? `the reply's index ${JSON.stringify(index)} is not a number`
        : `the reply's index ${index} is out of range (1-${conditions.length})`,
    });
    return { method: "matching agent", details };
  }
  return {
    condition: index == null ? undefined : conditions[index - 1],
    method: "matching agent",
    details,
  };
}

async function lookupDrug(
  runId: string,
  index: number,
  drug: ExtractedDrug,
  runAgent: AgentRunner,
  patient: PatientContext,
) {
  const patchDrug = (patch: Partial<DrugRun>) =>
    update(runId, (r) => ({
      ...r,
      drugs: r.drugs.map((d, i) => (i === index ? { ...d, ...patch } : d)),
    }));
  const patchStep = (stepId: string, patch: Partial<PipelineStep>) =>
    update(runId, (r) => ({
      ...r,
      drugs: r.drugs.map((d, i) =>
        i === index
          ? {
              ...d,
              steps: d.steps.map((s) => (s.id === stepId ? { ...s, ...patch } : s)),
            }
          : d,
      ),
    }));
  const start = (stepId: string) => patchStep(stepId, { status: "running", startedAt: Date.now() });
  const done = (stepId: string, summary: string, details: StepDetail[]) =>
    patchStep(stepId, {
      status: "done",
      endedAt: Date.now(),
      summary,
      details,
    });

  let current = "ingredient";
  /** Fail the current step, mark the rest skipped, and stop this drug.
   * `message` is what the review card shows in the applet's UI language
   * (see uiLang.ts); the trace's step summary keeps the English text. */
  const fail = (message: Localized, details: StepDetail[] = []) => {
    update(runId, (r) => ({
      ...r,
      drugs: r.drugs.map((d, i) => {
        if (i !== index) {
          return d;
        }
        let reached = false;
        return {
          ...d,
          status: "failed",
          error: message,
          steps: d.steps.map((s) => {
            if (s.id === current) {
              reached = true;
              return {
                ...s,
                status: "failed",
                endedAt: Date.now(),
                summary: message.en,
                details: [...s.details, ...details],
              };
            }
            return reached ? { ...s, status: "skipped" } : s;
          }),
        };
      }),
    }));
  };

  patchDrug({ status: "running" });
  try {
    // ---- Step 2: ingredient -------------------------------------------
    current = "ingredient";
    start(current);
    const names = [
      ...new Set(
        [drug.ingredientFr, drug.ingredient, drug.drug]
          .map((n) => n?.trim().toLowerCase())
          .filter(Boolean),
      ),
    ];
    const first = await callPosos("search_drugs", { query: names });
    const firstResults = asAutocomplete(first.response);
    let hints = collectHints(firstResults);
    // Combination DCIs ("amoxicilline/acide clavulanique") have no
    // INGREDIENT entry in POSOS's autocomplete — POSOS attaches the
    // ingredients to the branded drugs it matches instead.
    const declared = hints.ingredientNames.length === 0 ? declaredIngredients(firstResults) : [];
    if (declared.length > 0) {
      hints = { ...hints, ingredientNames: declared };
    }
    if (hints.ingredientNames.length === 0) {
      fail(
        {
          en: `POSOS doesn't recognise "${names.join('" / "')}" as an ingredient`,
          fr: `POSOS ne reconnaît pas « ${names.join("» / «")} » comme ingrédient`,
        },
        callDetails("Lookup", first),
      );
      return;
    }
    done(current, `POSOS ingredient: ${hints.ingredientNames.join(", ")}`, [
      ...(declared.length > 0
        ? [
            {
              kind: "text" as const,
              label: "Source",
              value: "Ingredients POSOS declares on the matched drugs (combination)",
            },
          ]
        : []),
      {
        kind: "text",
        label: "Strengths seen on branded drugs",
        value: hints.strengths.join(", ") || "none",
      },
      {
        kind: "text",
        label: "Forms seen",
        value: hints.forms.join(", ") || "none",
      },
      ...callDetails("Lookup", first),
    ]);

    // ---- Step 3: clinical drug ----------------------------------------
    current = "clinical-drug";
    start(current);
    const calls: PososCallRecord[] = [];
    const allResults = [...firstResults];
    const tried = new Set(names);
    let ranked = pickClinicalDrugs(allResults, hints.ingredientNames);
    for (let round = 0; ranked.length === 0 && round < 3; round++) {
      const queries = buildClinicalDrugQueries(hints, tried);
      if (queries.length === 0) {
        break;
      }
      for (const q of queries) {
        tried.add(q.toLowerCase());
      }
      const call = await callPosos("search_drugs", { query: queries });
      calls.push(call);
      const results = asAutocomplete(call.response);
      allResults.push(...results);
      hints = collectHints(results, hints);
      ranked = pickClinicalDrugs(allResults, hints.ingredientNames);
    }
    const callDetailList = calls.flatMap((c, i) => callDetails(`Search round ${i + 1}`, c));
    if (ranked.length === 0) {
      // POSOS may still have matched brand-level clinical drugs (NV… codes) —
      // mirrors of branded drugs with no monograph (énoxaparine, insulines).
      // get_drug_monograph rejects them, so the drug still can't be dosed, but
      // the failure should name the real gap, not "nothing found".
      const brandOnly = brandLevelClinicalDrugs(allResults, hints.ingredientNames);
      fail(
        brandOnly.length > 0
          ? {
              en: "POSOS lists only brand-level clinical drugs (NV… codes) for this drug — they carry no monograph, so there is nothing to dose from",
              fr: "POSOS ne référence ce médicament qu'au niveau marque (codes NV…) — sans monographie, il n'y a aucune posologie à afficher",
            }
          : {
              en: `No POSOS clinical drug found after ${calls.length} search round${calls.length === 1 ? "" : "s"} — POSOS has no monograph to dose from`,
              fr: `Aucun médicament clinique POSOS trouvé après ${calls.length} cycle${calls.length === 1 ? "" : "s"} de recherche — POSOS n'a aucune monographie à fournir`,
            },
        [
          { kind: "list", label: "Queries tried", items: [...tried] },
          ...(brandOnly.length > 0
            ? [
                {
                  kind: "list" as const,
                  label: "Brand-level clinical drugs POSOS returned (no monograph to dose from)",
                  items: brandOnly.slice(0, 5).map((c) => `${c.id.code} — ${c.name}`),
                },
              ]
            : []),
          ...callDetailList,
        ],
      );
      return;
    }
    done(
      current,
      `${ranked[0].id.code} — ${ranked[0].name}${ranked.length > 1 ? ` (+${ranked.length - 1} other strength/form as fallback)` : ""}`,
      [
        {
          kind: "text",
          label: "Search",
          value: `${calls.length} batched search round${calls.length === 1 ? "" : "s"}, ${tried.size} queries`,
        },
        {
          kind: "list",
          label: "Clinical drugs found (tried in this order)",
          items: ranked.map((c) => `${c.id.code} — ${c.name}`),
        },
        ...callDetailList,
      ],
    );

    // ---- Steps 4 + 5: monograph and indication ------------------------
    // Indications are licensed per clinical drug (e.g. bisoprolol 1.25 mg is
    // heart-failure only), so if the first one doesn't cover the note's
    // indication, try the next clinical drug found by the searches.
    const indicationTerms = [drug.indicationFr, drug.indication].filter(Boolean);
    const monoDetails: StepDetail[] = [];
    const matchDetails: StepDetail[] = [
      {
        kind: "text",
        label: "Indication from the note",
        value: indicationTerms.join(" / ") || "unspecified",
      },
    ];
    const triedCodes = new Set<string>();
    const fetched: FetchedMonograph[] = [];
    /** Indication lists already matched (with no result) → attempt number. */
    const checkedConditions = new Map<string, number>();
    /** Last "done" summary of the monograph step. */
    let monoSummary = "";
    let mono: PososMonograph | undefined;
    let mvCode = "";
    let condition: string | undefined;
    let method = "";
    let attempt = 0;
    while (!condition && attempt < MAX_MONOGRAPH_ATTEMPTS) {
      const next = ranked.find((c) => !triedCodes.has(c.id.code));
      if (!next) {
        break;
      }
      triedCodes.add(next.id.code);
      attempt++;
      const label = `Attempt ${attempt}: ${next.id.code}`;

      current = "monograph";
      patchStep(current, {
        status: "running",
        startedAt: attempt === 1 ? Date.now() : undefined,
        summary: `Fetching ${next.name}…`,
        details: monoDetails,
      });
      const monoCall = await callPosos("get_drug_monograph", {
        clinicalDrugPososId: next.id.code,
      });
      const candidateMono = monoCall.response as PososMonograph;
      if (!candidateMono || !Array.isArray(candidateMono.dosages)) {
        monoDetails.push({
          kind: "text",
          label,
          value: "POSOS returned no monograph",
        });
        continue;
      }
      const conditions = monographConditions(candidateMono);
      fetched.push({
        mvCode: next.id.code,
        monograph: candidateMono,
        conditions,
      });
      patchDrug({ monographs: [...fetched] });
      monoDetails.push(
        {
          kind: "list",
          label: `${label} — ${candidateMono.designation}: ${conditions.length} indications, ${candidateMono.dosages.length} dosage entries, ${candidateMono.alerts?.length ?? 0} alerts`,
          items: conditions,
        },
        ...callDetails(label, monoCall),
      );
      monoSummary = `${candidateMono.designation} · ${conditions.length} indications, ${candidateMono.dosages.length} dosage entries${attempt > 1 ? ` (attempt ${attempt})` : ""}`;
      done(current, monoSummary, monoDetails);

      current = "indication";
      const conditionsKey = [...conditions].sort().join("|");
      const sameAs = checkedConditions.get(conditionsKey);
      if (sameAs) {
        matchDetails.push({
          kind: "text",
          label,
          value: `Same indications as attempt ${sameAs} (${candidateMono.designation}) — already checked, no match`,
        });
        continue;
      }
      checkedConditions.set(conditionsKey, attempt);
      patchStep(current, {
        status: "running",
        startedAt: attempt === 1 ? Date.now() : undefined,
        summary: `Matching against ${candidateMono.designation}…`,
        details: matchDetails,
      });
      const match = await matchIndication(runAgent, drug, indicationTerms, conditions);
      matchDetails.push(...match.details.map((d) => ({ ...d, label: `${label} — ${d.label}` })));
      if (match.condition) {
        mono = candidateMono;
        mvCode = next.id.code;
        condition = match.condition;
        method = match.method;
      } else {
        matchDetails.push({
          kind: "text",
          label,
          value: `No matching indication in ${candidateMono.designation}`,
        });
      }
    }
    if (!condition || !mono) {
      if (attempt === 0) {
        current = "monograph";
        fail(
          {
            en: "POSOS returned no usable monograph",
            fr: "POSOS n'a renvoyé aucune monographie exploitable",
          },
          monoDetails,
        );
      } else {
        current = "indication";
        const unspecified = !drug.indication || /^unspecified$/i.test(drug.indication.trim());
        fail(
          unspecified
            ? {
                en: "No indication found for this drug in the note. Choose an indication to get a dose.",
                fr: "Aucune indication trouvée pour ce médicament dans la note. Choisissez une indication pour obtenir une posologie.",
              }
            : {
                en: `No matching POSOS indication found for "${drug.indication}". Choose an indication to get a dose.`,
                fr: `Aucune indication POSOS correspondante trouvée pour « ${drug.indicationFr || drug.indication} ». Choisissez une indication pour obtenir une posologie.`,
              },
          [
            ...matchDetails,
            {
              kind: "text",
              label: "Checked",
              value: `${attempt} clinical drug${attempt === 1 ? "" : "s"} in POSOS`,
            },
          ],
        );
      }
      return;
    }
    done(
      "indication",
      `${condition} (via ${method}${attempt > 1 ? `, attempt ${attempt}` : ""})`,
      matchDetails,
    );

    // ---- Step 6: dose ------------------------------------------------
    current = "dose";
    start(current);
    const pick = pickDose({ mvCode, monograph: mono }, condition, patient);
    if (!pick.result) {
      fail(pick.error ?? { en: pick.summary, fr: pick.summary }, pick.details);
      return;
    }
    // Step 6b: pending candidates and a default fallback — the ranker
    // agent's suggestion replaces the rules' pick ("picked"); a dropped
    // answer keeps the rules' pick but its details still land in the
    // trace; null means the agent was never asked (the rules decided).
    const agentRanked = await rankDose(
      runAgent,
      { mvCode, monograph: mono },
      condition,
      patient,
      pick,
    );
    const outcome = agentRanked?.kind === "picked" ? agentRanked.outcome : pick;
    done(
      current,
      outcome.summary,
      agentRanked?.kind === "dropped"
        ? [...outcome.details, ...agentRanked.details]
        : outcome.details,
    );
    patchDrug({ status: "done", result: outcome.result });
  } catch (e) {
    // An unexpected error (agent, network) has no translation — the raw
    // message is shown as-is in both UI languages.
    const message = e instanceof Error ? e.message : String(e);
    fail({ en: message, fr: message });
  }
}
