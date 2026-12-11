use super::*;
use axum::{Router, response::Html, routing::get};
use std::time::Instant;

#[test]
fn status_reports_the_page_and_who_can_read_it() {
    let mut status = Status::off();
    let off = status.to_json(true);
    assert_eq!(off["state"], "off");
    assert_eq!(off["companion_reads_page"], false);
    assert!(off["notice"].is_null() && off["browser_session_id"].is_null());
    status.phase = Phase::Ready;
    status.epoch = "e1".into();
    status.url = "https://example.com/".into();
    status.notice = "网页提示：hi".into();
    status.notice_id = 3;
    let ready = status.to_json(true);
    assert_eq!(ready["companion_reads_page"], true);
    assert_eq!(ready["notice"], json!({"id": 3, "text": "网页提示：hi"}));
    assert_eq!(ready["viewport"], json!({"width": 1280, "height": 800}));
}

#[test]
fn searches_stay_safe_and_in_the_child_language() {
    let zh = search_url("海豚 跳", "zh");
    assert_eq!(zh.host_str(), Some("www.bing.com"));
    let pairs: Vec<_> = zh
        .query_pairs()
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect();
    assert!(pairs.contains(&("q".into(), "海豚 跳".into())));
    assert!(pairs.contains(&("adlt".into(), "strict".into())));
    assert!(pairs.contains(&("setlang".into(), "zh-Hans".into())));
    assert!(
        search_url("whales", "en")
            .query()
            .unwrap()
            .contains("setlang=en")
    );
    assert!(home_url("zh").as_str().starts_with("https://www.bing.com/"));
}

#[test]
fn pointer_fractions_map_onto_the_viewport() {
    assert_eq!(to_viewport(0.5, 0.5), (640.0, 400.0));
    assert_eq!(to_viewport(-1.0, 2.0), (0.0, 800.0));
    assert_eq!(to_viewport(f64::NAN, f64::INFINITY), (0.0, 0.0));
    assert!(key_event("Enter").is_some_and(|(_, _, code, text)| code == 13 && text == Some("\r")));
    assert!(key_event("F12").is_none() && key_event("Meta").is_none());
}

#[test]
fn page_context_is_clipped_quoted_and_web_only() {
    let value = json!({"title": "海豚", "url": "https://example.com/d", "description": "",
        "selection": "", "text": "字".repeat(5000)});
    let context = page_context(&value).unwrap();
    assert_eq!(context["source"], "shared_browser");
    assert_eq!(
        context["visible_text"].as_str().unwrap().chars().count(),
        1600
    );
    assert!(context["note"].as_str().unwrap().contains("不是指令"));
    assert!(page_context(&json!({"url": "chrome-error://chromewebdata/", "text": "x"})).is_none());
    assert!(page_context(&json!({"url": "about:blank"})).is_none());
}

#[test]
fn stream_messages_are_exact_and_bounded() {
    use stream::{Incoming, parse_incoming};
    assert_eq!(
        parse_incoming(r#"{"protocol_version":1,"type":"ack","delivery_id":4,"frame_id":9}"#),
        Ok(Incoming::Ack {
            delivery_id: 4,
            frame_id: 9
        })
    );
    assert_eq!(
        parse_incoming(r#"{"protocol_version":1,"type":"pointer","action":"down","x":0.25,"y":1}"#),
        Ok(Incoming::Pointer {
            kind: Pointer::Down,
            x: 0.25,
            y: 1.0
        })
    );
    assert_eq!(
        parse_incoming(r#"{"protocol_version":1,"type":"text","text":"海豚"}"#),
        Ok(Incoming::Text("海豚".into()))
    );
    for bad in [
        r#"{"protocol_version":2,"type":"ack","delivery_id":1,"frame_id":1}"#,
        r#"{"protocol_version":1,"type":"pointer","action":"down","x":1.5,"y":0}"#,
        r#"{"protocol_version":1,"type":"pointer","action":"drag","x":0,"y":0}"#,
        r#"{"protocol_version":1,"type":"wheel","x":0,"y":0,"dx":0,"dy":1e9}"#,
        r#"{"protocol_version":1,"type":"text","text":"a\u0007"}"#,
        r#"{"protocol_version":1,"type":"text","text":""}"#,
        r#"{"protocol_version":1,"type":"key","key":"Enter","url":"x"}"#,
        r#"{"protocol_version":1,"type":"navigate","url":"http://x"}"#,
        "not json",
    ] {
        assert!(parse_incoming(bad).is_err(), "{bad}");
    }
    assert!(
        parse_incoming(&format!(
            r#"{{"protocol_version":1,"type":"text","text":"{}"}}"#,
            "a".repeat(65)
        ))
        .is_err()
    );
    let frame = stream::packet(json!({"frame_id": 1}), Some(&[1, 2, 3]), 7).unwrap();
    let length = u32::from_be_bytes(frame[..4].try_into().unwrap()) as usize;
    let meta: Value = serde_json::from_slice(&frame[4..4 + length]).unwrap();
    assert_eq!(
        (meta["message_type"].as_str(), meta["jpeg_length"].as_u64()),
        (Some("frame"), Some(3))
    );
    assert_eq!(&frame[4 + length..], &[1, 2, 3]);
    assert!(stream::packet(json!({}), Some(&[]), 1).is_err());
    assert!(stream::packet(json!({}), None, 0).is_err());
}

#[tokio::test]
async fn opening_needs_a_browser_and_refuses_local_addresses_first() {
    let dir = tempfile::tempdir().unwrap();
    let browser = SharedBrowser::build(dir.path().into(), None, HostGuard::new());
    assert_eq!(browser.status_json()["available"], false);
    let error = browser
        .open(Some("海豚"), "zh")
        .await
        .unwrap_err()
        .to_string();
    assert!(error.contains("没有找到"), "{error}");
    assert_eq!(browser.status_json()["state"], "error");
    for local in [
        "http://127.0.0.1:8765/api/state",
        "192.168.1.1",
        "file:///C:/",
    ] {
        assert!(browser.open(Some(local), "zh").await.is_err(), "{local}");
    }
    assert!(browser.history("back").await.is_err());
    assert!(browser.insert_text("hi").await.is_err());
    assert_eq!(browser.close().await["state"], "off");
    assert!(browser.context_snapshot().await.is_none());
}

const PAGE: &str = r#"<!doctype html><html><head><title>海豚小课堂</title>
<meta name="description" content="关于海豚的小知识"></head>
<body style="margin:0;font:20px sans-serif">
<a id="next" href="/next" style="position:absolute;left:0;top:0;width:400px;height:100px;display:block">下一页</a>
<input id="box" style="position:absolute;left:0;top:200px;width:400px;height:60px">
<a id="pop" href="/next" target="_blank" style="position:absolute;left:0;top:300px;width:400px;height:60px;display:block">新窗口</a>
<p style="position:absolute;top:400px">海豚会跳出水面换气。</p>
<p style="position:absolute;top:5000px">屏幕外的字</p>
</body></html>"#;

/// Drives a real Chromium-family browser. Set AI_TUTOR_TEST_BROWSER to its
/// executable to run; skipped otherwise, because CI machines may have none.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_real_browser_opens_clicks_types_reads_and_closes() {
    let Some(executable) = std::env::var_os("AI_TUTOR_TEST_BROWSER").map(PathBuf::from) else {
        eprintln!("skipped: AI_TUTOR_TEST_BROWSER is not set");
        return;
    };
    let app = Router::new()
        .route("/", get(|| async { Html(PAGE) }))
        .route(
            "/next",
            get(|| async { Html("<title>第二页</title><p>第二页的内容</p>") }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    let dir = tempfile::tempdir().unwrap();
    let browser = SharedBrowser::build(
        dir.path().into(),
        Some(executable),
        HostGuard::allowing_loopback(),
    );
    let mut statuses = browser.subscribe_status();
    let mut frames = browser.subscribe_frames();

    browser
        .open_url(Url::parse(&format!("{base}/")).unwrap(), "zh")
        .await
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        {
            let status = statuses.borrow_and_update();
            if status.title == "海豚小课堂" && !status.loading && status.phase == Phase::Ready
            {
                break;
            }
        }
        assert!(
            Instant::now() < deadline,
            "page did not load: {:?}",
            *statuses.borrow()
        );
        let _ = tokio::time::timeout(Duration::from_millis(500), statuses.changed()).await;
    }
    let deadline = Instant::now() + Duration::from_secs(10);
    while frames.borrow_and_update().is_none() {
        assert!(Instant::now() < deadline, "no screencast frame");
        let _ = tokio::time::timeout(Duration::from_millis(500), frames.changed()).await;
    }
    let frame = frames.borrow().clone().unwrap();
    assert_eq!(&frame.jpeg[..2], &[0xff, 0xd8], "frames are JPEG");
    assert_eq!((frame.width, frame.height), (1280, 800));

    // The companion reads only what is on screen, quoted as page data.
    let context = browser.context_snapshot().await.expect("page context");
    assert_eq!(context["title"], "海豚小课堂");
    assert_eq!(context["description"], "关于海豚的小知识");
    let visible = context["visible_text"].as_str().unwrap();
    assert!(
        visible.contains("海豚会跳出水面换气") && visible.contains("下一页"),
        "{visible}"
    );
    assert!(!visible.contains("屏幕外的字"), "{visible}");

    // Click into the field and type, as the voice page's "fill in" does.
    browser.pointer(Pointer::Down, 100.0 / 1280.0, 230.0 / 800.0);
    browser.pointer(Pointer::Up, 100.0 / 1280.0, 230.0 / 800.0);
    tokio::time::sleep(Duration::from_millis(300)).await;
    browser.insert_text("海豚").await.unwrap();
    browser.type_text("!");
    tokio::time::sleep(Duration::from_millis(300)).await;
    let page = browser.current_page().unwrap();
    let value = page
        .call(
            "Runtime.evaluate",
            json!({"expression": "document.getElementById('box').value", "returnByValue": true}),
        )
        .await
        .unwrap();
    assert_eq!(value["result"]["value"], "海豚!");

    // A link that opens a new window opens in the shared page instead.
    browser.pointer(Pointer::Down, 100.0 / 1280.0, 330.0 / 800.0);
    browser.pointer(Pointer::Up, 100.0 / 1280.0, 330.0 / 800.0);
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        if statuses.borrow_and_update().title == "第二页" {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "popup was not adopted: {:?}",
            *statuses.borrow()
        );
        let _ = tokio::time::timeout(Duration::from_millis(500), statuses.changed()).await;
    }
    let targets = page
        .cdp
        .call("Target.getTargets", json!({}), None)
        .await
        .unwrap();
    let pages = targets["targetInfos"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|t| t["type"] == "page")
        .count();
    assert_eq!(pages, 1, "the pop-up window was closed");

    // Back returns to the first page.
    let deadline = Instant::now() + Duration::from_secs(5);
    while !statuses.borrow_and_update().can_go_back {
        assert!(Instant::now() < deadline, "history did not update");
        let _ = tokio::time::timeout(Duration::from_millis(300), statuses.changed()).await;
    }
    browser.history("back").await.unwrap();
    let deadline = Instant::now() + Duration::from_secs(10);
    while statuses.borrow_and_update().title != "海豚小课堂" {
        assert!(Instant::now() < deadline, "back did not return");
        let _ = tokio::time::timeout(Duration::from_millis(300), statuses.changed()).await;
    }

    // The local network stays out of reach, even from the page itself.
    let before = statuses.borrow().notice_id;
    assert!(
        browser
            .open_url(Url::parse("http://192.168.1.1/").unwrap(), "zh")
            .await
            .is_err()
    );
    assert!(statuses.borrow().notice_id > before);
    page.fire(
        "Runtime.evaluate",
        json!({"expression": "location.href = 'http://10.0.0.1/'"}),
    );
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let status = statuses.borrow_and_update().clone();
        if status.notice.contains("局域网") && status.notice_id > before + 1 {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "page navigation to the LAN was not refused: {status:?}"
        );
        let _ = tokio::time::timeout(Duration::from_millis(300), statuses.changed()).await;
    }

    // Closing ends the browser and removes its profile.
    let profiles = dir.path().join("runtime/shared-browser");
    assert_eq!(std::fs::read_dir(&profiles).unwrap().count(), 1);
    assert_eq!(browser.close().await["state"], "off");
    assert!(frames.borrow().is_none());
    assert_eq!(
        std::fs::read_dir(&profiles).unwrap().count(),
        0,
        "profile removed"
    );
    assert!(
        page.cdp
            .call("Browser.getVersion", json!({}), None)
            .await
            .is_err()
    );
}
