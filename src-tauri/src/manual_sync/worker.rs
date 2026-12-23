use crate::local_db::sync_provider::{Commit, Provider, Receipt};
use reqwest::{Client, Url};
use sha2::{Digest, Sha256};

pub(super) struct Worker {
    pub origin: Url,
    pub token: String,
    pub client: Client,
}

impl Worker {
    pub(super) fn request(
        &self,
        path: &str,
        dataset: &str,
        id: Option<&str>,
        body: Option<(&[u8], Option<&str>)>,
    ) -> Result<Option<Vec<u8>>, ()> {
        let mut url = self.origin.clone();
        url.set_path(path);
        url.query_pairs_mut().append_pair("dataset", dataset);
        if let Some(id) = id {
            url.query_pairs_mut().append_pair("id", id);
        }
        let request = if path == "vectors/object" && body.is_some() {
            self.client.put(url).body(body.unwrap().0.to_vec())
        } else if let Some((data, parent)) = body {
            if let Some(p) = parent {
                url.query_pairs_mut().append_pair("parent", p);
            }
            self.client.post(url).body(data.to_vec())
        } else {
            self.client.get(url)
        };
        tauri::async_runtime::block_on(async {
            let mut response = request
                .bearer_auth(&self.token)
                .send()
                .await
                .map_err(|_| ())?;
            if path == "vectors/check" && matches!(response.status().as_u16(), 400 | 404) {
                return Ok(None);
            }
            if response.status().as_u16() == 409 && path == "commit" {
                return Ok(None);
            }
            if response.status().as_u16() != 200 {
                return Err(());
            }
            let max = if path == "vectors/object" {
                1024 * 1024
            } else if path == "fetch" {
                64 * 1024 * 1024
            } else {
                1024
            };
            let mut out = Vec::new();
            while let Some(chunk) = response.chunk().await.map_err(|_| ())? {
                if out.len() + chunk.len() > max {
                    return Err(());
                }
                out.extend_from_slice(&chunk);
            }
            if path == "fetch"
                && response
                    .headers()
                    .get("x-bundle-sha256")
                    .and_then(|v| v.to_str().ok())
                    != Some(format!("{:x}", Sha256::digest(&out)).as_str())
            {
                return Err(());
            }
            Ok(Some(out))
        })
    }
    fn cursor(&self, path: &str, dataset: &str, id: Option<&str>) -> Result<Option<String>, ()> {
        let bytes = self.request(path, dataset, id, None)?.ok_or(())?;
        let payload: serde_json::Value = serde_json::from_slice(&bytes).map_err(|_| ())?;
        match payload.get("cursor") {
            Some(serde_json::Value::Null) => Ok(None),
            Some(serde_json::Value::String(s)) if !s.is_empty() && s.len() <= 100 => {
                Ok(Some(s.clone()))
            }
            _ => Err(()),
        }
    }
}
impl Provider for Worker {
    type Error = ();
    fn head(&self, dataset: &str) -> Result<Option<String>, ()> {
        self.cursor("head", dataset, None)
    }
    fn fetch(&self, dataset: &str, cursor: &str) -> Result<Vec<u8>, ()> {
        self.request("fetch", dataset, Some(cursor), None)?
            .ok_or(())
    }
    fn commit(
        &self,
        dataset: &str,
        parent: Option<&str>,
        id: &str,
        data: &[u8],
    ) -> Result<Commit, ()> {
        let Some(bytes) = self.request("commit", dataset, Some(id), Some((data, parent)))? else {
            return Ok(Commit::StaleHead);
        };
        let response: serde_json::Value = serde_json::from_slice(&bytes).map_err(|_| ())?;
        if response["cursor"] != id {
            return Err(());
        }
        Ok(Commit::Accepted { cursor: id.into() })
    }
    fn receipt(&self, dataset: &str, id: &str) -> Result<Receipt, ()> {
        match self.cursor("receipt", dataset, Some(id))? {
            Some(cursor) if cursor == id => Ok(Receipt::Committed { cursor }),
            None => Ok(Receipt::Unconfirmed),
            _ => Err(()),
        }
    }
}
