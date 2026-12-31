import { useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { diffPreview } from "../lib/utils";
import { Button } from "../ui/primitives";
import { Dialog } from "../ui/overlay";

export type Choice = "local" | "remote" | "both";
export type Item = {
  path: string; body: string; version: number; updated?: string;
  remoteBody: string; remoteVersion?: number; remoteRevision: string;
  metadata?: "ai_preferences" | "workspace" | "tag"; revision?: string;
  deletion?: boolean; archiveOnly?: boolean; missingChat?: boolean;
  chatRevision?: string; deleteBase?: string; pendingChat?: boolean;
  moveTarget?: string; moveName?: string; anchor?: string | null;
  conversation?: boolean; workspaceName?: string; device?: string;
};
export type Review = { kind: "review"; proof: string; items: Item[] };
const labels = { local: "保留本機", remote: "採用雲端", both: "兩份都保留" };
function choiceLabel(item: Item, choice: Choice) {
  if (item.missingChat) return choice === "local" ? "保留本機變更紀錄並完成同步" : "採用雲端刪除，不保留紀錄副本";
  if (!item.deletion) return labels[choice];
  if (choice === "remote") return "接受刪除，不留副本";
  return item.archiveOnly ? "保留訊息文字並套用刪除" : "另存整段對話並套用刪除";
}
const choices = Object.keys(labels) as Choice[];
const row = { display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" } as const;
const text = { whiteSpace: "pre-wrap", overflowWrap: "anywhere", margin: 0, fontSize: 13 } as const;

const fields: Record<string, string> = {
  profile: "個人資料（與偏好一併選擇）", fileLimits: "檔案限制", defaultModel: "預設模型", notesEnabled: "使用筆記", webEnabled: "網路搜尋",
  temperature: "溫度", maxTokens: "最大 Token 數", maxToolCalls: "工具呼叫上限",
  systemInstructions: "系統指令", name: "名稱", description: "說明",
  descriptionMd: "說明", aliases: "別名", version: "版本", status: "狀態",
};

function FieldDiff({ item }: { item: Item }) {
  const local = JSON.parse(item.body);
  const remote = JSON.parse(item.remoteBody);
  const show = (value: unknown) => typeof value === "boolean" ? (value ? "開啟" : "關閉") : JSON.stringify(value);
  const render = (key: string, value: unknown) => {
    if (key !== "profile") return show(value);
    const profile = value as { name: string; avatar: string } | undefined;
    if (!profile) return "未提供個人資料";
    return <>{profile.name || "你"} {profile.avatar ? <img alt="頭像" width={48} height={48} src={"data:image/png;base64," + profile.avatar} /> : "預設頭像"}</>;
  };
  return <dl>{Object.keys(fields).filter(key => show(local[key]) !== show(remote[key])).map(key =>
    <div key={key} style={{ marginBottom: 12 }}>
      <dt><strong>{fields[key]}</strong></dt>
      <dd style={text}>本機　{render(key, local[key])}</dd>
      <dd style={text}>雲端　{render(key, remote[key])}</dd>
    </div>)}</dl>;
}

function Compare({ item }: { item: Item }) {
  const [tab, setTab] = useState("差異比較");
  const [page, setPage] = useState(0);
  if (item.deletion) return <section style={{ minWidth: 0, overflowWrap: "anywhere" }}>
    <h3>{item.workspaceName} / {item.path}</h3>
    {item.device && <p className="card-desc">雲端來源裝置　{item.device}</p>}
    <h4>雲端</h4>
    <pre style={{ ...text, maxHeight: "24vh", overflow: "auto" }}>{item.remoteBody}</pre>
    {item.deleteBase && <p className="card-desc">刪除基準　{item.deleteBase}</p>}
    <h4>本機</h4>
    {item.chatRevision && <p className="card-desc">目前版本　{item.chatRevision}</p>}
    {item.deleteBase && item.chatRevision && item.deleteBase !== item.chatRevision &&
      <p>本機版本與雲端刪除基準不同。</p>}
    <pre style={{ ...text, overflow: "auto", maxHeight: "40vh", padding: 12, border: "1px solid currentColor", borderRadius: 8 }}>{item.body || "沒有可顯示的訊息"}</pre>
  </section>;
  const lines = !item.metadata && tab === "差異比較" && item.body !== item.remoteBody ? diffPreview(item.body, item.remoteBody) : [];
  const pageSize = 300;
  const local = (item.metadata ? "本機 " + item.revision : item.conversation ? "本機對話" : "本機 v" + item.version) + (item.updated ? " · " + new Date(item.updated).toLocaleString() : "");
  const remote = "雲端 " + (item.remoteVersion ? "v" + item.remoteVersion : item.remoteRevision);
  return <div style={{ minWidth: 0 }}>
    <h3 style={{ overflowWrap: "anywhere" }}>{item.workspaceName && item.workspaceName + " / "}{item.path}</h3>
    <p className="card-desc">{local}　／　{remote}</p>
    {item.device && <p className="card-desc" style={{ overflowWrap: "anywhere" }}>雲端來源裝置　{item.device}</p>}
    <div style={row}>{["差異比較", "本機全文", "雲端全文", "並排"].map(t =>
      <Button key={t} size="sm" variant={tab === t ? "primary" : "ghost"} onClick={() => setTab(t)}>{t}</Button>)}</div>
    {lines.length > pageSize && <div style={row}>
      <Button size="sm" disabled={!page} onClick={() => setPage(page - 1)}>上一頁</Button>
      差異 {page + 1} / {Math.ceil(lines.length / pageSize)}
      <Button size="sm" disabled={(page + 1) * pageSize >= lines.length} onClick={() => setPage(page + 1)}>下一頁</Button>
    </div>}
    <div key={tab + page} style={{ overflow: "auto", maxHeight: "40vh", padding: 12, marginBlock: 10, border: "1px solid currentColor", borderRadius: 8 }}>
      {tab === "差異比較" && item.metadata ? <FieldDiff item={item} /> : tab === "差異比較" ? <>
        <p className="card-desc">− 本機　＋ 雲端</p>
        {item.body === item.remoteBody ? <p>兩端內容相同</p> : <pre style={text}>{lines.slice(page * pageSize, (page + 1) * pageSize).map((line, i) =>
          <span key={i} style={{ background: line.kind === "added" ? "#25a66a33" : line.kind === "removed" ? "#e0585833" : undefined }}>
            {line.kind === "added" ? "+ " : line.kind === "removed" ? "− " : "  "}{line.text}{"\n"}
          </span>)}</pre>}
      </> : tab === "並排" ? <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
        <pre style={text}>本機{"\n"}{item.body}</pre><pre style={text}>雲端{"\n"}{item.remoteBody}</pre>
      </div> : <pre style={text}>{tab === "本機全文" ? item.body : item.remoteBody}</pre>}
    </div>
  </div>;
}

export function SyncReview({ upload, review, apply, busy, close, message }: {
  upload?: boolean; review: Review; apply: (values: Choice[]) => void; busy: boolean; close: () => void; message: string;
}) {
  const { items } = review;
  const [index, setIndex] = useState(0);
  const [values, setValues] = useState<(Choice | null)[]>(() => items.map(() => null));
  const item = items[index];
  const remaining = values.filter(c => !c).length;
  return <Dialog size="xl" eyebrow={upload ? "手動上傳" : "手動下載"} title={item ? "同步衝突 " + (index + 1) + " / " + items.length : "確認處理方式"}
    onClose={() => { if (!busy) close(); }} footer={<>
      <Button disabled={busy} onClick={close}>稍後處理</Button>
      {index > 0 && <Button disabled={busy} onClick={() => setIndex(index - 1)}>上一筆</Button>}
      {item ? <Button variant="primary" disabled={!values[index]} onClick={() => setIndex(index + 1)}>
        {index === items.length - 1 ? "檢視摘要" : "下一筆"}</Button> :
        <Button variant="primary" disabled={busy || !!remaining} onClick={() => apply(values as Choice[])}>{upload ? "確認套用並繼續上傳" : "確認套用"}</Button>}
    </>}>
    {message && <p role="status">{message}</p>}
    {item ? <>
      {item.moveTarget && <p>跨工作區移動　{item.workspaceName} → {item.moveName}
        {item.anchor != null && <>（連同錨定對話「{item.anchor}」）</>}</p>}
      <Compare key={index} item={item} />
      <div style={row}>{choices.filter(c => c !== "both" || (!item.conversation && !item.metadata && !item.moveTarget)).map(c =>
        <label key={c}><input type="radio" name="sync-choice" checked={values[index] === c}
          onChange={() => setValues(values.map((old, i) => i === index ? c : old))} /> {choiceLabel(item, c)}</label>)}</div>
      {item.missingChat ? <p className="card-desc">兩端都已刪除。兩種選擇都會結清所列待上傳紀錄。保留的差異可在「本機衝突紀錄」查閱，無法還原已刪除的對話。</p> :
      item.deletion ? <p className="card-desc">{item.archiveOnly
        ? "兩種選擇都會刪除整個工作區。保留的文字只可在「本機衝突紀錄」查閱。"
        : "兩種選擇都會套用雲端刪除。副本保留本機問答及回覆分支，不複製用量、工具紀錄或提案。要維持現狀，請選「稍後處理」。"}</p> :
      <p className="card-desc">{item.moveTarget ? "保留本機會保留原工作區及本機內容。採用雲端會移至目標工作區並使用雲端內容。" : item.metadata ? "整筆採用所選版本。" : item.conversation ? "對話資料整組選擇，不自動合併。" : "保留兩份會在原路徑採用雲端版，將本機版另存副本。"}</p>}
      <p className="card-desc">{upload ? "確認後會連續分批上傳本機變更。" : "保留的本機變更需稍後手動上傳。"}</p>
    </> : items.map((entry, i) => <div key={i} style={row}>
      <Button disabled={busy} onClick={() => setIndex(i)}>修改</Button>
      <span style={{ overflowWrap: "anywhere" }}>{entry.workspaceName && entry.workspaceName + " / "}{entry.path}{entry.moveTarget && " → " + entry.moveName} · {choiceLabel(entry, values[i]!)}</span>
    </div>)}
  </Dialog>;
}

type History = { key: string; local: Item; remoteBody: string; remoteRevision: string };
export function SyncHistory() {
  const [record, setRecord] = useState<History | null>(null);
  const [offset, setOffset] = useState(0);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  async function load(at: number, copy = false, remote = false) {
    setBusy(true);
    try {
      const data = await invoke<History | string | null>("sync_history", { offset: at, copy: copy ? record?.key : null, remote });
      if (typeof data === "string") setMessage("已另存為 " + data + "，請從頭像選單選擇「重新載入本機資料」。");
      else if (!data) setMessage("沒有更多衝突紀錄。");
      else { setRecord(data); setOffset(at); setMessage(""); }
    } catch (e) { setMessage(String(e)); }
    finally { setBusy(false); }
  }
  return record ? <Dialog title="本機衝突紀錄" size="xl" onClose={() => { if (!busy) setRecord(null); }}
    footer={<Button disabled={busy} onClick={() => setRecord(null)}>關閉</Button>}>
    <div style={row}>
      <Button disabled={busy || !offset} onClick={() => void load(offset - 1)}>較新</Button>
      <Button disabled={busy} onClick={() => void load(offset + 1)}>較舊</Button>
    </div>
    <Compare key={record.key} item={{ ...record.local, remoteBody: record.remoteBody, remoteRevision: record.remoteRevision }} />
    {!record.local.metadata && !record.local.conversation && <div style={row}>
      <Button disabled={busy} onClick={() => void load(offset, true)}>另存本機版</Button>
      <Button disabled={busy} onClick={() => void load(offset, true, true)}>另存雲端版</Button>
    </div>}
    <p role="status">{message}</p>
  </Dialog> : <><Button disabled={busy} onClick={() => void load(0)}>本機衝突紀錄</Button><span role="status">{message}</span></>;
}
