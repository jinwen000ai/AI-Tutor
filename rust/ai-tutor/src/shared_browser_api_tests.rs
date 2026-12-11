//! The shared web page over authenticated HTTP, without starting a browser.
use super::*;
use tower::ServiceExt;

async fn http(
    app: &Arc<Workstation>,
    method: Method,
    path: &str,
    data: Option<Value>,
    authenticated: bool,
) -> Result<(StatusCode, Value)> {
    let mut request = Request::builder()
        .method(method)
        .uri(path)
        .header("host", "127.0.0.1:8765");
    if authenticated {
        request = request.header("cookie", "ai_tutor_local=shared-page-fixture-token");
    }
    let body = match data {
        Some(data) => {
            request = request.header("content-type", "application/json");
            Body::from(data.to_string())
        }
        None => Body::empty(),
    };
    let response = router(app.clone()).oneshot(request.body(body)?).await?;
    let status = response.status();
    let bytes = axum::body::to_bytes(response.into_body(), 1_000_000).await?;
    Ok((
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    ))
}

#[tokio::test]
async fn the_shared_page_opens_only_on_request_and_never_to_this_computer() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let app = Workstation::new(directory.path().into(), "shared-page-fixture-token".into())?;
    // Nothing runs until the child asks, and the state says who reads the page.
    let (status, state) = http(&app, Method::GET, "/api/state", None, true).await?;
    ensure!(status == StatusCode::OK && state["shared_browser"]["state"] == "off");
    ensure!(state["shared_browser"]["companion_reads_page"] == false);
    let (status, _) = http(&app, Method::GET, "/api/browser", None, false).await?;
    ensure!(status == StatusCode::UNAUTHORIZED);
    let open = Some(json!({"input": "dolphins"}));
    let (status, _) = http(&app, Method::POST, "/api/browser/open", open, false).await?;
    ensure!(status == StatusCode::UNAUTHORIZED);
    for input in [
        "http://192.168.1.1/",
        "10.0.0.1",
        "localhost:8765",
        "http://[::1]:8765/api/state",
        "file:///C:/Windows",
        "javascript:alert(1)",
    ] {
        let data = Some(json!({"input": input}));
        let (status, body) = http(&app, Method::POST, "/api/browser/open", data, true).await?;
        ensure!(status == StatusCode::BAD_REQUEST, "{input}: {body}");
    }
    let data = Some(json!({"input": "dolphins", "url": "https://example.com/"}));
    let (status, body) = http(&app, Method::POST, "/api/browser/open", data, true).await?;
    ensure!(status == StatusCode::BAD_REQUEST && body["detail"] == "存在未允许的字段");
    ensure!(
        app.shared_browser.status_json()["state"] == "off",
        "no browser started"
    );
    ensure!(!directory.path().join("runtime/shared-browser").exists());
    // Page actions need an open page; closing is always safe.
    for (path, data) in [
        ("/api/browser/history", json!({"action": "back"})),
        ("/api/browser/text", json!({"text": "海豚"})),
        ("/api/browser/key", json!({"key": "Enter"})),
    ] {
        let (status, body) = http(&app, Method::POST, path, Some(data), true).await?;
        ensure!(status == StatusCode::BAD_REQUEST, "{path}: {body}");
        ensure!(s(&body, "detail").contains("还没有打开"), "{path}: {body}");
    }
    let data = Some(json!({"text": "海豚\u{1b}[2J"}));
    let (status, body) = http(&app, Method::POST, "/api/browser/text", data, true).await?;
    ensure!(
        status == StatusCode::BAD_REQUEST && s(&body, "detail").contains("不能输入"),
        "{body}"
    );
    let (status, body) = http(
        &app,
        Method::POST,
        "/api/browser/close",
        Some(json!({})),
        true,
    )
    .await?;
    ensure!(status == StatusCode::OK && body["state"] == "off");
    let (status, _) = http(&app, Method::GET, "/api/browser/stream", None, false).await?;
    ensure!(status == StatusCode::UNAUTHORIZED);
    Ok(())
}
