/**
 * The dot-agent registry: every dot-phrase the dictation editor reacts to.
 *
 * A dot-agent is a trigger (`.dosage`), the helper agents it uses, and a
 * `run` function that receives the note text before the trigger. Detection,
 * spoken-trigger normalization, keyterm biasing, and trigger stripping are
 * shared (dotPhrases.ts), so adding a dot-agent means adding one entry here
 * plus whatever review UI its results need.
 */
import type { LucideIcon } from "lucide-react";
import { Pill } from "lucide-react";
import { EXTRACTION_AGENT, MATCH_AGENT, RANK_AGENT } from "./dosageAgents";
import { runDosagePipeline } from "./dosagePipeline";
import type { DotPhrase } from "./dotPhrases";
import type { AgentRunner, HelperAgentSpec } from "./helperAgents";
import { strings, type UiLang } from "./uiLang";

export interface DotAgentOutcome {
  ok: boolean;
  /** Short message for a toast (e.g. "No drugs found in the plan"). */
  message?: string;
}

export interface DotAgent extends DotPhrase {
  id: string;
  title: string;
  /** One line shown in the command hint and the docs. */
  description: string;
  icon: LucideIcon;
  /** Helper agents to create ahead of time, so the first trigger is fast. */
  agents: HelperAgentSpec[];
  /** External services the agent needs beyond Corti (checked before running). */
  requires: "posos"[];
  /** Run the agent on the note text before the trigger. `lang` is the
   *  applet's UI language (uiLang.ts), for anything the run shows the user. */
  run: (context: string, runAgent: AgentRunner, lang?: UiLang) => Promise<DotAgentOutcome>;
}

export const DOSAGE_AGENT: DotAgent = {
  id: "dosage",
  trigger: ".dosage",
  title: "Guideline dosage",
  description: "Add POSOS guideline dosages to the drugs in the plan section",
  icon: Pill,
  agents: [EXTRACTION_AGENT, MATCH_AGENT, RANK_AGENT],
  requires: ["posos"],
  async run(context, runAgent, lang = "en") {
    const s = strings(lang);
    const finished = await runDosagePipeline(context, runAgent, lang);
    if (finished.status === "failed") {
      return { ok: false, message: finished.error ?? s.toastDosageLookupFailed };
    }
    if (finished.drugs.length === 0) {
      return { ok: true, message: s.toastNoDrugsInPlan };
    }
    return { ok: true };
  },
};

export const DOT_AGENTS: DotAgent[] = [DOSAGE_AGENT];
