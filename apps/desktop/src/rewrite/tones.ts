/** Writing styles offered by "Rewrite" (right-click menu, command palette and voice). */
export interface Tone {
  id: string;
  label: string;
  /** One line shown under the label in the menu. */
  hint: string;
  /** What the model is told. */
  instruction: string;
  /** Example voice phrases. */
  voice?: string[];
}

export const TONES: Tone[] = [
  {
    id: "executive",
    label: "Executive",
    hint: "Brief, decisive, bottom line first",
    instruction:
      "Executive: lead with the conclusion or decision, then only the essential supporting points. Short sentences, confident and decisive, no filler or hedging. Shorter than the original, but keep every figure, date and name.",
    voice: ["make that sound more executive", "rewrite that for an executive"],
  },
  {
    id: "formal",
    label: "Formal",
    hint: "Polished and correct, no contractions",
    instruction: "Formal: polished, precise and respectful. No contractions, slang or exclamation marks. Suitable for official letters or senior stakeholders.",
    voice: ["make that more formal", "rewrite that formally"],
  },
  {
    id: "professional",
    label: "Professional",
    hint: "Clear, courteous business tone",
    instruction: "Professional: clear, courteous and businesslike. Friendly but not casual; well organised; plain wording.",
    voice: ["make that more professional"],
  },
  {
    id: "diplomatic",
    label: "Diplomatic",
    hint: "Tactful; softens criticism and bad news",
    instruction:
      "Diplomatic: tactful and considerate. Soften criticism and bad news, acknowledge the other side's view, and suggest rather than demand, while keeping the message clear.",
    voice: ["make that more diplomatic", "soften that"],
  },
  {
    id: "direct",
    label: "Direct",
    hint: "Straight to the point, assertive",
    instruction: "Direct: get straight to the point. Assertive, unambiguous requests and statements, no apologies or softening words, as short as the content allows.",
    voice: ["make that more direct"],
  },
  {
    id: "persuasive",
    label: "Persuasive",
    hint: "Makes the case, ends with a clear ask",
    instruction:
      "Persuasive: make a compelling case. Emphasise benefits and the reader's interests, address likely objections briefly, and finish with a clear call to action. Do not add claims the text does not support.",
    voice: ["make that more persuasive"],
  },
  {
    id: "warm",
    label: "Warm",
    hint: "Kind and personable",
    instruction: "Warm: kind, personable and appreciative, as if writing to a colleague you like. Still clear and respectful.",
    voice: ["make that warmer"],
  },
  {
    id: "casual",
    label: "Casual",
    hint: "Relaxed and conversational",
    instruction: "Casual: relaxed and conversational, as you would write to a teammate. Contractions are fine; keep it clear.",
    voice: ["make that more casual"],
  },
  {
    id: "empathetic",
    label: "Empathetic",
    hint: "Acknowledges feelings, supportive",
    instruction: "Empathetic: acknowledge the reader's situation and feelings, be supportive and patient, and offer help where the text allows.",
    voice: ["make that more empathetic"],
  },
  {
    id: "apologetic",
    label: "Apologetic",
    hint: "Takes responsibility sincerely",
    instruction:
      "Apologetic: sincerely apologise and take responsibility without excessive grovelling or excuses; say what will be done to put it right if the text mentions it.",
    voice: ["make that more apologetic"],
  },
  {
    id: "enthusiastic",
    label: "Enthusiastic",
    hint: "Upbeat and energetic",
    instruction: "Enthusiastic: upbeat, positive and energetic, while staying credible. At most one exclamation mark.",
    voice: ["make that more enthusiastic"],
  },
  {
    id: "plain",
    label: "Plain English",
    hint: "Simple words, short sentences",
    instruction: "Plain English: simple everyday words, short sentences, active voice, no jargon. Easy for anyone to understand.",
    voice: ["simplify that", "rewrite that in plain english"],
  },
];

/** Edits that are not tones but are handy in the same menu. */
export const EDITS: Tone[] = [
  {
    id: "fix",
    label: "Fix grammar and spelling",
    hint: "Keep the wording, fix mistakes",
    instruction: "Correct grammar, spelling and punctuation only. Keep the original wording, tone and length wherever possible.",
    voice: ["fix the grammar in that", "correct that"],
  },
  {
    id: "shorter",
    label: "Make shorter",
    hint: "Same message, about half the length",
    instruction: "Concise: same message and tone in about half the length. Remove repetition and filler.",
    voice: ["make that shorter", "shorten that"],
  },
  {
    id: "longer",
    label: "Expand",
    hint: "More detail and explanation",
    instruction: "Expanded: same tone, with more explanation and smoother transitions, but no invented facts, names or numbers.",
    voice: ["expand on that", "make that longer"],
  },
];

export const ALL_STYLES = [...TONES, ...EDITS];
