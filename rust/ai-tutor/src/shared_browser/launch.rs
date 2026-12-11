//! Starts the shared browser: Microsoft Edge or Chrome without a window, in a
//! fresh profile under runtime/, with remote control on a loopback port only.
//! The profile holds no sign-ins, history or passwords and is deleted on close.
use anyhow::{Context, Result, anyhow, bail};
use std::{
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    time::{Duration, Instant},
};

pub(super) const VIEWPORT: (u32, u32) = (1280, 800);
const STARTUP_TIMEOUT: Duration = Duration::from_secs(20);
const EXIT_WAIT: Duration = Duration::from_secs(3);

/// The browser executable: AI_TUTOR_BROWSER if set, else Edge, else Chrome.
pub(super) fn find_browser() -> Option<PathBuf> {
    if let Some(path) = std::env::var_os("AI_TUTOR_BROWSER").map(PathBuf::from) {
        return path.is_file().then_some(path);
    }
    candidates().into_iter().find(|path| path.is_file())
}

#[cfg(windows)]
fn candidates() -> Vec<PathBuf> {
    let mut paths = vec![];
    for variable in ["ProgramFiles(x86)", "ProgramFiles", "LocalAppData"] {
        if let Some(base) = std::env::var_os(variable).map(PathBuf::from) {
            paths.push(base.join(r"Microsoft\Edge\Application\msedge.exe"));
        }
    }
    for variable in ["ProgramFiles", "ProgramFiles(x86)", "LocalAppData"] {
        if let Some(base) = std::env::var_os(variable).map(PathBuf::from) {
            paths.push(base.join(r"Google\Chrome\Application\chrome.exe"));
        }
    }
    paths
}

#[cfg(not(windows))]
fn candidates() -> Vec<PathBuf> {
    let names = [
        "microsoft-edge",
        "google-chrome",
        "chromium",
        "chromium-browser",
    ];
    let dirs: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|path| std::env::split_paths(&path).collect())
        .unwrap_or_default();
    names
        .iter()
        .flat_map(|name| dirs.iter().map(move |dir| dir.join(name)))
        .collect()
}

pub(super) fn arguments(profile: &Path, language: &str) -> Vec<String> {
    let (width, height) = VIEWPORT;
    let accept = if language == "en" {
        "en-US,en"
    } else {
        "zh-CN,zh,en"
    };
    vec![
        "--headless=new".into(),
        "--remote-debugging-address=127.0.0.1".into(),
        "--remote-debugging-port=0".into(),
        format!("--user-data-dir={}", profile.display()),
        "--no-first-run".into(),
        "--no-default-browser-check".into(),
        "--disable-extensions".into(),
        "--disable-sync".into(),
        "--disable-default-apps".into(),
        "--disable-component-update".into(),
        "--disable-notifications".into(),
        "--deny-permission-prompts".into(),
        "--disable-features=Translate,MediaRouter,OptimizationHints,AutofillServerCommunication,msEdgeSidebar".into(),
        "--password-store=basic".into(),
        "--hide-scrollbars".into(),
        format!("--window-size={width},{height}"),
        format!("--lang={}", if language == "en" { "en-US" } else { "zh-CN" }),
        format!("--accept-lang={accept}"),
        "about:blank".into(),
    ]
}

/// The running browser process. Dropping it ends the process tree and removes the profile.
pub(super) struct BrowserProcess {
    child: Option<Child>,
    _job: ProcessJob,
    profile: PathBuf,
    pub(super) websocket: String,
}

impl BrowserProcess {
    pub(super) async fn start(root: &Path, executable: &Path, language: &str) -> Result<Self> {
        let profiles = root.join("runtime/shared-browser");
        remove_stale_profiles(&profiles);
        let profile = profiles.join(format!("profile-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&profile).context("无法建立临时浏览器资料夹")?;
        let mut command = Command::new(executable);
        command
            .args(arguments(&profile, language))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            command.creation_flags(CREATE_NO_WINDOW);
        }
        let child = match command.spawn() {
            Ok(child) => child,
            Err(error) => {
                let _ = std::fs::remove_dir_all(&profile);
                return Err(anyhow!("无法启动浏览器：{error}"));
            }
        };
        let job = match ProcessJob::attach(&child) {
            Ok(job) => job,
            Err(error) => {
                let mut process = Self {
                    child: Some(child),
                    _job: ProcessJob::none(),
                    profile,
                    websocket: String::new(),
                };
                process.stop_now();
                return Err(anyhow!(error));
            }
        };
        let mut process = Self {
            child: Some(child),
            _job: job,
            profile,
            websocket: String::new(),
        };
        match process.wait_for_endpoint().await {
            Ok(websocket) => {
                process.websocket = websocket;
                Ok(process)
            }
            Err(error) => {
                process.stop_now();
                Err(error)
            }
        }
    }

    /// Chrome writes the chosen port and browser path to DevToolsActivePort.
    async fn wait_for_endpoint(&mut self) -> Result<String> {
        let file = self.profile.join("DevToolsActivePort");
        let started = Instant::now();
        loop {
            if let Some(status) = self
                .child
                .as_mut()
                .and_then(|child| child.try_wait().ok().flatten())
            {
                bail!("浏览器启动后立即退出（{status}）");
            }
            if let Ok(text) = std::fs::read_to_string(&file)
                && let Some(endpoint) = parse_active_port(&text)
            {
                return Ok(endpoint);
            }
            if started.elapsed() > STARTUP_TIMEOUT {
                bail!("浏览器没有在 {} 秒内就绪", STARTUP_TIMEOUT.as_secs());
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }

    pub(super) fn has_exited(&mut self) -> bool {
        self.child
            .as_mut()
            .is_none_or(|child| child.try_wait().ok().flatten().is_some())
    }

    /// Waits briefly for a graceful exit (after Browser.close), then kills.
    pub(super) async fn stop(mut self) {
        let deadline = Instant::now() + EXIT_WAIT;
        while !self.has_exited() && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        tokio::task::spawn_blocking(move || self.stop_now())
            .await
            .ok();
    }

    fn stop_now(&mut self) {
        if let Some(mut child) = self.child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
        // Renderer processes may hold files for a moment after the browser exits.
        for attempt in 0..20 {
            if !self.profile.exists() || std::fs::remove_dir_all(&self.profile).is_ok() {
                break;
            }
            std::thread::sleep(Duration::from_millis(50 * (attempt + 1)));
        }
    }
}

impl Drop for BrowserProcess {
    fn drop(&mut self) {
        self.stop_now();
    }
}

/// Only one shared browser runs at a time, so any profile left here is from
/// a run that ended without cleaning up (a crash or power loss).
fn remove_stale_profiles(profiles: &Path) {
    let Ok(entries) = std::fs::read_dir(profiles) else {
        return;
    };
    for entry in entries.flatten() {
        let stale = entry
            .file_name()
            .to_str()
            .is_some_and(|name| name.starts_with("profile-"));
        if stale && entry.file_type().is_ok_and(|kind| kind.is_dir()) {
            let _ = std::fs::remove_dir_all(entry.path());
        }
    }
}

pub(super) fn parse_active_port(text: &str) -> Option<String> {
    let mut lines = text.lines();
    let port: u16 = lines.next()?.trim().parse().ok()?;
    let path = lines.next()?.trim();
    (port != 0
        && path.starts_with("/devtools/browser/")
        && path.len() < 200
        && path
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"/-_".contains(&b)))
    .then(|| format!("ws://127.0.0.1:{port}{path}"))
}

/// Ties the browser and every process it starts to AI Tutor: Windows closes
/// the job when AI Tutor exits, even after a crash, and ends them all.
#[cfg(windows)]
struct ProcessJob {
    handle: isize,
}
#[cfg(windows)]
impl ProcessJob {
    fn none() -> Self {
        Self { handle: 0 }
    }
    fn attach(child: &Child) -> Result<Self, String> {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::{Foundation::CloseHandle, System::JobObjects::*};
        let handle = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
        if handle.is_null() {
            return Err(format!(
                "无法建立浏览器进程回收保障：{}",
                std::io::Error::last_os_error()
            ));
        }
        let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let configured = unsafe {
            SetInformationJobObject(
                handle,
                JobObjectExtendedLimitInformation,
                (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                std::mem::size_of_val(&limits) as u32,
            )
        };
        if configured == 0 {
            let error = std::io::Error::last_os_error();
            unsafe { CloseHandle(handle) };
            return Err(format!("浏览器进程回收保障配置失败：{error}"));
        }
        if unsafe { AssignProcessToJobObject(handle, child.as_raw_handle()) } == 0 {
            let error = std::io::Error::last_os_error();
            unsafe { CloseHandle(handle) };
            return Err(format!("无法隔离浏览器进程，已拒绝运行：{error}"));
        }
        Ok(Self {
            handle: handle as isize,
        })
    }
}
#[cfg(windows)]
impl Drop for ProcessJob {
    fn drop(&mut self) {
        if self.handle != 0 {
            unsafe { windows_sys::Win32::Foundation::CloseHandle(self.handle as _) };
        }
    }
}
#[cfg(not(windows))]
struct ProcessJob;
#[cfg(not(windows))]
impl ProcessJob {
    fn none() -> Self {
        Self
    }
    fn attach(_child: &Child) -> Result<Self, String> {
        Ok(Self)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_loopback_devtools_endpoints_are_accepted() {
        assert_eq!(
            parse_active_port("41321\n/devtools/browser/0b6f-4c2a_9\n").as_deref(),
            Some("ws://127.0.0.1:41321/devtools/browser/0b6f-4c2a_9")
        );
        for text in [
            "",
            "0\n/devtools/browser/x",
            "abc\n/devtools/browser/x",
            "9222\n/json",
            "9222\n/devtools/browser/x?y=1",
            "9222",
        ] {
            assert!(parse_active_port(text).is_none(), "{text:?}");
        }
    }

    #[test]
    fn the_browser_is_headless_with_a_private_profile_and_loopback_control() {
        let args = arguments(Path::new("/tmp/p"), "zh");
        for expected in [
            "--headless=new",
            "--remote-debugging-address=127.0.0.1",
            "--remote-debugging-port=0",
            "--user-data-dir=/tmp/p",
            "--deny-permission-prompts",
            "--disable-extensions",
            "--accept-lang=zh-CN,zh,en",
        ] {
            assert!(args.iter().any(|arg| arg == expected), "{expected}");
        }
        assert!(!args.iter().any(|arg| arg.contains("remote-allow-origins")));
        assert!(
            arguments(Path::new("/tmp/p"), "en")
                .iter()
                .any(|arg| arg == "--lang=en-US")
        );
    }
}
