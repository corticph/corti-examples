/**
 * Pure, deterministic helpers for turning POSOS tool responses into a dose:
 *
 *  - clinical-drug resolution: build `search_drugs` queries from the
 *    French ingredient + the strengths/forms seen on branded drugs, then pick
 *    a single-ingredient CLINICAL_DRUG (MV… code) from the candidates;
 *  - indication matching: fuzzy-match the note's indication against the
 *    monograph's (French) conditions;
 *  - dose selection: rank the entries (starting/standard adult dose first;
 *    patient-specific rules add to the ranking, see patientAdjustments.ts)
 *    and format the chosen dose for the note.
 *
 * No network and no LLM here — kept pure so it's unit-testable.
 */
import type {
  PososAutocompleteCandidate,
  PososAutocompleteResult,
  PososDosage,
  PososMonograph,
} from "./types";
import type { UiLang } from "./uiLang";

/* ------------------------------ Text utils ------------------------------ */

export function normalize(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

const STOPWORDS = new Set([
  "de",
  "du",
  "des",
  "la",
  "le",
  "les",
  "l",
  "d",
  "a",
  "au",
  "aux",
  "en",
  "et",
  "ou",
  "par",
  "pour",
  "avec",
  "sans",
  "sur",
  "un",
  "une",
  "the",
  "of",
  "and",
  "with",
  "for",
  "non",
  "aigu",
  "chronique",
]);

/** 5-char stems so "diabétique"/"diabète" and "streptococcique"/"streptocoque" meet. */
function stems(text: string): Set<string> {
  return new Set(
    normalize(text)
      .split(" ")
      .filter((w) => w && !STOPWORDS.has(w))
      .map((w) => w.slice(0, 5)),
  );
}

/* ------------------------- Clinical-drug resolution ------------------------- */

// French strengths use a space as the thousands separator ("2 000 UI") and a
// comma for decimals ("62,5 mg"); the strength string is kept as POSOS wrote
// it, so queries built from it ("énoxaparine 2 000 ui") match POSOS's own
// spelling — "énoxaparine 2000 ui" matches nothing.
const STRENGTH_RE =
  /(\d{1,3}(?:[ \u00a0\u202f]\d{3})+(?:[.,]\d+)?|\d+(?:[.,]\d+)?)\s*(mg|g|µg|microgrammes?|ui|mg\/ml|%)(?![a-z])/i;

/** "RAMIPRIL ALMUS 5 mg, comprimé sécable" → { strength: "5 mg", form: "comprimé sécable" } */
export function parseBrandedName(name: string): {
  strength?: string;
  strengthValue?: number;
  form?: string;
} {
  const m = STRENGTH_RE.exec(name);
  // The dosage form follows the first comma that isn't a decimal separator —
  // "0,2 mL, solution injectable…" puts a decimal comma first, and names like
  // "… 62,5 mg ADULTES, comprimé pelliculé" put one inside the strength.
  const comma = name.search(/,(?!\d)/);
  const form =
    comma >= 0
      ? name
          .slice(comma + 1)
          .trim()
          .toLowerCase()
      : undefined;
  if (!m) {
    return { form };
  }
  const value = Number(m[1].replace(/[ \u00a0\u202f]/g, "").replace(",", "."));
  const unit = m[2].toLowerCase();
  return {
    strength: `${m[1]} ${unit}`,
    strengthValue: unit === "g" ? value * 1000 : value,
    form,
  };
}

export interface ResolutionHints {
  /** POSOS ingredient names, e.g. ["metformine", "chlorhydrate de metformine"]. */
  ingredientNames: string[];
  /** Strengths seen on branded drugs, lowest first, e.g. ["500 mg", "850 mg"]. */
  strengths: string[];
  /** Dosage forms seen on branded drugs, e.g. ["comprimé pelliculé"]. */
  forms: string[];
}

/** Collect ingredient names, strengths and forms from autocomplete results. */
export function collectHints(
  results: PososAutocompleteResult[],
  previous?: ResolutionHints,
): ResolutionHints {
  const names = new Set(previous?.ingredientNames ?? []);
  const strengths = new Map<string, number>();
  for (const s of previous?.strengths ?? []) {
    strengths.set(s, parseBrandedName(s).strengthValue ?? 0);
  }
  const forms = new Set(previous?.forms ?? []);
  for (const r of results) {
    for (const c of r.candidates ?? []) {
      if (c.type === "INGREDIENT") {
        names.add(c.name.toLowerCase());
      }
      if (c.type === "BRANDED_DRUG" || c.type === "CLINICAL_DRUG") {
        const p = parseBrandedName(c.name);
        // A strength of value 0 is always a mis-parse — never build queries
        // from it.
        if (p.strength && (p.strengthValue ?? 0) > 0 && !c.name.includes("+")) {
          strengths.set(p.strength, p.strengthValue ?? 0);
        }
        if (p.form) {
          forms.add(p.form);
        }
      }
    }
  }
  return {
    ingredientNames: [...names],
    strengths: [...strengths.entries()].sort((a, b) => a[1] - b[1]).map(([s]) => s),
    forms: [...forms],
  };
}

/**
 * The ingredient names POSOS declares on the drug candidates it matched
 * (the `ingredients` array on branded and clinical drugs). Combination
 * DCIs like "amoxicilline/acide clavulanique" have no INGREDIENT entry in
 * POSOS's autocomplete — POSOS attaches the ingredients to the drugs it
 * matches instead. Only used when no INGREDIENT candidate came back at
 * all, so a search that found its ingredient never re-reads these.
 */
export function declaredIngredients(results: PososAutocompleteResult[]): string[] {
  const names = new Set<string>();
  for (const r of results) {
    for (const c of r.candidates ?? []) {
      if (c.type !== "INGREDIENT") {
        for (const i of c.ingredients ?? []) {
          names.add(i.trim().toLowerCase());
        }
      }
    }
  }
  return [...names];
}

/**
 * Autocomplete queries likely to surface the CLINICAL_DRUG entry, skipping
 * any already tried. A bare "<ingredient> <strength>" often only matches
 * branded drugs, so salt names ("chlorhydrate de metformine") and dosage forms
 * ("comprimé") are combined in too. Capped at POSOS's own limit: search_drugs
 * takes at most 20 queries per call.
 */
export function buildClinicalDrugQueries(
  hints: ResolutionHints,
  tried: Set<string>,
  max = 20,
): string[] {
  const names = hints.ingredientNames.slice(0, 3);
  const strengths = hints.strengths.slice(0, 3);
  const forms = [
    "comprimé",
    "gélule",
    ...hints.forms.filter((f) => f !== "comprimé" && f !== "gélule"),
  ].slice(0, 4);
  const out: string[] = [];
  const add = (q: string) => {
    const k = q.toLowerCase();
    if (out.length < max && !tried.has(k) && !out.some((o) => o.toLowerCase() === k)) {
      out.push(q);
    }
  };
  for (const s of strengths) {
    for (const n of names) {
      add(`${n} ${s}`);
      for (const f of forms) {
        add(`${n} ${s} ${f}`);
      }
    }
  }
  if (strengths.length === 0) {
    for (const n of names) {
      for (const f of forms) {
        add(`${n} ${f}`);
      }
    }
  }
  return out;
}

/** Oral solid forms first — those carry the standard adult dosing. */
function formRank(name: string): number {
  const n = normalize(name);
  if (/\b(comprime|gelule)\b/.test(n) && !/dispersible|effervescent|orodispersible/.test(n)) {
    return 0;
  }
  if (/\b(comprime|gelule)\b/.test(n)) {
    return 1;
  }
  return 2;
}

/**
 * The CLINICAL_DRUGs worth dosing from, best first. Combination products
 * ("Acide clavulanique (sel de K) 62,5 mg + amoxicilline 500 mg comprimé")
 * are kept only when POSOS declares every one of their ingredients in
 * `ingredientNames`: a search for plain "metformine" never picks up
 * "sitagliptine + metformine", while a note's
 * "amoxicilline/acide clavulanique" — whose ingredients POSOS attaches
 * to the drugs it matches, see declaredIngredients — finds exactly its
 * combination. When several ingredients are wanted, the clinical drugs
 * covering more of them rank first, so the combination outranks its
 * plain single-ingredient variants.
 */
export function pickClinicalDrugs(
  results: PososAutocompleteResult[],
  ingredientNames: string[],
): PososAutocompleteCandidate[] {
  const keys = ingredientNames.flatMap((n) =>
    normalize(n)
      .split(" ")
      .filter((w) => w.length > 3),
  );
  const wanted = new Set(ingredientNames.map(normalize));
  /** How many of the wanted ingredient names the candidate declares. */
  const coverage = (c: PososAutocompleteCandidate) =>
    (c.ingredients ?? []).filter((i) => wanted.has(normalize(i))).length;
  const seen = new Map<string, PososAutocompleteCandidate>();
  for (const r of results) {
    for (const c of r.candidates ?? []) {
      if (c.type !== "CLINICAL_DRUG" || !c.id?.code?.startsWith("MV")) {
        continue;
      }
      const n = normalize(c.name);
      const declared = (c.ingredients ?? []).map(normalize);
      if (c.name.includes("+")) {
        // A combination: only the one the note names, and only when POSOS
        // declares its ingredients (its "A + B" names parse unreliably).
        if (declared.length === 0 || !declared.every((i) => wanted.has(i))) {
          continue;
        }
      } else if (keys.length > 0 && !keys.some((k) => n.includes(k))) {
        continue;
      }
      seen.set(c.id.code, c);
    }
  }
  return [...seen.values()].sort((a, b) => {
    // Several ingredients wanted (a combination): the candidate covering
    // more of them wins. One wanted (a plain drug): all eligible
    // candidates cover it equally — keep the usual ranking.
    const cov = wanted.size > 1 ? coverage(b) - coverage(a) : 0;
    if (cov !== 0) {
      return cov;
    }
    const fr = formRank(a.name) - formRank(b.name);
    if (fr !== 0) {
      return fr;
    }
    const sa = parseBrandedName(a.name).strengthValue ?? Infinity;
    const sb = parseBrandedName(b.name).strengthValue ?? Infinity;
    if (sa !== sb) {
      return sa - sb;
    }
    return (b.similarity ?? 0) - (a.similarity ?? 0);
  });
}

/** The best single-ingredient CLINICAL_DRUG for this ingredient, if any. */
export function pickClinicalDrug(
  results: PososAutocompleteResult[],
  ingredientNames: string[],
): PososAutocompleteCandidate | undefined {
  return pickClinicalDrugs(results, ingredientNames)[0];
}

/**
 * CLINICAL_DRUGs POSOS names per brand (NV… codes): each mirrors a single
 * branded drug (énoxaparine, insulines), and get_drug_monograph accepts only
 * MV… codes — POSOS itself rejects NV… ("Expected a Posos clinical drug code
 * such as MV00000004") — so they can never be dosed from. Reported when a
 * search found nothing dosable, so the failure names the real gap instead of
 * "nothing found".
 */
export function brandLevelClinicalDrugs(
  results: PososAutocompleteResult[],
  ingredientNames: string[],
): PososAutocompleteCandidate[] {
  const keys = ingredientNames.flatMap((n) =>
    normalize(n)
      .split(" ")
      .filter((w) => w.length > 3),
  );
  const seen = new Map<string, PososAutocompleteCandidate>();
  for (const r of results) {
    for (const c of r.candidates ?? []) {
      const code = c.id?.code ?? "";
      if (c.type !== "CLINICAL_DRUG" || code.startsWith("MV") || seen.has(code)) {
        continue;
      }
      if (c.name.includes("+")) {
        continue; // combinations: the message stays about the plain drug
      }
      const n = normalize(c.name);
      if (keys.length > 0 && !keys.some((k) => n.includes(k))) {
        continue;
      }
      seen.set(code, c);
    }
  }
  return [...seen.values()];
}

/* --------------------------- Indication matching --------------------------- */

export function monographConditions(mono: PososMonograph): string[] {
  const set = new Set<string>();
  for (const i of mono.indications ?? []) {
    if (i.condition) {
      set.add(i.condition);
    }
  }
  for (const d of mono.dosages ?? []) {
    for (const i of d.indications ?? []) {
      if (i.condition) {
        set.add(i.condition);
      }
    }
  }
  return [...set];
}

export interface ConditionScore {
  condition: string;
  /** Condition word stems found in the note's indication. */
  overlap: number;
  /** Total word stems in the condition. */
  size: number;
}

export function scoreConditions(indications: string[], conditions: string[]): ConditionScore[] {
  const target = new Set<string>();
  for (const i of indications) {
    for (const s of stems(i)) {
      target.add(s);
    }
  }
  return conditions
    .map((condition) => {
      const c = stems(condition);
      let overlap = 0;
      for (const s of c) {
        if (target.has(s)) {
          overlap++;
        }
      }
      return { condition, overlap, size: c.size };
    })
    .sort((a, b) => b.overlap / (b.size || 1) - a.overlap / (a.size || 1) || b.overlap - a.overlap);
}

/**
 * Text-match the note's indication (English + French) against the monograph
 * conditions. Deliberately strict: a condition is only accepted when EVERY
 * one of its word stems appears in the note's indication (so "fréquence
 * cardiaque" can't match "insuffisance cardiaque" on a shared word). The
 * most specific such condition wins; anything less is left to the matching
 * agent.
 */
export function matchConditionByText(
  indications: string[],
  conditions: string[],
): { condition?: string; scores: ConditionScore[] } {
  const scores = scoreConditions(indications, conditions);
  const full = scores
    .filter((s) => s.size > 0 && s.overlap === s.size)
    .sort((a, b) => b.size - a.size);
  return { condition: full[0]?.condition, scores };
}

/* ----------------------------- Dose selection ----------------------------- */

// POSOS's dose natures, by preference: starting/attack doses first, then the
// standard and maintenance ones. ("Autre" and "Maximale" never get here —
// applicableDosages keeps them out of the auto-pick; any other unlisted
// nature ranks last.)
const NATURE_RANK: Record<string, number> = {
  Initiale: 0,
  Attaque: 0,
  Standard: 1,
  Entretien: 2,
  Titration: 3,
};

export function doseValue(d: PososDosage): number | undefined {
  return d.dose?.range?.low?.value ?? d.dose?.quantity?.value;
}

function isAdultOrUnrestricted(groups: string[] | undefined): boolean {
  return !groups || groups.length === 0 || groups.includes("Adulte");
}

/** Lower is better. Prefers a plain adult starting dose with no special conditions. */
function scoreDosage(d: PososDosage): number {
  let score = (NATURE_RANK[d.nature ?? ""] ?? 9) * 10;
  if (d.adjustmentType) {
    score += 100; // renal/hepatic/elderly adjustment
  }
  if (d.conditions?.length) {
    score += 50; // e.g. "hémodialyse"
  }
  if (d.modifiers?.length) {
    score += 20; // e.g. "Sévère"
  }
  if (!isAdultOrUnrestricted(d.patient?.ageGroups)) {
    score += 200;
  }
  if (d.dose?.quantity?.unit?.includes("/kg") || d.dose?.range?.low?.unit?.includes("/kg")) {
    score += 5;
  }
  return score;
}

/**
 * POSOS dosage entries a clinician can pick for a condition: every entry
 * with a dose value, ceiling doses ("Maximale") included — they are limits
 * to check, never auto-picked (applicableDosages keeps them out of the
 * automatic selection; the clinician can still choose one deliberately).
 */
export function dosagesForCondition(mono: PososMonograph, condition: string): PososDosage[] {
  return (mono.dosages ?? []).filter(
    (d) =>
      doseValue(d) !== undefined && (d.indications ?? []).some((i) => i.condition === condition),
  );
}

/* ----------------------------- Display order ------------------------------ */

// Age bands of the dose dropdown, most-adult first. An entry's rank is its
// most-adult band: "Enfant/Adulte" counts as adult, "Nouveau-né/Nourrisson/
// Enfant" as child. No age band at all is unrestricted, i.e. adult.
const AGE_RANK: Record<string, number> = {
  Adulte: 0,
  Senior: 1,
  Adolescent: 2,
  Enfant: 3,
  Nourrisson: 4,
  "Nouveau-né": 5,
};

// Dose natures of the dose dropdown: initiale/attaque first, then standard,
// entretien, titration, maximale, autre; any other (or missing) nature last.
// POSOS's own order is the stable tiebreak. This is display order only —
// selectDosage's auto-pick ranking (NATURE_RANK) is a separate concern.
const NATURE_DISPLAY_RANK: Record<string, number> = {
  Initiale: 0,
  Attaque: 0,
  Standard: 1,
  Entretien: 2,
  Titration: 3,
  Maximale: 4,
  Autre: 5,
};

function doseOptionRank(d: PososDosage): [number, number, number] {
  const patientSpecific = d.adjustmentType || d.conditions?.length ? 1 : 0;
  const groups = d.patient?.ageGroups ?? [];
  const age = groups.length ? Math.min(...groups.map((g) => AGE_RANK[g] ?? 6)) : 0;
  const nature = NATURE_DISPLAY_RANK[d.nature ?? ""] ?? 6;
  return [patientSpecific, age, nature];
}

/**
 * Sorts POSOS dosage entries for the dose dropdown: plain entries (no
 * adjustmentType, no conditions) first, patient-specific ones after; within
 * each group by age (adult → senior → adolescent → child → infant →
 * newborn), then by nature (initiale/attaque → standard → entretien →
 * titration → maximale → autre). POSOS's own order breaks full ties.
 */
export function sortDoseOptions(dosages: PososDosage[]): PososDosage[] {
  return [...dosages].sort((a, b) => {
    const ra = doseOptionRank(a);
    const rb = doseOptionRank(b);
    return ra[0] - rb[0] || ra[1] - rb[1] || ra[2] - rb[2];
  });
}

/**
 * One short clause explaining a picked dose for clinicians, e.g.
 * "Initiale · within range". POSOS's own terms (dose type, age group) are
 * always shown as POSOS wrote them — only the connecting words follow the
 * applet's UI language. Missing values are simply left out. `amount` is the
 * clinician's chosen value within a range; pass `null` (or nothing) to leave
 * the range clause out, e.g. when the range itself is shown.
 */
export function shortDoseReason(entry: PososDosage, amount?: number | null, lang: UiLang = "en") {
  const parts = [entry.nature, entry.pathway, ...(entry.patient?.ageGroups ?? [])].filter(Boolean);
  if (entry.adjustmentType) {
    parts.push(entry.adjustmentType);
  }
  for (const m of entry.modifiers ?? []) {
    parts.push(m);
  }
  if (entry.conditions?.length) {
    parts.push(entry.conditions.join(", "));
  }
  const range = doseRange(entry);
  if (range && amount != null) {
    const within =
      lang === "fr"
        ? { low: "bas de la fourchette", top: "haut de la fourchette", mid: "dans la fourchette" }
        : { low: "low end of range", top: "top of range", mid: "within range" };
    parts.push(amount <= range.low ? within.low : amount >= range.high ? within.top : within.mid);
  }
  return parts.join(" · ");
}

export function selectDosage(
  candidates: PososDosage[],
  /** Extra ranking penalty per entry (lower is better), e.g. for patient criteria. */
  extraScore: (d: PososDosage) => number = () => 0,
): { entry: PososDosage; reason: string } | undefined {
  const score = (d: PososDosage) => scoreDosage(d) + extraScore(d);
  const ranked = [...candidates].sort(
    (a, b) => score(a) - score(b) || (doseValue(a) ?? Infinity) - (doseValue(b) ?? Infinity),
  );
  const entry = ranked[0];
  if (!entry) {
    return undefined;
  }
  const why: string[] = [`nature "${entry.nature ?? "?"}"`];
  if (entry.pathway) {
    why.push(`route: ${entry.pathway}`);
  }
  why.push(entry.adjustmentType ? `adjustment: ${entry.adjustmentType}` : "no dose adjustment");
  if (entry.conditions?.length) {
    why.push(`conditions: ${entry.conditions.join(", ")}`);
  }
  why.push(
    isAdultOrUnrestricted(entry.patient?.ageGroups)
      ? "applies to adults"
      : `patient: ${entry.patient?.ageGroups?.join(", ")}`,
  );
  return {
    entry,
    reason: `Picked ${why.join("; ")} (of ${candidates.length} matching entries).`,
  };
}

/** Dose amounts as POSOS writes them: integers plain, fractions to 3 decimals. */
export function formatNumber(n: number): string {
  return Number.isInteger(n) ? String(n) : String(Number(n.toFixed(3)));
}

type TimeUnit = "minute" | "hour" | "day" | "week" | "month";

/** POSOS period units: "h", "heure(s)", "jour(s)", "j", "semaine(s)", "mois", "min"… */
function timeUnit(raw: string | undefined): TimeUnit {
  const u = normalize(raw ?? "jour");
  if (u === "min" || u.startsWith("minute")) {
    return "minute";
  }
  if (u === "h" || u.startsWith("heure")) {
    return "hour";
  }
  if (u === "wk" || u.startsWith("sem")) {
    return "week";
  }
  if (u === "mo" || u.startsWith("mois")) {
    return "month";
  }
  return "day";
}

function plural(n: number, unit: TimeUnit): string {
  return `${formatNumber(n)} ${unit}${n === 1 ? "" : "s"}`;
}

function formatTiming(t: PososDosage["timing"]): string {
  if (!t?.frequency) {
    return "";
  }
  const per = timeUnit(t.periodUnit);
  const period = t.period ?? 1;
  if (per === "day" && period === 1) {
    return (
      {
        1: "once daily",
        2: "twice daily",
        3: "three times daily",
        4: "four times daily",
      }[t.frequency] ?? `${t.frequency} times daily`
    );
  }
  if (t.frequency === 1) {
    // "every 8 hours", "once per week"
    return period === 1 ? `once per ${per}` : `every ${plural(period, per)}`;
  }
  const times = t.frequency === 2 ? "twice" : `${t.frequency} times`;
  return period === 1 ? `${times} per ${per}` : `${times} every ${plural(period, per)}`;
}

function formatDuration(t: PososDosage["timing"]): string {
  const d = t?.boundsDuration;
  if (!d?.value) {
    return "";
  }
  return `for ${plural(d.value, timeUnit(d.unit))}`;
}

/**
 * Timing in POSOS's own data, spelled its way: "2 fois par jour(s)",
 * "Tous les 8 h" (built from frequency, period and POSOS's periodUnit —
 * the words POSOS itself uses, never English). The note's wording is
 * formatTiming; this one is for the dose box.
 */
export function formatTimingPosos(t: PososDosage["timing"]): string {
  if (!t?.frequency) {
    return "";
  }
  const period = t.period ?? 1;
  const unit = t.periodUnit ?? "";
  if (t.frequency === 1 && period > 1) {
    return `Tous les ${formatNumber(period)} ${unit}`;
  }
  return `${formatNumber(t.frequency)} fois par ${unit}`;
}

/**
 * POSOS's administration-time wording, boilerplate trimmed: "à prendre le
 * soir" → "le soir", "à prendre [offset] avant le petit-déjeuner" → "avant
 * le petit-déjeuner" (the offset placeholder is POSOS's; its number lives
 * in the SmPC text). Wordings POSOS spells differently pass through as
 * written; several times are joined with " · " and duplicates dropped.
 */
export function formatTimesPosos(t: PososDosage["timing"]): string {
  const times = (t?.times ?? [])
    .map((x) =>
      x
        .replace(/^à prendre\s+/i, "")
        .replace(/\[offset\]\s*/gi, "")
        .trim(),
    )
    .filter(Boolean);
  return [...new Set(times)].join(" · ");
}

/** Duration as POSOS's data spells it: "10 jour(s)" — no English words. */
function formatDurationPosos(t: PososDosage["timing"]): string {
  const d = t?.boundsDuration;
  return d?.value ? `${formatNumber(d.value)} ${d.unit}` : "";
}

/** A dose range the clinician can pick an exact value from (high > low). */
export function doseRange(d: PososDosage): { low: number; high: number; unit: string } | undefined {
  const low = d.dose?.range?.low;
  const high = d.dose?.range?.high;
  if (!low || !high || high.value <= low.value) {
    return undefined;
  }
  return { low: low.value, high: high.value, unit: low.unit };
}

/**
 * "1.25 mg once daily" from a POSOS dosage entry: the entry's quantity, or
 * `amount` when the clinician picked a value within a range (a ranged entry
 * without an amount shows its low end — use formatDoseRange to avoid implying
 * a value).
 */
export function formatDose(d: PososDosage, amount?: number): string {
  const q = d.dose?.range?.low ?? d.dose?.quantity;
  if (!q) {
    return "";
  }
  return [
    `${formatNumber(amount ?? q.value)} ${q.unit}`,
    formatTiming(d.timing),
    formatDuration(d.timing),
  ]
    .filter(Boolean)
    .join(" ");
}

/** Like formatDose but showing the whole range: "1.25–2.5 mg once daily". */
export function formatDoseRange(d: PososDosage): string {
  const range = doseRange(d);
  if (!range) {
    return formatDose(d);
  }
  return [
    `${formatNumber(range.low)}–${formatNumber(range.high)} ${range.unit}`,
    formatTiming(d.timing),
    formatDuration(d.timing),
  ]
    .filter(Boolean)
    .join(" ");
}

/* ------------------------- French note wording -------------------------- */

/** French period-unit names, with the gender "tous/toutes les {n}" needs. */
const FR_UNITS: Record<TimeUnit, { one: string; many: string; feminine: boolean }> = {
  minute: { one: "minute", many: "minutes", feminine: true },
  hour: { one: "heure", many: "heures", feminine: true },
  day: { one: "jour", many: "jours", feminine: false },
  week: { one: "semaine", many: "semaines", feminine: true },
  month: { one: "mois", many: "mois", feminine: false },
};

/** "1 fois par jour" — plural units keep the French article's gender. */
function pluralFr(n: number, unit: TimeUnit): string {
  const u = FR_UNITS[unit];
  return `${formatNumber(n)} ${n === 1 ? u.one : u.many}`;
}

/** French twin of formatTiming: "1 fois par jour", "toutes les 8 heures". */
function formatTimingFr(t: PososDosage["timing"]): string {
  if (!t?.frequency) {
    return "";
  }
  const per = timeUnit(t.periodUnit);
  const period = t.period ?? 1;
  const u = FR_UNITS[per];
  if (per === "day" && period === 1) {
    return `${formatNumber(t.frequency)} fois par jour`;
  }
  if (t.frequency === 1) {
    return period === 1
      ? `1 fois par ${u.one}`
      : `${u.feminine ? "toutes" : "tous"} les ${pluralFr(period, per)}`;
  }
  const times = `${formatNumber(t.frequency)} fois`;
  return period === 1
    ? `${times} par ${u.one}`
    : `${times} ${u.feminine ? "toutes" : "tous"} les ${pluralFr(period, per)}`;
}

/** French twin of formatDuration: "pendant 10 jours". */
function formatDurationFr(t: PososDosage["timing"]): string {
  const d = t?.boundsDuration;
  if (!d?.value) {
    return "";
  }
  return `pendant ${pluralFr(d.value, timeUnit(d.unit))}`;
}

/**
 * formatDose's French twin, for the note's "Final" line when the applet's
 * UI language is French: "1.25 mg 1 fois par jour". The numbers, units and
 * dose range are identical to the English wording — only the connecting
 * words are French (never POSOS's own raw wording; that is
 * formatDoseRangePosos, for the dose box).
 */
export function formatDoseFr(d: PososDosage, amount?: number): string {
  const q = d.dose?.range?.low ?? d.dose?.quantity;
  if (!q) {
    return "";
  }
  return [
    `${formatNumber(amount ?? q.value)} ${q.unit}`,
    formatTimingFr(d.timing),
    formatDurationFr(d.timing),
  ]
    .filter(Boolean)
    .join(" ");
}

/** Like formatDoseFr but showing the whole range: "1.25–2.5 mg 1 fois par jour". */
export function formatDoseRangeFr(d: PososDosage): string {
  const range = doseRange(d);
  if (!range) {
    return formatDoseFr(d);
  }
  return [
    `${formatNumber(range.low)}–${formatNumber(range.high)} ${range.unit}`,
    formatTimingFr(d.timing),
    formatDurationFr(d.timing),
  ]
    .filter(Boolean)
    .join(" ");
}

/**
 * Like formatDoseRange but with POSOS's own timing wording, for the dose
 * box: "20 mg 1 fois par jour(s)", "1–2 g Tous les 8 h 10 jour(s)". POSOS's
 * administration times ("à prendre le soir" → "le soir") follow after a
 * comma. The note's Final line instead uses formatDose/formatDoseRange
 * (English) or formatDoseFr/formatDoseRangeFr (French), per the applet's
 * UI language.
 */
export function formatDoseRangePosos(d: PososDosage): string {
  const range = doseRange(d);
  const q = range ? undefined : d.dose?.quantity;
  const base = [
    range
      ? `${formatNumber(range.low)}–${formatNumber(range.high)} ${range.unit}`
      : q
        ? `${formatNumber(q.value)} ${q.unit}`
        : "",
    formatTimingPosos(d.timing),
    formatDurationPosos(d.timing),
  ]
    .filter(Boolean)
    .join(" ");
  const times = formatTimesPosos(d.timing);
  return times ? [base, times].filter(Boolean).join(", ") : base;
}

/**
 * The gender POSOS states for the entry's indications, when they agree
 * ("Femme" for clomifène's indications; POSOS carries gender per
 * indication, not per dosage entry). Mixed or absent → undefined.
 */
export function entryGender(d: PososDosage): string | undefined {
  const genders = [...new Set((d.indications ?? []).map((i) => i.patient?.gender).filter(Boolean))];
  return genders.length === 1 ? genders[0] : undefined;
}

/**
 * The entry's patient-specific labels in one deduped list: `adjustmentType`
 * ("Insuffisance rénale"), `modifiers` ("Sévère") and `conditions`
 * ("hémodialyse"). In real monographs usually at most one of the fields is
 * filled; when POSOS states the same label in two fields, it shows once —
 * and when one label contains another, the more specific (longer) wording
 * wins ("insuffisance hépatique (Léger, Modéré)" over "Insuffisance
 * hépatique"). Distinct labels all show, in POSOS's own order.
 */
export function entryConditions(d: PososDosage): string[] {
  const raw = [d.adjustmentType, ...(d.modifiers ?? []), ...(d.conditions ?? [])]
    .map((s) => (s ?? "").trim())
    .filter(Boolean);
  const keys = raw.map(normalize);
  return raw.filter(
    (_, i) =>
      keys.indexOf(keys[i]) === i &&
      !keys.some((_, j) => j !== i && keys[j] !== keys[i] && keys[j].includes(keys[i])),
  );
}

/**
 * POSOS's own free text for an entry, for the wrapping second line under
 * the dose row: instructions ("Avaler entier") joined with " · ", then the
 * entry's comment after an em dash. Empty when the entry has neither.
 */
export function entryNotes(d: PososDosage): string {
  return [(d.instructions ?? []).filter(Boolean).join(" · "), d.comment?.trim() ?? ""]
    .filter(Boolean)
    .join(" — ");
}

/**
 * POSOS's route of administration ("Voie intraveineuse") as a short label for
 * the confirmed note text ("IV"; French UI: "per os", "cutané", …). A fixed
 * lookup, like the Child-Pugh score mapping: nothing is translated by
 * guesswork — routes POSOS words differently are passed through as POSOS
 * wrote them. Returns undefined when the entry has no route (e.g. oral
 * tablets, where the form says it).
 */
export function routeShortLabel(pathway: string | null | undefined, lang: UiLang = "en") {
  if (!pathway) {
    return undefined;
  }
  // normalize() lowercases and strips accents ("Voie sous-cutanée" → "voie sous cutanee").
  const key = normalize(pathway);
  const ROUTES: Record<UiLang, Record<string, string>> = {
    en: {
      "voie intraveineuse": "IV",
      "voie intramusculaire": "IM",
      "voie sous cutanee": "SC",
      "voie orale": "PO",
      "voie rectale": "PR",
      "voie sublinguale": "SL",
      "voie inhalee": "INH",
      "voie nasale": "nasal",
      "voie cutanee": "topical",
      "voie transdermique": "transdermal",
      "voie ophtalmique": "ophthalmic",
      "voie auriculaire": "otic",
      "voie vaginale": "vaginal",
      "voie uretrale": "urethral",
    },
    fr: {
      "voie intraveineuse": "IV",
      "voie intramusculaire": "IM",
      "voie sous cutanee": "SC",
      "voie orale": "per os",
      "voie rectale": "rectale",
      "voie sublinguale": "sublinguale",
      "voie inhalee": "inhalée",
      "voie nasale": "nasale",
      "voie cutanee": "cutanée",
      "voie transdermique": "transdermique",
      "voie ophtalmique": "ophtalmique",
      "voie auriculaire": "auriculaire",
      "voie vaginale": "vaginale",
      "voie uretrale": "urétrale",
    },
  };
  return ROUTES[lang][key] ?? pathway.trim();
}

/** Human-readable one-liner for any dosage entry (shown in the step details). */
export function describeDosage(d: PososDosage): string {
  const low = d.dose?.range?.low;
  const high = d.dose?.range?.high;
  const dose = low
    ? `${formatNumber(low.value)}–${formatNumber(high?.value ?? low.value)} ${low.unit}`
    : d.dose?.quantity
      ? `${formatNumber(d.dose.quantity.value)} ${d.dose.quantity.unit}`
      : "?";
  const extras = [
    d.pathway,
    d.adjustmentType,
    ...(d.conditions ?? []),
    ...(d.modifiers ?? []),
    d.patient?.ageGroups?.length ? d.patient.ageGroups.join("/") : undefined,
  ].filter(Boolean);
  return `${d.nature ?? "?"}: ${dose} ${formatTiming(d.timing)}${extras.length ? ` (${extras.join(", ")})` : ""}`.trim();
}
