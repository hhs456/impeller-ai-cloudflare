import {
  AlertTriangle, ArrowLeft, Check, KeyRound, Loader2, RefreshCw,
  Search, ServerCog, SlidersHorizontal, Wand2
} from "lucide-react";
import { useState } from "react";
import { defaults, FileLimitsTab, invalidLimits } from "./FileLimits";
import { IndexSettings } from "./IndexSettings";
import { Badge, Button, Field, IconButton, Segmented, Toggle } from "../ui/primitives";
import { preferencesChanged } from "../lib/restore-drafts";

import { formatCount, formatPrice } from "../lib/utils";
import type { AppController } from "../lib/useApp";

import { AiServices } from "./AiServices";
import "./ai-services.css";
import { SyncSettings } from "./SyncSettings";

const TABS = [
  { value: "providers" as const, label: <><KeyRound size={14} strokeWidth={2} aria-hidden="true" />供應商憑證</> },
  { value: "models" as const, label: <><ServerCog size={14} strokeWidth={2} aria-hidden="true" />模型與預設</> },
  { value: "generation" as const, label: <><SlidersHorizontal size={14} strokeWidth={2} aria-hidden="true" />生成偏好</> }
];

export function SettingsView({ app }: { app: AppController }) {
  const settings = app.bootstrap?.settings;
  const draft = app.settingsDraft;
  const saved = settings?.preferences;
  const dirty = Boolean(draft && saved && preferencesChanged(draft, saved));

  const [approved, setApproved] = useState(0);
  const limits = draft?.fileLimits ?? defaults;
  const percent = limits.r2StorageLimitPercent;
  const agreed = approved >= percent || (saved?.fileLimits?.r2StorageLimitPercent ?? 80) >= percent;


  return (
    <div className="settings">
      <div className="settings-hero">
        <div className="settings-hero-top">
          <button type="button" className="back-link" disabled={app.settingsBusy} onClick={() => void app.closeSettings()}>
            <ArrowLeft size={15} strokeWidth={2.1} aria-hidden="true" />{app.workspaceId ? "返回工作區" : "返回首頁"}
          </button>
          <Badge tone={app.openrouterReady ? "success" : "warning"} dot>
            {app.openrouterReady ? "已設定 AI 連線" : "尚未設定對話連線"}
          </Badge>
        </div>
        <h1>設定</h1>

        <p>
          供應商憑證僅存放在此裝置的作業系統安全憑證儲存區，不會寫入 SQLite 或同步至伺服器。
          {" "}生成偏好儲存後立即生效，既有對話的模型與檢索開關不會被覆寫。
        </p>
        <Segmented ariaLabel="設定分頁" value={app.settingsTab === "generation" ? "models" : app.settingsTab} options={[...TABS.slice(0, 2), { value: "files" as const, label: <>檔案與引用</> }, { value: "indexes" as const, label: <>索引管理</> }, { value: "sync" as const, label: <>同步</> }]} onChange={app.setSettingsTab} />
        {(app.settingsTab === "models" || app.settingsTab === "generation") && <div className="model-sections"><Segmented ariaLabel="模型與預設" value={app.settingsTab} options={TABS.slice(1).map(tab => tab.value === "models" ? { ...tab, label: <>新對話預設</> } : tab)} onChange={app.setSettingsTab} /></div>}
      </div>

      <div className="settings-body" key={app.settingsTab} tabIndex={0} aria-label="設定內容">
      {!settings?.encryptionConfigured && (
        <div className="settings-alert" role="alert">
          <AlertTriangle size={15} strokeWidth={2} aria-hidden="true" />
          <span>作業系統安全憑證儲存區目前無法使用，因此無法安全儲存憑證。
          </span>
        </div>
      )}

        {app.settingsTab === "sync" && <p>裝置網路 · {app.online ? "已連線" : "離線"}。此狀態無法確認服務授權或同步結果。</p>}
        {draft && app.settingsTab === "files" && <FileLimitsTab value={limits}
          agreed={agreed} agree={v => setApproved(v ? percent : 0)}
          update={fileLimits => {
            if (percent !== fileLimits.r2StorageLimitPercent) setApproved(0);
            app.setSettingsDraft({ ...draft, fileLimits });
          }} />}
        {app.settingsTab === "indexes" && <IndexSettings workspaces={app.bootstrap?.workspaces ?? []}
          initialId={app.workspaceId} credentialReady={app.openrouterReady} />}
        {app.settingsTab === "sync" && <SyncSettings datasetId={app.bootstrap?.identity.datasetId ?? ""} />}
        {app.settingsTab === "providers" && <AiServices app={app} />}

        {app.settingsTab === "models" && <ModelsTab app={app} />}
        {app.settingsTab === "generation" && draft && <GenerationTab app={app} />}
      </div>

      {draft && !(app.settingsTab === "providers" && !dirty) && app.settingsTab !== "indexes" && app.settingsTab !== "sync" && (
        <div className="settings-savebar">
          <span className="savebar-state">
            {dirty ? <><span className="dot dot-warning" />各分頁有未儲存的偏好</> : <><span className="dot dot-ok" />{"已儲存於本機"}</>}
          </span>
          <div>
            <Button variant="ghost" disabled={!dirty || app.settingsBusy} title="還原各分頁未儲存的偏好" onClick={() => { if (saved) app.setSettingsDraft(saved); setApproved(0); }}>取消</Button>
            <Button variant="primary" icon={<Check />} loading={app.settingsBusy} disabled={!dirty || invalidLimits(limits) || (percent > 100 && !agreed)} onClick={() => void app.saveSettings(approved || undefined)}>儲存偏好</Button>
          </div>
        </div>
      )}
    </div>
  );
}

function ModelsTab({ app }: { app: AppController }) {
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
            description={"新對話會將授權筆記片段提供給模型。關閉後仍可逐輪授權工具。"}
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
