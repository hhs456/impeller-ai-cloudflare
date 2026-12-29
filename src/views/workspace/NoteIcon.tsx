import { FileText } from "lucide-react";

export function NoteIcon({ status }: { status?: string }) {
  const icon = <FileText size={15} strokeWidth={1.8} aria-hidden="true" className="tree-icon" />;
  if (import.meta.env.MODE !== "native" || (status !== "pending" && status !== "failed")) return icon;
  const label = status === "failed" ? "語意索引建立失敗" : "尚未建立語意索引";
  return <span className="tree-index-icon" role="img" aria-label={label} title={label}>
    {icon}<span className={status === "failed" ? "is-failed" : undefined} />
  </span>;
}
