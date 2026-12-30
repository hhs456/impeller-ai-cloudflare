//! Native-only HTTP boundary. Run on the manual sync blocking worker.
use super::*;
use api::{Request, Response};
use reqwest::{Client, header};
use std::time::Duration;

pub(crate) trait Wire {
    fn execute(&self, request: reqwest::Request, limit: usize) -> Result<Response>;
}
use crate::manual_sync::progress::Progress;
use std::sync::Arc;
pub(crate) struct Http(Client, pub(super) Option<Arc<Progress>>);
impl Http {
    pub(crate) fn new() -> Result<Self> {
        Client::builder()
            .https_only(true)
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(60))
            .connect_timeout(Duration::from_secs(10))
            .build()
            .map(|client| Self(client, None))
            .map_err(|_| Error::Unknown)
    }
}
impl Wire for Http {
    fn execute(&self, request: reqwest::Request, limit: usize) -> Result<Response> {
        let progress = self.1.as_deref();
        if let Some(p) = progress {
            p.drive_start().map_err(|_| Error::Unknown)?;
        }
        let sent = request
            .body()
            .and_then(|b| b.as_bytes())
            .map_or(0, |b| b.len());
        let read = request.method() == reqwest::Method::GET;
        let transfer = async {
            let mut response = self.0.execute(request).await.map_err(|_| Error::Unknown)?;
            if let Some(p) = progress {
                p.add(sent);
            }
            let status = response.status().as_u16();
            let location = response
                .headers()
                .get(header::LOCATION)
                .and_then(|h| h.to_str().ok())
                .map(str::to_owned);
            if response.content_length().is_some_and(|n| n > limit as u64) {
                return Err(Error::Limit);
            }
            let mut body = Vec::new();
            while let Some(chunk) = response.chunk().await.map_err(|_| Error::Unknown)? {
                if chunk.len() > limit - body.len() {
                    return Err(Error::Limit);
                }
                if let Some(p) = progress {
                    p.add(chunk.len());
                }
                body.extend_from_slice(&chunk);
            }
            if let Some(p) = progress {
                p.drive_done();
            }
            Ok(Response {
                status,
                location,
                body,
            })
        };
        tauri::async_runtime::block_on(async {
            // Never interrupt an in-flight write with an uncertain outcome.
            if let Some(p) = progress.filter(|_| read) {
                tokio::select! {
                    result=transfer=>result,
                    _=async {while !p.drive_stopped(){tokio::time::sleep(Duration::from_millis(200)).await;}}=>Err(Error::Unknown)
                }
            } else {
                transfer.await
            }
        })
    }
}
pub(crate) struct Session<W> {
    pub(crate) backend: Backend,
    pub(crate) identity: String,
    pub(crate) access: String,
    pub(crate) wire: W,
}
pub(crate) fn authorize(req: &mut reqwest::Request, access: &str) -> Result<()> {
    if access.is_empty() || access.bytes().any(|b| !b.is_ascii_graphic()) {
        return Err(Error::Authorization);
    }
    let mut value = header::HeaderValue::from_str(&format!("Bearer {access}"))
        .map_err(|_| Error::Authorization)?;
    value.set_sensitive(true);
    req.headers_mut().insert(header::AUTHORIZATION, value);
    Ok(())
}
impl<W: Wire> Transport for Session<W> {
    fn account(&self) -> &str {
        &self.identity
    }
    fn send(&self, r: Request<'_>) -> Result<Response> {
        let host = r.url.host_str().ok_or(Error::Invalid)?;
        if r.url.scheme() != "https"
            || r.url.port().is_some()
            || !r.url.username().is_empty()
            || r.url.password().is_some()
            || r.url.fragment().is_some()
        {
            return Err(Error::Invalid);
        }
        if r.bearer {
            let expected = match self.backend {
                Backend::Google => "www.googleapis.com",
                Backend::OneDrive => "graph.microsoft.com",
            };
            if host != expected {
                return Err(Error::Authorization);
            }
        } else if self.backend != Backend::OneDrive
            || ![
                ".files.1drv.com",
                ".up.1drv.com",
                ".sharepoint.com",
                ".storage.live.com",
            ]
            .iter()
            .any(|suffix| host.ends_with(suffix))
        {
            return Err(Error::Invalid);
        }
        let mut req = reqwest::Request::new(r.method, r.url);
        if r.bearer {
            authorize(&mut req, &self.access)?;
        }
        for (key, value) in [
            (header::CONTENT_TYPE, r.content_type),
            (header::CONTENT_RANGE, r.range),
        ] {
            if let Some(v) = value {
                req.headers_mut()
                    .insert(key, v.parse().map_err(|_| Error::Invalid)?);
            }
        }
        if !r.body.is_empty() {
            *req.body_mut() = Some(r.body.to_vec().into());
        }
        self.wire.execute(req, MAX_FILE)
    }
}
