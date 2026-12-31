use ort::{session::Session, value::Tensor};
use sha2::{Digest, Sha256};
use std::{
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
};
use tokenizers::{Tokenizer, TruncationParams};

pub const ID: &str = "builtin/multilingual-e5-small:614241f6-int8-mean-v1";
pub const ACCOUNT: &str = "builtin.e5";
const FILES: [(&str, &str, u64); 2] = [
    (
        "tokenizer.json",
        "0b44a9d7b51c3c62626640cda0e2c2f70fdacdc25bbbd68038369d14ebdf4c39",
        17082730,
    ),
    (
        "model.onnx",
        "dd476dd0c2514e9b9be83aeb3853fac0763e0bdf4a71645407587d77c48a2d88",
        118346824,
    ),
];
static ROOT: OnceLock<PathBuf> = OnceLock::new();
static ENGINE: Mutex<Option<Engine>> = Mutex::new(None);
pub fn setup(root: PathBuf) {
    let _ = ROOT.set(root.join("models/e5-614241f6-int8"));
}
fn root() -> Result<&'static Path, String> {
    ROOT.get()
        .map(|p| p.as_path())
        .ok_or("模型目錄尚未初始化。".into())
}
fn verified(path: &Path, hash: &str) -> bool {
    let Ok(mut file) = std::fs::File::open(path) else {
        return false;
    };
    let mut sha = Sha256::new();
    std::io::copy(&mut file, &mut sha).is_ok() && format!("{:x}", sha.finalize()) == hash
}
struct Engine {
    tokenizer: Tokenizer,
    session: Session,
}
impl Engine {
    fn load(dir: &Path) -> Result<Self, String> {
        for (name, hash, _) in FILES {
            if !verified(&dir.join(name), hash) {
                return Err("本機模型缺少或損毀，請至索引管理重新下載。".into());
            }
        }
        #[cfg(windows)]
        let library = {
            let path = std::env::current_exe()
                .map_err(|_| "無法定位推論引擎。")?
                .with_file_name("onnxruntime.dll");
            #[cfg(debug_assertions)]
            let path = if path.exists() {
                path
            } else {
                PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("target/ort-win-x64/onnxruntime.dll")
            };
            if !verified(
                &path,
                "579b636403983254346a5c1d80bd28f1519cd1e284cd204f8d4ff41f8d711559",
            ) {
                return Err("推論引擎驗證失敗。".into());
            }
            path.to_string_lossy().into_owned()
        };
        #[cfg(not(windows))]
        let library = "libonnxruntime.so";
        ort::init_from(library)
            .commit()
            .map_err(|_| "無法啟用推論引擎。")?;
        let session = Session::builder()
            .and_then(|s| s.with_intra_threads(2))
            .and_then(|s| s.commit_from_file(dir.join("model.onnx")))
            .map_err(|_| "無法載入 E5 模型。")?;
        let mut tokenizer =
            Tokenizer::from_file(dir.join("tokenizer.json")).map_err(|_| "無法讀取詞元表。")?;
        tokenizer
            .with_padding(None)
            .with_truncation(Some(TruncationParams {
                max_length: 512,
                ..Default::default()
            }))
            .map_err(|_| "無法設定詞元上限。")?;
        Ok(Self { session, tokenizer })
    }
    fn encode(&mut self, text: &str, query: bool) -> Result<Vec<f32>, String> {
        let prompt = if query { "query: " } else { "passage: " };
        let encoded = self
            .tokenizer
            .encode(format!("{prompt}{text}"), true)
            .map_err(|_| "文字編碼失敗。")?;
        // A 1,200-character note chunk may span multiple E5 windows. Keep every
        // window, including the query/passage prefix, instead of losing the tail.
        if !encoded.get_overflowing().is_empty() {
            let mid = text
                .char_indices()
                .nth(text.chars().count() / 2)
                .map(|v| v.0)
                .filter(|v| *v > 0)
                .ok_or("無法切分文字。")?;
            let mut left = self.encode(&text[..mid], query)?;
            let right = self.encode(&text[mid..], query)?;
            for (a, b) in left.iter_mut().zip(right) {
                *a += b;
            }
            return normalize(left);
        }
        let n = encoded.len();
        let tensor =
            |data: Vec<i64>| Tensor::from_array(([1, n], data)).map_err(|_| "無法建立輸入。");
        let ids = tensor(encoded.get_ids().iter().map(|i| *i as i64).collect())?;
        let mask = tensor(vec![1; n])?;
        let out=self.session.run(ort::inputs!["input_ids"=>ids,"attention_mask"=>mask,"token_type_ids"=>tensor(vec![0;n])?]).map_err(|_|"E5 推論失敗。")?;
        let (shape, data) = out[0]
            .try_extract_tensor::<f32>()
            .map_err(|_| "向量類型錯誤。")?;
        if **shape != [1, n as i64, 384] {
            return Err("向量形狀錯誤。".into());
        }
        let mut vector = vec![0f32; 384];
        for row in data.chunks_exact(384) {
            for (v, x) in vector.iter_mut().zip(row) {
                *v += x;
            }
        }
        normalize(vector)
    }
}

fn normalize(mut vector: Vec<f32>) -> Result<Vec<f32>, String> {
    let norm = vector.iter().map(|v| v * v).sum::<f32>().sqrt();
    if !(norm > 0. && norm.is_finite()) {
        return Err("無效的本機向量。".into());
    }
    for v in &mut vector {
        *v /= norm;
    }
    Ok(vector)
}

pub async fn embed(input: &[String], query: bool) -> Result<Vec<Vec<f32>>, String> {
    let texts = input.to_vec();
    tauri::async_runtime::spawn_blocking(move || {
        let mut cache = ENGINE.lock().map_err(|_| "推論引擎無法使用。")?;
        if cache.is_none() {
            *cache = Some(Engine::load(root()?)?);
        }
        let engine = cache.as_mut().unwrap();
        texts
            .iter()
            .map(|text| engine.encode(text, query))
            .collect()
    })
    .await
    .map_err(|_| "本機推論工作中斷。")?
}

#[cfg(test)]
#[test]
#[ignore = "requires the verified local E5 fixture"]
fn evaluate_e5() {
    let path = Path::new("target/e5-eval");
    let fixture: serde_json::Value =
        serde_json::from_slice(&std::fs::read(path.join("fixture.json")).unwrap()).unwrap();
    let mut result = serde_json::json!({});
    let mut engine = Engine::load(path).unwrap();
    let long = engine.encode(&"晴天降雨測試。".repeat(175), false).unwrap();
    assert_eq!(long.len(), 384);
    for k in ["documents", "queries"] {
        result[k] = serde_json::json!(
            fixture[k]
                .as_array()
                .unwrap()
                .iter()
                .map(|text| engine
                    .encode(text.as_str().unwrap(), k == "queries")
                    .unwrap())
                .collect::<Vec<_>>()
        );
    }
    std::fs::write(path.join("vectors.json"), result.to_string()).unwrap();
}

use crate::local_db::ApiReply;
use serde_json::json;
use std::io::Write;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

pub fn key() -> String {
    json!(["builtin", ""]).to_string()
}
pub fn installed() -> bool {
    root().is_ok_and(|dir| {
        FILES
            .iter()
            .all(|(name, _, size)| dir.join(name).metadata().is_ok_and(|m| m.len() == *size))
    })
}

static JOB: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
static BYTES: AtomicU64 = AtomicU64::new(0);
static CANCEL: AtomicBool = AtomicBool::new(false);
const IO: &str = "無法儲存模型，請檢查可用空間。";
const NETWORK: &str = "模型下載失敗，請檢查網路後重試。";
const BASE: &str = "https://huggingface.co/intfloat/multilingual-e5-small/resolve/614241f622f53c4eeff9890bdc4f31cfecc418b3/onnx";

async fn download(dir: &Path) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|_| IO)?;
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            if attempt.url().scheme() == "https" && attempt.previous().len() < 6 {
                attempt.follow()
            } else {
                attempt.stop()
            }
        }))
        .connect_timeout(std::time::Duration::from_secs(20))
        .read_timeout(std::time::Duration::from_secs(45))
        .build()
        .map_err(|_| NETWORK)?;
    download_files(dir, &client, BASE, &FILES).await
}

async fn download_files(
    dir: &Path,
    client: &reqwest::Client,
    base: &str,
    files: &[(&str, &str, u64)],
) -> Result<(), String> {
    let mut done = 0;
    for &(name, hash, size) in files {
        let target = dir.join(name);
        if verified(&target, hash) {
            done += size;
            BYTES.store(done, Ordering::Relaxed);
            continue;
        }
        let part = dir.join(format!("{name}.part"));
        let mut n = part.metadata().map(|m| m.len()).unwrap_or_default();
        if n >= size {
            n = 0;
        }
        let mut request = client.get(format!("{base}/{name}"));
        if n > 0 {
            request = request.header("Range", format!("bytes={n}-"));
        }
        let mut response = request.send().await.map_err(|_| NETWORK)?;
        match response.status().as_u16() {
            200 => n = 0,
            206 if response
                .headers()
                .get("content-range")
                .and_then(|s| s.to_str().ok())
                .is_some_and(|v| v.starts_with(&format!("bytes {n}-"))) =>
            {
                ()
            }
            _ => return Err(NETWORK.into()),
        }
        let mut file = std::fs::OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(n == 0)
            .append(n > 0)
            .open(&part)
            .map_err(|_| IO)?;
        while let Some(bytes) = response.chunk().await.map_err(|_| NETWORK)? {
            if CANCEL.load(Ordering::Relaxed) {
                return Err("已暫停，可接續下載。".into());
            }
            n += bytes.len() as u64;
            if n > size {
                return Err("模型檔案大小超過預期。".into());
            }
            file.write_all(&bytes).map_err(|_| IO)?;
            BYTES.store(done + n, Ordering::Relaxed);
        }
        file.sync_all().map_err(|_| IO)?;
        drop(file);
        if n != size || !verified(&part, hash) {
            return Err("模型檔案不完整或校驗失敗，請重試。".into());
        }
        std::fs::rename(&part, &target).map_err(|_| IO)?;
        done += size;
    }
    Ok(())
}

struct StagedModel(PathBuf);
impl Drop for StagedModel {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

fn stage_model(dir: &Path, input: impl std::io::Read, hash: &str, size: u64) -> Result<StagedModel, String> {
    std::fs::create_dir_all(dir).map_err(|_| IO)?;
    let path = dir.join(format!("{}.import", uuid::Uuid::new_v4()));
    let mut file = std::fs::File::create_new(&path).map_err(|_| IO)?;
    let staged = StagedModel(path);
    let copied = std::io::copy(&mut std::io::Read::take(input, size + 1), &mut file).map_err(|_| IO)?;
    file.sync_all().map_err(|_| IO)?;
    drop(file);
    if copied != size || !verified(&staged.0, hash) {
        return Err("模型檔案大小或校驗不符，請依序選取本版指定的 tokenizer.json 和 model.onnx。".into());
    }
    Ok(staged)
}

#[test]
fn offline_model_import_checks_contents_before_installing() {
    let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
    let hash = format!("{:x}", Sha256::digest(b"good"));
    for invalid in ["bad!", "good!", "goo"] {
        assert!(stage_model(&dir, invalid.as_bytes(), &hash, 4).is_err());
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0);
    }
    let staged = stage_model(&dir, &b"good"[..], &hash, 4).unwrap();
    assert!(verified(&staged.0, &hash));
    drop(staged);
    std::fs::remove_dir(dir).unwrap();
}

#[test]
#[ignore = "requires the verified local E5 fixture"]
fn offline_import_e5_fixture() {
    let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
    for (name, hash, size) in FILES {
        let input = std::fs::File::open(Path::new("target/e5-eval").join(name)).unwrap();
        let staged = stage_model(&dir, input, hash, size).unwrap();
        assert_eq!(staged.0.metadata().unwrap().len(), size);
    }
    std::fs::remove_dir(dir).unwrap();
}

async fn import_model(window: tauri::WebviewWindow, dir: &'static Path) -> Result<(), String> {
    let mut staged = Vec::new();
    for (name, hash, size) in FILES {
        let message = format!("離線匯入 E5，請選取 {name}。兩個檔案均通過校驗後才會安裝，不變更目前的索引選擇。");
        if !crate::backup_preview::confirm_operation(window.clone(), message, false)
            .await.map_err(|_| "無法確認操作。")? {
            return Err("已取消匯入。".into());
        }
        let input = crate::backup_preview::choose_model(window.clone()).await
            .map_err(|_| "無法讀取模型檔案。")?.ok_or("已取消匯入。")?;
        let part = tauri::async_runtime::spawn_blocking(move || stage_model(dir, input, hash, size))
            .await.map_err(|_| IO)??;
        staged.push((name, part));
        BYTES.fetch_add(size, Ordering::Relaxed);
    }
    let mut engine = ENGINE.try_lock().map_err(|_| "模型使用中，請稍後重試。")?;
    *engine = None;
    for (name, part) in staged {
        std::fs::rename(&part.0, dir.join(name)).map_err(|_| IO)?;
        let _ = std::fs::remove_file(dir.join(format!("{name}.part")));
    }
    Ok(())
}

pub async fn manage(window: tauri::WebviewWindow, action: &str) -> Result<ApiReply, String> {
    let dir = root()?;
    if action == "pause" {
        CANCEL.store(true, Ordering::Relaxed);
    } else if action == "import" {
        let _guard = JOB.try_lock().map_err(|_| "已有模型操作。")?;
        BYTES.store(0, Ordering::Relaxed);
        import_model(window, dir).await?;
    } else if action != "status" {
        let _guard = JOB.try_lock().map_err(|_| "已有模型操作。")?;
        let prompt = match action {
            "download" => {
                "從 Hugging Face 下載或修復 multilingual-e5-small 量化模型及詞元表（約 135 MB，MIT）？不會上傳筆記或變更目前索引。"
            }
            "remove" => {
                "從本裝置移除 E5 模型及部分下載檔？保留筆記及已建立的向量。再次使用需重新下載或離線匯入，不會自動改用雲端。"
            }
            _ => return Err("不支援此操作。".into()),
        };
        if !crate::backup_preview::confirm_operation(window, prompt.into(), false)
            .await
            .map_err(|_| "無法確認操作。")?
        {
            return Err("已取消。".into());
        }
        BYTES.store(0, Ordering::Relaxed);
        CANCEL.store(false, Ordering::Relaxed);
        if action == "download" {
            let path = dir.to_path_buf();
            tauri::async_runtime::spawn_blocking(move || {
                tauri::async_runtime::block_on(download(&path))
            })
            .await
            .map_err(|_| IO)??;
        }
        let mut engine = ENGINE.try_lock().map_err(|_| "模型使用中，請稍後重試。")?;
        *engine = None;
        if action == "remove" {
            for (name, _, _) in FILES {
                for file in [dir.join(name), dir.join(format!("{name}.part"))] {
                    if let Err(e) = std::fs::remove_file(file)
                        && e.kind() != std::io::ErrorKind::NotFound
                    {
                        return Err(IO.into());
                    }
                }
            }
        }
    }
    let size: u64 = FILES.iter().map(|v| v.2).sum();
    let busy = JOB.try_lock().is_err();
    let bytes = if busy {
        BYTES.load(Ordering::Relaxed)
    } else {
        FILES
            .iter()
            .map(|(name, _, size)| {
                dir.join(name)
                    .metadata()
                    .or_else(|_| dir.join(format!("{name}.part")).metadata())
                    .map(|m| m.len().min(*size))
                    .unwrap_or_default()
            })
            .sum()
    };
    Ok(ApiReply {
        status: 200,
        body: json!({"android":cfg!(target_os="android"),"id":ID,"ready":installed(),"path":dir,"size":size,"bytes":bytes,"busy":busy}),
    })
}

#[cfg(test)]
pub fn fixture_dir() {
    let _ = ROOT.set(PathBuf::from("target/e5-eval"));
}

#[tokio::test]
async fn local_model_resumes_and_repairs_corruption() {
    use std::io::{Read, Write};
    let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
    std::fs::create_dir(&dir).unwrap();
    let path = dir.join("sample");
    std::fs::write(dir.join("sample.part"), b"ab").unwrap();
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let server = std::thread::spawn(move || {
        for partial in [true, false] {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = Vec::new();
            while !request.ends_with(b"\r\n\r\n") {
                let mut byte = [0];
                stream.read_exact(&mut byte).unwrap();
                request.push(byte[0]);
            }
            assert_eq!(String::from_utf8_lossy(&request).to_lowercase().contains("range: bytes=2-"), partial);
            let response = if partial {
                "206 Partial Content\r\nContent-Range: bytes 2-3/4\r\nContent-Length: 2\r\n\r\ncd"
            } else {
                "200 OK\r\nContent-Length: 4\r\n\r\nabcd"
            };
            write!(stream, "HTTP/1.1 {response}").unwrap();
        }
    });
    let hash = format!("{:x}", Sha256::digest(b"abcd"));
    let client = reqwest::Client::builder().no_proxy().pool_max_idle_per_host(0)
        .timeout(std::time::Duration::from_secs(4)).build().unwrap();
    for repair in [false, true] {
        if repair { std::fs::write(&path, b"xxxx").unwrap(); }
        download_files(&dir, &client, &base, &[("sample", &hash, 4)]).await.unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"abcd");
    }
    server.join().unwrap();
    std::fs::remove_file(path).unwrap();
    std::fs::remove_dir(dir).unwrap();
}
