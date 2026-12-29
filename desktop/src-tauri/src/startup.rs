//! The splash can load before or after the child exits. Keep a durable, redacted
//! outcome in the parent and allow at most one attempt at a time.
use super::{append_log, probe_port, PortUser, ServerProcess};
use serde::Serialize;
use std::fs::{self, OpenOptions};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command};
use std::sync::{mpsc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Problem {
    PortBusy,
    AnotherDovun,
    DataUnavailable,
    Migration,
    Installation,
    Timeout,
    ServiceExited,
    StopFailed,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize)]
#[serde(tag = "state", content = "problem", rename_all = "camelCase")]
pub enum Phase {
    #[default]
    Starting,
    Ready,
    Failed(Problem),
    Exiting,
}

#[derive(Default)]
pub struct Startup {
    phase: Mutex<Phase>,
    // Once an existing database has been seen, a retry must not create an
    // empty workspace when a volume disappears.
    database: Mutex<Option<PathBuf>>,
}

impl Startup {
    pub fn phase(&self) -> Phase {
        *self.phase.lock().expect("startup lock")
    }

    pub fn transition(&self, next: Phase) -> bool {
        let mut phase = self.phase.lock().expect("startup lock");
        match (*phase, next) {
            (Phase::Starting, Phase::Ready | Phase::Failed(_))
            | (Phase::Failed(_), Phase::Starting)
            | (_, Phase::Exiting) => {
                *phase = next;
                true
            }
            _ => false,
        }
    }

    pub fn retry(&self) -> bool {
        self.transition(Phase::Starting)
    }

    pub fn restart(&self) -> bool {
        let mut phase = self.phase.lock().expect("startup lock");
        if *phase != Phase::Ready {
            return false;
        }
        *phase = Phase::Starting;
        true
    }

    pub fn fail(&self, server: &ServerProcess, problem: Problem) -> bool {
        let outcome = stop(server).err().unwrap_or(problem);
        self.transition(Phase::Failed(outcome))
    }

    pub fn preflight(&self, data: &Path, port: u16) -> Result<(), Problem> {
        // Remember the original database even when a busy port prevents launch.
        // No files are created before the port check succeeds.
        self.check_database(data)?;
        match probe_port(port) {
            PortUser::Free => {}
            PortUser::Foreign => return Err(Problem::PortBusy),
            PortUser::Wwa => return Err(Problem::AnotherDovun),
        }
        Self::check_writable(data).map_err(|_| Problem::DataUnavailable)
    }

    pub fn check_database(&self, data: &Path) -> Result<(), Problem> {
        let mut previous = self.database.lock().expect("database lock");
        let database = data.join("dovun.db");
        if database.try_exists().map_err(|_| Problem::DataUnavailable)? {
            let path = fs::canonicalize(&database).map_err(|_| Problem::DataUnavailable)?;
            if previous.as_ref().is_some_and(|old| old != &path) {
                return Err(Problem::DataUnavailable);
            }
            *previous = Some(path);
            let info = fs::metadata(&database).map_err(|_| Problem::DataUnavailable)?;
            if !info.is_file() || info.permissions().readonly() {
                return Err(Problem::DataUnavailable);
            }
        } else if previous.is_some() || database.is_symlink() {
            return Err(Problem::DataUnavailable);
        }
        Ok(())
    }

    fn check_writable(data: &Path) -> std::io::Result<()> {
        let database = data.join("dovun.db");
        if database.try_exists()? {
            OpenOptions::new().read(true).write(true).open(&database)?;
        }
        // New installs and migrations create the original target themselves.
        if !data.try_exists()? && !data.is_symlink() {
            return Ok(());
        }
        let mut nonce = [0u8; 8];
        getrandom::fill(&mut nonce).map_err(|_| std::io::ErrorKind::Other)?;
        let probe = data.join(format!(".dovun-write-{:x}.tmp", u64::from_ne_bytes(nonce)));
        let file = OpenOptions::new().create_new(true).write(true).open(&probe)?;
        drop(file);
        fs::remove_file(probe)
    }
}

pub fn is_splash(label: &str, url: &tauri::Url) -> bool {
    label == "main"
        && matches!(url.path(), "/" | "/index.html")
        && url.username().is_empty()
        && url.password().is_none()
        && match (url.scheme(), url.host_str(), url.port()) {
            ("tauri", Some("localhost"), None) | ("http" | "https", Some("tauri.localhost"), None) => true,
            ("http", Some("127.0.0.1"), Some(47111)) => cfg!(debug_assertions),
            _ => false,
        }
}

/// Drop the private pipe first to allow a graceful shutdown. Never discard a
/// handle until the owned child has actually exited.
fn reap(child: &mut Child, grace: Duration) -> std::io::Result<()> {
    drop(child.stdin.take());
    let started = Instant::now();
    while child.try_wait()?.is_none() {
        if started.elapsed() >= grace {
            child.kill()?;
            child.wait()?;
            break;
        }
        thread::sleep(Duration::from_millis(25));
    }
    Ok(())
}

pub fn stop(server: &ServerProcess) -> Result<(), Problem> {
    let mut slot = server.0.lock().expect("server lock");
    if let Some(child) = slot.as_mut() {
        reap(child, Duration::from_secs(2)).map_err(|_| Problem::StopFailed)?;
        slot.take();
    }
    Ok(())
}

pub fn start_service(
    startup: &Startup,
    server: &ServerProcess,
    command: &mut Command,
    log: PathBuf,
    timeout: Duration,
    acknowledge: impl Fn(u64) + Send + 'static,
) -> Result<u32, Problem> {
    let (sender, receiver) = mpsc::sync_channel(1);
    let (pid, stdout, stderr) = {
        let mut slot = server.0.lock().expect("server lock");
        if startup.phase() != Phase::Starting || slot.is_some() {
            return Err(Problem::StopFailed);
        }
        let proc = command.spawn().map_err(|_| Problem::Installation)?;
        let child = slot.insert(proc);
        (
            child.id(),
            child.stdout.take().ok_or(Problem::ServiceExited)?,
            child.stderr.take().ok_or(Problem::ServiceExited)?,
        )
    };
    let error_log = log.clone();
    thread::spawn(move || {
        for line in BufReader::new(stderr).lines().map_while(Result::ok) {
            append_log(&error_log, &line);
        }
    });
    thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            if line == "dovun-local-ready" {
                let _ = sender.try_send(());
            } else if let Some(ack) = line.strip_prefix("dovun-login-ready ") {
                if let Ok(sequence) = ack.parse::<u64>() {
                    acknowledge(sequence);
                }
            } else {
                append_log(&log, &line);
            }
        }
    });
    match receiver.recv_timeout(timeout) {
        Err(mpsc::RecvTimeoutError::Timeout) => Err(Problem::Timeout),
        Err(mpsc::RecvTimeoutError::Disconnected) => Err(Problem::ServiceExited),
        Ok(()) => {
            let mut slot = server.0.lock().expect("server lock");
            match slot.as_mut() {
                Some(child) if child.id() == pid => {
                    if matches!(child.try_wait(), Ok(None)) {
                        return Ok(pid);
                    }
                    Err(Problem::ServiceExited)
                }
                _ => Err(Problem::ServiceExited),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::net::TcpListener;
    use std::process::Stdio;
    use std::sync::Arc;

    struct Sample(PathBuf);

    impl Sample {
        fn new() -> Self {
            let mut nonce = [0u8; 8];
            getrandom::fill(&mut nonce).unwrap();
            let root = std::env::temp_dir().join(format!("dovun-fault-{:x}", u64::from_ne_bytes(nonce)));
            fs::create_dir(&root).unwrap();
            for name in ["dovun.db", "sync-device.json", "launcher.json"] {
                fs::write(root.join(name), format!("original-{name}")).unwrap();
            }
            Self(root)
        }

        fn check(&self) {
            for name in ["dovun.db", "sync-device.json", "launcher.json"] {
                assert_eq!(fs::read_to_string(self.0.join(name)).unwrap(), format!("original-{name}"));
            }
        }
    }

    impl Drop for Sample {
        fn drop(&mut self) { let _ = fs::remove_dir_all(&self.0); }
    }

    #[test]
    fn failed_before_page_load_is_retained_and_only_one_retry_wins() {
        let state = Arc::new(Startup::default());
        assert!(!state.retry());
        assert!(state.transition(Phase::Failed(Problem::Timeout)));
        let status = serde_json::to_string(&state.phase()).unwrap();
        assert_eq!(status, r#"{"state":"failed","problem":"timeout"}"#);
        assert_eq!(state.phase(), Phase::Failed(Problem::Timeout));
        let retries: Vec<_> = (0..8).map(|_| {
            let state = state.clone();
            thread::spawn(move || state.retry())
        }).collect();
        let accepted = retries.into_iter().map(|t| t.join().unwrap()).filter(|ok| *ok).count();
        assert_eq!(accepted, 1);
        assert!(state.transition(Phase::Ready));
        assert!(!state.retry());
        assert!(state.restart());
        assert!(state.transition(Phase::Exiting));
        assert!(!state.transition(Phase::Ready));
        assert!(!state.transition(Phase::Failed(Problem::Timeout)));
        assert!(!state.retry());
    }

    #[test]
    fn workspace_and_external_pages_cannot_restart_the_service() {
        let url = |s| tauri::Url::parse(s).unwrap();
        assert!(is_splash("main", &url("tauri://localhost/")));
        assert!(is_splash("main", &url("http://tauri.localhost/index.html")));
        assert!(!is_splash("popup", &url("tauri://localhost/")));
        for address in ["http://127.0.0.1:47317/", "https://other.invalid/", "tauri://localhost/other",
            "http://tauri.localhost:3022/", "http://tauri.localhost@other.invalid/"] {
            assert!(!is_splash("main", &url(address)));
        }
    }

    #[test]
    fn occupied_port_rejects_before_preparation_and_retry_uses_the_same_target() {
        let sample = Sample::new();
        let state = Startup::default();
        let socket = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = socket.local_addr().unwrap().port();
        let owner = thread::spawn(move || {
            let (mut stream, _) = socket.accept().unwrap();
            use std::io::Read;
            let mut request = [0; 512];
            let count = stream.read(&mut request).unwrap();
            assert!(!String::from_utf8_lossy(&request[..count]).contains("Authorization"));
            stream.write_all(b"HTTP/1.0 200 OK\r\n\r\nother").unwrap();
        });
        let problem = state.preflight(&sample.0, port).unwrap_err();
        assert_eq!(problem, Problem::PortBusy);
        assert!(state.transition(Phase::Failed(problem)));
        owner.join().unwrap();
        sample.check();
        assert!(state.retry());
        let original = sample.0.join("dovun.db");
        let backup = sample.0.join("original.db");
        fs::rename(&original, &backup).unwrap();
        assert_eq!(state.preflight(&sample.0, port), Err(Problem::DataUnavailable));
        assert!(!original.exists());
        fs::rename(&backup, &original).unwrap();
        state.preflight(&sample.0, port).unwrap();
        sample.check();
    }

    #[test]
    fn unavailable_directory_and_missing_existing_database_never_fall_back() {
        let sample = Sample::new();
        let state = Startup::default();
        let port = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let original = sample.0.join("dovun.db");
        let saved = sample.0.join("saved.db");
        state.preflight(&sample.0, port).unwrap();
        fs::rename(&original, &saved).unwrap();
        assert_eq!(state.preflight(&sample.0, port), Err(Problem::DataUnavailable));
        assert!(!original.exists());
        assert_eq!(state.preflight(&Sample::new().0, port), Err(Problem::DataUnavailable));
        fs::rename(&saved, &original).unwrap();
        state.preflight(&sample.0, port).unwrap();
        let blocked = sample.0.join("not-a-folder");
        fs::write(&blocked, b"preserve").unwrap();
        let fresh = Startup::default();
        assert_eq!(fresh.preflight(&blocked, port), Err(Problem::DataUnavailable));
        assert_eq!(fs::read(&blocked).unwrap(), b"preserve");
        assert!(fresh.transition(Phase::Failed(Problem::DataUnavailable)));
        fs::rename(&blocked, sample.0.join("preserved-file")).unwrap();
        fs::create_dir(&blocked).unwrap();
        assert!(fresh.retry());
        fresh.preflight(&blocked, port).unwrap();
        assert_eq!(fs::read_dir(&blocked).unwrap().count(), 0);
        sample.check();
    }

    #[test]
    fn timed_out_child_is_reaped_before_retry_and_quit() {
        // Re-enter only this test in a separate process. No Dovun application,
        // migration, installed binary or production port is involved.
        if let Ok(mode) = std::env::var("DOVUN_TEST_SERVICE") {
            let socket = TcpListener::bind("127.0.0.1:0").unwrap();
            fs::write("bound.port", socket.local_addr().unwrap().port().to_string()).unwrap();
            if mode == "timeout" {
                thread::sleep(Duration::from_secs(10));
            } else {
                println!("\ndovun-local-ready");
                println!("dovun-login-ready 42");
                std::io::stdin().read_line(&mut String::new()).unwrap();
            }
            return;
        }
        let sample = Sample::new();
        let startup = Startup::default();
        let server = ServerProcess(Mutex::new(None));
        let (ack, replies) = mpsc::channel();
        let serve = |mode: &str| {
            let mut command = Command::new(std::env::current_exe().unwrap());
            command
                .current_dir(&sample.0)
                .args([
                    "--exact",
                    "startup::tests::timed_out_child_is_reaped_before_retry_and_quit",
                    "--nocapture",
                ])
                .env_clear()
                .env("HOME", &sample.0)
                .env("DOVUN_TEST_SERVICE", mode)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            let sender = ack.clone();
            start_service(&startup, &server, &mut command, sample.0.join("service.log"),
                Duration::from_secs(1), move |seq| { let _ = sender.send(seq); })
        };
        let port = || fs::read_to_string(sample.0.join("bound.port")).unwrap().parse::<u16>().unwrap();
        let error = serve("timeout").unwrap_err();
        assert_eq!(error, Problem::Timeout);
        assert!(TcpListener::bind(("127.0.0.1", port())).is_err());
        assert!(startup.fail(&server, error));
        assert!(server.0.lock().unwrap().is_none());
        assert!(TcpListener::bind(("127.0.0.1", port())).is_ok());
        assert!(startup.retry());
        serve("ready").unwrap();
        assert_eq!(replies.recv_timeout(Duration::from_secs(1)).unwrap(), 42);
        assert!(startup.transition(Phase::Ready));
        assert!(!startup.retry());
        assert!(startup.transition(Phase::Exiting));
        stop(&server).unwrap();
        assert!(TcpListener::bind(("127.0.0.1", port())).is_ok());
        assert_eq!(serve("ready"), Err(Problem::StopFailed));
        sample.check();
    }
}
