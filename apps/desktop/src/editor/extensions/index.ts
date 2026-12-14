import type { AnyExtension } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { TextStyleKit } from "@tiptap/extension-text-style";
import { TextAlign } from "@tiptap/extension-text-align";
import { Highlight } from "@tiptap/extension-highlight";
import { Subscript } from "@tiptap/extension-subscript";
import { Superscript } from "@tiptap/extension-superscript";
import { TableKit } from "@tiptap/extension-table";
import { Image } from "@tiptap/extension-image";
import { TaskList } from "@tiptap/extension-task-list";
import { TaskItem } from "@tiptap/extension-task-item";
import { CharacterCount, Placeholder } from "@tiptap/extensions";
import { Typography } from "@tiptap/extension-typography";
import { ParagraphFormat } from "./ParagraphFormat";
import { PageBreak, CommentMark, TableOfContents } from "./Blocks";
import { SearchReplace } from "./SearchReplace";
import { Pagination } from "./Pagination";
import { DictationPreview } from "./DictationPreview";

export function buildExtensions(): AnyExtension[] {
  return [
    StarterKit.configure({
      heading: { levels: [1, 2, 3, 4, 5, 6] },
      link: { openOnClick: false, autolink: true, defaultProtocol: "https" },
      undoRedo: { depth: 500, newGroupDelay: 600 },
    }),
    TextStyleKit,
    TextAlign.configure({ types: ["heading", "paragraph"], alignments: ["left", "center", "right", "justify"] }),
    Highlight.configure({ multicolor: true }),
    Subscript,
    Superscript,
    TableKit.configure({ table: { resizable: true, allowTableNodeSelection: true } }),
    Image.configure({ allowBase64: true, inline: false }),
    TaskList,
    TaskItem.configure({ nested: true }),
    CharacterCount,
    Placeholder.configure({ placeholder: "Start typing, or press Ctrl+Shift+D and start talking…" }),
    // AutoCorrect: smart quotes, ellipsis, (c) → ©, 1/2 → ½, -> → →, etc.
    Typography,
    ParagraphFormat,
    PageBreak,
    CommentMark,
    TableOfContents,
    SearchReplace,
    Pagination,
    DictationPreview,
  ];
}
