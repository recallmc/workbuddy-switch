#!/usr/bin/env node
// WorkBuddy → DSH (DeepSeek Harness) 工作区与会话同步器（v2：一次性种子导入 + 增量追加）。
// 用法见 README.md；核心安全规则：DSH 必须退出、只做新增/追加、写前备份、写后校验。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

import {
  dshPaths, loadWorkspaceState, validateWorkspaceState, readJson, writeJsonAtomic,
  projectKey, sessionDir, sessionLogFile, findSessionFiles,
  readDshLog, encodeDshLog, encodeEventsAppend, attachmentExists, ensureAttachment, sha256,
  isWorkspaceV3, workspaceDirOf,
} from './lib/dsh-store.mjs';
import { readWbSessions, readWbWorkspaceNames, buildJsonlIndex, parseSessionBytes, settledTurnsPrefix } from './lib/wb-source.mjs';
import { convertTurns, withEndSeed, normalizeTitle, pickRawTitle, buildSessionHeader } from './lib/convert.mjs';
import { makeImageResolver } from './lib/images.mjs';
import { statePaths, loadLinks, saveLinks, appendRunLog, newRunId } from './lib/links.mjs';
import { findDshExe, validateSessionLogs } from './lib/validate.mjs';
import { writeTitleCheckpoint, checkTitleCheckpoint, projcacheFile } from './lib/projcache.mjs';
import { wbTurnFingerprints, dshTurnFingerprints, groupDuplicates, pickCanonical } from './lib/fingerprint.mjs';
import { reconcileAliasGroup, resolveFormalKey } from './lib/alias-links.mjs';
import { WB_WORKSPACE_SUFFIX, workspaceTitle } from './lib/naming.mjs';
import {
  buildLinkStatus, analyzeDshDelta, isWorkBuddyRunning,
  wbUserTurnKeys, dshUserTurnKeys, commonPrefixCount,
} from './lib/assoc.mjs';
import { extractDshTurns, buildWbRecordsFromTurns, makeWbReverseImageResolver } from './lib/reverse.mjs';
import { reverseSyncEntry } from './lib/link-reverse.mjs';
import {
  LEGACY_PROVIDER, resolveImportRoute, rewriteLegacyProvider, buildContextCheckpoint, inspectContextFit,
} from './lib/context-fit.mjs';

const ACTIVE_WINDOW_MS = 10 * 60 * 1000;
const VERSION = '0.2.0';

const HELP = `wb-dsh-sync ${VERSION} — 把 WorkBuddy 的工作区与会话导入 DSH（DeepSeek Harness）

用法:
  node tools/wb-dsh-sync/cli.mjs <plan|sync|verify|repair|rollback|purge|dedupe|link-status|link|link-sync|inspect> [选项]

命令:
  plan        只读：扫描并输出将要做的事（新增/追加/跳过原因），不改任何文件
  sync        执行同步；不带 --apply 时等同 plan。先备份，逐会话转换 + 官方校验，再写入
  verify      离线校验 DSH 存储：workspace.json 不变量、会话日志（DSH 官方 validateSessionLog）、
              附件引用、投影缓存标题（侧栏标题来源）
  repair      修复已导入会话：将未注册的 workbuddy-import provider 改为 DSH 默认路由，
              并为超出上下文预算的会话追加压缩检查点（完整日志保留，补写失败可回滚备份）
  rollback    按备份回滚某次 sync（--run <runId>）
  purge       移除本工具导入的全部会话/工作区/投影缓存（移到备份目录，可恢复），用于重新导入
  dedupe      清理 DSH 侧「同一对话的多条记录」：按轮次指纹分组，保留最完整的一条，其余移入备份目录
  link-status 只读：DSH ↔ WorkBuddy 会话关联的一致性状态（一致 / 单侧有新内容 / 分歧 / 缺失）
  link        建立或修复关联基线（--apply 写入；为 DSH 会话 session-<wbId> 补齐 links 基线）
  link-sync   一键同步关联会话：WorkBuddy 有新内容→同步到 DSH；DSH 有新内容→反向同步回 WorkBuddy
              （不带 --apply 只返回将要做的事；双方都有改动/基线被重写判分歧，不自动覆盖）
  inspect     概览：WorkBuddy / DSH / 映射表现状

选项:
  --apply                  sync 时真正落盘（否则只打印计划）
  --json                   JSON 输出（plan/sync/verify/inspect）
  --only=a,b,c            只处理这些 WorkBuddy 会话 id（或前缀）
  --wb-home=<dir>         WorkBuddy 数据根（默认 ~/.workbuddy）
  --dsh-home=<dir>        DSH 数据根（默认 $DSH_HOME 或 ~/.dsh-home）
  --state-dir=<dir>       映射表/备份/运行日志目录（默认 ~/.wb-switch/dsh_import）
  --active-window=<min>   活跃会话判定窗口分钟数（默认 10；窗口内改动的会话先跳过）
  --no-title-sync         增量时不同步 WorkBuddy 的标题变化
  --run=<runId>           rollback 目标
  --context-trigger=<tokens>  repair/sync 自动压缩触发估算 token 数（默认 520000）
  --context-retain=<tokens>   repair/sync 压缩后保留最近轮次的估算 token 预算（默认 350000）
  --all                   verify 时校验 DSH 内全部会话（默认只校验映射表登记过的）
  --direction=<auto|to-dsh|to-wb>  link-sync 同步方向（默认 auto：按各会话状态自动判断）

命名规则:
  工作区标题 = WorkBuddy 空间名（spaces.name，按 cwd 取会话数最多者；无空间时用目录名）+ "${WB_WORKSPACE_SUFFIX}"
  会话标题写进会话日志的 session/title 事件，并同步写入投影缓存
  （storages/session_projcache/sessions/<id>.json）——DSH 侧栏只从该缓存读标题，不写会显示「未命名」。
`;

function parseArgs(argv) {
  const args = { _: [] };
  for (const token of argv) {
    if (!token.startsWith('--')) { args._.push(token); continue; }
    const eq = token.indexOf('=');
    const key = (eq >= 0 ? token.slice(2, eq) : token.slice(2)).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    if (eq >= 0) args[key] = token.slice(eq + 1);
    else if (key === 'apply' || key === 'json' || key === 'all' || key === 'help') args[key] = true;
    else args[key] = true;
  }
  return args;
}

// ---------------------------------------------------------------------------
// 环境
// ---------------------------------------------------------------------------
function buildEnv(args) {
  const wbHome = path.resolve(args.wbHome || path.join(os.homedir(), '.workbuddy'));
  const dshHome = path.resolve(args.dshHome || process.env.DSH_HOME || path.join(os.homedir(), '.dsh-home'));
  const stateDir = path.resolve(args.stateDir || path.join(os.homedir(), '.wb-switch', 'dsh_import'));
  const activeWindowMs = (Number(args.activeWindow || 10) || 10) * 60 * 1000;
  const paths = dshPaths(dshHome);
  if (!fs.existsSync(path.join(wbHome, 'workbuddy.db'))) throw new Error(`找不到 WorkBuddy 数据库: ${path.join(wbHome, 'workbuddy.db')}`);
  if (!fs.existsSync(paths.workspaceJson)) throw new Error(`找不到 DSH workspace.json: ${paths.workspaceJson}（确认 --dsh-home / DSH_HOME）`);
  if (!fs.existsSync(paths.sessionsDir)) throw new Error(`找不到 DSH sessions 目录: ${paths.sessionsDir}`);
  return {
    wbHome, dshHome, stateDir, activeWindowMs, dshPaths: paths,
    importRoute: resolveImportRoute(dshHome),
    dshExe: findDshExe(),
    only: args.only ? String(args.only).split(',').map((s) => s.trim()).filter(Boolean) : null,
    titleSync: !args.noTitleSync,
    noDedupe: !!args.noDedupe,
    allowActive: !!args.allowActive,
    contextTriggerTokens: args.contextTrigger ? Number(args.contextTrigger) : undefined,
    contextRetainTokens: args.contextRetain ? Number(args.contextRetain) : undefined,
  };
}

function canonicalDir(p) {
  try {
    const real = fs.realpathSync.native(p);
    return fs.statSync(real).isDirectory() ? real : null;
  } catch { return null; }
}

/** 移动文件/目录；跨卷（EXDEV）时退化为复制 + 删除源，保证「移到备份目录」在任何盘符组合下都成立。 */
function movePath(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  try {
    fs.renameSync(src, dest);
    return;
  } catch (error) {
    if (error.code !== 'EXDEV') throw error;
  }
  fs.cpSync(src, dest, { recursive: true });
  fs.rmSync(src, { recursive: true, force: true });
}

/** 扫 sessions/ 下已有的会话目录。返回 Map<sessionId, {projectKey, dir, file}>。 */
function scanDshSessions(dshHome) {
  const root = dshPaths(dshHome).sessionsDir;
  const map = new Map();
  const emptyProjectDirs = [];
  for (const pk of fs.readdirSync(root)) {
    const p = path.join(root, pk);
    let st;
    try { st = fs.statSync(p); } catch { continue; }
    if (!st.isDirectory()) continue;
    const entries = fs.readdirSync(p).filter((s) => { try { return fs.statSync(path.join(p, s)).isDirectory(); } catch { return false; } });
    if (entries.length === 0) emptyProjectDirs.push(pk);
    for (const seg of entries) {
      // 目录名是 encodeSegment(sessionId)；安全字符集内就是 session-<uuid>
      const sessionId = seg;
      const dir = path.join(p, seg);
      const file = path.join(dir, 'session.v4.jsonl.zstd');
      if (!map.has(sessionId)) map.set(sessionId, { projectKey: pk, dir, file: fs.existsSync(file) ? file : null });
    }
  }
  return { map, emptyProjectDirs };
}

function isDshRunning() {
  if (process.platform !== 'win32') return false;
  try {
    const out = execFileSync('tasklist', ['/FO', 'CSV', '/NH'], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, windowsHide: true });
    return /"DeepSeek Harness\.exe"/i.test(out) || /"dsh\.exe"/i.test(out);
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// 计划：逐会话决定 create / append / skip（只读）
// ---------------------------------------------------------------------------
function buildPlan(env) {
  const now = Date.now();
  const links = loadLinks(env.stateDir);
  const rows = readWbSessions(env.wbHome);
  const idx = buildJsonlIndex(env.wbHome);
  const state = loadWorkspaceState(env.dshHome);
  const inv = validateWorkspaceState(state, env.dshHome);
  if (inv.errors.length > 0) {
    throw new Error(`DSH workspace.json 当前已违反不变量（先修复再导入）：\n  - ${inv.errors.join('\n  - ')}`);
  }
  const dsh = scanDshSessions(env.dshHome);

  // WorkBuddy 工作区显示名来自 spaces.name（不是目录 basename），按 canonical cwd 映射
  const wsNameByCwd = new Map();
  for (const [rawCwd, name] of readWbWorkspaceNames(env.wbHome)) {
    const canon = canonicalDir(rawCwd);
    if (canon) wsNameByCwd.set(canon, name);
  }
  const wsNameOf = (cwd) => wsNameByCwd.get(cwd) || path.win32.basename(cwd) || cwd;

  const actions = [];
  const candidates = []; // 通过基础过滤的会话（带轻量解析结果）
  const skip = (action, reason, extra) => { action.op = 'skip'; action.reason = reason; Object.assign(action, extra || {}); };

  // 第 1 遍：基础过滤 + 轻量解析（轮数 / 位置 / 内容摘要）
  for (const row of rows) {
    const wbId = row.id;
    const action = { wbId, dshId: `session-${wbId}`, rawCwd: row.cwd || '', status: row.status || '' };
    actions.push(action);
    if (env.only && !env.only.some((p) => wbId.startsWith(p))) { skip(action, 'filtered'); continue; }

    const info = idx.get(wbId);
    if (!info || info.size === 0) { skip(action, 'empty-source'); continue; }
    if (row.status === 'working' && !env.allowActive) { skip(action, 'active-working'); continue; }
    const lastTouch = Math.max(info.mtimeMs || 0, Number(row.updated_at) || 0);
    if (!env.allowActive && now - lastTouch < env.activeWindowMs) { skip(action, 'active-recent'); continue; }

    const cwd = canonicalDir(row.cwd);
    if (!cwd) { skip(action, 'cwd-missing', { rawCwd: row.cwd || '' }); continue; }
    action.cwd = cwd;
    action.projectKey = projectKey(cwd);
    action.wsName = wsNameOf(cwd);
    action.wsTitle = workspaceTitle(action.wsName);

    const buf = fs.readFileSync(info.path);
    const parsed = parseSessionBytes(buf);
    action.title = normalizeTitle(pickRawTitle(row, parsed.aiTitle));
    action.turnsTotal = parsed.turns.length;
    action.bytes = buf.length;
    action.updatedAt = Number(row.updated_at) || 0;
    if (parsed.truncatedTail > 0) action.notes = [`源文件末尾有 ${parsed.truncatedTail} 字节未写完的行，已忽略`];
    // 只把「已落定」的轮次计入可同步内容（进行中的末尾轮次留给下次导入/同步）
    const settled = settledTurnsPrefix(parsed, { excludeLastTurn: row.status === 'working' });
    candidates.push({
      action, info, row,
      digest: parsed.contentDigest,
      fps: wbTurnFingerprints(parsed.turns),
      turns: parsed.turns.length,
      completeEnd: parsed.completeEnd,
      prefixDigestNow: sha256(buf.subarray(0, parsed.completeEnd)),
      settledTurns: settled.turns.length,
      settledPending: settled.pendingTurns,
      settledEndOffset: settled.endOffset,
      settledDigestNow: sha256(buf.subarray(0, settled.endOffset)),
    });
  }

  // 第 2 遍：同一对话的副本去重。
  // 判定用「轮次指纹序列」而非精确内容摘要 —— 副本正文内嵌各自 sessionId/请求哈希，
  // 且副本轮数可能不同（前缀关系），逐字节摘要必然失效（详见 lib/fingerprint.mjs）。
  const canonicalOf = new Map(); // aliasWbId -> canonicalWbId
  const aliasesOf = new Map(); // canonicalWbId -> [aliasWbId]
  if (!env.noDedupe) {
    const byCwd = new Map();
    for (const c of candidates) {
      if (!byCwd.has(c.action.cwd)) byCwd.set(c.action.cwd, []);
      byCwd.get(c.action.cwd).push({
        key: c.action.wbId,
        id: c.action.wbId,
        fps: c.fps,
        updatedAt: c.action.updatedAt,
        ref: c,
      });
    }
    for (const list of byCwd.values()) {
      for (const group of groupDuplicates(list)) {
        const { canonical, aliases } = pickCanonical(list, group);
        const canon = list[canonical];
        aliasesOf.set(canon.id, aliases.map((i) => list[i].id));
        for (const i of aliases) canonicalOf.set(list[i].id, canon.id);
      }
    }
  }

  // 第 3 遍：create / append / skip 决策
  for (const c of candidates) {
    const { action, info } = c;
    const wbId = action.wbId;
    const prev = links.sessions[wbId];
    // 已关联的正式条目以其登记的实际 DSH 会话为准：规范副本翻转后，新的正式条目
    // 键（wbId）与最初创建的 DSH 会话 id（session-<旧 wbId>）可以不同。
    if (prev && !prev.aliasOf && prev.dshSessionId) action.dshId = prev.dshSessionId;

    const canonId = canonicalOf.get(wbId);
    if (canonId) {
      if (prev?.aliasOf) { skip(action, 'alias', { aliasOf: prev.aliasOf }); continue; }
      // 历史遗留：此前按精确摘要去重未能识别，已作为正式会话导入过 → 现在需要清理
      if (prev && !prev.aliasOf) {
        skip(action, 'dup-imported', { aliasOf: canonId, dshSessionId: prev.dshSessionId });
        continue;
      }
      skip(action, `dup-of-${canonId.slice(0, 8)}`, { aliasOf: canonId });
      continue;
    }

    if (!prev) {
      if (c.settledTurns === 0) {
        skip(action, c.settledPending > 0 ? 'wb-generating' : 'no-turns', { pendingTurns: c.settledPending });
        continue;
      }
      // 防护：本会话未导入，但同组的某个副本已作为正式会话导入过。
      // 此时再新建会产生第二条记录 —— 必须跳过，交由 dedupe 清理重复项后再统一导入。
      const importedAlias = (aliasesOf.get(wbId) || []).find((id) => {
        const e = links.sessions[id];
        return e && !e.aliasOf && e.dshSessionId;
      });
      if (importedAlias) {
        skip(action, 'alias-already-imported', { aliasOf: importedAlias, dshSessionId: links.sessions[importedAlias].dshSessionId });
        continue;
      }
      const ex = dsh.map.get(action.dshId);
      if (ex) { skip(action, 'id-exists-unlinked', { dshPath: ex.dir }); continue; }
      action.op = 'create';
      action.turnsToSync = c.settledTurns;
      action.pendingTurns = c.settledPending;
      action.wbOffsetBefore = 0;
      action.wbOffsetAfter = c.settledEndOffset;
      action.wbDigestAfter = c.settledDigestNow;
      if (c.settledPending > 0) action.notes = [`另有 ${c.settledPending} 轮正在生成，完成后再同步`];
      continue;
    }

    // 已导入过 → 增量
    if (prev.cwd !== action.cwd) { skip(action, 'cwd-changed', { prevCwd: prev.cwd }); continue; }
    const ex = dsh.map.get(action.dshId);
    if (!ex || !ex.file) { skip(action, 'dsh-file-missing', { dshPath: ex ? ex.dir : null }); continue; }

    let log;
    try { log = readDshLog(fs.readFileSync(ex.file)); } catch (error) { skip(action, 'dsh-unreadable', { error: error.message }); continue; }
    const lastEv = log.events[log.events.length - 1];
    if (!lastEv || lastEv.seq < prev.lastSeq) { skip(action, 'dsh-modified'); continue; }
    // DSH 侧有对话层面的新增（用户在 DSH 继续聊过）时，正向导入不能覆盖/忽略 —— 交给关联双向同步。
    // 仅有元事件（session/title、session/end-seed 等）超出基线时仍可按最新事件序号续接追加。
    const dshDelta = analyzeDshDelta(log.events, prev.lastSeq);
    if (dshDelta.hasConversationChange) { skip(action, 'dsh-modified'); continue; }
    if (log.header.id !== action.dshId || log.header.cwd !== action.cwd) { skip(action, 'dsh-header-mismatch'); continue; }

    const buf = fs.readFileSync(info.path);
    if (buf.length < prev.wbOffset || sha256(buf.subarray(0, prev.wbOffset)) !== prev.wbDigest) { skip(action, 'source-rewritten'); continue; }
    const delta = buf.subarray(prev.wbOffset);
    const dparsed = parseSessionBytes(delta);
    if (dparsed.orphanItems > 0) { skip(action, 'source-mid-turn'); continue; }

    // 只同步已落定的轮次；WorkBuddy 仍在生成的末尾轮次不写入，基线停在它的起点，完成后再同步
    const prefix = settledTurnsPrefix(dparsed, { excludeLastTurn: c.row?.status === 'working' });
    const newTurns = prefix.turns.length;
    const titleChanged = env.titleSync && action.title && action.title !== prev.title;
    if (newTurns === 0 && !titleChanged) {
      skip(action, prefix.pendingTurns > 0 ? 'wb-generating' : 'up-to-date', { pendingTurns: prefix.pendingTurns });
      continue;
    }

    action.op = 'append';
    action.turnsToSync = newTurns;
    action.pendingTurns = prefix.pendingTurns;
    action.titleChanged = !!titleChanged;
    action.wbOffsetBefore = prev.wbOffset;
    action.wbOffsetAfter = prev.wbOffset + prefix.endOffset;
    action.wbDigestAfter = sha256(buf.subarray(0, action.wbOffsetAfter));
    action.prevTurns = prev.turns;
    action.prevLastSeq = lastEv.seq;
    action.prevLastTime = Math.max(Number(prev.lastTime) || 0, Number(lastEv.time) || 0);
  }

  // 工作区聚合（新增哪些、复用哪些）
  const wsByPath = new Map();
  for (const [id, ws] of Object.entries(state.tables.workspaces)) {
    const dir = workspaceDirOf(state, ws);
    if (dir) wsByPath.set(dir, id);
  }
  const workspacePlan = new Map();
  for (const a of actions) {
    if (a.op === 'skip') continue;
    if (!a.cwd) continue;
    if (!workspacePlan.has(a.cwd)) {
      workspacePlan.set(a.cwd, {
        cwd: a.cwd, projectKey: a.projectKey, existingId: wsByPath.get(a.cwd) || null,
        wsName: a.wsName, title: a.wsTitle, sessions: [],
      });
    }
    workspacePlan.get(a.cwd).sessions.push(a.dshId);
  }

  const totals = {
    wbLive: rows.length,
    create: actions.filter((a) => a.op === 'create').length,
    append: actions.filter((a) => a.op === 'append').length,
    skip: actions.filter((a) => a.op === 'skip').length,
    newWorkspaces: [...workspacePlan.values()].filter((w) => !w.existingId).length,
    reusedWorkspaces: [...workspacePlan.values()].filter((w) => w.existingId).length,
    aliasLinked: [...aliasesOf.values()].reduce((n, list) => n + list.length, 0),
  };
  const skipReasons = {};
  for (const a of actions) if (a.op === 'skip') skipReasons[a.reason] = (skipReasons[a.reason] || 0) + 1;
  totals.skipReasons = skipReasons;

  return {
    generatedAt: new Date().toISOString(), totals, actions, workspacePlan: [...workspacePlan.values()],
    aliasesOf: Object.fromEntries(aliasesOf), canonicalOf: Object.fromEntries(canonicalOf), links, dsh, inv,
  };
}

// ---------------------------------------------------------------------------
// 物化：把计划里的 create/append 转成具体事件
// ---------------------------------------------------------------------------
function materialize(env, action, resolveImageWithMap) {
  const idx = buildJsonlIndex(env.wbHome); // 小索引；此处重新定位文件
  const info = idx.get(action.wbId);
  if (!info) throw new Error(`源文件消失: ${action.wbId}`);
  const buf = fs.readFileSync(info.path);
  const imgMap = new Map();
  const resolve = (ref) => {
    const r = resolveImageWithMap(ref);
    if (r && r.ok) imgMap.set(r.sha256, r);
    return r;
  };

  const route = env.importRoute || resolveImportRoute(env.dshHome);

  if (action.op === 'create') {
    // 只转换计划确认过的已落定前缀（按计划时的边界切片，避免生成中的内容漂移）
    const boundary = Number.isFinite(action.wbOffsetAfter) ? Math.min(action.wbOffsetAfter, buf.length) : buf.length;
    const parsed = parseSessionBytes(buf.subarray(0, boundary));
    const conv = convertTurns({
      turns: parsed.turns, startTurn: 0, startSeq: 0, startTime: 0, title: action.title, titleAfterFirst: true,
      resolveImage: resolve, provider: route.provider, model: route.model,
    });
    const events = withEndSeed(conv.events, conv.nextSeq, conv.lastTime);
    const header = buildSessionHeader({
      id: action.dshId, cwd: action.cwd, createdAt: events[0]?.time ?? Date.now(),
    });
    return { header, newEvents: events, fullEvents: events, conv, imgMap, titleEvent: null };
  }

  // append
  const existingBuf = fs.readFileSync(action.dshFile);
  const existing = readDshLog(existingBuf);
  const boundary = Number.isFinite(action.wbOffsetAfter) ? Math.min(action.wbOffsetAfter, buf.length) : buf.length;
  const delta = buf.subarray(action.wbOffsetBefore, boundary);
  const dparsed = parseSessionBytes(delta);
  const conv = convertTurns({
    turns: dparsed.turns, startTurn: action.prevTurns, startSeq: action.prevLastSeq + 1, startTime: action.prevLastTime,
    resolveImage: resolve, provider: route.provider, model: route.model,
  });
  const newEvents = [...conv.events];
  let nextSeq = conv.nextSeq;
  let titleEvent = null;
  if (action.titleChanged) {
    titleEvent = { type: 'session/title', seq: nextSeq, time: conv.lastTime, data: { title: action.title, messageSeqs: [], source: { kind: 'user' } } };
    nextSeq += 1;
    newEvents.push(titleEvent);
  }
  newEvents.push({ type: 'session/end-seed', seq: nextSeq, time: conv.lastTime, data: {} });
  return { header: existing.header, newEvents, fullEvents: [...existing.events, ...newEvents], conv, imgMap, titleEvent };
}

// ---------------------------------------------------------------------------
// 输出
// ---------------------------------------------------------------------------
function printPlan(plan) {
  const { totals, actions } = plan;
  console.log(`WorkBuddy 会话 ${totals.wbLive} 条；将新增 ${totals.create}，追加 ${totals.append}，跳过 ${totals.skip}（其中跨账号同对话副本 ${totals.aliasLinked} 条只登记别名）；新增工作区 ${totals.newWorkspaces}，复用 ${totals.reusedWorkspaces}`);
  console.log(`跳过原因: ${Object.entries(totals.skipReasons).map(([k, v]) => `${k}=${v}`).join(', ') || '无'}`);
  for (const w of plan.workspacePlan) {
    console.log(`\n[工作区] ${w.title}  ← ${w.cwd}  (${w.existingId ? `复用 ${w.existingId.slice(0, 8)}…` : '新建'})`);
    for (const sid of w.sessions) {
      const a = actions.find((x) => x.dshId === sid);
      const label = a.op === 'create' ? `新增 ${a.turnsToSync} 轮` : `追加 ${a.turnsToSync} 轮${a.titleChanged ? ' + 改标题' : ''}`;
      console.log(`   • ${a.dshId.slice(8, 16)}…  ${label}  ${a.bytes} B  「${a.title || '(无标题)'}」`);
    }
  }
  const skipped = actions.filter((a) => a.op === 'skip' && a.reason !== 'filtered');
  const show = skipped.filter((a) => !['up-to-date'].includes(a.reason));
  if (show.length) {
    console.log('\n[跳过]');
    for (const a of show.slice(0, 40)) console.log(`   - ${a.wbId.slice(0, 8)}… ${a.reason}${a.rawCwd ? ` (${a.rawCwd})` : ''}`);
    if (show.length > 40) console.log(`   … 其余 ${show.length - 40} 条省略`);
  }
}

function table(rows, headers) {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => String(r[i] ?? '').length)));
  const line = (cells) => cells.map((c, i) => String(c ?? '').padEnd(widths[i])).join('  ');
  console.log(line(headers));
  console.log(widths.map((w) => '-'.repeat(w)).join('  '));
  for (const r of rows) console.log(line(r));
}

// ---------------------------------------------------------------------------
// sync --apply
// ---------------------------------------------------------------------------
function applySync(env, plan, args) {
  if (isDshRunning()) throw new Error(`检测到 DeepSeek Harness 正在运行。${'请先完全退出 DSH（含托盘/后台）再同步，避免它用内存状态覆盖 workspace.json。'}`);

  const runId = newRunId();
  const { backupsDir, linksFile } = statePaths(env.stateDir);
  const backupRoot = path.join(backupsDir, runId);
  fs.mkdirSync(path.join(backupRoot, 'append'), { recursive: true });
  const backupManifest = {
    runId, createdAt: new Date().toISOString(),
    wbHome: env.wbHome, dshHome: env.dshHome,
    workspaceBackup: path.join(backupRoot, 'workspace.json'),
    linksBackup: path.join(backupRoot, 'links.json'),
    createdDirs: [], appended: [], createdAttachments: [], sessions: [], projcache: [],
  };
  fs.copyFileSync(env.dshPaths.workspaceJson, backupManifest.workspaceBackup);
  if (fs.existsSync(linksFile)) fs.copyFileSync(linksFile, backupManifest.linksBackup);
  const manifestPath = path.join(backupRoot, 'backup-manifest.json');
  const flushManifest = () => fs.writeFileSync(manifestPath, JSON.stringify(backupManifest, null, 2));
  flushManifest();

  const state = loadWorkspaceState(env.dshHome);
  const links = plan.links;
  const resolveImage = makeImageResolver(env.wbHome);
  const route = env.importRoute || resolveImportRoute(env.dshHome);
  const contextOpts = { route, triggerTokens: env.contextTriggerTokens, retainTokens: env.contextRetainTokens };
  const now = new Date().toISOString();

  const succeeded = [];
  const failed = [];
  const warnings = [];

  for (const action of plan.actions) {
    if (action.op !== 'create' && action.op !== 'append') continue;
    let mat;
    try {
      if (action.op === 'append') {
        const ex = plan.dsh.map.get(action.dshId);
        action.dshFile = ex.file;
      }
      mat = materialize(env, action, resolveImage);

      // 活跃上下文超预算时追加 DSH 原生压缩检查点（保留完整日志，只替换 surface 前缀）
      if (env.contextFit !== false) {
        const cp = buildContextCheckpoint(mat.header, mat.fullEvents, contextOpts);
        if (cp) {
          mat.newEvents = [...mat.newEvents, ...cp.events];
          mat.fullEvents = [...mat.fullEvents, ...cp.events];
        }
      }

      // 官方校验（写前）
      if (env.dshExe) {
        const result = validateSessionLogs(env.dshExe, [{ id: action.wbId, header: mat.header, events: mat.fullEvents }]);
        const verdict = result.get(action.wbId);
        if (!verdict || !verdict.ok) throw new Error(`DSH 校验拒绝: ${verdict ? verdict.error : 'validator 无结果'}`);
      } else {
        warnings.push('未找到 DSH 可执行文件，跳过官方 validateSessionLog（仅做本地结构检查）');
      }

      // 附件
      const images = [];
      for (const r of mat.imgMap.values()) {
        const blobBuf = fs.readFileSync(r.blobPath);
        const ensured = ensureAttachment(env.dshHome, blobBuf, r.sha256);
        if (ensured.created) backupManifest.createdAttachments.push(ensured.path);
        images.push(r.sha256);
      }

      if (action.op === 'create') {
        const dir = sessionDir(env.dshHome, action.cwd, action.dshId);
        if (fs.existsSync(dir)) throw new Error(`目标目录已存在（意外）: ${dir}`);
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, 'session.v4.jsonl.zstd');
        const tmp = `${file}.tmp-${process.pid}`;
        fs.writeFileSync(tmp, encodeDshLog(mat.header, mat.newEvents));
        fs.renameSync(tmp, file);
        backupManifest.createdDirs.push(dir);
      } else {
        const ex = plan.dsh.map.get(action.dshId);
        const backup = path.join(backupRoot, 'append', `${action.wbId}.zstd`);
        fs.copyFileSync(ex.file, backup);
        fs.appendFileSync(ex.file, encodeEventsAppend(mat.newEvents));
        backupManifest.appended.push({ target: ex.file, backup });
      }

      // 更新 links（内存中；最后统一落盘）
      const lastEvent = mat.newEvents[mat.newEvents.length - 1];

      // 投影缓存：DSH 侧栏只从缓存读 title，不读日志；不写这里导入的会话会显示「未命名」，
      // 直到用户点开它、DSH 折叠日志后把检查点写回缓存为止。
      if (action.title) {
        const pc = writeTitleCheckpoint(env.dshHome, { header: mat.header, lastSeq: lastEvent.seq, title: action.title });
        backupManifest.projcache.push({ dshId: action.dshId, action: pc.action, file: pc.file, backup: pc.backup || null });
      } else {
        warnings.push(`会话 ${action.dshId} 没有可用标题，未写投影缓存（DSH 侧栏会显示未命名）`);
      }
      const totalEvents = mat.fullEvents.length;
      const prevEntry = links.sessions[action.wbId];
      links.sessions[action.wbId] = {
        dshSessionId: action.dshId,
        cwd: action.cwd,
        projectKey: action.projectKey,
        title: action.title,
        turns: (action.op === 'create' ? 0 : action.prevTurns) + action.turnsToSync,
        lastSeq: lastEvent.seq,
        lastTime: Number(lastEvent.time) || mat.conv.lastTime,
        events: totalEvents,
        wbOffset: action.wbOffsetAfter,
        wbDigest: action.wbDigestAfter,
        wbUpdatedAt: action.wbUpdatedAt || null,
        importedAt: prevEntry?.importedAt || now,
        syncedAt: now,
      };
      backupManifest.sessions.push({ wbId: action.wbId, dshId: action.dshId, op: action.op });
      appendRunLog(env.stateDir, { runId, event: `session_${action.op}`, wbId: action.wbId, dshId: action.dshId, events: totalEvents });
      succeeded.push(action);
      flushManifest();
    } catch (error) {
      failed.push({ wbId: action.wbId, op: action.op, error: error.message });
      appendRunLog(env.stateDir, { runId, event: 'session_failed', wbId: action.wbId, op: action.op, error: error.message });
      flushManifest();
    }
  }

  // 工作区登记
  const wsV3 = isWorkspaceV3(state);
  const wsByPath = new Map();
  for (const [id, ws] of Object.entries(state.tables.workspaces)) {
    const dir = workspaceDirOf(state, ws);
    if (dir) wsByPath.set(dir, id);
  }
  let wsChanged = false;
  for (const action of succeeded) {
    let wsId = wsByPath.get(action.cwd);
    if (!wsId) {
      wsId = crypto.randomUUID();
      state.global.workspaceIds.push(wsId);
      const wsTitle = action.wsTitle || workspaceTitle(path.win32.basename(action.cwd) || action.cwd);
      if (wsV3) {
        // v3：目录路径放在 environments 表，workspace 只引用 defaultEnvironmentId
        const envId = crypto.randomUUID();
        state.tables.environments = state.tables.environments || {};
        state.tables.environments[envId] = {
          resources: [{ kind: 'dir', path: action.cwd }], createdAt: now, updatedAt: now,
        };
        state.tables.workspaces[wsId] = {
          title: wsTitle, defaultEnvironmentId: envId, sessionIds: [], createdAt: now, updatedAt: now,
        };
      } else {
        state.tables.workspaces[wsId] = {
          path: action.cwd, title: wsTitle, sessionIds: [], createdAt: now, updatedAt: now,
        };
      }
      wsByPath.set(action.cwd, wsId);
      wsChanged = true;
    }
    const ws = state.tables.workspaces[wsId];
    if (!ws.sessionIds.includes(action.dshId)) {
      ws.sessionIds.push(action.dshId);
      ws.updatedAt = now;
      wsChanged = true;
    }
    links.sessions[action.wbId].workspaceId = wsId;
  }
  if (wsChanged) {
    const inv = validateWorkspaceState(state, env.dshHome);
    if (inv.errors.length > 0) throw new Error(`写入前 workspace.json 不变量校验失败，已中止 workspace 更新：\n  - ${inv.errors.join('\n  - ')}`);
    writeJsonAtomic(env.dshPaths.workspaceJson, state);
    appendRunLog(env.stateDir, { runId, event: 'workspace_updated' });
  }
  flushManifest();
  // 跨账号同对话副本：只登记别名指向正式条目，不新建 DSH 会话。
  // 规范副本翻转时把旧正式条目的基线按已同步轮数重算到新副本文件上（旧副本降为别名），
  // 绝不把正式条目降级成别名，也绝不留下互指别名（详见 lib/alias-links.mjs）。
  const rebaseBaseline = (oldEntry, oldFormalWb, canonWb) => {
    try {
      const index = buildJsonlIndex(env.wbHome);
      const oldInfo = index.get(oldFormalWb);
      const newInfo = index.get(canonWb);
      if (!oldInfo || !newInfo) return null;
      const turns = Number(oldEntry.turns);
      if (!Number.isFinite(turns) || turns < 0) return null;
      const oldBuf = fs.readFileSync(oldInfo.path);
      const newBuf = fs.readFileSync(newInfo.path);
      const oldParsed = parseSessionBytes(oldBuf);
      const newParsed = parseSessionBytes(newBuf);
      if (oldParsed.turns.length < turns || newParsed.turns.length < turns) return null;
      // 前半段必须是同一对话（轮次指纹逐一相同），否则不能把基线挪用过去
      const oldFps = wbTurnFingerprints(oldParsed.turns.slice(0, turns));
      const newFps = wbTurnFingerprints(newParsed.turns.slice(0, turns));
      for (let i = 0; i < turns; i += 1) if (oldFps[i] !== newFps[i]) return null;
      const offset = turns === 0 ? 0 : newParsed.turns[turns - 1].endOffset;
      if (!Number.isFinite(offset) || offset > newBuf.length) return null;
      return { wbOffset: offset, wbDigest: sha256(newBuf.subarray(0, offset)), wbUpdatedAt: null };
    } catch {
      return null;
    }
  };
  let aliasCount = 0;
  for (const [canonWb, aliases] of Object.entries(plan.aliasesOf || {})) {
    if (!links.sessions[canonWb]) continue;
    const titleOf = (wbId) => plan.actions.find((x) => x.wbId === wbId)?.title || links.sessions[wbId]?.title;
    const res = reconcileAliasGroup(links.sessions, canonWb, aliases, { titleOf, rebaseBaseline });
    aliasCount += res.aliasCount;
    if (res.migratedFrom) {
      appendRunLog(env.stateDir, { runId, event: 'alias_rebased', from: res.migratedFrom, to: canonWb, dshId: links.sessions[res.target]?.dshSessionId });
    }
  }
  saveLinks(env.stateDir, links);
  backupManifest.finishedAt = new Date().toISOString();
  flushManifest();
  appendRunLog(env.stateDir, { runId, event: 'run_finished', ok: succeeded.length, failed: failed.length });

  return { runId, backupRoot, succeeded, failed, warnings, aliasCount };
}

// ---------------------------------------------------------------------------
// verify
// ---------------------------------------------------------------------------
function verify(env, args) {
  const state = loadWorkspaceState(env.dshHome);
  const inv = validateWorkspaceState(state, env.dshHome);
  const links = loadLinks(env.stateDir);
  const scan = scanDshSessions(env.dshHome);
  const errors = [...inv.errors];
  const warnings = [...inv.warnings];
  const checked = [];
  const jobs = [];

  const registered = new Set();
  for (const ws of Object.values(state.tables.workspaces)) for (const sid of ws.sessionIds) registered.add(sid);
  const importedIds = new Set(Object.values(links.sessions).map((s) => s.dshSessionId));

  const targets = new Set(args.all ? [...scan.map.keys()].filter((k) => scan.map.get(k).file) : Object.values(links.sessions).map((s) => s.dshSessionId));
  for (const sid of targets) {
    const ex = scan.map.get(sid);
    if (!ex || !ex.file) { errors.push(`会话 ${sid} 没有磁盘文件`); continue; }
    let log;
    try { log = readDshLog(fs.readFileSync(ex.file)); } catch (error) { errors.push(`会话 ${sid} 日志解码失败: ${error.message}`); continue; }
    if (log.header.id !== sid) errors.push(`会话 ${sid} header.id=${log.header.id} 与目录不一致`);
    const pkExpected = projectKey(log.header.cwd || '');
    if (pkExpected !== ex.projectKey) errors.push(`会话 ${sid} cwd 与所在项目目录不一致: ${ex.projectKey} != ${pkExpected}`);
    jobs.push({ id: sid, header: log.header, events: log.events });

    // 投影缓存：DSH 侧栏只读这里的 title，缺失或不匹配就会显示「未命名」
    let cachedTitle = null;
    if (importedIds.has(sid)) {
      const titleEv = log.events.findLast((e) => e.type === 'session/title');
      const expected = titleEv?.data?.title ?? null;
      const pc = checkTitleCheckpoint(env.dshHome, log.header, expected);
      if (pc.ok) cachedTitle = pc.title;
      else errors.push(`会话 ${sid} 投影缓存标题不可用（DSH 侧栏会显示未命名）: ${pc.reason}${pc.actual ? `（缓存值 ${pc.actual}）` : ''}`);
    }

    if (importedIds.has(sid)) {
      const fit = inspectContextFit(log.events);
      if (fit.legacyProviderEvents > 0) {
        errors.push(`会话 ${sid} 仍有 ${fit.legacyProviderEvents} 条未注册 provider ${LEGACY_PROVIDER}（运行 repair 修复，否则 compact 会失败）`);
      }
      if (fit.activeTokens > 900_000) {
        errors.push(`会话 ${sid} 活跃上下文约 ${fit.activeTokens} tokens，超出模型安全预算（运行 repair 追加压缩检查点）`);
      }
    }

    // 附件引用
    let images = 0;
    for (const ev of log.events) {
      const blocks = ev.type === 'user/message' ? ev.data?.content : ev.data?.message?.content;
      if (!Array.isArray(blocks)) continue;
      for (const b of blocks) {
        if (b && b.type === 'image' && b.attachment?.attachmentId?.startsWith('sha256:')) {
          images += 1;
          const hash = b.attachment.attachmentId.slice('sha256:'.length);
          if (!attachmentExists(env.dshHome, hash)) errors.push(`会话 ${sid} 引用了不存在的附件 ${hash.slice(0, 12)}…`);
        }
      }
    }
    checked.push({
      sid, cwd: log.header.cwd, events: log.events.length, images,
      registered: registered.has(sid), frames: log.frameCount, title: cachedTitle,
    });
  }

  if (env.dshExe && jobs.length) {
    const results = validateSessionLogs(env.dshExe, jobs);
    for (const job of jobs) {
      const v = results.get(job.id);
      if (!v || !v.ok) errors.push(`validateSessionLog 拒绝 ${job.id}: ${v ? v.error : 'validator 无结果'}`);
    }
  } else if (jobs.length) {
    warnings.push('未找到 DSH 可执行文件，未执行官方 validateSessionLog');
  }

  // 重复会话检测：同一 cwd 下指纹序列存在前缀包含关系即为同一对话的多条记录。
  // 这是防止重复导入复发的守门检查 —— 只要出现就直接判错误。
  const duplicates = [];
  {
    const byCwd = new Map();
    for (const job of jobs) {
      const cwd = job.header.cwd || '';
      if (!byCwd.has(cwd)) byCwd.set(cwd, []);
      byCwd.get(cwd).push({ id: job.id, fps: dshTurnFingerprints(job.events), updatedAt: Number(job.header.createdAt) || 0 });
    }
    for (const [cwd, list] of byCwd) {
      for (const group of groupDuplicates(list)) {
        const { canonical, aliases } = pickCanonical(list, group);
        duplicates.push({
          cwd,
          canonical: list[canonical].id,
          duplicates: aliases.map((i) => list[i].id),
          turns: [list[canonical].fps.length, ...aliases.map((i) => list[i].fps.length)],
        });
      }
    }
  }
  for (const d of duplicates) {
    errors.push(
      `重复导入：cwd=${d.cwd} 下 ${d.duplicates.length + 1} 条记录实为同一对话（规范 ${d.canonical.slice(0, 16)}…，重复 ${d.duplicates.map((x) => x.slice(0, 16) + '…').join(', ')}）`,
    );
  }

  // 映射对账
  for (const [wbId, entry] of Object.entries(links.sessions)) {
    const ex = scan.map.get(entry.dshSessionId);
    if (!ex || !ex.file) errors.push(`links 登记的 ${wbId} 对应会话文件不存在`);
  }
  // 别名链完整性：每个别名都必须能沿 aliasOf 解析到组内唯一的正式条目（防互指/成环/悬空）
  for (const [wbId, entry] of Object.entries(links.sessions)) {
    if (!entry || !entry.aliasOf) continue;
    if (!resolveFormalKey(links.sessions, wbId)) {
      errors.push(`links 别名 ${wbId.slice(0, 8)}… 指向无效（aliasOf=${String(entry.aliasOf).slice(0, 8)}…）：成环或找不到正式条目`);
    }
  }

  return { ok: errors.length === 0, errors, warnings, checked, duplicates, emptyProjectDirs: scan.emptyProjectDirs };
}

function printVerify(report) {
  console.log(`校验 ${report.checked.length} 个会话；错误 ${report.errors.length}，警告 ${report.warnings.length}`);
  if (report.checked.length) {
    table(report.checked.slice(0, 15).map((c) => [c.sid.slice(0, 16), c.events, c.images, c.frames, c.registered ? 'Y' : 'N', c.title || '', c.cwd]), ['session', 'events', 'imgs', 'frames', 'reg', 'title', 'cwd']);
    if (report.checked.length > 15) console.log(`… 其余 ${report.checked.length - 15} 个省略`);
  }
  for (const w of report.warnings.slice(0, 10)) console.log(`! ${w}`);
  for (const e of report.errors.slice(0, 20)) console.log(`✗ ${e}`);
  if (report.duplicates?.length) {
    console.log(`\n重复会话组 ${report.duplicates.length} 个：`);
    for (const d of report.duplicates.slice(0, 10)) {
      console.log(`  ${d.cwd}`);
      console.log(`    保留 ${d.canonical.slice(0, 20)}…  轮数 ${d.turns[0]}`);
      d.duplicates.forEach((x, i) => console.log(`    重复 ${x.slice(0, 20)}…  轮数 ${d.turns[i + 1]}`));
    }
  }
}

// ---------------------------------------------------------------------------
// rollback
// ---------------------------------------------------------------------------
function rollback(env, runId) {
  if (!runId) throw new Error('用法: rollback --run=<runId>');
  const root = path.join(statePaths(env.stateDir).backupsDir, runId);
  const manifest = readJson(path.join(root, 'backup-manifest.json'));
  if (isDshRunning()) throw new Error('DSH 正在运行，先退出再回滚');
  const removedDir = path.join(root, 'removed');
  fs.mkdirSync(removedDir, { recursive: true });
  // 追加过的会话文件先恢复原样
  for (const item of manifest.appended) {
    fs.copyFileSync(item.backup, item.target);
  }
  // 新建的会话目录：不物理删除，挪进 removed/
  for (const dir of manifest.createdDirs) {
    if (!fs.existsSync(dir)) continue;
    const dest = path.join(removedDir, path.basename(path.dirname(dir)), path.basename(dir));
    movePath(dir, dest);
  }
  fs.copyFileSync(manifest.workspaceBackup, env.dshPaths.workspaceJson);
  if (fs.existsSync(manifest.linksBackup)) fs.copyFileSync(manifest.linksBackup, statePaths(env.stateDir).linksFile);
  else if (fs.existsSync(statePaths(env.stateDir).linksFile)) fs.rmSync(statePaths(env.stateDir).linksFile);
  appendRunLog(env.stateDir, { runId, event: 'rollback' });
  return { runId, restoredAppends: manifest.appended.length, removedCreated: manifest.createdDirs.length, workspaceRestored: true };
}

// ---------------------------------------------------------------------------
// purge：移除本工具导入的全部会话 / 工作区 / 投影缓存（全部移入备份目录，可恢复）
// ---------------------------------------------------------------------------
function purge(env) {
  if (isDshRunning()) throw new Error('DSH 正在运行，先完全退出（含托盘/后台）再 purge');
  const { backupsDir, linksFile } = statePaths(env.stateDir);
  const runId = newRunId();
  const root = path.join(backupsDir, runId);
  const removedRoot = path.join(root, 'removed');
  fs.mkdirSync(removedRoot, { recursive: true });

  const state = loadWorkspaceState(env.dshHome);
  const links = loadLinks(env.stateDir);
  const scan = scanDshSessions(env.dshHome);
  const now = new Date().toISOString();

  fs.copyFileSync(env.dshPaths.workspaceJson, path.join(root, 'workspace.json'));
  if (fs.existsSync(linksFile)) fs.copyFileSync(linksFile, path.join(root, 'links.json'));

  const imported = Object.entries(links.sessions).filter(([, e]) => !e.aliasOf);
  const sessionIds = new Set(imported.map(([, e]) => e.dshSessionId));
  const workspaceIds = new Set(imported.map(([, e]) => e.workspaceId).filter(Boolean));

  // 移除前各 project 目录的会话数：只清理「本次 purge 导致变空」的目录，既有空目录不动
  const beforeCount = new Map();
  for (const [, ex] of scan.map) beforeCount.set(ex.projectKey, (beforeCount.get(ex.projectKey) || 0) + 1);

  const manifest = {
    runId, createdAt: now, dshHome: env.dshHome, stateDir: env.stateDir,
    workspaceBackup: path.join(root, 'workspace.json'),
    linksBackup: fs.existsSync(linksFile) ? path.join(root, 'links.json') : null,
    sessions: [], projcache: [], workspacesRemoved: [], workspacesTouched: [], emptyProjectDirsRemoved: [],
  };

  // 1) 会话目录 + 投影缓存 → 移入 removed/（不物理删除）
  for (const [wbId, entry] of imported) {
    const ex = scan.map.get(entry.dshSessionId);
    if (ex?.dir && fs.existsSync(ex.dir)) {
      const dest = path.join(removedRoot, 'sessions', ex.projectKey, path.basename(ex.dir));
      movePath(ex.dir, dest);
      manifest.sessions.push({ wbId, dshId: entry.dshSessionId, from: ex.dir, to: dest });
    }
    const pc = projcacheFile(env.dshHome, entry.dshSessionId);
    if (fs.existsSync(pc)) {
      const dest = path.join(removedRoot, 'projcache', path.basename(pc));
      movePath(pc, dest);
      manifest.projcache.push({ dshId: entry.dshSessionId, from: pc, to: dest });
    }
  }

  // 2) workspace.json：摘掉导入会话；只剩导入会话的工作区整条删除
  for (const [wsId, ws] of Object.entries(state.tables.workspaces)) {
    const before = ws.sessionIds.length;
    ws.sessionIds = ws.sessionIds.filter((sid) => !sessionIds.has(sid));
    if (ws.sessionIds.length !== before) { ws.updatedAt = now; manifest.workspacesTouched.push(wsId); }
    if (ws.sessionIds.length === 0 && workspaceIds.has(wsId)) {
      delete state.tables.workspaces[wsId];
      state.global.workspaceIds = state.global.workspaceIds.filter((id) => id !== wsId);
      manifest.workspacesRemoved.push({ wsId, path: workspaceDirOf(state, ws), title: ws.title });
      // v3：一并删除不再被任何 workspace 引用的 environment
      const envId = ws.defaultEnvironmentId;
      if (envId && state.tables.environments?.[envId]
        && !Object.values(state.tables.workspaces).some((w) => w.defaultEnvironmentId === envId)) {
        delete state.tables.environments[envId];
      }
    }
  }
  state.global.archivedSessionIds = (state.global.archivedSessionIds || []).filter((sid) => !sessionIds.has(sid));
  state.global.pinnedSessionIds = (state.global.pinnedSessionIds || []).filter((sid) => !sessionIds.has(sid));
  if (state.global.defaultWorkspaceId && !state.tables.workspaces[state.global.defaultWorkspaceId]) {
    state.global.defaultWorkspaceId = state.global.workspaceIds[0] || null;
  }

  const inv = validateWorkspaceState(state, env.dshHome);
  if (inv.errors.length > 0) throw new Error(`purge 后 workspace.json 不变量校验失败，已中止写入：\n  - ${inv.errors.join('\n  - ')}`);
  writeJsonAtomic(env.dshPaths.workspaceJson, state);

  // 3) links 清空（保留文件，重新导入从零开始）
  links.sessions = {};
  links.updatedAt = now;
  saveLinks(env.stateDir, links);

  // 4) 清理本次 purge 导致变空的 project 目录
  for (const [pk, count] of beforeCount) {
    if (count === 0) continue;
    const dir = path.join(env.dshPaths.sessionsDir, pk);
    let entries = [];
    try { entries = fs.readdirSync(dir); } catch { continue; }
    if (entries.length === 0) {
      try { fs.rmdirSync(dir); manifest.emptyProjectDirsRemoved.push(pk); } catch { /* 非空则保留 */ }
    }
  }

  fs.writeFileSync(path.join(root, 'purge-manifest.json'), JSON.stringify(manifest, null, 2));
  appendRunLog(env.stateDir, { runId, event: 'purge', sessions: manifest.sessions.length, workspaces: manifest.workspacesRemoved.length });
  return { runId, backupRoot: root, ...manifest };
}

// ---------------------------------------------------------------------------
// dedupe：清理 DSH 侧「同一对话的多条记录」
// ---------------------------------------------------------------------------
// 为什么需要独立命令：plan 的去重只作用于通过基础过滤的候选会话，
// 而 dsh-modified / active-recent / active-working 的会话在去重前就被跳过了 ——
// 它们的重复记录永远不会被 plan 识别。dedupe 直接扫 DSH 磁盘上的全部会话，
// 按轮次指纹分组后移除多余副本，与 WorkBuddy 侧过滤无关。
function dedupe(env, args) {
  const state = loadWorkspaceState(env.dshHome);
  const scan = scanDshSessions(env.dshHome);
  const links = loadLinks(env.stateDir);
  const { backupsDir, linksFile } = statePaths(env.stateDir);
  const now = new Date().toISOString();

  // 只处理本工具导入的会话，绝不碰 DSH 原生会话
  const importedIds = new Set(Object.values(links.sessions).map((s) => s.dshSessionId));
  // 规范副本的选择必须与 plan 完全一致：plan 用 WorkBuddy 侧的 updated_at，
  // 若这里改用 DSH header.createdAt，会选出一条与 plan 不同的 canonical ——
  // 删掉的恰好是 plan 认为要保留的那条（2026-12-15 实际踩到）。
  const wbUpdatedAt = new Map();
  try {
    for (const row of readWbSessions(env.wbHome)) wbUpdatedAt.set(row.id, Number(row.updated_at) || 0);
  } catch { /* 读不到就退化为 DSH 侧时间，仍保持可运行 */ }
  const updatedAtOf = (sid, fallback) => {
    const wbId = sid.startsWith('session-') ? sid.slice('session-'.length) : null;
    const v = wbId ? wbUpdatedAt.get(wbId) : undefined;
    return v || Number(fallback) || 0;
  };

  // 以 plan 的判定为权威：plan 基于 WorkBuddy 源文件计算 canonical。
  // dedupe 若自行重算，可能选出与 plan 不同的 canonical，删掉 plan 认为要保留的那条，
  // 之后 plan 就会报 dsh-file-missing（2026-12-15 实际踩到）。
  let planCanonicalOf = new Map();
  let planAliasesOf = new Map();
  try {
    const p = buildPlan(env);
    planCanonicalOf = p.canonicalOf || new Map();
    planAliasesOf = p.aliasesOf || new Map();
  } catch { /* plan 失败时退化为自行判定 */ }

  const byCwd = new Map();
  for (const [sid, ex] of scan.map) {
    if (!ex.file) continue;
    if (!importedIds.has(sid)) continue;
    let log;
    try { log = readDshLog(fs.readFileSync(ex.file)); } catch { continue; }
    const fps = dshTurnFingerprints(log.events);
    if (fps.length === 0) continue; // 无用户消息，不参与判定
    const cwd = log.header.cwd || '';
    if (!byCwd.has(cwd)) byCwd.set(cwd, []);
    byCwd.get(cwd).push({
      id: sid,
      fps,
      updatedAt: updatedAtOf(sid, log.header.createdAt),
      dir: ex.dir,
      projectKey: ex.projectKey,
    });
  }

  const groups = [];
  for (const [cwd, list] of byCwd) {
    for (const group of groupDuplicates(list)) {
      let { canonical, aliases } = pickCanonical(list, group);
      // 若 plan 已对这组给出权威判定（基于 WorkBuddy 源），一律以 plan 为准，
      // 否则 dedupe 可能删掉 plan 认为要保留的那条会话。
      const planCanon = group
        .map((i) => list[i].id)
        .find((sid) => {
          const wbId = sid.startsWith('session-') ? sid.slice('session-'.length) : null;
          return wbId && planCanonicalOf[wbId] === undefined;
        });
      if (planCanon) {
        const idx = group.find((i) => list[i].id === planCanon);
        if (idx !== undefined && idx !== canonical) {
          aliases = group.filter((i) => i !== idx);
          canonical = idx;
        }
      }
      groups.push({
        cwd,
        canonical: list[canonical],
        duplicates: aliases.map((i) => list[i]),
      });
    }
  }

  const plan = {
    groups: groups.map((g) => ({
      cwd: g.cwd,
      keep: g.canonical.id,
      keepTurns: g.canonical.fps.length,
      remove: g.duplicates.map((d) => ({ id: d.id, turns: d.fps.length })),
    })),
    totalRemove: groups.reduce((n, g) => n + g.duplicates.length, 0),
  };

  if (!args.apply) return { ...plan, applied: false };
  if (isDshRunning()) throw new Error('DSH 正在运行，先完全退出（含托盘/后台）再 dedupe --apply');
  if (plan.totalRemove === 0) return { ...plan, applied: true, runId: null };

  const runId = newRunId();
  const root = path.join(backupsDir, runId);
  const removedRoot = path.join(root, 'removed');
  fs.mkdirSync(removedRoot, { recursive: true });
  fs.copyFileSync(env.dshPaths.workspaceJson, path.join(root, 'workspace.json'));
  if (fs.existsSync(linksFile)) fs.copyFileSync(linksFile, path.join(root, 'links.json'));

  const manifest = {
    runId, createdAt: now, dshHome: env.dshHome, stateDir: env.stateDir,
    workspaceBackup: path.join(root, 'workspace.json'),
    linksBackup: fs.existsSync(linksFile) ? path.join(root, 'links.json') : null,
    removed: [], projcache: [],
  };

  const removeIds = new Set(groups.flatMap((g) => g.duplicates.map((d) => d.id)));
  for (const g of groups) {
    for (const d of g.duplicates) {
      if (d.dir && fs.existsSync(d.dir)) {
        const dest = path.join(removedRoot, 'sessions', d.projectKey, path.basename(d.dir));
        movePath(d.dir, dest);
        manifest.removed.push({ dshId: d.id, from: d.dir, to: dest, keptInstead: g.canonical.id });
      }
      const pc = projcacheFile(env.dshHome, d.id);
      if (fs.existsSync(pc)) {
        const dest = path.join(removedRoot, 'projcache', path.basename(pc));
        movePath(pc, dest);
        manifest.projcache.push({ dshId: d.id, from: pc, to: dest });
      }
    }
  }

  // workspace.json：摘掉被移除的会话
  for (const ws of Object.values(state.tables.workspaces)) {
    const before = ws.sessionIds.length;
    ws.sessionIds = ws.sessionIds.filter((sid) => !removeIds.has(sid));
    if (ws.sessionIds.length !== before) ws.updatedAt = now;
  }
  state.global.archivedSessionIds = (state.global.archivedSessionIds || []).filter((sid) => !removeIds.has(sid));
  state.global.pinnedSessionIds = (state.global.pinnedSessionIds || []).filter((sid) => !removeIds.has(sid));

  const inv = validateWorkspaceState(state, env.dshHome);
  if (inv.errors.length > 0) {
    throw new Error(`dedupe 后 workspace.json 不变量校验失败，已中止写入：\n  - ${inv.errors.join('\n  - ')}`);
  }
  writeJsonAtomic(env.dshPaths.workspaceJson, state);

  // links：被移除的会话改登记为规范副本的别名（保留可追溯性）
  for (const g of groups) {
    for (const d of g.duplicates) {
      for (const [wbId, entry] of Object.entries(links.sessions)) {
        if (entry.dshSessionId !== d.id) continue;
        const formalKey = Object.keys(links.sessions).find(
          (k) => !links.sessions[k].aliasOf && links.sessions[k].dshSessionId === g.canonical.id,
        );
        links.sessions[wbId] = {
          aliasOf: formalKey || null,
          dshSessionId: g.canonical.id,
          cwd: entry.cwd,
          title: entry.title,
          alias: true,
          dedupedAt: now,
        };
      }
    }
  }
  links.updatedAt = now;
  saveLinks(env.stateDir, links);

  fs.writeFileSync(path.join(root, 'dedupe-manifest.json'), JSON.stringify(manifest, null, 2));
  appendRunLog(env.stateDir, { runId, event: 'dedupe', removed: manifest.removed.length, groups: groups.length });
  return { ...plan, applied: true, runId, backupRoot: root, removedCount: manifest.removed.length };
}

// ---------------------------------------------------------------------------
// DSH ↔ WorkBuddy 会话关联：状态 / 建立关联 / 双向同步
// ---------------------------------------------------------------------------
//
// 关联记录即 links.json 的正式条目（wbId ↔ dshSessionId + 同步游标）。
// 状态判定复用「关联会话」的基线/前缀/分歧语义：只有一侧有新增时才允许自动同步，
// 双方都有新增或基线被重写一律判分歧、不自动覆盖。

function parseOnlyList(raw) {
  if (!raw) return null;
  const list = String(raw).split(',').map((s) => s.trim()).filter(Boolean);
  return list.length ? list : null;
}

function linkStatus(env, args) {
  const only = parseOnlyList(args.only);
  const links = loadLinks(env.stateDir);
  return buildLinkStatus(env, { links, only });
}

function printLinkStatus(result) {
  const t = result.totals;
  console.log(`会话关联 ${t.linked} 个：一致 ${t.latest}，WorkBuddy 有新内容 ${t.wbAhead}，DSH 有新内容 ${t.dshAhead}，分歧 ${t.diverge}，缺失 ${t.missing}，未知 ${t.unknown}`);
  for (const item of result.links.slice(0, 30)) {
    console.log(`  ${item.status.padEnd(16)} ${item.wbId.slice(0, 8)} ↔ ${item.dshId.slice(0, 16)}  「${item.title || '(无标题)'}」  ${item.statusText}`);
  }
  if (result.links.length > 30) console.log(`  … 其余 ${result.links.length - 30} 个省略`);
}

/** 建立 / 修复关联：为「DSH 会话 id = session-<wbId>」且用户提问前缀一致的配对补齐基线。 */
function establishLinks(env, args) {
  const links = loadLinks(env.stateDir);
  const now = new Date().toISOString();
  const runId = newRunId();
  const wbRows = readWbSessions(env.wbHome);
  const rowById = new Map(wbRows.map((r) => [r.id, r]));
  const index = buildJsonlIndex(env.wbHome);
  const root = dshPaths(env.dshHome).sessionsDir;
  let state = null;
  try { state = loadWorkspaceState(env.dshHome); } catch { state = null; }
  const wsIdByPath = new Map();
  if (state) for (const [id, ws] of Object.entries(state.tables.workspaces)) {
    const dir = workspaceDirOf(state, ws);
    if (dir) wsIdByPath.set(dir, id);
  }

  const established = [];
  const repaired = [];
  const skipped = [];

  if (fs.existsSync(root)) {
    for (const pk of fs.readdirSync(root)) {
      const pd = path.join(root, pk);
      let st;
      try { st = fs.statSync(pd); } catch { continue; }
      if (!st.isDirectory()) continue;
      for (const sid of fs.readdirSync(pd)) {
        if (!sid.startsWith('session-')) continue;
        const wbId = sid.slice('session-'.length);
        const row = rowById.get(wbId);
        if (!row) continue;
        const file = path.join(pd, sid, 'session.v4.jsonl.zstd');
        if (!fs.existsSync(file)) continue;
        const existing = links.sessions[wbId];
        if (existing?.aliasOf) continue; // 跨账号副本只登记别名，不单独关联
        if (existing && existing.dshSessionId && existing.dshSessionId !== sid) {
          skipped.push({ wbId, dshId: sid, reason: '该 WorkBuddy 会话已关联到其它 DSH 会话' });
          continue;
        }
        const hasBaseline = existing && !existing.aliasOf && existing.dshSessionId === sid
          && Number.isFinite(existing.wbOffset) && typeof existing.wbDigest === 'string'
          && Number.isFinite(existing.lastSeq) && Number.isFinite(existing.turns);
        if (hasBaseline) continue;
        const dupDsh = Object.entries(links.sessions).some(([otherWb, e]) => otherWb !== wbId && e && !e.aliasOf && e.dshSessionId === sid);
        if (dupDsh) {
          skipped.push({ wbId, dshId: sid, reason: '该 DSH 会话已关联到其它 WorkBuddy 会话' });
          continue;
        }
        const info = index.get(wbId);
        if (!info || !fs.existsSync(info.path)) { skipped.push({ wbId, dshId: sid, reason: 'WorkBuddy 会话文件不存在' }); continue; }
        let log;
        try { log = readDshLog(fs.readFileSync(file)); } catch (error) {
          skipped.push({ wbId, dshId: sid, reason: `DSH 日志无法读取：${error.message}` });
          continue;
        }
        if (log.header?.id !== sid) { skipped.push({ wbId, dshId: sid, reason: 'DSH 会话 header.id 不一致' }); continue; }
        let wbBuf;
        let wbParsed;
        try { wbBuf = fs.readFileSync(info.path); wbParsed = parseSessionBytes(wbBuf); } catch (error) {
          skipped.push({ wbId, dshId: sid, reason: `读取 WorkBuddy 会话失败：${error.message}` });
          continue;
        }
        if (!wbParsed.turns.length) { skipped.push({ wbId, dshId: sid, reason: 'WorkBuddy 会话没有正文' }); continue; }
        const dshTurns = extractDshTurns(log.events, -1);
        if (!dshTurns.length) { skipped.push({ wbId, dshId: sid, reason: 'DSH 会话没有用户提问' }); continue; }
        const k = commonPrefixCount(wbUserTurnKeys(wbParsed.turns), dshUserTurnKeys(dshTurns));
        if (k === 0) { skipped.push({ wbId, dshId: sid, reason: '两边没有相同的用户提问，无法确认是同一会话' }); continue; }
        const offset = wbParsed.turns[k - 1].endOffset;
        const dshSeq = dshTurns[k - 1].endSeq;
        const cwd = canonicalDir(row.cwd) || row.cwd;
        const title = normalizeTitle(pickRawTitle(row, wbParsed.aiTitle)) || existing?.title || '';
        const entry = {
          dshSessionId: sid,
          cwd,
          projectKey: pk,
          title,
          turns: k,
          lastSeq: dshSeq,
          lastTime: dshTurns[k - 1].lastTime || 0,
          events: log.events.length,
          wbOffset: offset,
          wbDigest: sha256(wbBuf.subarray(0, offset)),
          wbUpdatedAt: null,
          importedAt: existing?.importedAt || now,
          syncedAt: now,
        };
        const wsId = wsIdByPath.get(cwd) || existing?.workspaceId;
        if (wsId) entry.workspaceId = wsId;
        links.sessions[wbId] = entry;
        (existing ? repaired : established).push({ wbId, dshId: sid, title, commonTurns: k, wbTurns: wbParsed.turns.length, dshTurns: dshTurns.length });
      }
    }
  }

  const summary = {
    runId,
    applied: !!args.apply,
    established,
    repaired,
    skipped,
    totals: {
      established: established.length,
      repaired: repaired.length,
      skipped: skipped.length,
      linked: Object.values(links.sessions).filter((e) => e && !e.aliasOf).length,
    },
  };
  if (!args.apply || (established.length === 0 && repaired.length === 0)) return summary;

  const { backupsDir, linksFile } = statePaths(env.stateDir);
  const backupRoot = path.join(backupsDir, runId);
  fs.mkdirSync(backupRoot, { recursive: true });
  if (fs.existsSync(linksFile)) fs.copyFileSync(linksFile, path.join(backupRoot, 'links.json'));
  links.updatedAt = now;
  saveLinks(env.stateDir, links);
  fs.writeFileSync(path.join(backupRoot, 'link-manifest.json'), JSON.stringify({ ...summary, createdAt: now }, null, 2));
  appendRunLog(env.stateDir, { runId, event: 'link_establish', established: established.length, repaired: repaired.length });
  return { ...summary, backupRoot };
}

function forwardSyncLinked(env, items) {
  if (!items.length) return { results: [], skipped: [], runId: null, backupRoot: null, warnings: [] };
  // 关联同步是用户显式操作：允许同步活跃会话里「已落定」的轮次（plan 内部只取落定前缀）
  const scoped = { ...env, only: items.map((item) => item.wbId), allowActive: true };
  const plan = buildPlan(scoped);
  const results = [];
  const skipped = [];
  for (const action of plan.actions) {
    if (action.op === 'skip' && action.reason && !['filtered', 'up-to-date'].includes(action.reason)) {
      skipped.push({
        wbId: action.wbId,
        dshId: action.dshId,
        title: action.title || '',
        action: 'to-dsh',
        ok: false,
        skipped: true,
        reason: action.reason,
        error: `无法同步：${action.reason}`,
      });
    }
  }
  const summary = applySync(scoped, plan, {});
  for (const action of summary.succeeded) {
    results.push({ wbId: action.wbId, dshId: action.dshId, title: action.title || '', action: 'to-dsh', ok: true, turns: action.turnsToSync });
  }
  for (const failure of summary.failed) {
    const meta = items.find((item) => item.wbId === failure.wbId);
    results.push({
      wbId: failure.wbId,
      dshId: meta?.dshId || '',
      title: meta?.title || '',
      action: 'to-dsh',
      ok: false,
      error: failure.error,
    });
  }
  return { results, skipped, runId: summary.runId, backupRoot: summary.backupRoot, warnings: summary.warnings || [] };
}

/** 一键同步（双向）：只有一侧新增才自动同步；分歧/缺失/未知一律跳过。 */
function linkSync(env, args) {
  const only = parseOnlyList(args.only);
  const direction = String(args.direction || 'auto');
  if (!['auto', 'to-dsh', 'to-wb'].includes(direction)) {
    throw new Error('direction 只支持 auto / to-dsh / to-wb');
  }
  const status = buildLinkStatus(env, { only });
  const all = status.links;
  const forward = direction === 'to-wb' ? [] : all.filter((item) => item.direction === 'to-dsh');
  const reverse = direction === 'to-dsh' ? [] : all.filter((item) => item.direction === 'to-wb');
  const planned = [
    ...forward.map((item) => ({ wbId: item.wbId, dshId: item.dshId, title: item.title, action: 'to-dsh', turns: item.wb.newTurns, status: item.status })),
    ...reverse.map((item) => ({ wbId: item.wbId, dshId: item.dshId, title: item.title, action: 'to-workbuddy', turns: item.dsh.newTurns, status: item.status })),
  ];
  if (!args.apply) {
    return {
      applied: false,
      generatedAt: status.generatedAt,
      dshRunning: status.dshRunning,
      workbuddyRunning: status.workbuddyRunning,
      totals: status.totals,
      planned,
    };
  }
  if (planned.length === 0) {
    return {
      applied: true,
      runId: null,
      backupRoot: null,
      ok: 0,
      failed: 0,
      skipped: 0,
      forward: 0,
      reverse: 0,
      results: [],
      warnings: [],
      totals: status.totals,
      dshRunning: status.dshRunning,
      workbuddyRunning: status.workbuddyRunning,
      message: all.length === 0 ? '还没有已关联的会话，请先导入或建立关联' : '没有需要同步的会话',
    };
  }
  if (isDshRunning()) {
    throw new Error(`检测到 DeepSeek Harness 正在运行。请先完全退出 DSH（含托盘/后台）后再同步。`);
  }
  if (reverse.length > 0 && isWorkBuddyRunning()) {
    throw new Error(`WorkBuddy 正在运行（有 ${reverse.length} 个会话需要反向同步到 WorkBuddy），请先完全退出 WorkBuddy 后再同步。`);
  }
  const runId = newRunId();
  const { backupsDir, linksFile } = statePaths(env.stateDir);
  const backupRoot = path.join(backupsDir, runId);
  fs.mkdirSync(path.join(backupRoot, 'reverse'), { recursive: true });
  if (fs.existsSync(linksFile)) fs.copyFileSync(linksFile, path.join(backupRoot, 'links.json'));
  const now = new Date().toISOString();
  const results = [];
  const warnings = [];
  let forwardRunId = null;
  let forwardBackupRoot = null;
  if (forward.length > 0) {
    const fwd = forwardSyncLinked(env, forward);
    forwardRunId = fwd.runId;
    forwardBackupRoot = fwd.backupRoot;
    results.push(...fwd.results, ...fwd.skipped);
    for (const warning of fwd.warnings) if (warnings.length < 20) warnings.push(warning);
  }
  if (reverse.length > 0) {
    const links = loadLinks(env.stateDir);
    const ctx = { runId, backupRoot, now, dbBackupDone: false };
    for (const item of reverse) {
      const meta = { wbId: item.wbId, dshId: item.dshId, title: item.title || '' };
      try {
        results.push(reverseSyncEntry(env, links, item, ctx));
      } catch (error) {
        results.push({ ...meta, action: 'to-workbuddy', ok: false, error: error.message });
        appendRunLog(env.stateDir, { runId, event: 'link_reverse_failed', wbId: item.wbId, dshId: item.dshId, error: error.message });
      }
    }
  }
  const ok = results.filter((r) => r.ok).length;
  const skipped = results.filter((r) => r.skipped).length;
  const failed = results.filter((r) => !r.ok && !r.skipped).length;
  const summary = {
    applied: true,
    runId,
    backupRoot,
    forwardRunId,
    forwardBackupRoot,
    ok,
    failed,
    skipped,
    forward: results.filter((r) => r.ok && r.action === 'to-dsh').length,
    reverse: results.filter((r) => r.ok && r.action === 'to-workbuddy').length,
    results,
    warnings,
    totals: status.totals,
    dshRunning: status.dshRunning,
    workbuddyRunning: status.workbuddyRunning,
  };
  fs.writeFileSync(path.join(backupRoot, 'link-sync-manifest.json'), JSON.stringify({ ...summary, createdAt: now }, null, 2));
  appendRunLog(env.stateDir, { runId, event: 'link_sync_finished', ok, failed, skipped, forward: summary.forward, reverse: summary.reverse });
  return summary;
}

// ---------------------------------------------------------------------------
// repair：已有导入会话的 provider 合法化 + 超大上下文压缩检查点
// ---------------------------------------------------------------------------
function repairSessions(env, args) {
  if (args.apply && isDshRunning()) {
    throw new Error('检测到 DeepSeek Harness 正在运行。请先完全退出 DSH（含托盘/后台）再执行 repair --apply。');
  }
  const route = env.importRoute || resolveImportRoute(env.dshHome);
  const links = loadLinks(env.stateDir);
  const only = args.only ? String(args.only).split(',').map((x) => x.trim()).filter(Boolean) : null;
  const targets = [];
  const seen = new Set();
  for (const [wbId, entry] of Object.entries(links.sessions)) {
    if (!entry || entry.aliasOf || !entry.dshSessionId) continue;
    if (only && !only.some((prefix) => wbId.startsWith(prefix))) continue;
    if (seen.has(entry.dshSessionId)) continue;
    seen.add(entry.dshSessionId);
    targets.push({ wbId, entry });
  }

  const runId = newRunId();
  const { backupsDir, linksFile } = statePaths(env.stateDir);
  const backupRoot = path.join(backupsDir, runId);
  const warnings = [];
  const pending = [];
  const results = [];
  let unchanged = 0;

  for (const { wbId, entry } of targets) {
    const pk = entry.projectKey || projectKey(entry.cwd || '');
    const expected = path.join(env.dshPaths.sessionsDir, pk, entry.dshSessionId, 'session.v4.jsonl.zstd');
    const file = fs.existsSync(expected) ? expected : (findSessionFiles(env.dshHome, entry.dshSessionId)[0] || null);
    if (!file) {
      results.push({ wbId, dshId: entry.dshSessionId, ok: false, error: '会话文件不存在' });
      continue;
    }
    let log;
    try { log = readDshLog(fs.readFileSync(file)); } catch (error) {
      results.push({ wbId, dshId: entry.dshSessionId, ok: false, error: `日志解码失败: ${error.message}` });
      continue;
    }
    const before = inspectContextFit(log.events);
    const rewritten = rewriteLegacyProvider(log.events, route);
    const cp = buildContextCheckpoint(log.header, log.events, {
      route,
      triggerTokens: env.contextTriggerTokens,
      retainTokens: env.contextRetainTokens,
    });
    const newEvents = cp ? [...log.events, ...cp.events] : log.events;
    if (rewritten === 0 && !cp) { unchanged += 1; continue; }
    const after = inspectContextFit(newEvents);

    if (env.dshExe) {
      const verdicts = validateSessionLogs(env.dshExe, [{ id: entry.dshSessionId, header: log.header, events: newEvents }]);
      const verdict = verdicts.get(entry.dshSessionId);
      if (!verdict || !verdict.ok) {
        results.push({ wbId, dshId: entry.dshSessionId, ok: false, error: `DSH 官方校验拒绝: ${verdict ? verdict.error : '无结果'}` });
        continue;
      }
    } else {
      warnings.push('未找到 DSH 可执行文件，repair 跳过 validateSessionLog 校验');
    }

    const titleEv = log.events.findLast((e) => e.type === 'session/title');
    const title = entry.title || titleEv?.data?.title || '';
    const item = {
      wbId, dshId: entry.dshSessionId, title, file, ok: true,
      rewrittenProvider: rewritten,
      compacted: !!cp,
      shadowedNodes: cp ? cp.shadowedSeqs.length : 0,
      summaryChars: cp ? cp.summaryText.length : 0,
      beforeTokens: before.activeTokens,
      afterTokens: after.activeTokens,
      beforeSurfaceNodes: before.surfaceNodes,
      afterSurfaceNodes: after.surfaceNodes,
      eventsBefore: log.events.length,
      eventsAfter: newEvents.length,
    };
    pending.push({ item, header: log.header, events: newEvents, cp, entry, title, wbId });
    results.push(item);
  }

  const summary = {
    runId,
    applied: !!args.apply,
    route,
    totals: {
      linked: targets.length,
      toRepair: pending.length,
      unchanged,
      failed: results.filter((r) => !r.ok).length,
      providerRewritten: pending.filter((p) => p.item.rewrittenProvider > 0).length,
      compacted: pending.filter((p) => p.cp).length,
    },
    results,
    warnings,
    backupRoot: args.apply && pending.length > 0 ? backupRoot : null,
  };
  if (!args.apply || pending.length === 0) return summary;

  fs.mkdirSync(backupRoot, { recursive: true });
  if (fs.existsSync(linksFile)) fs.copyFileSync(linksFile, path.join(backupRoot, 'links.json'));
  const manifest = { runId, createdAt: new Date().toISOString(), route, items: [] };
  for (const p of pending) {
    const item = p.item;
    const backupFile = path.join(backupRoot, 'sessions', `${item.dshId}.zstd`);
    fs.mkdirSync(path.dirname(backupFile), { recursive: true });
    fs.copyFileSync(item.file, backupFile);
    const pcFile = projcacheFile(env.dshHome, item.dshId);
    let pcBackup = null;
    if (fs.existsSync(pcFile)) {
      pcBackup = path.join(backupRoot, 'projcache', `${item.dshId}.json`);
      fs.mkdirSync(path.dirname(pcBackup), { recursive: true });
      fs.copyFileSync(pcFile, pcBackup);
      // 修复改写了旧事件（provider）或追加了压缩 replace：旧投影行（尤其是
      // compactionAnsweredRoute / contextBreakdown / contextTimeline）已与日志不一致，
      // 必须丢弃整个缓存记录，只保留新 title 行，让 DSH 打开时从日志冷折叠重建。
      fs.rmSync(pcFile, { force: true });
    }
    const tmp = `${item.file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, encodeDshLog(p.header, p.events));
    fs.renameSync(tmp, item.file);
    const lastEvent = p.events[p.events.length - 1];
    let pcResult = null;
    if (p.title) {
      pcResult = writeTitleCheckpoint(env.dshHome, { header: p.header, lastSeq: lastEvent.seq, title: p.title });
    }
    if (p.cp) {
      const live = links.sessions[p.wbId];
      live.lastSeq = lastEvent.seq;
      live.lastTime = Number(lastEvent.time) || live.lastTime;
      live.events = p.events.length;
    }
    appendRunLog(env.stateDir, {
      runId, event: 'session_repaired', wbId: p.wbId, dshId: item.dshId,
      rewrittenProvider: item.rewrittenProvider, compacted: item.compacted,
      beforeTokens: item.beforeTokens, afterTokens: item.afterTokens,
    });
    manifest.items.push({
      ...item, backup: backupFile, projcacheBackup: pcBackup, projcacheAction: pcResult?.action || null,
    });
  }
  saveLinks(env.stateDir, links);
  fs.writeFileSync(path.join(backupRoot, 'repair-manifest.json'), JSON.stringify({ ...summary, manifest }, null, 2));
  appendRunLog(env.stateDir, { runId, event: 'repair_finished', repaired: pending.length, compacted: summary.totals.compacted });
  return summary;
}

// ---------------------------------------------------------------------------
// inspect
// ---------------------------------------------------------------------------
function inspect(env) {
  const rows = readWbSessions(env.wbHome);
  const idx = buildJsonlIndex(env.wbHome);
  const state = loadWorkspaceState(env.dshHome);
  const scan = scanDshSessions(env.dshHome);
  const links = loadLinks(env.stateDir);
  const registered = new Set();
  for (const ws of Object.values(state.tables.workspaces)) for (const sid of ws.sessionIds) registered.add(sid);
  const orphans = [...scan.map.keys()].filter((sid) => !registered.has(sid));
  return {
    wb: { home: env.wbHome, liveSessions: rows.length, jsonlFiles: [...idx.values()].filter((v) => v.size > 0).length },
    dsh: {
      home: env.dshHome,
      workspaces: Object.values(state.tables.workspaces).map((w) => ({ path: workspaceDirOf(state, w), title: w.title, sessions: w.sessionIds.length })),
      registeredSessions: registered.size,
      diskSessions: scan.map.size,
      orphans,
      emptyProjectDirs: scan.emptyProjectDirs,
    },
    links: { stateDir: env.stateDir, count: Object.keys(links.sessions).length, updatedAt: links.updatedAt },
    dshExe: env.dshExe,
  };
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------
async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0] || 'plan';
  if (args.help || cmd === 'help' || args.h) { console.log(HELP); return; }
  const env = buildEnv(args);

  if (cmd === 'plan') {
    const plan = buildPlan(env);
    if (args.json) console.log(JSON.stringify(plan, (k, v) => (k === 'links' || k === 'dsh' || k === 'inv' ? undefined : v), 2));
    else printPlan(plan);
    return;
  }

  if (cmd === 'sync') {
    const plan = buildPlan(env);
    if (!args.apply) {
      if (args.json) console.log(JSON.stringify(plan, (k, v) => (k === 'links' || k === 'dsh' || k === 'inv' ? undefined : v), 2));
      else { printPlan(plan); console.log('\n（未加 --apply：仅计划，未写入任何文件）'); }
      return;
    }
    const summary = applySync(env, plan, args);
    const out = { runId: summary.runId, backupRoot: summary.backupRoot, ok: summary.succeeded.length, failed: summary.failed, warnings: summary.warnings, aliasCount: summary.aliasCount };
    if (args.json) console.log(JSON.stringify(out, null, 2));
    else {
      console.log(`同步完成：成功 ${summary.succeeded.length}，失败 ${summary.failed.length}，别名登记 ${summary.aliasCount}；备份与日志: ${summary.backupRoot}`);
      for (const f of summary.failed) console.log(`✗ ${f.wbId.slice(0, 8)}… (${f.op}) ${f.error}`);
      for (const w of summary.warnings.slice(0, 5)) console.log(`! ${w}`);
      console.log(`\n下一步建议运行 verify 与启动 DSH 检查；回滚: node tools/wb-dsh-sync/cli.mjs rollback --run=${summary.runId}`);
    }
    return;
  }

  if (cmd === 'verify') {
    const report = verify(env, args);
    if (args.json) console.log(JSON.stringify(report, null, 2)); else printVerify(report);
    if (!report.ok) process.exitCode = 1;
    return;
  }

  if (cmd === 'repair') {
    const result = repairSessions(env, args);
    if (args.json) console.log(JSON.stringify(result, null, 2));
    else {
      console.log(`repair（${result.route.provider}/${result.route.model}）：扫描 ${result.totals.linked} 个导入会话，待修复 ${result.totals.toRepair}（provider ${result.totals.providerRewritten}，压缩上下文 ${result.totals.compacted}），未变化 ${result.totals.unchanged}，失败 ${result.totals.failed}`);
      for (const item of result.results) {
        if (!item.ok) { console.log(`  ✗ ${item.wbId.slice(0, 8)} ${item.error}`); continue; }
        console.log(`  • ${item.wbId.slice(0, 8)} 「${item.title || '(无标题)'}」 provider 改写 ${item.rewrittenProvider} 条，${item.compacted ? `压缩检查点：${item.shadowedNodes} 节点 → 摘要 ${item.summaryChars} 字符` : '无需压缩'}，活跃 token ≈ ${item.beforeTokens} → ${item.afterTokens}`);
      }
      for (const w of result.warnings.slice(0, 5)) console.log(`  ! ${w}`);
      if (!args.apply) console.log('（未加 --apply：仅预演，未写入）');
      else if (result.backupRoot) console.log(`备份与清单: ${result.backupRoot}`);
    }
    return;
  }

  if (cmd === 'rollback') {
    const result = rollback(env, args.run);
    if (args.json) console.log(JSON.stringify(result, null, 2));
    else console.log(`已回滚 ${result.runId}: 恢复追加会话 ${result.restoredAppends} 个，新建会话目录 ${result.removedCreated} 个已移入 removed/，workspace.json 已从备份恢复`);
    return;
  }

  if (cmd === 'purge') {
    const result = purge(env);
    if (args.json) console.log(JSON.stringify(result, null, 2));
    else {
      console.log(`purge 完成 (run ${result.runId})：移除会话 ${result.sessions.length} 个、投影缓存 ${result.projcache.length} 个、工作区 ${result.workspacesRemoved.length} 个、空 project 目录 ${result.emptyProjectDirsRemoved.length} 个`);
      console.log(`备份与清单: ${result.backupRoot}`);
      console.log('恢复方式：把 removed/ 下的 sessions、projcache 移回 purge-manifest.json 记录的 from 路径，并还原同目录的 workspace.json / links.json');
    }
    return;
  }

  if (cmd === 'dedupe') {
    const result = dedupe(env, args);
    if (args.json) console.log(JSON.stringify(result, null, 2));
    else {
      console.log(`重复会话组 ${result.groups.length} 个，待移除重复记录 ${result.totalRemove} 条`);
      for (const g of result.groups.slice(0, 20)) {
        console.log(`  ${g.cwd}`);
        console.log(`    保留 ${g.keep.slice(0, 22)}…（${g.keepTurns} 轮）`);
        for (const r of g.remove) console.log(`    移除 ${r.id.slice(0, 22)}…（${r.turns} 轮）`);
      }
      if (!result.applied) console.log('\n（未加 --apply：仅计划，未写入任何文件）');
      else if (result.runId) {
        console.log(`\ndedupe 完成 (run ${result.runId})：移除 ${result.removedCount} 条；备份与清单: ${result.backupRoot}`);
        console.log('恢复方式：把 removed/ 下的 sessions、projcache 移回 dedupe-manifest.json 记录的 from 路径，并还原同目录的 workspace.json / links.json');
      } else console.log('\n没有重复记录，无需处理');
    }
    return;
  }

  if (cmd === 'link-status') {
    const result = linkStatus(env, args);
    if (args.json) console.log(JSON.stringify(result, null, 2)); else printLinkStatus(result);
    return;
  }

  if (cmd === 'link') {
    const result = establishLinks(env, args);
    if (args.json) console.log(JSON.stringify(result, null, 2));
    else {
      console.log(`建立关联：新建 ${result.totals.established}，修复基线 ${result.totals.repaired}，跳过 ${result.totals.skipped}（当前已关联 ${result.totals.linked}）`);
      for (const item of [...result.established.map((x) => ({ ...x, kind: '新建' })), ...result.repaired.map((x) => ({ ...x, kind: '修复' }))]) {
        console.log(`  ✓ ${item.kind} ${item.wbId.slice(0, 8)} ↔ ${item.dshId.slice(0, 16)}  共同 ${item.commonTurns} 轮（WB ${item.wbTurns} / DSH ${item.dshTurns}）`);
      }
      for (const item of result.skipped.slice(0, 10)) console.log(`  - 跳过 ${item.wbId.slice(0, 8)}：${item.reason}`);
      if (!result.applied) console.log('（未加 --apply：仅预演，未写入 links.json）');
      else if (result.backupRoot) console.log(`备份清单: ${result.backupRoot}`);
    }
    return;
  }

  if (cmd === 'link-sync') {
    const result = linkSync(env, args);
    if (args.json) console.log(JSON.stringify(result, null, 2));
    else if (!result.applied) {
      console.log(`计划同步 ${result.planned.length} 个会话（WorkBuddy→DSH ${result.planned.filter((x) => x.action === 'to-dsh').length}，DSH→WorkBuddy ${result.planned.filter((x) => x.action === 'to-workbuddy').length}）`);
      for (const item of result.planned.slice(0, 20)) console.log(`  → ${item.wbId.slice(0, 8)} 「${item.title || '(无标题)'}」 ${item.action} ${item.turns} 轮`);
      console.log('（未加 --apply：仅预演）');
    } else {
      console.log(`同步完成：成功 ${result.ok}（→DSH ${result.forward}，→WorkBuddy ${result.reverse}），失败 ${result.failed}，跳过 ${result.skipped}${result.runId ? `；备份 ${result.backupRoot}` : ''}`);
      if (result.message) console.log(result.message);
      for (const item of result.results || []) {
        if (item.ok) console.log(`  ✓ ${item.action === 'to-dsh' ? '→DSH' : '→WorkBuddy'} ${item.wbId.slice(0, 8)} ${item.turns || 0} 轮`);
        else console.log(`  ${item.skipped ? '-' : '✗'} ${item.wbId.slice(0, 8)} ${item.error || item.reason || '失败'}`);
      }
      for (const w of (result.warnings || []).slice(0, 5)) console.log(`  ! ${w}`);
    }
    return;
  }

  if (cmd === 'inspect') {
    const info = inspect(env);
    if (args.json) console.log(JSON.stringify(info, null, 2));
    else {
      console.log(`WorkBuddy: ${info.wb.home} | live ${info.wb.liveSessions} | 非空 jsonl ${info.wb.jsonlFiles}`);
      console.log(`DSH: ${info.dsh.home} | 工作区 ${info.dsh.workspaces.length} | 登记会话 ${info.dsh.registeredSessions} | 盘上 ${info.dsh.diskSessions} | 孤儿 ${info.dsh.orphans.length} | 空 project 目录 ${info.dsh.emptyProjectDirs.length}`);
      for (const w of info.dsh.workspaces) console.log(`   • ${String(w.sessions).padStart(2)}  ${w.title}  ← ${w.path}`);
      console.log(`links: ${info.links.stateDir} | ${info.links.count} 条 | ${info.links.updatedAt || '无'}`);
    }
    return;
  }

  console.error(`未知命令: ${cmd}\n`);
  console.log(HELP);
  process.exitCode = 2;
}

main().catch((error) => {
  console.error(`错误: ${error.message}`);
  process.exitCode = 1;
});
