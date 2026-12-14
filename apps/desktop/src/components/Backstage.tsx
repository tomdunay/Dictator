import { useState } from "react";
import { ArrowLeft, FilePlus2, FolderOpen, Save, FileDown, Printer, Settings, Info, Clock, FileText } from "lucide-react";
import { runCommand } from "../commands/registry";
import { newDocument, openFile } from "../files/documents";
import { baseName, isTauri } from "../files/io";
import { setState, useStore } from "../state/store";

const TEMPLATES: { name: string; thumb: string; html: string }[] = [
  { name: "Blank document", thumb: "", html: "" },
  {
    name: "Letter",
    thumb: "Your Name\nAddress\n\nDate\n\nDear …,\n\n▬▬▬▬▬▬▬▬\n▬▬▬▬▬▬\n\nSincerely,",
    html: `<p>Your Name<br>Street Address<br>City, ST ZIP</p><p>${new Date().toLocaleDateString(undefined, { dateStyle: "long" })}</p><p>Recipient Name<br>Company<br>Street Address<br>City, ST ZIP</p><p>Dear Recipient Name,</p><p>Start your letter here. Click Dictate on the Home tab and just talk.</p><p>Sincerely,</p><p>Your Name</p>`,
  },
  {
    name: "Report",
    thumb: "REPORT TITLE\nSubtitle\n\nContents\n\n1 Introduction\n▬▬▬▬▬▬▬\n2 Findings\n▬▬▬▬▬▬",
    html: `<p data-style="title" class="title">Report Title</p><p data-style="subtitle" class="subtitle">Subtitle or date</p><div data-type="toc"></div><h1>Introduction</h1><p>Describe the purpose of this report.</p><h1>Findings</h1><h2>Key point</h2><p>Details…</p><h1>Recommendations</h1><ul><li><p>First recommendation</p></li></ul><h1>Conclusion</h1><p>Summary.</p>`,
  },
  {
    name: "Resume",
    thumb: "YOUR NAME\nemail · phone\n\nEXPERIENCE\n▬▬▬▬▬▬▬\nEDUCATION\n▬▬▬▬\nSKILLS",
    html: `<p data-style="title" class="title">Your Name</p><p style="text-align:center">email@example.com · (555) 555-5555 · City, ST</p><h1>Experience</h1><h3>Job Title · Company</h3><p><em>2022 – Present</em></p><ul><li><p>Accomplishment with a measurable result</p></li></ul><h1>Education</h1><h3>Degree · School</h3><h1>Skills</h1><p>Skill · Skill · Skill</p>`,
  },
  {
    name: "Meeting notes",
    thumb: "MEETING NOTES\nDate · Attendees\n\nAgenda\n☐ ▬▬▬\n☐ ▬▬▬\nAction items",
    html: `<h1>Meeting Notes</h1><p><strong>Date:</strong> ${new Date().toLocaleDateString()}<br><strong>Attendees:</strong> </p><h2>Agenda</h2><ol><li><p>Topic</p></li></ol><h2>Notes</h2><p></p><h2>Action items</h2><ul data-type="taskList"><li data-type="taskItem" data-checked="false"><p>Owner: task, due date</p></li></ul>`,
  },
  {
    name: "Essay (MLA)",
    thumb: "Name\nInstructor\nCourse\nDate\n\n      Title\n\n▬▬▬▬▬▬▬▬\n▬▬▬▬▬▬▬▬",
    html: `<p style="line-height:2">Your Name<br>Instructor Name<br>Course<br>${new Date().toLocaleDateString(undefined, { day: "numeric", month: "long", year: "numeric" })}</p><p style="text-align:center;line-height:2">Title of the Essay</p><p style="text-indent:36pt;line-height:2">Begin your essay here.</p>`,
  },
  {
    name: "Memo",
    thumb: "MEMORANDUM\nTO:\nFROM:\nDATE:\nRE:\n▬▬▬▬▬▬▬▬",
    html: `<p data-style="title" class="title">Memorandum</p><p><strong>To:</strong> <br><strong>From:</strong> <br><strong>Date:</strong> ${new Date().toLocaleDateString()}<br><strong>Re:</strong> </p><hr><p>Message.</p>`,
  },
];

export function Backstage() {
  const open = useStore((s) => s.backstage);
  const recent = useStore((s) => s.recentFiles);
  const [page, setPage] = useState<"home" | "export">("home");
  if (!open) return null;
  const closeBs = () => setState({ backstage: false });
  const run = (id: string) => {
    closeBs();
    window.setTimeout(() => runCommand(id), 0);
  };
  return (
    <div className="backstage" role="dialog" aria-label="File">
      <nav className="backstage-nav">
        <button className="btn" onClick={closeBs}>
          <ArrowLeft size={16} /> Back
        </button>
        <button className="btn" onClick={() => setPage("home")}>
          <FilePlus2 size={16} /> Home / New
        </button>
        <button className="btn" onClick={() => openFile()}>
          <FolderOpen size={16} /> Open
        </button>
        <button className="btn" onClick={() => run("file.save")}>
          <Save size={16} /> Save
        </button>
        <button className="btn" onClick={() => run("file.saveAs")}>
          <Save size={16} /> Save As
        </button>
        <button className="btn" onClick={() => setPage("export")}>
          <FileDown size={16} /> Export
        </button>
        <button className="btn" onClick={() => run("file.print")}>
          <Printer size={16} /> Print
        </button>
        <div style={{ flex: 1 }} />
        <button className="btn" onClick={() => run("file.options")}>
          <Settings size={16} /> Options
        </button>
        <button className="btn" onClick={() => run("help.about")}>
          <Info size={16} /> About
        </button>
      </nav>
      <main className="backstage-main">
        {page === "home" ? (
          <>
            <h2>New</h2>
            <div className="tpl-grid">
              {TEMPLATES.map((t) => (
                <button key={t.name} className="tpl" onClick={() => newDocument(t.html, t.name === "Blank document" ? "Document1" : t.name)}>
                  <div className="thumb" style={{ whiteSpace: "pre-wrap" }}>
                    {t.thumb}
                  </div>
                  {t.name}
                </button>
              ))}
            </div>
            <h2 style={{ marginTop: 32 }}>Recent</h2>
            {!isTauri() ? <div className="muted">Recent files are available in the desktop app.</div> : null}
            {isTauri() && recent.length === 0 ? <div className="muted">Files you open will appear here.</div> : null}
            {recent.map((p) => (
              <button key={p} className="recent-item" onClick={() => openFile(p)}>
                <Clock size={16} className="muted" />
                <div>
                  <div>{baseName(p)}</div>
                  <div className="small muted">{p}</div>
                </div>
              </button>
            ))}
          </>
        ) : (
          <>
            <h2>Export</h2>
            {[
              ["file.exportPdf", "PDF", "Print to PDF with your page setup"],
              ["file.exportDocx", "Word Document (.docx)", "Opens in Microsoft Word, LibreOffice, Google Docs, Pages"],
              ["file.exportHtml", "Web Page (.html)", "A standalone web page"],
              ["file.exportMd", "Markdown (.md)", "Plain text with lightweight formatting"],
              ["file.exportTxt", "Plain Text (.txt)", "Text only, no formatting"],
            ].map(([id, label, desc]) => (
              <button key={id} className="recent-item" onClick={() => run(id)}>
                <FileText size={18} className="muted" />
                <div>
                  <div>{label}</div>
                  <div className="small muted">{desc}</div>
                </div>
              </button>
            ))}
          </>
        )}
      </main>
    </div>
  );
}
