use super::*;
use crate::{local_db::personal_drive::oauth, manual_sync};
use std::collections::HashMap;

const BUSY: &str = "正在同步或更新授權，請稍後重試。";

struct Site {
    id: String,
    label: String,
    slot: Result<Option<String>, &'static str>,
}

fn sites(app: &AppHandle) -> Result<Vec<Site>, String> {
    let store = app.state::<LocalStore>();
    let mut result = Vec::new();
    for site in store.sync_connections().map_err(|_| "無法讀取同步站點。")? {
        let provider = match site.provider.as_str() {
            "cloudflare" => "R2",
            "google" => "Google Drive",
            "onedrive" => "OneDrive",
            _ => continue,
        };
        let slot = store.cloud_config(&site.connection_id).and_then(|config| {
            if site.provider == "cloudflare" && config.origin.starts_with("https://") {
                Ok(Some(manual_sync::account(&config.origin, &config.dataset)))
            } else if config.origin.starts_with(&format!("{}:", site.provider)) {
                oauth::credential_slot(app, &config)
            } else {
                Err("scope")
            }
        });
        result.push(Site {
            id: site.connection_id,
            label: format!(
                "{provider} · {} · {} · {}",
                site.name, site.dataset, site.endpoint
            )
            .replace(char::is_control, " "),
            slot,
        });
    }
    Ok(result)
}

// A single-site action covers every binding
// using that same OS entry. Never accept a keyring slot from the WebView.
fn selected(sites: &[Site], id: &str) -> Result<Vec<usize>, String> {
    let slot = sites
        .iter()
        .find(|s| s.id == id)
        .and_then(|s| s.slot.as_ref().ok()?.as_deref())
        .ok_or("站點不存在或無可管理的本機授權。")?;
    Ok(sites
        .iter()
        .enumerate()
        .filter_map(|(i, s)| (s.slot.as_ref().ok()?.as_deref() == Some(slot)).then_some(i))
        .collect())
}

fn inspect_sites(
    sites: &[Site],
    targets: &[usize],
    mut access: impl FnMut(&str, bool) -> Result<bool, ()>,
) -> Vec<Value> {
    let mut seen = HashMap::new();
    sites
        .iter()
        .enumerate()
        .map(|(i, s)| {
            let clear = targets.contains(&i);
            let state = match &s.slot {
                Ok(None) => "platform",
                Err(_) => "unknown",
                Ok(Some(key)) => match *seen.entry(key).or_insert_with(|| access(key, clear)) {
                    Ok(true) if !clear => "saved",
                    Ok(false) if clear => "cleared",
                    Ok(false) => "missing",
                    _ if clear => "failed",
                    _ => "unknown",
                },
            };
            json!({"id":s.id, "label":s.label, "state":state})
        })
        .collect()
}

fn ai_targets(db: &Connection) -> Result<Vec<(String, String, String)>, String> {
    let mut q = db
        .prepare("SELECT id,provider,name FROM accounts ORDER BY rowid")
        .map_err(|_| ERROR)?;
    q.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
        .map_err(|_| ERROR)?
        .collect::<rusqlite::Result<_>>()
        .map_err(|_| ERROR.into())
}

async fn clear_ai<F: Future<Output = Result<(), String>>>(
    mut erase: impl FnMut(String, String, bool) -> F,
    targets: Vec<(String, String, String)>,
    db: &mut Connection,
) -> Vec<Value> {
    let mut results = vec![];
    for (id, provider, name) in targets {
        let legacy = matches!(id.as_str(), "openrouter.active" | "tavily.active");
        let valid = legacy
            || id
                .strip_prefix("ai.")
                .is_some_and(|v| Uuid::parse_str(v).is_ok());
        let erased = valid && erase(id.clone(), provider.clone(), legacy).await.is_ok();
        // Keep routes, host identity and built-in legacy placeholders.
        let ok = erased
            && (legacy
                || db
                    .execute("DELETE FROM accounts WHERE id=?1", [&id])
                    .is_ok());
        results.push(json!({"label":format!("{provider} · {name}"), "ok":ok}));
    }
    results
}

async fn erase_account(
    app: &AppHandle,
    id: String,
    provider: String,
    legacy: bool,
) -> Result<(), String> {
    if legacy {
        let pending = id.replace(".active", ".pending");
        credentials::delete_credential(app.clone(), pending).await?;
    } else if provider == "chatgpt" {
        vault::clear(app, &id).await?;
    }
    credentials::delete_credential(app.clone(), id.clone()).await?;
    if read_credential(app.clone(), id).await?.is_some() {
        return Err(ERROR.to_owned());
    }
    Ok(())
}

#[tokio::test]
async fn device_partial_ai_cleanup_preserves_routes_and_retry() {
    let mut db = Connection::open_in_memory().unwrap();
    init(&db).unwrap();
    let locked = format!("ai.{}", Uuid::new_v4());
    let good = format!("ai.{}", Uuid::new_v4());
    for id in [&locked, &good, &"sync.invalid".to_string()] {
        db.execute(
            "INSERT INTO accounts VALUES(?1,'openai','test','key')",
            [id],
        )
        .unwrap();
    }
    assign(&db, "", "", "chat", &good).unwrap();
    let targets = ai_targets(&db).unwrap();
    let results = clear_ai(
        |id, _, _| {
            assert_ne!(id, "sync.invalid");
            std::future::ready(if id == locked {
                Err("fake".into())
            } else {
                Ok(())
            })
        },
        targets,
        &mut db,
    )
    .await;
    assert_eq!(results.iter().filter(|v| v["ok"] == false).count(), 2);
    assert!(provider(&db, &locked).is_ok());
    assert!(provider(&db, &good).is_err());
    assert_eq!(route(&db, "", "", "chat").unwrap(), good);
    assert!(provider(&db, "tavily.active").is_ok());
}

pub(super) async fn request(
    app: &AppHandle,
    window: tauri::WebviewWindow,
    op: &str,
    id: &str,
    cache: &ModelCatalogCache,
) -> Result<ApiReply, String> {
    let _sync = manual_sync::ACTIVE.try_lock().map_err(|_| BUSY)?;
    let _ai = credentials::MUTATION.try_lock().map_err(|_| BUSY)?;
    let sites = sites(app)?;
    let all = op == "clearDevice";
    let targets = match op {
        "deviceStatus" => vec![],
        "clearSite" => selected(&sites, id)?,
        "clearDevice" => (0..sites.len()).collect(),
        _ => return Err("不支援此操作".into()),
    };
    let mut ai = vec![];
    if all || !targets.is_empty() {
        let plan = if all {
            let db = db(app)?;
            Some((ai_targets(&db)?, db))
        } else {
            None
        };
        let target = if all {
            format!(
                "清除本機全部已登記的 AI 連線（含自訂端點）與同步憑證？共 {} 個同步站點。",
                sites.len()
            )
        } else {
            let labels = targets
                .iter()
                .map(|&i| sites[i].label.as_str())
                .collect::<Vec<_>>()
                .join("\n");
            format!("清除以下站點共用的本機同步憑證？\n{labels}")
        };
        let scope = if cfg!(windows) {
            "同一 Windows 使用者共用授權的其他安裝也會受影響。"
        } else {
            "Google Play 服務管理的授權不會清除。"
        };
        let prompt = format!(
            "{target}\n{scope}\n保留工作區、筆記、附件、站點及同步紀錄。需重新授權。\n不會撤銷遠端授權或中止已送出的請求。"
        );
        if !crate::backup_preview::confirm_operation(window, prompt, false)
            .await
            .map_err(|_| "無法開啟原生確認，未清除授權。")?
        {
            return Err("已取消，未清除授權。".into());
        }
        manual_sync::settings::invalidate().map_err(|_| BUSY)?;
        if let Some((accounts, mut db)) = plan {
            cache.clear();
            ai = clear_ai(
                |id, provider, legacy| erase_account(app, id, provider, legacy),
                accounts,
                &mut db,
            )
            .await;
        }
    }
    let handle = app.clone();
    let rows =
        tauri::async_runtime::spawn_blocking(move || access_sites(&handle, &sites, &targets))
            .await
            .map_err(|_| "無法確認清除結果，請重新檢查授權。")?;
    Ok(ApiReply {
        status: 200,
        body: json!({"sites":rows,"ai":ai}),
    })
}

fn access_sites(app: &AppHandle, sites: &[Site], targets: &[usize]) -> Vec<Value> {
    let ring = app.keyring();
    inspect_sites(sites, targets, |key, clear| {
        if clear {
            ring.store.delete(key).map_err(|_| ())?;
        }
        ring.store
            .get_password(key)
            .map(|v| v.is_some())
            .map_err(|_| ())
    })
}

#[cfg(all(test, windows))]
pub(super) fn sandbox_cleanup(app: &AppHandle, phase: &str, db: &mut Connection) {
    // Separate canaries leave the uninstall-retention probe intact.
    let ds = "sandbox-clear";
    let sites = [
        crate::manual_sync::sandbox_key(ds),
        crate::local_db::personal_drive::sandbox_key(ds),
    ]
    .into_iter()
    .enumerate()
    .map(|(i, key)| Site {
        id: i.to_string(),
        label: i.to_string(),
        slot: Ok(Some(key)),
    })
    .collect::<Vec<_>>();
    let id = "ai.53763805-8c61-46a0-9479-9b6bf38d30af";
    let plan = "synthetic-session".repeat(160);
    let ring = app.keyring();
    let status = |expected: [&str; 2]| {
        let rows = access_sites(app, &sites, &[]);
        for (row, state) in rows.iter().zip(expected) {
            assert_eq!(row["state"], state);
        }
    };
    match phase {
        "desktop-write" | "package-write" => {
            status(["missing", "missing"]);
            assert!(ring.store.get_password(id).unwrap().is_none());
            for site in &sites {
                ring.store
                    .set_password(site.slot.as_ref().unwrap().as_ref().unwrap(), "synthetic")
                    .unwrap();
            }
            assert!(vault::replace(app, id, &plan));
            db.execute(
                "INSERT INTO accounts VALUES(?1,'chatgpt','synthetic','login')",
                [id],
            )
            .unwrap();
            assign(db, "", "", "chat", id).unwrap();
            status(["saved", "saved"]);
        }
        "package-read" => {
            status(["saved", "saved"]);
            assert_eq!(
                tauri::async_runtime::block_on(vault::read(app.clone(), id.into())).unwrap(),
                Some(plan)
            );
            let only = selected(&sites, "0").unwrap();
            access_sites(app, &sites, &only);
            status(["missing", "saved"]);
            access_sites(app, &sites, &[0, 1]);
            let accounts = ai_targets(db)
                .unwrap()
                .into_iter()
                .filter(|a| a.0 == id)
                .collect();
            let result = tauri::async_runtime::block_on(clear_ai(
                |id, p, l| erase_account(app, id, p, l),
                accounts,
                db,
            ));
            assert_eq!(result[0]["ok"], true);
        }
        "after-msix" | "after-nsis" => (),
        _ => return,
    }
    if !phase.ends_with("-write") {
        status(["missing", "missing"]);
        assert!(ring.store.get_password(id).unwrap().is_none());
        assert!(provider(db, id).is_err());
        assert_eq!(route(db, "", "", "chat").unwrap(), id);
    }
}

#[test]
fn device_scope_and_partial_cleanup() {
    let site = |id: &str, slot| Site {
        id: id.into(),
        label: id.into(),
        slot,
    };
    let sites = vec![
        site("a", Ok(Some("fake".into()))),
        site("b", Ok(Some("fake".into()))),
        site("c", Ok(Some("locked".into()))),
        site("d", Ok(None)),
        site("e", Err("scope")),
    ];
    for id in ["fake", "d", "e", ""] {
        assert!(selected(&sites, id).is_err());
    }
    let targets = selected(&sites, "b").unwrap();
    assert_eq!(targets, [0, 1]);
    let mut writes = 0;
    let rows = inspect_sites(&sites, &targets, |_, clear| {
        if clear {
            writes += 1;
        }
        Ok(!clear)
    });
    assert_eq!(writes, 1);
    assert_eq!(rows[2]["state"], "saved");
    let rows = inspect_sites(&sites, &[0, 1, 2, 3, 4], |key, _| {
        if key == "locked" { Err(()) } else { Ok(false) }
    });
    let states: Vec<_> = rows.iter().map(|v| v["state"].as_str().unwrap()).collect();
    assert_eq!(
        states,
        ["cleared", "cleared", "failed", "platform", "unknown"]
    );
    assert!(!json!(rows).to_string().contains("fake"));
}
