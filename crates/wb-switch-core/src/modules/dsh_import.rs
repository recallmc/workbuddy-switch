//! WorkBuddy → DSH（DeepSeek Harness）导入：把仓库内 `tools/wb-dsh-sync/cli.mjs`
//! 适配成应用命令（桌面端 Tauri 与 webui HTTP server 共用）。
//!
//! 设计约束：
//! - 导入/校验/去重逻辑只有一份，留在 Node CLI（纯 Node 内置模块，无需安装依赖）；
//!   这里只负责定位 Node 与 CLI、以 `--json` 调用、解析输出、补充宿主侧信息。
//! - CLI 的错误以非零退出码 + stderr 返回；`verify` 在报告不通过时也会 `exit 1`，
//!   但 stdout 仍有完整 JSON —— 因此「stdout 能解析出 JSON」优先于退出码。
//! - DSH 运行状态由宿主检测并随 `status()` 返回，前端据此在写入类操作前给出提示；
//!   真正的「DSH 必须退出」硬约束仍在 CLI 内执行（不可绕过）。

use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::OnceLock;

use crate::modules::config;

/// 仓库内 CLI 的相对路径（同时用于 exe 旁资源目录与编译期仓库路径）。
const CLI_REL: &str = "tools/wb-dsh-sync/cli.mjs";
/// 状态目录名（与 CLI 默认 `~/.wb-switch/dsh_import` 对齐）。
const STATE_DIR_NAME: &str = "dsh_import";

/// Windows `CREATE_NO_WINDOW`：避免每次操作闪出控制台窗口。
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// 创建隐藏控制台的子进程命令（Windows 上加 `CREATE_NO_WINDOW`）。
/// 宿主是 GUI 子系统，未加该标志的控制台子进程（node --version / tasklist）
/// 会各自弹出可见的命令行窗口。
fn hidden_command(program: impl AsRef<std::ffi::OsStr>) -> Command {
    #[allow(unused_mut)]
    let mut command = Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    command
}

// ---------------------------------------------------------------------------
// 定位 Node / CLI
// ---------------------------------------------------------------------------

fn cli_candidates() -> Vec<PathBuf> {
    let mut out = Vec::new();
    if let Some(path) = std::env::var_os("WB_DSH_SYNC_CLI") {
        out.push(PathBuf::from(path));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            // Tauri 打包资源目录（若把 tools 作为 resources 随包）与 exe 同级目录。
            out.push(dir.join("resources").join(CLI_REL));
            out.push(dir.join("resources").join("tools").join("wb-dsh-sync").join("cli.mjs"));
            out.push(dir.join(CLI_REL));
            // 开发模式：exe 在 target/debug 或 target/release 下。
            if let Some(parent) = dir.parent().and_then(Path::parent) {
                out.push(parent.join(CLI_REL));
            }
        }
    }
    // 源码构建时已知的仓库根（`crates/wb-switch-core` 的上两级）。
    out.push(
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join(CLI_REL),
    );
    if let Ok(cwd) = std::env::current_dir() {
        out.push(cwd.join(CLI_REL));
    }
    out
}

/// 找到 `tools/wb-dsh-sync/cli.mjs`。
pub fn resolve_cli() -> Result<PathBuf, String> {
    cli_candidates()
        .into_iter()
        .find(|p| p.is_file())
        .ok_or_else(|| {
            format!(
                "未找到 wb-dsh-sync 导入脚本（{CLI_REL}）。可在环境变量 WB_DSH_SYNC_CLI 指定 cli.mjs 路径。"
            )
        })
}

fn node_candidates() -> Vec<PathBuf> {
    let mut out = Vec::new();
    for var in ["WB_DSH_NODE", "CODEBUDDY_NODE_BIN"] {
        if let Some(path) = std::env::var_os(var) {
            out.push(PathBuf::from(path));
        }
    }
    // WorkBuddy 自带 Node（版本目录倒序取最新）；CLI 依赖 node:sqlite 与 zstd，需要 22.15+。
    let versions = config::home_dir()
        .join(".workbuddy")
        .join("binaries")
        .join("node")
        .join("versions");
    if let Ok(entries) = std::fs::read_dir(&versions) {
        let mut dirs: Vec<PathBuf> = entries
            .filter_map(|entry| entry.ok().map(|e| e.path()))
            .filter(|path| path.is_dir())
            .collect();
        dirs.sort();
        dirs.reverse();
        for dir in dirs {
            let exe = dir.join(if cfg!(windows) { "node.exe" } else { "node" });
            if exe.is_file() {
                out.push(exe);
            }
        }
    }
    #[cfg(windows)]
    {
        for root in ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"] {
            if let Some(root) = std::env::var_os(root) {
                out.push(PathBuf::from(&root).join("nodejs").join("node.exe"));
                out.push(
                    PathBuf::from(&root)
                        .join("Programs")
                        .join("nodejs")
                        .join("node.exe"),
                );
            }
        }
    }
    #[cfg(not(windows))]
    {
        out.push(PathBuf::from("/opt/homebrew/bin/node"));
        out.push(PathBuf::from("/usr/local/bin/node"));
    }
    // 最后走 PATH 上的裸 node。
    out.push(PathBuf::from("node"));
    out
}

/// 解析可执行的 Node 路径与版本（需要支持 node:sqlite 与 zstd 的 22.15+）。
/// 结果进程级缓存：探测会启动 `node --version`，不必每次调用 CLI 都重复执行。
fn resolve_node() -> Result<(PathBuf, String), String> {
    static CACHE: OnceLock<Result<(PathBuf, String), String>> = OnceLock::new();
    CACHE.get_or_init(resolve_node_uncached).clone()
}

fn resolve_node_uncached() -> Result<(PathBuf, String), String> {
    let mut rejected = Vec::new();
    for candidate in node_candidates() {
        let output = match hidden_command(&candidate).arg("--version").output() {
            Ok(output) => output,
            Err(_) => continue,
        };
        if !output.status.success() {
            continue;
        }
        let version = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if node_version_supported(&version) {
            return Ok((candidate, version));
        }
        rejected.push(format!("{}（{version}）", candidate.display()));
    }
    if rejected.is_empty() {
        Err("未找到可用的 Node.js（导入脚本需要 Node 22.15+）。".to_string())
    } else {
        Err(format!(
            "找到的 Node.js 版本过低，导入需要 Node 22.15+：{}",
            rejected.join("、")
        ))
    }
}

/// `v22.23.4` 这类版本串是否满足要求（22.15+，或 23+ 新主版本）。
fn node_version_supported(version: &str) -> bool {
    let parsed = version
        .trim()
        .trim_start_matches('v')
        .split('.')
        .filter_map(|part| part.parse::<u32>().ok())
        .collect::<Vec<_>>();
    match (parsed.first(), parsed.get(1)) {
        (Some(major), Some(minor)) => *major > 22 || (*major == 22 && *minor >= 15),
        (Some(major), None) => *major > 22,
        _ => false,
    }
}

// ---------------------------------------------------------------------------
// 调用 CLI
// ---------------------------------------------------------------------------

/// 从 CLI stdout 提取 JSON：CLI 正常只输出一个 JSON 对象，这里容忍前后噪声。
fn parse_json_from_output(stdout: &str) -> Option<Value> {
    let trimmed = stdout.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(value) = serde_json::from_str::<Value>(trimmed) {
        return Some(value);
    }
    let start = trimmed.find('{')?;
    let end = trimmed.rfind('}')?;
    if end <= start {
        return None;
    }
    serde_json::from_str::<Value>(&trimmed[start..=end]).ok()
}

/// 去掉 Node 的 ExperimentalWarning 等噪声行，只保留真正有意义的信息。
fn clean_stderr(stderr: &str) -> String {
    let lines: Vec<&str> = stderr
        .lines()
        .map(str::trim)
        .filter(|line| {
            !line.is_empty()
                && !line.contains("ExperimentalWarning")
                && !line.contains("--trace-warnings")
                && !line.starts_with("(Use `node")
        })
        .collect();
    lines.join("\n")
}

fn truncate_text(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text.to_string();
    }
    let mut out: String = text.chars().take(max_chars).collect();
    out.push('…');
    out
}

/// 以 `--json` 调用 CLI 子命令并解析返回的 JSON。
fn run_cli(args: &[&str]) -> Result<Value, String> {
    let cli = resolve_cli()?;
    let (node, _version) = resolve_node()?;
    let mut command = hidden_command(&node);
    command.arg(&cli).args(args);
    let output = command
        .output()
        .map_err(|error| format!("启动 Node 失败（{}）: {error}", node.display()))?;
    let stdout = String::from_utf8_lossy(&output.stdout).to_string();
    // 优先看 stdout：verify 在不通过时也 exit 1，但 stdout 是完整报告。
    if let Some(value) = parse_json_from_output(&stdout) {
        return Ok(value);
    }
    let stderr = String::from_utf8_lossy(&output.stderr).to_string();
    let detail = clean_stderr(&stderr);
    if detail.is_empty() {
        if output.status.success() {
            Err(format!(
                "wb-dsh-sync 未返回可解析的 JSON：{}",
                truncate_text(&stdout, 300)
            ))
        } else {
            Err(format!(
                "wb-dsh-sync 执行失败（退出码 {}）",
                output.status.code().unwrap_or(-1)
            ))
        }
    } else {
        // CLI 的错误文案以「错误:」开头，直接展示给用户。
        Err(detail.trim_start_matches("错误:").trim().to_string())
    }
}

// ---------------------------------------------------------------------------
// DSH 运行状态与备份记录（前端状态卡片 / 回滚选择用）
// ---------------------------------------------------------------------------

/// DSH 是否正在运行。Windows 用 tasklist（与 CLI 自身的判定一致）；其它平台交由 CLI 约束。
pub fn is_dsh_running() -> bool {
    #[cfg(target_os = "windows")]
    {
        let mut command = hidden_command("tasklist");
        command.args(["/FO", "CSV", "/NH"]);
        if let Ok(output) = command.output() {
            let text = String::from_utf8_lossy(&output.stdout).to_ascii_lowercase();
            return text.contains("\"deepseek harness.exe\"") || text.contains("\"dsh.exe\"");
        }
        false
    }
    #[cfg(not(target_os = "windows"))]
    {
        false
    }
}

/// 概览：CLI `inspect` + 宿主补充的运行状态。
pub fn status() -> Result<Value, String> {
    let mut value = run_cli(&["inspect", "--json"])?;
    if let Some(object) = value.as_object_mut() {
        object.insert("dshRunning".to_string(), json!(is_dsh_running()));
    }
    Ok(value)
}

/// 只读导入计划。
pub fn plan(only: Option<&str>) -> Result<Value, String> {
    let mut args: Vec<String> = vec!["plan".into(), "--json".into()];
    push_only(&mut args, only);
    run_cli_owned(&args)
}

/// 执行导入（`apply=false` 时 CLI 只做同步预演，等同 plan）。
pub fn sync(apply: bool, only: Option<&str>) -> Result<Value, String> {
    let mut args: Vec<String> = vec!["sync".into(), "--json".into()];
    if apply {
        args.push("--apply".into());
    }
    push_only(&mut args, only);
    run_cli_owned(&args)
}

/// 离线校验（DSH 官方 validateSessionLog + 工作区不变量 + 重复检测）。
pub fn verify(all: bool) -> Result<Value, String> {
    let mut args: Vec<String> = vec!["verify".into(), "--json".into()];
    if all {
        args.push("--all".into());
    }
    run_cli_owned(&args)
}

/// 去重：`apply=false` 出预览，`apply=true` 清理（移至备份目录，可恢复）。
pub fn dedupe(apply: bool) -> Result<Value, String> {
    let mut args: Vec<String> = vec!["dedupe".into(), "--json".into()];
    if apply {
        args.push("--apply".into());
    }
    run_cli_owned(&args)
}

/// 清除本工具导入的全部会话/工作区/投影缓存（移至备份目录，可恢复）。
pub fn purge() -> Result<Value, String> {
    run_cli(&["purge", "--json"])
}

/// 按备份回滚某次导入。
pub fn rollback(run: &str) -> Result<Value, String> {
    let run = run.trim();
    if run.is_empty() {
        return Err("缺少回滚目标 runId".to_string());
    }
    // runId 只允许安全字符，避免被当作多余参数传入 CLI。
    if !run
        .chars()
        .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
    {
        return Err("runId 格式无效（仅允许字母、数字、-、_）".to_string());
    }
    run_cli(&["rollback", &format!("--run={run}"), "--json"])
}

// ---------------------------------------------------------------------------
// DSH ↔ WorkBuddy 会话关联（状态 / 建立关联 / 双向同步）
// ---------------------------------------------------------------------------

/// 关联状态：一致性校验（一致 / WorkBuddy 有新内容 / DSH 有新内容 / 分歧 / 缺失 / 未知）。
pub fn links_status(only: Option<&str>) -> Result<Value, String> {
    let mut args: Vec<String> = vec!["link-status".into(), "--json".into()];
    push_only(&mut args, only);
    run_cli_owned(&args)
}

/// 一键同步关联会话；`apply=false` 只返回计划。`direction` 缺省 auto。
pub fn links_sync(apply: bool, only: Option<&str>, direction: Option<&str>) -> Result<Value, String> {
    let mut args: Vec<String> = vec!["link-sync".into(), "--json".into()];
    if apply {
        args.push("--apply".into());
    }
    if let Some(direction) = direction.map(str::trim).filter(|d| !d.is_empty()) {
        if !matches!(direction, "auto" | "to-dsh" | "to-wb") {
            return Err("direction 只支持 auto / to-dsh / to-wb".to_string());
        }
        args.push(format!("--direction={direction}"));
    }
    push_only(&mut args, only);
    run_cli_owned(&args)
}

/// 建立 / 修复关联基线（`apply=false` 只预演）。
pub fn links_apply(apply: bool) -> Result<Value, String> {
    let mut args: Vec<String> = vec!["link".into(), "--json".into()];
    if apply {
        args.push("--apply".into());
    }
    run_cli_owned(&args)
}

/// 本工具产生的备份记录（可供回滚的 sync 运行，新的在前）。
pub fn runs() -> Result<Value, String> {
    let dir = config::store_dir().join(STATE_DIR_NAME).join("backups");
    Ok(list_runs_in(&dir))
}

fn push_only(args: &mut Vec<String>, only: Option<&str>) {
    if let Some(only) = only.map(str::trim).filter(|only| !only.is_empty()) {
        args.push(format!("--only={only}"));
    }
}

fn run_cli_owned(args: &[String]) -> Result<Value, String> {
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    run_cli(&refs)
}

/// 扫描备份目录里带 `backup-manifest.json` 的 sync 运行。
fn list_runs_in(dir: &Path) -> Value {
    let mut runs: Vec<Value> = Vec::new();
    if let Ok(entries) = std::fs::read_dir(dir) {
        for entry in entries.flatten() {
            let run_dir = entry.path();
            if !run_dir.is_dir() {
                continue;
            }
            let manifest_path = run_dir.join("backup-manifest.json");
            let Ok(raw) = std::fs::read_to_string(&manifest_path) else {
                continue;
            };
            let Ok(manifest) = serde_json::from_str::<Value>(&raw) else {
                continue;
            };
            let run_id = manifest
                .get("runId")
                .and_then(Value::as_str)
                .map(str::to_string)
                .or_else(|| {
                    run_dir
                        .file_name()
                        .map(|name| name.to_string_lossy().to_string())
                });
            let Some(run_id) = run_id else { continue };
            let created_at = manifest
                .get("createdAt")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let created_dirs = manifest
                .get("createdDirs")
                .and_then(Value::as_array)
                .map(Vec::len)
                .unwrap_or(0);
            let appended = manifest
                .get("appended")
                .and_then(Value::as_array)
                .map(Vec::len)
                .unwrap_or(0);
            runs.push(json!({
                "runId": run_id,
                "createdAt": created_at,
                "createdDirs": created_dirs,
                "appended": appended,
                "kind": "sync",
            }));
        }
    }
    // runId 形如 20261215-162940，字典序即时间顺序；新记录在前。
    runs.sort_by(|left, right| {
        let left = left.get("runId").and_then(Value::as_str).unwrap_or("");
        let right = right.get("runId").and_then(Value::as_str).unwrap_or("");
        right.cmp(left)
    });
    json!({ "runs": runs })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_json_plain_and_wrapped() {
        let plain = r#"{"ok":true,"n":1}"#;
        assert_eq!(parse_json_from_output(plain).unwrap()["n"], 1);
        let wrapped = "some preamble\n{\"a\": [1,2]}\ntrailing\n";
        assert_eq!(parse_json_from_output(wrapped).unwrap()["a"][1], 2);
        assert!(parse_json_from_output("").is_none());
        assert!(parse_json_from_output("no json").is_none());
    }

    #[test]
    fn clean_stderr_drops_node_warnings() {
        let raw = "(node:123) ExperimentalWarning: SQLite is an experimental feature\n\
                   (Use `node --trace-warnings ...` to show where the warning was created)\n\
                   错误: DSH 正在运行，先完全退出";
        let cleaned = clean_stderr(raw);
        assert!(!cleaned.contains("ExperimentalWarning"));
        assert!(!cleaned.contains("trace-warnings"));
        assert!(cleaned.contains("DSH 正在运行"));
    }

    #[test]
    fn node_version_gate_accepts_22_15_and_above() {
        assert!(node_version_supported("v22.23.4"));
        assert!(node_version_supported("22.15.0"));
        assert!(node_version_supported("v23.1.0"));
        assert!(!node_version_supported("v22.14.9"));
        assert!(!node_version_supported("v20.18.0"));
        assert!(!node_version_supported("not-a-version"));
    }

    #[test]
    fn rollback_rejects_empty_or_unsafe_run_id() {
        assert!(rollback("").is_err());
        assert!(rollback("   ").is_err());
        assert!(rollback("20261215-162940 --all").is_err());
    }

    #[test]
    fn cli_candidates_include_repo_path() {
        let expected = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join(CLI_REL);
        assert!(cli_candidates().iter().any(|p| p == &expected));
    }

    #[test]
    fn runs_lists_only_manifests_newest_first() {
        let dir = std::env::temp_dir().join(format!("wb-dsh-runs-{}", uuid::Uuid::new_v4()));
        let run_a = dir.join("20261215-100000");
        let run_b = dir.join("20261215-120000");
        let run_c = dir.join("20261215-130000");
        std::fs::create_dir_all(&run_a).unwrap();
        std::fs::create_dir_all(&run_b).unwrap();
        std::fs::create_dir_all(&run_c).unwrap();
        std::fs::write(
            run_a.join("backup-manifest.json"),
            r#"{"runId":"20261215-100000","createdAt":"2026-12-15T02:00:00Z","createdDirs":["a"],"appended":[{"x":1}]}"#,
        )
        .unwrap();
        std::fs::write(
            run_b.join("backup-manifest.json"),
            r#"{"runId":"20261215-120000","createdAt":"2026-12-15T04:00:00Z","createdDirs":[],"appended":[]}"#,
        )
        .unwrap();
        // 没有清单的目录（非 sync 备份）不应出现
        std::fs::write(run_c.join("dedupe-manifest.json"), "{}").unwrap();
        let value = list_runs_in(&dir);
        let runs = value["runs"].as_array().unwrap();
        assert_eq!(runs.len(), 2);
        assert_eq!(runs[0]["runId"], "20261215-120000");
        assert_eq!(runs[1]["runId"], "20261215-100000");
        assert_eq!(runs[1]["createdDirs"], 1);
        assert_eq!(runs[1]["appended"], 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 真实环境冒烟（手工运行）：`cargo test -p wb-switch-core dsh_import -- --ignored --nocapture`
    /// 需要本机有 Node 22.15+、WorkBuddy 数据与 DSH 数据；不参与常规测试。
    #[test]
    #[ignore]
    fn live_smoke_status_and_plan() {
        let status = status().expect("status 应可读取");
        assert!(status.get("wb").is_some());
        assert!(status.get("dsh").is_some());
        let plan = plan(None).expect("plan 应可生成");
        assert!(plan.get("totals").is_some());
        assert!(plan.get("actions").is_some());
        let links = links_status(None).expect("link-status 应可读取");
        assert!(links.get("totals").is_some());
        assert!(links.get("links").is_some());
        let preview = links_sync(false, None, None).expect("link-sync 预演应可生成");
        assert_eq!(preview["applied"], false);
    }
}
