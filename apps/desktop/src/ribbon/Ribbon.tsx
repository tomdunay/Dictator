import type { ReactNode } from "react";
import {
  Baseline,
  CaseSensitive,
  Highlighter,
  Rows3,
  RectangleVertical,
  RectangleHorizontal,
  FileStack,
  PaintBucket,
  Moon,
  Download,
  Mic,
  Brain,
  Gauge,
} from "lucide-react";
import { getEditor } from "../commands/registry";
import { PAPER_SIZES, setState, useStore } from "../state/store";
import type { PaperSizeId } from "../state/store";
import { CmdButton, ColorButton, FontPicker, MenuButton, SizePicker, StyleGallery, TableGridButton, useEditorTick } from "./controls";

function Group(props: { label: string; children: ReactNode }) {
  return (
    <div className="ribbon-group" role="group" aria-label={props.label}>
      <div className="ribbon-group-body">{props.children}</div>
      <div className="ribbon-group-label">{props.label}</div>
    </div>
  );
}

const Col = (p: { children: ReactNode }) => <div className="ribbon-col">{p.children}</div>;
const Row = (p: { children: ReactNode }) => <div className="ribbon-row">{p.children}</div>;

function HomeTab() {
  return (
    <>
      <Group label="Clipboard">
        <CmdButton cmd="edit.paste" size="large" />
        <Col>
          <CmdButton cmd="edit.cut" showLabel />
          <CmdButton cmd="edit.copy" showLabel />
          <CmdButton cmd="edit.formatPainter" showLabel label="Format Painter" />
        </Col>
      </Group>
      <Group label="Font">
        <Col>
          <Row>
            <FontPicker />
            <SizePicker />
            <CmdButton cmd="format.grow" />
            <CmdButton cmd="format.shrink" />
            <MenuButton
              icon={CaseSensitive}
              label="Change Case"
              items={[
                { label: "Sentence case.", cmd: "format.case", args: { mode: "sentence" } },
                { label: "lowercase", cmd: "format.case", args: { mode: "lower" } },
                { label: "UPPERCASE", cmd: "format.case", args: { mode: "upper" } },
                { label: "Capitalize Each Word", cmd: "format.case", args: { mode: "title" } },
                { label: "tOGGLE cASE", cmd: "format.case", args: { mode: "toggle" } },
              ]}
            />
            <CmdButton cmd="format.clear" />
          </Row>
          <Row>
            <CmdButton cmd="format.bold" />
            <CmdButton cmd="format.italic" />
            <CmdButton cmd="format.underline" />
            <CmdButton cmd="format.strike" />
            <CmdButton cmd="format.subscript" />
            <CmdButton cmd="format.superscript" />
            <ColorButton cmd="format.highlight" icon={Highlighter} label="Text Highlight Color" />
            <ColorButton cmd="format.color" icon={Baseline} label="Font Color" />
            <CmdButton cmd="layout.font" label="Font Settings…" />
          </Row>
        </Col>
      </Group>
      <Group label="Paragraph">
        <Col>
          <Row>
            <CmdButton cmd="para.bulletList" />
            <CmdButton cmd="para.orderedList" />
            <CmdButton cmd="para.taskList" />
            <CmdButton cmd="para.outdent" />
            <CmdButton cmd="para.indent" />
            <CmdButton cmd="para.showMarks" />
          </Row>
          <Row>
            <CmdButton cmd="para.alignLeft" />
            <CmdButton cmd="para.alignCenter" />
            <CmdButton cmd="para.alignRight" />
            <CmdButton cmd="para.alignJustify" />
            <MenuButton
              icon={Rows3}
              label="Line and Paragraph Spacing"
              items={() => {
                const cur = (getEditor()?.getAttributes("paragraph").lineHeight as number | null) ?? 1.15;
                return [
                  ...[1, 1.15, 1.5, 2, 2.5, 3].map((v) => ({ label: v.toFixed(v % 1 ? 2 : 1), cmd: "para.lineSpacing", args: { value: v }, checked: Math.abs(cur - v) < 0.01 })),
                  { label: "", separator: true },
                  { label: "Add Space Before Paragraph", cmd: "para.spaceBefore" },
                  { label: "Remove Space After Paragraph", cmd: "para.spaceAfter" },
                  { label: "Line Spacing Options…", cmd: "layout.paragraph" },
                ];
              }}
            />
            <CmdButton cmd="layout.paragraph" label="Paragraph Settings…" />
          </Row>
        </Col>
      </Group>
      <Group label="Styles">
        <StyleGallery />
      </Group>
      <Group label="Editing">
        <Col>
          <CmdButton cmd="edit.find" showLabel />
          <CmdButton cmd="edit.replace" showLabel />
          <CmdButton cmd="edit.selectAll" showLabel label="Select All" />
        </Col>
      </Group>
      <Group label="Voice">
        <CmdButton cmd="dictation.toggle" size="large" />
      </Group>
    </>
  );
}

function InsertTab() {
  return (
    <>
      <Group label="Pages">
        <CmdButton cmd="insert.pageBreak" size="large" />
      </Group>
      <Group label="Tables">
        <TableGridButton />
      </Group>
      <Group label="Illustrations">
        <CmdButton cmd="insert.image" size="large" label="Pictures" />
      </Group>
      <Group label="Links">
        <CmdButton cmd="insert.link" size="large" />
      </Group>
      <Group label="Comments">
        <CmdButton cmd="review.newComment" size="large" label="Comment" />
      </Group>
      <Group label="Header & Footer">
        <CmdButton cmd="layout.pageSetup" size="large" label="Header & Footer" icon={FileStack} />
      </Group>
      <Group label="Text">
        <Col>
          <CmdButton cmd="insert.dateTime" showLabel />
          <CmdButton cmd="insert.hr" showLabel />
          <CmdButton cmd="insert.quote" showLabel />
        </Col>
        <Col>
          <CmdButton cmd="insert.codeBlock" showLabel />
        </Col>
      </Group>
      <Group label="Symbols">
        <CmdButton cmd="insert.symbol" size="large" />
      </Group>
    </>
  );
}

function LayoutTab() {
  const ps = useStore((s) => s.pageSetup);
  return (
    <>
      <Group label="Page Setup">
        <MenuButton
          icon={RectangleVertical}
          size="large"
          label="Margins"
          items={[
            { label: 'Normal (1")', cmd: "layout.margins", args: { preset: "normal" } },
            { label: 'Narrow (0.5")', cmd: "layout.margins", args: { preset: "narrow" } },
            { label: 'Moderate (1" / 0.75")', cmd: "layout.margins", args: { preset: "moderate" } },
            { label: 'Wide (1" / 2")', cmd: "layout.margins", args: { preset: "wide" } },
            { label: "", separator: true },
            { label: "Custom Margins…", cmd: "layout.pageSetup" },
          ]}
        />
        <MenuButton
          icon={RectangleHorizontal}
          size="large"
          label="Orientation"
          items={[
            { label: "Portrait", cmd: "layout.orientation", args: { value: "portrait" }, checked: ps.orientation === "portrait" },
            { label: "Landscape", cmd: "layout.orientation", args: { value: "landscape" }, checked: ps.orientation === "landscape" },
          ]}
        />
        <MenuButton
          icon={FileStack}
          size="large"
          label="Size"
          items={(Object.keys(PAPER_SIZES) as PaperSizeId[]).map((k) => ({ label: PAPER_SIZES[k].label, cmd: "layout.size", args: { size: k }, checked: ps.size === k }))}
        />
        <CmdButton cmd="insert.pageBreak" size="large" label="Breaks" />
      </Group>
      <Group label="Paragraph">
        <Col>
          <CmdButton cmd="para.indent" showLabel />
          <CmdButton cmd="para.outdent" showLabel />
        </Col>
        <Col>
          <CmdButton cmd="para.spaceBefore" showLabel label="Space Before" />
          <CmdButton cmd="para.spaceAfter" showLabel label="No Space After" />
        </Col>
        <CmdButton cmd="layout.paragraph" size="large" label="Paragraph" />
      </Group>
      <Group label="Setup">
        <CmdButton cmd="layout.pageSetup" size="large" />
      </Group>
    </>
  );
}

function ReferencesTab() {
  return (
    <>
      <Group label="Table of Contents">
        <CmdButton cmd="insert.toc" size="large" />
      </Group>
      <Group label="Navigation">
        <CmdButton cmd="view.nav" size="large" />
      </Group>
    </>
  );
}

function ReviewTab() {
  return (
    <>
      <Group label="Proofing">
        <CmdButton cmd="review.spellcheck" size="large" label="Spelling" />
        <CmdButton cmd="review.wordCount" size="large" />
      </Group>
      <Group label="Speech">
        <CmdButton cmd="review.readAloud" size="large" />
      </Group>
      <Group label="Comments">
        <CmdButton cmd="review.newComment" size="large" />
        <CmdButton cmd="review.comments" size="large" />
      </Group>
    </>
  );
}

function ViewTab() {
  const pageMode = useStore((s) => s.pageMode);
  const theme = useStore((s) => s.theme);
  return (
    <>
      <Group label="Views">
        <CmdButton cmd="view.read" size="large" />
        <CmdButton cmd="view.print" size="large" />
        <CmdButton cmd="view.web" size="large" />
        <CmdButton cmd="view.focus" size="large" />
      </Group>
      <Group label="Show">
        <Col>
          <CmdButton cmd="view.ruler" showLabel />
          <CmdButton cmd="view.nav" showLabel />
          <CmdButton cmd="para.showMarks" showLabel label="Formatting Marks" />
        </Col>
      </Group>
      <Group label="Zoom">
        <CmdButton cmd="view.zoomIn" size="large" />
        <CmdButton cmd="view.zoomOut" size="large" />
        <Col>
          <CmdButton cmd="view.zoom100" showLabel />
          <CmdButton cmd="view.onePage" showLabel />
          <CmdButton cmd="view.pageWidth" showLabel />
        </Col>
      </Group>
      <Group label="Appearance">
        <MenuButton
          icon={Moon}
          size="large"
          label="Theme"
          items={[
            { label: "Dark", cmd: "view.themeDark", checked: theme === "dark" },
            { label: "Black (OLED)", cmd: "view.themeOled", checked: theme === "oled" },
            { label: "Light", cmd: "view.themeLight", checked: theme === "light" },
            { label: "High Contrast", cmd: "view.themeContrast", checked: theme === "contrast" },
          ]}
        />
        <MenuButton
          icon={PaintBucket}
          size="large"
          label="Page Color"
          items={[
            { label: "Dark page", cmd: "view.pageMode", args: { mode: "dark" }, checked: pageMode === "dark" },
            { label: "Paper (white)", cmd: "view.pageMode", args: { mode: "paper" }, checked: pageMode === "paper" },
            { label: "Sepia", cmd: "view.pageMode", args: { mode: "sepia" }, checked: pageMode === "sepia" },
          ]}
        />
      </Group>
      <Group label="Tools">
        <CmdButton cmd="view.palette" size="large" />
      </Group>
    </>
  );
}

function DictationTab() {
  const ds = useStore((s) => s.dictationSettings);
  return (
    <>
      <Group label="Dictate">
        <CmdButton cmd="dictation.toggle" size="large" icon={Mic} />
        <MenuButton
          icon={Brain}
          size="large"
          label="Mode"
          items={[
            { label: "Smart (understands you)", cmd: "dictation.mode", args: { mode: "smart" }, checked: ds.mode === "smart" },
            { label: "Verbatim (exact words)", cmd: "dictation.mode", args: { mode: "verbatim" }, checked: ds.mode === "verbatim" },
            { label: "Commands only", cmd: "dictation.mode", args: { mode: "command" }, checked: ds.mode === "command" },
          ]}
        />
      </Group>
      <Group label="Engine">
        <CmdButton cmd="dictation.settings" size="large" label="Models & Settings" icon={Download} />
        <CmdButton cmd="dictation.test" size="large" label="Test Console" />
      </Group>
      <Group label="Status">
        <div className="small muted" style={{ maxWidth: 260, padding: "4px 6px", lineHeight: 1.5 }}>
          <Gauge size={12} style={{ verticalAlign: "middle" }} /> Speech: <b>{ds.asrModel}</b>
          <br />
          Understanding: <b>{ds.cloudEnabled ? `Claude (${ds.cloudModel})` : ds.nluModel === "none" ? "rules only" : ds.nluModel}</b>
          <br />
          Say <i>“bold that”</i>, <i>“new paragraph”</i>, <i>“scratch that”</i>…
        </div>
      </Group>
    </>
  );
}

function TableTab() {
  return (
    <>
      <Group label="Rows & Columns">
        <CmdButton cmd="table.addRowBefore" size="large" label="Insert Above" />
        <CmdButton cmd="table.addRowAfter" size="large" label="Insert Below" />
        <CmdButton cmd="table.addColBefore" size="large" label="Insert Left" />
        <CmdButton cmd="table.addColAfter" size="large" label="Insert Right" />
      </Group>
      <Group label="Delete">
        <Col>
          <CmdButton cmd="table.deleteRow" showLabel />
          <CmdButton cmd="table.deleteCol" showLabel />
          <CmdButton cmd="table.delete" showLabel />
        </Col>
      </Group>
      <Group label="Merge">
        <CmdButton cmd="table.merge" size="large" />
        <CmdButton cmd="table.split" size="large" />
      </Group>
      <Group label="Options">
        <CmdButton cmd="table.headerRow" size="large" />
      </Group>
    </>
  );
}

const TABS: { id: string; label: string; render: () => ReactNode }[] = [
  { id: "home", label: "Home", render: () => <HomeTab /> },
  { id: "insert", label: "Insert", render: () => <InsertTab /> },
  { id: "layout", label: "Layout", render: () => <LayoutTab /> },
  { id: "references", label: "References", render: () => <ReferencesTab /> },
  { id: "review", label: "Review", render: () => <ReviewTab /> },
  { id: "view", label: "View", render: () => <ViewTab /> },
  { id: "dictation", label: "Dictation", render: () => <DictationTab /> },
];

export function Ribbon() {
  useEditorTick();
  const tab = useStore((s) => s.ribbonTab);
  const inTable = !!getEditor()?.isActive("table");
  const activeTab = tab === "table" && !inTable ? "home" : tab;
  const current = activeTab === "table" ? { render: () => <TableTab /> } : (TABS.find((t) => t.id === activeTab) ?? TABS[0]);
  return (
    <div className="ribbon">
      <div className="ribbon-tabs" role="tablist">
        <button className="ribbon-tab file" onClick={() => setState({ backstage: true })}>
          File
        </button>
        {TABS.map((t) => (
          <button key={t.id} role="tab" aria-selected={activeTab === t.id} className={`ribbon-tab ${activeTab === t.id ? "active" : ""}`} onClick={() => setState({ ribbonTab: t.id })}>
            {t.label}
          </button>
        ))}
        {inTable ? (
          <button role="tab" aria-selected={activeTab === "table"} className={`ribbon-tab contextual ${activeTab === "table" ? "active" : ""}`} onClick={() => setState({ ribbonTab: "table" })}>
            Table
          </button>
        ) : null}
      </div>
      <div className="ribbon-body" role="tabpanel">
        {current.render()}
      </div>
    </div>
  );
}
