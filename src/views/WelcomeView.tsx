import { ArrowRight, BookOpen, FolderPlus, NotebookPen } from "lucide-react";
import { useState } from "react";
import type { FormEvent } from "react";
import { Button } from "../ui/primitives";
import type { AppController } from "../lib/useApp";
import { WelcomeLanding } from "./WelcomeLanding";

export function WelcomeView({ app }: { app: AppController }) {
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!name.trim()) return;
    setBusy(true);
    await app.createWorkspaceWithName(name);
    setBusy(false);
  };

  const workspaceSection = !!app.bootstrap?.workspaces.length && <section className="home-workspaces" aria-labelledby="home-workspaces-title">
    <div className="home-workspaces-head">
      <div><span>你的工作區</span><h2 id="home-workspaces-title">選擇一個空間，繼續整理。</h2></div>
      <div className="home-workspace-actions">
        <button type="button" className="home-create-workspace" onClick={() => void app.createWorkspace()}>
          <FolderPlus size={16} aria-hidden="true" />建立工作區
        </button>
        {import.meta.env.MODE === "native" && <button type="button" className="home-create-workspace" onClick={() => app.setGuide("")}>
          <BookOpen size={16} aria-hidden="true" />操作指南
        </button>}
      </div>
    </div>
    <div className="home-workspace-grid">
      {app.bootstrap.workspaces.map((workspace) => <a key={workspace.id} className="home-workspace-card"
        href={`/w/${encodeURIComponent(workspace.id)}`} onClick={(event) => {
          if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
          event.preventDefault();
          void app.switchWorkspace(workspace.id);
        }}>
        <span className="home-workspace-mark"><NotebookPen size={18} strokeWidth={1.8} aria-hidden="true" /></span>
        <strong>{workspace.name}</strong>
        {workspace.description && <span className="home-workspace-description">{workspace.description}</span>}
        <span className="home-workspace-count"><b>{workspace.note_count ?? 0}</b> 篇筆記 <ArrowRight size={15} aria-hidden="true" /></span>
      </a>)}
    </div>
  </section>;

  return (
    <WelcomeLanding
      action={
        <>
          <form className="welcome-form" onSubmit={(event) => void submit(event)}>
            <input
              value={name}
              maxLength={80}
              placeholder={app.bootstrap?.workspaces.length ? "建立另一個工作區" : "為第一個工作區取個名字"}
              aria-label="工作區名稱"
              onChange={(event) => setName(event.target.value)}
            />
            <Button type="submit" variant="primary" size="lg" loading={busy} disabled={!name.trim()} trailing={<ArrowRight size={16} strokeWidth={2.2} aria-hidden="true" />}>
              {app.bootstrap?.workspaces.length ? "建立工作區" : "開始"}
            </Button>
          </form>
          <small className="welcome-hint">建立後即可新增筆記、匯入 Logseq 輸出的 Markdown ZIP。</small>
        </>
      }
      workspaceSection={workspaceSection}
    />
  );
}
