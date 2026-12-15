// 映射表与运行日志：对标 wb-switch 的 session_links.json（源会话 ↔ 目标会话、同步游标、摘要）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function statePaths(stateDir = path.join(os.homedir(), '.wb-switch', 'dsh_import')) {
  return {
    dir: stateDir,
    linksFile: path.join(stateDir, 'links.json'),
    runLog: path.join(stateDir, 'run-log.jsonl'),
    backupsDir: path.join(stateDir, 'backups'),
  };
}

export function loadLinks(stateDir) {
  const { linksFile } = statePaths(stateDir);
  if (!fs.existsSync(linksFile)) {
    return { version: 2, updatedAt: null, sessions: {} };
  }
  const raw = JSON.parse(fs.readFileSync(linksFile, 'utf8'));
  if (!raw || typeof raw !== 'object' || typeof raw.sessions !== 'object') {
    throw new Error(`links.json 格式无效: ${linksFile}`);
  }
  return { version: 2, updatedAt: raw.updatedAt || null, sessions: raw.sessions };
}

export function saveLinks(stateDir, links) {
  const { linksFile } = statePaths(stateDir);
  fs.mkdirSync(path.dirname(linksFile), { recursive: true });
  const tmp = `${linksFile}.tmp-${process.pid}-${Date.now()}`;
  links.updatedAt = new Date().toISOString();
  fs.writeFileSync(tmp, `${JSON.stringify(links, null, 2)}\n`);
  fs.renameSync(tmp, linksFile);
}

export function appendRunLog(stateDir, entry) {
  const { runLog } = statePaths(stateDir);
  fs.mkdirSync(path.dirname(runLog), { recursive: true });
  fs.appendFileSync(runLog, `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`);
}

export function newRunId() {
  const d = new Date();
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}
