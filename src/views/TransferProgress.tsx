import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Button } from "../ui/primitives";

export type Stats = { elapsed: number; transferred: number };
type Snapshot = Stats & {
  connectionId:string; driveRequests?:number; canSkipVectors?:boolean; skippingVectors?:boolean; item?: [number,number,string]; phase: string; bytes: number; total: number | null; count: number;
  canCancel: boolean; cancelled: boolean; idle: number;
};
const bytes = (n: number) => n >= 1e6 ? (n / 1e6).toFixed(2) + " MB" :
  n >= 1000 ? (n / 1000).toFixed(1) + " KB" : n + " B";
const elapsed = (ms: number) => Math.floor(ms / 60000) + ":" + String(Math.floor(ms / 1000) % 60).padStart(2, "0");
export const summaryText = (s: Stats) => "合計收送 " + bytes(s.transferred) + "，耗時 " + elapsed(s.elapsed) + "。";

export function TransferProgress({ id, sites }: { id: string; sites?: {connectionId:string;name:string}[] }) {
  const [state, setState] = useState<Snapshot>();
  const [rate, setRate] = useState(0);
  const [warning, setWarning] = useState("");
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const samples: Snapshot[] = [];
    async function poll() {
      try {
        const next = await invoke<Snapshot | null>("sync_progress", { id, cancel: false });
        if (!active) return;
        if (!next) {setState(undefined);return;}
        if(samples[0]?.connectionId!==next.connectionId)samples.length=0;
        setWarning("");
        samples.push(next);
        while (samples.length > 1 && samples[0].elapsed < next.elapsed - 5000) samples.shift();
        const dt = next.elapsed - samples[0].elapsed;
        setRate(dt >= 1000 && next.idle < 2 ? 1000 * (next.transferred - samples[0].transferred) / dt : 0);
        setState(next);
      } catch {
        if (active) setWarning("暫時無法讀取進度，正在重試。");
      } finally {
        if (active) timer = setTimeout(poll, 300);
      }
    }
    void poll();
    return () => { active = false; clearTimeout(timer); };
  }, [id]);
  if (!state) return <span role="status">{warning || "等待原生確認…"}</span>;
  const { total, phase, idle, canCancel, cancelled } = state;
  const known = total !== null && total > 0;
  const percent = known ? Math.min(100, Math.floor(state.bytes * 100 / total)) : undefined;
  return <div style={{ display: "grid", gap: 8, fontVariantNumeric: "tabular-nums" }}>
    {sites && <span>{sites.find(s=>s.connectionId===state.connectionId)?.name}</span>}
    <strong role="status">{cancelled ? "正在停止同步…" : state.skippingVectors ? "正在停止本站向量同步…" : phase}{known && " · " + percent + "%"}</strong>
    {state.item && <span style={{overflowWrap:"anywhere"}}>已處理 {state.item[0]} / {state.item[1]} · {state.item[2]}</span>}
    <progress aria-label={phase} style={{ width: "100%", accentColor: "var(--accent)" }} max={known ? total : 1} value={known ? state.bytes : undefined} />
    {(known || state.bytes > 0) && <span>本次請求　{bytes(state.bytes)}{known && " / " + bytes(total)}</span>}
    {!!state.driveRequests && <span>已完成 {state.driveRequests} 次雲端請求（含查詢與驗證）</span>}
    <span>合計收送 {bytes(state.transferred)} · 已經過 {elapsed(state.elapsed)}</span>
    {rate > 0 && state.bytes > 0 && <span>{bytes(rate)}/s
      {known && total > state.bytes && " · 本次請求約剩 " + Math.ceil((total - state.bytes) / rate) + " 秒"}</span>}
    {idle >= 5 && <span role="status">{idle >= 30 ? "長時間未收到新進度" : idle >= 15 ? "處理時間較長" : "等待進度更新"}，上次更新為 {idle} 秒前。</span>}
    {warning && <span>{warning}</span>}
    {state.canSkipVectors && <Button onClick={() => void invoke("sync_progress", { id, cancel: false, skipVectorsFor: state.connectionId }).catch(() => setWarning("無法停止本站向量同步，請稍後重試。"))}>停止本站向量同步</Button>}
    {canCancel && <Button onClick={() => void invoke("sync_progress", { id, cancel: true }).catch(() => setWarning("無法送出取消要求，請稍後重試。"))}>取消同步</Button>}
  </div>;
}
