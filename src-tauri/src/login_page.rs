use base64::{engine::general_purpose::STANDARD, Engine};

// Never reflect callback parameters or load external resources on the loopback origin.
pub(crate) fn response(received: bool) -> String {
    let (status, title, message) = if received {
        (
            "200 OK",
            "已收到登入回應",
            "請立即返回 Impeller Pages 完成驗證。此頁僅確認收到回應，登入結果請以 App 顯示為準。",
        )
    } else {
        (
            "400 Bad Request",
            "未能確認登入回應",
            "請返回 Impeller Pages 查看登入狀態。",
        )
    };
    let logo = STANDARD.encode(include_bytes!("../../public/icon-180.png"));
    let body = format!(
        r#"<!doctype html><html lang="zh-Hant"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Impeller Pages · {title}</title><link rel="icon" href="data:image/png;base64,{logo}">
<style>body{{margin:0;display:grid;place-items:center;min-height:100svh;color-scheme:light dark;background:Canvas;color:CanvasText;font:16px/1.7 system-ui,sans-serif}}main{{max-width:26rem;padding:2rem;text-align:center}}img{{border-radius:22%}}h1{{font-size:1.4rem}}p{{opacity:.8}}</style>
<main><img src="data:image/png;base64,{logo}" width="76" height="76" alt=""><div>Impeller Pages</div>
<h1>{title}</h1><p>{message}</p></main></html>"#
    );
    format!("HTTP/1.1 {status}\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nContent-Security-Policy: default-src 'none'; img-src data:; style-src 'unsafe-inline'; frame-ancestors 'none'\r\nConnection: close\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\n\r\n{body}",body.len())
}

#[test]
fn login_page_is_self_contained() {
    for ok in [true, false] {
        let page = response(ok);
        let (headers, body) = page.split_once("\r\n\r\n").unwrap();
        assert!(headers.contains(&format!("Content-Length: {}", body.len())));
        assert!(body.contains("data:image/png;base64,"));
        assert!(!body.contains("https:"));
        assert_eq!(body.contains("已收到登入回應"), ok);
    }
}
