use std::path::PathBuf;
use std::sync::Mutex;
use tauri::{
    menu::{Menu, MenuItem},
    tray::TrayIconBuilder,
    AppHandle, Manager, RunEvent, Url,
};
use tauri_plugin_shell::{
    process::{CommandChild, CommandEvent},
    ShellExt,
};

struct DaemonState(Mutex<Option<CommandChild>>);

// Must match the line the daemon prints on start (packages/daemon/src/index.ts).
const LOGIN_URL_PREFIX: &str = "JIDOKA_LOGIN_URL=";

/// The updater refuses unsigned artifacts, so it is only useful when a release pubkey is configured.
fn updater_pubkey_configured(app: &tauri::App) -> bool {
    app.config()
        .plugins
        .0
        .get("updater")
        .and_then(|cfg| cfg.get("pubkey"))
        .and_then(|key| key.as_str())
        .is_some_and(|key| !key.trim().is_empty())
}

/// Reload the main window with ?token= so the web UI can authenticate against the daemon.
fn hand_token_to_webview(app: &AppHandle, login_url: &str) {
    let token = match Url::parse(login_url) {
        Ok(url) => url
            .query_pairs()
            .find(|(key, _)| key == "token")
            .map(|(_, value)| value.into_owned()),
        Err(err) => {
            eprintln!("[jidoka] daemon printed an unparseable login URL: {err}");
            return;
        }
    };
    let Some(token) = token else {
        eprintln!("[jidoka] daemon login URL has no token parameter");
        return;
    };
    let Some(window) = app.get_webview_window("main") else {
        eprintln!("[jidoka] main window not found; cannot pass the API token");
        return;
    };
    match window.url() {
        Ok(mut url) => {
            url.query_pairs_mut().clear().append_pair("token", &token);
            if let Err(err) = window.navigate(url) {
                eprintln!("[jidoka] failed to reload main window with token: {err}");
            }
        }
        Err(err) => eprintln!("[jidoka] cannot read main window URL: {err}"),
    }
}

// Must match CLI_PATH_ENV in packages/daemon/src/cliBin.ts.
const CLI_PATH_ENV: &str = "JIDOKA_CLI_PATH";

/// Bundled sidecars sit next to the app executable with the target triple stripped.
fn bundled_cli_path() -> Option<PathBuf> {
    let exe = match std::env::current_exe() {
        Ok(exe) => exe,
        Err(err) => {
            eprintln!("[jidoka] cannot locate the app executable: {err}");
            return None;
        }
    };
    let cli = exe.parent()?.join("jidoka-cli");
    if cli.is_file() {
        Some(cli)
    } else {
        eprintln!("[jidoka] bundled jidoka-cli not found at {}", cli.display());
        None
    }
}

fn spawn_daemon(app: &tauri::App) {
    let mut sidecar = match app.shell().sidecar("jidoka-daemon") {
        Ok(cmd) => cmd,
        Err(err) => {
            eprintln!("[jidoka] cannot resolve jidoka-daemon sidecar: {err}");
            return;
        }
    };
    // Lets Claude hooks and agents run `jidoka` on installs that have no CLI on PATH.
    if let Some(cli) = bundled_cli_path() {
        sidecar = sidecar.env(CLI_PATH_ENV, cli);
    }
    let (mut rx, child) = match sidecar.args(["--port", "3210"]).spawn() {
        Ok(pair) => pair,
        Err(err) => {
            eprintln!("[jidoka] failed to spawn jidoka-daemon sidecar: {err}");
            return;
        }
    };
    match app.state::<DaemonState>().0.lock() {
        Ok(mut guard) => *guard = Some(child),
        Err(err) => eprintln!("[jidoka] daemon state lock poisoned; sidecar will not be killed on exit: {err}"),
    }

    let handle = app.handle().clone();
    tauri::async_runtime::spawn(async move {
        while let Some(event) = rx.recv().await {
            match event {
                CommandEvent::Stdout(line) => {
                    let text = String::from_utf8_lossy(&line);
                    // Never echo this line: it carries the API token.
                    if let Some(url) = text.trim().strip_prefix(LOGIN_URL_PREFIX) {
                        hand_token_to_webview(&handle, url);
                    }
                }
                CommandEvent::Stderr(line) => {
                    eprintln!("[jidoka-daemon] {}", String::from_utf8_lossy(&line).trim_end());
                }
                CommandEvent::Error(err) => eprintln!("[jidoka-daemon] error: {err}"),
                CommandEvent::Terminated(payload) => {
                    eprintln!(
                        "[jidoka-daemon] terminated (code {:?}, signal {:?})",
                        payload.code, payload.signal
                    );
                }
                _ => {}
            }
        }
    });
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let built = tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_process::init())
        .manage(DaemonState(Mutex::new(None)))
        .setup(|app| {
            #[cfg(desktop)]
            {
                if updater_pubkey_configured(app) {
                    if let Err(err) = app
                        .handle()
                        .plugin(tauri_plugin_updater::Builder::new().build())
                    {
                        eprintln!("[jidoka] updater plugin failed to initialise: {err}");
                    }
                } else {
                    eprintln!("[jidoka] updater disabled: plugins.updater.pubkey is empty");
                }
            }

            spawn_daemon(app);

            // Native system tray (Show / Quit)
            let show_i = MenuItem::with_id(app, "show", "Open Jidoka", true, None::<&str>)?;
            let quit_i = MenuItem::with_id(app, "quit", "Quit Jidoka", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_i, &quit_i])?;

            if let Some(icon) = app.default_window_icon().cloned() {
                let _ = TrayIconBuilder::new()
                    .icon(icon)
                    .menu(&menu)
                    .tooltip("Jidoka — AI Agent Factory Harness")
                    .on_menu_event(|app, event| match event.id.as_ref() {
                        "show" => {
                            if let Some(win) = app.get_webview_window("main") {
                                let _ = win.show();
                                let _ = win.set_focus();
                            }
                        }
                        "quit" => {
                            app.exit(0);
                        }
                        _ => {}
                    })
                    .build(app);
            }

            Ok(())
        })
        .build(tauri::generate_context!());

    let app = match built {
        Ok(app) => app,
        Err(err) => {
            // Plugin config errors surface here; print them instead of a bare panic message.
            eprintln!("[jidoka] failed to build desktop application: {err}");
            std::process::exit(1);
        }
    };

    app.run(|app_handle, event| {
        if let RunEvent::Exit = event {
            if let Ok(mut guard) = app_handle.state::<DaemonState>().0.lock() {
                if let Some(child) = guard.take() {
                    let _ = child.kill();
                }
            }
        }
    });
}
