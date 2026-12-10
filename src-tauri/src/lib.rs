use std::sync::Mutex;
use tauri::{
    menu::{Menu, MenuItem},
    tray::TrayIconBuilder,
    Manager, RunEvent,
};
use tauri_plugin_shell::{process::CommandChild, ShellExt};

struct DaemonState(Mutex<Option<CommandChild>>);

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(DaemonState(Mutex::new(None)))
        .setup(|app| {
            // Spawn bundled jidoka-daemon sidecar on localhost:3210
            if let Ok(sidecar) = app.shell().sidecar("jidoka-daemon") {
                if let Ok((_rx, child)) = sidecar.args(["--port", "3210"]).spawn() {
                    if let Ok(mut guard) = app.state::<DaemonState>().0.lock() {
                        *guard = Some(child);
                    }
                }
            }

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
        .build(tauri::generate_context!())
        .expect("error while building Jidoka desktop application");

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
