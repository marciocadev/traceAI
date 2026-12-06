//! Runs Claude Code headless from the app, so the user can type prompts in Trace instead of a terminal.
//!
//! `claude -p --output-format stream-json` in the project folder, the prompt on stdin (never in argv), each JSON
//! line of output forwarded to the page as a `claude-event`. Edits are accepted without a prompt
//! (`acceptEdits`) because Trace's own gate already demands an approved requirement for every edit; anything else
//! that needs permission (shell commands, fetches...) is asked through the trace MCP server's
//! `permission_prompt` tool, which shows the question in the app and waits for the answer.

use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};

/// The running Claude process, if any (one at a time: a second prompt waits for the first).
#[derive(Default, Clone)]
pub struct ClaudeRun(pub Arc<Mutex<Option<Child>>>);

/// The trace MCP server's permission tool as Claude Code names it: the project's own `.mcp.json` (set up by
/// `trace init`) makes it `mcp__trace__…`; the plugin makes it `mcp__plugin_trace_trace__…`.
pub fn permission_tool(project: &Path) -> &'static str {
    let own = std::fs::read_to_string(project.join(".mcp.json"))
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .is_some_and(|v| v.pointer("/mcpServers/trace").is_some());
    if own { "mcp__trace__permission_prompt" } else { "mcp__plugin_trace_trace__permission_prompt" }
}

/// A session id from the page is only ever passed to `--resume`; accept nothing but a UUID.
pub fn valid_session_id(s: &str) -> bool {
    s.len() == 36
        && s.chars().enumerate().all(|(i, c)| if [8, 13, 18, 23].contains(&i) { c == '-' } else { c.is_ascii_hexdigit() })
}

pub fn claude_args(tool: &str, resume: Option<&str>) -> Vec<String> {
    // trace's own tools run without a question (`mcp__<server>` allows the whole server); none can approve anything.
    let server = tool.trim_end_matches("__permission_prompt");
    let mut a: Vec<String> =
        ["-p", "--output-format", "stream-json", "--verbose", "--permission-mode", "acceptEdits", "--permission-prompt-tool", tool, "--allowedTools", server]
            .iter()
            .map(|s| s.to_string())
            .collect();
    if let Some(id) = resume {
        a.push("--resume".into());
        a.push(id.into());
    }
    a
}

/// How to start `claude` for this project. A login shell finds it where the user installed it (a GUI app does
/// not inherit the terminal's PATH, notably on macOS); a WSL project runs it inside that distro.
fn command(project: &Path, args: &[String]) -> Command {
    if let Some(exe) = std::env::var_os("TRACE_CLAUDE") {
        let mut c = Command::new(exe);
        c.args(args).current_dir(project);
        return c;
    }
    const RUN: &str = r#"exec claude "$@""#;
    if cfg!(windows) {
        if let Some(wsl) = crate::wsl_location(&project.display().to_string()) {
            let mut c = Command::new("wsl.exe");
            c.args(["-d", &wsl.distro, "--cd", &wsl.path, "--exec", "bash", "-lc", RUN, "claude"]).args(args);
            return c;
        }
        let mut c = Command::new("claude");
        c.args(args).current_dir(project);
        return c;
    }
    let shell = std::env::var("SHELL").ok().filter(|s| !s.is_empty()).unwrap_or_else(|| "/bin/bash".into());
    let mut c = Command::new(shell);
    c.args(["-lc", RUN, "claude"]).args(args).current_dir(project);
    c
}

pub fn start(app: AppHandle, run: ClaudeRun, project: PathBuf, prompt: String, resume: Option<String>) -> Result<(), String> {
    if prompt.trim().is_empty() {
        return Err("Write a prompt first".into());
    }
    if let Some(id) = &resume {
        if !valid_session_id(id) {
            return Err("Invalid session id".into());
        }
    }
    let mut slot = run.0.lock().unwrap();
    if let Some(child) = slot.as_mut() {
        if matches!(child.try_wait(), Ok(None)) {
            return Err("Claude is still working on the previous prompt".into());
        }
    }
    let args = claude_args(permission_tool(&project), resume.as_deref());
    let mut cmd = command(&project, &args);
    cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Could not start Claude Code ({e}). Is `claude` installed for this project's environment?"))?;
    let mut stdin = child.stdin.take().expect("piped stdin");
    let stdout = child.stdout.take().expect("piped stdout");
    let mut stderr = child.stderr.take().expect("piped stderr");
    *slot = Some(child);
    drop(slot);

    std::thread::spawn(move || {
        let _ = stdin.write_all(prompt.as_bytes());
    }); // dropping stdin closes it: claude -p reads the prompt to EOF
    let err_tail = Arc::new(Mutex::new(String::new()));
    let err_sink = err_tail.clone();
    std::thread::spawn(move || {
        let mut s = String::new();
        let _ = stderr.read_to_string(&mut s);
        *err_sink.lock().unwrap() = s.chars().rev().take(2000).collect::<Vec<_>>().into_iter().rev().collect();
    });
    std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            if let Ok(v) = serde_json::from_str::<Value>(&line) {
                let _ = app.emit("claude-event", v);
            }
        }
        let code = run.0.lock().unwrap().take().and_then(|mut c| c.wait().ok()).and_then(|s| s.code());
        std::thread::sleep(std::time::Duration::from_millis(100)); // let stderr finish
        let stderr = err_tail.lock().unwrap().clone();
        let _ = app.emit("claude-exit", json!({ "code": code, "stderr": stderr }));
    });
    Ok(())
}

pub fn cancel(run: &ClaudeRun) -> bool {
    match run.0.lock().unwrap().as_mut() {
        Some(child) => child.kill().is_ok(),
        None => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_uuids_reach_resume() {
        assert!(valid_session_id("1330e740-2fa0-4c5f-bee9-4a47f01d6859"));
        assert!(!valid_session_id("--dangerously-skip-permissions"));
        assert!(!valid_session_id("1330e740-2fa0-4c5f-bee9-4a47f01d685"));
        assert!(!valid_session_id("1330e740x2fa0-4c5f-bee9-4a47f01d6859"));
    }

    #[test]
    fn headless_json_with_edits_accepted_and_questions_routed_to_trace() {
        let a = claude_args("mcp__trace__permission_prompt", Some("1330e740-2fa0-4c5f-bee9-4a47f01d6859"));
        assert_eq!(a[..4], ["-p", "--output-format", "stream-json", "--verbose"]);
        assert!(a.windows(2).any(|w| w == ["--permission-mode", "acceptEdits"]));
        assert!(a.windows(2).any(|w| w == ["--permission-prompt-tool", "mcp__trace__permission_prompt"]));
        assert!(a.windows(2).any(|w| w == ["--allowedTools", "mcp__trace"]));
        assert!(claude_args("mcp__plugin_trace_trace__permission_prompt", None).contains(&"mcp__plugin_trace_trace".to_string()));
        assert_eq!(a[a.len() - 2..], ["--resume", "1330e740-2fa0-4c5f-bee9-4a47f01d6859"]);
        assert!(!claude_args("x", None).contains(&"--resume".to_string()));
    }

    #[test]
    fn picks_the_tool_name_from_how_trace_is_wired() {
        let d = std::env::temp_dir().join(format!("trace-perm-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        assert_eq!(permission_tool(&d), "mcp__plugin_trace_trace__permission_prompt");
        std::fs::write(d.join(".mcp.json"), r#"{"mcpServers":{"trace":{"command":"node"}}}"#).unwrap();
        assert_eq!(permission_tool(&d), "mcp__trace__permission_prompt");
        std::fs::remove_dir_all(&d).unwrap();
    }
}
