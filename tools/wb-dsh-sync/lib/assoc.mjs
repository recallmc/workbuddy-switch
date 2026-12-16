// DSH ↔ WorkBuddy 关联状态：复用「关联会话」的判定语义（基线 / 前缀 / 分歧保护）。
//
// 关联由 `dsh_import/links.json` 的正式条目承载（wb 会话 id ↔ DSH `session-<wbId>`），
// 该条目同时保存上次同步的游标：wbOffset/wbDigest（WorkBuddy 侧已同步前缀）与
// lastSeq/lastTime（DSH 侧已同步事件序号）。一致性校验只读双方新增部分：
//   - WorkBuddy 新增轮次：前缀摘要仍等于基线，且 wbOffset 之后出现完整的新轮次；
//   - DSH 新增轮次：seq > lastSeq 的事件里出现 source.kind=user 的新提问；
//   - 两边都有新增，或任一侧基线被重写/回退（无法安全追溯）→ diverge（不自动覆盖）；
//   - 文件缺失 → missing；读取/结构异常 → unknown。
//
// 状态分类（与关联会话同思路）：
//   latest           两边一致
//   workbuddy-ahead  WorkBuddy 有新内容，可同步到 DSH（正向增量）
//   dsh-ahead        DSH 有新内容，可反向同步回 WorkBuddy
//   diverge          双方都有改动 / 基线被重写
//   missing          任一侧会话文件缺失
//   unknown          无法校验（缺少基线 / 日志不可读 / 无法归属的变更）
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { dshPaths, readDshLog, sha256 } from './dsh-store.mjs';
import { loadLinks } from './links.mjs';
import { parseSessionBytes, readWbSessions, buildJsonlIndex, settledTurnsPrefix } from './wb-source.mjs';
import { normalizeTitle, pickRawTitle } from './convert.mjs';
import { normalizeText } from './fingerprint.mjs';
import { extractDshTurns, isRealUserMessage } from './reverse.mjs';

/** 某条会话在 DSH 侧的时间线里是否出现了对话层面的新增（忽略纯元事件）。 */
export function analyzeDshDelta(events, baselineSeq) {
  let newTurns = 0;
  let hasConversationChange = false;
  let orphanEvents = 0;
  for (const ev of events || []) {
    if (!ev || typeof ev.seq !== 'number' || ev.seq <= baselineSeq) continue;
    if (isRealUserMessage(ev)) {
      newTurns += 1;
      hasConversationChange = true;
      continue;
    }
    if (ev.type === 'assistant/message' || ev.type === 'tool/call' || ev.type === 'tool/result') {
      hasConversationChange = true;
      if (newTurns === 0) orphanEvents += 1;
    }
  }
  return { newTurns, hasConversationChange, orphanEvents };
}

export function isDshRunning() {
  if (process.platform !== 'win32') return false;
  try {
    const out = execFileSync('tasklist', ['/FO', 'CSV', '/NH'], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, windowsHide: true });
    return /"DeepSeek Harness\.exe"/i.test(out) || /"dsh\.exe"/i.test(out);
  } catch {
    return false;
  }
}

/** WorkBuddy 是否正在运行（反向同步写 WorkBuddy 会话文件前需要退出）。 */
export function isWorkBuddyRunning() {
  if (process.platform === 'win32') {
    try {
      const out = execFileSync('tasklist', ['/FO', 'CSV', '/NH'], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, windowsHide: true });
      return /"(WorkBuddy|WorkBuddy-app)\.exe"/i.test(out);
    } catch {
      return false;
    }
  }
  try {
    const out = execFileSync('pgrep', ['-f', 'WorkBuddy'], { encoding: 'utf8', windowsHide: true });
    return out.trim().length > 0;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// 用于「建立关联」的用户轮次比对键（跨 WorkBuddy / DSH 两种格式）
// ---------------------------------------------------------------------------

function wbImageId(block) {
  if (!block || typeof block !== 'object') return '';
  if (block.type === 'image_blob_ref' && typeof block.blob_id === 'string') return block.blob_id;
  if (block.type === 'input_image' && block.image && typeof block.image.blob_id === 'string') return block.image.blob_id;
  return '';
}

function dshImageId(block) {
  const id = block?.attachment?.attachmentId;
  return typeof id === 'string' && id.startsWith('sha256:') ? id.slice('sha256:'.length) : '';
}

/** WorkBuddy 轮次 → 用户提问语义键（文本归一化 + 图片 sha256）。 */
export function wbUserTurnKeys(turns) {
  return (turns || []).map((turn) => {
    const blocks = turn?.user?.content;
    if (!Array.isArray(blocks)) return normalizeText(JSON.stringify(blocks ?? ''));
    const texts = [];
    const images = [];
    for (const block of blocks) {
      if (!block || typeof block !== 'object') continue;
      if (typeof block.text === 'string' && (block.type === 'input_text' || block.type === 'text' || block.type === undefined)) {
        texts.push(block.text);
      }
      const img = wbImageId(block);
      if (img) images.push(img);
    }
    return `${normalizeText(texts.join('\n'))}\u0000${images.join(',')}`;
  });
}

/** DSH 轮次（extractDshTurns 产物）→ 用户提问语义键。 */
export function dshUserTurnKeys(turns) {
  return (turns || []).map((turn) => {
    const blocks = turn?.userContent;
    if (!Array.isArray(blocks)) return normalizeText(JSON.stringify(blocks ?? ''));
    const texts = [];
    const images = [];
    for (const block of blocks) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'text' || block.type === 'input_text') {
        if (typeof block.text === 'string') texts.push(block.text);
      }
      const img = dshImageId(block);
      if (img) images.push(img);
    }
    return `${normalizeText(texts.join('\n'))}\u0000${images.join(',')}`;
  });
}

export function commonPrefixCount(a, b) {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a[i] === b[i]) i += 1;
  return i;
}

// ---------------------------------------------------------------------------
// 关联状态
// ---------------------------------------------------------------------------

function scanDshSessionFiles(dshHome) {
  const files = new Map();
  const root = dshPaths(dshHome).sessionsDir;
  if (!fs.existsSync(root)) return files;
  for (const pk of fs.readdirSync(root)) {
    const pd = path.join(root, pk);
    let st;
    try { st = fs.statSync(pd); } catch { continue; }
    if (!st.isDirectory()) continue;
    for (const sid of fs.readdirSync(pd)) {
      const file = path.join(pd, sid, 'session.v4.jsonl.zstd');
      if (!files.has(sid) && fs.existsSync(file)) files.set(sid, file);
    }
  }
  return files;
}

/**
 * 计算所有正式关联对的当前状态与一致性。
 * @param {{wbHome:string,dshHome:string,stateDir:string}} env
 * @param {{only?:string[]|null, links?:object, skipRunning?:boolean}} [opts]
 */
export function buildLinkStatus(env, opts = {}) {
  const links = opts.links || loadLinks(env.stateDir);
  const only = opts.only || null;
  const sessions = links.sessions || {};
  const generatedAt = new Date().toISOString();
  const nowMs = Date.now();
  const activeWindowMs = opts.skipActive ? 0 : (Number(env.activeWindowMs) || 10 * 60 * 1000);

  let wbRows = [];
  try { wbRows = readWbSessions(env.wbHome); } catch { wbRows = []; }
  const rowById = new Map(wbRows.map((row) => [row.id, row]));
  const index = buildJsonlIndex(env.wbHome);
  const dshFiles = scanDshSessionFiles(env.dshHome);
  const sessionsDir = dshPaths(env.dshHome).sessionsDir;

  const aliasCountByCanon = new Map();
  for (const [wbId, entry] of Object.entries(sessions)) {
    if (entry && entry.aliasOf) {
      aliasCountByCanon.set(entry.aliasOf, (aliasCountByCanon.get(entry.aliasOf) || 0) + 1);
    }
  }

  const items = [];
  for (const [wbId, entry] of Object.entries(sessions)) {
    if (!entry || entry.aliasOf) continue;
    if (only && !only.some((prefix) => wbId.startsWith(prefix))) continue;
    const dshId = typeof entry.dshSessionId === 'string' ? entry.dshSessionId : '';
    if (!dshId) continue;

    const row = rowById.get(wbId) || null;
    const title = normalizeTitle(row ? pickRawTitle(row, null) : entry.title || '') || entry.title || '';
    const baseTurns = Number.isFinite(entry.turns) ? entry.turns : null;
    const baseOffset = Number.isFinite(entry.wbOffset) ? entry.wbOffset : null;
    const baseSeq = Number.isFinite(entry.lastSeq) ? entry.lastSeq : null;
    const hasBaseline = baseTurns !== null && baseOffset !== null && baseSeq !== null && typeof entry.wbDigest === 'string';

    const wb = {
      exists: false,
      path: null,
      size: null,
      turns: baseTurns,
      newTurns: 0,
      pendingTurns: 0,
      updatedAt: row ? Number(row.updated_at) || null : null,
      rewritten: false,
      active: false,
    };
    const dsh = {
      exists: false,
      path: null,
      events: null,
      turns: null,
      newTurns: 0,
      lastSeq: baseSeq,
      lastTime: null,
      rewritten: false,
    };
    let wbError = null;
    let dshError = null;

    // ---- WorkBuddy 侧：校验基线前缀 + 统计新增轮次 ----
    const info = index.get(wbId);
    const wbWorking = row?.status === 'working';
    if (info) {
      if (wbWorking) wb.active = true;
      else if (activeWindowMs > 0) {
        const lastTouch = Math.max(info.mtimeMs || 0, Number(row?.updated_at) || 0);
        wb.active = nowMs - lastTouch < activeWindowMs;
      }
    }
    if (!info || !fs.existsSync(info.path)) {
      wbError = 'WorkBuddy 会话文件不存在';
    } else {
      wb.exists = true;
      wb.path = info.path;
      try {
        const buf = fs.readFileSync(info.path);
        wb.size = buf.length;
        if (hasBaseline) {
          if (buf.length < baseOffset) {
            wb.rewritten = true;
            wbError = 'WorkBuddy 文件长度小于基线（可能被重写或回滚）';
          } else if (sha256(buf.subarray(0, baseOffset)) !== entry.wbDigest) {
            wb.rewritten = true;
            wbError = 'WorkBuddy 侧基线内容已变化（可能被重写）';
          } else {
            const delta = buf.subarray(baseOffset);
            const parsed = parseSessionBytes(delta);
            // 只统计已落定的轮次：会话正在生成时，末尾未完成的轮次留到下次同步，
            // 避免把半截回复写进 DSH（同时让活跃会话也能安全地手动同步已完成轮次）。
            const prefix = settledTurnsPrefix(parsed, { excludeLastTurn: wbWorking });
            wb.newTurns = prefix.turns.length;
            wb.pendingTurns = prefix.pendingTurns;
            if (baseTurns !== null) wb.turns = baseTurns + prefix.turns.length;
            if (prefix.turns.length === 0 && prefix.pendingTurns === 0 && delta.length > 0) {
              wbError = parsed.truncatedTail > 0
                ? 'WorkBuddy 侧有未完成的写入'
                : 'WorkBuddy 侧新增内容无法识别';
            } else if (parsed.orphanItems > 0) {
              wbError = 'WorkBuddy 侧新增内容不在轮次边界上';
            }
          }
        }
      } catch (error) {
        wbError = `读取 WorkBuddy 会话失败：${error.message}`;
      }
    }

    // ---- DSH 侧：校验基线事件仍存在 + 统计新增轮次 ----
    const expected = typeof entry.projectKey === 'string' && entry.projectKey
      ? path.join(sessionsDir, entry.projectKey, dshId, 'session.v4.jsonl.zstd')
      : null;
    const dshPath = (expected && fs.existsSync(expected)) ? expected : (dshFiles.get(dshId) || null);
    if (!dshPath) {
      dshError = 'DSH 会话文件不存在';
    } else {
      dsh.exists = true;
      dsh.path = dshPath;
      try {
        const log = readDshLog(fs.readFileSync(dshPath));
        if (log.header?.id !== dshId) {
          dshError = 'DSH 会话 header.id 与关联记录不一致';
        } else {
          dsh.events = log.events.length;
          dsh.turns = log.events.filter(isRealUserMessage).length;
          const lastEv = log.events[log.events.length - 1];
          if (!lastEv) {
            dshError = 'DSH 会话日志为空';
          } else if (hasBaseline && lastEv.seq < baseSeq) {
            dsh.rewritten = true;
            dshError = 'DSH 日志回退（基线事件已不存在）';
          } else if (hasBaseline) {
            const delta = analyzeDshDelta(log.events, baseSeq);
            dsh.newTurns = delta.newTurns;
            dsh.lastSeq = lastEv.seq;
            dsh.lastTime = typeof lastEv.time === 'number' ? lastEv.time : null;
            if (delta.newTurns === 0 && delta.orphanEvents > 0) {
              dshError = 'DSH 侧有无法归属到提问的新增内容';
            }
          }
        }
      } catch (error) {
        dshError = `读取 DSH 会话失败：${error.message}`;
      }
    }

    // ---- 归类 ----
    let status;
    let direction;
    let statusText;
    if (wb.rewritten || dsh.rewritten) {
      status = 'diverge';
      direction = 'conflict';
      statusText = wb.rewritten ? wbError : dshError;
    } else if (!wb.exists || !dsh.exists) {
      status = 'missing';
      direction = 'none';
      statusText = wbError || dshError || '会话文件缺失';
    } else if (wbError || dshError) {
      status = 'unknown';
      direction = 'none';
      statusText = wbError || dshError;
    } else if (!hasBaseline) {
      status = 'unknown';
      direction = 'none';
      statusText = '缺少同步基线（可执行「建立关联」修复）';
    } else if (wb.newTurns > 0 && dsh.newTurns > 0) {
      status = 'diverge';
      direction = 'conflict';
      statusText = `双方都有新增内容（WorkBuddy +${wb.newTurns} 轮，DSH +${dsh.newTurns} 轮）`;
    } else if (wb.newTurns > 0) {
      status = 'workbuddy-ahead';
      direction = 'to-dsh';
      const pendingNote = wb.pendingTurns > 0 ? `（另有 ${wb.pendingTurns} 轮正在生成，完成后可同步）` : '';
      statusText = `WorkBuddy 新增 ${wb.newTurns} 轮，可同步到 DSH${pendingNote}`;
    } else if (wb.pendingTurns > 0) {
      status = 'workbuddy-ahead';
      direction = 'none';
      statusText = `WorkBuddy 正在生成新内容（${wb.pendingTurns} 轮尚未完成），完成后可同步`;
    } else if (dsh.newTurns > 0) {
      status = 'dsh-ahead';
      direction = 'to-wb';
      statusText = `DSH 新增 ${dsh.newTurns} 轮，可反向同步到 WorkBuddy`;
    } else {
      status = 'latest';
      direction = 'none';
      statusText = `两边内容一致（${dsh.turns ?? baseTurns ?? 0} 轮）`;
    }

    items.push({
      wbId,
      dshId,
      title,
      cwd: entry.cwd || '',
      projectKey: entry.projectKey || '',
      status,
      statusText,
      direction,
      canSync: direction === 'to-dsh' || direction === 'to-wb',
      aliasCount: aliasCountByCanon.get(wbId) || 0,
      wb,
      dsh,
      base: {
        turns: baseTurns,
        wbOffset: baseOffset,
        dshSeq: baseSeq,
        syncedAt: entry.syncedAt || entry.importedAt || null,
      },
    });
  }

  // 状态排序：待处理/异常在前，一致在后；同组按标题。
  const order = { diverge: 0, 'dsh-ahead': 1, 'workbuddy-ahead': 2, missing: 3, unknown: 4, latest: 5 };
  items.sort((a, b) => (order[a.status] - order[b.status]) || a.title.localeCompare(b.title, 'zh-CN'));

  const totals = {
    linked: items.length,
    latest: 0,
    wbAhead: 0,
    dshAhead: 0,
    diverge: 0,
    missing: 0,
    unknown: 0,
    syncable: 0,
  };
  for (const item of items) {
    if (item.status === 'latest') totals.latest += 1;
    else if (item.status === 'workbuddy-ahead') totals.wbAhead += 1;
    else if (item.status === 'dsh-ahead') totals.dshAhead += 1;
    else if (item.status === 'diverge') totals.diverge += 1;
    else if (item.status === 'missing') totals.missing += 1;
    else totals.unknown += 1;
    if (item.canSync) totals.syncable += 1;
  }

  return {
    generatedAt,
    dshRunning: opts.skipRunning ? false : isDshRunning(),
    workbuddyRunning: opts.skipRunning ? false : isWorkBuddyRunning(),
    totals,
    links: items,
  };
}
