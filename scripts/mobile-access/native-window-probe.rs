// Compiled only in a disposable copy of the desktop source. The production
// CloseRequested handler is the only code that hides this window.
use super::{AppHandle, Manager, ServerProcess, DESKTOP_PORT};
use std::io::{BufRead, Write};
use std::time::Duration;

pub fn attach(app: AppHandle) {
    std::thread::spawn(move || {
        // Dedicated private pipe to the local test. No QR in stdout or logs.
        let mut output = std::fs::OpenOptions::new()
            .write(true)
            .open("/dev/fd/3")
            .unwrap();
        for line in std::io::stdin().lock().lines() {
            let Ok(command) = line else { break };
            if command == "quit" {
                app.exit(0);
                return;
            }
            let Some(window) = app.get_webview_window("main") else {
                break;
            };
            let result = if command == "status" {
                let visible = window.is_visible().unwrap();
                let server = app.state::<ServerProcess>();
                let mut guard = server.0.lock().unwrap();
                let pid = guard.as_mut().and_then(|child| match child.try_wait() {
                    Ok(None) => Some(child.id()),
                    _ => None,
                });
                serde_json::json!({ "visible": visible, "pid": pid }).to_string()
            } else if !window.url().is_ok_and(|url| {
                url.scheme() == "http"
                    && url.host_str() == Some("127.0.0.1")
                    && url.port() == Some(DESKTOP_PORT)
            }) {
                serde_json::json!("starting").to_string()
            } else if command == "close" {
                window.close().unwrap();
                serde_json::json!("requested").to_string()
            } else if command == "reload" {
                window.reload().unwrap();
                serde_json::json!("requested").to_string()
            } else if matches!(command.as_str(), "ready" | "open" | "scan")
                || (command.len() == 6 && command.bytes().all(|byte| byte.is_ascii_digit()))
            {
                let (tx, rx) = std::sync::mpsc::channel();
                let script = format!(
                    "{}('{}', {})",
                    include_str!("native-window-controls.js"),
                    command,
                    DESKTOP_PORT
                );
                window.eval_with_callback(script, move |reply| {
                    let _ = tx.send(reply);
                }).unwrap();
                rx.recv_timeout(Duration::from_secs(5)).unwrap()
            } else {
                break;
            };
            if writeln!(output, "{}", result).is_err() {
                break;
            }
        }
        app.exit(2);
    });
}
