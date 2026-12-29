import { useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Button } from "../ui/primitives";
import { TransferProgress } from "./TransferProgress";
import { errors } from "../lib/sync-settings";

type Site = {
  connectionId: string; name: string; account: string; endpoint: string;
  vectors: boolean; selected: boolean; primary: boolean; authorized: boolean; pending: number;
};
type Result = { id: string; message: string; state: string; received: number };
type Snapshot = {
  dataset: string; sites: Site[]; failed: string[]; operationId: string;
  results: Result[]; message: string;
};

export function SyncSimulation() {
  const [session, setSession] = useState<Snapshot>();
  const [active, setActive] = useState("");
  const [message, setMessage] = useState("");
  const [source, setSource] = useState("");
  const [results, setResults] = useState<Record<string, Result>>({});
  const [names, setNames] = useState<Record<string, string>>({});
  const [account, setAccount] = useState("");
  const [location, setLocation] = useState("");
  const [name, setName] = useState("");
  const sites = session?.sites ?? [];
  const selected = sites.filter(s => s.selected).map(s => s.connectionId);
  const primary = sites.find(s => s.primary);
  const canRetry = session?.failed.length && session.failed.every(id => selected.includes(id));

  async function run(action: string, args: Record<string, unknown> = {}) {
    if (active) return;
    const operationId = crypto.randomUUID();
    setActive(operationId);
    setMessage("");
    try {
      const next = await invoke<Snapshot>("simulate_sync", { operationId, request: { action, ...args } });
      if (next.operationId !== operationId) throw new Error("scope");
      setSession(next);
      setMessage(next.message);
      if (action === "add") { setLocation(""); setName(""); }
      if (action === "list" || action === "switch" || action === "download" || !next.sites.some(s => s.connectionId === source)) {
        setSource(next.sites.find(s => s.primary)?.connectionId ?? "");
      }
      setResults(prior => ({
        ...(action === "retry" || action === "select" || action === "edit" ? prior : {}),
        ...Object.fromEntries(next.results.map(result => [result.id, result])),
      }));
    } catch (e) {
      setMessage(String(e) === "empty_site" ? "請先手動上傳，建立此站的第一個版本。" :
        String(e) === "cancelled" ? "已取消，保留原有結果。" :
        errors[String(e)] ?? "請核對模擬站名稱、帳號和位置，並確認授權。");
    } finally { setActive(""); }
  }

  return <details onToggle={event => {
    if (event.currentTarget.open) {
      setSource(primary?.connectionId ?? "");
      if (!session) void run("list");
    }
  }}>
    <summary>開發版多站同步演練</summary>
    <p>只使用記憶體內的合成資料，關閉應用程式即清除。請使用虛構名稱，不要輸入憑證。</p>
    <fieldset disabled={!!active} style={{ border: 0, padding: 0, minWidth: 0, display: "grid", gap: 12 }}>
      {session && <small style={{ overflowWrap: "anywhere" }}>演練資料集　{session.dataset}</small>}
      {sites.map(s => {
        const id = s.connectionId;
        const result = results[id];
        const edit = (authorized: boolean) => void run("edit", { id, name: names[id] ?? s.name, authorized });
        return <section className="card settings-stack" key={id} style={{ overflowWrap: "anywhere" }}>
          <strong>{s.primary ? "主站" : "備援"}　{s.name} · {s.account} / {s.endpoint}</strong>
          <span>待傳 {s.pending} 項　{s.authorized ? "已授權" : "授權已撤銷"}</span>
          {sites.some(other => other !== s && other.account === s.account) && <small>與其他站共用帳號，帳號失效可能同時影響多站。</small>}
          <label><input type="checkbox" checked={s.selected}
            onChange={e => void run("select", { id, selected: e.target.checked })} /> 上傳至此站</label>
          <label><input type="radio" name="simulation-source" checked={id === source}
            disabled={!s.authorized} onChange={() => setSource(id)} /> 從此站下載</label>
          {result && <span role="status">{result.received > 0 && `已下載 ${result.received} 項。`}{result.message}</span>}
          <details>
            <summary>管理連線</summary>
            <label><input type="checkbox" checked={s.vectors} onChange={e=>void run("vectors",{id,enabled:e.target.checked})}/> 同步語意向量</label>
            <Button disabled={!s.authorized} onClick={()=>void run("checkpoint",{id})}>建立模擬站基準</Button>
            <Button disabled={!s.authorized} onClick={()=>void run("compact",{id})}>預覽模擬站整併</Button>
            <label>站名<input value={names[id] ?? s.name} onChange={e => setNames({ ...names, [id]: e.target.value })} /></label>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
              <Button onClick={() => edit(s.authorized)}>儲存名稱</Button>
              <Button onClick={() => edit(!s.authorized)}>{s.authorized ? "撤銷授權" : "重新授權"}</Button>
              <Button onClick={() => void run("switch", { id: s.primary ? null : id })}>{s.primary ? "預覽停用主站" : "預覽切換主站"}</Button>
              <Button onClick={() => void run("offline", { id })}>模擬下次查詢離線</Button>
              <Button disabled={!s.authorized} onClick={() => void run("peer", { id })}>模擬遠端新增</Button>
              <Button disabled={!s.authorized} onClick={() => void run("replay", { id, release: false })}>重建重播資料</Button>
              <Button disabled={!s.authorized} onClick={() => void run("replay", { id, release: true })}>核對並回收重播資料</Button>
              {!s.primary && <Button onClick={() => void run("remove", { id })}>移除連線</Button>}
            </div>
          </details>
        </section>;
      })}
      <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
        <Button disabled={!selected.length} onClick={() => void run("upload", { ids: selected })}>手動上傳</Button>
        <Button disabled={!canRetry} onClick={() => void run("retry")}>只重試失敗站</Button>
        <Button disabled={!sites.some(s => s.connectionId === source && s.authorized)} onClick={() => void run("download", { id: source })}>手動下載</Button>
        <Button onClick={() => void run("sample")}>新增合成筆記</Button>
      </div>
      <details>
        <summary>新增模擬站</summary>
        <div className="settings-stack">
          <label>站名<input value={name} onChange={e => setName(e.target.value)} /></label>
          <label>模擬帳號<input value={account} onChange={e => setAccount(e.target.value)} /></label>
          <label>位置<input value={location} onChange={e => setLocation(e.target.value)} /></label>
          <Button disabled={!name.trim() || !account.trim() || !location.trim()} onClick={() => void run("add", { name, account, location })}>新增連線</Button>
        </div>
      </details>
    </fieldset>
    {active && <TransferProgress key={active} id={active} />}
    <p role="status">{message}</p>
  </details>;
}
