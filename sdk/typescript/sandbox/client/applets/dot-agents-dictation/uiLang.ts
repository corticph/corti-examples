/**
 * The fullscreen applet's UI language: English or French. Everything the
 * clinician sees inside the applet — the capture bar, the review card, the
 * toasts, and the dose text Confirm writes into the note — follows it.
 * The app docs, the home page, the "Dot-agents" footer and the step titles
 * in the trace stay English, and POSOS's own words stay POSOS's words (see
 * pososLookup.ts); only this applet's chrome translates.
 *
 * Clinical strings (dose wording, routes, check hints, evidence labels) are
 * produced by the pure helpers that own them, each taking the language as an
 * argument; this module holds the chrome the components render directly.
 * The saved language persists between sessions (configStore, "ui-lang").
 */
import { createLocalConfigStore } from "../_shared/configStore";

export type UiLang = "en" | "fr";

const store = createLocalConfigStore("dot-agents-dictation");
const LANG_KEY = "ui-lang";

export function savedLang(): UiLang {
  return store.get<UiLang>(LANG_KEY, "en");
}

export function saveLang(lang: UiLang) {
  store.set(LANG_KEY, lang);
}

export interface AppletStrings {
  /* Header */
  settings: string;
  language: string;
  languageHint: string;
  clear: string;
  copyNote: string;
  notAuthenticated: string;
  extractingStatus: string;
  lookingUpStatus: string;
  finishingStatus: string;

  /* Callouts and toasts */
  authenticateTitle: string;
  authenticateBody: string;
  authenticateLink: string;
  pososCalloutTitle: string;
  pososCalloutLead: string;
  pososCalloutLink: string;
  pososCalloutSet: string;
  pososCalloutInFile: string;
  dismissError: string;
  unknownError: string;
  toastAuthFirst: string;
  toastPososMissing: string;
  toastDrugNotFound: string;
  toastCopied: string;
  toastCopyFailed: string;
  toastAgentFailed: string;
  toastNoDrugsInPlan: string;
  toastDosageLookupFailed: string;
  noClinicalContext: string;

  /* Review card */
  addedToNote: string;
  indication: string;
  chooseIndication: string;
  chooseDose: string;
  indicationAria: string;
  unspecified: string;
  dose: string;
  dosageAria: string;
  colDose: string;
  colRoute: string;
  colNature: string;
  colPatient: string;
  colConditions: string;
  rowRuledOut: string;
  agentPick: string;
  agentMissing: string;
  readingNote: string;
  pososBusy: string;
  waiting: string;
  noDoseFound: string;
  interval: string;
  adjusted: string;
  check: string;
  final: string;
  edit: string;
  removeFromNote: string;
  confirm: string;
  dismissCard: string;
  cancel: string;
  trace: string;
  noteSent: string;
  exactDoseAria: string;
  doseMustBe: string;
}

const EN: AppletStrings = {
  settings: "Settings",
  language: "Language",
  languageHint: "The interface of this applet, and the dose text added to the note.",
  clear: "Clear",
  copyNote: "Copy note",
  notAuthenticated: "Not authenticated",
  extractingStatus: "Extracting drugs and indications…",
  lookingUpStatus: "Looking up {drugs} in POSOS…",
  finishingStatus: "Finishing…",

  authenticateTitle: "Authenticate with Corti",
  authenticateBody: "Dictation and the dot-agents need a Corti session.",
  authenticateLink: "Authenticate on the home page",
  pososCalloutTitle: "POSOS is not configured",
  pososCalloutLead:
    "looks doses up in POSOS. Add your POSOS credentials under Authentication on the",
  pososCalloutLink: "home page",
  pososCalloutSet: "or set",
  pososCalloutInFile: "in",
  dismissError: "Dismiss",
  unknownError: "Unknown error",
  toastAuthFirst: "Authenticate with Corti first",
  toastPososMissing: "POSOS is not configured. Add POSOS credentials on the home page.",
  toastDrugNotFound: "Couldn't find {names} in the note",
  toastCopied: "Note copied to the clipboard",
  toastCopyFailed: "Couldn't copy the note",
  toastAgentFailed: "{title} failed",
  toastNoDrugsInPlan: "No drugs found in the plan",
  toastDosageLookupFailed: "Dosage lookup failed",
  noClinicalContext: "(No clinical context provided.)",

  addedToNote: "Added to note",
  indication: "Indication",
  chooseIndication: "Choose an indication…",
  chooseDose: "Choose a dosage…",
  indicationAria: "POSOS indication",
  unspecified: "unspecified",
  dose: "Dose",
  dosageAria: "POSOS dosage",
  colDose: "Dose",
  colRoute: "Route",
  colNature: "Nature",
  colPatient: "Patient",
  colConditions: "Conditions",
  rowRuledOut: "Ruled out by the note",
  agentPick: "Most probable dose (ranked by the dose agent)",
  agentMissing: "would change the answer",
  readingNote: "Reading the note",
  pososBusy: "Looking up in POSOS…",
  waiting: "Waiting",
  noDoseFound: "No dose found",
  interval: "Interval",
  adjusted: "Adjusted",
  check: "Check",
  final: "Final",
  edit: "Edit",
  removeFromNote: "Remove from note",
  confirm: "Confirm",
  dismissCard: "Dismiss",
  cancel: "Cancel",
  trace: "Trace",
  noteSent: "Note sent to the extraction agent",
  exactDoseAria: "Exact dose",
  doseMustBe: "Dose must be {low}–{high} {unit}",
};

const FR: AppletStrings = {
  settings: "Paramètres",
  language: "Langue",
  languageHint: "L'interface de cet applet, et le texte de posologie ajouté à la note.",
  clear: "Effacer",
  copyNote: "Copier la note",
  notAuthenticated: "Non authentifié",
  extractingStatus: "Extraction des médicaments et indications…",
  lookingUpStatus: "Recherche de {drugs} dans POSOS…",
  finishingStatus: "Finalisation…",

  authenticateTitle: "Authentifiez-vous auprès de Corti",
  authenticateBody: "La dictée et les dot-agents nécessitent une session Corti.",
  authenticateLink: "Authentifiez-vous sur la page d'accueil",
  pososCalloutTitle: "POSOS n'est pas configuré",
  pososCalloutLead:
    "recherche les posologies dans POSOS. Ajoutez vos identifiants POSOS sous Authentication sur la",
  pososCalloutLink: "page d'accueil",
  pososCalloutSet: "ou définissez",
  pososCalloutInFile: "dans le fichier",
  dismissError: "Fermer",
  unknownError: "Erreur inconnue",
  toastAuthFirst: "Authentifiez-vous d'abord auprès de Corti",
  toastPososMissing:
    "POSOS n'est pas configuré. Ajoutez les identifiants POSOS sur la page d'accueil.",
  toastDrugNotFound: "Impossible de trouver {names} dans la note",
  toastCopied: "Note copiée dans le presse-papiers",
  toastCopyFailed: "Impossible de copier la note",
  toastAgentFailed: "Échec de {title}",
  toastNoDrugsInPlan: "Aucun médicament trouvé dans le plan",
  toastDosageLookupFailed: "Échec de la recherche de posologie",
  noClinicalContext: "(Aucun contexte clinique fourni.)",

  addedToNote: "Ajouté à la note",
  indication: "Indication",
  chooseIndication: "Choisir une indication…",
  chooseDose: "Choisir une posologie…",
  indicationAria: "Indication POSOS",
  unspecified: "non précisée",
  dose: "Dose",
  dosageAria: "Posologie POSOS",
  colDose: "Dose",
  colRoute: "Voie",
  colNature: "Nature",
  colPatient: "Patient",
  colConditions: "Conditions",
  rowRuledOut: "Exclu par la note",
  agentPick: "Posologie la plus probable (estimée par l'agent)",
  agentMissing: "changerait la réponse",
  readingNote: "Lecture de la note",
  pososBusy: "Recherche dans POSOS…",
  waiting: "En attente",
  noDoseFound: "Aucune posologie trouvée",
  interval: "Intervalle",
  adjusted: "Ajustée",
  check: "Vérifier",
  final: "Texte final",
  edit: "Modifier",
  removeFromNote: "Retirer de la note",
  confirm: "Confirmer",
  dismissCard: "Ignorer",
  cancel: "Annuler",
  trace: "Trace",
  noteSent: "Note envoyée à l'agent d'extraction",
  exactDoseAria: "Dose exacte",
  doseMustBe: "La dose doit être comprise entre {low} et {high} {unit}",
};

/** The applet's UI strings for `lang` (English when omitted). */
export function strings(lang: UiLang = "en"): AppletStrings {
  return lang === "fr" ? FR : EN;
}
