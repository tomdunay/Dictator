import type { Action, Target } from "./actions";

/**
 * Deterministic fast path for dictation (PLAN.md § 7.3, point 2).
 * Handles spoken punctuation, filler words, simple self-corrections, capitalization/spacing
 * and the common voice commands instantly, with no model. The language model then polishes
 * the result or handles what these rules can't.
 */

export interface RuleOptions {
  mode: "smart" | "verbatim" | "command";
  removeFillers: boolean;
  /** Text just before the cursor in the current paragraph (for capitalization and spacing). */
  before: string;
}

export interface RuleResult {
  actions: Action[];
  /** true: an explicit command or plain text the rules fully understood; false: worth a model pass */
  confident: boolean;
  kind: "command" | "text" | "empty";
}

const NUM: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6,
};

function toNum(w: string): number | null {
  const n = parseInt(w, 10);
  if (Number.isFinite(n)) return n;
  return NUM[w] ?? null;
}

/** Lowercase, strip punctuation the recognizer added, collapse spaces: "Bold that." → "bold that" */
export function normalizeCommand(s: string): string {
  return s
    .toLowerCase()
    .replace(/[“”"’]/g, (c) => (c === "’" ? "'" : ""))
    .replace(/[.,!?;:…]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^(please|ok(ay)?|hey|now) /, "")
    .replace(/ please$/, "");
}

const TARGET_RE = "(?:that|this|it|the selection|selection|(?:the )?(?:last|previous) (?:word|sentence|paragraph)|everything|all|the whole document)";

function parseTarget(t: string | undefined): Target {
  if (!t) return "selection";
  if (/word/.test(t)) return "last_word";
  if (/sentence/.test(t)) return "last_sentence";
  if (/paragraph/.test(t)) return "last_paragraph";
  if (/everything|all|whole document/.test(t)) return "all";
  return "selection"; // "that"/"this"/"it": selection, or the last dictated text when nothing is selected
}

const FORMAT_VERBS: [RegExp, string, Record<string, unknown>?][] = [
  [/^(?:bold|bolded|embolden)$/, "format.bold"],
  [/^(?:italic|italics|italicize|italicise|italicized)$/, "format.italic"],
  [/^(?:underline|underlined)$/, "format.underline"],
  [/^(?:strike ?through|struck through|cross(?:ed)? out)$/, "format.strike"],
  [/^(?:highlight|highlighted)$/, "format.highlight"],
  [/^(?:uppercase|upper case|all caps|capitals)$/, "format.case", { mode: "upper" }],
  [/^(?:lowercase|lower case)$/, "format.case", { mode: "lower" }],
  [/^(?:capitalize|capitalise|title case)$/, "format.case", { mode: "title" }],
  [/^(?:subscript)$/, "format.subscript"],
  [/^(?:superscript)$/, "format.superscript"],
];

function formatVerb(v: string): [string, Record<string, unknown>?] | null {
  for (const [re, id, args] of FORMAT_VERBS) if (re.test(v)) return [id, args];
  return null;
}

const ALIGN: Record<string, string> = {
  left: "para.alignLeft",
  right: "para.alignRight",
  center: "para.alignCenter",
  centre: "para.alignCenter",
  centered: "para.alignCenter",
  justify: "para.alignJustify",
  justified: "para.alignJustify",
};

/** Whole-utterance voice commands. Returns null when the utterance is not a command. */
export function matchCommand(raw: string): Action[] | null {
  const n = normalizeCommand(raw);
  if (!n) return null;
  let m: RegExpExecArray | null;

  if (/^(?:scratch that|delete that|undo that|strike that)$/.test(n)) return [{ type: "undoDictation" }];
  if (/^undo(?: (?:the )?last (?:change|edit))?$/.test(n)) return [{ type: "command", command: "edit.undo" }];
  if (/^redo(?: that)?$/.test(n)) return [{ type: "command", command: "edit.redo" }];
  if (/^(?:new|next) paragraph$/.test(n)) return [{ type: "newParagraph" }];
  if (/^(?:new|next) line$/.test(n)) return [{ type: "newLine" }];
  if (/^(?:stop|pause|end) (?:dictation|dictating|listening)$|^stop listening$|^go to sleep$/.test(n)) return [{ type: "stop" }];
  if ((m = /^(?:switch to|use|go to) (smart|verbatim|command) mode$/.exec(n))) return [{ type: "mode", mode: m[1] as "smart" }];

  // "bold that", "italicize the last sentence", "underline"
  if ((m = new RegExp(`^(\\w+(?: \\w+)??)(?: (${TARGET_RE}))?$`).exec(n))) {
    const f = formatVerb(m[1]);
    if (f) return [{ type: "command", command: f[0], target: parseTarget(m[2]), args: f[1] }];
  }
  // "make that bold", "make the last sentence italic", "turn it uppercase"
  if ((m = new RegExp(`^(?:make|turn|set|format) (${TARGET_RE}) (?:to |into |as )?(\\w+(?: \\w+)?)$`).exec(n))) {
    const f = formatVerb(m[2]);
    if (f) return [{ type: "command", command: f[0], target: parseTarget(m[1]), args: f[1] }];
    if ((m = /^(?:make|turn|set|format) (.+?) (?:to |into |as )?(?:a )?heading (\w+)$/.exec(n))) {
      const lvl = toNum(m[2]);
      if (lvl && lvl <= 6) return [{ type: "command", command: "para.heading", args: { level: lvl } }];
    }
  }
  if ((m = /^(?:(?:make|turn|format) (?:that|this|it) (?:into |as )?(?:a )?)?heading (\w+)$/.exec(n))) {
    const lvl = toNum(m[1]);
    if (lvl && lvl <= 6) return [{ type: "command", command: "para.heading", args: { level: lvl } }];
  }
  if (/^(?:(?:make|turn) (?:that|this|it) (?:into |as )?(?:a )?)?title$/.test(n) && n !== "title") return [{ type: "command", command: "para.title" }];
  if (/^(?:(?:make|turn) (?:that|this|it) (?:into )?)?normal(?: text| paragraph)?$/.test(n)) return [{ type: "command", command: "para.normal" }];
  if (/^(?:(?:start|begin) (?:a )?|make (?:that|this|it) (?:a )?)(?:bullet(?:ed)?|bullet point) list$|^bullet points?$/.test(n))
    return [{ type: "command", command: "para.bulletList" }];
  if (/^(?:(?:start|begin) (?:a )?|make (?:that|this|it) (?:a )?)(?:numbered|number|ordered) list$/.test(n))
    return [{ type: "command", command: "para.orderedList" }];
  if (/^(?:start|begin) (?:a )?(?:check ?list|to ?do list|task list)$/.test(n)) return [{ type: "command", command: "para.taskList" }];
  if (/^(?:stop|end|exit) (?:the )?(?:bullet(?:ed)? |numbered )?list$/.test(n)) return [{ type: "command", command: "para.endList" }];
  if ((m = /^(?:align|aligned) (?:(?:that|this|it|the paragraph) )?(?:to (?:the )?)?(left|right|center|centre|justify|justified)$/.exec(n)))
    return [{ type: "command", command: ALIGN[m[1]] }];
  if ((m = /^(center|centre|justify)(?: (?:that|this|it|the paragraph|the last paragraph))?$/.exec(n)))
    return [{ type: "command", command: ALIGN[m[1]] }];
  if (/^(?:indent|increase indent)(?: (?:that|this|it|the paragraph))?$/.test(n)) return [{ type: "command", command: "para.indent" }];
  if (/^(?:outdent|unindent|decrease indent)(?: (?:that|this|it|the paragraph))?$/.test(n)) return [{ type: "command", command: "para.outdent" }];

  if ((m = /^select (?:the )?(?:last|previous) (word|sentence|paragraph)$/.exec(n))) return [{ type: "select", target: `last_${m[1]}` as Target }];
  if (/^select (?:all|everything)$/.test(n)) return [{ type: "select", target: "all" }];
  if ((m = /^(?:delete|remove|erase) (?:the )?(?:last|previous) (word|sentence|paragraph)$/.exec(n))) return [{ type: "delete", target: `last_${m[1]}` as Target }];
  if (/^(?:delete|remove) (?:the )?selection$/.test(n)) return [{ type: "delete", target: "selection" }];
  if (/^(?:go to|move to|jump to) (?:the )?(?:end|bottom)(?: of (?:the )?document)?$/.test(n)) return [{ type: "cursor", to: "end" }];
  if (/^(?:go to|move to|jump to) (?:the )?(?:start|beginning|top)(?: of (?:the )?document)?$/.test(n)) return [{ type: "cursor", to: "start" }];

  if ((m = /^(?:replace|change) (.+?) (?:with|to|into) (.+?)(?: (everywhere|throughout(?: the document)?|in the whole document|all))?$/.exec(n)) && m[1].split(" ").length <= 6)
    return [{ type: "replace", find: m[1], replace: m[2], all: !!m[3] }];

  if (/^save(?: (?:the|my|this))?(?: document| file)?$/.test(n)) return [{ type: "command", command: "file.save" }];
  if (/^(?:insert (?:a )?)?(?:page break|new page)$/.test(n)) return [{ type: "command", command: "insert.pageBreak" }];
  if ((m = /^insert (?:a )?table(?: with)? (\w+) (?:rows?|by) (?:and |by )?(\w+)(?: columns?)?$/.exec(n))) {
    const r = toNum(m[1]);
    const c = toNum(m[2]);
    if (r && c) return [{ type: "command", command: "insert.table", args: { rows: r, cols: c } }];
  }
  if (/^insert (?:a )?table$/.test(n)) return [{ type: "command", command: "insert.table", args: { rows: 3, cols: 3 } }];
  if (/^insert (?:the |today's )?date(?: and time)?$/.test(n)) return [{ type: "command", command: "insert.dateTime" }];
  if (/^insert (?:a )?(?:table of contents|toc)$/.test(n)) return [{ type: "command", command: "insert.toc" }];
  if (/^(?:insert (?:a )?)?(?:horizontal line|divider)$/.test(n)) return [{ type: "command", command: "insert.hr" }];
  if (/^(?:add|insert) (?:a )?comment$/.test(n)) return [{ type: "command", command: "review.newComment" }];
  if (/^(?:read (?:that|it|this) back|read (?:it )?aloud|read back)$/.test(n)) return [{ type: "command", command: "review.readAloud" }];
  if (/^(?:clear|remove) (?:the )?formatting$/.test(n)) return [{ type: "command", command: "format.clear" }];
  if (/^(?:find|search for) (.+)$/.test(n)) return [{ type: "command", command: "edit.find", args: { query: /^(?:find|search for) (.+)$/.exec(n)![1] } }];
  return null;
}

/* ---------------- Text processing ---------------- */

const FILLER_RE = /(^|[\s,])(?:u+m+|u+h+m*|e+r+m*|a+h+|h+m+|m+h*m+)(?=[\s,.!?]|$)[,]?/giu;

const PUNCT_WORDS: [RegExp, string][] = [
  [/\s*\b(?:comma)\b[,.]?/giu, ","],
  [/\s*\b(?:question mark)\b[,.?]?/giu, "?"],
  [/\s*\b(?:exclamation (?:mark|point))\b[,.!]?/giu, "!"],
  [/\s*\b(?:full stop)\b[,.]?/giu, "."],
  [/\s*(?<!\b(?:a|the|this|that|each|every|one|grace|trial|time|waiting|cooling|same|long|short)\s)\bperiod\b[,.]?(?=\s|$)/giu, "."],
  [/\s*\b(?:semicolon|semi colon)\b[,.;]?/giu, ";"],
  [/\s*(?<!\b(?:a|the|my|his|her)\s)\bcolon\b[,.:]?/giu, ":"],
  [/\s*\b(?:ellipsis|dot dot dot)\b[,.]?/giu, "…"],
  [/\s*\b(?:em dash)\b[,.]?/giu, " —"],
  [/\b(?:open (?:quote|quotes|quotation marks?)|begin quote)\b[,.]?\s*/giu, "“"],
  [/\s*\b(?:close (?:quote|quotes|quotation marks?)|end quote|unquote)\b[,.]?/giu, "”"],
  [/\b(?:open (?:paren|parenthesis|bracket))\b[,.]?\s*/giu, "("],
  [/\s*\b(?:close (?:paren|parenthesis|bracket))\b[,.]?/giu, ")"],
];

const CORRECTION_MARKERS = [
  "no wait",
  "wait no",
  "no no",
  "i mean",
  "i meant",
  "sorry i mean",
  "sorry",
  "actually no",
  "scratch that",
  "correction",
  "or rather",
];

const LOWERABLE = new Set(
  "the a an and but or so then it its we this that there they he she you your my our to in on for with of as at is was are were be been if when while because which who what how also just still now here".split(
    " ",
  ),
);

function tokenNorm(t: string): string {
  return t.toLowerCase().replace(/[^\p{L}\p{N}']/gu, "");
}

/** "on Tuesday, no wait, Wednesday at three" → "on Wednesday at three" */
export function applySelfCorrections(text: string): { text: string; corrected: boolean } {
  let corrected = false;
  for (let guard = 0; guard < 4; guard++) {
    const tokens = text.split(/\s+/).filter(Boolean);
    const norms = tokens.map(tokenNorm);
    let hit: { i: number; len: number } | null = null;
    for (let i = 1; i < tokens.length && !hit; i++) {
      for (const marker of CORRECTION_MARKERS) {
        const mw = marker.split(" ");
        if (mw.every((w, k) => norms[i + k] === w) && i + mw.length < tokens.length) {
          // "I mean" is only a correction when it interrupts (preceded by a comma/period or "no").
          if ((marker === "i mean" || marker === "sorry") && !/[,.;—-]$/.test(tokens[i - 1])) continue;
          hit = { i, len: mw.length };
          break;
        }
      }
    }
    if (!hit) break;
    let before = tokens.slice(0, hit.i);
    const after = tokens.slice(hit.i + hit.len);
    const first = tokenNorm(after[0]);
    let j = -1;
    for (let k = before.length - 1; k >= Math.max(0, before.length - 6); k--) {
      if (tokenNorm(before[k]) === first) {
        j = k;
        break;
      }
    }
    if (j >= 0) before = before.slice(0, j);
    else before = before.slice(0, -1);
    // Drop dangling punctuation the recognizer put before the marker.
    if (before.length) before[before.length - 1] = before[before.length - 1].replace(/[,;:—-]+$/u, "");
    const fixedAfter = [...after];
    // The corrected words continue the sentence, so undo sentence-start capitalization on them.
    if (before.length && LOWERABLE.has(tokenNorm(fixedAfter[0]))) fixedAfter[0] = fixedAfter[0].toLowerCase();
    text = [...before, ...fixedAfter].join(" ");
    corrected = true;
  }
  return { text, corrected };
}

function tidyPunctuation(t: string): string {
  return t
    .replace(/\s+([,.;:!?…”)])/gu, "$1")
    .replace(/([“(])\s+/gu, "$1")
    .replace(/([,;:])(?=[^\s\d”)])/gu, "$1 ")
    .replace(/,\s*([.!?])/gu, "$1")
    .replace(/([.!?])[.,]+/gu, "$1")
    .replace(/,{2,}/g, ",")
    .replace(/\s{2,}/g, " ")
    .replace(/^[,;:]\s*/u, "")
    .trim();
}

function capitalizeSentences(t: string): string {
  return t
    .replace(/([.!?…]\s+|[.!?]”\s+)(\p{Ll})/gu, (_m, p: string, c: string) => p + c.toUpperCase())
    .replace(/\bi\b(?=['’\s,.!?]|$)/gu, "I")
    .replace(PROPER_WORDS, (w) => w[0].toUpperCase() + w.slice(1));
}

// Weekdays and months are always capitalized in English. ("may" and "march" are ambiguous, so they're left alone.)
const PROPER_WORDS =
  /\b(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|january|february|april|june|july|august|september|october|november|december)\b/g;

/** Turns one recognized utterance into text actions, splitting on spoken "new line"/"new paragraph". */
export function processText(raw: string, opts: RuleOptions): { actions: Action[]; corrected: boolean; ambiguous: boolean } {
  let t = raw.replace(/\s+/g, " ").trim();
  let corrected = false;
  const ambiguous = /\b(?:period|colon|dash|quote|bold|italic|heading|delete|select|replace|undo)\b/i.test(t);
  if (opts.mode === "smart" && opts.removeFillers) t = t.replace(FILLER_RE, "$1").replace(/\s+/g, " ").trim();
  if (opts.mode === "smart") {
    const sc = applySelfCorrections(t);
    t = sc.text;
    corrected = sc.corrected;
  }
  for (const [re, rep] of PUNCT_WORDS) t = t.replace(re, rep);

  const actions: Action[] = [];
  // Split on spoken line/paragraph breaks.
  // Punctuation before the break is kept (it was spoken: "comma new line"); the recognizer's own
  // punctuation after the break word is dropped.
  const parts = t.split(/\s*\b(new paragraph|next paragraph|new line|next line)\b[,.]?\s*/iu);
  let before = opts.before;
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (i % 2 === 1) {
      actions.push(/paragraph/i.test(p) ? { type: "newParagraph" } : { type: "newLine" });
      before = "";
      continue;
    }
    let s = tidyPunctuation(p);
    if (!s) continue;
    const atSentenceStart = /(^|[.!?…]["”’)]?)\s*$/u.test(before) || before.trim() === "";
    if (atSentenceStart) s = s.charAt(0).toUpperCase() + s.slice(1);
    else {
      const firstWord = /^[\p{L}']+/u.exec(s)?.[0] ?? "";
      if (firstWord && LOWERABLE.has(firstWord.toLowerCase()) && /^\p{Lu}\p{Ll}*$/u.test(firstWord)) {
        s = s.charAt(0).toLowerCase() + s.slice(1);
      }
    }
    s = capitalizeSentences(s);
    if (atSentenceStart) s = s.charAt(0).toUpperCase() + s.slice(1);
    const needsSpace = before !== "" && !/[\s(“"'\n]$/u.test(before) && !/^[,.;:!?…”)]/u.test(s);
    if (needsSpace) s = " " + s;
    actions.push({ type: "text", text: s });
    before += s;
  }
  return { actions, corrected, ambiguous };
}

export function runRules(raw: string, opts: RuleOptions): RuleResult {
  const text = raw.trim();
  if (!text || /^\[(?:blank_audio|silence|music|noise)\]$/i.test(text) || /^\(.*\)$/.test(text)) {
    return { actions: [], confident: true, kind: "empty" };
  }
  const cmd = matchCommand(text);
  if (cmd) return { actions: cmd, confident: true, kind: "command" };
  if (opts.mode === "command") return { actions: [], confident: false, kind: "command" };
  const r = processText(text, opts);
  if (r.actions.length === 0) return { actions: [], confident: true, kind: "empty" };
  return { actions: r.actions, confident: !r.corrected && !r.ambiguous, kind: "text" };
}
