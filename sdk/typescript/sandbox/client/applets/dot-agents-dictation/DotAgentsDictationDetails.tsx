/**
 * Details panel for the Dot-agents with dictation applet: what each part of
 * the dot-agent flow does, then one section per dot-agent.
 */
interface Note {
  label: string;
  detail: string;
}

const GENERAL: Note[] = [
  {
    label: "Dot-phrases",
    detail:
      'A dot-phrase is a trigger such as .dosage, typed or dictated at the end of the note. Spoken punctuation turns "dot dosage" into the trigger, and keyterms bias /transcribe toward every registered trigger. When one is detected the trigger is removed and the note text before it becomes the agent\'s input.',
  },
  {
    label: "Corti agents",
    detail:
      "Each dot-agent brings its own tool-less Corti agents. They read the note and return JSON: the items to act on and the exact words in the note each is based on, which are underlined. Agents are created ahead of time so the first trigger is fast.",
  },
  {
    label: "External sources",
    detail:
      "The dot-agent's own code queries reference data for each extracted item, in parallel. The browser calls the local server, which holds the credentials and only allows the read-only calls the agent uses.",
  },
  {
    label: "Review and trace",
    detail:
      "Each result is highlighted in the note and opens a review card. Nothing enters the note until the clinician confirms. The Trace view lists every step (agents, source calls, rules) with timings and raw responses.",
  },
  {
    label: "Credentials",
    detail:
      "Corti credentials work as everywhere in the sandbox. Credentials for an external source come from environment variables in .env or the home page Authentication card, and stay on the local server.",
  },
];

const DOSAGE: Note[] = [
  {
    label: "Purpose",
    detail:
      "Adds guideline doses from the POSOS drug database (French) to the drugs in the note's plan section.",
  },
  {
    label: "Extraction agent",
    detail:
      "Returns each plan drug with English and French ingredient names, the indication, and any dose already written next to it (those drugs are skipped), plus the patient factors the dose depends on, only when the note states them.",
  },
  {
    label: "POSOS lookups",
    detail:
      "Per drug, in parallel: search_drugs finds the ingredient and then a clinical drug (MV code), and get_drug_monograph fetches its monograph, through /api/posos/tools/:name.",
  },
  {
    label: "Indication matching",
    detail:
      "Text match against the monograph's conditions first. Only when that is inconclusive does a second tool-less agent pick a condition by number, and it is told to answer null rather than guess: a missing dose is safer than a dose for the wrong indication.",
  },
  {
    label: "Dose selection",
    detail:
      "By rules, not by an LLM: the adult starting or standard dose, or a patient-specific dose when the note states everything it is for (a CrCl, eGFR, or creatinine in a renal range; dialysis; anuria; heart failure; hepatic impairment with a matching severity; a weight band). Elderly doses, doses for other conditions, and entries combining several criteria are only flagged, never applied. The review card lets the clinician change the indication, the dosage entry, or the exact amount within a range.",
  },
  {
    label: "POSOS credentials",
    detail:
      "Client ID, secret, and optionally token URL, MCP URL, and scope come from POSOS_* variables in .env or the POSOS section of the home page Authentication card. The secret and tokens stay on the local server.",
  },
];

function NoteList({ notes }: { notes: Note[] }) {
  return (
    <dl className="flex flex-col gap-2">
      {notes.map((note) => (
        <div key={note.label} className="flex flex-col gap-0.5">
          <dt className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            {note.label}
          </dt>
          <dd className="text-sm text-foreground">{note.detail}</dd>
        </div>
      ))}
    </dl>
  );
}

export function DotAgentsDictationDetails() {
  return (
    <div className="flex flex-col gap-4">
      <NoteList notes={GENERAL} />
      <section className="flex flex-col gap-2">
        <h3 className="text-sm font-semibold text-foreground">Dot-agent: .dosage</h3>
        <NoteList notes={DOSAGE} />
      </section>
    </div>
  );
}
