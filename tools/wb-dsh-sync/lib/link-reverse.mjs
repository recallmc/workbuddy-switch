// 单会话反向同步（DSH 新增轮次 → WorkBuddy JSONL 追加 + 基线推进）。
// 从 cli.mjs 抽出以便单测直接驱动；调用方负责运行门禁（DSH / WorkBuddy 已退出）与备份目录。
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { dshPaths, readDshLog, sha256, findSessionFiles } from './dsh-store.mjs';
import { parseSessionBytes, buildJsonlIndex } from './wb-source.mjs';
import { saveLinks, appendRunLog } from './links.mjs';
import { analyzeDshDelta } from './assoc.mjs';
import { extractDshTurns, buildWbRecordsFromTurns, makeWbReverseImageResolver } from './reverse.mjs';

function readLastJsonId(buf) {
  const lines = buf.toString('utf8').split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      const parsed = JSON.parse(line);
      if (typeof parsed.id === 'string' && parsed.id) return parsed.id;
    } catch { /* ignore */ }
    break;
  }
  return null;
}

function backupWorkbuddyDb(env, backupRoot) {
  const dir = path.join(backupRoot, 'reverse');
  fs.mkdirSync(dir, { recursive: true });
  const db = path.join(env.wbHome, 'workbuddy.db');
  for (const suffix of ['', '-wal', '-shm']) {
    const src = `${db}${suffix}`;
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(dir, `workbuddy.db${suffix}`));
  }
}

/** 反向同步单个会话：DSH 新增轮次 → WorkBuddy JSONL 追加，并推进基线。 */
export function reverseSyncEntry(env, links, item, ctx) {
  const { wbId, dshId } = item;
  const entry = links.sessions[wbId];
  if (!entry || entry.aliasOf || entry.dshSessionId !== dshId) throw new Error('关联记录已变化，请刷新状态后重试');
  const baseOffset = Number(entry.wbOffset);
  const baseSeq = Number(entry.lastSeq);
  if (!Number.isFinite(baseOffset) || typeof entry.wbDigest !== 'string' || !Number.isFinite(baseSeq)) {
    throw new Error('缺少同步基线（请先执行「建立关联」修复）');
  }
  const index = buildJsonlIndex(env.wbHome);
  const info = index.get(wbId);
  if (!info || !fs.existsSync(info.path)) throw new Error('WorkBuddy 会话文件不存在');
  const wbBuf = fs.readFileSync(info.path);
  if (wbBuf.length < baseOffset) throw new Error('WorkBuddy 文件长度小于基线（可能被重写）');
  if (sha256(wbBuf.subarray(0, baseOffset)) !== entry.wbDigest) throw new Error('WorkBuddy 侧基线内容已变化（可能被重写）');
  const wbDelta = wbBuf.subarray(baseOffset);
  if (wbDelta.length > 0) {
    const parsedDelta = parseSessionBytes(wbDelta);
    if (parsedDelta.turns.length > 0) throw new Error('WorkBuddy 侧也有新增内容，两边已分歧，无法自动反向同步');
    if (parsedDelta.truncatedTail > 0) throw new Error('WorkBuddy 侧有未完成的写入，请稍后重试');
  }
  const sessionsDir = dshPaths(env.dshHome).sessionsDir;
  const expected = entry.projectKey ? path.join(sessionsDir, entry.projectKey, dshId, 'session.v4.jsonl.zstd') : null;
  const dshPath = (expected && fs.existsSync(expected)) ? expected : (findSessionFiles(env.dshHome, dshId)[0] || null);
  if (!dshPath) throw new Error('DSH 会话文件不存在');
  const dshLog = readDshLog(fs.readFileSync(dshPath));
  if (dshLog.header?.id !== dshId) throw new Error('DSH 会话 header.id 与关联记录不一致');
  const lastEv = dshLog.events[dshLog.events.length - 1];
  if (!lastEv || lastEv.seq < baseSeq) throw new Error('DSH 日志回退（基线事件已不存在）');
  const delta = analyzeDshDelta(dshLog.events, baseSeq);
  if (delta.newTurns === 0) {
    throw new Error(delta.hasConversationChange ? 'DSH 有无法归属到提问的新增内容' : 'DSH 没有可反向同步的新增轮次');
  }
  const turns = extractDshTurns(dshLog.events, baseSeq);
  if (turns.length === 0) throw new Error('DSH 没有可反向同步的新增轮次');
  const resolveImage = makeWbReverseImageResolver(env);
  const { records, warnings, images } = buildWbRecordsFromTurns({
    turns,
    wbId,
    wbCwd: entry.cwd || '',
    resolveImage,
    initialParentId: readLastJsonId(wbBuf),
  });
  if (records.length === 0) throw new Error('没有可写回的 WorkBuddy 记录');
  const needsNewline = wbBuf.length > 0 && wbBuf[wbBuf.length - 1] !== 0x0a;
  const appended = `${needsNewline ? '\n' : ''}${records.map((r) => JSON.stringify(r)).join('\n')}\n`;
  const appendedBuf = Buffer.from(appended, 'utf8');
  const check = parseSessionBytes(appendedBuf);
  if (check.badLines.length > 0 || check.turns.length !== turns.length || check.orphanItems > 0) {
    throw new Error(`反向转换结果校验失败（轮次 ${check.turns.length}/${turns.length}，坏行 ${check.badLines.length}）`);
  }
  // 备份 WorkBuddy 会话文件 + 数据库（首个反向会话前做一次 DB 备份）
  const backupDir = path.join(ctx.backupRoot, 'reverse');
  fs.mkdirSync(backupDir, { recursive: true });
  const wbBackup = path.join(backupDir, `${wbId}.jsonl`);
  fs.copyFileSync(info.path, wbBackup);
  if (!ctx.dbBackupDone) {
    backupWorkbuddyDb(env, ctx.backupRoot);
    ctx.dbBackupDone = true;
  }
  fs.appendFileSync(info.path, appendedBuf);
  const newBuf = Buffer.concat([wbBuf, appendedBuf]);
  const lastTime = Math.max(Number(entry.lastTime) || 0, Number(lastEv.time) || 0, ...turns.map((t) => Number(t.lastTime) || 0));
  const warningsOut = [...warnings];
  try {
    const dbPath = path.join(env.wbHome, 'workbuddy.db');
    if (fs.existsSync(dbPath)) {
      const db = new DatabaseSync(dbPath);
      try {
        const row = db.prepare('select updated_at, last_activity_at from sessions where id = ?').get(wbId);
        if (row) {
          const turnTs = Math.max(...turns.map((t) => Number(t.ts) || 0), Number(lastEv.time) || 0);
          const updatedAt = Math.max(Number(row.updated_at) || 0, turnTs);
          const lastActivity = Math.max(Number(row.last_activity_at) || 0, turnTs);
          db.prepare('update sessions set updated_at = ?, last_activity_at = ? where id = ?').run(updatedAt, lastActivity, wbId);
        }
      } finally {
        db.close();
      }
    }
  } catch (error) {
    warningsOut.push(`更新 WorkBuddy 会话时间失败：${error.message}`);
  }
  entry.wbOffset = newBuf.length;
  entry.wbDigest = sha256(newBuf);
  entry.turns = (Number(entry.turns) || 0) + turns.length;
  entry.lastSeq = lastEv.seq;
  entry.lastTime = lastTime;
  entry.events = dshLog.events.length;
  entry.syncedAt = ctx.now;
  saveLinks(env.stateDir, links);
  appendRunLog(env.stateDir, { runId: ctx.runId, event: 'link_reverse', wbId, dshId, turns: turns.length, records: records.length });
  return {
    wbId,
    dshId,
    title: item.title || entry.title || '',
    action: 'to-workbuddy',
    ok: true,
    turns: turns.length,
    records: records.length,
    images: images.size,
    warnings: warningsOut,
    backup: wbBackup,
  };
}

