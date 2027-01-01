import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getVersion } from "@tauri-apps/api/app";
import { Coffee, ExternalLink, UserRound } from "lucide-react";
import { Dialog } from "../ui/overlay";
import { LogoMark } from "../ui/Logo";
import { Button } from "../ui/primitives";
import license from "../../LICENSE?raw";
type LicenseIndex = {
  entries: { platform: string; name: string; license: string; version: string; ids: number[] }[];
  texts: string[];
};

function ThirdPartyLicenses() {
  const [data, setData] = useState<LicenseIndex>();
  const [failed, setFailed] = useState(false);
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(25);
  async function load() {
    if (data) return;
    try {
      const response = await fetch("/third-party.json");
      if (!response.ok) throw new Error();
      setData(await response.json());
    } catch { setFailed(true); }
  }
  const entries = data?.entries.filter(entry =>
    [entry.name, entry.platform, entry.license, entry.version].join(" ").toLowerCase().includes(query.trim().toLowerCase()));
  return <details onToggle={event => { if (event.currentTarget.open) void load(); }}>
    <summary>第三方授權</summary>
    {failed && !data && <p role="alert">無法讀取此版本的離線授權清單。</p>}
    {data && entries && <>
      <input type="search" aria-label="搜尋套件與授權" placeholder="搜尋套件、平台或授權" value={query}
        onChange={event => { setQuery(event.target.value); setLimit(25); }} />
      <p>符合 {entries.length} 筆。含雙平台直接與間接相依，部分套件僅提供授權名稱或來源網址。</p>
      {entries.slice(0,limit).map(({ name, version, platform, license, ids }, index) =>
        <details key={name + version + index} style={{ overflowWrap: "anywhere" }}>
          <summary>{name} · {version}</summary>
          <p>{platform} · {license}</p>
          {ids.map(id => <pre key={id}>{data.texts[id]}</pre>)}
        </details>)}
      {entries.length > limit && <Button onClick={() => setLimit(limit + 25)}>顯示更多</Button>}
    </>}
  </details>;
}

type Profile = { name: string; avatar: string };
const empty = { name: "", avatar: "" };
const ProfileContext = createContext<{ dataset?: string; value: Profile; error?: string; save?: (update: Profile) => Promise<void> }>({ value: empty });
export const useProfile = () => useContext(ProfileContext);

export function ProfileProvider({ dataset, children }: { dataset: string; children: ReactNode }) {
  const [loaded, setLoaded] = useState<{ dataset: string; value: Profile }>();
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    setLoaded(undefined);
    setError("");
    if (import.meta.env.MODE === "native" && dataset) {
      invoke<Profile>("local_profile", { dataset }).then(value => {
        if (active) setLoaded({ dataset, value });
      }).catch(() => { if (active) setError("無法讀取個人資料，請重新開啟應用程式。"); });
    }
    return () => { active = false; };
  }, [dataset]);
  async function save(update: Profile) {
    const value = await invoke<Profile>("local_profile", { dataset, update: { name: update.name, avatar: update.avatar } });
    setLoaded({ dataset, value });
  }
  return <ProfileContext.Provider value={loaded?.dataset === dataset ? { dataset, value: loaded.value, save } : { value: empty, error }}>
    {children}
  </ProfileContext.Provider>;
}

export function Avatar({ profile }: { profile: Profile }) {
  return <span className="avatar" aria-hidden="true">{profile.avatar
    ? <img src={"data:image/png;base64," + profile.avatar} alt="" />
    : Array.from(profile.name.trim())[0] || <UserRound size={17} />}</span>;
}

function DeveloperVerification({ dataset }: { dataset: string }) {
  const [verified, setVerified] = useState<boolean>();
  const [code, setCode] = useState("");
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  useEffect(() => {
    invoke<boolean>("developer_verification", { dataset, action: "status" })
      .then(setVerified).catch(() => setMessage("無法讀取驗證狀態。"));
  }, [dataset]);
  async function act(action: "begin" | "open" | "confirm" | "clear") {
    setBusy(true);
    setMessage("");
    try {
      if (action === "open") {
        await invoke("open_web_url", { url: "https://gist.github.com/" });
      } else if (action === "begin") {
        setCode(await invoke<string>("developer_verification", { dataset, action }));
        setUrl("");
      } else {
        setVerified(await invoke<boolean>("developer_verification", { dataset, action, url }));
        setUrl("");
        setCode("");
        setMessage(action === "confirm" ? "驗證成功，現在可以刪除該 Gist。" : "已移除此裝置的驗證。");
      }
    } catch (e) { setMessage(typeof e === "string" ? e : "驗證失敗，請重試。"); }
    finally { setBusy(false); }
  }
  return <details className="developer-check" open={verified || !!message || !!code || undefined}>
    <summary>{verified ? "✓ 已驗證開發者 · Hanson（TinkerPump）" : "開發者身分驗證"}</summary>
    <p>僅供作者使用。成功後對話模型會知道此裝置已驗證作者帳號。每台裝置只需驗證一次，移除驗證或清除本機資料後需重新驗證，不同步、不備份、不增加權限。驗證與移除立即生效，不受下方取消影響。</p>
    {verified === true && <Button disabled={busy} onClick={() => void act("clear")}>移除驗證</Button>}
    {verified === false && <>
      <Button disabled={busy} onClick={() => void act("begin")}>{code ? "重新產生驗證碼" : "驗證開發者身分"}</Button>
      {code && <>
        <p>請在 10 分鐘內以作者帳號登入 GitHub，建立只有一個檔案的 Secret Gist，內容只貼下方驗證碼。僅使用自己在這台裝置產生的碼，勿放入其他資料。有網址的人即可讀取。</p>
        <input aria-label="一次性驗證碼" readOnly value={code} onFocus={e => e.target.select()} />
        <Button disabled={busy} onClick={() => void act("open")}>開啟 GitHub Gist <ExternalLink size={14} /></Button>
        <input aria-label="Gist 網址" placeholder="貼上 Gist 網址" value={url} onChange={e => setUrl(e.target.value)} />
        <Button disabled={busy || !url.trim()} onClick={() => void act("confirm")}>確認驗證</Button>
      </>}
    </>}
    {message && <p role="status">{message}</p>}
  </details>;
}

export function ProfileEditor({ close }: { close: () => void }) {
  const { dataset, value, error, save } = useProfile();
  const [draft, setDraft] = useState<Profile>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const current = draft ?? value;
  async function run(action: () => Promise<void>) {
    setBusy(true);
    setMessage("");
    try { await action(); } catch (e) { setMessage(typeof e === "string" ? e : "處理失敗，請重試。"); }
    finally { setBusy(false); }
  }
  function pick(file?: File) {
    void run(async () => {
      if (file && file.size > 8_000_000) throw "請選擇 8 MB 以內的圖片。";
      const data = file ? await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result).split(",")[1]);
        reader.onerror = reader.onabort = () => reject("讀取圖片失敗。");
        reader.readAsDataURL(file);
      }) : undefined;
      const avatar = await invoke<string | null>("avatar_preview", { data });
      if (avatar) setDraft({ ...current, avatar });
    });
  }
  return <Dialog title="個人資料" onClose={() => { if (!busy) close(); }}>
    <div className="profile-card">
      <Avatar profile={current} />
      <label>使用者名稱
        <input placeholder="你" maxLength={64} disabled={busy || !save} value={current.name}
          onChange={e => setDraft({ ...current, name: e.target.value })} />
      </label>
      {Array.from(current.name.trim()).length > 32 && <p role="alert">名稱超過 32 個字元。</p>}
      <p>最多 32 個字元。名稱會顯示在新舊對話中。名稱與頭像會納入備份，手動同步時隨偏好上傳到所選同步站，不會傳給模型。</p>
      {dataset && <DeveloperVerification key={dataset} dataset={dataset} />}
      <input hidden type="file" ref={input} accept="image/jpeg,image/png,image/webp" onChange={e => {
        const file = e.target.files?.[0];
        e.target.value = "";
        if (file) pick(file);
      }} />
      <div>
        <Button disabled={busy || !save} onClick={() => /Android/i.test(navigator.userAgent) ? pick() : input.current?.click()}>
          {current.avatar ? "更換頭像" : "選擇頭像"}
        </Button>
        <Button disabled={busy || !current.avatar} onClick={() => setDraft({ ...current, avatar: "" })}>移除頭像</Button>
        <Button disabled={busy || !save} variant="ghost" onClick={() => { setDraft(empty); setMessage(""); }}>還原預設</Button>
      </div>
      <p>JPG、PNG 或 WebP 靜態圖片，最多 8 MB、2,000 萬像素。會自動置中裁切。</p>
      {(error || message) && <p role="alert">{error || message}</p>}
      <div>
        <Button disabled={busy} variant="ghost" onClick={close}>取消</Button>
        <Button variant="primary" loading={busy} disabled={!save || !draft || Array.from(current.name.trim()).length > 32}
          onClick={() => void run(async () => { if (save) { await save(current); close(); } })}>儲存個人資料</Button>
      </div>
    </div>
  </Dialog>;
}

export function About({ close }: { close: () => void }) {
  const [version, setVersion] = useState("…");
  const [error, setError] = useState("");
  useEffect(() => { void getVersion().then(setVersion).catch(() => setVersion("未知")); }, []);
  function open(url: string) {
    setError("");
    void invoke("open_web_url", { url }).catch(() => setError("無法開啟系統瀏覽器。"));
  }
  return <Dialog title="關於 Impeller Pages" onClose={close}>
    <div className="profile-card about-card">
      <LogoMark size={60} />
      <h2>Impeller Pages</h2>
      <p>Version {version}</p>
      <p>Designed &amp; developed by Hanson · TinkerPump</p>
      <Button variant="ghost" onClick={() => open("https://github.com/hhs456/impeller-ai-cloudflare")}>GitHub <ExternalLink size={14} /></Button>
      <details><summary>MIT License</summary><pre>{license}</pre></details>
      <ThirdPartyLicenses />
      <button type="button" className="support-link" onClick={() => open("https://ko-fi.com/tinkerpump")}>
        <Coffee size={18} />在 Ko-fi 支持開發 <ExternalLink size={14} />
      </button>
      {error && <p role="alert">{error}</p>}
      <p>© 2026 Hanson (TinkerPump)</p>
    </div>
  </Dialog>;
}
