import { ChevronUp, ExternalLink, ChartColumn } from "lucide-react";
import { DeviceAccess } from "./DeviceAccess";
import { api } from "../lib/api";
import type { SettingsPayload } from "../lib/types";
import { Dialog } from "../ui/overlay";
import { usageSummary } from "../lib/usage-summary";
import { invoke } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";
import { restoreWork } from "../lib/restore-work";
import type { AppController } from "../lib/useApp";
import { Badge, Button, Field } from "../ui/primitives";

import { loginRequest, loginTicket, request, type Services } from "../lib/native-login";

export function AiServices({ app }: { app: AppController }) {
  const [data, setData] = useState<Services>();
  const [busy, setBusy] = useState("");
  const [loginProgress,setLoginProgress]=useState("");
  const [message, setMessage] = useState("");
  const [editing, setEditing] = useState(false);
  const [id, setId] = useState("");
  const [provider, setProvider] = useState("openrouter");
  const [name, setName] = useState("");
  const [key, setKey] = useState("");
  const custom = provider === "ollama" || provider === "compatible";
  const [base,setBase] = useState("");
  const [chatModel,setChatModel] = useState("");
  const [embedding,setEmbedding] = useState("");
  const [revision,setRevision] = useState("");
  const [scope, setScope] = useState("");
  const current = scope === "@chat";
  const workspace = current ? app.workspaceId : scope;
  const conversation = current ? app.conversationId : "";
  const original = id === "openrouter.active" ? "openrouter" : id === "tavily.active" ? "tavily" : undefined;
  const reset = () => { if (original) app.setCredentialKeys(old => ({...old,[original]:""})); setEditing(false); setId(""); setProvider("openrouter"); setBase(""); setEmbedding(""); setChatModel(""); setRevision(""); setKey(""); setName(""); };

  useEffect(() => {
    let active = true;
    request({}).then(result => { if (active) setData(result); })
      .catch(() => { if (active) setMessage("無法載入本機連線，請確認裝置安全儲存區可用。"); });
    return () => { active = false; };
  }, [app.bootstrap?.settings.credentials.openrouter.masked, app.bootstrap?.settings.credentials.tavily.masked, app.bootstrap?.settings.credentials.openrouter.configured, app.bootstrap?.settings.credentials.tavily.configured]);

  useEffect(()=>{
    const pending=localStorage.getItem(loginTicket);
    if(pending) void run("resume",{ticket:pending});
  },[]);

  async function run(op: string, values: Record<string, string>) {
    const login=op==="login"||op==="resume";
    const ticket=login ? (values.ticket || crypto.randomUUID()) : "";
    setBusy(login?"login":op);
    setLoginProgress("請在系統瀏覽器完成授權…");
    setMessage("");
    try {
      if (login) localStorage.setItem(loginTicket,ticket);
      const result = login ? await loginRequest(op,values,ticket,setLoginProgress) : await request({ op, ...values });
      setData(result);
      if (op !== "assign") reset();
      const router = result.accounts.some(a => ["openrouter", "openai", "chatgpt", "ollama", "compatible"].includes(a[1]) && a[4]);
      const web = result.accounts.some(a => !["chatgpt","ollama","compatible"].includes(a[1]) && a[4] && (a[0] === "tavily.active" ||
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
      setMessage(result.revoked === true ? "已解除連線並撤銷此 ChatGPT 登入授權。"
        : result.revoked === false ? "已清除本機連線，未確認遠端撤銷。請到 ChatGPT 設定解除應用程式授權。"
        : op === "remove" ? "已解除本機連線，未撤銷遠端授權。如有金鑰，請另至供應商撤銷。" : login ? "已登入並儲存。請在「功能連線」指定對話帳號，再選擇模型。" : "已儲存。下次請求使用新設定。");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : typeof error === "string" ? error : "無法完成操作，請確認連線與授權。");
    } finally {
      if(login && localStorage.getItem(loginTicket)===ticket) localStorage.removeItem(loginTicket);
      setBusy("");
    }
  }

  return <div className="ai-services">
    {busy === "login" && <Button onClick={() => void request({op:"cancel"}).catch(() => {})}>取消登入</Button>}
    <div className="card-desc" role="status">{busy === "login" ? loginProgress : busy ? "處理中…" : message}</div>
    {data && <fieldset className="settings-cols" disabled={!!busy || !!app.credentialBusy}>
      <section className="card">
        <header className="card-head">
          <div><span className="card-kicker">AI 服務與帳號</span><h2>{editing ? id ? "管理連線" : "新增連線" : "我的帳號"}</h2></div>
          {!editing && <Button variant="primary" onClick={() => { reset(); setMessage(""); setEditing(true); }}>新增連線</Button>}
        </header>
        {!editing ? <>
          <p className="card-desc">「已設定」表示本機有憑證紀錄，未確認授權是否有效。登入狀態和 API Key 不會隨筆記同步。換裝置時，請重新登入或輸入金鑰。</p>
          {data.accounts.filter(([account,,,,ready]) => account.startsWith("ai.") || ready).map(([account,service,label,auth,ready]) =>
            <div className="account-row" key={account}>
              <div><strong>{label}</strong><p className="card-desc">{service === "ollama" ? "Ollama" : service === "compatible" ? "OpenAI 相容服務" : service === "chatgpt" ? "ChatGPT" : service === "openai" ? "OpenAI API" : service === "openrouter" ? "OpenRouter" : service === "brave" ? "Brave Search" : "Tavily"} · {["ollama","compatible"].includes(service) ? "自訂端點" : auth === "login" ? "登入" : "API Key"}</p></div>
              <Badge tone={ready ? "success" : "warning"} dot>{ready ? "已設定" : "待設定"}</Badge>
              <Button onClick={() => { setMessage(""); setEditing(true); setName(label); setId(account); setProvider(service); setKey(""); }}>管理</Button>
            </div>)}
          {data.accounts.filter(([account,,,,ready]) => !account.startsWith("ai.") && !ready && data.routes.some(route => route[3] === account)).map(([account,service,label]) =>
            <Button key={account} onClick={() => { setEditing(true); setName(label); setId(account); setProvider(service); }}>重新設定{label}</Button>)}
          {!data.accounts.some(([account,,,,ready]) => account.startsWith("ai.") || ready) &&
            <p className="card-desc">尚未設定帳號。新增後，請在「功能連線」指定用途。</p>}
        </> : original ? <>
          <strong>{name}</strong>
          <Field label="API Key" htmlFor="original-key" hint={original === "tavily" ? "測試會送出一次搜尋，可能消耗額度。" : "測試通過後才會替換目前的金鑰。"}>
            <input id="original-key" type="password" autoComplete="new-password" spellCheck={false}
              placeholder={app.bootstrap?.settings.credentials[original].masked || "API Key"}
              value={app.credentialKeys[original]}
              onChange={event => {const value = event.target.value; app.setCredentialKeys(old => ({...old,[original]:value}));}} />
          </Field>
          <Button variant="primary" loading={app.credentialBusy === original}
            disabled={!app.bootstrap?.settings.encryptionConfigured || !app.credentialKeys[original].trim()}
            onClick={() => void app.saveCredential(original)}>測試並儲存 API Key</Button>
          <div className="account-actions">
            <Button onClick={reset}>返回帳號</Button>
            {app.bootstrap?.settings.credentials[original].configured &&
              <button type="button" className="danger-link" onClick={() => void app.deleteCredential(original)}>刪除金鑰</button>}
          </div>
        </> : <>
        <Field label="供應商" htmlFor="service-provider">
        <select id="service-provider" aria-label="供應商" value={provider} disabled={!!id} onChange={e => { setProvider(e.target.value); setKey(""); setBase(e.target.value === "ollama" ? "http://127.0.0.1:11434/v1" : ""); setChatModel(""); setEmbedding(""); setRevision(""); }}>
          <option value="ollama">Ollama</option><option value="compatible">OpenAI 相容服務</option><option value="openrouter">OpenRouter</option><option value="chatgpt">ChatGPT 方案</option><option value="openai">OpenAI API</option><option value="brave">Brave Search</option><option value="tavily">Tavily</option>
        </select>
        </Field>
        <Field label="連線名稱" htmlFor="service-name">
        <input id="service-name" aria-label="連線名稱" placeholder="連線名稱" maxLength={60} value={name} onChange={e => setName(e.target.value)} />
        </Field>
      {provider === "openrouter" && <Button variant="primary" disabled={!name.trim()} onClick={() => void run("login", { id, provider, name })}>使用 OpenRouter 登入</Button>}
      {provider === "chatgpt" && <>
        <Button variant="primary" disabled={!name.trim()} onClick={() => void run("login", {id, provider, name})}>使用 ChatGPT 登入</Button>
        <small>需另行授權方案用量，取得更新授權後會在使用前自動續期，失效時請重新登入。相容模型可使用工具，方案內搜尋未開放。可另選獨立搜尋連線。</small>
      </>}
      {custom && <>
        <label>API 基底網址（含 /v1）<input type="url" autoComplete="off" value={base} onChange={e=>setBase(e.target.value)} /></label>
        <small>Android 連電腦請填電腦區網 IP，127.0.0.1 指手機本身。HTTP 未加密，請只連可信服務。{id && "重新儲存會取代整組連線，請重新填寫網址、模型與選用金鑰。"}</small>
        <label>對話模型 ID<input value={chatModel} placeholder="留空自動取得清單" onChange={e=>setChatModel(e.target.value)} /></label>
        <label>向量模型 ID<input value={embedding} placeholder="只用對話可留空" onChange={e=>setEmbedding(e.target.value)} /></label>
        {embedding.trim() && <label>向量模型版本<input value={revision} placeholder="權重或前處理變更時請更新" onChange={e=>setRevision(e.target.value)} /></label>}
      </>}
      {provider !== "chatgpt" && <div className="key-row">
        <input type="password" aria-label="API Key" autoComplete="off" value={key} placeholder={custom ? "API Key（選填）" : "API Key"} onChange={e => setKey(e.target.value)} />
        <Button variant="primary" disabled={!name.trim() || (custom ? !base.trim() || (!!embedding.trim() && !revision.trim()) : !key.trim())} onClick={() => { void run("save", { id, provider, name, key, base, chatModel, embedding, revision }); setKey(""); }}>{custom ? "測試並儲存連線" : "測試並儲存 API Key"}</Button>
      </div>}
      <small>{custom ? "只測試模型清單，未驗證推論。指定向量索引連線後，到索引管理按「套用自訂連線模型」。雲端對話仍可能收到相關筆記片段。" : provider === "chatgpt" ? "" : provider === "openai" ? "OpenAI API 另行計費，與 ChatGPT 方案無關。相容模型可使用工具。" : provider === "openrouter" ? "登入時請在瀏覽器確認額度上限。更新連線會替換本機憑證。" : "測試會送出一次搜尋，可能消耗額度。"}</small>
        <div className="account-actions">
          <Button onClick={reset}>取消</Button>
          {id && <><Button disabled={!name.trim()} onClick={() => void run("rename", { id, provider, name })}>儲存名稱</Button>
          <button type="button" className="danger-link" onClick={() => void run("remove", {id})}>解除連線</button></>}
        </div>
        </>}
      </section>
      <section className="card">
        <header className="card-head"><div><span className="card-kicker">自動儲存</span><h2>功能連線</h2></div></header>
        <p className="card-desc">各功能可使用不同帳號。選用本機 E5 時優先在本機索引，保留這裡的外部連線設定。ChatGPT 方案與自訂對話服務請另指定搜尋連線，搜尋可能另行計費。切換對話連線後，可在對話面板選擇模型，不會重建索引。</p>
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
        const fallback = data.accounts.find(([account]) => account === (search ? "tavily.active" : "openrouter.active"));
        return <label key={feature}>{label}
          <select value={selected} onChange={e => void run("assign", { workspace, conversation, feature, id: e.target.value })}>
            <option value="">{scope ? "沿用上層設定" : fallback?.[4] ? fallback[2] : "尚未設定"}</option>
            {search && <><option value="off">關閉</option><option value="follow">跟隨對話連線</option></>}
            {selected && !["off","follow"].includes(selected) && !data.accounts.some(a => a[0] === selected) && <option disabled value={selected}>連線已解除，請改選</option>}
            {data.accounts.filter(a => (scope || a[0] !== fallback?.[0] || selected === a[0]) && (search ? !["chatgpt","ollama","compatible"].includes(a[1]) : ["openrouter","openai","ollama","compatible"].includes(a[1]) || (feature === "chat" && a[1] === "chatgpt"))).map(([value, service, title,, ready]) =>
              <option key={value} disabled={!ready} value={value}>{title} · {service}{!ready && "（未設定）"}</option>)}
          </select>
        </label>;
      })}
      <details><summary>資料用途與費用</summary><p className="card-desc">對話與索引分別傳送聊天內容與筆記片段。切換帳號不重建索引。OpenAI API 索引僅支援 OpenAI 的 text-embedding-3-small、3-large 和 ada-002，沿用相同模型的向量。搜尋依對話開關及本輪授權，OpenRouter 搜尋會將查詢交給 GPT-4o mini 與 Exa，OpenAI API 搜尋使用 GPT-4.1 mini，可能另收模型及搜尋費。ChatGPT 方案內搜尋未開放，請另選搜尋服務。</p></details>
      </section>
    </fieldset>}
    {!editing && <DeviceAccess disabled={!!busy || !!app.credentialBusy} setBusy={setBusy} reload={async () => {
      setMessage("");
      setData(undefined);
      app.setCredentialKeys({ openrouter: "", tavily: "" });
      window.dispatchEvent(new Event("ai-services-changed"));
      const settings = await api<SettingsPayload>("/api/settings");
      app.setBootstrap(old => old ? { ...old, settings } : old);
      setData(await request({}));
    }} />}

  </div>;
}

type Service = { name: string; provider?: string };
type Active = { chat: Service; index: Service; web: Service };

export function ActiveServices({app,input,output,cached}: {app: AppController; input:number; output:number; cached:number}) {
  const { workspaceId: workspace, conversationId: conversation, refreshModelCatalog: refresh, conversationUsage: calls } = app;
  const [opened, setOpened] = useState(false);
  const [linkError, setLinkError] = useState(false);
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
  const plan = services?.chat.provider === "chatgpt";
  const priced = calls.filter(row => row.cost_usd != null);
  const cost = priced.reduce((sum,row) => sum + (row.cost_usd ?? 0), 0);
  const amount = priced.length ? (priced.length < calls.length ? "小計 " : "") +
    (priced.some(row => row.cost_source === "estimated") ? "約 " : "") + "US$" + cost.toFixed(6) : "";
  const tokens = calls.length && !calls.some(row => row.input_tokens != null || row.output_tokens != null)
    ? "用量未提供" : (input + output).toLocaleString("zh-TW") + " tokens";
  return <>
    <button type="button" className="usage-trigger" aria-haspopup="dialog" aria-expanded={opened}
      title="查看用量與服務" onClick={() => {setOpened(true); setLinkError(false);}}>
      <ChartColumn size={14} aria-hidden="true" /><strong>用量</strong>
      <span>{[plan ? "ChatGPT" : "", tokens, amount].filter(Boolean).join(" · ")}</span>
      <ChevronUp size={14} aria-hidden="true" />
    </button>
    {opened && <Dialog eyebrow="目前對話" title="用量與服務" onClose={() => setOpened(false)}
      footer={<Button onClick={() => setOpened(false)}>關閉</Button>}>
      <div className="usage-details">
        <div className="card-head"><strong>Token 用量</strong><span className="card-desc">{calls.length} 次呼叫</span></div>
        <dl className="usage-totals">
          {([["輸入",input,"input_tokens"],["輸出",output,"output_tokens"],["快取",cached,"cached_tokens"]] as const).map(([label,value,key]) =>
            <div key={key}><dt>{label}</dt><dd>{calls.some(row => row[key] != null) ? value.toLocaleString("zh-TW") : "—"}</dd></div>)}
        </dl>
        <p className="card-desc">{calls.length ? usageSummary(calls) : "尚無呼叫紀錄"}</p>
        {calls.length > 0 && <p className="card-desc">僅加總已提供的用量，外部搜尋費用另計。</p>}
        <strong>目前的服務連線</strong>
        {services ? <dl className="usage-routes">
          {([["對話",services.chat],["向量索引",services.index],["網路搜尋",services.web]] as const).map(([label,service]) =>
            <div key={label}><dt>{label}</dt><dd>{service.name}{service.provider === "chatgpt" ? " · ChatGPT 方案" : service.provider === "openai" ? " · OpenAI API" : ""}</dd></div>)}
        </dl> : <p className="card-desc">尚未取得連線資訊</p>}
        {plan && <Button variant="secondary" icon={<ExternalLink size={15} />} onClick={() =>
          void invoke("open_web_url",{url:"https://chatgpt.com/settings/usage"}).catch(() => setLinkError(true))}>管理 ChatGPT 用量</Button>}
        {linkError && <p className="card-inline-error" role="alert">無法開啟瀏覽器，請到 ChatGPT 設定查看用量。</p>}
      </div>
    </Dialog>}
  </>;
}
