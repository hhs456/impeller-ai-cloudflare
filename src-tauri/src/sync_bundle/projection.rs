use super::*;

pub(super) fn optional_id(value: Option<&Value>) -> Result<Option<&str>, Error> {
    match value {
        Some(Value::Null) => Ok(None),
        Some(Value::String(id)) if !id.trim().is_empty() => Ok(Some(id)),
        _ => Err(Error::Invalid),
    }
}

pub(super) fn project_history(kind: &str, id: &str, scope: &str, p: &Value) -> Result<Value, Error> {
    let conversation = optional_id(p.get("conversation_id"))?;
    let created = p["created_at"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or(Error::Invalid)?;
    if conversation.unwrap_or("global") != scope || conversation == Some("global") {
        return Err(Error::Invalid);
    }
    if kind == "message" {
        let parent = optional_id(p.get("reply_to_message_id"))?;
        let selected = optional_id(p.get("selected_reply_id"))?;
        if conversation.is_none()
            || parent == Some(id)
            || selected == Some(id)
            || !matches!(
                (p["role"].as_str(), parent, selected),
                (Some("user"), None, _) | (Some("assistant"), Some(_), None)
            )
            || p.get("is_control").is_some_and(|v| v != false && v != 0)
            || !p["content"].is_string()
            || !p["sources"].is_array()
            || !(p["reasoning"].is_null() || p["reasoning"].is_string())
            || !(p["proposal"].is_null() || p["proposal"].is_object())
            || ["tool_events", "timeline"]
                .iter()
                .any(|k| !p[*k].is_null() && !p[*k].is_array())
        {
            return Err(Error::Invalid);
        }
        let metadata = super::super::portable_metadata(
            &p["sources"],
            &p["tool_events"],
            &p["timeline"],
            &p["proposal"],
        );
        return Ok(
            json!({"conversationId":conversation,"role":p["role"],"content":p["content"],
            "createdAt":created,"replyToMessageId":parent,"selectedReplyId":selected,
            "reasoning":p["reasoning"],"sources":metadata["sources"],"toolEvents":metadata["tool_events"],
            "timeline":metadata["timeline"],"proposal":metadata["proposal"]}),
        );
    }
    let message = optional_id(p.get("message_id"))?;
    if (message.is_some() && conversation.is_none())
        || !matches!(
            p["call_type"].as_str(),
            Some("chat" | "proposal" | "embedding")
        )
        || ["model", "provider"]
            .iter()
            .any(|k| p[*k].as_str().is_none_or(|v| v.trim().is_empty()))
        || ["usage_status", "cost_source"]
            .iter()
            .any(|k| !matches!(p[*k].as_str(), Some("actual" | "estimated" | "unavailable")))
        || ["input_tokens", "output_tokens", "cached_tokens"]
            .iter()
            .any(|k| {
                !matches!(p.get(*k), Some(Value::Null)) && p[*k].as_i64().is_none_or(|n| n < 0)
            })
        || [
            "cost_usd",
            "input_price_per_million",
            "output_price_per_million",
        ]
        .iter()
        .any(|k| {
            !matches!(p.get(*k), Some(Value::Null))
                && p[*k].as_f64().is_none_or(|n| !n.is_finite() || n < 0.0)
        })
    {
        return Err(Error::Invalid);
    }
    Ok(
        json!({"conversationId":conversation,"messageId":message,"createdAt":created,
        "callType":p["call_type"],"provider":p["provider"],"model":p["model"],
        "inputTokens":p["input_tokens"],"outputTokens":p["output_tokens"],"cachedTokens":p["cached_tokens"],
        "costUsd":p["cost_usd"],"inputPricePerMillion":p["input_price_per_million"],
        "outputPricePerMillion":p["output_price_per_million"],"usageStatus":p["usage_status"],"costSource":p["cost_source"]}),
    )
}

pub(in crate::local_db) fn project(kind: &str, id: &str, scope: &str, raw: &str) -> Result<Change, Error> {
    if kind=="folder_event"{
        let v:Value=serde_json::from_str(raw).map_err(|_|Error::Invalid)?;
        crate::local_db::folders::parse(&v)?;
        return Ok(Change::Upsert(v))
    }
    if kind=="history_pin"{
        let v:Value=serde_json::from_str(raw).map_err(|_|Error::Invalid)?;
        crate::local_db::history::pin_data(&v)?;
        return Ok(Change::Upsert(v))
    }
    if kind=="attachment_event"{
        let v:Value=serde_json::from_str(raw).map_err(|_|Error::Invalid)?;
        crate::local_db::file_events::check(&v)?;
        return Ok(Change::Upsert(v))
    }
    match kind {
        "workspace" if id != scope => return Err(Error::Invalid),
        "ai_preferences" if id != "default" || scope != "global" => return Err(Error::Invalid),
        "workspace" | "note" | "tag" | "conversation" | "ai_preferences" | "message"
        | "ai_call" => (),
        _ => return Err(Error::Unsupported),
    }
    let p: Value = serde_json::from_str(raw).map_err(|_| Error::Invalid)?;
    if p == json!({"deleted":true})
        || (kind == "note" && p["deleted"] == true && p.get("noteHistory").is_some()
            && p.as_object().is_some_and(|o| o.len() == 2))
    {
        return if kind == "ai_preferences" {
            Err(Error::Invalid)
        } else {
            Ok(Change::Tombstone)
        };
    }
    let field = |key: &str| p[key].as_str().ok_or(Error::Invalid);
    let flag = |key: &str| match p[key].as_i64() {
        Some(0) => Ok(false),
        Some(1) => Ok(true),
        _ => Err(Error::Invalid),
    };
    let model = |key: &str| {
        field(key).and_then(|m| super::super::valid_model_id(m).then_some(m).ok_or(Error::Invalid))
    };
    if kind == "ai_preferences" {
        let instructions = field("system_instructions")?;
        let temperature = p["temperature"].as_f64().ok_or(Error::Invalid)?;
        let tokens = p["max_tokens"].as_i64().ok_or(Error::Invalid)?;
        let calls = p["max_tool_calls"].as_i64().ok_or(Error::Invalid)?;
        if p.get("deleted").is_some()
            || instructions.encode_utf16().count() > 4000
            || !(0.0..=2.0).contains(&temperature)
            || !(1..=8192).contains(&tokens)
            || !(1..=10).contains(&calls)
        {
            return Err(Error::Invalid);
        }
        let mut prefs=json!({"defaultModel":model("default_model")?,
            "notesEnabled":flag("notes_enabled")?,"webEnabled":flag("web_enabled")?,
            "temperature":temperature,"maxTokens":tokens,"maxToolCalls":calls,"systemInstructions":instructions});
        if let Some(limits)=p.get("fileLimits"){
            if !crate::local_db::settings::valid_limits(limits){return Err(Error::Invalid)}
            prefs["fileLimits"]=limits.clone();
        }
        if let Some(profile)=p.get("profile"){
            if !crate::local_db::profile::valid(profile){return Err(Error::Invalid)}
            prefs["profile"]=profile.clone();
        }
        return Ok(Change::Upsert(prefs));
    }
    if field("id")? != id || p.get("deleted").is_some() {
        return Err(Error::Invalid);
    }
    let version = || {
        p["version"]
            .as_i64()
            .filter(|v| *v > 0)
            .ok_or(Error::Invalid)
    };
    let data = match kind {
        "message" | "ai_call" => project_history(kind, id, scope, &p)?,
        "tag" => {
            let version = version()?;
            match p.get("status").map(Value::as_str) {
                Some(Some("deleted")) => return Ok(Change::TagTombstone { version }),
                Some(Some("merged")) => {
                    let target = field("merged_into")?;
                    if target.trim().is_empty() || target == id {
                        return Err(Error::Invalid);
                    }
                    json!({"status":"merged","mergedInto":target,"version":version})
                }
                None | Some(Some("active")) => {
                    let name = field("name")?;
                    let aliases = p["aliases"].as_array().ok_or(Error::Invalid)?;
                    let mut names = HashSet::from([name]);
                    if name.trim().is_empty()
                        || aliases.len() > 64
                        || aliases.iter().any(|a| {
                            a.as_str()
                                .is_none_or(|s| s.trim().is_empty() || !names.insert(s))
                        })
                    {
                        return Err(Error::Invalid);
                    }
                    json!({"status":"active","name":name,"descriptionMd":field("description_md")?,"aliases":aliases,"version":version})
                }
                _ => return Err(Error::Invalid),
            }
        }
        "conversation" => {
            let sources: Vec<String> =
                serde_json::from_str(field("source_workspace_ids")?).map_err(|_| Error::Invalid)?;
            let mut seen = HashSet::new();
            if field("workspace_id")? != scope
                || sources.len() > 20
                || sources
                    .iter()
                    .any(|s| s.trim().is_empty() || !seen.insert(s))
                || !matches!(p.get("note_id"), Some(Value::Null))
                    && field("note_id")?.trim().is_empty()
            {
                return Err(Error::Invalid);
            }
            json!({"workspaceId":scope,"noteId":p["note_id"],"title":field("title")?,"subtitle":field("subtitle")?,
                "model":model("model")?,"notesEnabled":flag("notes_enabled")?,"webEnabled":flag("web_enabled")?,
                "sourceWorkspaceIds":sources,"createdAt":field("created_at")?,"updatedAt":field("updated_at")?})
        }
        "workspace" => json!({"name":field("name")?, "description":field("description")?}),
        "note" => {
            let path = field("path")?;
            validate_snapshot_path(path).map_err(|_| Error::Invalid)?;
            if field("workspace_id")? != scope {
                return Err(Error::Invalid);
            }
            json!({"workspaceId":scope,"path":path,"title":field("title")?,
                "body":field("body")?,"version":version()?})
        }
        _ => return Err(Error::Unsupported),
    };
    Ok(Change::Upsert(data))
}
