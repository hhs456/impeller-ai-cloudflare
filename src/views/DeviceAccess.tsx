import { invoke } from "@tauri-apps/api/core";
import { useState } from "react";
import { restoreWork } from "../lib/restore-work";
import { Button } from "../ui/primitives";

const labels = {
  saved: "本機有憑證，未驗證有效性",
  missing: "無本機憑證",
  cleared: "已確認本機無憑證",
  failed: "清除未完成，請重試",
  unknown: "無法核對，請檢查帳號與系統憑證庫",
  platform: "由 Google Play 服務管理，請至 Google 帳戶管理授權"
};

type Report = {
  sites: { id: string; label: string; state: keyof typeof labels }[];
  ai: { label: string; ok: boolean }[];
};

export function DeviceAccess({ disabled, setBusy, reload }: {
  disabled: boolean;
  setBusy: (value: string) => void;
  reload: () => Promise<void>;
}) {
  const [report, setReport] = useState<Report>();
  const [message, setMessage] = useState("");
  async function run(op: "deviceStatus" | "clearSite" | "clearDevice", id = "") {
    setBusy(op);
    setMessage("正在核對本機授權…");
    try {
      const result = await restoreWork.run(() => invoke<{status: number; body: Report}>("local_api_request", {
        path: "/api/settings/ai-services", method: "POST", body: JSON.stringify({ op, id })
      }));
      if (result.status !== 200 || !Array.isArray(result.body.sites)) throw new Error("無法讀取本機授權。");
      setReport(result.body);
      if (op === "deviceStatus") {
        setMessage("已檢查本機紀錄，未連線至供應商。");
        return;
      }
      const incomplete = result.body.ai.some(item => !item.ok) ||
        result.body.sites.some(site => site.state === "failed" || (op === "clearDevice" && site.state === "unknown"));
      const summary = (incomplete ? "部分項目未能清除或核對。" : "已處理可管理的本機憑證。") +
        "未撤銷遠端授權。請至各供應商管理金鑰與登入授權。";
      setMessage(summary);
      if (op === "clearDevice") {
        try { await reload(); }
        catch { setMessage(summary + "帳號清單更新失敗，請重新開啟設定。"); }
      }
    } catch (error) {
      setReport(undefined);
      setMessage(typeof error === "string" ? error : "無法確認結果，請重新檢查本機授權。");
    } finally {
      setBusy("");
    }
  }

  return <section className="card">
    <header className="card-head"><h2>裝置與授權</h2></header>
    <p className="card-desc">AI 連線請見「我的帳號」。以下操作保留筆記、附件、同步站點及紀錄，不會觸發同步。Windows 共用授權的安裝都會受影響。</p>
    <Button disabled={disabled} onClick={() => void run("deviceStatus")}>檢查同步授權</Button>
    <div role="status" className="card-desc">{message}</div>
    {report && <>
      {!report.sites.length && <p className="card-desc">沒有已登記的雲端同步站點。</p>}
      {report.sites.map(site => <div className="account-row" key={site.id}>
        <div><strong>{site.label}</strong><p className="card-desc">{labels[site.state]}</p></div>
        {["saved", "failed"].includes(site.state) &&
          <Button disabled={disabled} onClick={() => void run("clearSite", site.id)}>清除此站憑證</Button>}
      </div>)}
      {report.ai.map((item, index) => <p key={index} className="card-desc">
        {item.label} · {item.ok ? "已確認本機無憑證" : "清除未完成，請重試"}
      </p>)}
      <p className="card-desc">全部清除包含已登記的 AI 連線、自訂端點及同步憑證。Android 的 Google Play 授權需另行處理。需要時請重新登入，或在頭像 → 同步設定選取原站重新授權。</p>
      <button type="button" className="danger-link" disabled={disabled}
        onClick={() => void run("clearDevice")}>清除全部本機授權</button>
    </>}
  </section>;
}
