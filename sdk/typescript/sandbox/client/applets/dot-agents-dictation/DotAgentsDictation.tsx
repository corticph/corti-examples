/**
 * Applet — CONCEPT: dot-agents in a dictation editor (Dot-agents with dictation).
 *
 * Clinicians dictate (or type) a note. Saying or typing a dot-phrase such as
 * `.dosage` hands the note text before it to a dot-agent (dotAgents.ts):
 *
 *   1. The trigger is detected (dotPhrases.ts), flashed, and removed.
 *   2. `.dosage` runs a step-by-step pipeline (dosagePipeline.ts): an
 *      extraction agent lists the plan drugs, POSOS is queried per drug
 *      through the local server, and the dose is picked by rules.
 *   3. Each drug is highlighted in the note; clicking it opens a review card
 *      (DosageReviewCard) anchored under the name. A dose is written into the
 *      note only when the clinician confirms it. The card's Trace view shows
 *      every step, timing, and raw POSOS response for audit.
 *
 * Runs full screen on `/:workflow/:applet/fullscreen` (registry
 * `demoPlacement: "fullscreen"`):
 *
 *   ┌───────────────────────────────────────────────────────────────┐
 *   │ Capture bar: mic · dot-phrase flash · status · Copy · Clear · │
 *   │               language setting                                │
 *   ├───────────────────────────────────────────────────────────────┤
 *   │           centered dictation editor                            │
 *   │     (drug highlights + review pop-ups)                        │
 *   ├───────────────────────────────────────────────────────────────┤
 *   │ Command hint: .dosage                                         │
 *   └───────────────────────────────────────────────────────────────┘
 *
 * The language setting (uiLang.ts) switches the applet's UI in full screen
 * between English and French — including the dose text Confirm writes into
 * the note. The docs, the home page, the "Dot-agents" footer and the step
 * titles in the trace stay English either way.
 */

import type { CortiDictation, TranscriptEventDetail } from "@corti/dictation-web";
import type { Corti } from "@corti/sdk";
import { CortiClient } from "@corti/sdk";
import {
  AlertTriangle,
  Check,
  Copy,
  KeyRound,
  Loader2,
  Mic,
  Settings2,
  Trash2,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import {
  Popover,
  PopoverAnchor,
  PopoverContent,
  PopoverTrigger,
} from "../../components/ui/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "../../components/ui/tooltip";
import { identityNamespace } from "../_shared/configStore";
import { CortiDictationComponent } from "../_shared/cortiDictationReact";
import { createContentEditableAdapter, type EditorAdapter } from "../_shared/editorAdapter";
import { EXAMPLES_ANALYTICS } from "../_shared/examplesAnalytics";
import { usePososStatus } from "../_shared/pososCredentials";
import { normalizeTranscriptMessageData } from "../_shared/transcriptMessage";
import { useCortiAccessToken } from "../_shared/useCortiAccessToken";
import { useDictationLanguage } from "../_shared/useDictationLanguage";
import { cn } from "../_shared/utils";
import { Button, Callout } from "../speech-flex/kit";
import { DosageReviewCard, type DosageReviewState } from "./DosageReviewCard";
import {
  chooseDosage,
  chooseDoseAmount,
  chooseIndication,
  clearDosageRun,
  type DrugChoice,
  restoreChoice,
  selectableConditions,
  selectableDosages,
  snapshotChoice,
  useDosageRun,
} from "./dosagePipeline";
import { DOT_AGENTS, type DotAgent } from "./dotAgents";
import { detectDotPhrase, normalizeDotPhrases, stripDotPhrase } from "./dotPhrases";
import { createAgentRunner, prewarmAgents } from "./helperAgents";
import { buildMarkedNoteHtml, EVIDENCE_ATTR, EVIDENCE_DRUG_ATTR, REVIEW_ATTR } from "./noteMarks";
import type { DrugRun } from "./types";
import { savedLang, saveLang, strings, type UiLang } from "./uiLang";

const DEBOUNCE_MS = 300;
const DRAFT_KEY = "dot-agents-dictation.draft";

/* ------------------------------------------------------------------ */
/* Dictation config                                                   */
/* ------------------------------------------------------------------ */

/**
 * /transcribe config: interim results for the live preview, spoken
 * punctuation so "dot dosage" can produce the trigger, and keyterms that
 * bias recognition toward every registered trigger.
 */
function buildDictationConfig(primaryLanguage: string, agents: DotAgent[]) {
  return {
    primaryLanguage,
    interimResults: true,
    spokenPunctuation: true,
    keyterms: { terms: agents.map((a) => ({ term: a.trigger })) },
  } as unknown as Corti.TranscribeConfig;
}

/* ------------------------------------------------------------------ */
/* Drug highlights in the note                                        */
/* ------------------------------------------------------------------ */

const REVIEW_DOSE_ATTR = "data-dosage-dose";

/** Highlight class for a drug name under review, by lookup and review state. */
function reviewSpanClass(
  drugRun: DrugRun | undefined,
  review: DosageReviewState | undefined,
  open: boolean,
): string {
  const base = "cursor-pointer rounded-[4px] px-0.5 transition-colors";
  const ring = open ? "ring-1 ring-foreground/40" : "";
  if (review === "confirmed" || review === "editing") {
    return cn(base, ring, "font-medium text-success hover:bg-corti-lime/10");
  }
  if (!drugRun || drugRun.status === "running" || drugRun.status === "pending") {
    return cn(base, ring, "underline decoration-corti-lime decoration-dotted underline-offset-4");
  }
  if (drugRun.result) {
    return cn(base, ring, "bg-corti-lime/25 font-medium hover:bg-corti-lime/40");
  }
  return cn(
    base,
    ring,
    "underline decoration-variant-warning-text decoration-wavy underline-offset-4",
  );
}

/** The next drug still awaiting review after `from`, wrapping around. */
function nextPending(
  order: number[],
  from: number,
  review: Record<number, DosageReviewState>,
): number | null {
  const pos = order.indexOf(from);
  const rotated = pos < 0 ? order : [...order.slice(pos + 1), ...order.slice(0, pos)];
  return rotated.find((i) => review[i] === "pending") ?? null;
}

function readDraft(): string {
  try {
    return localStorage.getItem(DRAFT_KEY) ?? "";
  } catch {
    return "";
  }
}

function writeDraft(text: string) {
  try {
    localStorage.setItem(DRAFT_KEY, text);
  } catch {
    // Storage unavailable: the draft just won't survive a reload.
  }
}

/* ------------------------------------------------------------------ */
/* Component                                                          */
/* ------------------------------------------------------------------ */

export function DotAgentsDictation() {
  const { authConfig, clientId, tenantName, sdkEnvironment, isReady } = useCortiAccessToken();
  const { language, onLanguagesChanged } = useDictationLanguage();
  const posos = usePososStatus();
  const pososReady = !!posos.status?.configured;

  // The applet's UI language (see uiLang.ts): everything the clinician sees
  // in full screen follows it, including the dose text Confirm writes into
  // the note. Doses already in the note keep the language they were
  // confirmed in; the switch applies from the next Confirm on.
  const [lang, setLang] = useState<UiLang>(savedLang);
  const s = strings(lang);
  const chooseLang = useCallback((next: UiLang) => {
    setLang(next);
    saveLang(next);
  }, []);

  const editorRef = useRef<HTMLDivElement>(null);
  const adapterRef = useRef<EditorAdapter | null>(null);
  const dosageRun = useDosageRun();

  const [interim, setInterim] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [, setDictationEl] = useState<InstanceType<typeof CortiDictation> | null>(null);
  const [phraseFlash, setPhraseFlash] = useState<string | null>(null);
  const [runningAgent, setRunningAgent] = useState<DotAgent | null>(null);

  // Review state per drug index of the current run, and whose pop-up is open.
  const [review, setReview] = useState<Record<number, DosageReviewState>>({});
  const [openDrug, setOpenDrug] = useState<number | null>(null);
  const highlightedRunRef = useRef<string | null>(null);
  /** The confirmed choice per drug being re-edited, restored on cancel. */
  const editSnapshotsRef = useRef<Map<number, DrugChoice>>(new Map());

  const detectTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const flashTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Set while the app itself rewrites the editor, so it doesn't re-detect. */
  const suppressingRef = useRef(false);
  const busyRef = useRef(false);

  /**
   * A latch, deliberately not `isReady` itself: every token mint (including
   * the one <corti-dictation> requests when recording starts) briefly sets
   * the auth status to "authenticating", so `isReady` flickers to false.
   * Rendering the mic on `isReady` would unmount it mid-start and drop the
   * socket. Only the first token gates the mount; afterwards the component
   * keeps itself supplied through `refreshAccessToken`.
   */
  const [tokenSeen, setTokenSeen] = useState(false);
  useEffect(() => {
    if (isReady) {
      setTokenSeen(true);
    }
  }, [isReady]);

  // One Corti client per token; agent calls go through the local REST proxy.
  const client = useMemo(() => {
    if (!tokenSeen) {
      return null;
    }
    return new CortiClient({
      environment: sdkEnvironment,
      auth: authConfig,
      analytics: EXAMPLES_ANALYTICS,
    });
  }, [sdkEnvironment, authConfig, tokenSeen]);

  const identity = identityNamespace(clientId, tenantName);
  const runAgent = useMemo(
    () => (client ? createAgentRunner(client, identity) : null),
    [client, identity],
  );

  // Create the helper agents up front so the first dot-phrase is fast.
  useEffect(() => {
    if (client) {
      prewarmAgents(
        client,
        identity,
        DOT_AGENTS.flatMap((a) => a.agents),
      );
    }
  }, [client, identity]);

  // The editor is always mounted: bind the adapter and restore the draft once.
  useEffect(() => {
    const el = editorRef.current;
    if (!el) {
      return;
    }
    const adapter = createContentEditableAdapter(el);
    adapterRef.current = adapter;
    const saved = readDraft();
    if (saved) {
      adapter.setPlainText?.(saved);
    }
  }, []);

  const syncDraft = useCallback(() => {
    writeDraft(adapterRef.current?.getPlainText?.() ?? "");
  }, []);

  const dictationConfig = useMemo(() => buildDictationConfig(language, DOT_AGENTS), [language]);

  /* ---------------------------- Review flow --------------------------- */

  const reviewSpan = useCallback(
    (index: number) =>
      editorRef.current?.querySelector<HTMLElement>(`[${REVIEW_ATTR}="${index}"]`) ?? null,
    [],
  );

  /** Drug indices still highlighted in the note, in document order. */
  const reviewOrder = useCallback(
    (): number[] =>
      Array.from(editorRef.current?.querySelectorAll<HTMLElement>(`[${REVIEW_ATTR}]`) ?? []).map(
        (el) => Number(el.getAttribute(REVIEW_ATTR)),
      ),
    [],
  );

  // As soon as extraction lists the drugs, highlight each one in the note.
  // Only the highlight is written; doses go in on confirm.
  useEffect(() => {
    if (!dosageRun || dosageRun.drugs.length === 0) {
      return;
    }
    if (highlightedRunRef.current === dosageRun.id) {
      return;
    }
    highlightedRunRef.current = dosageRun.id;
    const target = adapterRef.current;
    if (!target) {
      return;
    }
    const reviewable = dosageRun.drugs
      .map((d, index) => ({ index, name: d.drug.drug, status: d.status }))
      .filter((d) => d.status !== "skipped");
    if (reviewable.length === 0) {
      return;
    }
    const text = target.getPlainText?.() ?? target.getText();
    const { html, found } = buildMarkedNoteHtml(text, reviewable, dosageRun.evidence);
    if (found.length > 0) {
      suppressingRef.current = true;
      target.setHTML?.(html);
      suppressingRef.current = false;
      syncDraft();
    }
    setReview(Object.fromEntries(found.map((i) => [i, "pending"])));
    editSnapshotsRef.current.clear();
    const missing = reviewable.filter((d) => !found.includes(d.index));
    if (missing.length > 0) {
      toast.warning(s.toastDrugNotFound.replace("{names}", missing.map((d) => d.name).join(", ")));
    }
  }, [dosageRun, syncDraft, s]);

  // Keep highlight styling in step with lookup and review state. Only
  // className changes, so the note's text is untouched.
  useEffect(() => {
    const el = editorRef.current;
    if (!el || !dosageRun) {
      return;
    }
    for (const span of el.querySelectorAll<HTMLElement>(`[${REVIEW_ATTR}]`)) {
      const i = Number(span.getAttribute(REVIEW_ATTR));
      span.className = reviewSpanClass(dosageRun.drugs[i], review[i], openDrug === i);
    }
  }, [dosageRun, review, openDrug]);

  /** Clinician confirmed: write the dose into the note after the drug name. */
  const confirmDose = useCallback(
    (index: number) => {
      const result = dosageRun?.drugs[index]?.result;
      const span = reviewSpan(index);
      if (!result || !span) {
        return;
      }
      const dosage = result.dosage[lang];
      const order = reviewOrder();
      const existing = editorRef.current?.querySelector(`[${REVIEW_DOSE_ATTR}="${index}"]`);
      if (existing) {
        // Re-confirming after Edit: replace the dose already in the note.
        existing.textContent = dosage;
      } else {
        // Plain note text: no class of its own, so the dose inherits the
        // editor's font, size, and color like the rest of the note. Only
        // the attribute marks it for Edit/Remove.
        const dose = document.createElement("span");
        dose.setAttribute(REVIEW_DOSE_ATTR, String(index));
        dose.textContent = dosage;
        span.after(" ", dose);
      }
      editSnapshotsRef.current.delete(index);
      syncDraft();
      const next = { ...review, [index]: "confirmed" as const };
      setReview(next);
      setOpenDrug(nextPending(order, index, next));
    },
    [dosageRun, review, reviewSpan, reviewOrder, syncDraft, lang],
  );

  /** Clinician dismissed: drop the highlight, leave the note as it was. */
  const dismissDose = useCallback(
    (index: number) => {
      const span = reviewSpan(index);
      const order = reviewOrder();
      // Drop the drug's highlight and its indication underline; keep the text.
      const marks = [
        span,
        ...(editorRef.current?.querySelectorAll(`[${EVIDENCE_DRUG_ATTR}="${index}"]`) ?? []),
      ];
      for (const el of marks) {
        el?.replaceWith(document.createTextNode(el.textContent ?? ""));
      }
      const next = { ...review };
      delete next[index];
      setReview(next);
      setOpenDrug(nextPending(order, index, next));
    },
    [review, reviewSpan, reviewOrder],
  );

  /** Take a confirmed dose back out of the note; the drug is pending again. */
  const removeDose = useCallback(
    (index: number) => {
      const dose = editorRef.current?.querySelector(`[${REVIEW_DOSE_ATTR}="${index}"]`);
      if (dose) {
        const prev = dose.previousSibling;
        if (prev?.nodeType === Node.TEXT_NODE && prev.textContent === " ") {
          prev.remove();
        }
        dose.remove();
      }
      syncDraft();
      setReview((r) => ({ ...r, [index]: "pending" }));
    },
    [syncDraft],
  );

  /** Re-open a confirmed dose for editing; the note keeps the old dose. */
  const editDose = useCallback(
    (index: number) => {
      const drugRun = dosageRun?.drugs[index];
      if (!drugRun) {
        return;
      }
      editSnapshotsRef.current.set(index, snapshotChoice(drugRun));
      setReview((r) => ({ ...r, [index]: "editing" }));
    },
    [dosageRun],
  );

  /** Leave edit mode: put the confirmed choice back, note untouched. */
  const cancelEdit = useCallback((index: number) => {
    const snapshot = editSnapshotsRef.current.get(index);
    if (snapshot) {
      restoreChoice(index, snapshot);
    }
    editSnapshotsRef.current.delete(index);
    setReview((r) => (r[index] === "editing" ? { ...r, [index]: "confirmed" } : r));
  }, []);

  /** Open a drug's pop-up (or close with null). Leaving an edit cancels it. */
  const openReview = useCallback(
    (index: number | null) => {
      if (openDrug != null && openDrug !== index && review[openDrug] === "editing") {
        cancelEdit(openDrug);
      }
      setOpenDrug(index);
    },
    [openDrug, review, cancelEdit],
  );

  // Hovering an underline shows its label at once (a native `title` waits ~1 s).
  const [hoveredMark, setHoveredMark] = useState<HTMLElement | null>(null);

  // Clicking a highlighted drug opens its review card. Bound natively (like
  // the input listener below) through a ref, so it always sees fresh state.
  const openReviewRef = useRef(openReview);
  openReviewRef.current = openReview;
  useEffect(() => {
    const el = editorRef.current;
    if (!el) {
      return;
    }
    const onClick = (e: MouseEvent) => {
      const span = (e.target as HTMLElement).closest<HTMLElement>(`[${REVIEW_ATTR}]`);
      if (span) {
        openReviewRef.current(Number(span.getAttribute(REVIEW_ATTR)));
      }
    };
    const onOver = (e: MouseEvent) => {
      setHoveredMark((e.target as HTMLElement).closest<HTMLElement>(`[${EVIDENCE_ATTR}]`));
    };
    const onLeave = () => setHoveredMark(null);
    el.addEventListener("click", onClick);
    el.addEventListener("mouseover", onOver);
    el.addEventListener("mouseleave", onLeave);
    return () => {
      el.removeEventListener("click", onClick);
      el.removeEventListener("mouseover", onOver);
      el.removeEventListener("mouseleave", onLeave);
    };
  }, []);

  /* -------------------------- Dot-phrase flow ------------------------- */

  const checkForDotPhrase = useCallback(() => {
    if (suppressingRef.current) {
      return;
    }
    const target = adapterRef.current;
    if (!target) {
      return;
    }
    const text = target.getPlainText?.() ?? target.getText();
    const match = detectDotPhrase(text, DOT_AGENTS);
    if (!match || busyRef.current) {
      return;
    }
    const agent = match.phrase;

    // A run needs the app connected and the agent's external services ready:
    // check before touching the note, so the trigger survives and can be
    // fired again once the missing piece is in place.
    if (!runAgent) {
      toast.error(s.toastAuthFirst);
      return;
    }
    if (agent.requires.includes("posos") && !pososReady) {
      toast.error(s.toastPososMissing);
      return;
    }

    // Flash the recognized trigger, then remove it from the note.
    setPhraseFlash(agent.trigger);
    if (flashTimer.current) {
      clearTimeout(flashTimer.current);
    }
    flashTimer.current = setTimeout(() => setPhraseFlash(null), 1500);
    suppressingRef.current = true;
    target.setPlainText?.(stripDotPhrase(text, match));
    suppressingRef.current = false;
    syncDraft();
    setInterim("");

    setReview({});
    setOpenDrug(null);
    busyRef.current = true;
    setRunningAgent(agent);
    void agent
      .run(match.context || s.noClinicalContext, runAgent, lang)
      .then((outcome) => {
        if (!outcome.ok) {
          toast.error(outcome.message ?? s.toastAgentFailed.replace("{title}", agent.title));
        } else if (outcome.message) {
          toast.info(outcome.message);
        }
      })
      .catch((e) =>
        toast.error(
          e instanceof Error ? e.message : s.toastAgentFailed.replace("{title}", agent.title),
        ),
      )
      .finally(() => {
        busyRef.current = false;
        setRunningAgent(null);
      });
  }, [runAgent, pososReady, syncDraft, lang, s]);

  // Clear a pending flash timer on unmount.
  useEffect(
    () => () => {
      if (flashTimer.current) {
        clearTimeout(flashTimer.current);
      }
    },
    [],
  );

  const scheduleDetection = useCallback(() => {
    if (detectTimer.current) {
      clearTimeout(detectTimer.current);
    }
    detectTimer.current = setTimeout(() => {
      detectTimer.current = null;
      checkForDotPhrase();
    }, DEBOUNCE_MS);
  }, [checkForDotPhrase]);

  const handleTranscript = useCallback(
    (e: CustomEvent<TranscriptEventDetail>) => {
      setError(null);
      const batch = normalizeTranscriptMessageData(e.detail?.data);
      if (batch.kind === "ignore") {
        return;
      }
      if (batch.kind === "interim") {
        setInterim(normalizeDotPhrases(batch.text, DOT_AGENTS));
        return;
      }
      setInterim("");
      const target = adapterRef.current;
      if (!target) {
        return;
      }
      for (const item of batch.items) {
        target.insert(item.text, { primaryLanguage: language });
      }
      // "dot dosage" may arrive as ". Dosage": collapse it to the trigger.
      const text = target.getPlainText?.() ?? "";
      const normalized = normalizeDotPhrases(text, DOT_AGENTS);
      if (normalized !== text) {
        suppressingRef.current = true;
        target.setPlainText?.(normalized);
        suppressingRef.current = false;
      }
      syncDraft();
      scheduleDetection();
    },
    [language, scheduleDetection, syncDraft],
  );

  // Typed input: persist the draft and check for a trigger.
  useEffect(() => {
    const el = editorRef.current;
    if (!el) {
      return;
    }
    const onInput = () => {
      if (suppressingRef.current) {
        return;
      }
      syncDraft();
      scheduleDetection();
    };
    el.addEventListener("input", onInput);
    return () => {
      el.removeEventListener("input", onInput);
      if (detectTimer.current) {
        clearTimeout(detectTimer.current);
      }
    };
  }, [scheduleDetection, syncDraft]);

  const clearEditor = useCallback(() => {
    adapterRef.current?.setPlainText?.("");
    writeDraft("");
    setInterim("");
    clearDosageRun();
    setReview({});
    setOpenDrug(null);
  }, []);

  /** Copy the note's plain text to the clipboard, doses included. */
  const copyNote = useCallback(() => {
    const text = adapterRef.current?.getPlainText?.() ?? "";
    void navigator.clipboard
      .writeText(text)
      .then(() => toast.success(s.toastCopied))
      .catch(() => toast.error(s.toastCopyFailed));
  }, [s]);

  const statusLabel = useMemo(() => {
    if (!runningAgent) {
      return undefined;
    }
    if (!dosageRun || dosageRun.extraction.status === "running") {
      return s.extractingStatus;
    }
    const running = dosageRun.drugs.filter((d) => d.status === "running");
    if (running.length === 0) {
      return s.finishingStatus;
    }
    return s.lookingUpStatus.replace("{drugs}", running.map((d) => d.drug.drug).join(", "));
  }, [runningAgent, dosageRun, s]);

  /* ------------------------------ Render ------------------------------ */

  const openSpan = dosageRun && openDrug != null ? reviewSpan(openDrug) : null;
  const openRun = openSpan ? dosageRun.drugs[openDrug] : undefined;

  return (
    <div className="flex h-full bg-background">
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Capture bar */}
        <header className="flex h-16 shrink-0 items-center justify-between gap-3 border-b border-border px-5">
          <div className="flex items-center gap-3">
            {tokenSeen ? (
              <CortiDictationComponent
                ref={setDictationEl}
                authConfig={authConfig}
                dictationConfig={dictationConfig}
                settingsEnabled={["device", "language", "keybinding"]}
                onTranscript={handleTranscript}
                onLanguagesChanged={onLanguagesChanged}
                onError={(e: CustomEvent) => setError(e.detail?.message ?? s.unknownError)}
              />
            ) : (
              <span className="inline-flex items-center gap-2 text-[12px] text-muted-foreground">
                <KeyRound className="h-3.5 w-3.5" />
                {s.notAuthenticated}
              </span>
            )}
          </div>

          <div className="flex items-center gap-2">
            {phraseFlash && (
              <span className="inline-flex items-center gap-1.5 rounded-[4px] bg-corti-lime/25 px-2 py-0.5 font-mono text-[11px] font-semibold text-foreground">
                <Check className="h-3 w-3 text-success" />
                {phraseFlash}
              </span>
            )}
            {statusLabel && (
              <span className="inline-flex items-center gap-1.5 text-[12px] text-muted-foreground">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                {statusLabel}
              </span>
            )}
            <Button type="button" variant="ghost" size="sm" onClick={copyNote}>
              <Copy className="h-3.5 w-3.5" />
              {s.copyNote}
            </Button>
            <Button type="button" variant="ghost" size="sm" onClick={clearEditor}>
              <Trash2 className="h-3.5 w-3.5" />
              {s.clear}
            </Button>
            {/* Language setting (uiLang.ts): the applet's UI in full screen,
                and the dose text Confirm writes into the note. */}
            <Popover>
              <PopoverTrigger asChild>
                <Button type="button" variant="ghost" size="sm" aria-label={s.settings}>
                  <Settings2 className="h-3.5 w-3.5" />
                  {s.language}
                </Button>
              </PopoverTrigger>
              <PopoverContent align="end" className="w-64 p-3">
                <p className="text-[11px] font-semibold uppercase tracking-[0.06em] text-foreground/60">
                  {s.language}
                </p>
                <p className="mt-1 text-xs text-muted-foreground">{s.languageHint}</p>
                <div className="mt-2 flex flex-col gap-1">
                  {(["en", "fr"] as const).map((l) => (
                    <button
                      key={l}
                      type="button"
                      onClick={() => chooseLang(l)}
                      className={cn(
                        "flex items-center justify-between rounded-[5px] border px-2 py-1.5 text-xs",
                        lang === l
                          ? "border-foreground/30 bg-muted font-medium text-foreground"
                          : "border-border text-foreground hover:bg-muted/60",
                      )}
                    >
                      <span>{l === "fr" ? "Français" : "English"}</span>
                      {lang === l && <Check className="h-3 w-3 text-success" />}
                    </button>
                  ))}
                </div>
              </PopoverContent>
            </Popover>
          </div>
        </header>

        {/* Progress */}
        <div className="h-0.5 w-full shrink-0 overflow-hidden">
          {runningAgent && <div className="h-full w-full animate-pulse bg-corti-lime" />}
        </div>

        <div className="flex flex-1 flex-col items-center overflow-y-auto px-6 py-6">
          <div className="flex w-full max-w-3xl flex-col gap-3">
            {!tokenSeen && (
              <Callout tone="info" icon={KeyRound} title={s.authenticateTitle}>
                {s.authenticateBody}{" "}
                <Link to="/" className="underline">
                  {s.authenticateLink}
                </Link>
                .
              </Callout>
            )}
            {posos.status && !pososReady && (
              <Callout tone="warning" icon={AlertTriangle} title={s.pososCalloutTitle}>
                <code className="font-mono">.dosage</code> {s.pososCalloutLead}{" "}
                <Link to="/" className="underline">
                  {s.pososCalloutLink}
                </Link>
                , {s.pososCalloutSet} <code className="font-mono">POSOS_*</code>{" "}
                {s.pososCalloutInFile} <code className="font-mono">.env</code>.
              </Callout>
            )}
            {error && (
              <Callout tone="error" icon={AlertTriangle}>
                <span>{error}</span>{" "}
                <button type="button" onClick={() => setError(null)} className="underline">
                  {s.dismissError}
                </button>
              </Callout>
            )}
            <div
              ref={editorRef}
              contentEditable
              suppressContentEditableWarning
              data-testid="dot-agents-editor"
              className={cn(
                "min-h-[60dvh] w-full rounded-md border border-border bg-background px-5 py-4 text-[15px] leading-relaxed text-foreground outline-none transition-colors focus:border-foreground/30",
              )}
            />
            {interim && <p className="px-5 text-[13px] italic text-muted-foreground">{interim}</p>}
          </div>
        </div>

        {/* Command hint */}
        <footer className="flex shrink-0 flex-wrap items-center justify-center gap-3 border-t border-border px-4 py-2">
          <Mic className="h-3.5 w-3.5 text-muted-foreground" />
          <span className="text-[11px] font-semibold uppercase tracking-[0.06em] text-foreground/60">
            Dot-agents
          </span>
          {DOT_AGENTS.map((a) => (
            // The description only shows on hover (or keyboard focus) of the trigger.
            <Tooltip key={a.id} delayDuration={0}>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  className="cursor-help rounded-[4px] border border-border bg-muted px-1.5 py-px font-mono text-[11px] font-medium text-foreground"
                >
                  {a.trigger}
                </button>
              </TooltipTrigger>
              <TooltipContent side="top" className="text-[12px]">
                {a.description}
              </TooltipContent>
            </Tooltip>
          ))}
        </footer>
      </div>

      {hoveredMark?.isConnected && hoveredMark.dataset.label && (
        <Popover open>
          <PopoverAnchor virtualRef={{ current: hoveredMark }} />
          <PopoverContent
            side="top"
            sideOffset={4}
            onOpenAutoFocus={(e) => e.preventDefault()}
            onCloseAutoFocus={(e) => e.preventDefault()}
            className="pointer-events-none w-auto px-2.5 py-1 text-[12px]"
          >
            {hoveredMark.dataset.label}
          </PopoverContent>
        </Popover>
      )}

      {/* Review pop-up: anchored under the highlighted drug name, rendered in a
          portal outside the contentEditable so none of it leaks into the note. */}
      {openSpan && openRun && (
        <Popover
          open
          onOpenChange={(open) => {
            if (!open) {
              openReview(null);
            }
          }}
        >
          <PopoverAnchor virtualRef={{ current: openSpan }} />
          <PopoverContent
            side="bottom"
            align="start"
            sideOffset={6}
            collisionPadding={12}
            onOpenAutoFocus={(e) => e.preventDefault()}
            onCloseAutoFocus={(e) => e.preventDefault()}
            onInteractOutside={(e) => {
              // Clicking another highlighted drug switches the pop-up instead.
              const t = e.target as HTMLElement | null;
              if (t?.closest?.(`[${REVIEW_ATTR}]`)) {
                e.preventDefault();
              }
            }}
            className="max-h-[min(70dvh,var(--radix-popover-content-available-height))] w-max min-w-80 max-w-[calc(100vw-1.5rem)] overflow-y-auto rounded-md border-border p-3.5 shadow-sm"
          >
            <DosageReviewCard
              key={`${dosageRun.id}-${openDrug}`}
              run={dosageRun}
              index={openDrug}
              review={review[openDrug] ?? "pending"}
              conditions={selectableConditions(openRun)}
              dosages={selectableDosages(openRun)}
              lang={lang}
              onChooseIndication={(c) => chooseIndication(openDrug, c, runAgent)}
              onChooseDosage={(d) => chooseDosage(openDrug, d)}
              onChooseAmount={(n) => chooseDoseAmount(openDrug, n)}
              onConfirm={() => confirmDose(openDrug)}
              onDismiss={() => dismissDose(openDrug)}
              onRemove={() => removeDose(openDrug)}
              onEdit={() => editDose(openDrug)}
              onCancelEdit={() => cancelEdit(openDrug)}
            />
          </PopoverContent>
        </Popover>
      )}
    </div>
  );
}
