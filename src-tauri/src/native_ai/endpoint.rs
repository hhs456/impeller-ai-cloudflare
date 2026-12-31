use super::*;

pub(crate) fn custom(p: &str) -> bool {
    matches!(p, "ollama" | "compatible")
}

// Persist a single provider/name pair for legacy conversation and sync validators.
pub fn chat_id(model: &str) -> Option<String> {
    if model.is_empty()
        || !model
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"/_:.+-".contains(&b))
    {
        return None;
    }
    let id = format!("custom/{}", model.replace('+', "+p").replace('/', "+s"));
    (id.len() <= 160).then_some(id)
}

pub fn wire_model<'a>(
    ep: Option<&Endpoint>,
    id: &'a str,
) -> Result<std::borrow::Cow<'a, str>, String> {
    let Some(ep) = ep else {
        if id.starts_with("custom/") {
            return Err("請先選擇自訂服務或改用目前連線的模型。".into());
        }
        return Ok(id.into());
    };
    let name = id
        .strip_prefix("custom/")
        .ok_or("請先選擇自訂服務的對話模型。")?
        .replace("+s", "/")
        .replace("+p", "+");
    if chat_id(&name).as_deref() != Some(id) || (!ep.chat.is_empty() && ep.chat != name) {
        return Err("請重新選擇此連線的對話模型。".into());
    }
    Ok(name.into())
}

#[derive(Serialize, Deserialize)]
pub(crate) struct Endpoint {
    pub base: String,
    pub key: String,
    pub chat: String,
    pub embedding: String,
    revision: String,
}

impl Endpoint {
    pub fn parse(raw: &str) -> Result<Self, String> {
        serde_json::from_str(raw).map_err(|_| "請重新設定自訂連線。".into())
    }

    pub fn revision(&self)->&str { &self.revision }

    pub fn index_id(&self) -> Result<String, String> {
        if self.embedding.is_empty() {
            return Err("此連線未指定向量模型。".into());
        }
        let hash =
            sha2::Sha256::digest(json!([self.base, self.embedding, self.revision]).to_string());
        Ok(format!(
            "custom/{:.32}/{}",
            format!("{hash:x}"),
            self.embedding
        ))
    }

    fn from_input(input: &Value) -> Result<Self, String> {
        let get = |k: &str| input[k].as_str().unwrap_or("").trim().to_owned();
        let url = reqwest::Url::parse(&get("base")).map_err(|_| "請輸入完整 API 網址。")?;
        let local = match url.host_str() {
            Some("localhost" | "[::1]") => true,
            Some(host) => host
                .parse::<std::net::Ipv4Addr>()
                .is_ok_and(|ip| ip.is_private() || ip.is_loopback()),
            None => false,
        };
        if !(url.scheme() == "https" || (local && url.scheme() == "http"))
            || url.host_str().is_none()
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
            || url.as_str().len() > 384
        {
            return Err(
                "請用 HTTPS，僅本機或私人 IPv4 可用 HTTP。網址不得包含帳密、參數或片段。".into(),
            );
        }
        let ep = Self {
            base: url.as_str().trim_end_matches('/').to_string(),
            key: get("key"),
            chat: get("chatModel"),
            embedding: get("embedding"),
            revision: get("revision"),
        };
        if !ep.chat.is_empty() && chat_id(&ep.chat).is_none() {
            return Err("對話模型 ID 格式無效。".into());
        }
        if ep.key.chars().any(char::is_control)
            || [&ep.embedding, &ep.chat, &ep.revision]
                .iter()
                .any(|s| s.len() > 128 || s.chars().any(|c| c.is_whitespace() || c.is_control()))
        {
            return Err("金鑰或模型識別格式無效。".into());
        }
        if !ep.embedding.is_empty()
            && (ep.revision.is_empty()
                || ep.embedding.len() > 88
                || !ep
                    .embedding
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"-_.:/".contains(&b)))
        {
            return Err("向量模型需填入版本，模型 ID 限 88 個英數或 -_.:/ 字元。".into());
        }
        Ok(ep)
    }

    pub async fn setup(input: &Value, window: tauri::WebviewWindow) -> Result<String, String> {
        let ep = Self::from_input(input)?;
        let warning = if ep.base.starts_with("http:") {
            "此連線未加密，網路上的其他人可能讀取資料。"
        } else {
            ""
        };
        let message = format!(
            "允許連線到 {}？\n{}測試會要求模型清單，使用時可能傳送金鑰、對話及筆記片段。請確認服務可信。",
            ep.base, warning
        );
        if !crate::backup_preview::confirm_operation(window, message, false)
            .await
            .map_err(|_| "無法確認服務網址。")?
        {
            return Err("已取消連線。".into());
        }
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(15))
            .build()
            .map_err(|_| "無法初始化連線。")?;
        let mut request = client.get(format!("{}/models", ep.base));
        if !ep.key.is_empty() {
            request = request.bearer_auth(&ep.key);
        }
        let mut response = request
            .send()
            .await
            .map_err(|_| "無法連線，請確認網址、連接埠與服務。")?;
        if response.status().is_success() {
            let mut bytes = Vec::new();
            while let Some(chunk) = response.chunk().await.map_err(|_| "讀取模型清單失敗。")?
            {
                if bytes.len() + chunk.len() > 2_097_152 {
                    return Err("模型清單過大。".into());
                }
                bytes.extend_from_slice(&chunk);
            }
            let data: Value = serde_json::from_slice(&bytes).map_err(|_| "模型清單格式錯誤。")?;
            if !data["data"].is_array() {
                return Err("此網址未提供相容模型清單。".into());
            }
        } else if !matches!(response.status().as_u16(), 404 | 405)
            || (ep.chat.is_empty() && ep.embedding.is_empty())
        {
            return Err(format!(
                "無法讀取模型清單（HTTP {}），請核對網址及授權。",
                response.status().as_u16()
            ));
        }
        serde_json::to_string(&ep).map_err(|_| "無法儲存連線。".into())
    }
}

#[test]
fn endpoint_validation_and_identity() {
    let raw = "user/test:1+p+s";
    let id = chat_id(raw).unwrap();
    assert!(wire_model(None, &id).is_err());
    let mut v = json!({"base":"http://127.0.0.1:11434/v1/","embedding":"test:1","revision":"v1"});
    let a = Endpoint::from_input(&v).unwrap();
    assert_eq!(wire_model(Some(&a), &id).unwrap(), raw);
    assert_eq!(a.base, "http://127.0.0.1:11434/v1");
    v["key"] = json!("sensitive");
    assert_eq!(a.index_id(), Endpoint::from_input(&v).unwrap().index_id());
    v["revision"] = json!("v2");
    assert_ne!(a.index_id(), Endpoint::from_input(&v).unwrap().index_id());
    for invalid in [
        "http://example.com",
        "file:///test",
        "https://a:b@example.com",
        "https://example.com/?key=secret",
    ] {
        v["base"] = json!(invalid);
        assert!(Endpoint::from_input(&v).is_err());
    }
}
