// WorkBuddy（国内版 ~/.workbuddy）只读数据源：sessions 表 + projects/*.jsonl 正文。
import fs from 'node:fs';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { sha256 } from './dsh-store.mjs';

export function wbPaths(wbHome = path.join(os.homedir(), '.workbuddy')) {
  return { home: wbHome, db: path.join(wbHome, 'workbuddy.db'), projects: path.join(wbHome, 'projects'), blobs: path.join(wbHome, 'blobs') };
}

/**
 * 复制 SQLite 及其 WAL/SHM 到临时目录后再打开，避免读到 WorkBuddy 正在写时的中间态。
 * 返回 { rows, close }；rows 为未删除（deleted_at IS NULL）的会话。
 */
export function readWbSessions(wbHome) {
  const { db } = wbPaths(wbHome);
  if (!fs.existsSync(db)) throw new Error(`找不到 WorkBuddy 数据库: ${db}`);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-snapshot-'));
  const copy = (suffix) => {
    const src = `${db}${suffix}`;
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(tmp, `workbuddy.db${suffix}`));
  };
  copy('');
  copy('-wal');
  copy('-shm');
  const snap = new DatabaseSync(path.join(tmp, 'workbuddy.db'), { readOnly: true });
  const rows = snap
    .prepare(
      `select id, cwd, title, custom_title, status, created_at, updated_at, deleted_at
       from sessions where deleted_at is null`,
    )
    .all()
    .map((r) => ({ ...r }));
  snap.close();
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  return rows;
}

/** 扫描 projects/<dir>/<sid>.jsonl 建索引（不猜目录编码；同一 sid 只应出现一份）。 */
export function buildJsonlIndex(wbHome) {
  const { projects } = wbPaths(wbHome);
  const index = new Map();
  if (!fs.existsSync(projects)) return index;
  for (const d of fs.readdirSync(projects)) {
    const dp = path.join(projects, d);
    let st;
    try { st = fs.statSync(dp); } catch { continue; }
    if (!st.isDirectory()) continue;
    for (const f of fs.readdirSync(dp)) {
      if (!f.endsWith('.jsonl')) continue;
      const fp = path.join(dp, f);
      let fst;
      try { fst = fs.statSync(fp); } catch { continue; }
      const sid = f.slice(0, -'.jsonl'.length);
      const prev = index.get(sid);
      // 极少数情况下同一 sid 可能出现在多个目录（历史拷贝）；优先取大的那一份
      if (!prev || fst.size > prev.size) index.set(sid, { path: fp, size: fst.size, mtimeMs: fst.mtimeMs });
    }
  }
  return index;
}

/** 按行切分字节缓冲并保留每行在文件中的字节偏移。 */
export function splitLinesWithOffsets(buf) {
  const lines = [];
  let start = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0x0a) {
      // 去掉可能的 \r
      const raw = buf.subarray(start, i);
      const text = raw.length > 0 && raw[raw.length - 1] === 0x0d ? raw.subarray(0, raw.length - 1).toString('utf8') : raw.toString('utf8');
      lines.push({ text, start, end: i + 1 });
      start = i + 1;
    }
  }
  const partial = start < buf.length ? buf.subarray(start) : null;
  return { lines, partial, completeEnd: start };
}

/**
 * 解析一段 WorkBuddy 会话 JSONL 字节：
 *  - turns：每个 user message 开启一轮，收集其后的 reasoning / assistant message / function_call / result
 *  - titleFromAi：最后一条 ai-title
 *  - orphanItems：出现在第一个 user message 之前的对话条目（增量切片时说明切片起点不在轮首）
 *  - truncatedTail：文件末尾有未写完的行（移到下轮或忽略）
 */
const DIGEST_TYPES = new Set(['message', 'ai-title', 'reasoning', 'function_call', 'function_call_result']);
const VOLATILE_KEYS = new Set(['id', 'parentId', 'sessionId', '_meta', 'providerData', 'timestamp', 'messageId', 'toolCallId', 'traceparent', 'traceId', 'conversationRequestId', 'requestId']);

export function parseSessionBytes(buf) {
  const { lines, partial, completeEnd } = splitLinesWithOffsets(buf);
  const turns = [];
  let current = null;
  let aiTitle = null;
  let orphanItems = 0;
  const badLines = [];
  const h = crypto.createHash('sha256');

  for (const line of lines) {
    if (!line.text) continue;
    let j;
    try { j = JSON.parse(line.text); } catch { badLines.push(line.start); continue; }
    if (DIGEST_TYPES.has(j.type)) {
      // 同一对话在两个 WorkBuddy 账号下的副本：除易变字段外内容相同 → 摘要相同
      h.update(j.type);
      h.update('\u0000');
      h.update(JSON.stringify(j, (k, v) => (VOLATILE_KEYS.has(k) ? undefined : v)));
      h.update('\n');
    }
    if (j.type === 'message' && j.role === 'user') {
      current = { startOffset: line.start, startLineEnd: line.end, ts: j.timestamp, user: j, items: [] };
      turns.push(current);
    } else if (j.type === 'ai-title') {
      if (typeof j.aiTitle === 'string' && j.aiTitle.trim()) aiTitle = j.aiTitle;
    } else if (j.type === 'reasoning') {
      (current ? current.items : []).push({ kind: 'reasoning', raw: j });
      if (!current) orphanItems++;
    } else if (j.type === 'message' && j.role === 'assistant') {
      if (current) current.items.push({ kind: 'assistant', raw: j }); else orphanItems++;
    } else if (j.type === 'function_call') {
      if (current) current.items.push({ kind: 'call', raw: j }); else orphanItems++;
    } else if (j.type === 'function_call_result') {
      if (current) current.items.push({ kind: 'result', raw: j }); else orphanItems++;
    }
  }

  // 每轮结束偏移 = 下一轮起点；最后一轮结束于最后一个完整行
  for (let i = 0; i < turns.length; i++) {
    turns[i].endOffset = i + 1 < turns.length ? turns[i + 1].startOffset : completeEnd;
  }
  return {
    turns,
    aiTitle,
    orphanItems,
    badLines,
    truncatedTail: partial ? partial.length : 0,
    completeEnd,
    bytes: buf.length,
    contentDigest: h.digest('hex'),
    digestOf: (n) => sha256(buf.subarray(0, n)),
  };
}

export { sha256 };
