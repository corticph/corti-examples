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
 *
 * Every step records what went in, what came back (raw POSOS responses
 * verbatim) and how long it took, so the panel can show exactly what
 * happened. State lives in a tiny external store (useSyncExternalStore).
 * Monographs are kept per drug so the clinician can re-pick the indication
 * afterwards (chooseIndication) without another POSOS call.
 */
import { useSyncExternalStore } from "react";
import { EXTRACTION_AGENT, MATCH_AGENT } from "./dosageAgents";
import type { AgentRunner } from "./helperAgents";
import { collectEvidence } from "./noteMarks";
import { parseJsonReply } from "./parseJsonReply";
import {
  applicableDosages,
  criteriaPenalty,
  describeAdjustment,
  groupLabel,
  intervalConstraints,
  NO_PATIENT_FACTORS,
  toPatientContext,
} from "./patientAdjustments";
import {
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
 * the pipeline's own steps, summaries and reasons always stay English —
 * they are the technical record of what happened (the trace), not UI chrome.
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
        error: drug.doseInText ? `Dose already in note (${drug.doseInText})` : undefined,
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

/** Step 6 for one monograph + condition: the dose, or why there isn't one. */
function pickDose(
  source: Pick<FetchedMonograph, "mvCode" | "monograph">,
  condition: string,
  patient: PatientContext,
): { result?: DoseSelection; summary: string; details: StepDetail[] } {
  const mono = source.monograph;
  const candidates = dosagesForCondition(mono, condition);
  const picked = selectDosage(applicableDosages(candidates, patient), (d) =>
    criteriaPenalty(d, patient),
  );
  if (!picked) {
    return {
      summary: `POSOS lists no dose for "${condition}"`,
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

/** The result + dose-step record for one chosen dosage entry. */
function doseOutcome(
  source: Pick<FetchedMonograph, "mvCode" | "monograph">,
  condition: string,
  candidates: PososDosage[],
  entry: PososDosage,
  reason: string,
  patient: PatientContext,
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
    },
    summary: adjustedFor ? `${dosage.en} (${adjustedFor.en})` : dosage.en,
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
 */
export function chooseIndication(index: number, condition: string) {
  if (!run) {
    return;
  }
  const drugRun = run.drugs[index];
  const source = drugRun?.monographs?.find((m) => m.conditions.includes(condition));
  if (!drugRun || !source) {
    return;
  }
  const pick = pickDose(source, condition, run.patient);
  update(run.id, (r) => ({
    ...r,
    drugs: r.drugs.map((d, i) =>
      i === index
        ? {
            ...d,
            status: pick.result ? "done" : "failed",
            result: pick.result,
            error: pick.result ? undefined : pick.summary,
            indicationChosenByClinician: true,
            doseChosenByClinician: false,
          }
        : d,
    ),
  }));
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
  const condition = parsed?.index != null ? conditions[parsed.index - 1] : undefined;
  return { condition, method: "matching agent", details };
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
  /** Fail the current step, mark the rest skipped, and stop this drug. */
  const fail = (summary: string, details: StepDetail[] = []) => {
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
          error: summary,
          steps: d.steps.map((s) => {
            if (s.id === current) {
              reached = true;
              return {
                ...s,
                status: "failed",
                endedAt: Date.now(),
                summary,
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
        `POSOS doesn't recognise "${names.join('" / "')}" as an ingredient`,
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
      fail(
        `No POSOS clinical drug found after ${calls.length} search round${calls.length === 1 ? "" : "s"} — POSOS has no monograph to dose from`,
        [{ kind: "list", label: "Queries tried", items: [...tried] }, ...callDetailList],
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
        fail("POSOS returned no usable monograph", monoDetails);
      } else {
        current = "indication";
        const unspecified = !drug.indication || /^unspecified$/i.test(drug.indication.trim());
        fail(
          unspecified
            ? "No indication found for this drug in the note. Choose an indication to get a dose."
            : `No matching POSOS indication found for "${drug.indication}". Choose an indication to get a dose.`,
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
      fail(pick.summary, pick.details);
      return;
    }
    done(current, pick.summary, pick.details);
    patchDrug({ status: "done", result: pick.result });
  } catch (e) {
    fail(e instanceof Error ? e.message : String(e));
  }
}
