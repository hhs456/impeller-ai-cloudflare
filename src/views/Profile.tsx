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

type Profile = { name: string; avatar: string; developer: boolean };
const empty = { name: "", avatar: "", developer: false };
const ProfileContext = createContext<{ value: Profile; error?: string; save?: (update: Profile) => Promise<void> }>({ value: empty });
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
    const value = await invoke<Profile>("local_profile", { dataset, developer: update.developer, update: { name: update.name, avatar: update.avatar } });
    setLoaded({ dataset, value });
  }
  return <ProfileContext.Provider value={loaded?.dataset === dataset ? { value: loaded.value, save } : { value: empty, error }}>
    {children}
  </ProfileContext.Provider>;
}

export function Avatar({ profile }: { profile: Profile }) {
  return <span className="avatar" aria-hidden="true">{profile.avatar
    ? <img src={"data:image/png;base64," + profile.avatar} alt="" />
    : Array.from(profile.name.trim())[0] || <UserRound size={17} />}</span>;
}

export function ProfileEditor({ close }: { close: () => void }) {
  const { value, error, save } = useProfile();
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
      <label style={{ display: "flex", alignItems: "center" }}>
        <input type="checkbox" style={{ width: "auto" }} checked={current.developer} disabled={busy || !save}
          onChange={e => setDraft({ ...current, developer: e.target.checked })} />
        我是開發者 Hanson（TinkerPump）本人
      </label>
      <p>僅限此裝置，不同步或備份。開啟後會在對話中告知模型這項本人聲明，未經身分驗證，不增加權限。</p>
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
  return <Dialog title="關於 Impeller AI" onClose={close}>
    <div className="profile-card about-card">
      <LogoMark size={60} />
      <h2>Impeller AI</h2>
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
