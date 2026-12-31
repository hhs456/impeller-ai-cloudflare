import {
  AlertTriangle, ArrowLeft, Check, KeyRound, Loader2, RefreshCw,
  Search, ServerCog, SlidersHorizontal, Trash2, Wand2
} from "lucide-react";
import { lookupNative, nativeCatalog } from "../lib/native-guide";
import { Dialog } from "../ui/overlay";
import { useState } from "react";
import { defaults, FileLimitsTab, invalidLimits } from "./FileLimits";
import { IndexSettings } from "./IndexSettings";
import { Badge, Button, Field, IconButton, Segmented, Toggle } from "../ui/primitives";
import { preferencesChanged } from "../lib/restore-drafts";

import { formatCount, formatPrice } from "../lib/utils";
import type { AppController } from "../lib/useApp";
import type { CredentialState, Provider } from "../lib/types";

import { AiServices } from "./AiServices";
import "./ai-services.css";
import { SyncSettings } from "./SyncSettings";

const TABS = [
  { value: "providers" as const, label: <><KeyRound size={14} strokeWidth={2} aria-hidden="true" />供應商憑證</> },
  { value: "models" as const, label: <><ServerCog size={14} strokeWidth={2} aria-hidden="true" />模型與預設</> },
  { value: "generation" as const, label: <><SlidersHorizontal size={14} strokeWidth={2} aria-hidden="true" />生成偏好</> }
];

export function SettingsView({ app }: { app: AppController }) {
  const [guide, setGuide] = useState<string>();
  const nativeBuild = import.meta.env.MODE === "native";
  const settings = app.bootstrap?.settings;
  const draft = app.settingsDraft;
  const saved = settings?.preferences;
  const dirty = Boolean(draft && saved && preferencesChanged(draft, saved));

  const [approved, setApproved] = useState(0);
  const limits = draft?.fileLimits ?? defaults;
  const percent = limits.r2StorageLimitPercent;
  const agreed = approved >= percent || (saved?.fileLimits?.r2StorageLimitPercent ?? 80) >= percent;
  const close = () => {
    app.setCredentialKeys({ openrouter: "", tavily: "" });
    app.setSettingsOpen(false);
  };

  return (
    <div className="settings">
      <div className="settings-hero">
        <div className="settings-hero-top">
          <button type="button" className="back-link" onClick={close}>
            <ArrowLeft size={15} strokeWidth={2.1} aria-hidden="true" />返回工作區
          </button>
          <Badge tone={app.openrouterReady ? "success" : "warning"} dot>
            {app.openrouterReady ? "已設定 AI 連線" : "尚未設定對話連線"}
          </Badge>
        </div>
        <h1>設定</h1>
        {nativeBuild && <Button onClick={() => setGuide("")}>操作指南</Button>}
        {guide !== undefined && <Dialog title="操作指南" onClose={() => setGuide(undefined)}>
          <input type="search" aria-label="搜尋操作指南" placeholder="搜尋操作，例如備份" value={guide} onChange={e => setGuide(e.target.value)} />
          <p>以下為手動操作。AI 能否代辦取決於本輪模型、工具與授權。</p>
          {guide.trim() && !lookupNative(guide).length && <p>找不到指引，請縮短關鍵字。</p>}
          {(guide.trim() ? lookupNative(guide) : nativeCatalog).map(op => <details key={op.id}>
            <summary>{op.action}</summary>
            <p>{op.preconditions}</p><p>Windows　{op.desktop}</p><p>Android　{op.android}</p>
          </details>)}
        </Dialog>}
        <p>
          {nativeBuild
            ? "供應商憑證僅存放在此裝置的作業系統安全憑證儲存區，不會寫入 SQLite 或同步至伺服器。"
            : "憑證以 AES-GCM 加密後存放在你的私人 D1，跨裝置同步但不以明文落地。"}
          {" "}生成偏好儲存後立即生效，既有對話的模型與檢索開關不會被覆寫。
        </p>
        <Segmented ariaLabel="設定分頁" value={nativeBuild && app.settingsTab === "generation" ? "models" : app.settingsTab} options={nativeBuild ? [...TABS.slice(0, 2), { value: "files" as const, label: <>檔案與引用</> }, { value: "indexes" as const, label: <>索引管理</> }, { value: "sync" as const, label: <>同步</> }] : TABS} onChange={app.setSettingsTab} />
      </div>

      {!settings?.encryptionConfigured && (
        <div className="settings-alert" role="alert">
          <AlertTriangle size={15} strokeWidth={2} aria-hidden="true" />
          <span>{nativeBuild
            ? "作業系統安全憑證儲存區目前無法使用，因此無法安全儲存憑證。"
            : <>部署尚未設定 <code>USER_SETTINGS_ENCRYPTION_KEY</code>，因此目前無法安全儲存憑證。請先為這個 Worker 加入 secret 再重新載入。</>}
          </span>
        </div>
      )}

      <div className="settings-body">
        {nativeBuild && draft && app.settingsTab === "files" && <FileLimitsTab value={limits}
          agreed={agreed} agree={v => setApproved(v ? percent : 0)}
          update={fileLimits => {
            if (percent !== fileLimits.r2StorageLimitPercent) setApproved(0);
            app.setSettingsDraft({ ...draft, fileLimits });
          }} />}
        {nativeBuild && app.settingsTab === "indexes" && <IndexSettings workspaces={app.bootstrap?.workspaces ?? []}
          initialId={app.workspaceId} credentialReady={app.openrouterReady} />}
        {nativeBuild && app.settingsTab === "sync" && <SyncSettings datasetId={app.bootstrap?.identity.datasetId ?? ""} />}
        {app.settingsTab === "providers" && <ProvidersTab app={app} nativeBuild={nativeBuild} />}
        {nativeBuild && (app.settingsTab === "models" || app.settingsTab === "generation") && <div className="model-sections"><Segmented ariaLabel="模型與預設" value={app.settingsTab} options={TABS.slice(1).map(tab => tab.value === "models" ? { ...tab, label: <>新對話預設</> } : tab)} onChange={app.setSettingsTab} /></div>}
        {app.settingsTab === "models" && <ModelsTab app={app} />}
        {app.settingsTab === "generation" && draft && <GenerationTab app={app} />}
      </div>

      {draft && !(nativeBuild && app.settingsTab === "providers" && !dirty) && app.settingsTab !== "indexes" && app.settingsTab !== "sync" && (
        <div className="settings-savebar">
          <span className="savebar-state">
            {dirty ? <><span className="dot dot-warning" />有未儲存的變更</> : <><span className="dot dot-ok" />{nativeBuild ? "已儲存於本機" : "已與伺服器同步"}</>}
          </span>
          <div>
            <Button variant="ghost" onClick={close}>關閉</Button>
            <Button variant="primary" icon={<Check />} loading={app.settingsBusy} disabled={!dirty || invalidLimits(limits) || (percent > 100 && !agreed)} onClick={() => void app.saveSettings(approved || undefined)}>儲存偏好</Button>
          </div>
        </div>
      )}
    </div>
  );
}

function ProvidersTab({ app, nativeBuild }: { app: AppController; nativeBuild: boolean }) {
  const status = app.bootstrap?.settings.credentials;
  if (nativeBuild) return <AiServices app={app} />;
  return (
    <div className="settings-cols">
      {(["openrouter", "tavily"] as const).map((provider) => (
        <ProviderCard
          key={provider}
          app={app}
          provider={provider}
          state={status?.[provider]}
          encryptionReady={Boolean(app.bootstrap?.settings.encryptionConfigured)}
        />
      ))}
    </div>
  );
}

function ProviderCard({
  app, provider, state, encryptionReady
}: {
  app: AppController;
  provider: Provider;
  state: CredentialState | undefined;
  encryptionReady: boolean;
}) {
  const label = provider === "openrouter" ? "OpenRouter" : "Tavily";
  const required = provider === "openrouter";
  const value = app.credentialKeys[provider];
  const tone = state?.valid ? "success" : state?.configured ? "warning" : "neutral";
  const text = state?.valid ? "已驗證並啟用" : state?.configured ? "已設定，待重新驗證" : "尚未設定";

  return (
    <section className="card">
      <header className="card-head">
        <div>
          <span className="card-kicker">{required ? "必要" : "選配"}</span>
          <h2>{label}</h2>
        </div>
        <Badge tone={tone} dot>{text}</Badge>
      </header>
      <p className="card-desc">
        {required
          ? "聊天生成與 AI 筆記提案都依賴這個 Key。測試會呼叫 /v1/key 驗證有效性。"
          : "只有在對話中啟用網路搜尋時才會使用。測試會發送一筆最小搜尋請求，可能消耗 Tavily 額度。"}
      </p>
      {state?.configured && <div className="masked">目前 Key：<code>{state.masked}</code></div>}
      <Field
        label={`${label} API Key`}
        hint={state?.configured ? "輸入新 Key 會取代目前設定；驗證失敗時原本有效的 Key 不受影響。" : undefined}
      >
        <div className="key-row">
          <input
            type="password"
            disabled={app.credentialBusy !== ""}
            autoComplete="new-password"
            spellCheck={false}
            value={value}
            placeholder={`sk-…`}
            aria-label={`${label} API Key`}
            onChange={(event) => app.setCredentialKeys((current) => ({ ...current, [provider]: event.target.value }))}
          />
          <Button
            variant="primary"
            loading={app.credentialBusy === provider}
            disabled={!encryptionReady || !value.trim() || app.credentialBusy !== ""}
            onClick={() => void app.saveCredential(provider)}
          >
            儲存並測試
          </Button>
        </div>
      </Field>
      {state?.configured && (
        <button type="button" className="danger-link" disabled={app.credentialBusy !== ""} onClick={() => void app.deleteCredential(provider)}>
          <Trash2 size={13} strokeWidth={2} aria-hidden="true" />刪除已儲存的 {label} Key
        </button>
      )}
    </section>
  );
}

function ModelsTab({ app }: { app: AppController }) {
  const nativeBuild = import.meta.env.MODE === "native";
  const draft = app.settingsDraft;
  const tavilyReady = Boolean((app.bootstrap?.settings.credentials.tavily.available || app.bootstrap?.settings.credentials.tavily.configured));

  return (
    <div className="settings-stack">
      <section className="card">
        <header className="card-head">
          <div>
            <span className="card-kicker">新對話預設</span>
            <h2>模型目錄</h2>
          </div>
          <div className="card-tools">
            <div className="mini-search">
              <Search size={13} strokeWidth={2} aria-hidden="true" />
              <input
                value={app.modelQuery}
                placeholder="搜尋模型名稱或 ID"
                aria-label="搜尋模型"
                onChange={(event) => app.setModelQuery(event.target.value)}
              />
            </div>
            <IconButton
              label="重新載入目錄"
              icon={app.modelLoading ? <Loader2 className="spin" /> : <RefreshCw />}
              size="sm"
              variant="secondary"
              disabled={!app.openrouterReady || app.modelLoading}
              onClick={() => void app.refreshModelCatalog()}
            />
          </div>
        </header>

        {!app.openrouterReady && (
          <p className="card-empty">先在「供應商憑證」設定預設對話連線，即可載入完整模型目錄。已儲存的預設模型仍會保留。</p>
        )}
        {app.modelError && (
          <div className="card-inline-error">
            <span>{app.modelError}</span>
            <button type="button" onClick={() => void app.refreshModelCatalog()}>重試</button>
          </div>
        )}
        {app.modelLoading && app.modelCatalog.length === 0 && <p className="card-empty">正在載入供應商模型目錄…</p>}

        <div className="model-list" role="listbox" aria-label="新對話預設模型" hidden={app.visibleModels.length === 0}>
          {app.visibleModels.slice(0, 150).map((model) => {
            const selected = draft?.defaultModel === model.id;
            const input = formatPrice(model.pricing.input);
            const output = formatPrice(model.pricing.output);
            return (
              <button
                key={model.id}
                type="button"
                role="option"
                aria-selected={selected}
                className={`model-row ${selected ? "is-selected" : ""}`}
                onClick={() => draft && app.setSettingsDraft({ ...draft, defaultModel: model.id })}
              >
                <span className="model-radio" aria-hidden="true">{selected && <Check size={11} strokeWidth={3} />}</span>
                <span className="model-copy">
                  <b>{model.name}</b>
                  <code>{model.id}</code>
                </span>
                <span className="model-tags">
                  <Badge tone="neutral">{model.contextLength ? `${formatCount(model.contextLength)} context` : "context 未提供"}</Badge>
                  {model.maxCompletionTokens && <Badge tone="neutral">輸出上限 {formatCount(model.maxCompletionTokens)}</Badge>}
                  <Badge tone={input === "免費" ? "success" : "accent"}>{input ?? "價格未提供"} / {output ?? "?"}</Badge>
                </span>
              </button>
            );
          })}
        </div>
        {!app.modelLoading && app.modelCatalog.length > 0 && app.visibleModels.length === 0 && (
          <p className="card-empty">找不到符合「{app.modelQuery}」的模型。</p>
        )}
        {app.visibleModels.length > 150 && <p className="card-note">僅顯示前 150 個符合結果，請用搜尋縮小範圍。</p>}
      </section>

      {draft && app.settingsTab !== "sync" && (
        <section className="card">
          <header className="card-head"><div><span className="card-kicker">檢索預設</span><h2>新對話的開關</h2></div></header>
          <Toggle
            label="預設參照工作區筆記"
            description={nativeBuild
              ? "新對話會將授權筆記片段提供給模型。關閉後仍可逐輪授權工具。"
              : "新對話會啟用筆記檢索，並附上引用片段。仍可逐段對話調整。"}
            checked={draft.notesEnabled}
            onChange={(next) => app.setSettingsDraft({ ...draft, notesEnabled: next })}
          />
          <Toggle
            label="預設啟用網路搜尋"
            description={tavilyReady ? "新對話可透過指定服務查詢公開網頁，可能消耗額度。" : "請先在供應商憑證設定搜尋服務。"}
            disabled={!tavilyReady && !draft.webEnabled}
            checked={draft.webEnabled}
            onChange={(next) => app.setSettingsDraft({ ...draft, webEnabled: next })}
          />
        </section>
      )}
    </div>
  );
}

function GenerationTab({ app }: { app: AppController }) {
  const draft = app.settingsDraft;
  if (!draft) return null;
  return (
    <div className="settings-stack">
      <section className="card">
        <header className="card-head"><div><span className="card-kicker">全域套用</span><h2>生成參數</h2></div></header>
        <p className="card-desc">Temperature、輸出上限與自訂指示會套用到所有聊天的新舊對話，但不影響 AI 筆記提案（提案固定使用低溫度與 4,096 token 上限）。</p>

        <Field
          label="Temperature"
          trailing={<code className="value-chip">{draft.temperature.toFixed(2)}</code>}
          hint="0 偏向穩定與可重複，2 偏向變化與發散。建議私人助理用途維持 0.2–0.7。"
        >
          <input
            type="range"
            min={0}
            max={2}
            step={0.05}
            value={draft.temperature}
            aria-label="Temperature"
            onChange={(event) => app.setSettingsDraft({ ...draft, temperature: Number(event.target.value) })}
          />
          <span className="range-scale"><i>0</i><i>1</i><i>2</i></span>
        </Field>

        <Field label="輸出 token 上限" hint="服務端會依模型支援的輸出上限再壓低一次。">
          <input
            type="number"
            min={1}
            max={8192}
            step={1}
            value={draft.maxTokens}
            aria-label="輸出 token 上限"
            onChange={(event) => app.setSettingsDraft({ ...draft, maxTokens: Number(event.target.value) })}
          />
        </Field>

        <Field
          label="每輪工具呼叫上限"
          trailing={<code className="value-chip">{draft.maxToolCalls}</code>}
          hint="限制 AI 在同一則訊息中依序執行的筆記與網路工具次數；服務端上限為 10。"
        >
          <input
            type="range"
            min={1}
            max={10}
            step={1}
            value={draft.maxToolCalls}
            aria-label="每輪工具呼叫上限"
            onChange={(event) => app.setSettingsDraft({ ...draft, maxToolCalls: Number(event.target.value) })}
          />
          <span className="range-scale"><i>1</i><i>5</i><i>10</i></span>
        </Field>
      </section>

      <section className="card">
        <header className="card-head"><div><span className="card-kicker">選配</span><h2>自訂聊天系統指示</h2></div></header>
        <Field
          label="指示內容"
          trailing={<code className="value-chip">{draft.systemInstructions.length} / 4000</code>}
          hint="這些指示會附加在服務端的安全、檢索與引用規則之後，無法取代它們。"
        >
          <textarea
            rows={7}
            maxLength={4000}
            value={draft.systemInstructions}
            placeholder={"例如：先用一句話給結論，再列出可執行步驟；不確定的事直接說不確定。"}
            onChange={(event) => app.setSettingsDraft({ ...draft, systemInstructions: event.target.value })}
          />
        </Field>
        <div className="preset-row">
          <Wand2 size={13} strokeWidth={2} aria-hidden="true" />
          <span>快速模板</span>
          {[
            { label: "摘要優先", text: "先用一句話給結論，再補充必要細節。" },
            { label: "可執行步驟", text: "回答時列出编号步骤，每步都要能立即執行。" },
            { label: "嚴謹引用", text: "每個判斷都要指明來自哪個引用來源；無來源時明確表示是推估。" }
          ].map((preset) => (
            <button key={preset.label} type="button" className="preset-chip" onClick={() => app.setSettingsDraft({ ...draft, systemInstructions: preset.text })}>
              {preset.label}
            </button>
          ))}
        </div>
      </section>
    </div>
  );
}
