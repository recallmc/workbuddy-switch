#!/usr/bin/env node
// WorkBuddy → DSH (DeepSeek Harness) 工作区与会话同步器（v2：一次性种子导入 + 增量追加）。
// 用法见 README.md；核心安全规则：DSH 必须退出、只做新增/追加、写前备份、写后校验。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

import {
  dshPaths, loadWorkspaceState, validateWorkspaceState, readJson, writeJsonAtomic,
  projectKey, sessionDir, sessionLogFile, findSessionFiles,
  readDshLog, encodeDshLog, encodeEventsAppend, attachmentExists, ensureAttachment, sha256,
} from './lib/dsh-store.mjs';
import { readWbSessions, buildJsonlIndex, parseSessionBytes } from './lib/wb-source.mjs';
import { convertTurns, withEndSeed, normalizeTitle, pickRawTitle } from './lib/convert.mjs';
import { makeImageResolver } from './lib/images.mjs';
import { statePaths, loadLinks, saveLinks, appendRunLog, newRunId } from './lib/links.mjs';
import { findDshExe, validateSessionLogs } from './lib/validate.mjs';

const ACTIVE_WINDOW_MS = 10 * 60 * 1000;
const VERSION = '0.1.0';

const HELP = `wb-dsh-sync ${VERSION} — 把 WorkBuddy 的工作区与会话导入 DSH（DeepSeek Harness）

用法:
  node tools/wb-dsh-sync/cli.mjs <plan|sync|verify|rollback|inspect> [选项]

命令:
  plan        只读：扫描并输出将要做的事（新增/追加/跳过原因），不改任何文件
  sync        执行同步；不带 --apply 时等同 plan。先备份，逐会话转换 + 官方校验，再写入
  verify      离线校验 DSH 存储：workspace.json 不变量、会话日志（DSH 官方 validateSessionLog）、附件引用
  rollback    按备份回滚某次 sync（--run <runId>）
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
  --all                   verify 时校验 DSH 内全部会话（默认只校验映射表登记过的）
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
    dshExe: findDshExe(),
    only: args.only ? String(args.only).split(',').map((s) => s.trim()).filter(Boolean) : null,
    titleSync: !args.noTitleSync,
    noDedupe: !!args.noDedupe,
  };
}

function canonicalDir(p) {
  try {
    const real = fs.realpathSync.native(p);
    return fs.statSync(real).isDirectory() ? real : null;
  } catch { return null; }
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
    const out = execFileSync('tasklist', ['/FO', 'CSV', '/NH'], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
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
    if (row.status === 'working') { skip(action, 'active-working'); continue; }
    const lastTouch = Math.max(info.mtimeMs || 0, Number(row.updated_at) || 0);
    if (now - lastTouch < env.activeWindowMs) { skip(action, 'active-recent'); continue; }

    const cwd = canonicalDir(row.cwd);
    if (!cwd) { skip(action, 'cwd-missing', { rawCwd: row.cwd || '' }); continue; }
    action.cwd = cwd;
    action.projectKey = projectKey(cwd);

    const buf = fs.readFileSync(info.path);
    const parsed = parseSessionBytes(buf);
    action.title = normalizeTitle(pickRawTitle(row, parsed.aiTitle));
    action.turnsTotal = parsed.turns.length;
    action.bytes = buf.length;
    action.updatedAt = Number(row.updated_at) || 0;
    if (parsed.truncatedTail > 0) action.notes = [`源文件末尾有 ${parsed.truncatedTail} 字节未写完的行，已忽略`];
    candidates.push({
      action, info, row,
      digest: parsed.contentDigest,
      turns: parsed.turns.length,
      completeEnd: parsed.completeEnd,
      prefixDigestNow: sha256(buf.subarray(0, parsed.completeEnd)),
    });
  }

  // 第 2 遍：同一对话的跨账号副本去重（同 cwd + 同内容摘要）
  const canonicalOf = new Map(); // aliasWbId -> canonicalWbId
  const aliasesOf = new Map(); // canonicalWbId -> [aliasWbId]
  if (!env.noDedupe) {
    const groups = new Map();
    for (const c of candidates) {
      const key = `${c.action.cwd}\u0000${c.digest}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(c);
    }
    for (const group of groups.values()) {
      if (group.length < 2) continue;
      // 规范副本：更新时间最新者；并列取 id 字典序最小（稳定）
      group.sort((a, b) => (b.action.updatedAt - a.action.updatedAt) || (a.action.wbId < b.action.wbId ? -1 : 1));
      const canonical = group[0];
      const aliases = group.slice(1).map((g) => g.action.wbId);
      aliasesOf.set(canonical.action.wbId, aliases);
      for (const alias of aliases) canonicalOf.set(alias, canonical.action.wbId);
    }
  }

  // 第 3 遍：create / append / skip 决策
  for (const c of candidates) {
    const { action, info } = c;
    const wbId = action.wbId;
    const prev = links.sessions[wbId];

    const canonId = canonicalOf.get(wbId);
    if (canonId) {
      if (prev?.aliasOf) { skip(action, 'alias', { aliasOf: prev.aliasOf }); continue; }
      skip(action, `dup-of-${canonId.slice(0, 8)}`, { aliasOf: canonId });
      continue;
    }

    if (!prev) {
      if (c.turns === 0) { skip(action, 'no-turns'); continue; }
      const ex = dsh.map.get(action.dshId);
      if (ex) { skip(action, 'id-exists-unlinked', { dshPath: ex.dir }); continue; }
      action.op = 'create';
      action.turnsToSync = c.turns;
      action.wbOffsetBefore = 0;
      action.wbOffsetAfter = c.completeEnd;
      action.wbDigestAfter = c.prefixDigestNow;
      continue;
    }

    // 已导入过 → 增量
    if (prev.cwd !== action.cwd) { skip(action, 'cwd-changed', { prevCwd: prev.cwd }); continue; }
    const ex = dsh.map.get(action.dshId);
    if (!ex || !ex.file) { skip(action, 'dsh-file-missing', { dshPath: ex ? ex.dir : null }); continue; }

    let log;
    try { log = readDshLog(fs.readFileSync(ex.file)); } catch (error) { skip(action, 'dsh-unreadable', { error: error.message }); continue; }
    const lastEv = log.events[log.events.length - 1];
    if (!lastEv || lastEv.seq !== prev.lastSeq || lastEv.type !== 'session/end-seed') { skip(action, 'dsh-modified'); continue; }
    if (log.header.id !== action.dshId || log.header.cwd !== action.cwd) { skip(action, 'dsh-header-mismatch'); continue; }

    const buf = fs.readFileSync(info.path);
    if (buf.length < prev.wbOffset || sha256(buf.subarray(0, prev.wbOffset)) !== prev.wbDigest) { skip(action, 'source-rewritten'); continue; }
    const delta = buf.subarray(prev.wbOffset);
    const dparsed = parseSessionBytes(delta);
    if (dparsed.orphanItems > 0) { skip(action, 'source-mid-turn'); continue; }

    const newTurns = dparsed.turns.length;
    const titleChanged = env.titleSync && action.title && action.title !== prev.title;
    if (newTurns === 0 && !titleChanged) { skip(action, 'up-to-date'); continue; }

    action.op = 'append';
    action.turnsToSync = newTurns;
    action.titleChanged = !!titleChanged;
    action.wbOffsetBefore = prev.wbOffset;
    action.wbOffsetAfter = prev.wbOffset + dparsed.completeEnd;
    action.wbDigestAfter = sha256(buf.subarray(0, action.wbOffsetAfter));
    action.prevTurns = prev.turns;
    action.prevLastSeq = prev.lastSeq;
    action.prevLastTime = prev.lastTime;
  }

  // 工作区聚合（新增哪些、复用哪些）
  const wsByPath = new Map();
  for (const [id, ws] of Object.entries(state.tables.workspaces)) wsByPath.set(ws.path, id);
  const workspacePlan = new Map();
  for (const a of actions) {
    if (a.op === 'skip') continue;
    if (!a.cwd) continue;
    if (!workspacePlan.has(a.cwd)) {
      workspacePlan.set(a.cwd, { cwd: a.cwd, projectKey: a.projectKey, existingId: wsByPath.get(a.cwd) || null, sessions: [] });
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
    aliasesOf: Object.fromEntries(aliasesOf), links, dsh, inv,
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

  if (action.op === 'create') {
    const parsed = parseSessionBytes(buf);
    const conv = convertTurns({ turns: parsed.turns, startTurn: 0, startSeq: 0, startTime: 0, title: action.title, titleAfterFirst: true, resolveImage: resolve });
    const events = withEndSeed(conv.events, conv.nextSeq, conv.lastTime);
    const header = {
      type: 'session', version: 4, id: action.dshId, createdAt: events[0]?.time ?? Date.now(),
      cwd: action.cwd, isSeeded: false, delegationDepth: 0, agentPreset: 'unrestricted',
    };
    return { header, newEvents: events, fullEvents: events, conv, imgMap, titleEvent: null };
  }

  // append
  const existingBuf = fs.readFileSync(action.dshFile);
  const existing = readDshLog(existingBuf);
  const delta = buf.subarray(action.wbOffsetBefore);
  const dparsed = parseSessionBytes(delta);
  const conv = convertTurns({
    turns: dparsed.turns, startTurn: action.prevTurns, startSeq: action.prevLastSeq + 1, startTime: action.prevLastTime,
    resolveImage: resolve,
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
    console.log(`\n[工作区] ${w.cwd}  (${w.existingId ? `复用 ${w.existingId.slice(0, 8)}…` : '新建'})`);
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
    createdDirs: [], appended: [], createdAttachments: [], sessions: [],
  };
  fs.copyFileSync(env.dshPaths.workspaceJson, backupManifest.workspaceBackup);
  if (fs.existsSync(linksFile)) fs.copyFileSync(linksFile, backupManifest.linksBackup);
  const manifestPath = path.join(backupRoot, 'backup-manifest.json');
  const flushManifest = () => fs.writeFileSync(manifestPath, JSON.stringify(backupManifest, null, 2));
  flushManifest();

  const state = loadWorkspaceState(env.dshHome);
  const links = plan.links;
  const resolveImage = makeImageResolver(env.wbHome);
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
      const totalEvents = mat.fullEvents.length;
      const prevEntry = links.sessions[action.wbId];
      links.sessions[action.wbId] = {
        dshSessionId: action.dshId,
        cwd: action.cwd,
        projectKey: action.projectKey,
        title: action.title,
        turns: (action.op === 'create' ? 0 : action.prevTurns) + action.turnsToSync,
        lastSeq: lastEvent.seq,
        lastTime: mat.conv.lastTime,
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
  const wsByPath = new Map();
  for (const [id, ws] of Object.entries(state.tables.workspaces)) wsByPath.set(ws.path, id);
  let wsChanged = false;
  for (const action of succeeded) {
    let wsId = wsByPath.get(action.cwd);
    if (!wsId) {
      wsId = crypto.randomUUID();
      state.global.workspaceIds.push(wsId);
      state.tables.workspaces[wsId] = {
        path: action.cwd, title: path.win32.basename(action.cwd) || action.cwd, sessionIds: [], createdAt: now, updatedAt: now,
      };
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
  // 跨账号同对话副本：只登记别名指向规范副本，不新建 DSH 会话
  let aliasCount = 0;
  for (const [canonWb, aliases] of Object.entries(plan.aliasesOf || {})) {
    const canonEntry = links.sessions[canonWb];
    if (!canonEntry) continue;
    for (const aliasWb of aliases) {
      if (links.sessions[aliasWb]?.aliasOf) continue;
      const a = plan.actions.find((x) => x.wbId === aliasWb);
      links.sessions[aliasWb] = {
        aliasOf: canonWb, dshSessionId: canonEntry.dshSessionId, cwd: canonEntry.cwd,
        projectKey: canonEntry.projectKey, title: a?.title || canonEntry.title, alias: true,
      };
      aliasCount += 1;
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
      registered: registered.has(sid), frames: log.frameCount,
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

  // 映射对账
  for (const [wbId, entry] of Object.entries(links.sessions)) {
    const ex = scan.map.get(entry.dshSessionId);
    if (!ex || !ex.file) errors.push(`links 登记的 ${wbId} 对应会话文件不存在`);
  }

  return { ok: errors.length === 0, errors, warnings, checked, emptyProjectDirs: scan.emptyProjectDirs };
}

function printVerify(report) {
  console.log(`校验 ${report.checked.length} 个会话；错误 ${report.errors.length}，警告 ${report.warnings.length}`);
  if (report.checked.length) {
    table(report.checked.slice(0, 15).map((c) => [c.sid.slice(0, 16), c.events, c.images, c.frames, c.registered ? 'Y' : 'N', c.cwd]), ['session', 'events', 'imgs', 'frames', 'reg', 'cwd']);
    if (report.checked.length > 15) console.log(`… 其余 ${report.checked.length - 15} 个省略`);
  }
  for (const w of report.warnings.slice(0, 10)) console.log(`! ${w}`);
  for (const e of report.errors.slice(0, 20)) console.log(`✗ ${e}`);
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
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.renameSync(dir, dest);
  }
  fs.copyFileSync(manifest.workspaceBackup, env.dshPaths.workspaceJson);
  if (fs.existsSync(manifest.linksBackup)) fs.copyFileSync(manifest.linksBackup, statePaths(env.stateDir).linksFile);
  else if (fs.existsSync(statePaths(env.stateDir).linksFile)) fs.rmSync(statePaths(env.stateDir).linksFile);
  appendRunLog(env.stateDir, { runId, event: 'rollback' });
  return { runId, restoredAppends: manifest.appended.length, removedCreated: manifest.createdDirs.length, workspaceRestored: true };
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
      workspaces: Object.values(state.tables.workspaces).map((w) => ({ path: w.path, title: w.title, sessions: w.sessionIds.length })),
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

  if (cmd === 'rollback') {
    const result = rollback(env, args.run);
    if (args.json) console.log(JSON.stringify(result, null, 2));
    else console.log(`已回滚 ${result.runId}: 恢复追加会话 ${result.restoredAppends} 个，新建会话目录 ${result.removedCreated} 个已移入 removed/，workspace.json 已从备份恢复`);
    return;
  }

  if (cmd === 'inspect') {
    const info = inspect(env);
    if (args.json) console.log(JSON.stringify(info, null, 2));
    else {
      console.log(`WorkBuddy: ${info.wb.home} | live ${info.wb.liveSessions} | 非空 jsonl ${info.wb.jsonlFiles}`);
      console.log(`DSH: ${info.dsh.home} | 工作区 ${info.dsh.workspaces.length} | 登记会话 ${info.dsh.registeredSessions} | 盘上 ${info.dsh.diskSessions} | 孤儿 ${info.dsh.orphans.length} | 空 project 目录 ${info.dsh.emptyProjectDirs.length}`);
      for (const w of info.dsh.workspaces) console.log(`   • ${w.sessions}  ${w.path}`);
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
