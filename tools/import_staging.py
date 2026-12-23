"""One-time single-owner staging migration. No SQL dump or credentials on disk."""
import argparse
import json
import os
from pathlib import Path
import subprocess

ROOT = Path(__file__).resolve().parents[1]
COLUMNS = {
    "workspaces": "id,name,description,updated_at",
    "notes": "id,workspace_id,path,title,body,version,updated_at",
    "tag_pages": "id,workspace_id,description_md,version,status,merged_into,updated_at",
    "tag_names": "workspace_id,key,tag_id,label,is_primary",
    "conversations": "id,workspace_id,note_id,title,subtitle,model,notes_enabled,web_enabled,source_workspace_ids,created_at,updated_at",
    "messages": "id,conversation_id,role,content,sources,proposal_json,tool_events_json,timeline_json,reasoning,reply_to_message_id,selected_reply_id,created_at",
    "ai_calls": "id,conversation_id,message_id,call_type,provider,model,input_tokens,output_tokens,cached_tokens,cost_usd,input_price_per_million,output_price_per_million,usage_status,cost_source,created_at",
    "ai_preferences": "default_model,notes_enabled,web_enabled,temperature,max_tokens,max_tool_calls,system_instructions,updated_at",
}


def snapshot():
    # One read statement keeps references consistent across tables.
    parts = []
    for table, columns in COLUMNS.items():
        fields = ",".join(f"'{c}',{c}" for c in columns.split(","))
        where = "owner_id=(SELECT owner_id FROM users) AND (SELECT count(*) FROM users)=1"
        if table == "messages":
            where += " AND is_control=0"
        if table == "tag_pages":
            where += " AND status!='deleted'"
        parts.append(f"SELECT '{table}' AS kind,json_object({fields}) AS data,rowid AS seq FROM {table} WHERE {where}")
    groups = ["SELECT * FROM (" + " UNION ALL ".join(parts[i:i+4]) + ")"
              for i in range(0, len(parts), 4)]
    query = " UNION ALL ".join(groups) + " ORDER BY kind,seq"
    env = dict(os.environ, WRANGLER_SEND_METRICS="false")
    run = subprocess.run(["node", "node_modules/wrangler/bin/wrangler.js", "d1", "execute",
                          "workspace-notes-staging", "--env", "staging", "--remote", "--json",
                          "--command", query], cwd=ROOT, stdout=subprocess.PIPE, env=env)
    if run.returncode:
        raise RuntimeError("Staging SELECT failed")
    result, = json.loads(run.stdout)
    if not result["success"] or result["meta"]["rows_written"]:
        raise RuntimeError("Expected a read-only staging snapshot")
    tables = {k: [] for k in COLUMNS}
    for row in result["results"]:
        tables[row["kind"]].append(json.loads(row["data"]))
    if not tables["workspaces"]:
        raise RuntimeError("Expected a single owner with workspaces")
    print({k: len(v) for k, v in tables.items()}, flush=True)
    return json.dumps(tables, ensure_ascii=False, allow_nan=False).encode()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--apply", action="store_true", help="Apply after a successful in-memory rehearsal")
    args = parser.parse_args()
    command = ["cargo", "run", "--offline", "--manifest-path", "src-tauri/Cargo.toml",
               "--features", "d1-import", "--example", "d1_import", "--"]
    subprocess.run(command + (["--apply"] if args.apply else []), cwd=ROOT, input=snapshot(), check=True)
