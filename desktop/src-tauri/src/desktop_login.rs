use super::{ServerProcess, DESKTOP_PORT};
use std::{
    io::Write,
    sync::{atomic::{AtomicU64, Ordering}, mpsc, Mutex},
    time::Duration,
};
use tauri::{Manager, Url, WebviewWindow};

#[derive(Default)]
pub struct DesktopLogin {
    sequence: AtomicU64,
    pending: Mutex<Option<(u64, mpsc::Sender<()>)>>,
}

fn trusted_window(label: &str, url: &Url) -> bool {
    label == "main"
        && url.scheme() == "http"
        && url.host_str() == Some("127.0.0.1")
        && url.port() == Some(DESKTOP_PORT)
        && url.username().is_empty()
        && url.password().is_none()
}

impl DesktopLogin {
    pub fn acknowledge(&self, sequence: u64) {
        let Ok(mut pending) = self.pending.lock() else { return };
        if pending.as_ref().is_some_and(|(id, _)| *id == sequence) {
            if let Some((_, ready)) = pending.take() { let _ = ready.send(()); }
        }
    }

    fn exchange(&self, input: &mut impl Write) -> Result<String, ()> {
        let mut bytes = [0u8; 32];
        getrandom::fill(&mut bytes).map_err(|_| ())?;
        let ticket: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
        let sequence = self.sequence.fetch_add(1, Ordering::Relaxed) + 1;
        let (sender, ready) = mpsc::channel();
        *self.pending.lock().map_err(|_| ())? = Some((sequence, sender));
        writeln!(input, "dovun-login {sequence} {ticket}").map_err(|_| ())?;
        input.flush().map_err(|_| ())?;
        ready.recv_timeout(Duration::from_secs(3)).map_err(|_| ())?;
        Ok(ticket)
    }
}

#[tauri::command]
pub async fn desktop_session_ticket(window: WebviewWindow) -> Result<String, ()> {
    if !trusted_window(window.label(), &window.url().map_err(|_| ())?) { return Err(()); }
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        // Restrict this to our own live child. Never fall back to an HTTP service on the port.
        let state = app.state::<ServerProcess>();
        let mut guard = state.0.lock().map_err(|_| ())?;
        let child = guard.as_mut().ok_or(())?;
        if child.try_wait().map_err(|_| ())?.is_some() { return Err(()); }
        app.state::<DesktopLogin>().exchange(child.stdin.as_mut().ok_or(())?)
    }).await.map_err(|_| ())?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_main_local_origin_is_eligible() {
        let local = Url::parse("http://127.0.0.1:47317/#/today").unwrap();
        assert!(trusted_window("main", &local));
        assert!(!trusted_window("popup", &local));
        for address in ["https://workspace.invalid/", "http://localhost:47317/",
            "http://127.0.0.1:47111/", "http://127.0.0.1:47317@workspace.invalid/"] {
            assert!(!trusted_window("main", &Url::parse(address).unwrap()));
        }
    }

    #[test]
    fn late_acknowledgement_cannot_release_a_new_login() {
        let login = DesktopLogin::default();
        let (sender, receiver) = mpsc::channel();
        *login.pending.lock().unwrap() = Some((2, sender));
        login.acknowledge(1);
        assert!(receiver.try_recv().is_err());
        login.acknowledge(2);
        assert!(receiver.try_recv().is_ok());
    }
}
