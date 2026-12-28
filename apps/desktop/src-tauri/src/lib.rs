use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State};

struct BridgeState {
    children: Arc<Mutex<HashMap<String, Child>>>,
}

struct RuntimePaths {
    node: PathBuf,
    bridge: PathBuf,
}

fn resolve_runtime(app: &AppHandle) -> Result<RuntimePaths, String> {
    let node_name = if cfg!(windows) { "node.exe" } else { "node" };
    let mut dirs: Vec<PathBuf> = Vec::new();

    if let Ok(dir) = app.path().resource_dir() {
        dirs.push(dir.join("resources"));
        dirs.push(dir);
    }
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    dirs.push(manifest_dir.join("resources"));
    if cfg!(debug_assertions) {
        if let Some(root) = manifest_dir.parent().and_then(|p| p.parent()) {
            dirs.push(root.join("resources"));
        }
    }

    let node = match std::env::var("RACON_DESKTOP_NODE") {
        Ok(value) if !value.trim().is_empty() => PathBuf::from(value),
        _ => dirs
            .iter()
            .map(|dir| dir.join(node_name))
            .find(|path| path.is_file())
            .unwrap_or_else(|| PathBuf::from(node_name)),
    };

    let bridge = match std::env::var("RACON_DESKTOP_BRIDGE") {
        Ok(value) if !value.trim().is_empty() => PathBuf::from(value),
        _ => dirs
            .iter()
            .map(|dir| dir.join("racon_bridge.mjs"))
            .find(|path| path.is_file())
            .ok_or_else(|| {
                "Bundled RACoN runtime bridge was not found. Reinstall the application.".to_string()
            })?,
    };

    Ok(RuntimePaths { node, bridge })
}

fn line_value(line: &str) -> Value {
    match serde_json::from_str::<Value>(line) {
        Ok(value) if value.is_object() => value,
        _ => json!({
            "type": "event",
            "event": "log",
            "message": line
        }),
    }
}

#[tauri::command]
async fn runtime_info(app: AppHandle) -> Value {
    match resolve_runtime(&app) {
        Ok(paths) => json!({
            "ok": true,
            "node": paths.node.to_string_lossy(),
            "bridge": paths.bridge.to_string_lossy(),
            "nodePresent": paths.node.is_file() || paths.node.components().count() == 1,
            "bridgePresent": paths.bridge.is_file()
        }),
        Err(error) => json!({ "ok": false, "error": error }),
    }
}

#[tauri::command]
async fn bridge_run(
    app: AppHandle,
    state: State<'_, BridgeState>,
    call_id: String,
    action: String,
    payload: Value,
) -> Result<Value, String> {
    let paths = resolve_runtime(&app)?;
    let children = state.children.clone();

    tauri::async_runtime::spawn_blocking(move || -> Result<Value, String> {
        let mut command = Command::new(&paths.node);
        command.arg(&paths.bridge).arg(&action);
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .env("NO_COLOR", "1")
            .env("RACON_DESKTOP", "1");

        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000000); // CREATE_NO_WINDOW
        }

        let mut child = command
            .spawn()
            .map_err(|error| format!("Could not start the bundled RACoN runtime: {error}"))?;

        if let Some(mut stdin) = child.stdin.take() {
            let text = serde_json::to_string(&payload).unwrap_or_else(|_| "{}".to_string());
            let _ = stdin.write_all(text.as_bytes());
            // dropping stdin closes the pipe and lets the bridge start
        }

        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "RACoN bridge stdout was unavailable".to_string())?;
        let stderr = child
            .stderr
            .take()
            .ok_or_else(|| "RACoN bridge stderr was unavailable".to_string())?;

        if let Ok(mut guard) = children.lock() {
            guard.insert(call_id.clone(), child);
        }

        let error_app = app.clone();
        let error_call = call_id.clone();
        let stderr_handle = std::thread::spawn(move || {
            let reader = BufReader::new(stderr);
            for line in reader.lines().map_while(Result::ok) {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let _ = error_app.emit(
                    "bridge-event",
                    json!({
                        "call_id": error_call,
                        "line": {
                            "type": "event",
                            "event": "stderr",
                            "message": trimmed.chars().take(4000).collect::<String>()
                        }
                    }),
                );
            }
        });

        let mut final_result: Option<Value> = None;
        let reader = BufReader::new(stdout);
        for line in reader.lines().map_while(Result::ok) {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let parsed = line_value(trimmed);
            if parsed.get("type").and_then(Value::as_str) == Some("result") {
                final_result = Some(parsed);
            } else {
                let _ = app.emit(
                    "bridge-event",
                    json!({ "call_id": call_id, "line": parsed }),
                );
            }
        }

        let _ = stderr_handle.join();

        let child = children.lock().ok().and_then(|mut guard| guard.remove(&call_id));
        let exit_status = match child {
            Some(mut process) => process.wait().ok(),
            None => None,
        };

        if let Some(result) = final_result {
            return Ok(result);
        }
        if exit_status.is_none() {
            return Ok(json!({
                "type": "result",
                "ok": false,
                "error": "Operation cancelled."
            }));
        }
        let suffix = exit_status
            .map(|status| format!(" (exit {status})"))
            .unwrap_or_default();
        Ok(json!({
            "type": "result",
            "ok": false,
            "error": format!("RACoN bridge exited without a result{suffix}")
        }))
    })
    .await
    .map_err(|error| format!("Bridge task failed: {error}"))?
}

#[tauri::command]
fn bridge_cancel(state: State<'_, BridgeState>, call_id: String) -> bool {
    let Ok(mut guard) = state.children.lock() else {
        return false;
    };
    if let Some(child) = guard.get_mut(&call_id) {
        let _ = child.kill();
        return true;
    }
    false
}

#[tauri::command]
fn path_exists(path: String) -> bool {
    !path.trim().is_empty() && Path::new(&path).exists()
}

#[tauri::command]
fn app_info(app: AppHandle) -> Value {
    let package = app.package_info();
    json!({
        "name": package.name,
        "version": package.version.to_string(),
        "platform": std::env::consts::OS,
        "arch": std::env::consts::ARCH
    })
}

#[tauri::command]
fn quit_app(app: AppHandle) {
    app.exit(0);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(BridgeState {
            children: Arc::new(Mutex::new(HashMap::new())),
        })
        .invoke_handler(tauri::generate_handler![
            bridge_run,
            bridge_cancel,
            runtime_info,
            path_exists,
            app_info,
            quit_app
        ])
        .run(tauri::generate_context!())
        .expect("error while running RACoN desktop");
}
