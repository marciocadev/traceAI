use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};

use serde_json::Value;
use tauri::{AppHandle, Emitter, State};

/// Operations the UI may ask the bridge for. Anything else is refused before spawning a process.
const ALLOWED_OPS: [&str; 8] = [
    "export",
    "approve",
    "reject",
    "assign_change",
    "change_content",
    "review",
    "review_node",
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

/// Where the compiled `trace-mcp` lives. Override with TRACE_MCP_DIST (e.g. for packaged builds).
fn trace_dist() -> PathBuf {
    match std::env::var_os("TRACE_MCP_DIST") {
        Some(p) => PathBuf::from(p),
        None => Path::new(env!("CARGO_MANIFEST_DIR")).join("../../trace-mcp/dist"),
    }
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
fn run_bridge(project: PathBuf, request: Value) -> Result<Value, Error> {
    let script = trace_dist().join("cli").join("bridge.js");
    if !script.is_file() {
        return Err(Error::Msg(format!(
            "bridge.js not found in {}. Run `npm run build` in trace-mcp or set TRACE_MCP_DIST.",
            script.display()
        )));
    }
    let payload = serde_json::to_vec(&request)?;
    let node = std::env::var("TRACE_NODE").unwrap_or_else(|_| "node".into());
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
        .map_err(|e| Error::Msg(format!("Could not run `{node}` ({e}). Install Node or set TRACE_NODE.")))?;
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
async fn bridge(state: State<'_, AppState>, request: Value) -> Result<Value, Error> {
    let op = request.get("op").and_then(Value::as_str).unwrap_or_default();
    if !ALLOWED_OPS.contains(&op) {
        return Err(Error::Msg(format!("Operation not allowed: {op:?}")));
    }
    let project = current_project(&state)?;
    tauri::async_runtime::spawn_blocking(move || run_bridge(project, request))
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
    tauri::async_runtime::spawn_blocking(move || -> Result<Option<String>, Error> {
        let request = serde_json::json!({ "op": "report", "args": { "format": ext, "omitContent": omit_content } });
        let res = run_bridge(project, request)?;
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
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .manage(AppState::default())
        .invoke_handler(tauri::generate_handler![get_project, set_project, bridge, export_report])
        .run(tauri::generate_context!())
        .expect("erro ao iniciar o app");
}
