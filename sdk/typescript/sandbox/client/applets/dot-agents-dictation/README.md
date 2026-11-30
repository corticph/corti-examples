# Dot-agents with dictation

Dot-phrases turn a dictation editor into an agent launcher. The clinician
dictates a note and ends it with a trigger such as `.dosage`. The note text
before the trigger goes to a dot-agent, and its results come back as
suggestions the clinician reviews in the note. Nothing enters the note until
the clinician confirms it.

`.dosage` is the only dot-agent so far. It adds guideline doses from the
[POSOS](https://www.posos.co/) drug database (French) to the drugs in the
note's plan section.

- Sidebar: **Agentic → Dot-agents with dictation**
- Docs page: `/agentic/dot-agents-dictation`
- App (full screen): `/agentic/dot-agents-dictation/fullscreen`

## How `.dosage` works

1. **Trigger.** `dotPhrases.ts` finds the last registered trigger in the note
   (typed, or dictated as "dot dosage" with spoken punctuation; triggers are
   passed to `/transcribe` as keyterms). The trigger is flashed and removed,
   and the text before it is the agent's input.
2. **Extraction agent** (Corti agent, no tools; prompt in `dosageAgents.ts`)
   returns JSON:
   - per plan drug: name as written, English and French ingredient,
     indication (English and French), any dose already in the note;
   - patient factors, only when the note states them: age, weight (kg), CrCl,
     eGFR, serum creatinine (each with its unit as written), Child-Pugh, and
     present/absent/unknown for renal impairment, hepatic impairment (plus
     severity), dialysis, anuria, and heart failure;
   - for each item, the exact words from the note it is based on (used for
     the underlines).
3. **POSOS lookups**, per drug in parallel, via the local server
   (`/api/posos/tools/:name`): `search_drugs` finds the ingredient, then
   a clinical drug (MV code); `get_drug_monograph`
   fetches the monograph. If a clinical drug doesn't cover the indication, the
   next one found by the searches is tried — no strength guessing: the dose
   box lets the clinician type any value, with a short warning when it's
   outside the POSOS range.
4. **Indication matching**: text match against the monograph's conditions; a
   second tool-less **matcher agent** is asked only when that is inconclusive,
   and may answer null.
5. **Dose selection** by rules, no LLM (`pososLookup.ts` +
   `patientAdjustments.ts`, see below). When POSOS distinguishes a route of
   administration for an entry (`pathway`, e.g. "Voie intraveineuse" vs
   "Voie intramusculaire"), it is shown with the dose and, as a short label
   (IV, IM, PO…; a fixed lookup, unknown wording passed through), added to
   the confirmed note text. Entries without one (e.g. oral tablets) show
   none.
6. **Review.** Each drug is highlighted in the note and the words its dose is
   based on are underlined (`noteMarks.ts`). Clicking a drug opens a review
   card (`DosageReviewCard.tsx`): indication, clinical drug, dose and reason,
   with "Adjusted" and "Check" badges. The clinician can change the
   indication, dosage entry, or exact amount within a range, then Confirm,
   Dismiss, Edit, or Remove. The card's Trace toggle shows every step, timing,
   and raw POSOS response.

## Patient-specific dosing rules (`patientAdjustments.ts`)

POSOS marks patient-specific entries with `adjustmentType` ("Sujet âgé",
"Insuffisance rénale", "Insuffisance hépatique", "Insuffisance cardiaque"),
`conditions` ("dialyse", "hémodialyse", "anurie", "insuffisance hépatique
(Léger, Modéré)", "éthylisme (Chronique)", …), the age group "Senior", and
numeric `patient.continuousCriteria` (age, weight, CrCl, eGFR, serum
creatinine), each repeated in several units.

| Rule | Detail |
| --- | --- |
| Default | Adult starting or standard dose (`selectDosage` ranking). |
| Dose ranges | A ranged POSOS dose (e.g. 1–2 g) has **no automatic value**: the card's dose box starts empty and the clinician types an exact dose. A value outside the POSOS range gets a short warning and keeps Confirm off; the note gets the chosen value. |
| Group entries | Applied only when the note states **every** group the entry is for (an "anurie" + "dialyse" entry needs both). |
| Renal | Applied only when a stated CrCl, eGFR, or creatinine falls in the entry's range **in the same unit**. eGFR is never compared with a CrCl range. |
| Hepatic | Applied when stated; if the entry names severities, only for a stated matching severity. |
| Heart failure, dialysis, anuria | Applied when stated. |
| Weight | Single-criterion weight bands are matched; non-fitting bands dropped. |
| Several criterion types on one entry | Applied only when the note states **every** criterion and all are met (e.g. apixaban "Senior": ≥ 80 years, ≤ 60 kg, creatinine ≥ 133 µmol/L); otherwise never applied, only flagged. POSOS's criteria on one entry are conjunctive: "any one of" label rules appear as separate entries (dabigatran), and paediatric bands pair age with weight. |
| One criterion type on an entry | Matched normally; entries that clearly don't fit are dropped. |
| Elderly | Applied only via POSOS's own criteria (previous row); an entry with no criteria is only flagged — no age threshold of our own. |
| Other conditions | Never applied; listed in one grey "Other" badge. |

**Check badges** on the review card, for anything not applied: amber ⚠ when
the note states it, grey when it doesn't say, hidden when the note rules it
out. A grey "Weight" badge shows when the chosen dose assumes a weight band
the note doesn't give. Hover text explains each badge.

**Language split:** the dose box shows POSOS's own vocabulary and timing
wording, as POSOS wrote them — "Standard", "Insuffisance rénale",
"1 fois par jour(s)", "Tous les 8 h" — never translated and never
supplemented ("no adjustment" style glue text is gone). The note text
(Final line and the confirmed note) is English: "20 mg once daily".

## Decisions to keep

These were explicit product decisions; don't change them without asking:

- **Nothing is calculated or converted.** No Cockcroft-Gault, no unit
  conversion (creatinine, weight, CrCl). Values are compared only with POSOS
  ranges in the same unit; an unlisted unit counts as "not stated".
  Mapping a stated Child-Pugh score to its class (A 5–6, B 7–9, C 10–15) is a
  fixed lookup and is allowed.
- **No automatic value for dose ranges.** POSOS states a range (e.g. 1–2 g)
  without a preferred value; nothing picks one for the clinician. The dose
  box starts empty, any value may be typed, and one outside the POSOS range
  gets a short warning and blocks Confirm.
- **No age threshold of our own.** Elderly doses apply only via POSOS's own
  criteria (all stated and met); an elderly entry without criteria is only
  flagged.
- **Hepatic severity only when stated** in words (mild/low, moderate/medium,
  severe/high, or French) or as Child-Pugh. Never inferred from cirrhosis or
  lab values.
- **Anuria and dialysis are separate** factors; never infer one from the other.
- **"Absent" only when the note explicitly rules a factor out**; silence is
  "unknown".
- **Dose dropdown order is a UI sort, not a preference.** Plain entries
  (no `adjustmentType`, no `conditions`) come first, patient-specific ones
  after, each group by age (adult → senior → adolescent → child → infant →
  newborn; no age band counts as adult, a mixed band as its most-adult
  member) then by nature (initiale/attaque → standard → entretien →
  titration → maximale → autre, missing last). POSOS's own order breaks
  ties; the auto-pick (`selectDosage`) is unaffected.
- **Weight/age bands in the dropdown's Conditions column.** POSOS's
  weight-ladder entries (e.g. dabigatran 75 mg: one `Enfant · Standard`
  row per weight band) are indistinguishable without them. Bands are shown
  as POSOS wrote them — each band in the unit the note states when it
  does, otherwise the unit POSOS lists it in first, and every band of a
  window ("Âge ≥ 15 j · Âge ≤ 12 ans" for ceftriaxone's
  15-days-to-12-years range). Bands of one kind are conjunctive in
  matching too: a stated age outside any band's window makes the entry
  not fit.
- **Kidney bands in the same column.** Renal entries (CrCl, eGFR,
  creatinine) show their numeric range ("CrCl 30–50 mL/min") after the
  entry's labels, in the note's unit when the note states a kidney value.
  The check badges on the review card keep their separate role: they flag
  renal doses that weren't applied.
- **One Conditions column for everything that qualifies the dose.** POSOS
  states the same idea across `adjustmentType` ("Insuffisance rénale"),
  `modifiers` ("Sévère") and `conditions` ("hémodialyse") — in real
  monographs usually at most one of the fields is filled, and when POSOS
  repeats a label in two fields it shows once, the more specific wording
  winning ("insuffisance hépatique (Léger, Modéré)" over "Insuffisance
  hépatique").
- **Ceiling doses are in the dropdown, never auto-picked.** POSOS's
  `Maximale` entries (e.g. simvastatine 80 mg) show as rows after the
  regimens, their nature in the warning tone; `applicableDosages` keeps
  them out of the automatic selection.
- **Interval rules are a hint under the dose, not a dropdown row.** POSOS
  states some spacing rules as dosage entries with a duration but no dose
  to pick (gabapentine's 12 h for epilepsy, paracétamol's 4/6/8 h) —
  they can't be picked, so they show on the review card as an "Interval"
  line for the chosen indication, with the entry's own qualifiers
  ("8 h (Adulte · insuffisance rénale · CrCl ≤ 10 mL/min)"). POSOS never
  states the direction ("at least" vs "at most"); its value shows as POSOS
  gives it. Rules POSOS attaches to the drug without an indication
  (ibuprofène's 6 h) apply to every indication.
- **POSOS's own free text wraps under the row.** An entry's
  `instructions` ("Avaler entier") and `comment` (titration notes,
  alternate-day wording) show as a muted second line spanning the row —
  wrapping, never truncated. Administration times
  (`timing.times`, "à prendre le soir" → "le soir") join the dose column.
- **No cell truncates.** Columns size to their widest cell; when the
  dropdown's width cap binds, the flexible Conditions column shrinks and
  its text wraps onto more lines.
- **The dropdown grows to the window, not a fixed slot.** The panel is
  capped at the window height (not a 24rem slot, and not the space on one
  side of the trigger). Radix's popper only flips the panel between the
  two sides of the trigger — it never slides it vertically — so a panel
  too tall for either side would hang off-screen; `DosageReviewCard`
  detects that and pins the panel to the top of the window, where the
  cap makes it span the window height. Short panels drop down next to
  the trigger as usual.
- **Minimal UI text**: short badges, details in hover tooltips (no delay).
- **Naming**: "dot-agents" (title "Dot-agents with dictation").
- **Docs diagram**: one simple Mermaid overview (Corti cloud / browser /
  POSOS), no credentials in it.

## Files

| File | Role |
| --- | --- |
| `DotAgentsDictation.tsx` | Full-screen app: dictation, dot-phrase flow, highlights, review pop-ups, hover labels |
| `DotAgentsDictationDetails.tsx` | "How it works" card on the docs page |
| `dotAgents.ts` | Dot-agent registry (trigger, helper agents, requirements, `run`) |
| `dotPhrases.ts` | Trigger detection, stripping, spoken-trigger normalization |
| `dosageAgents.ts` | Extraction and matcher agent prompts |
| `helperAgents.ts` | Find-or-create tool-less Corti agents (by name), keep prompts current, send isolated messages |
| `dosagePipeline.ts` | The `.dosage` pipeline, its run store (`useDosageRun`), and clinician overrides |
| `pososLookup.ts` | Clinical-drug resolution, indication text matching, dose ranking and formatting |
| `patientAdjustments.ts` | Patient factors, criteria matching, group rules, check badges, interval-rule hints |
| `noteMarks.ts` | Drug highlights and evidence underlines (string → HTML) |
| `DosageReviewCard.tsx`, `PipelineSteps.tsx` | Review card (with its Trace toggle) and shared step UI |
| `types.ts`, `parseJsonReply.ts` | Types; JSON extraction from LLM replies |
| `*.test.ts` | Unit tests for the pure modules |
| `../_shared/pososCredentials.ts` | Browser-side POSOS status and credential calls |
| `../../components/PososCredentialsSection.tsx` | POSOS block in the home page Authentication card |
| `server/lib/pososMcp.ts`, `server/routes/posos.ts` (+ test) | POSOS token, MCP session, per-session credentials, allowlisted tool proxy |

The docs page content lives outside this folder: the writeup in
`../writeups.ts` (key `dot-agents-dictation`), shown sources in
`../sources.ts`, the registry entry in `../registry.ts`.

## Running and testing

From `sdk/typescript/sandbox/`:

```bash
npm run dev                     # http://localhost:8080
npx vitest run client/applets/dot-agents-dictation server/routes/posos.test.ts
npm run typecheck && npm run lint && npm test && npm run build   # what CI runs
```

Credentials:

- **Corti**: `.env` (`CORTI_*`) or the home page. Agent calls need a
  full-scope token, which the sandbox's REST proxy provides.
- **POSOS**: the five `POSOS_*` variables in `.env` — client ID, secret,
  token URL, MCP URL, and scope, all from your own POSOS API client — or the
  "POSOS (optional)" section of the home page. The server verifies UI-entered
  credentials by fetching a token and keeps them per browser session
  (`corti_sid`). The secret never reaches the browser.

Server routes: `GET /api/posos/status`, `POST`/`DELETE /api/posos/credentials`,
`POST /api/posos/tools/:name` (allowlist: `search_drugs`,
`get_drug_monograph`), and `GET /api/posos/tools` (diagnostic: the tools
the MCP server exposes).

Runtime footprint: two persistent Corti agents per tenant, "Dot-agents dosage
extraction" and "Dot-agents dosage indication matcher" (created on first
sign-in in the app; prompts updated automatically when they change). The
draft note is saved in localStorage as `dot-agents-dictation.draft`.

## Status

Verified:

- Unit tests for all pure modules (dot-phrases, note marks, patient rules
  built from real POSOS entry shapes for ramipril, apixaban, paracetamol,
  escitalopram-like hepatic entries, gabapentin-like anuria entries), and the
  server routes (credential scoping, allowlist, MCP parsing).
- Live POSOS lookups through `/api/posos/tools/*`.
- In the browser: home page POSOS form, docs page and diagram, full-screen
  layout, trigger detection and stripping, hover labels, underline styling.

Not yet verified:

- **A full live `.dosage` run** (extraction agent → POSOS → review card →
  confirm). Run it against a non-production tenant before relying on it.
- The extraction prompt's patient fields and evidence quotes against real
  notes.

Not covered yet (POSOS has the data):

- Patient limits on an indication itself (`indications[].patient`: age
  groups, criteria, sex).
- POSOS alerts (contraindications, warnings), including severe hepatic
  impairment warnings.
- Severity `modifiers` "Aigu" and "Chronique" ("Sévère" is used for hepatic
  severity only).
- Paediatric dosing (out of scope: adult only, and per-kg doses would need
  calculation).
- Pregnancy and drug interactions.

POSOS data notes from surveying ~32 monographs: elderly doses appear as
`adjustmentType: "Sujet âgé"` or `ageGroups: ["Senior"]`; renal criteria come
as CrCl (mL/min, mL/s), eGFR ("Débit de filtration glomérulaire",
mL/min/1.73m2) and serum creatinine (µmol/L, mg/dL, mg/L); `min`/`max` can be
null (open-ended); some entries have nature "Autre" with no timing (ceilings
or notes), which are never auto-applied. POSOS's dose natures seen across
monographs: `Initiale`, `Attaque` (starting/attack doses, preferred first),
`Standard`, `Entretien`, `Titration`, plus `Maximale` and `Autre` (never
picked) — the ranking list in `pososLookup.ts` (`NATURE_RANK`) must cover
every nature except those last two. Criteria of several types on one
entry are conjunctive — "any one of" label rules are modelled as separate
entries, one per criterion (dabigatran: one "Sujet âgé" entry with age only,
one "Insuffisance rénale" entry with CrCl only, one "risque hémorragique
(Sévère)" entry via conditions).

## Adding a dot-agent

Add an entry to `DOT_AGENTS` in `dotAgents.ts` with a trigger, the helper
agents it uses (created ahead of time), any external requirements, and a
`run` function. Detection, keyterm biasing, and trigger stripping pick it up
automatically; add review UI for its results as needed.
