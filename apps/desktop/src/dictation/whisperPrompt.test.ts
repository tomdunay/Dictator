import { describe, expect, it } from "vitest";
import { buildWhisperPrompt, customWords, documentNames } from "./whisperPrompt";

describe("whisper prompt", () => {
  it("finds names but not sentence-initial words", () => {
    const names = documentNames("The plan is ready and Siobhan will send it to Dr. Okonkwo at NASA. Then we use OpenAI tools.");
    expect(names).toContain("Siobhan");
    expect(names).toContain("Okonkwo");
    expect(names).toContain("NASA");
    expect(names).toContain("OpenAI");
    expect(names).not.toContain("The");
    expect(names).not.toContain("Then");
    expect(names).not.toContain("Dr");
  });
  it("splits custom words", () => {
    expect(customWords("Zylotrex, Tallinn\nKubernetes;  ")).toEqual(["Zylotrex", "Tallinn", "Kubernetes"]);
  });
  it("lists custom words first, then document names, and never typed sentences", () => {
    const p = buildWhisperPrompt("Zylotrex", "Meeting with Anneliese. We agreed to start Monday.");
    expect(p).toBe("Zylotrex, Anneliese, Monday.");
    expect(buildWhisperPrompt("", "all lower case text.")).toBe("");
  });
});
