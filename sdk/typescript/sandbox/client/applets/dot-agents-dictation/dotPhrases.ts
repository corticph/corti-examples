/**
 * Dot-phrase detection for dot-agents.
 *
 * A dot-phrase is a trigger like `.dosage` typed or dictated into the note.
 * When one appears, the text before it becomes the agent's context and the
 * trigger itself is removed from the note. Pure string helpers: no React, no
 * network, so every dot-agent shares the same tested behavior.
 */

/** The part of a dot-agent definition that detection needs. */
export interface DotPhrase {
  /** Canonical trigger, a dot followed by one word, e.g. ".dosage". */
  trigger: string;
}

export interface DotPhraseMatch<T extends DotPhrase = DotPhrase> {
  phrase: T;
  /** Index of the trigger's dot in the text. */
  offset: number;
  /** Note text before the trigger, trimmed: the agent's input. */
  context: string;
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The trigger's word without the leading dot ("dosage" for ".dosage"). */
function triggerWord(trigger: string): string {
  return trigger.replace(/^\./, "");
}

/**
 * Find the last dot-phrase in `text`. A trigger counts only at the start of
 * the text or after whitespace, and only as a whole word, so "e.g.dosage" or
 * ".dosages" do not fire.
 */
export function detectDotPhrase<T extends DotPhrase>(
  text: string,
  phrases: readonly T[],
): DotPhraseMatch<T> | null {
  let best: DotPhraseMatch<T> | null = null;
  for (const phrase of phrases) {
    const re = new RegExp(`(?:^|\\s)(${escapeRegex(phrase.trigger)})(?![\\w-])`, "gi");
    for (let m = re.exec(text); m !== null; m = re.exec(text)) {
      const offset = m.index + (m[0].length - m[1].length);
      if (!best || offset > best.offset) {
        best = { phrase, offset, context: text.slice(0, offset).trim() };
      }
    }
  }
  return best;
}

/** Remove the matched trigger from the text, keeping whatever came after it. */
export function stripDotPhrase(text: string, match: DotPhraseMatch): string {
  const before = text.slice(0, match.offset).trimEnd();
  const after = text.slice(match.offset + match.phrase.trigger.length).trim();
  return after ? `${before} ${after}` : before;
}

/**
 * Collapse a spoken dot-phrase at the end of the text into its canonical
 * form. With spoken punctuation, saying "dot dosage" can come back as
 * ". Dosage" or " . Dosage"; this rewrites it to " .dosage" so detection and
 * stripping see the real trigger.
 */
export function normalizeDotPhrases(text: string, phrases: readonly DotPhrase[]): string {
  for (const { trigger } of phrases) {
    const re = new RegExp(`(\\S)?\\.\\s*(${escapeRegex(triggerWord(trigger))})\\s*$`, "i");
    const m = re.exec(text);
    if (!m) {
      continue;
    }
    const prev = m[1];
    return prev
      ? `${text.slice(0, m.index)}${prev} ${trigger}`
      : `${text.slice(0, m.index)}${trigger}`;
  }
  return text;
}
