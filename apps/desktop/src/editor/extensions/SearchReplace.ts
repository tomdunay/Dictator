import { Extension } from "@tiptap/core";
import { Plugin, PluginKey, TextSelection } from "@tiptap/pm/state";
import type { EditorState, Transaction } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import type { Node as PMNode } from "@tiptap/pm/model";

export interface SearchOptions {
  query: string;
  caseSensitive: boolean;
  wholeWord: boolean;
  regex: boolean;
}

export interface SearchState extends SearchOptions {
  results: { from: number; to: number }[];
  current: number;
  error: string | null;
}

export const searchKey = new PluginKey<SearchState>("search");

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    search: {
      setSearch: (opts: Partial<SearchOptions>) => ReturnType;
      clearSearch: () => ReturnType;
      findNext: () => ReturnType;
      findPrevious: () => ReturnType;
      replaceCurrent: (replacement: string) => ReturnType;
      replaceAll: (replacement: string) => ReturnType;
    };
  }
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Word-style special characters: ^t tab, ^p paragraph mark (matches across blocks is not supported), ^^ caret. */
function expandSpecials(q: string): string {
  return q.replace(/\^t/g, "\t").replace(/\^\^/g, "^");
}

export function buildRegex(o: SearchOptions): RegExp | null {
  if (!o.query) return null;
  let src = o.regex ? o.query : escapeRegex(expandSpecials(o.query));
  if (o.wholeWord) src = `\\b(?:${src})\\b`;
  return new RegExp(src, o.caseSensitive ? "gu" : "giu");
}

/** Find matches inside each textblock (Word's default behaviour: matches never span paragraphs). */
export function findMatches(doc: PMNode, re: RegExp): { from: number; to: number }[] {
  const out: { from: number; to: number }[] = [];
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    // Map text offsets to doc positions, treating inline atoms as one placeholder char.
    let text = "";
    const map: number[] = [];
    node.forEach((child, offset) => {
      const start = pos + 1 + offset;
      if (child.isText) {
        for (let i = 0; i < child.text!.length; i++) map.push(start + i);
        text += child.text;
      } else {
        map.push(start);
        text += "￼";
      }
    });
    map.push(pos + 1 + node.content.size);
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) {
      if (m[0].length === 0) {
        re.lastIndex++;
        continue;
      }
      out.push({ from: map[m.index], to: map[m.index + m[0].length - 1] + 1 });
    }
    return false;
  });
  return out;
}

function compute(state: EditorState, o: SearchOptions, current = 0): SearchState {
  let re: RegExp | null = null;
  let error: string | null = null;
  try {
    re = buildRegex(o);
  } catch (e) {
    error = (e as Error).message;
  }
  const results = re ? findMatches(state.doc, re) : [];
  return { ...o, results, current: Math.min(current, Math.max(0, results.length - 1)), error };
}

const empty: SearchState = { query: "", caseSensitive: false, wholeWord: false, regex: false, results: [], current: 0, error: null };

function selectResult(tr: Transaction, st: SearchState): Transaction {
  const r = st.results[st.current];
  if (r) tr.setSelection(TextSelection.create(tr.doc, r.from, r.to)).scrollIntoView();
  return tr;
}

export const SearchReplace = Extension.create({
  name: "searchReplace",

  addCommands() {
    return {
      setSearch:
        (opts) =>
        ({ state, tr, dispatch }) => {
          const prev = searchKey.getState(state) ?? empty;
          const next = compute(state, { ...prev, ...opts });
          // Start from the first match after the cursor, like Word.
          const after = next.results.findIndex((r) => r.from >= state.selection.from);
          next.current = after >= 0 ? after : 0;
          if (dispatch) dispatch(tr.setMeta(searchKey, next));
          return true;
        },
      clearSearch:
        () =>
        ({ tr, dispatch }) => {
          if (dispatch) dispatch(tr.setMeta(searchKey, empty));
          return true;
        },
      findNext:
        () =>
        ({ state, tr, dispatch }) => {
          const st = searchKey.getState(state);
          if (!st || st.results.length === 0) return false;
          const next = { ...st, current: (st.current + 1) % st.results.length };
          if (dispatch) dispatch(selectResult(tr.setMeta(searchKey, next), next));
          return true;
        },
      findPrevious:
        () =>
        ({ state, tr, dispatch }) => {
          const st = searchKey.getState(state);
          if (!st || st.results.length === 0) return false;
          const next = { ...st, current: (st.current - 1 + st.results.length) % st.results.length };
          if (dispatch) dispatch(selectResult(tr.setMeta(searchKey, next), next));
          return true;
        },
      replaceCurrent:
        (replacement) =>
        ({ state, tr, dispatch }) => {
          const st = searchKey.getState(state);
          const r = st?.results[st.current];
          if (!st || !r) return false;
          const text = st.regex ? state.doc.textBetween(r.from, r.to).replace(buildRegex(st)!, replacement) : replacement;
          tr.insertText(text, r.from, r.to);
          if (dispatch) dispatch(tr);
          return true;
        },
      replaceAll:
        (replacement) =>
        ({ state, tr, dispatch }) => {
          const st = searchKey.getState(state);
          if (!st || st.results.length === 0) return false;
          const re = buildRegex(st)!;
          // Replace from the end so earlier positions stay valid.
          for (let i = st.results.length - 1; i >= 0; i--) {
            const r = st.results[i];
            const text = st.regex ? state.doc.textBetween(r.from, r.to).replace(re, replacement) : replacement;
            tr.insertText(text, r.from, r.to);
          }
          if (dispatch) dispatch(tr);
          return true;
        },
    };
  },

  addProseMirrorPlugins() {
    return [
      new Plugin<SearchState>({
        key: searchKey,
        state: {
          init: () => empty,
          apply(tr, value, _old, newState) {
            const meta = tr.getMeta(searchKey) as SearchState | undefined;
            if (meta) return meta;
            if (tr.docChanged && value.query) return compute(newState, value, value.current);
            return value;
          },
        },
        props: {
          decorations(state) {
            const st = searchKey.getState(state);
            if (!st || st.results.length === 0) return DecorationSet.empty;
            return DecorationSet.create(
              state.doc,
              st.results.map((r, i) =>
                Decoration.inline(r.from, r.to, { class: i === st.current ? "search-match current" : "search-match" }),
              ),
            );
          },
        },
      }),
    ];
  },
});
