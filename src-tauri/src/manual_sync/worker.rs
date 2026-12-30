use crate::local_db::sync_provider::{Commit, ObjectError, Provider, Receipt};
use reqwest::{Client, Url};
use sha2::{Digest, Sha256};

use super::progress::Progress;
use std::{
    pin::Pin,
    sync::Arc,
    task::{Context, Poll},
    time::Duration,
};

struct Upload {
    data: Vec<u8>,
    offset: usize,
    progress: Arc<Progress>,
}
impl futures_core::Stream for Upload {
    type Item = Result<Vec<u8>, std::io::Error>;
    fn poll_next(mut self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        if self.offset == self.data.len() {
            return Poll::Ready(None);
        }
        if self.progress.stopped() {
            return Poll::Ready(Some(Err(std::io::ErrorKind::Interrupted.into())));
        }
        let end = (self.offset + 65536).min(self.data.len());
        let chunk = self.data[self.offset..end].to_vec();
        self.offset = end;
        self.progress.add(chunk.len());
        if end == self.data.len() {
            self.progress.finish_request();
        }
        Poll::Ready(Some(Ok(chunk)))
    }
}
pub(super) struct Worker {
    pub object_protocol: std::sync::atomic::AtomicU8,
    pub drive: Option<crate::local_db::personal_drive::oauth::Site>,
    pub progress: Arc<Progress>,
    pub upload: bool,
    pub acceleration: bool,
    pub revision: u64,
    pub origin: Url,
    pub token: String,
    pub client: Client,
}

impl Worker {
    #[cfg(test)]
    fn legacy(&self, dataset:&str)->Result<bool,&'static str>{
        self.probe(dataset,None)
    }
    pub(super) fn probe(&self, dataset:&str, binding:Option<(&super::LocalStore,&str)>)->Result<bool,&'static str>{
        if let Some(d)=&self.drive {self.progress.phase("核對雲端版本鏈",None,true).map_err(|_|"cancelled")?;d.probe_index(dataset).map_err(|_|if self.progress.stopped(){"cancelled"}else{"drive"})?;return Ok(false)}
        let bytes = self
            .request("head", dataset, None, None)
            .map_err(|_| self.progress.error())?
            .ok_or("transport")?;
        let head: serde_json::Value = serde_json::from_slice(&bytes).map_err(|_| "transport")?;
        match head.get("cursor") {
            Some(serde_json::Value::Null) => {}
            Some(serde_json::Value::String(s))
                if (1..=100).contains(&s.len())
                    && s.bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-') => {}
            _ => return Err("transport"),
        }
        if !self.acceleration && head["localPacks"] != 1 {return Err("packs")}
        if let Some((store,id))=binding {
            let location=head.get("locationId").map(|v|v.as_str().ok_or("location")).transpose()?;
            store.check_location(id,location)?;
        }
        self.object_protocol.store(if head["objects"] == 1 && head["retireParts"] == 1 { 3 } else if head["objects"] == 1 { 2 } else if head["bootstrap"] == 1 { 1 } else { 0 }, std::sync::atomic::Ordering::Relaxed);
        if head["protocol"] == 2 {
            return Ok(false);
        }
        if head.as_object().map(|o| o.len()) != Some(1) {
            return Err("transport");
        }
        match self
            .request("usage", dataset, None, None)
            .map_err(|_| self.progress.error())?
        {
            None => Ok(true),
            Some(_) => Err("transport"),
        }
    }
    pub(super) fn usage(&self, dataset: &str) -> Result<serde_json::Value, &'static str> {
        let bytes = self
            .request("usage", dataset, None, None)
            .map_err(|_| self.progress.error())?
            .ok_or("transport")?;
        serde_json::from_slice(&bytes).map_err(|_| "transport")
    }
    pub(super) fn request(
        &self,
        path: &str,
        dataset: &str,
        id: Option<&str>,
        body: Option<(&[u8], Option<&str>)>,
    ) -> Result<Option<Vec<u8>>, ()> {
        self.object_request(path, dataset, id, body).map_err(|_| ())
    }

    fn object_request(
        &self,
        path: &str,
        dataset: &str,
        id: Option<&str>,
        body: Option<(&[u8], Option<&str>)>,
    ) -> Result<Option<Vec<u8>>, ObjectError> {
        let mut error = ObjectError::Transport;
        self.request_inner(path, dataset, id, body, &mut error).map_err(|_| error)
    }

    fn request_inner(
        &self,
        path: &str,
        dataset: &str,
        id: Option<&str>,
        body: Option<(&[u8], Option<&str>)>,
        error: &mut ObjectError,
    ) -> Result<Option<Vec<u8>>, ()> {
        if self.drive.is_some(){return Err(())}
        let p = &self.progress;
        let vector = path == "vectors/object";
        let attachment = matches!(path,"files/object"|"bootstrap/object"|"objects/content");
        let payload = attachment || vector || matches!(path,"fetch"|"raw"|"pack-submit") || path == "commit" || path=="checkpoint";
        let can_cancel = path != "receipt" && !(self.upload && matches!(path,"fetch"|"raw"));
        let phase = match path {
            "bootstrap/object"|"objects/content"|"objects/check"=>"驗證同步站初始化資料",
            "files/check" => "核對已上傳檔案",
            "files/object" if body.is_some() => "上傳工作區檔案",
            "files/object" => "下載工作區檔案",
            "objects/retire" => "清理未引用的初始化分塊",
            "files/delete" => "清理該站檔案",
            "window"|"window-all"=>"檢查同步進度",
            "checkpoint" if body.is_some()=>"發布同步基準",
            "checkpoint"=>"下載同步基準",
            "pack-receipt" => "核對整併回執",
            "pack-plan" => "取得整併範圍",
            "pack-submit" => "上傳整併包",
            "raw" => "下載原始同步資料",
            "compact" => "整併雲端同步包",
            "policy" => "確認雲端容量政策",
            "usage" => "查詢雲端容量",
            "head" if self.origin.scheme()=="file" => "檢查資料夾版本",
            "head" => "檢查雲端版本",
            "receipt" => "核對上傳回執",
            "commit" => "上傳同步包",
            "fetch" if self.upload => "回讀上傳資料",
            "fetch" => "下載同步包",
            "vectors/check" => "檢查向量快取",
            _ if body.is_some() => "上傳向量快取",
            _ => "下載向量快取",
        };
        p.phase(
            phase,
            body.filter(|_| payload).map(|(b, _)| b.len() as u64),
            can_cancel,
        )?;
        if self.origin.scheme() == "file" {
            let result = super::folder::request(&self.origin, path, dataset, id, body)
                .map_err(|_| p.fail("folder"))?;
            if payload {
                p.add(body.map_or_else(|| result.as_ref().map_or(0, Vec::len), |(b, _)| b.len()));
                p.completed();
            }
            p.phase("處理同步資料", None, can_cancel)?;
            return Ok(result);
        }
        let stream = |data: &[u8]| {
            reqwest::Body::wrap_stream(Upload {
                data: data.to_vec(),
                offset: 0,
                progress: p.clone(),
            })
        };
        let mut url = self.origin.clone();
        url.set_path(if path == "files/delete" {
            "files/object"
        } else {
            path
        });
        url.query_pairs_mut().append_pair("dataset", dataset);
        if let Some(id) = id && !matches!(path,"compact"|"pack-submit") {
            url.query_pairs_mut().append_pair("id", id);
        }
        let request = if matches!(path, "files/delete" | "objects/retire") {
            self.client.delete(url)
        } else if path=="compact" && id.is_some(){
            self.client.post(url).header("x-confirm-compact",id.ok_or(())?)
        } else if path == "policy" {
            self.client
                .post(url)
                .header("x-policy-version", self.revision)
                .header("x-confirm-policy", format!("v1:{}", id.ok_or(())?))
        } else if (attachment || vector) && body.is_some() {
            let data = body.unwrap().0;
            self.client
                .put(url)
                .header("Content-Length", data.len())
                .body(stream(data))
        } else if let Some((data, parent)) = body {
            if let Some(p) = parent {
                url.query_pairs_mut().append_pair("parent", p);
            }
            let mut post = self.client.post(url);
            if path=="pack-submit"{post=post.header("x-source-version",id.ok_or(())?);}
            if path=="checkpoint"{
                post=post.header("x-confirm-checkpoint",id.ok_or(())?)
                    .header("x-checkpoint-sha256",format!("{:x}",Sha256::digest(data)));
            }
            if payload {
                post.header("Content-Length", data.len()).body(stream(data))
            } else {
                post.body(data.to_vec())
            }
        } else {
            self.client.get(url)
        };
        tauri::async_runtime::block_on(async {
            let work = async {
                let mut response = request
                    .bearer_auth(&self.token)
                    .send()
                    .await
                    .map_err(|_| ())?;
                if matches!(path,"vectors/check"|"window"|"window-all") && matches!(response.status().as_u16(), 400 | 404) {
                    return Ok(None);
                }
                if matches!(path,"pack-submit"|"compact") && matches!(response.status().as_u16(),409|412) {
                    p.fail("stalePack");
                    return Err(())
                }
                if response.status().as_u16() == 409 && path == "commit" {
                    return Ok(None);
                }
                if matches!(path, "files/delete" | "objects/retire") && response.status().as_u16() == 204 {
                    return Ok(Some(vec![]));
                }
                if matches!(path,"bootstrap/object"|"objects/content") && body.is_none() && response.status().as_u16()==404 {return Ok(None)}
                if response.status().as_u16() == 507 {
                    p.fail("capacity");
                    return Err(());
                }
                if response.status().as_u16() == 503 {
                    p.fail("metrics");
                    return Err(());
                }
                if path == "usage" && matches!(response.status().as_u16(), 400 | 404) {
                    if response.content_length() == Some(0)
                        || response.chunk().await.map_err(|_| ())?.is_none()
                    {
                        return Ok(None);
                    }
                    return Err(());
                }
                if matches!(response.status().as_u16(), 401 | 403) {
                    *error = ObjectError::Authorization;
                    return Err(());
                }
                let created = matches!(path, "bootstrap/object" | "objects/content")
                    && body.is_some() && response.status().as_u16() == 201;
                if response.status().as_u16() != 200 && !created {
                    return Err(());
                }
                let max = if matches!(path, "bootstrap/object" | "objects/content") {
                    2 << 20
                } else if attachment {
                    30_000_000
                } else if path == "vectors/object" {
                    1024 * 1024
                } else if path=="checkpoint" && body.is_none(){
                    32*1024*1024
                } else if path=="pack-plan" {
                    16384
                } else if path=="raw" && response.headers().contains_key("x-pack-entry") {
                    4*1024*1024
                } else if matches!(path,"fetch"|"raw") {
                    64 * 1024 * 1024
                } else {
                    1024
                };
                if payload && body.is_none() {
                    p.phase(phase, response.content_length(), can_cancel)?;
                }
                let mut out = Vec::new();
                while let Some(chunk) = response.chunk().await.map_err(|_| ())? {
                    if out.len() + chunk.len() > max {
                        return Err(());
                    }
                    if payload && body.is_none() {
                        p.add(chunk.len());
                    }
                    out.extend_from_slice(&chunk);
                }
                if payload {
                    p.phase("驗證傳輸結果", None, can_cancel)?;
                }
                if path=="raw" && let Some(meta)=response.headers().get("x-pack-entry"){
                    use crate::local_db::sync_bundle::history_pack::{Decoded,Entry};
                    let entry:Entry=serde_json::from_slice(meta.as_bytes()).map_err(|_|())?;
                    if Some(entry.id.as_str())!=id{return Err(())}
                    let pack=Decoded::open(&out,entry.pack.as_deref().ok_or(())?).map_err(|_|())?;
                    out=pack.bundle(&entry).map_err(|_|())?.to_vec();
                } else if (matches!(path,"fetch"|"raw") || (path=="checkpoint" && body.is_none()))
                    && response
                        .headers()
                        .get("x-bundle-sha256")
                        .and_then(|v| v.to_str().ok())
                        != Some(format!("{:x}", Sha256::digest(&out)).as_str())
                {
                    return Err(());
                }
                if payload {
                    p.completed();
                }
                p.phase("處理同步資料", None, can_cancel)?;
                Ok(Some(out))
            };
            tokio::select! {
                result=work=>result,
                _=async {
                    loop{
                        tokio::time::sleep(Duration::from_millis(250)).await;
                        if p.stopped(){break}
                        if p.idle()>=60 {p.fail("timeout"); break}
                    }
                }=>Err(())
            }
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
    fn bootstrap_progress(&self, done:usize, total:usize)->Result<(),()> {
        self.progress.phase("核對初始化分塊",None,true)?;
        self.progress.item((done<total).then(|| (done,total,format!("初始化資料 · 第 {} 塊",done+1))));
        Ok(())
    }
    fn check_parts(&self, ds: &str, keys: &[String]) -> Result<Option<Vec<bool>>, ObjectError> {
        if self.object_protocol.load(std::sync::atomic::Ordering::Relaxed) < 2 || keys.len() < 2 {
            return Ok(None);
        }
        if keys.len() > 32 { return Err(ObjectError::Invalid); }
        let ids = keys.iter().map(|k| format!("snapshot/{k}")).collect::<Vec<_>>().join(",");
        let raw = self.object_request("objects/check", ds, Some(&ids), None)?.ok_or(ObjectError::Incomplete)?;
        let flags: Vec<bool> = serde_json::from_slice(&raw).map_err(|_| ObjectError::Incomplete)?;
        if flags.len() != keys.len() { return Err(ObjectError::Incomplete); }
        Ok(Some(flags))
    }

    fn retire_part(&self, ds: &str, root: &str, key: &str) -> Result<(), ObjectError> {
        if let Some(d) = &self.drive { return d.retire_part(ds, root, key); }
        if self.object_protocol.load(std::sync::atomic::Ordering::Relaxed) != 3 { return Err(ObjectError::Invalid); }
        self.object_request("objects/retire", ds, Some(&format!("{root}/{key}")), None)?
            .ok_or(ObjectError::Incomplete)?;
        if self.bootstrap_part(ds, key, None)?.is_some() { return Err(ObjectError::Incomplete); }
        Ok(())
    }

    fn checks_on_write(&self) -> bool {
        self.drive.is_some()
    }

    fn bootstrap_part(&self, ds:&str, key:&str, bytes:Option<&[u8]>) -> Result<Option<Vec<u8>>,ObjectError> {
        self.progress.phase("驗證同步站初始化資料",None,true).map_err(|_| ObjectError::Transport)?;
        if let Some(d)=&self.drive {return d.bootstrap_part(ds,key,bytes).inspect_err(|_|self.progress.fail("drive"))}
        let name;
        let (path, id) = if self.object_protocol.load(std::sync::atomic::Ordering::Relaxed) >= 2 {
            name = format!("snapshot/{key}");
            ("objects/content", name.as_str())
        } else {
            ("bootstrap/object", key)
        };
        if let Some(b) = bytes {
            self.object_request(path, ds, Some(id), Some((b,None)))?.ok_or(ObjectError::Incomplete)?;
        }
        self.object_request(path, ds, Some(id), None)
    }
    type Error = ();
    fn window(&self,dataset:&str,base:Option<&str>,empty:bool,head:&str)->Result<Option<crate::local_db::sync_provider::Window>,()>{
        if let Some(d)=&self.drive {self.progress.phase("查詢同步基準",None,true)?;return d.window(dataset,base,empty,head).map_err(|_|self.progress.fail("drive"))}
        let path=if empty{"window"}else{"window-all"};
        let Some(bytes)=self.request(path,dataset,base,None)? else{return Ok(None)};
        let v:serde_json::Value=serde_json::from_slice(&bytes).map_err(|_|())?;
        if v["head"]!=head{return Err(())}
        let through=v["through"].as_str().filter(|s|!s.is_empty()&&s.len()<=100).ok_or(())?.to_owned();
        let checkpoint=if let Some(cursor)=v["baseline"].as_str(){
            if !empty || base.is_some() || cursor.is_empty() || cursor.len()>100{return Err(())}
            Some((cursor.to_owned(),self.request("checkpoint",dataset,Some(cursor),None)?.ok_or(())?))
        }else{None};
        Ok(Some(crate::local_db::sync_provider::Window{through,checkpoint}))
    }
    fn before_apply(&self) -> Result<(), ()> {
        if let Some(d)=&self.drive {d.before_apply().map_err(|_|self.progress.fail("drive"))?;}
        self.progress.phase("套用本機資料", None, false)
    }
    fn head(&self, dataset: &str) -> Result<Option<String>, ()> {
        if let Some(d)=&self.drive {self.progress.phase("核對雲端版本鏈",None,true)?;return d.head(dataset).map_err(|_|self.progress.fail("drive"))}
        self.cursor("head", dataset, None)
    }
    fn fetch(&self, dataset: &str, cursor: &str) -> Result<Vec<u8>, ()> {
        if let Some(d)=&self.drive {self.progress.phase("讀取同步包",None,true)?;return d.fetch(dataset,cursor).map_err(|_|self.progress.fail("drive"))}
        self.request(if self.acceleration {"fetch"} else {"raw"}, dataset, Some(cursor), None)?
            .ok_or(())
    }
    fn commit(
        &self,
        dataset: &str,
        parent: Option<&str>,
        id: &str,
        data: &[u8],
    ) -> Result<Commit, ()> {
        if let Some(d)=&self.drive {self.progress.phase("提交並驗證同步包",None,false)?;return d.commit(dataset,parent,id,data).map_err(|_|self.progress.fail("drive"))}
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
        if let Some(d)=&self.drive {self.progress.phase("核對上傳回執",None,false)?;return d.receipt(dataset,id).map_err(|_|self.progress.fail("drive"))}
        match self.cursor("receipt", dataset, Some(id))? {
            Some(cursor) if cursor == id => Ok(Receipt::Committed { cursor }),
            None => Ok(Receipt::Unconfirmed),
            _ => Err(()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};

    fn probe(head: &'static str, usage: u16, body: &'static str) -> Result<bool, &'static str> {
        probe_mode(head,usage,body,true)
    }
    fn probe_mode(head:&'static str,usage:u16,body:&'static str,acceleration:bool)->Result<bool,&'static str>{
        let socket = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let origin = Url::parse(&format!("http://{}", socket.local_addr().unwrap())).unwrap();
        std::thread::spawn(move || {
            for (status, data) in [(200, head), (usage, body)] {
                let (mut stream, _) = socket.accept().unwrap();
                let mut buf = [0; 2048];
                let n = stream.read(&mut buf).unwrap();
                assert!(String::from_utf8_lossy(&buf[..n]).contains("Bearer synthetic"));
                write!(stream,"HTTP/1.1 {status} Test\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{data}",data.len()).unwrap();
                if head != r#"{"cursor":null}"# {
                    break;
                }
            }
        });
        Worker {
            object_protocol: Default::default(),
            drive:None,
            origin,
            token: "synthetic".into(),
            upload: true,
            acceleration,
            revision: 0,
            progress: Progress::start("test".into(), "site".into()),
            client: Client::builder()
                .no_proxy()
                .timeout(Duration::from_secs(3))
                .build()
                .unwrap(),
        }
        .legacy("test")
    }

    #[test]
    fn legacy_requires_valid_head_and_absent_usage() {
        let old = r#"{"cursor":null}"#;
        assert_eq!(probe_mode(r#"{"cursor":null,"protocol":2}"#,404,"",false),Err("packs"));
        assert_eq!(probe_mode(r#"{"cursor":null,"protocol":2,"localPacks":1}"#,404,"",false),Ok(false));
        for code in [400, 404] {
            assert_eq!(probe(old, code, ""), Ok(true));
        }
        for code in [401, 403, 503, 200] {
            assert!(probe(old, code, "").is_err());
        }
        assert!(probe(old, 404, "gateway error").is_err());
        assert!(probe("{}", 404, "").is_err());
        assert_eq!(probe(r#"{"cursor":null,"protocol":2}"#, 404, ""), Ok(false));
    }
}

impl crate::local_db::sync_provider::Objects for Worker {
    fn has_file(&self,dataset:&str,key:&str)->Result<bool,()>{
        if let Some(d)=&self.drive {self.progress.phase("檢查附件",None,true)?;return d.has_file(dataset,key).map_err(|_|self.progress.fail("drive"))}
        let raw=self.request("files/check",dataset,Some(key),None)?.ok_or(())?;
        serde_json::from_slice::<serde_json::Value>(&raw).map_err(|_|())?["present"].as_bool().ok_or(())
    }
    fn file(&self,dataset:&str,key:&str,bytes:Option<&[u8]>)->Result<Vec<u8>,()>{
        if let Some(d)=&self.drive {self.progress.phase("傳輸並驗證附件",None,true)?;return d.file(dataset,key,bytes).map_err(|_|self.progress.fail("drive"))}
        self.request("files/object",dataset,Some(key),bytes.map(|b|(b,None)))?.ok_or(())
    }
    fn publish_checkpoint(&self,dataset:&str,head:&str,data:&[u8])->Result<(),()>{
        if let Some(d)=&self.drive {self.progress.phase("發布同步基準",None,true)?;return d.publish_checkpoint(dataset,head,data).map_err(|_|self.progress.fail("drive"))}
        let reply=self.request("checkpoint",dataset,Some(head),Some((data,None)))?.ok_or(())?;
        let ack:serde_json::Value=serde_json::from_slice(&reply).map_err(|_|())?;
        if ack["cursor"]!=head || ack["hash"]!=format!("{:x}",Sha256::digest(data)){return Err(())}
        Ok(())
    }
}
