/** What a dictated utterance turns into. Shared by the rules engine, the local LLM and cloud mode. */

export type Target = "selection" | "last_word" | "last_sentence" | "last_paragraph" | "all";

export type Action =
  | { type: "text"; text: string }
  | { type: "newParagraph" }
  | { type: "newLine" }
  | { type: "command"; command: string; target?: Target; args?: Record<string, unknown> }
  | { type: "replace"; find: string; replace: string; all: boolean }
  | { type: "select"; target: Target }
  | { type: "delete"; target: Target }
  | { type: "undoDictation" }
  | { type: "stop" }
  | { type: "mode"; mode: "smart" | "verbatim" | "command" }
  | { type: "cursor"; to: "start" | "end" };

export const TARGETS: Target[] = ["selection", "last_word", "last_sentence", "last_paragraph", "all"];

/** JSON Schema the language models must follow (grammar-constrained locally, structured outputs in the cloud). */
export const ACTIONS_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["actions"],
  properties: {
    actions: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["type"],
        properties: {
          type: {
            type: "string",
            enum: ["text", "newParagraph", "newLine", "command", "replace", "select", "delete", "undoDictation", "stop", "cursor"],
          },
          text: { type: "string" },
          command: { type: "string" },
          target: { type: "string", enum: TARGETS },
          find: { type: "string" },
          replace: { type: "string" },
          all: { type: "boolean" },
          to: { type: "string", enum: ["start", "end"] },
          level: { type: "integer" },
        },
      },
    },
  },
} as const;

/** Validate and normalize model output; drops anything malformed instead of trusting it. */
export function sanitizeActions(raw: unknown, knownCommands: Set<string>): Action[] {
  const list = (raw as { actions?: unknown })?.actions;
  if (!Array.isArray(list)) return [];
  const out: Action[] = [];
  const target = (t: unknown): Target | undefined => (TARGETS.includes(t as Target) ? (t as Target) : undefined);
  for (const a of list.slice(0, 20)) {
    if (!a || typeof a !== "object") continue;
    const o = a as Record<string, unknown>;
    switch (o.type) {
      case "text":
        if (typeof o.text === "string" && o.text.length <= 10_000) out.push({ type: "text", text: o.text });
        break;
      case "newParagraph":
      case "newLine":
      case "undoDictation":
      case "stop":
        out.push({ type: o.type });
        break;
      case "command":
        if (typeof o.command === "string" && knownCommands.has(o.command)) {
          const args: Record<string, unknown> = {};
          if (typeof o.level === "number") args.level = o.level;
          out.push({ type: "command", command: o.command, target: target(o.target), args });
        }
        break;
      case "replace":
        if (typeof o.find === "string" && o.find && typeof o.replace === "string")
          out.push({ type: "replace", find: o.find, replace: o.replace, all: o.all === true });
        break;
      case "select":
      case "delete": {
        const t = target(o.target);
        if (t) out.push({ type: o.type, target: t });
        break;
      }
      case "cursor":
        if (o.to === "start" || o.to === "end") out.push({ type: "cursor", to: o.to });
        break;
    }
  }
  return out;
}
