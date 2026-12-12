use std::path::PathBuf;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Mutex,
};
use tauri::{
    image::Image,
    menu::{Menu, MenuItem},
    tray::TrayIconBuilder,
    AppHandle, Emitter, Manager, RunEvent, State, Url,
};
use tauri_plugin_shell::{
    process::{CommandChild, CommandEvent},
    ShellExt,
};

struct DaemonState(Mutex<Option<CommandChild>>);

// macOS menu bar icons are template images (alpha only) so they follow light/dark mode and highlight.
#[cfg(target_os = "macos")]
const TRAY_ICON: &[u8] = include_bytes!("../icons/tray-template.png");
#[cfg(not(target_os = "macos"))]
const TRAY_ICON: &[u8] = include_bytes!("../icons/tray.png");

/// The dedicated tray icon, else the window icon so the tray still appears.
fn tray_icon(app: &tauri::App) -> Option<Image<'static>> {
    match Image::from_bytes(TRAY_ICON) {
        Ok(icon) => Some(icon),
        Err(err) => {
            eprintln!("[nakhoda] cannot decode the tray icon, using the app icon: {err}");
            app.default_window_icon().cloned().map(Image::to_owned)
        }
    }
}

/// Whether the updater plugin loaded; the web UI only checks for updates when it did.
struct UpdaterEnabled(AtomicBool);

// Must match UPDATE_CHECK_EVENT in packages/web/src/updater.ts.
const UPDATE_CHECK_EVENT: &str = "nakhoda://check-for-updates";
// Must match OPEN_SETTINGS_EVENT in packages/web/src/updater.ts.
const OPEN_SETTINGS_EVENT: &str = "nakhoda://open-settings";

// App-menu ids differ from the tray's, so a click is never handled by both menu handlers.
#[cfg(target_os = "macos")]
const APP_MENU_CHECK_UPDATES: &str = "app_check_updates";
#[cfg(target_os = "macos")]
const APP_MENU_SETTINGS: &str = "app_settings";

fn focus_main_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        if let Err(err) = win.show().and_then(|()| win.set_focus()) {
            eprintln!("[nakhoda] failed to focus the main window: {err}");
        }
    }
}

/// Shows the window and asks the web UI to act; it owns the update and settings flows, so every entry point shares one.
fn send_to_web_ui(app: &AppHandle, event: &str) {
    focus_main_window(app);
    if let Err(err) = app.emit(event, ()) {
        eprintln!("[nakhoda] failed to send {event} to the web UI: {err}");
    }
}

/// Adds Check for Updates… and Settings… (⌘,) to the macOS app menu, right after About.
#[cfg(target_os = "macos")]
fn install_app_menu(app: &tauri::App, updates_enabled: bool) -> tauri::Result<()> {
    use tauri::menu::{MenuItemKind, PredefinedMenuItem};

    let menu = Menu::default(app.handle())?;
    let items = menu.items()?;
    let Some(MenuItemKind::Submenu(app_menu)) = items.first() else {
        eprintln!("[nakhoda] default menu has no app submenu; update and settings items not added");
        return Ok(());
    };
    let update = MenuItem::with_id(app, APP_MENU_CHECK_UPDATES, "Check for Updates…", updates_enabled, None::<&str>)?;
    let settings = MenuItem::with_id(app, APP_MENU_SETTINGS, "Settings…", true, Some("CmdOrCtrl+,"))?;
    app_menu.insert(&PredefinedMenuItem::separator(app)?, 1)?;
    app_menu.insert(&update, 2)?;
    app_menu.insert(&settings, 3)?;
    app.set_menu(menu)?;
    app.on_menu_event(|app, event| match event.id().as_ref() {
        APP_MENU_CHECK_UPDATES => send_to_web_ui(app, UPDATE_CHECK_EVENT),
        APP_MENU_SETTINGS => send_to_web_ui(app, OPEN_SETTINGS_EVENT),
        _ => {}
    });
    Ok(())
}

fn kill_daemon(state: &DaemonState) {
    match state.0.lock() {
        Ok(mut guard) => {
            if let Some(child) = guard.take() {
                if let Err(err) = child.kill() {
                    eprintln!("[nakhoda] failed to stop nakhoda-daemon: {err}");
                }
            }
        }
        Err(err) => eprintln!("[nakhoda] daemon state lock poisoned; cannot stop nakhoda-daemon: {err}"),
    }
}

#[tauri::command]
fn updater_enabled(state: State<'_, UpdaterEnabled>) -> bool {
    state.0.load(Ordering::Relaxed)
}

/// Called after an update is installed and before relaunch, so the new version can bind the daemon port.
/// tmux sessions outlive the daemon, so running agents keep going.
#[tauri::command]
fn stop_daemon(state: State<'_, DaemonState>) {
    kill_daemon(&state);
}

// Must match the line the daemon prints on start (packages/daemon/src/index.ts).
const LOGIN_URL_PREFIX: &str = "NAKHODA_LOGIN_URL=";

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
            eprintln!("[nakhoda] daemon printed an unparseable login URL: {err}");
            return;
        }
    };
    let Some(token) = token else {
        eprintln!("[nakhoda] daemon login URL has no token parameter");
        return;
    };
    let Some(window) = app.get_webview_window("main") else {
        eprintln!("[nakhoda] main window not found; cannot pass the API token");
        return;
    };
    match window.url() {
        Ok(mut url) => {
            url.query_pairs_mut().clear().append_pair("token", &token);
            if let Err(err) = window.navigate(url) {
                eprintln!("[nakhoda] failed to reload main window with token: {err}");
            }
        }
        Err(err) => eprintln!("[nakhoda] cannot read main window URL: {err}"),
    }
}

// Must match CLI_PATH_ENV in packages/daemon/src/cliBin.ts.
const CLI_PATH_ENV: &str = "NAKHODA_CLI_PATH";

/// Bundled sidecars sit next to the app executable with the target triple stripped.
fn bundled_cli_path() -> Option<PathBuf> {
    let exe = match std::env::current_exe() {
        Ok(exe) => exe,
        Err(err) => {
            eprintln!("[nakhoda] cannot locate the app executable: {err}");
            return None;
        }
    };
    let cli = exe.parent()?.join("nakhoda-cli");
    if cli.is_file() {
        Some(cli)
    } else {
        eprintln!("[nakhoda] bundled nakhoda-cli not found at {}", cli.display());
        None
    }
}

fn spawn_daemon(app: &tauri::App) {
    let mut sidecar = match app.shell().sidecar("nakhoda-daemon") {
        Ok(cmd) => cmd,
        Err(err) => {
            eprintln!("[nakhoda] cannot resolve nakhoda-daemon sidecar: {err}");
            return;
        }
    };
    // Lets Claude hooks and agents run `nakhoda` on installs that have no CLI on PATH.
    if let Some(cli) = bundled_cli_path() {
        sidecar = sidecar.env(CLI_PATH_ENV, cli);
    }
    let (mut rx, child) = match sidecar.args(["--port", "3210"]).spawn() {
        Ok(pair) => pair,
        Err(err) => {
            eprintln!("[nakhoda] failed to spawn nakhoda-daemon sidecar: {err}");
            return;
        }
    };
    match app.state::<DaemonState>().0.lock() {
        Ok(mut guard) => *guard = Some(child),
        Err(err) => eprintln!("[nakhoda] daemon state lock poisoned; sidecar will not be killed on exit: {err}"),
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
                    eprintln!("[nakhoda-daemon] {}", String::from_utf8_lossy(&line).trim_end());
                }
                CommandEvent::Error(err) => eprintln!("[nakhoda-daemon] error: {err}"),
                CommandEvent::Terminated(payload) => {
                    eprintln!(
                        "[nakhoda-daemon] terminated (code {:?}, signal {:?})",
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
        .manage(UpdaterEnabled(AtomicBool::new(false)))
        .invoke_handler(tauri::generate_handler![updater_enabled, stop_daemon])
        .setup(|app| {
            #[cfg(desktop)]
            {
                if updater_pubkey_configured(app) {
                    match app
                        .handle()
                        .plugin(tauri_plugin_updater::Builder::new().build())
                    {
                        Ok(()) => app.state::<UpdaterEnabled>().0.store(true, Ordering::Relaxed),
                        Err(err) => eprintln!("[nakhoda] updater plugin failed to initialise: {err}"),
                    }
                } else {
                    eprintln!("[nakhoda] updater disabled: plugins.updater.pubkey is empty");
                }
            }

            spawn_daemon(app);

            let updates_enabled = app.state::<UpdaterEnabled>().0.load(Ordering::Relaxed);
            #[cfg(target_os = "macos")]
            if let Err(err) = install_app_menu(app, updates_enabled) {
                eprintln!("[nakhoda] failed to install the app menu: {err}");
            }

            // Native system tray (Show / Settings / Check for Updates / Quit)
            let show_i = MenuItem::with_id(app, "show", "Open Nakhoda", true, None::<&str>)?;
            let settings_i = MenuItem::with_id(app, "settings", "Settings…", true, None::<&str>)?;
            let update_i = MenuItem::with_id(app, "check_updates", "Check for Updates…", updates_enabled, None::<&str>)?;
            let quit_i = MenuItem::with_id(app, "quit", "Quit Nakhoda", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_i, &settings_i, &update_i, &quit_i])?;

            if let Some(icon) = tray_icon(app) {
                let builder = if cfg!(target_os = "macos") {
                    TrayIconBuilder::new().icon_templated(icon)
                } else {
                    TrayIconBuilder::new().icon(icon)
                };
                let tray = builder
                    .menu(&menu)
                    .tooltip("Nakhoda — AI Agent Harness")
                    .on_menu_event(|app, event| match event.id.as_ref() {
                        "show" => focus_main_window(app),
                        "settings" => send_to_web_ui(app, OPEN_SETTINGS_EVENT),
                        "check_updates" => send_to_web_ui(app, UPDATE_CHECK_EVENT),
                        "quit" => {
                            app.exit(0);
                        }
                        _ => {}
                    })
                    .build(app);
                if let Err(err) = tray {
                    eprintln!("[nakhoda] failed to create the tray icon: {err}");
                }
            }

            Ok(())
        })
        .build(tauri::generate_context!());

    let app = match built {
        Ok(app) => app,
        Err(err) => {
            // Plugin config errors surface here; print them instead of a bare panic message.
            eprintln!("[nakhoda] failed to build desktop application: {err}");
            std::process::exit(1);
        }
    };

    app.run(|app_handle, event| {
        if let RunEvent::Exit = event {
            kill_daemon(&app_handle.state::<DaemonState>());
        }
    });
}
