//! Where the shared browser may go: public http(s) sites only. This computer,
//! the local network and non-web schemes stay out of reach, whether typed,
//! linked or requested by a page.
use std::{
    collections::HashMap,
    net::{IpAddr, Ipv4Addr, Ipv6Addr},
    sync::Mutex,
    time::{Duration, Instant},
};
use url::{Host, Url};

const LOOKUP_TIMEOUT: Duration = Duration::from_secs(3);
const CACHE_TTL: Duration = Duration::from_secs(60);
const CACHE_LIMIT: usize = 512;
pub(crate) const MAX_URL: usize = 2048;

/// Why an address is refused, in the child's language at the call site.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Refusal {
    NotWeb,
    Local,
    Credentials,
    TooLong,
    Invalid,
}

impl Refusal {
    pub(crate) fn message(self) -> &'static str {
        match self {
            Refusal::NotWeb => "这里只能打开网页（http 或 https）",
            Refusal::Local => "一起看的网页不能打开这台电脑或家里局域网的地址",
            Refusal::Credentials => "网址里不能带用户名或密码",
            Refusal::TooLong => "网址太长了",
            Refusal::Invalid => "这个网址格式不对",
        }
    }
}

/// True for addresses that belong to this computer or a private network.
pub(crate) fn ip_is_local(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => v4_is_local(v4),
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return v4_is_local(v4);
            }
            let first = v6.segments()[0];
            v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()
                || (first & 0xfe00) == 0xfc00 // unique local fc00::/7
                || (first & 0xffc0) == 0xfe80 // link-local fe80::/10
                || (first & 0xffc0) == 0xfec0 // deprecated site-local fec0::/10
                || v6_embeds_local_v4(v6)
        }
    }
}

fn v4_is_local(ip: Ipv4Addr) -> bool {
    let [a, b, ..] = ip.octets();
    ip.is_loopback()
        || ip.is_private()
        || ip.is_link_local()
        || ip.is_unspecified()
        || ip.is_broadcast()
        || ip.is_multicast()
        || a == 0 // "this network"
        || (a == 100 && (64..128).contains(&b)) // shared address space 100.64.0.0/10
        || (a == 192 && b == 0 && ip.octets()[2] == 0) // IETF protocol assignments
        || (a == 198 && (b == 18 || b == 19)) // benchmarking 198.18.0.0/15
        || a >= 240 // reserved
}

/// IPv4-compatible (::a.b.c.d) and NAT64 (64:ff9b::/96) forms of a local IPv4 address.
fn v6_embeds_local_v4(ip: Ipv6Addr) -> bool {
    let s = ip.segments();
    let embedded = Ipv4Addr::new((s[6] >> 8) as u8, s[6] as u8, (s[7] >> 8) as u8, s[7] as u8);
    let compatible = s[..6].iter().all(|part| *part == 0) && !embedded.is_unspecified();
    let nat64 = s[0] == 0x64 && s[1] == 0xff9b && s[2..6].iter().all(|part| *part == 0);
    (compatible || nat64) && v4_is_local(embedded)
}

/// Names that only mean something inside this computer or the home network.
pub(crate) fn name_is_local(name: &str) -> bool {
    let name = name.trim_end_matches('.').to_ascii_lowercase();
    if !name.contains('.') {
        return true; // single-label names such as "router" resolve on the LAN
    }
    [
        "localhost",
        "local",
        "lan",
        "home",
        "internal",
        "intranet",
        "corp",
        "home.arpa",
    ]
    .iter()
    .any(|suffix| name == *suffix || name.ends_with(&format!(".{suffix}")))
}

fn host_is_local(host: &Host<&str>) -> bool {
    match host {
        Host::Domain(name) => name_is_local(name),
        Host::Ipv4(ip) => v4_is_local(*ip),
        Host::Ipv6(ip) => ip_is_local(IpAddr::V6(*ip)),
    }
}

/// A web address the child may open, checked without touching the network.
pub(crate) fn parse_web_url(raw: &str) -> Result<Url, Refusal> {
    if raw.len() > MAX_URL {
        return Err(Refusal::TooLong);
    }
    let url = Url::parse(raw.trim()).map_err(|_| Refusal::Invalid)?;
    check_static(&url)?;
    Ok(url)
}

fn check_static(url: &Url) -> Result<(), Refusal> {
    if !matches!(url.scheme(), "http" | "https") {
        return Err(Refusal::NotWeb);
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(Refusal::Credentials);
    }
    let host = url.host().ok_or(Refusal::Invalid)?;
    if host_is_local(&host) {
        return Err(Refusal::Local);
    }
    Ok(())
}

/// What the child typed or said: an address to open, or words to search for.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Destination {
    Url(Url),
    Search(String),
}

/// "baike.baidu.com/x" and "https://…" open directly; anything else is searched.
pub(crate) fn resolve_input(input: &str) -> Result<Destination, Refusal> {
    let text = input.trim();
    if text.is_empty() {
        return Err(Refusal::Invalid);
    }
    if text.len() > MAX_URL {
        return Err(Refusal::TooLong);
    }
    let lower = text.to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") {
        return parse_web_url(text).map(Destination::Url);
    }
    if text.chars().any(char::is_whitespace) || !text.is_ascii() {
        return Ok(Destination::Search(text.to_owned()));
    }
    // A scheme other than http(s) ("file:", "javascript:") is never a search.
    if let Some((scheme, _)) = text.split_once(':')
        && !scheme.is_empty()
        && scheme
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "+-.".contains(c))
        && !scheme.contains('.')
        && !text[scheme.len() + 1..]
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_digit())
    {
        return Err(Refusal::NotWeb);
    }
    let host = text.split(['/', '?', '#']).next().unwrap_or("");
    let host_name = host.rsplit_once(':').map_or(host, |(name, _)| name);
    let tld = host_name.rsplit('.').next().unwrap_or("");
    let looks_like_host = host_name.contains('.')
        && host_name.split('.').all(|label| !label.is_empty())
        && (tld.len() >= 2 && tld.chars().all(|c| c.is_ascii_alphabetic())
            || host_name.parse::<Ipv4Addr>().is_ok());
    if looks_like_host {
        return parse_web_url(&format!("https://{text}")).map(Destination::Url);
    }
    if name_is_local(host_name) && host_name.eq_ignore_ascii_case("localhost") {
        return Err(Refusal::Local);
    }
    Ok(Destination::Search(text.to_owned()))
}

/// Bing searches the page makes itself (its own search box, the image and
/// video tabs, more results) keep strict SafeSearch like the ones we start:
/// the rewritten address, or None when the request is not a Bing search or
/// already asks for strict results.
pub(crate) fn strict_search(raw: &str) -> Option<String> {
    let mut url = Url::parse(raw).ok()?;
    if !matches!(url.scheme(), "http" | "https") {
        return None;
    }
    let host = url.host_str()?.to_ascii_lowercase();
    if host != "bing.com" && !host.ends_with(".bing.com") {
        return None;
    }
    if !url.query_pairs().any(|(key, _)| key == "q") {
        return None;
    }
    let is_adult = |key: &str| key.eq_ignore_ascii_case("adlt");
    let mut levels = url
        .query_pairs()
        .filter(|(key, _)| is_adult(key))
        .peekable();
    if levels.peek().is_some() && levels.all(|(_, level)| level.eq_ignore_ascii_case("strict")) {
        return None;
    }
    let kept: Vec<(String, String)> = url
        .query_pairs()
        .filter(|(key, _)| !is_adult(key))
        .map(|(key, value)| (key.into_owned(), value.into_owned()))
        .collect();
    url.query_pairs_mut()
        .clear()
        .extend_pairs(kept)
        .append_pair("adlt", "strict");
    Some(url.into())
}

/// Checks each request the shared page makes, resolving names once a minute
/// so a public name that points into the local network is refused too.
pub(crate) struct HostGuard {
    cache: Mutex<HashMap<String, (bool, Instant)>>,
    /// Tests serve pages from 127.0.0.1; production never sets this.
    allow_loopback: bool,
}

impl HostGuard {
    pub(crate) fn new() -> Self {
        Self {
            cache: Mutex::new(HashMap::new()),
            allow_loopback: false,
        }
    }

    #[cfg(test)]
    pub(crate) fn allowing_loopback() -> Self {
        Self {
            cache: Mutex::new(HashMap::new()),
            allow_loopback: true,
        }
    }

    fn loopback_exempt(&self, url: &Url) -> bool {
        self.allow_loopback
            && match url.host() {
                Some(Host::Ipv4(ip)) => ip.is_loopback(),
                Some(Host::Domain(name)) => name.eq_ignore_ascii_case("localhost"),
                _ => false,
            }
    }

    /// Whether the page may load `raw`; never fails open on a malformed address.
    pub(crate) async fn allows(&self, raw: &str) -> Result<(), Refusal> {
        if raw.len() > 64 * 1024 {
            return Err(Refusal::TooLong);
        }
        let url = Url::parse(raw).map_err(|_| Refusal::Invalid)?;
        if self.loopback_exempt(&url) {
            return Ok(());
        }
        check_static(&url)?;
        let Some(Host::Domain(name)) = url.host() else {
            return Ok(()); // public IP literal, already checked
        };
        let name = name.to_ascii_lowercase();
        let now = Instant::now();
        if let Some((allowed, at)) = self.cache.lock().unwrap().get(&name)
            && now.duration_since(*at) < CACHE_TTL
        {
            return if *allowed {
                Ok(())
            } else {
                Err(Refusal::Local)
            };
        }
        let port = url.port_or_known_default().unwrap_or(443);
        // A failed lookup is left to the browser, which reports it as unreachable.
        let allowed = match tokio::time::timeout(
            LOOKUP_TIMEOUT,
            tokio::net::lookup_host((name.as_str(), port)),
        )
        .await
        {
            Ok(Ok(addresses)) => !addresses
                .into_iter()
                .any(|address| ip_is_local(address.ip())),
            _ => true,
        };
        let mut cache = self.cache.lock().unwrap();
        if cache.len() >= CACHE_LIMIT {
            cache.retain(|_, (_, at)| now.duration_since(*at) < CACHE_TTL);
            if cache.len() >= CACHE_LIMIT {
                cache.clear();
            }
        }
        cache.insert(name, (allowed, now));
        if allowed { Ok(()) } else { Err(Refusal::Local) }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_and_private_addresses_are_refused() {
        for ip in [
            "127.0.0.1",
            "10.1.2.3",
            "172.16.0.9",
            "192.168.1.1",
            "169.254.1.1",
            "0.0.0.0",
            "100.64.0.1",
            "255.255.255.255",
            "224.0.0.1",
            "198.18.0.1",
            "::1",
            "::",
            "fd00::1",
            "fe80::1",
            "::ffff:192.168.1.1",
            "::ffff:127.0.0.1",
            "64:ff9b::c0a8:101",
        ] {
            assert!(ip_is_local(ip.parse().unwrap()), "{ip} should be local");
        }
        for ip in [
            "8.8.8.8",
            "1.1.1.1",
            "110.242.68.66",
            "2606:4700::1111",
            "100.128.0.1",
        ] {
            assert!(!ip_is_local(ip.parse().unwrap()), "{ip} should be public");
        }
    }

    #[test]
    fn only_public_web_addresses_parse() {
        assert!(parse_web_url("https://baike.baidu.com/item/海豚").is_ok());
        assert!(parse_web_url("http://example.org:8080/a?b#c").is_ok());
        for (raw, refusal) in [
            ("file:///C:/Windows", Refusal::NotWeb),
            ("javascript:alert(1)", Refusal::NotWeb),
            ("chrome://settings", Refusal::NotWeb),
            ("data:text/html,hi", Refusal::NotWeb),
            ("http://localhost:8765/", Refusal::Local),
            ("http://LOCALHOST./", Refusal::Local),
            ("http://app.localhost/", Refusal::Local),
            ("http://127.0.0.1:8765/api/state", Refusal::Local),
            ("http://2130706433/", Refusal::Local),
            ("http://0x7f.1/", Refusal::Local),
            ("http://[::1]/", Refusal::Local),
            ("http://192.168.1.1/", Refusal::Local),
            ("http://router/", Refusal::Local),
            ("http://printer.local/", Refusal::Local),
            ("http://nas.home.arpa/", Refusal::Local),
            ("https://user:pass@example.com/", Refusal::Credentials),
            ("not a url", Refusal::Invalid),
        ] {
            assert_eq!(parse_web_url(raw).unwrap_err(), refusal, "{raw}");
        }
        assert_eq!(
            parse_web_url(&format!("https://a.com/{}", "x".repeat(MAX_URL))).unwrap_err(),
            Refusal::TooLong
        );
    }

    #[test]
    fn typed_words_search_and_addresses_open() {
        let url = |s: &str| match resolve_input(s).unwrap() {
            Destination::Url(url) => url.to_string(),
            other => panic!("{s}: {other:?}"),
        };
        let search = |s: &str| match resolve_input(s).unwrap() {
            Destination::Search(q) => q,
            other => panic!("{s}: {other:?}"),
        };
        assert_eq!(
            url("baike.baidu.com/item/x"),
            "https://baike.baidu.com/item/x"
        );
        assert_eq!(url("www.nasa.gov"), "https://www.nasa.gov/");
        assert_eq!(url("HTTPS://example.com"), "https://example.com/");
        assert_eq!(url("8.8.8.8"), "https://8.8.8.8/");
        assert_eq!(search("海豚为什么会跳"), "海豚为什么会跳");
        assert_eq!(search("dolphins jump"), "dolphins jump");
        assert_eq!(search("dolphin"), "dolphin");
        assert_eq!(search("1.5"), "1.5");
        assert_eq!(search("3:45"), "3:45");
        assert_eq!(
            resolve_input("javascript:alert(1)").unwrap_err(),
            Refusal::NotWeb
        );
        assert_eq!(
            resolve_input("file:///etc/passwd").unwrap_err(),
            Refusal::NotWeb
        );
        assert_eq!(resolve_input("localhost").unwrap_err(), Refusal::Local);
        assert_eq!(resolve_input("192.168.1.1").unwrap_err(), Refusal::Local);
        assert_eq!(resolve_input("localhost:8765").unwrap_err(), Refusal::Local);
        assert_eq!(resolve_input("  ").unwrap_err(), Refusal::Invalid);
    }

    #[test]
    fn bing_searches_from_the_page_stay_strict() {
        let strict = |s: &str| strict_search(s);
        assert_eq!(
            strict("https://www.bing.com/search?q=%E9%B2%B8%E9%B1%BC&form=QBLH").as_deref(),
            Some("https://www.bing.com/search?q=%E9%B2%B8%E9%B1%BC&form=QBLH&adlt=strict")
        );
        // A weaker level, in any letter case, is replaced; other parameters stay.
        assert_eq!(
            strict("https://cn.bing.com/images/search?q=whale&adlt=off&ADLT=moderate&first=1")
                .as_deref(),
            Some("https://cn.bing.com/images/search?q=whale&first=1&adlt=strict")
        );
        assert_eq!(
            strict("https://BING.com/videos/search?adlt=Moderate&q=a+b").as_deref(),
            Some("https://bing.com/videos/search?q=a+b&adlt=strict")
        );
        // Already strict, not a search, or not Bing: left alone.
        assert_eq!(strict("https://www.bing.com/search?q=x&adlt=strict"), None);
        assert_eq!(strict("https://www.bing.com/search?q=x&ADLT=STRICT"), None);
        assert_eq!(strict("https://www.bing.com/?setlang=zh-Hans"), None);
        assert_eq!(strict("https://www.bing.com/AS/Suggestions?qry=wh"), None);
        assert_eq!(strict("https://notbing.com/search?q=x"), None);
        assert_eq!(strict("https://bing.com.example/search?q=x"), None);
        assert_eq!(strict("wss://www.bing.com/search?q=x"), None);
        assert_eq!(strict("not a url"), None);
        // What we open ourselves is strict already.
        assert_eq!(
            strict(super::super::search_url("鲸鱼", "zh").as_str()),
            None
        );
    }

    #[tokio::test]
    async fn requests_to_this_computer_are_refused_even_by_name() {
        let guard = HostGuard::new();
        assert_eq!(
            guard.allows("http://127.0.0.1:9/x").await,
            Err(Refusal::Local)
        );
        assert_eq!(
            guard.allows("ws://example.com/").await,
            Err(Refusal::NotWeb)
        );
        assert_eq!(
            guard.allows("blob:https://example.com/1").await,
            Err(Refusal::NotWeb)
        );
        // "localhost.localdomain"-style names are caught by name; others by lookup.
        assert_eq!(guard.allows("http://localhost/").await, Err(Refusal::Local));
        assert!(
            HostGuard::allowing_loopback()
                .allows("http://127.0.0.1:9/x")
                .await
                .is_ok()
        );
        assert_eq!(
            HostGuard::allowing_loopback()
                .allows("http://192.168.1.1/")
                .await,
            Err(Refusal::Local)
        );
    }
}
