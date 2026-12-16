//! 启动期可观测与自愈：启动日志 + 实例心跳 + 僵尸实例接管。
//!
//! 背景：Windows 的「开机自启」依赖 `HKCU\...\Run` 项拉起进程。若登录时系统里
//! 已经有残留实例（休眠 / 快速启动恢复回来的旧进程），新进程会被单实例插件在
//! 初始化阶段 `exit(0)` 静默弹掉；而 `--hidden` 的第二实例又不会唤醒旧实例
//! （见 `tray::should_activate_on_second_launch`），用户看到的现象就是「自启没生效」。
//!
//! 这里做两件事：
//!
//! 1. **启动日志**：每次启动、判定、退出都往 `~/.wb-switch/startup.log` 追加一行，
//!    事后不用再靠事件日志反推「到底有没有被拉起、为什么退出」。
//! 2. **心跳 + 僵尸接管**：本进程每 20 秒刷新 `~/.wb-switch/instance-heartbeat.json`。
//!    启动时若发现旧实例进程还活着、但心跳已陈旧（线程已死 = 僵尸），就结束它
//!    并接管，让 Run 拉起的这个实例真正活下来。刚被唤醒的实例心跳会短暂陈旧，
//!    因此先宽限等待再复查，避免误杀健康的实例。
//!
//! 判定只依据同名进程，pid 被复用时不会误杀无关程序；单实例的通知与退出仍然
//! 由 `tauri-plugin-single-instance` 负责，这里不抢它的职责。

use std::fmt::Write as _;
use std::fs::{self, OpenOptions};
use std::io::Write as _;
use std::path::PathBuf;
use std::process::Command;
use std::sync::OnceLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// 心跳文件：记录当前实例的 pid 与最近一次心跳时刻。
const HEARTBEAT_FILE: &str = "instance-heartbeat.json";
/// 启动日志：追加写，不做轮转（排查期够用）。
const STARTUP_LOG_FILE: &str = "startup.log";
/// 心跳间隔。
const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(20);
/// 心跳超过该时长没更新即视为陈旧。
const HEARTBEAT_STALE: Duration = Duration::from_secs(180);
/// 心跳陈旧后的宽限等待：刚被唤醒的实例会很快补一次心跳。
const RESUME_GRACE: Duration = Duration::from_secs(30);
/// 只处理同名进程，避免 pid 复用时误杀无关程序。
const APP_IMAGE: &str = "wb-switch-rust.exe";

/// 启动期探测子进程（tasklist/taskkill）使用：Windows 上加 `CREATE_NO_WINDOW`，
/// 避免自启动与第二实例判定时闪出控制台窗口；其它平台原样透传。
fn hidden_command(program: &str) -> Command {
    #[allow(unused_mut)]
    let mut command = Command::new(program);
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    command
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Heartbeat {
    pub pid: u32,
    pub started_at: u64,
    pub last_beat: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StartupDecision {
    /// 没有别的实例（或旧实例已退出），正常启动。
    Proceed,
    /// 已有健康实例：交给单实例插件去通知旧实例并退出本次启动，这里只记日志。
    HealthyInstance,
    /// 旧实例是僵尸，已结束并接管。
    TookOverZombie,
}

fn store_dir() -> PathBuf {
    wb_switch_core::modules::config::store_dir()
}

pub fn heartbeat_path() -> PathBuf {
    store_dir().join(HEARTBEAT_FILE)
}

pub fn log_path() -> PathBuf {
    store_dir().join(STARTUP_LOG_FILE)
}

pub fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn started_at() -> u64 {
    static STARTED_AT: OnceLock<u64> = OnceLock::new();
    *STARTED_AT.get_or_init(now_secs)
}

/// 把 Unix 秒转成 `YYYY-MM-DD HH:MM:SS`（UTC），避免再引一个时间库。
pub fn format_utc(secs: u64) -> String {
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!(
        "{:04}-{:02}-{:02} {:02}:{:02}:{:02}",
        y,
        m,
        d,
        rem / 3_600,
        (rem % 3_600) / 60,
        rem % 60
    )
}

/// 追加一行启动日志。任何失败都静默：日志不该影响启动。
pub fn log(event: &str, detail: &str) {
    let dir = store_dir();
    if fs::create_dir_all(&dir).is_err() {
        return;
    }
    let Ok(mut file) = OpenOptions::new().create(true).append(true).open(log_path()) else {
        return;
    };
    let mut line = String::new();
    let _ = writeln!(
        line,
        "{} pid={} event={} {}",
        format_utc(now_secs()),
        std::process::id(),
        event,
        detail
    );
    let _ = file.write_all(line.as_bytes());
}

/// 写一次心跳（记录 pid、启动时刻、本次心跳时刻）。
pub fn write_heartbeat() {
    let payload = serde_json::json!({
        "pid": std::process::id(),
        "started_at": started_at(),
        "last_beat": now_secs(),
    });
    let dir = store_dir();
    if fs::create_dir_all(&dir).is_err() {
        return;
    }
    let _ = fs::write(heartbeat_path(), payload.to_string());
}

/// 后台线程周期性刷新心跳。进程被结束 / 休眠时线程停摆，心跳随之陈旧。
pub fn spawn_heartbeat_thread() {
    std::thread::spawn(|| loop {
        std::thread::sleep(HEARTBEAT_INTERVAL);
        write_heartbeat();
    });
}

pub fn read_heartbeat() -> Option<Heartbeat> {
    let raw = fs::read_to_string(heartbeat_path()).ok()?;
    let value: serde_json::Value = serde_json::from_str(&raw).ok()?;
    Some(Heartbeat {
        pid: value.get("pid")?.as_u64()? as u32,
        started_at: value.get("started_at")?.as_u64()?,
        last_beat: value.get("last_beat")?.as_u64()?,
    })
}

/// 解析 `tasklist /FO CSV` 的一行：`"名称","PID","会话名",...`。
fn parse_csv_line(line: &str) -> Vec<String> {
    let trimmed = line.trim().trim_end_matches(',');
    let inner = trimmed.trim_start_matches('"').trim_end_matches('"');
    inner.split("\",\"").map(|f| f.trim().to_string()).collect()
}

/// 查 pid 对应的进程名；进程不存在返回 `None`。
///
/// 只有 Windows 有 `tasklist`；其它平台视为查不到（不做接管）。
#[cfg(target_os = "windows")]
pub fn process_image(pid: u32) -> Option<String> {
    let output = hidden_command("tasklist")
        .args(["/FI", &format!("PID eq {pid}"), "/NH", "/FO", "CSV"])
        .output()
        .ok()?;
    let text = String::from_utf8_lossy(&output.stdout);
    for line in text.lines() {
        let fields = parse_csv_line(line);
        if fields.len() < 2 {
            continue;
        }
        if fields[1].trim_matches('"') == pid.to_string() {
            return Some(fields[0].trim_matches('"').to_string());
        }
    }
    None
}

/// 结束进程。调用方必须先确认进程名，避免 pid 复用时误杀。
#[cfg(target_os = "windows")]
pub fn kill_process(pid: u32) -> bool {
    hidden_command("taskkill")
        .args(["/F", "/PID", &pid.to_string()])
        .output()
        .map(|out| out.status.success())
        .unwrap_or(false)
}

#[cfg(not(target_os = "windows"))]
pub fn process_image(_pid: u32) -> Option<String> {
    None
}

#[cfg(not(target_os = "windows"))]
pub fn kill_process(_pid: u32) -> bool {
    false
}

/// 心跳是否已经陈旧。
pub fn heartbeat_is_stale(hb: &Heartbeat) -> bool {
    now_secs().saturating_sub(hb.last_beat) > HEARTBEAT_STALE.as_secs()
}

/// 启动前的旧实例评估。
///
/// - 没有心跳文件 / 旧进程已退出 → 正常启动；
/// - 旧进程在、心跳新鲜 → 有健康实例在跑，交给单实例插件通知并退出；
/// - 旧进程在、心跳陈旧 → 可能是刚被唤醒（宽限等待后复查），也可能是僵尸
///   （确认后结束并接管）。
pub fn prepare() -> StartupDecision {
    let Some(hb) = read_heartbeat() else {
        return StartupDecision::Proceed;
    };
    if hb.pid == std::process::id() {
        return StartupDecision::Proceed;
    }
    let Some(image) = process_image(hb.pid) else {
        log("old_instance_gone", &format!("pid={}", hb.pid));
        return StartupDecision::Proceed;
    };
    if !image.eq_ignore_ascii_case(APP_IMAGE) {
        // pid 被别的程序复用了：不动它，只留痕。
        log(
            "heartbeat_other_process",
            &format!("pid={} image={}", hb.pid, image),
        );
        return StartupDecision::Proceed;
    }
    if !heartbeat_is_stale(&hb) {
        log(
            "healthy_instance",
            &format!("pid={} age={}s", hb.pid, now_secs().saturating_sub(hb.last_beat)),
        );
        return StartupDecision::HealthyInstance;
    }
    log(
        "stale_heartbeat",
        &format!(
            "pid={} age={}s，等待 {}s 复查",
            hb.pid,
            now_secs().saturating_sub(hb.last_beat),
            RESUME_GRACE.as_secs()
        ),
    );
    std::thread::sleep(RESUME_GRACE);
    if let Some(fresh) = read_heartbeat() {
        if fresh.pid == hb.pid && !heartbeat_is_stale(&fresh) {
            log("healthy_instance_after_grace", &format!("pid={}", fresh.pid));
            return StartupDecision::HealthyInstance;
        }
    }
    let killed = kill_process(hb.pid);
    log("takeover_zombie", &format!("pid={} killed={}", hb.pid, killed));
    if killed {
        std::thread::sleep(Duration::from_millis(500));
    }
    StartupDecision::TookOverZombie
}

#[cfg(test)]
mod tests {
    use super::{format_utc, parse_csv_line};

    #[test]
    fn csv_line_is_split_into_fields() {
        let fields = parse_csv_line(r#""wb-switch-rust.exe","7020","Console","2","44,064 K""#);
        assert_eq!(fields[0], "wb-switch-rust.exe");
        assert_eq!(fields[1], "7020");
    }

    #[test]
    fn non_data_line_is_ignored_by_the_pid_matcher() {
        // 没有匹配进程时 tasklist 输出本地化提示行；字段数不足 2，调用方直接跳过，
        // 不会被误当成某个 pid 的进程名。
        assert!(parse_csv_line("信息: 没有运行的任务匹配指定标准。").len() < 2);
    }

    #[test]
    fn utc_format_is_iso_like() {
        assert_eq!(format_utc(0), "1970-01-01 00:00:00");
        assert_eq!(format_utc(1_700_000_000), "2023-11-14 22:13:20");
    }
}
