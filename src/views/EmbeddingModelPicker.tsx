import { useEffect, useState } from "react";
import { api } from "../lib/api";
import type { SemanticStatus } from "../lib/semantic-batch";
import { Button } from "../ui/primitives";

type Model = { id: string; name: string; price: number | null };
const catalog = "/api/settings/embedding-models";

export function EmbeddingModelPicker({ status, disabled, apply, onDraft, connection, localModel }: {
  localModel?: string;
  connection?: {id:string;name:string};
  status: SemanticStatus;
  disabled: boolean;
  apply: (model: string) => void;
  onDraft: (id: string) => void;
}) {
  const [models, setModels] = useState<Model[]>([]);
  const [filter, setFilter] = useState("");
  const [choice, setChoice] = useState(status.model);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    void api<{ models: Model[] }>(catalog).then(data => { if (active) setModels(data.models); },
      e => { if (active) setError(e.message); }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, []);

  async function refresh() {
    setLoading(true);
    setError("");
    try {
      const data = await api<{ models: Model[] }>(catalog, { method: "POST" });
      setModels(data.models);
      if (choice !== connection?.id && !data.models.some(m => m.id === choice)) choose(status.model);
    } catch (e) {
      setError(e instanceof Error ? e.message : "無法更新模型清單。");
    } finally { setLoading(false); }
  }

  function choose(id: string) {
    setChoice(id);
    onDraft(id);
  }
  const choices = [
    ...(localModel ? [{id:localModel,name:"本機 E5 · 384 維",price:0}] : []),
    ...(connection ? [{...connection,price:null}] : []),
    ...models.filter(m=>m.id!==connection?.id && !m.id.startsWith("builtin/"))
  ];
  const selected = choices.find(m => m.id === choice);
  const term = filter.trim().toLowerCase();
  const matches = choices.filter(m => (m.id + " " + m.name).toLowerCase().includes(term));
  return <div style={{ display: "grid", gap: 8, minWidth: 0, overflowWrap: "anywhere" }}>
    <p className="card-desc">使用中　{status.model} · {status.dimensions ? status.dimensions + " 維" : "首次建立時確認維度"}</p>
    <div className="key-row">
      <input type="text" placeholder="搜尋向量模型" aria-label="搜尋向量模型" value={filter}
        disabled={disabled} onChange={e => setFilter(e.target.value)} style={{ minWidth: 0 }} />
      <Button disabled={disabled || loading} loading={loading} onClick={() => void refresh()}>更新清單</Button>
    </div>
    <select aria-label="向量模型" value={choice} disabled={disabled || loading}
      style={{ width: "100%", minWidth: 0 }} onChange={e => choose(e.target.value)}>
      {!matches.some(m => m.id === choice) && <option value={choice}>{choice}</option>}
      {matches.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
    </select>
    {term && !matches.length && <small>找不到符合的模型</small>}
    <small>{choice} · {choice===localModel ? "本機推論，無 API 費用" : selected?.price == null ? "價格未提供" :
      "每百萬輸入 token 約 US$" + Number((selected.price * 1e6).toPrecision(6))}</small>
    <p className="card-desc">更新清單只讀取 OpenRouter 公開目錄。模型設定適用本機所有工作區，相容向量可隨手動同步傳輸。切換後可手動建立，切回時可重用有效索引。</p>
    {error && <p role="alert">{error}</p>}
    {choice !== status.model && <div className="key-row">
      <Button disabled={disabled || loading} onClick={() => apply(choice)}>套用模型</Button>
      <Button disabled={disabled} onClick={() => choose(status.model)}>取消</Button>
    </div>}
  </div>;
}
