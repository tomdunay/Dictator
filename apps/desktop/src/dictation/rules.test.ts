import { describe, expect, it } from "vitest";
import { applySelfCorrections, matchCommand, processText, runRules } from "./rules";
import { sanitizeActions } from "./actions";

const smart = { mode: "smart" as const, removeFillers: true, before: "" };
const textOf = (r: { actions: { type: string; text?: string }[] }) =>
  r.actions.map((a) => (a.type === "text" ? a.text : a.type === "newParagraph" ? "¶" : a.type === "newLine" ? "↵" : `[${a.type}]`)).join("");

describe("self-corrections", () => {
  it("replaces the corrected word", () => {
    expect(applySelfCorrections("the meeting is on Tuesday no wait Wednesday at three").text).toBe(
      "the meeting is on Wednesday at three",
    );
  });
  it("handles recognizer punctuation", () => {
    expect(applySelfCorrections("The meeting is on Tuesday. No wait, Wednesday at three.").text).toBe(
      "The meeting is on Wednesday at three.",
    );
  });
  it("re-anchors on a repeated word", () => {
    expect(applySelfCorrections("send it to John on Friday I mean to Mary on Friday").text).toBe(
      "send it to John on Friday I mean to Mary on Friday",
    );
    expect(applySelfCorrections("send it to John, I mean to Mary").text).toBe("send it to Mary");
  });
  it("leaves normal text alone", () => {
    expect(applySelfCorrections("I mean what I say").corrected).toBe(false);
  });
});

describe("text processing", () => {
  it("removes fillers and capitalizes", () => {
    expect(textOf(runRules("um so the meeting is on tuesday", smart))).toBe("So the meeting is on Tuesday");
  });
  it("converts spoken punctuation and breaks", () => {
    expect(textOf(runRules("dear John comma new line thanks for your email period", smart))).toBe(
      "Dear John,↵Thanks for your email.",
    );
  });
  it("keeps 'a period of time'", () => {
    expect(textOf(runRules("it took a period of time", smart))).toBe("It took a period of time");
  });
  it("adds a leading space mid-sentence and lowercases common words", () => {
    const r = processText("And then we left.", { ...smart, before: "We had lunch" });
    expect(textOf(r)).toBe(" and then we left.");
  });
  it("capitalizes after a sentence end", () => {
    const r = processText("then we left", { ...smart, before: "We had lunch. " });
    expect(textOf(r)).toBe("Then we left");
  });
  it("verbatim keeps fillers", () => {
    expect(textOf(runRules("um hello", { ...smart, mode: "verbatim" }))).toBe("Um hello");
  });
  it("ignores blank audio markers", () => {
    expect(runRules("[BLANK_AUDIO]", smart).kind).toBe("empty");
  });
});

describe("commands", () => {
  it("formats targets", () => {
    expect(matchCommand("Bold that.")).toEqual([{ type: "command", command: "format.bold", target: "selection", args: undefined }]);
    expect(matchCommand("make the last sentence bold")?.[0]).toMatchObject({ command: "format.bold", target: "last_sentence" });
    expect(matchCommand("italicize the last word")?.[0]).toMatchObject({ command: "format.italic", target: "last_word" });
  });
  it("headings, lists, alignment", () => {
    expect(matchCommand("heading two")?.[0]).toMatchObject({ command: "para.heading", args: { level: 2 } });
    expect(matchCommand("make that heading 1")?.[0]).toMatchObject({ command: "para.heading", args: { level: 1 } });
    expect(matchCommand("start a bulleted list")?.[0]).toMatchObject({ command: "para.bulletList" });
    expect(matchCommand("center that")?.[0]).toMatchObject({ command: "para.alignCenter" });
  });
  it("editing", () => {
    expect(matchCommand("scratch that")).toEqual([{ type: "undoDictation" }]);
    expect(matchCommand("New paragraph.")).toEqual([{ type: "newParagraph" }]);
    expect(matchCommand("replace quarterly with annual everywhere")).toEqual([
      { type: "replace", find: "quarterly", replace: "annual", all: true },
    ]);
    expect(matchCommand("delete the last sentence")).toEqual([{ type: "delete", target: "last_sentence" }]);
    expect(matchCommand("insert a table with three rows and four columns")?.[0]).toMatchObject({
      command: "insert.table",
      args: { rows: 3, cols: 4 },
    });
  });
  it("does not treat ordinary sentences as commands", () => {
    expect(matchCommand("The bold plan worked")).toBeNull();
    expect(matchCommand("I want to replace the roof soon")).toBeNull();
  });
});

describe("model output sanitizing", () => {
  it("drops unknown commands and malformed actions", () => {
    const known = new Set(["format.bold"]);
    expect(
      sanitizeActions(
        { actions: [{ type: "text", text: "Hi." }, { type: "command", command: "system.rm" }, { type: "command", command: "format.bold", target: "last_word" }, { type: "bogus" }] },
        known,
      ),
    ).toEqual([
      { type: "text", text: "Hi." },
      { type: "command", command: "format.bold", target: "last_word", args: {} },
    ]);
  });
});

describe("proper nouns", () => {
  it("capitalizes weekdays and months", () => {
    const r = runRules("the report is due friday not in june", { mode: "smart", removeFillers: true, before: "" });
    expect(r.actions).toEqual([{ type: "text", text: "The report is due Friday not in June" }]);
  });
});
