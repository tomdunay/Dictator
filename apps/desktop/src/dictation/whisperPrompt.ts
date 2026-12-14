/**
 * Builds the word list that primes speech recognition: the user's custom words and names already
 * used in the document. Whisper spells names it has seen in this "prompt" far more reliably
 * (tested: 5 of 6 unusual names fixed). Recently typed sentences are deliberately left out:
 * Whisper tended to copy them into new transcriptions, sometimes over and over.
 */

/** Capitalised words that are not at the start of a sentence, plus acronyms and mixed-case words. */
export function documentNames(text: string, limit = 30): string[] {
  const counts = new Map<string, number>();
  const re = /[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu;
  let m: RegExpExecArray | null;
  const sample = text.length > 40000 ? text.slice(-40000) : text;
  while ((m = re.exec(sample))) {
    const w = m[0].replace(/['’-]+$/, "");
    if (w.length < 2) continue;
    if (/^(Dr|Mr|Mrs|Ms|Mx|Prof|St|Sr|Jr)$/.test(w)) continue;
    const before = sample.slice(Math.max(0, m.index - 6), m.index);
    const title = /\b(Dr|Mr|Mrs|Ms|Mx|Prof|St|Sr|Jr)\.\s*$/.test(before);
    const sentenceStart = !title && (m.index === 0 || /[.!?:\n]\s*$|^\s*$|[“"]\s*$/.test(before.slice(-3)));
    const acronym = /^\p{Lu}{2,}\p{N}*$/u.test(w);
    const mixed = /^\p{L}+\p{Lu}/u.test(w) && /\p{Ll}/u.test(w);
    const capital = /^\p{Lu}\p{Ll}/u.test(w) && !sentenceStart;
    if (!(acronym || mixed || capital)) continue;
    counts.set(w, (counts.get(w) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([w]) => w);
}

export function customWords(vocabulary: string): string[] {
  return vocabulary
    .split(/[\n,;]+/)
    .map((w) => w.trim())
    .filter(Boolean);
}

export function buildWhisperPrompt(vocabulary: string, docText: string): string {
  const words: string[] = [];
  const seen = new Set<string>();
  for (const w of [...customWords(vocabulary), ...documentNames(docText)]) {
    const k = w.toLowerCase();
    if (!seen.has(k)) {
      seen.add(k);
      words.push(w);
    }
  }
  const glossary = words.slice(0, 60).join(", ");
  return glossary ? `${glossary}.` : "";
}
