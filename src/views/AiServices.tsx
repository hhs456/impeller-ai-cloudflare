import { invoke } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";
import { restoreWork } from "../lib/restore-work";
import type { AppController } from "../lib/useApp";
import { Button } from "../ui/primitives";

type Account = [id: string, provider: string, name: string, auth: string, configured: boolean];
type Services = { accounts: Account[]; routes: [string, string, string, string][] };
const request = (input: Record<string, string>) => restoreWork.run(async () => {
  const reply = await invoke<{status: number; body: Services & {error?: string}}>("local_api_request", {
    path: "/api/settings/ai-services", method: "POST", body: JSON.stringify(input)
  });
  if (reply.status !== 200 || !reply.body.accounts) throw new Error(reply.body.error || "無法讀取本機連線");
  return reply.body;
});

export function AiServices({ app }: { app: AppController }) {
  const [data, setData] = useState<Services>();
  const [busy, setBusy] = useState("");
  const [message, setMessage] = useState("");
  const [id, setId] = useState("");
  const [provider, setProvider] = useState("openrouter");
  const [name, setName] = useState("");
  const [key, setKey] = useState("");
  const [scope, setScope] = useState("");
  const current = scope === "@chat";
  const workspace = current ? app.workspaceId : scope;
  const conversation = current ? app.conversationId : "";
  const reset = () => { setId(""); setKey(""); setName(""); };

  useEffect(() => {
    let active = true;
    request({}).then(result => { if (active) setData(result); })
      .catch(() => { if (active) setMessage("無法載入本機連線，請確認裝置安全儲存區可用。"); });
    return () => { active = false; };
  }, [app.bootstrap?.settings.credentials.openrouter.masked, app.bootstrap?.settings.credentials.tavily.masked]);

  async function run(op: string, values: Record<string, string>) {
    setBusy(op);
    setMessage("");
    try {
      const result = await request({ op, ...values });
      setData(result);
      if (op !== "assign") reset();
      const router = result.accounts.some(a => ["openrouter", "openai", "chatgpt"].includes(a[1]) && a[4]);
      const web = result.accounts.some(a => a[1] !== "chatgpt" && a[4] && (a[0] === "tavily.active" ||
        result.routes.some(r => r[2] === "search" && (r[3] === a[0] || (r[3] === "follow" && ["openai","openrouter"].includes(a[1]))))));
      app.setBootstrap(old => {
        if (!old) return old;
        const credentials = old.settings.credentials;
        return { ...old, settings: { ...old.settings, credentials: {
          openrouter: { ...credentials.openrouter, available: router },
          tavily: { ...credentials.tavily, available: web }
        } } };
      });
      window.dispatchEvent(new Event("ai-services-changed"));
      if (op === "assign" && values.feature === "chat") void app.refreshModelCatalog();
      if (op === "login" && provider === "chatgpt" && !localStorage.getItem("chatgpt-plan-welcome")) {
        window.alert("符合資格的對話將使用你的 ChatGPT 方案額度或點數，可在 ChatGPT 設定管理用量。");
        localStorage.setItem("chatgpt-plan-welcome","1");
      }
      setMessage(op === "remove" ? "已從裝置解除，請另至供應商撤銷金鑰。" : "已儲存。下次請求使用新設定。");
    } catch (error) {
      setMessage(typeof error === "string" ? error : "無法完成操作，請確認連線與授權。");
    } finally { setBusy(""); }
  }

  return <section className="card ai-services">
    <header className="card-head"><h2>AI 服務與帳號</h2></header>
    <p>連線只儲存在此裝置。原有金鑰仍可在下方管理。登入與手動金鑰各自計費，請勿在對話貼上金鑰。</p>
    {data && <fieldset disabled={!!busy}>
      {data.accounts.map(([account, service, label, auth, ready]) =>
        <div className="service-row" key={account}>
          <span>{label} · {service} · {auth === "login" ? "登入" : "API Key"}{!ready && "（未設定）"}</span>
          {account.startsWith("ai.") && <>
            <Button onClick={() => { setName(label); setId(account); setProvider(service); setKey(""); }}>管理</Button>
            <Button onClick={() => {
              void run("remove", { id: account });
            }}>解除連線</Button>
          </>}
        </div>)}
      <h3>{id ? "管理連線" : "新增連線"}</h3>
      <div className="service-row">
        <select aria-label="供應商" value={provider} disabled={!!id} onChange={e => { setProvider(e.target.value); setKey(""); }}>
          <option value="openrouter">OpenRouter</option><option value="chatgpt">ChatGPT 方案</option><option value="openai">OpenAI API</option><option value="brave">Brave Search</option><option value="tavily">Tavily</option>
        </select>
        <input aria-label="連線名稱" placeholder="連線名稱" maxLength={60} value={name} onChange={e => setName(e.target.value)} />
        {id && <><Button disabled={!name.trim()} onClick={() => void run("rename", { id, provider, name })}>儲存名稱</Button><Button onClick={reset}>取消管理</Button></>}
      </div>
      {provider === "openrouter" && <Button disabled={!name.trim()} onClick={() => void run("login", { id, provider, name })}>使用 OpenRouter 登入</Button>}
      {provider === "chatgpt" && <>
        <Button disabled={!name.trim()} onClick={() => void run("login", {id, provider, name})}>使用 ChatGPT 登入</Button>
        <small>需另行授權方案用量，取得更新授權後會在使用前自動續期，失效時請重新登入。相容模型可使用工具，方案內搜尋未開放。可另選獨立搜尋連線。</small>
      </>}
      {provider !== "chatgpt" && <div className="service-row">
        <input type="password" aria-label="API Key" autoComplete="off" value={key} placeholder="API Key" onChange={e => setKey(e.target.value)} />
        <Button disabled={!key.trim() || !name.trim()} onClick={() => { void run("save", { id, provider, name, key }); setKey(""); }}>測試並儲存 API Key</Button>
      </div>}
      <small>{provider === "chatgpt" ? "" : provider === "openai" ? "OpenAI API 另行計費，與 ChatGPT 方案無關。相容模型可使用工具。" : provider === "openrouter" ? "登入時請在瀏覽器確認額度上限。更新連線會替換本機憑證。" : "測試會送出一次搜尋，可能消耗額度。"}</small>
      <h3>功能連線</h3>
      <label>適用範圍<select value={scope} onChange={e => setScope(e.target.value)}>
        <option value="">裝置預設</option>
        {app.bootstrap?.workspaces.map(w => <option value={w.id} key={w.id}>{w.name}</option>)}
        {app.conversationId && app.workspaceId && <option value="@chat">目前對話</option>}
      </select></label>
      {Object.entries({ chat: "對話", index: "向量索引", search: "網路搜尋", mode: "搜尋模式" }).map(([feature, label]) => {
        if (current && feature !== "chat") return null;
        const selected = data.routes.find(([w,c,f]) => w === workspace && c === conversation && f === feature)?.[3] ?? "";
        if (feature === "mode") return <label key={feature}>{label}
          <select value={selected} onChange={e => void run("assign", { workspace, conversation, feature, id: e.target.value })}>
            <option value="">{scope ? "沿用裝置設定" : "預設（依對話開關）"}</option>
            <option value="auto">AI 判斷（依對話開關）</option>
            <option value="ask">逐次詢問（需工具支援）</option>
            <option value="manual">僅手動開啟對話搜尋時</option>
          </select>
        </label>;
        const search = feature === "search";
        return <label key={feature}>{label}
          <select value={selected} onChange={e => void run("assign", { workspace, conversation, feature, id: e.target.value })}>
            <option value="">{scope ? "沿用上層設定" : search ? "原有 Tavily" : "原有 OpenRouter"}</option>
            {search && <><option value="off">關閉</option><option value="follow">跟隨對話連線</option></>}
            {selected && !["off","follow"].includes(selected) && !data.accounts.some(a => a[0] === selected) && <option disabled value={selected}>連線已解除，請改選</option>}
            {data.accounts.filter(a => search ? a[1] !== "chatgpt" : ["openrouter","openai"].includes(a[1]) || (feature === "chat" && a[1] === "chatgpt")).map(([value, service, title,, ready]) =>
              <option key={value} disabled={!ready} value={value}>{title} · {service}{!ready && "（未設定）"}</option>)}
          </select>
        </label>;
      })}
      <small>變更立即儲存。對話與索引分別傳送聊天內容與筆記片段。切換帳號不重建索引。OpenAI API 索引僅支援 OpenAI 的 text-embedding-3-small、3-large 和 ada-002，沿用相同模型的向量。搜尋依對話開關及本輪授權，OpenRouter 搜尋會將查詢交給 GPT-4o mini 與 Exa，OpenAI API 搜尋使用 GPT-4.1 mini，可能另收模型及搜尋費。模型目錄依目前對話連線載入。</small>
    </fieldset>}
    {busy === "login" && <Button onClick={() => void request({op:"cancel"}).catch(() => {})}>取消登入</Button>}
    <div role="status">{busy === "login" ? "請在系統瀏覽器完成授權…" : busy ? "處理中…" : message}</div>
  </section>;
}

type Service = { name: string; provider?: string };
type Active = { chat: Service; index: Service; web: Service };

export function ActiveServices({ workspace, conversation, refresh }: { workspace: string; conversation: string; refresh: () => Promise<void> }) {
  const [services, setServices] = useState<Active>();
  useEffect(() => {
    let generation = 0;
    function load() {
      const current = ++generation;
      setServices(undefined);
      void restoreWork.run(() => invoke<{body: Active}>("local_api_request", {
        path: "/api/settings/ai-services", method: "POST", body: JSON.stringify({ op: "active", workspace, conversation })
      })).then(({body}) => { if (current === generation && body.chat) {
        setServices(body);
        if (body.chat.provider) void refresh();
      } }).catch(() => {});
    }
    load();
    window.addEventListener("ai-services-changed", load);
    return () => { generation++; window.removeEventListener("ai-services-changed", load); };
  }, [workspace, conversation, refresh]);
  if (!services) return null;
  const { chat, index, web } = services;
  return <small style={{padding:"4px 12px", overflowWrap:"anywhere", lineHeight:1.5}}>
    對話 {chat.name} · 索引 {index.name} · 搜尋設定 {web.name}
    {chat.provider === "chatgpt" && <> · 使用 ChatGPT 方案 <button type="button" onClick={() => void invoke("open_web_url", { url: "https://chatgpt.com/settings/usage" })}>管理用量</button></>}
    {chat.provider === "openai" && " · OpenAI API 另行計費"}
    {["openai","chatgpt"].includes(chat.provider ?? "") && " · 工具依模型支援，寫入需確認"}
  </small>;
}
