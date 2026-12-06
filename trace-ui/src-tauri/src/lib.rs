use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};

use serde_json::Value;
use tauri::{AppHandle, Emitter, State};

/// Operations the UI may ask the bridge for. Anything else is refused before spawning a process.
const ALLOWED_OPS: [&str; 9] = [
    "export",
    "approve",
    "reject",
    "assign_change",
    "change_content",
    "review",
    "review_node",
    "link",
    "criterion",
];

#[derive(Debug, thiserror::Error)]
enum Error {
    #[error("{0}")]
    Msg(String),
    #[error(transparent)]
    Io(#[from] std::io::Error),
    #[error(transparent)]
    Json(#[from] serde_json::Error),
}

// Errors must be serializable to reach the frontend.
impl serde::Serialize for Error {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(&self.to_string())
    }
}

#[derive(Default)]
struct AppState {
    project: Mutex<Option<PathBuf>>,
    /// Bumped on every project switch so stale watcher threads stop themselves.
    watcher_gen: Arc<AtomicU64>,
}

/// Where the bridge script and the Node runtime come from.
/// Packaged app: the bundled `bridge.mjs` resource and the `trace-node` sidecar next to the executable, so Node
/// need not be installed. Development (or a missing bundle): `TRACE_MCP_DIST` / the sibling `trace-mcp/dist`
/// and `node` from the PATH. `TRACE_NODE` always wins for the runtime.
struct Runtime {
    node: PathBuf,
    script: PathBuf,
}

fn runtime(app: &AppHandle) -> Runtime {
    use tauri::Manager;
    let sidecar = std::env::current_exe().ok().and_then(|exe| {
        let p = exe.parent()?.join(if cfg!(windows) { "trace-node.exe" } else { "trace-node" });
        p.is_file().then_some(p)
    });
    let node = match std::env::var_os("TRACE_NODE") {
        Some(n) => PathBuf::from(n),
        None => sidecar.unwrap_or_else(|| PathBuf::from("node")),
    };
    let bundled = app.path().resource_dir().ok().map(|d| d.join("bridge.mjs")).filter(|p| p.is_file());
    let script = match (std::env::var_os("TRACE_MCP_DIST"), bundled) {
        (Some(d), _) => PathBuf::from(d).join("cli").join("bridge.js"),
        (None, Some(b)) => b,
        (None, None) => Path::new(env!("CARGO_MANIFEST_DIR")).join("../../trace-mcp/dist/cli/bridge.js"),
    };
    Runtime { node, script }
}

fn db_path(project: &Path) -> PathBuf {
    project.join(".trace").join("graph.db")
}

#[tauri::command]
fn get_project(state: State<'_, AppState>) -> Option<String> {
    state.project.lock().unwrap().as_ref().map(|p| p.display().to_string())
}

#[tauri::command]
fn set_project(app: AppHandle, state: State<'_, AppState>, dir: String) -> Result<String, Error> {
    let dir = PathBuf::from(&dir)
        .canonicalize()
        .map_err(|e| Error::Msg(format!("Invalid folder: {e}")))?;
    if !db_path(&dir).is_file() {
        return Err(Error::Msg(format!(
            "No trace database in {}. Run `trace init` in the project and start a Claude Code session.",
            dir.display()
        )));
    }
    *state.project.lock().unwrap() = Some(dir.clone());
    start_watcher(app, dir.clone(), state.watcher_gen.clone());
    Ok(dir.display().to_string())
}

/// Polls the SQLite files (db + WAL) and tells the frontend when they change.
fn start_watcher(app: AppHandle, project: PathBuf, gen: Arc<AtomicU64>) {
    let my_gen = gen.fetch_add(1, Ordering::SeqCst) + 1;
    std::thread::spawn(move || {
        let stamp = |name: &str| -> Option<(SystemTime, u64)> {
            let m = std::fs::metadata(project.join(".trace").join(name)).ok()?;
            Some((m.modified().ok()?, m.len()))
        };
        let mut last = (stamp("graph.db"), stamp("graph.db-wal"));
        while gen.load(Ordering::SeqCst) == my_gen {
            std::thread::sleep(Duration::from_millis(600));
            let now = (stamp("graph.db"), stamp("graph.db-wal"));
            if now != last {
                last = now;
                let _ = app.emit("trace-changed", ());
            }
        }
    });
}

/// Spawns the Node bridge for `project`, sends `request` on stdin and returns its JSON answer.
fn run_bridge(rt: Runtime, project: PathBuf, request: Value) -> Result<Value, Error> {
    let Runtime { node, script } = rt;
    if !script.is_file() {
        return Err(Error::Msg(format!(
            "bridge.js not found in {}. Run `npm run build` in trace-mcp or set TRACE_MCP_DIST.",
            script.display()
        )));
    }
    let payload = serde_json::to_vec(&request)?;
    let mut cmd = Command::new(&node);
    cmd.arg(&script)
        .current_dir(&project)
        .env("TRACE_PROJECT_DIR", &project)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let mut child = cmd
        .spawn()
        .map_err(|e| Error::Msg(format!("Could not run `{}` ({e}). Install Node or set TRACE_NODE.", node.display())))?;
    child.stdin.take().expect("piped stdin").write_all(&payload)?;
    let out = child.wait_with_output()?;
    if out.stdout.is_empty() {
        return Err(Error::Msg(format!(
            "no response from bridge: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        )));
    }
    Ok(serde_json::from_slice(&out.stdout)?)
}

fn current_project(state: &State<'_, AppState>) -> Result<PathBuf, Error> {
    state
        .project
        .lock()
        .unwrap()
        .clone()
        .ok_or_else(|| Error::Msg("No project selected".into()))
}

/// Runs one request through the Node bridge (the same TraceRepo code the MCP server and CLI use).
/// The request travels on stdin as JSON: nothing from the UI ever reaches a shell or argv.
#[tauri::command]
async fn bridge(app: AppHandle, state: State<'_, AppState>, request: Value) -> Result<Value, Error> {
    let op = request.get("op").and_then(Value::as_str).unwrap_or_default();
    if !ALLOWED_OPS.contains(&op) {
        return Err(Error::Msg(format!("Operation not allowed: {op:?}")));
    }
    let project = current_project(&state)?;
    let rt = runtime(&app);
    tauri::async_runtime::spawn_blocking(move || run_bridge(rt, project, request))
        .await
        .map_err(|e| Error::Msg(e.to_string()))?
}

/// Renders the graph as Markdown or self-contained HTML and saves it where the USER chooses.
/// The save dialog is opened here, not by the page, so the page can never pick a path to write to.
/// Returns the saved path, or None when the dialog was cancelled.
#[tauri::command]
async fn export_report(
    app: AppHandle,
    state: State<'_, AppState>,
    format: String,
    omit_content: bool,
) -> Result<Option<String>, Error> {
    let (ext, label) = match format.as_str() {
        "md" => ("md", "Markdown"),
        "html" => ("html", "HTML"),
        other => return Err(Error::Msg(format!("Unknown format: {other:?}"))),
    };
    let project = current_project(&state)?;
    let name = project
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "trace".into());
    let rt = runtime(&app);
    tauri::async_runtime::spawn_blocking(move || -> Result<Option<String>, Error> {
        let request = serde_json::json!({ "op": "report", "args": { "format": ext, "omitContent": omit_content } });
        let res = run_bridge(rt, project, request)?;
        if res.get("ok").and_then(Value::as_bool) != Some(true) {
            let msg = res.pointer("/error/message").and_then(Value::as_str).unwrap_or("export failed");
            return Err(Error::Msg(msg.to_string()));
        }
        let text = res.get("text").and_then(Value::as_str).unwrap_or_default();
        use tauri_plugin_dialog::DialogExt;
        let Some(chosen) = app
            .dialog()
            .file()
            .set_title("Save the Trace report")
            .set_file_name(format!("{name}-trace.{ext}"))
            .add_filter(label, &[ext])
            .blocking_save_file()
        else {
            return Ok(None);
        };
        let path = chosen.into_path().map_err(|e| Error::Msg(format!("Invalid path: {e}")))?;
        std::fs::write(&path, text)?;
        Ok(Some(path.display().to_string()))
    })
    .await
    .map_err(|e| Error::Msg(e.to_string()))?
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
/// Linux: GTK draws the window's title bar itself and takes its buttons from the desktop's
/// `gtk-decoration-layout`, which on GNOME (and WSLg) is usually `appmenu:close`: close only, no minimize or
/// maximize. Returns that layout with both added next to close, or None when it already has them.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn with_min_max(layout: &str) -> Option<String> {
    let (left, right) = layout.split_once(':').unwrap_or(("", layout));
    let items = |side: &str| -> Vec<String> {
        side.split(',').map(|b| b.trim().to_string()).filter(|b| !b.is_empty()).collect()
    };
    let (left, mut right) = (items(left), items(right));
    let has = |b: &str| left.iter().chain(right.iter()).any(|x| x == b);
    let missing: Vec<&str> = ["minimize", "maximize"].into_iter().filter(|b| !has(b)).collect();
    if missing.is_empty() {
        return None;
    }
    if left.iter().any(|b| b == "close") {
        // buttons on the left (macOS-like setups): keep them together there
        let mut l = left.clone();
        let at = l.iter().position(|b| b == "close").unwrap();
        for (i, b) in missing.iter().enumerate() {
            l.insert(at + 1 + i, b.to_string());
        }
        return Some(format!("{}:{}", l.join(","), right.join(",")));
    }
    right.retain(|b| b != "close");
    right.extend(missing.iter().map(|b| b.to_string()));
    right.push("close".into());
    Some(format!("{}:{}", left.join(","), right.join(",")))
}

pub fn run() {
    tauri::Builder::default()
        .setup(|_app| {
            #[cfg(target_os = "linux")]
            {
                use gtk::prelude::*;
                if let Some(settings) = gtk::Settings::default() {
                    let current = settings.gtk_decoration_layout().map(|s| s.to_string()).unwrap_or_default();
                    if let Some(layout) = with_min_max(&current) {
                        settings.set_gtk_decoration_layout(Some(&layout));
                    }
                }
            }
            Ok(())
        })
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .manage(AppState::default())
        .invoke_handler(tauri::generate_handler![get_project, set_project, bridge, export_report])
        .run(tauri::generate_context!())
        .expect("erro ao iniciar o app");
}

#[cfg(test)]
mod title_bar_tests {
    use super::with_min_max;

    #[test]
    fn adds_minimize_and_maximize_next_to_close() {
        assert_eq!(with_min_max("appmenu:close").as_deref(), Some("appmenu:minimize,maximize,close"));
        assert_eq!(with_min_max(":close").as_deref(), Some(":minimize,maximize,close"));
        assert_eq!(with_min_max("").as_deref(), Some(":minimize,maximize,close"));
        assert_eq!(with_min_max("menu:maximize,close").as_deref(), Some("menu:maximize,minimize,close"));
    }

    #[test]
    fn keeps_buttons_on_the_left_when_close_is_there() {
        assert_eq!(with_min_max("close:appmenu").as_deref(), Some("close,minimize,maximize:appmenu"));
    }

    #[test]
    fn leaves_a_layout_that_already_has_them() {
        assert_eq!(with_min_max("appmenu:minimize,maximize,close"), None);
        assert_eq!(with_min_max("close,minimize,maximize:"), None);
    }
}
