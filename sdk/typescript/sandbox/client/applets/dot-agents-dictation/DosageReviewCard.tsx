/**
 * Pop-up card for reviewing one drug of a `.dosage` run (see
 * dosagePipeline.ts), anchored under the drug name in the note. Shows the
 * indication, drug, and dose with a one-line reason; the full trace (note
 * sent for extraction, each POSOS step with timings and raw responses) is
 * behind the "Trace" toggle. Nothing is written to the note until Confirm.
 */
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  CircleHelp,
  Loader2,
  Pencil,
} from "lucide-react";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { Select, SelectContent, SelectItem, SelectTrigger } from "../../components/ui/select";
import { Tooltip, TooltipContent, TooltipTrigger } from "../../components/ui/tooltip";
import { cn } from "../_shared/utils";
import { Badge, Button } from "../speech-flex/kit";
import { StatusIcon, StepRow, useNow } from "./PipelineSteps";
import {
  appliedToPatient,
  type DoseRowFit,
  doseRowFit,
  formatEntryCriteria,
  groupLabel,
} from "./patientAdjustments";
import {
  doseRange,
  entryConditions,
  entryGender,
  entryNotes,
  formatDoseRangePosos,
  routeShortLabel,
  sortDoseOptions,
} from "./pososLookup";
import type { DosageRun, PatientContext, PososDosage } from "./types";
import { strings, type UiLang } from "./uiLang";

/**
 * The pop-up is as wide as its widest dropdown (so option text is never cut
 * off). Free text — errors, technical steps — must not widen it further:
 * zero intrinsic width, then stretch to whatever width the rest set.
 */
const WRAP = "w-0 min-w-full";

/** One labelled line of the clinician summary. */
function SummaryLine({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="pt-px text-[11px] text-muted-foreground">{label}</dt>
      <dd className="min-w-0 text-xs text-foreground">{children}</dd>
    </>
  );
}

/**
 * Exact-value field for a ranged dose. Starts empty — no value is picked
 * for the clinician — and only in-range numbers are passed up.
 */
function RangeAmountInput({
  low,
  high,
  unit,
  value,
  onChange,
  onValidityChange,
  s,
}: {
  low: number;
  high: number;
  unit: string;
  value: number | null;
  onChange: (amount: number) => void;
  /** Lets the card block Confirm while the typed value is missing or out of range. */
  onValidityChange: (valid: boolean) => void;
  /** The applet's UI strings (see uiLang.ts). */
  s: ReturnType<typeof strings>;
}) {
  const [text, setText] = useState(value == null ? "" : String(value));
  const parsed = Number(text.replace(",", "."));
  const empty = text.trim() === "";
  const valid = !empty && parsed >= low && parsed <= high;
  return (
    <div className="mt-1">
      <div className="flex items-center gap-1.5">
        <input
          type="text"
          inputMode="decimal"
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            const n = Number(e.target.value.replace(",", "."));
            const ok = e.target.value.trim() !== "" && n >= low && n <= high;
            onValidityChange(ok);
            if (ok) {
              onChange(n);
            }
          }}
          aria-label={s.exactDoseAria}
          className={cn(
            "w-20 rounded-[5px] border bg-background px-1.5 py-0.5 font-mono text-xs text-foreground outline-none focus:border-foreground/40",
            valid || empty ? "border-border" : "border-variant-warning-border",
          )}
        />
        <span className="text-[11px] text-muted-foreground">{unit}</span>
      </div>
      {!valid && !empty && (
        <p className={cn("mt-0.5 text-[11px] text-variant-warning-text", WRAP)}>
          {s.doseMustBe
            .replace("{low}", String(low))
            .replace("{high}", String(high))
            .replace("{unit}", unit)}
        </p>
      )}
    </div>
  );
}

/**
 * Column layout shared by the dose table's header and rows: each is a CSS
 * subgrid of the viewport's column template (SelectContent's
 * viewportClassName), so every column lines up across all rows AND sizes
 * to its widest cell — a per-row grid template can't do both: fixed tracks
 * clip long values ("Nouveau-né/Nourrisson/Enfant"), content-sized
 * tracks drift out of alignment between rows. Gaps come from the viewport.
 * No cell truncates: when the width cap binds, the flexible Conditions
 * column shrinks and its text wraps onto more lines instead.
 */
const DOSE_TABLE = "col-span-5 grid grid-cols-subgrid items-baseline";

/**
 * The five bounded columns of a dose-table row, in column order: POSOS's
 * own dose wording, the short route, the nature, the age groups with the
 * indication's gender, and everything that qualifies the dose (POSOS's
 * adjustmentType, modifiers and conditions merged and deduped — in real
 * monographs usually at most one is filled, and POSOS often repeats a
 * label in two fields — then the numeric criteria bands, weight, age,
 * CrCl, eGFR, creatinine, each in the patient's unit when the note states
 * one). One helper for the open dropdown's rows and the closed trigger's
 * line, so the two can't drift apart.
 */
function doseRowCells(d: PososDosage, patient: PatientContext | undefined, lang: UiLang): string[] {
  return [
    formatDoseRangePosos(d),
    routeShortLabel(d.pathway, lang) ?? d.pathway ?? "",
    d.nature ?? "",
    [d.patient?.ageGroups?.join("/"), entryGender(d)].filter(Boolean).join(" · "),
    [...entryConditions(d), formatEntryCriteria(d, patient)].filter(Boolean).join(" · "),
  ].map((cell) => cell.trim());
}

/**
 * One dosage entry as one line of text: the row's five cells in column
 * order (doseRowCells). This is what the closed trigger shows once a row
 * is picked, so it repeats what the open dropdown's row said — e.g.
 * "1 g · Standard · ≥ 50 kg" for paracetamol's 50 kg-and-over dose.
 * POSOS's free text (instructions, comment) stays a second line in the
 * dropdown's row only.
 */
function doseRowText(d: PososDosage, patient: PatientContext | undefined, lang: UiLang): string {
  return doseRowCells(d, patient, lang).filter(Boolean).join(" · ");
}

/**
 * One POSOS dosage entry as a table row: every bounded field in its own
 * column, and POSOS's own free text (instructions, comment) as a wrapping
 * second line spanning the full row.
 */
function DoseTableRow({
  d,
  patient,
  lang,
  fit,
  agent,
}: {
  d: PososDosage;
  patient?: PatientContext;
  lang: UiLang;
  /** How the row relates to the note (doseRowFit): a ruled-out row's
   * tooltip says why the note contradicts it. Pending rows are plain —
   * the "?" and the tooltip belong to the agent's pick alone. */
  fit?: DoseRowFit;
  /** The ranker agent's suggestion for this row (result.agentPick): the
   * row fills amber with a "?", and the tooltip carries the
   * agent's reasoning and the fact that would change the answer. */
  agent?: { reason: string; missingFact?: string };
}) {
  const [doseText, route, nature, patientCol, conditions] = doseRowCells(d, patient, lang);
  const notes = entryNotes(d);
  const s = strings(lang);
  const ruledOut = fit?.tone === "ruledOut";
  const why = [
    ruledOut ? `${s.rowRuledOut}: ${fit?.conflicts.map((c) => c[lang]).join(" · ")}` : "",
    agent
      ? `${s.agentPick}: ${agent.reason}${agent.missingFact ? ` · ${s.agentMissing}: ${agent.missingFact}` : ""}`
      : "",
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <div
      title={why || undefined}
      className={cn(DOSE_TABLE, "relative w-full text-left text-[11px]")}
    >
      {/* The "?" of the ranker agent's pick hangs in the row's own left
           padding (SelectItem's pl-8 — where the selected-entry checkmark
           lives), so it never shifts the dose columns: rows without the
           mark keep their text on the same vertical line. The mark and
           the checkmark never meet — choosing a dosage drops agentPick
           (doseOutcome without the agent argument, chooseDosage). */}
      {agent && (
        <CircleHelp
          className="absolute -left-6 top-1/2 h-3 w-3 -translate-y-1/2 shrink-0"
          aria-hidden
        />
      )}
      {/* POSOS's own wording: dose, timing, duration, administration times. */}
      <span className="min-w-0 break-words">{doseText}</span>
      {/* Short route label ("IM") keeps the column narrow; POSOS's full
          pathway is in the trigger line and the trace. */}
      <span className="min-w-0 break-words">{route}</span>
      <span className="min-w-0 break-words">{nature}</span>
      {/* Age groups with the indication's gender (clomifène: "Adulte · Femme"). */}
      <span className="min-w-0 break-words">{patientCol}</span>
      {/* One column for everything that qualifies the dose — same five
           dose cells as the closed trigger's line (doseRowCells above);
           the "?" of the agent's pick lives in its own leading column. */}
      <span className="min-w-0 break-words">{conditions}</span>
      {notes && (
        <span className="col-span-5 break-words text-[10px] leading-relaxed text-muted-foreground">
          {notes}
        </span>
      )}
    </div>
  );
}

/**
 * What the clinician has done with a drug's dose in the text: not yet
 * confirmed, confirmed (dose in the note), or re-editing a confirmed dose
 * (the old dose stays in the note until Confirm replaces it).
 */
export type DosageReviewState = "pending" | "confirmed" | "editing";

/**
 * Pop-up card for one drug of a `.dosage` run: indication (changeable to
 * any POSOS indication of the fetched monographs) → drug → dose with a
 * one-line reason, Confirm / Dismiss, and the trace on demand.
 */
export function DosageReviewCard({
  run,
  index,
  review,
  conditions,
  dosages,
  lang,
  onChooseIndication,
  onChooseDosage,
  onChooseAmount,
  onConfirm,
  onDismiss,
  onRemove,
  onEdit,
  onCancelEdit,
}: {
  run: DosageRun;
  index: number;
  review: DosageReviewState;
  /** POSOS indications the clinician can pick from (may be empty). */
  conditions: string[];
  /** POSOS dosage entries for the current indication (may be empty). */
  dosages: PososDosage[];
  /** The applet's UI language (uiLang.ts). */
  lang: UiLang;
  onChooseIndication: (condition: string) => void;
  onChooseDosage: (entry: PososDosage) => void;
  /** Pick an exact value within the dose range. */
  onChooseAmount: (amount: number) => void;
  onConfirm: () => void;
  onDismiss: () => void;
  /** Take a confirmed dose back out of the text. */
  onRemove: () => void;
  /** Re-open a confirmed dose for editing. */
  onEdit: () => void;
  /** Leave edit mode without changing the note. */
  onCancelEdit: () => void;
}) {
  const s = strings(lang);
  const [showSteps, setShowSteps] = useState(false);
  const [amountInvalid, setAmountInvalid] = useState(false);
  // Radix's popper positioning only FLIPS between the two sides of the
  // trigger — react-popper configures floating-ui's shift with
  // `crossAxis: false`, which for top/bottom placements is the vertical
  // axis, so the panel never slides vertically. A panel taller than the
  // space on both sides of the trigger therefore hangs off the top of
  // the window, and its first rows can't be scrolled to. When that
  // happens, pin the panel to the top of the window with a negative
  // `sideOffset` (y = trigger bottom + sideOffset = 8px): the max-h cap
  // in the SelectContent then makes it span the window height, covering
  // the trigger, and its own viewport scrolls. Short panels keep the
  // normal drop-down placement next to the trigger.
  const [dosageSideOffset, setDosageSideOffset] = useState<number | null>(null);
  const dosageTriggerRef = useRef<HTMLButtonElement | null>(null);
  const dosagePanelRef = useRef<HTMLDivElement | null>(null);
  const pinDosagePanel = useCallback(() => {
    if (dosageSideOffset !== null) {
      return; // already pinned
    }
    const panel = dosagePanelRef.current;
    const trigger = dosageTriggerRef.current;
    if (!panel || !trigger) {
      return;
    }
    // The popper wrapper carries the placed position; the panel itself
    // is mid open-animation (CSS transforms) right after opening.
    const wrapper = panel.closest("[data-radix-popper-content-wrapper]");
    const rect = (wrapper ?? panel).getBoundingClientRect();
    if (rect.top >= 8 && rect.bottom <= window.innerHeight - 8) {
      return; // fits
    }
    setDosageSideOffset(8 - trigger.getBoundingClientRect().bottom);
  }, [dosageSideOffset]);
  const drugRun = run.drugs[index];
  const entry = drugRun?.result?.entry;
  const chosenAmount = drugRun?.result?.amount;
  // The amount field remounts empty on a new entry: a ranged entry blocks
  // Confirm until the clinician types an in-range dose (no value is picked
  // automatically), a plain entry or a chosen amount doesn't.
  useEffect(() => {
    setAmountInvalid(entry != null && doseRange(entry) != null && chosenAmount == null);
  }, [entry, chosenAmount]);
  const now = useNow(run.status === "running" && showSteps);
  if (!drugRun) {
    return null;
  }
  const { drug, result, status } = drugRun;
  const busy = status === "running" || status === "pending";
  const confirmed = review === "confirmed";
  // The pipeline's auto-pick only *suggests*: until the clinician clicks a
  // line in the dosage dropdown, nothing is chosen — the dose field shows a
  // placeholder, the Final line stays empty, and Confirm is off. The
  // suggested entry is the green-filled row in the dropdown.
  const chosen = confirmed || !!drugRun.doseChosenByClinician;
  const currentStep = drugRun.steps.find((s) => s.status === "running");
  const canPick = !busy && !confirmed && conditions.length > 0;
  // A dropdown even when POSOS has just one entry for the indication —
  // same control everywhere; the clinician sees it's POSOS's option, not text.
  const canPickDose = !busy && !confirmed && !!result && dosages.length > 0;
  const range = result && !busy && !confirmed && chosen && doseRange(result.entry);
  // Dropdown order: plain entries first (adult → senior → pediatric bands),
  // then patient-specific ones, by nature within each group; POSOS's
  // ceiling doses ("Maximale") sort after the regimens, for the clinician
  // to check — the automatic pick never chooses them.
  const options = sortDoseOptions(dosages);
  // Each row's fit to the note (doseRowFit in patientAdjustments.ts).
  // Pending rows: the note points toward them (apixaban: age 85 of ≥ 80 y /
  // ≤ 60 kg / creatinine ≥ 133 µmol/L; amoxicilline: renal impairment
  // stated, POSOS's eGFR band not) but doesn't complete them. A pending row
  // withdraws the green from the DEFAULT pick (pickApplied below keeps an
  // applied pick green), and pending rows are plain: the only on-row mark
  // left is the amber fill of the ranker agent's pick (agentEntry below).
  // Rows the note contradicts (70 kg for "Poids ≤ 40 kg", 58 years for
  // "Enfant") are never marked either.
  const rowFits = options.map((d) => doseRowFit(d, run.patient));
  const anyPending = rowFits.some((f) => f.tone === "pending");
  // A pick the note fully applies (appliedToPatient: the hemodialysis dose
  // for a dialysed patient whose weight fits its band) keeps its green
  // even while another row pends — a pending row the rules never chose
  // doesn't undermine the entry the note completes. Only the DEFAULT pick
  // is withdrawn by a pending row (the apixaban case).
  const pickApplied = result ? appliedToPatient(result.entry, run.patient) : false;
  // The ranker agent's suggestion (result.agentPick, rankDose in
  // dosagePipeline.ts): the rules couldn't decide, so this is a probability
  // judgment, not a rule's conclusion. The row fills amber with a "?" —
  // never green — and its tooltip carries the agent's reasoning plus the
  // fact that would change the answer.
  const agentEntry = result?.agentPick ? result.entry : undefined;

  return (
    <div className="space-y-2.5">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          {result ? (
            <p className="max-w-[30rem] truncate text-[13px] font-medium text-foreground">
              {result.designation}{" "}
              <span className="font-mono text-[10px] text-muted-foreground">{result.mvCode}</span>
            </p>
          ) : (
            <p className="max-w-[30rem] truncate text-[13px] font-medium text-foreground">
              {drug.drug}
            </p>
          )}
        </div>
        {confirmed ? (
          <Badge tone="success">{s.addedToNote}</Badge>
        ) : status !== "done" ? (
          // Only while the pipeline is still working or has failed: once
          // the dose is ready, the card itself says so — no status check.
          <StatusIcon status={status} />
        ) : null}
      </div>

      <dl className="grid grid-cols-[4.5rem_1fr] gap-x-2 gap-y-1.5">
        <SummaryLine label={s.indication}>
          {canPick ? (
            <div className="relative w-full max-w-[32rem]">
              <select
                value={result?.condition ?? ""}
                onChange={(e) => onChooseIndication(e.target.value)}
                aria-label={s.indicationAria}
                className={cn(
                  // Capped absolutely: percentage caps don't limit the card's
                  // own width while it sizes to its content, and one POSOS
                  // condition string runs 300+ characters.
                  "w-full appearance-none truncate rounded-[5px] border bg-background py-1 pl-1.5 pr-6 text-xs text-foreground outline-none focus:border-foreground/40",
                  result ? "border-border" : "border-variant-warning-border",
                )}
              >
                {!result && (
                  <option value="" disabled>
                    {s.chooseIndication}
                  </option>
                )}
                {conditions.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
              <ChevronDown className="pointer-events-none absolute right-1.5 top-1/2 h-4 w-4 -translate-y-1/2 opacity-50" />
            </div>
          ) : (
            // POSOS conditions are French either way; the note's own
            // indication is the French term when POSOS's database has one.
            (result?.condition ??
            ((lang === "fr" ? drug.indicationFr || drug.indication : drug.indication) ||
              s.unspecified))
          )}
        </SummaryLine>
        <SummaryLine label={s.dose}>
          {result ? (
            <>
              {canPickDose ? (
                <Select
                  // undefined (nothing chosen yet) = no selection: the
                  // trigger shows the placeholder, no row carries the
                  // checkmark. Clicking any row chooses it.
                  value={chosen ? String(options.indexOf(result.entry)) : undefined}
                  onValueChange={(v) => onChooseDosage(options[Number(v)])}
                  onOpenChange={(open) => {
                    if (open) {
                      // One frame after the panel is placed, check whether
                      // Radix could fit it on either side of the trigger
                      // (positioning runs in layout effects; react-select
                      // swallows SelectContent's onPlaced, so rAF it is).
                      requestAnimationFrame(pinDosagePanel);
                    } else {
                      setDosageSideOffset(null);
                    }
                  }}
                >
                  {/* Capped so a long dose line can't widen the whole card
                      (the card sizes itself to its widest control). */}
                  <SelectTrigger
                    ref={dosageTriggerRef}
                    aria-label={s.dosageAria}
                    className="h-auto w-full max-w-[32rem] rounded-[5px] border-border bg-background px-1.5 py-1 text-xs focus:ring-0 focus:ring-offset-0"
                  >
                    <span className={cn("min-w-0 truncate", !chosen && "text-muted-foreground")}>
                      {chosen ? doseRowText(result.entry, run.patient, lang) : s.chooseDose}
                    </span>
                  </SelectTrigger>
                  {/* Content sizes to its rows (w-max): one option gives a
                      compact panel, many grow it — capped at 52rem or the
                      viewport (whichever is smaller), so a long dose line or
                      a criteria band can widen the panel without ever
                      clipping past the screen edge. The columns are a CSS
                      subgrid: the viewport holds the one column template
                      (max-content per POSOS field, flexible Conditions),
                      and the header + every option row subgrid into it —
                      columns align across rows and size to the widest cell.
                      If the cap binds, the Conditions column is the one
                      that shrinks, and its text wraps. Height spans the
                      window (100dvh minus a margin), NOT the space Radix
                      measured on one side of the trigger
                      (--radix-select-content-available-height): the
                      review card sits mid-screen, so one-sided space is
                      a few hundred px at best. Few options still size to
                      their rows — the panel is never taller than its
                      content. A panel too tall for either side of the
                      trigger gets pinned to the window top by
                      `pinDosagePanel` above (Radix's popper only flips
                      sides, it never slides vertically), which is what
                      makes the window-height cap reachable at all. */}
                  <SelectContent
                    ref={dosagePanelRef}
                    sideOffset={dosageSideOffset ?? undefined}
                    className="max-h-[calc(100dvh-1rem)] w-max max-w-[min(52rem,calc(100vw-1rem))]"
                    viewportClassName="grid grid-cols-[max-content_max-content_max-content_max-content_minmax(6rem,1fr)] gap-x-1.5"
                  >
                    <div
                      className={cn(
                        DOSE_TABLE,
                        "px-2 pb-1 pl-8 pt-0.5 text-[10px] uppercase tracking-wide text-muted-foreground",
                      )}
                    >
                      <span>{s.colDose}</span>
                      <span>{s.colRoute}</span>
                      <span>{s.colNature}</span>
                      <span>{s.colPatient}</span>
                      <span>{s.colConditions}</span>
                    </div>
                    {options.map((d, i) => (
                      <SelectItem
                        // biome-ignore lint/suspicious/noArrayIndexKey: value is the entry's index
                        key={i}
                        value={String(i)}
                        textValue={[
                          formatDoseRangePosos(d),
                          d.nature,
                          routeShortLabel(d.pathway, lang) ?? "",
                          ...entryConditions(d),
                          entryGender(d),
                          formatEntryCriteria(d, run.patient),
                          entryNotes(d),
                        ]
                          .filter(Boolean)
                          .join(" ")}
                        // The item and its ItemText span are subgrids of the
                        // viewport's column template (the checkmark span is
                        // absolutely positioned, so it doesn't join), and
                        // the cells inside line up under the same columns
                        // as every other row.
                        // The suggested entry — the one that would be
                        // inserted at the moment — fills the row green,
                        // also while highlighted; but only when it is the
                        // rules' own pick AND either the note fully applies
                        // it (pickApplied, see appliedToPatient) or no
                        // entry is pending (see pendingAdjustment). A
                        // ranker agent's pick (result.agentPick) is a
                        // probability judgment and fills amber instead —
                        // never green. Pending rows are plain.
                        className={cn(
                          "col-span-5 grid grid-cols-subgrid items-baseline py-1 text-xs [&>span]:col-span-5 [&>span]:grid [&>span]:grid-cols-subgrid",
                          !result.agentPick &&
                            d === result.entry &&
                            (pickApplied || !anyPending) &&
                            "bg-variant-success-bg text-variant-success-text focus:bg-variant-success-bg",
                          d === agentEntry &&
                            "bg-variant-warning-bg text-variant-warning-text focus:bg-variant-warning-bg",
                        )}
                      >
                        <DoseTableRow
                          d={d}
                          patient={run.patient}
                          lang={lang}
                          fit={rowFits[i]}
                          agent={d === agentEntry ? result.agentPick : undefined}
                        />
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              ) : (
                <span className="block max-w-[32rem] truncate">
                  {doseRowText(result.entry, run.patient, lang)}
                </span>
              )}
              {range && (
                <RangeAmountInput
                  key={options.indexOf(result.entry)}
                  {...range}
                  value={result.amount ?? null}
                  onChange={onChooseAmount}
                  onValidityChange={(valid) => setAmountInvalid(!valid)}
                  s={s}
                />
              )}
            </>
          ) : busy ? (
            <span className="inline-flex items-center gap-1.5 text-muted-foreground">
              <Loader2 className="h-3 w-3 animate-spin" />
              {/* The step titles in the trace stay English; in French the
                  card shows a French status instead of them. */}
              {run.extraction.status === "running"
                ? s.readingNote
                : lang === "fr"
                  ? currentStep
                    ? s.pososBusy
                    : s.waiting
                  : (currentStep?.title ?? s.waiting)}
              …
            </span>
          ) : (
            <span
              className={cn("flex items-start gap-1 text-[11px] text-variant-warning-text", WRAP)}
            >
              <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
              {/* The pipeline's failure message is pre-localized (en/fr);
                  only a missing one falls back to the chrome's string. */}
              {drugRun.error?.[lang] ?? s.noDoseFound}
            </span>
          )}
        </SummaryLine>
        {result?.intervals?.length ? (
          <SummaryLine label={s.interval}>
            {/* POSOS's own spacing rules for the indication (gabapentine:
                12 h), not a dosage entry — shown as a hint, with the
                entry's own qualifiers ("6 h (Enfant · Poids 27–41 kg)").
                POSOS never states the direction; the value is shown as
                POSOS gives it. */}
            <span className={cn("text-[11px]", WRAP)}>{result.intervals.join(" · ")}</span>
          </SummaryLine>
        ) : null}
        {result?.adjustedFor && (
          <SummaryLine label={s.adjusted}>
            <Badge tone="success">
              <Check className="h-3 w-3" />
              {result.adjustedFor[lang]}
            </Badge>
          </SummaryLine>
        )}
        {result?.check.length > 0 && (
          <SummaryLine label={s.check}>
            <span className="flex flex-wrap gap-1">
              {result.check.map((c) => (
                <Tooltip key={c.group} delayDuration={0}>
                  <TooltipTrigger asChild>
                    <span>
                      {c.level === "warn" ? (
                        <Badge tone="error">
                          <AlertTriangle className="h-3 w-3" />
                          {groupLabel(c.group, lang)}
                        </Badge>
                      ) : (
                        <Badge tone="warning">
                          <CircleHelp className="h-3 w-3" />
                          {groupLabel(c.group, lang)}
                        </Badge>
                      )}
                    </span>
                  </TooltipTrigger>
                  <TooltipContent side="top" className="text-[12px]">
                    {c.hint[lang]}
                  </TooltipContent>
                </Tooltip>
              ))}
            </span>
          </SummaryLine>
        )}
        {result && (
          <SummaryLine label={s.final}>
            {/* The line stays, but its content appears only once the
                clinician has chosen a dosage in the dropdown — and, for a
                ranged entry, typed an exact dose (a plain entry always has
                one). Plain text, like the other lines: the dose is written
                into the note the same way it reads here. */}
            {chosen && (result.amount != null || doseRange(result.entry) == null) && (
              <span>{result.dosage[lang]}</span>
            )}
          </SummaryLine>
        )}
      </dl>

      <div className="flex items-center gap-2 border-t border-border pt-2.5">
        {confirmed ? (
          <>
            <Button type="button" variant="outline" size="sm" onClick={onEdit}>
              <Pencil className="h-3 w-3" /> {s.edit}
            </Button>
            <Button type="button" variant="ghost" size="sm" onClick={onRemove}>
              {s.removeFromNote}
            </Button>
          </>
        ) : (
          <>
            <Button
              type="button"
              size="sm"
              onClick={onConfirm}
              disabled={!result || !chosen || amountInvalid}
            >
              <Check className="h-3 w-3" /> {s.confirm}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={review === "editing" ? onCancelEdit : onDismiss}
            >
              {review === "editing" ? s.cancel : s.dismissCard}
            </Button>
          </>
        )}
        <button
          type="button"
          onClick={() => setShowSteps((v) => !v)}
          className="ml-auto flex items-center gap-1 text-[11px] text-muted-foreground transition-colors hover:text-foreground"
        >
          {s.trace}
          <ChevronRight className={cn("h-3 w-3 transition-transform", showSteps && "rotate-90")} />
        </button>
      </div>

      {showSteps && (
        <div className={cn("space-y-2 border-t border-border pt-2.5", WRAP)}>
          <details className="rounded-md border border-border">
            <summary className="cursor-pointer px-2 py-1.5 text-[11px] font-semibold uppercase tracking-[0.06em] text-foreground/60">
              {s.noteSent}
            </summary>
            <pre className="max-h-[160px] overflow-auto whitespace-pre-wrap break-words border-t border-border bg-muted px-2 py-1.5 text-[11px] leading-relaxed text-muted-foreground">
              {run.context}
            </pre>
          </details>
          <ol className="space-y-2">
            <StepRow step={run.extraction} number="1" now={now} />
            {drugRun.steps.map((s, i) => (
              <StepRow key={s.id} step={s} number={`2.${i + 1}`} now={now} />
            ))}
          </ol>
        </div>
      )}
    </div>
  );
}
