// DSH (DeepSeek Harness) 存储访问：zstd 多帧日志读写、workspace.json 不变量、附件事件库。
// 只依赖 Node 22 内置模块（node:zlib 的 zstd、node:crypto、node:fs）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';

export const ZSTD_MAGIC = 0xfd2fb528;
const ZSTD_OPTS = { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } };
export const SESSION_ID_PREFIX = 'session-';

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------
export function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}
export function uuid() {
  return crypto.randomUUID();
}
export function nowIso() {
  return new Date().toISOString();
}
export function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}
export function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  fs.renameSync(tmp, file);
}
export function mkdirp(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

// ---------------------------------------------------------------------------
// DSH 路径
// ---------------------------------------------------------------------------
export function dshPaths(dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh-home')) {
  return {
    home: dshHome,
    workspaceJson: path.join(dshHome, 'storages', 'workspace.json'),
    sessionsDir: path.join(dshHome, 'sessions'),
    attachmentsDir: path.join(dshHome, 'attachments'),
    logsDir: path.join(dshHome, 'logs'),
  };
}

/** DSH 的 session id 转义（与 dsh-session-persistence-jsonl 的 encodeSegment 逐字一致）。 */
export function encodeSegment(raw) {
  if (raw.length === 0) throw new Error('cannot encode an empty path segment');
  if (raw === '.') return '~002E';
  if (raw === '..') return '~002E~002E';
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    const ch = String.fromCharCode(code);
    if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) out += ch;
    else out += `~${code.toString(16).toUpperCase().padStart(4, '0')}`;
  }
  return out;
}

/** DSH 的 projectKey（与 dsh-session-persistence-jsonl 的 projectKey 逐字一致）。 */
export function projectKey(cwd) {
  if (!cwd || cwd.length === 0) throw new Error('cannot encode an empty project path');
  let readable = '';
  let separatorRun = false;
  for (let i = 0; i < cwd.length; i++) {
    const code = cwd.charCodeAt(i);
    const ch = String.fromCharCode(code);
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-';
      separatorRun = true;
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch;
      separatorRun = false;
    } else {
      readable += `~${code.toString(16).toUpperCase().padStart(4, '0')}`;
      separatorRun = false;
    }
  }
  return `--${(readable.replace(/^-+/, '') || 'root').slice(0, 251)}--`;
}

export function sessionDir(dshHome, cwd, sessionId) {
  return path.join(dshPaths(dshHome).sessionsDir, projectKey(cwd), encodeSegment(sessionId));
}
export function sessionLogFile(dshHome, cwd, sessionId) {
  return path.join(sessionDir(dshHome, cwd, sessionId), 'session.v4.jsonl.zstd');
}

// ---------------------------------------------------------------------------
// zstd 多帧：DSH 当前格式 = 拼接的独立 zstd 帧（每帧带内容校验和）
// ---------------------------------------------------------------------------
/** 返回 buf 中每个完整 zstd 帧的 [start, end)（不校验内容，只切边界）。 */
export function scanZstdFrames(buf) {
  const frames = [];
  let off = 0;
  const fail = (msg) => { throw new Error(`zstd frame scan @${off}: ${msg}`); };
  while (off < buf.length) {
    if (off + 4 > buf.length) fail('truncated magic');
    const magic = buf.readUInt32LE(off);
    // 可跳过帧（skippable frame）：DSH 不用，但属于 zstd 交织流规范，容错跳过
    if ((magic & 0xfffffff0) === 0x184d2a50) {
      if (off + 8 > buf.length) fail('truncated skippable frame');
      const size = buf.readUInt32LE(off + 4);
      if (off + 8 + size > buf.length) fail('truncated skippable payload');
      frames.push({ start: off, end: off + 8 + size, skippable: true });
      off += 8 + size;
      continue;
    }
    if (magic !== ZSTD_MAGIC) fail(`bad magic 0x${magic.toString(16)}`);
    const start = off;
    off += 4;
    if (off >= buf.length) fail('missing frame header descriptor');
    const fhd = buf[off++];
    const fcsFlag = (fhd >> 6) & 0x3;
    const singleSegment = (fhd >> 5) & 0x1;
    const checksumFlag = (fhd >> 2) & 0x1;
    const didFlag = fhd & 0x3;
    if (!singleSegment) off += 1; // Window_Descriptor
    off += [0, 1, 2, 4][didFlag];
    off += [singleSegment ? 1 : 0, 2, 4, 8][fcsFlag];
    if (off > buf.length) fail('truncated frame header');
    // blocks
    for (;;) {
      if (off + 3 > buf.length) fail('truncated block header');
      const h = buf.readUIntLE(off, 3);
      off += 3;
      const last = h & 1;
      const type = (h >> 1) & 3;
      const size = h >> 3;
      if (type === 3) fail('reserved block type');
      const dataSize = type === 1 ? 1 : size; // RLE 只占 1 字节
      off += dataSize;
      if (off > buf.length) fail('truncated block payload');
      if (last) break;
    }
    if (checksumFlag) {
      off += 4;
      if (off > buf.length) fail('truncated checksum');
    }
    frames.push({ start, end: off, skippable: false });
  }
  return frames;
}

/** 解码整个多帧日志为 UTF-8 文本；撕裂的末尾帧会被拒绝（由调用方决定是否容忍）。 */
export function decodeZstdFrames(buf, { allowTruncatedTail = false } = {}) {
  let frames;
  try {
    frames = scanZstdFrames(buf);
  } catch (error) {
    if (!allowTruncatedTail) throw error;
    // 找出完整前缀：从末尾逐步去掉残缺帧不可行，这里按扫描到的前缀处理
    frames = [];
    let off = 0;
    while (off < buf.length) {
      try {
        const rest = scanZstdFrames(buf.subarray(off));
        if (rest.length === 0) break;
        // 只取一个帧
        const first = scanZstdFrames(buf.subarray(off)).find((f) => !f.skippable);
        if (!first) break;
        frames.push({ start: off, end: off + first.end, skippable: false });
        off += first.end;
      } catch {
        break;
      }
    }
  }
  const chunks = [];
  for (const frame of frames) {
    if (frame.skippable) continue;
    chunks.push(zlib.zstdDecompressSync(buf.subarray(frame.start, frame.end)));
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** 读取 DSH 会话日志文件：返回 { header, events, lines, frameCount, bytes }。 */
export function readDshLog(buf) {
  const text = decodeZstdFrames(buf);
  const lines = text.split('\n').filter((line) => line.length > 0);
  if (lines.length === 0) throw new Error('empty dsh session log');
  const header = JSON.parse(lines[0]);
  const events = lines.slice(1).map((line) => JSON.parse(line));
  return { header, events, lines, frameCount: scanZstdFrames(buf).length, bytes: buf.length };
}

/** 把一个字符串/缓冲编码成一个独立 zstd 帧（带校验和，与 DSH 写入端同参）。 */
export function zstdFrame(text) {
  return zlib.zstdCompressSync(Buffer.from(text, 'utf8'), ZSTD_OPTS);
}

/** 新建日志的完整字节：首帧仅 header 行，其后每批事件一帧。 */
export function encodeDshLog(header, events, batchSize = 64) {
  const parts = [zstdFrame(`${JSON.stringify(header)}\n`)];
  for (let i = 0; i < events.length; i += batchSize) {
    const batch = events.slice(i, i + batchSize).map((event) => JSON.stringify(event)).join('\n');
    parts.push(zstdFrame(`${batch}\n`));
  }
  return Buffer.concat(parts);
}

/** 追加事件（一帧或多帧；批大小同 encodeDshLog）。 */
export function encodeEventsAppend(events, batchSize = 64) {
  const parts = [];
  for (let i = 0; i < events.length; i += batchSize) {
    const batch = events.slice(i, i + batchSize).map((event) => JSON.stringify(event)).join('\n');
    parts.push(zstdFrame(`${batch}\n`));
  }
  return Buffer.concat(parts);
}

// ---------------------------------------------------------------------------
// workspace.json（unit workspace v2/v3）读写与不变量
//
// v2：workspace 自带 path 字段。
// v3（DSH 2026-12 升级后）：workspace 改存 defaultEnvironmentId，目录路径在
//     tables.environments[envId].resources[{kind:'dir', path}] 里。
// 两种结构都支持；写回时保持 state 当前的版本形态。
// ---------------------------------------------------------------------------
export function loadWorkspaceState(dshHome) {
  return readJson(dshPaths(dshHome).workspaceJson);
}

/** state 是否为 v3（workspace 通过 environment 关联目录）。 */
export function isWorkspaceV3(state) {
  return Number(state?.unit?.version) >= 3 || !!state?.tables?.environments;
}

/** 解析一个 workspace 对应的目录路径（兼容 v2 path 与 v3 environment）。 */
export function workspaceDirOf(state, ws) {
  if (!ws || typeof ws !== 'object') return '';
  if (typeof ws.path === 'string' && ws.path) return ws.path;
  const envId = ws.defaultEnvironmentId;
  const env = envId ? state?.tables?.environments?.[envId] : null;
  if (env && Array.isArray(env.resources)) {
    const dir = env.resources.find((r) => r && r.kind === 'dir' && typeof r.path === 'string' && r.path);
    if (dir) return dir.path;
  }
  return '';
}

/**
 * DSH 启动时会执行的不变量（违反即 `workspace domain is inconsistent` 整栏消失）：
 *  1) global.workspaceIds 无重复且与 tables.workspaces 的键一一对应；
 *  2) 所有 workspace 的目录路径（v2 path / v3 defaultEnvironmentId 指向的 dir 资源）全局唯一；
 *  3) 所有 sessionIds 全局唯一（同一工作区内重复同样违规）；
 *  4) 每个 sessionId 都必须有真实会话文件（这里只报告不抛错，因为缺失由 DSH 过滤而非致命）。
 */
export function validateWorkspaceState(state, dshHome) {
  const errors = [];
  const warnings = [];
  const workspaces = state?.tables?.workspaces;
  const ids = state?.global?.workspaceIds;
  if (!workspaces || typeof workspaces !== 'object') errors.push('missing tables.workspaces');
  if (!Array.isArray(ids)) errors.push('missing global.workspaceIds');
  if (errors.length) return { errors, warnings };
  const tableKeys = Object.keys(workspaces);
  const idSet = new Set();
  for (const id of ids) {
    if (idSet.has(id)) errors.push(`duplicate workspaceId in workspaceIds: ${id}`);
    idSet.add(id);
  }
  for (const key of tableKeys) {
    if (!idSet.has(key)) errors.push(`workspace ${key} not listed in workspaceIds`);
  }
  for (const id of ids) {
    if (!tableKeys.includes(id)) errors.push(`workspaceIds lists unknown workspace ${id}`);
  }
  const seenPath = new Map();
  const seenSession = new Map();
  for (const [id, ws] of Object.entries(workspaces)) {
    const dir = workspaceDirOf(state, ws);
    if (!dir) {
      if (ws && ws.defaultEnvironmentId) {
        const env = state?.tables?.environments?.[ws.defaultEnvironmentId];
        if (!env) errors.push(`workspace ${id} defaultEnvironmentId ${ws.defaultEnvironmentId} not found in environments`);
        else errors.push(`workspace ${id} environment ${ws.defaultEnvironmentId} has no dir resource`);
      } else {
        errors.push(`workspace ${id} missing path`);
      }
    } else if (seenPath.has(dir)) errors.push(`duplicate workspace path: ${dir} (${seenPath.get(dir)} & ${id})`);
    else seenPath.set(dir, id);
    if (!Array.isArray(ws?.sessionIds)) { errors.push(`workspace ${id} sessionIds is not an array`); continue; }
    for (const sid of ws.sessionIds) {
      if (seenSession.has(sid)) errors.push(`session ${sid} accounted by both ${seenSession.get(sid)} and ${id}`);
      else seenSession.set(sid, id);
    }
  }
  // 会话文件存在性（只告警：DSH 读取时会过滤缺失项）
  const missing = 0;
  for (const sid of seenSession.keys()) {
    const files = findSessionFiles(dshHome, sid);
    if (files.length === 0) warnings.push(`session ${sid} registered but no file in sessions/`);
  }
  return { errors, warnings };
}

/** 在 sessions/ 下按会话目录名找所有 session-<id>（返回 [{projectDir, sessionId, dir, file}]）。 */
export function findSessionFiles(dshHome, sessionId) {
  const root = dshPaths(dshHome).sessionsDir;
  const out = [];
  if (!fs.existsSync(root)) return out;
  const wanted = encodeSegment(sessionId);
  for (const pk of fs.readdirSync(root)) {
    const p = path.join(root, pk);
    if (!fs.statSync(p).isDirectory()) continue;
    for (const s of fs.readdirSync(p)) {
      if (s !== wanted) continue;
      const dir = path.join(p, s);
      const file = path.join(dir, 'session.v4.jsonl.zstd');
      if (fs.existsSync(file)) out.push({ projectDir: pk, sessionId, dir, file });
    }
  }
  return out;
}

export function sessionLogExists(dshHome, cwd, sessionId) {
  return fs.existsSync(sessionLogFile(dshHome, cwd, sessionId));
}

// ---------------------------------------------------------------------------
// 附件库（内容寻址）：attachments/v1/objects/<2hex>/<sha256>
// ---------------------------------------------------------------------------
export function attachmentObjectPath(dshHome, sha256hex) {
  return path.join(dshPaths(dshHome).attachmentsDir, 'v1', 'objects', sha256hex.slice(0, 2), sha256hex);
}
export function attachmentExists(dshHome, sha256hex) {
  return fs.existsSync(attachmentObjectPath(dshHome, sha256hex));
}
/** 复制一个已校验的 WB blob 到 DSH 附件库（幂等；对象文件只读）。返回是否新建。 */
export function ensureAttachment(dshHome, blobBuf, sha256hex) {
  const dest = attachmentObjectPath(dshHome, sha256hex);
  if (fs.existsSync(dest)) return { path: dest, created: false };
  mkdirp(path.dirname(dest));
  const tmp = `${dest}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, blobBuf, { mode: 0o444 });
  fs.renameSync(tmp, dest);
  return { path: dest, created: true };
}

// ---------------------------------------------------------------------------
// 进程检查：DSH 必须关闭才能写
// ---------------------------------------------------------------------------
export function dshProcessHint() {
  return '请先完全退出 DeepSeek Harness（含托盘/后台），再执行写入；DSH 运行时会用内存状态覆盖 workspace.json。';
}
