use super::{Error, MAX_FILE, Result, valid_id};
use reqwest::{Method, Url};
use serde_json::{Value, json};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Backend {
    Google,
    OneDrive,
}

// Authentication is supplied by the account-bound transport, only for the
// fixed API origin. Upload sessions and redirects carry their own authority.
pub(crate) struct Request<'a> {
    pub method: Method,
    pub url: Url,
    pub bearer: bool,
    pub content_type: Option<String>,
    pub range: Option<String>,
    pub body: &'a [u8],
}
pub(crate) struct Response {
    pub status: u16,
    pub body: Vec<u8>,
    pub location: Option<String>,
}
pub(crate) trait Transport {
    // Never follow redirects automatically. Enforce size limits while receiving.
    fn account(&self) -> &str;
    fn send(&self, request: Request<'_>) -> Result<Response>;
}

fn request<'a>(method: Method, url: &str, bearer: bool, body: &'a [u8]) -> Result<Request<'a>> {
    let url = Url::parse(url).map_err(|_| Error::Invalid)?;
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
        || url.port().is_some()
    {
        return Err(Error::Invalid);
    }
    Ok(Request {
        method,
        url,
        bearer,
        body,
        content_type: None,
        range: None,
    })
}
fn send(t: &impl Transport, r: Request<'_>) -> Result<Response> {
    let response = t.send(r)?;
    if response.body.len() > MAX_FILE {
        return Err(Error::Limit);
    }
    match response.status {
        401 | 403 => Err(Error::Authorization),
        429 | 500..=599 => Err(Error::Retry),
        _ => Ok(response),
    }
}
fn metadata(response: Response) -> Result<Value> {
    if response.status != 200 || response.body.len() > 65536 {
        return Err(Error::Unknown);
    }
    serde_json::from_slice(&response.body).map_err(|_| Error::Invalid)
}
const GOOGLE: &str = "https://www.googleapis.com/drive/v3/files";
const GRAPH: &str = "https://graph.microsoft.com/v1.0/me/drive/special/approot";
impl Backend {
    pub fn reserve(self, t: &impl Transport) -> Result<String> {
        match self {
            Self::Google => {
                let url = format!("{GOOGLE}/generateIds?count=1&space=appDataFolder");
                let v = metadata(send(t, request(Method::GET, &url, true, &[])?)?)?;
                v["ids"][0]
                    .as_str()
                    .filter(|s| valid_id(s))
                    .map(str::to_owned)
                    .ok_or(Error::Invalid)
            }
            Self::OneDrive => Ok(uuid::Uuid::new_v4().to_string()),
        }
    }
    pub fn read(self, t: &impl Transport, slot: &str) -> Result<Option<Vec<u8>>> {
        if !valid_id(slot) {
            return Err(Error::Invalid);
        }
        let url = match self {
            Self::Google => format!("{GOOGLE}/{slot}?alt=media"),
            Self::OneDrive => format!("{GRAPH}:/impeller-{slot}.bin:/content"),
        };
        let mut r = send(t, request(Method::GET, &url, true, &[])?)?;
        if r.status == 404 {
            return Ok(None);
        }
        if self == Self::OneDrive && r.status == 302 {
            let url = r.location.as_deref().ok_or(Error::Invalid)?;
            r = send(t, request(Method::GET, url, false, &[])?)?;
        }
        if r.status != 200 {
            return Err(Error::Unknown);
        }
        Ok(Some(r.body))
    }
    pub fn create(self, t: &impl Transport, slot: &str, bytes: &[u8]) -> Result<()> {
        self.create_named(t, slot, bytes, slot)
    }
    pub fn create_named(
        self,
        t: &impl Transport,
        slot: &str,
        bytes: &[u8],
        label: &str,
    ) -> Result<()> {
        self.create_described(t, slot, bytes, label, None)
    }
    pub(super) fn create_described(
        self,
        t: &impl Transport,
        slot: &str,
        bytes: &[u8],
        label: &str,
        description: Option<&str>,
    ) -> Result<()> {
        if !valid_id(label) || !valid_id(slot) || bytes.is_empty() || bytes.len() > MAX_FILE {
            return Err(Error::Invalid);
        }
        let label = if self == Self::OneDrive { slot } else { label };
        let name = format!("impeller-{label}.bin");
        let result = match self {
            Self::Google => {
                let boundary = uuid::Uuid::new_v4().simple().to_string();
                let mut meta = json!({"id":slot,"name":name,"parents":["appDataFolder"]});
                if let Some(index) = description {
                    meta["description"] = json!(index);
                }
                let mut body=format!("--{boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n{meta}\r\n--{boundary}\r\nContent-Type: application/octet-stream\r\n\r\n").into_bytes();
                body.extend_from_slice(bytes);
                body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
                let mut r = request(
                    Method::POST,
                    "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart",
                    true,
                    &body,
                )?;
                r.content_type = Some(format!("multipart/related; boundary={boundary}"));
                send(t, r)?
            }
            Self::OneDrive => {
                let body = json!({"item":{"name":name,"@microsoft.graph.conflictBehavior":"fail"}})
                    .to_string();
                let url = format!("{GRAPH}:/{name}:/createUploadSession");
                let mut r = request(Method::POST, &url, true, body.as_bytes())?;
                r.content_type = Some("application/json".into());
                let initial = send(t, r)?;
                if initial.status == 409 {
                    return Err(Error::Conflict);
                }
                let v = metadata(initial)?;
                let mut upload = request(
                    Method::PUT,
                    v["uploadUrl"].as_str().ok_or(Error::Invalid)?,
                    false,
                    bytes,
                )?;
                upload.range = Some(format!("bytes 0-{}/{}", bytes.len() - 1, bytes.len()));
                upload.content_type = Some("application/octet-stream".into());
                send(t, upload)?
            }
        };
        match result.status {
            200 | 201 => Ok(()),
            409 => Err(Error::Conflict),
            _ => Err(Error::Unknown),
        }
    }
}

// A list result can locate a previously paired marker, never elect a writer.
pub(crate) fn discover(t: &impl Transport, label: &str) -> Result<Option<String>> {
    if !valid_id(label) {
        return Err(Error::Invalid);
    }
    let mut r = request(Method::GET, GOOGLE, true, &[])?;
    r.url
        .query_pairs_mut()
        .append_pair("spaces", "appDataFolder")
        .append_pair(
            "q",
            &format!("trashed = false and name = 'impeller-{label}.bin'"),
        )
        .append_pair("fields", "nextPageToken,incompleteSearch,files(id)")
        .append_pair("pageSize", "2");
    let v = metadata(send(t, r)?)?;
    if !v["nextPageToken"].is_null() || v["incompleteSearch"] != false {
        return Err(Error::Conflict);
    }
    match v["files"].as_array().ok_or(Error::Invalid)?.as_slice() {
        [] => Ok(None),
        [file] => Ok(Some(
            file["id"]
                .as_str()
                .filter(|s| valid_id(s))
                .ok_or(Error::Invalid)?
                .into(),
        )),
        _ => Err(Error::Conflict),
    }
}

// A complete listing is required before deciding that an object is missing.
pub(super) fn vector_pages(
    t: &impl Transport,
    mut visit: impl FnMut(&Value) -> Result<()>,
) -> Result<()> {
    let mut page = String::new();
    let mut seen = std::collections::HashSet::new();
    let mut budget = super::MAX_SCAN;
    loop {
        let mut r = request(Method::GET, GOOGLE, true, &[])?;
        r.url
            .query_pairs_mut()
            .append_pair("spaces", "appDataFolder")
            .append_pair("q", "trashed = false and name contains 'impeller-'")
            .append_pair(
                "fields",
                "nextPageToken,incompleteSearch,files(id,name,description,sha256Checksum)",
            )
            .append_pair("pageSize", "200");
        if !page.is_empty() {
            r.url.query_pairs_mut().append_pair("pageToken", &page);
        }
        let response = send(t, r)?;
        if response.status != 200 {
            return Err(Error::Unknown);
        }
        budget = budget
            .checked_sub(response.body.len())
            .ok_or(Error::Limit)?;
        let v: Value = serde_json::from_slice(&response.body).map_err(|_| Error::Invalid)?;
        if v["incompleteSearch"] != false {
            return Err(Error::Conflict);
        }
        for file in v["files"].as_array().ok_or(Error::Invalid)? {
            visit(file)?;
        }
        if v["nextPageToken"].is_null() {
            return Ok(());
        }
        page = v["nextPageToken"]
            .as_str()
            .filter(|s| !s.is_empty() && s.len() <= 4096)
            .ok_or(Error::Invalid)?
            .to_owned();
        if seen.len() >= 1024 || !seen.insert(page.clone()) {
            return Err(Error::Conflict);
        }
    }
}

// Restrict lookups to the pinned slots. A short or ambiguous result is
// never evidence of an empty tail. Missing metadata forces a full read.
pub(super) fn verify_prefix(
    t: &impl Transport,
    frames: &std::collections::BTreeMap<String, (String, [u8; 32])>,
) -> Result<bool> {
    let slots: Vec<_> = frames.values().collect();
    for chunk in slots.chunks(32) {
        let mut expected = std::collections::HashMap::new();
        let mut names = Vec::new();
        for (slot, digest) in chunk.iter().copied() {
            if !valid_id(slot) { return Err(Error::Invalid); }
            let name = format!("impeller-{slot}.bin");
            names.push(format!("name = '{name}'"));
            expected.insert(name, (slot.as_str(), digest));
        }
        let mut r = request(Method::GET, GOOGLE, true, &[])?;
        r.url.query_pairs_mut()
            .append_pair("spaces", "appDataFolder")
            .append_pair("q", &format!("trashed = false and ({})", names.join(" or ")))
            .append_pair("fields", "nextPageToken,incompleteSearch,files(id,name,sha256Checksum)")
            .append_pair("pageSize", "100");
        let response = send(t, r)?;
        if matches!(response.status, 400 | 414) { return Ok(false); }
        let v = metadata(response)?;
        if v["incompleteSearch"] != false || !v["nextPageToken"].is_null() {
            return Err(Error::Conflict);
        }
        let mut complete = true;
        for f in v["files"].as_array().ok_or(Error::Invalid)? {
            let (slot, digest) = expected.remove(f["name"].as_str().ok_or(Error::Invalid)?)
                .ok_or(Error::Conflict)?;
            if f["id"] != slot { return Err(Error::Conflict); }
            let Some(checksum) = f["sha256Checksum"].as_str() else { complete = false; continue };
            if checksum != digest.iter().map(|b| format!("{b:02x}")).collect::<String>() {
                return Err(Error::Invalid);
            }
        }
        if !complete || !expected.is_empty() { return Ok(false); }
    }
    Ok(true)
}

pub(super) fn retire_google_part(t: &impl Transport, slot: &str) -> Result<()> {
    if !valid_id(slot) { return Err(Error::Invalid); }
    let req = request(Method::DELETE, &format!("{GOOGLE}/{slot}"), true, &[])?;
    if send(t, req)?.status != 204 { return Err(Error::Unknown); }
    Ok(())
}
