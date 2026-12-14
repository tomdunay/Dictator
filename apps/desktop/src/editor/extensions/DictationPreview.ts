import { Extension } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";

/**
 * Shows what the user is saying, live, as grey text at the cursor while they talk.
 * It is a display-only widget: it is not part of the document and is replaced by the
 * real text when the sentence is finished.
 */
export const previewKey = new PluginKey<string>("dictationPreview");

export const DictationPreview = Extension.create({
  name: "dictationPreview",
  addProseMirrorPlugins() {
    return [
      new Plugin<string>({
        key: previewKey,
        state: {
          init: () => "",
          apply: (tr, value) => {
            const next = tr.getMeta(previewKey);
            return typeof next === "string" ? next : value;
          },
        },
        props: {
          decorations(state) {
            const text = previewKey.getState(state);
            if (!text) return null;
            const pos = state.selection.to;
            const before = state.doc.textBetween(Math.max(0, pos - 1), pos, "\n", "\n");
            const needsSpace = before !== "" && !/\s/.test(before) && !/^[,.!?;:’'")\]]/.test(text);
            const widget = Decoration.widget(
              pos,
              () => {
                const span = document.createElement("span");
                span.className = "dictation-live";
                span.setAttribute("aria-live", "polite");
                span.textContent = (needsSpace ? " " : "") + text;
                return span;
              },
              { side: 1, key: `live-${text}`, ignoreSelection: true },
            );
            return DecorationSet.create(state.doc, [widget]);
          },
        },
      }),
    ];
  },
});
