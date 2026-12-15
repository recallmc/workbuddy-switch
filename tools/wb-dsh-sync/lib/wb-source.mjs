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
 * fn 拿到只读连接，返回值原样透出；临时目录用完即删。
 */
function withWbSnapshot(wbHome, fn) {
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
  try {
    return fn(snap);
  } finally {
    snap.close();
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

/** 未删除（deleted_at IS NULL）的会话行。 */
export function readWbSessions(wbHome) {
  return withWbSnapshot(wbHome, (snap) => snap
    .prepare(
      `select id, cwd, title, custom_title, status, created_at, updated_at, deleted_at
       from sessions where deleted_at is null`,
    )
    .all()
    .map((r) => ({ ...r })));
}

/**
 * WorkBuddy 里每个工作区目录的显示名：会话通过 space_id 归属到 spaces，
 * 侧栏显示的是 spaces.name（**不是目录 basename**——spaces 目录名常是日期串，
 * 例如 `spaces/2026_12_05_16-39-35` 的空间名是 `recallmc.com`）。
 *
 * 返回 Map<rawCwd, name>：同一 cwd 下有多个空间时取会话数最多者（并列取名字典序最小，结果稳定）。
 * 没有归属空间的会话（space_id 为空）不出现在结果里，调用方回退到目录名。
 */
export function readWbWorkspaceNames(wbHome) {
  return withWbSnapshot(wbHome, (snap) => {
    const rows = snap.prepare(
      `select s.cwd as cwd, sp.name as name, count(*) as n
         from sessions s join spaces sp on sp.id = s.space_id
        where s.deleted_at is null and sp.name is not null and trim(sp.name) <> ''
        group by s.cwd, sp.name`,
    ).all();
    const best = new Map();
    for (const r of rows) {
      const prev = best.get(r.cwd);
      if (!prev || r.n > prev.n || (r.n === prev.n && r.name < prev.name)) best.set(r.cwd, { name: r.name, n: r.n });
    }
    return new Map([...best].map(([cwd, v]) => [cwd, v.name]));
  });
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

/**
 * 轮次是否已「落定」（不会再被 WorkBuddy 追加内容）：
 *  - 末项是 assistant 消息且 status=completed（最终答复），或 status=incomplete + skipRun/Interrupted by user（用户中断）；
 *  - 整轮只有一条 <cb_summary> 上下文压缩摘要（providerData.isCompactInternal 或正文前缀）——它不会再有回答；
 *  - 其余情况（末项停在 reasoning / function_call / function_call_result，或只有提问还没有任何回复）都视为仍在生成。
 */
export function isCompactSummaryTurn(turn) {
  const pd = turn?.user?.providerData;
  if (pd && (pd.isCompactInternal === true || pd.isCompacted === true)) return true;
  const blocks = turn?.user?.content;
  if (!Array.isArray(blocks)) return false;
  const text = blocks
    .map((b) => (b && typeof b.text === 'string' ? b.text : ''))
    .join('\n')
    .trimStart();
  return text.startsWith('<cb_summary>');
}

export function isTurnSettled(turn) {
  const items = turn?.items || [];
  if (items.length === 0) return isCompactSummaryTurn(turn);
  const last = items[items.length - 1];
  if (!last || last.kind !== 'assistant') return false;
  const raw = last.raw || {};
  if (raw.status === 'completed') return true;
  if (raw.providerData && raw.providerData.skipRun === true) return true;
  const blocks = Array.isArray(raw.content) ? raw.content : [];
  const text = blocks.map((b) => (b && typeof b.text === 'string' ? b.text : '')).join('\n');
  return /Interrupted by user/i.test(text);
}

/**
 * 只取增量里「已落定」的前缀轮次：末尾仍在生成的轮次不参与同步，
 * 基线偏移也只推进到落定轮次的结尾（下一轮从待生成轮次的起点继续）。
 * excludeLastTurn=true 用于 WorkBuddy 会话 status=working（正在生成）：即使最后一轮
 * 在快照里看起来有 completed 答复，也可能是中间步骤（随后还要写 function_call），一律留到下次。
 */
export function settledTurnsPrefix(parsed, opts = {}) {
  const turns = parsed?.turns || [];
  let count = turns.length;
  if (opts.excludeLastTurn && count > 0) count -= 1;
  while (count > 0 && !isTurnSettled(turns[count - 1])) count -= 1;
  const settled = turns.slice(0, count);
  return {
    turns: settled,
    pendingTurns: turns.length - count,
    endOffset: settled.length > 0 ? settled[settled.length - 1].endOffset : 0,
  };
}

export { sha256 };
