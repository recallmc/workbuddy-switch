// DSH 会话投影缓存（storages/session_projcache/sessions/<sessionId>.json）的读写与校验。
//
// 为什么导入必须写它：DSH 侧栏（Session list）只从该缓存读 `title` 投影，**不读会话日志**
// （见 @deepseek-ai/dsh-session-projection-cache README：「Session list 与 list_session 工具只选 title」
// 以及「缓存侧不做冷重折叠」）。因此只写会话日志的导入会话在侧栏会显示「未命名」，
// 直到用户点开它、DSH 折叠日志并把检查点写回缓存为止。
//
// 磁盘格式（per-record JSON 域，unit version 7，compatibleVersions [3,4,5,6]）：
//   {"version":7,"record":{"identity":{...},"rows":{"<key>":{"ver":N,"seq":N,"val":<JSON>}}}}\n
// 读取方（dsh-storage-json parseRecord + storage-domain）会校验版本戳与记录 schema；
// 通不过的记录按 `invalidRecords: 'backup-and-skip'` 被挪成 <key>.json.bak.<stamp>，不会拖垮启动。
import fs from 'node:fs';
import path from 'node:path';

export const PROJCACHE_DOMAIN = 'session_projcache';
export const PROJCACHE_VERSION = 7;
export const PROJCACHE_COMPATIBLE_VERSIONS = [3, 4, 5, 6];
/** dsh-session-title 的 titleProjectionDefinition.stateVersion */
export const TITLE_ROW_VERSION = 1;

export function projcacheSessionsDir(dshHome) {
  return path.join(dshHome, 'storages', PROJCACHE_DOMAIN, 'sessions');
}

export function projcacheFile(dshHome, sessionId) {
  return path.join(projcacheSessionsDir(dshHome), `${sessionId}.json`);
}

/**
 * 官方 `lifecycleIdentityOf` + `identityOf`：header 见证的生命周期字段 + 精确继承切点。
 * 未种子化（isSeeded=false）会话的 inheritedEventCount 必须是 0，否则官方 identityOf 直接抛错。
 */
export function identityOfHeader(header) {
  const identity = {
    formatVersion: header.version,
    createdAt: header.createdAt,
    isSeeded: header.isSeeded === true,
    inheritedEventCount: 0,
  };
  if (header.cwd !== undefined) identity.cwd = header.cwd;
  return identity;
}

/** 与官方 spec `isCheckpointRow` 同构：ver 非负安全整数、seq 整数 ≥ -1 且非 -0、val 存在。 */
export function isCheckpointRow(value) {
  if (typeof value !== 'object' || value === null) return false;
  const { ver, seq, val } = value;
  return Number.isSafeInteger(ver) && ver >= 0
    && Number.isSafeInteger(seq) && seq >= -1 && !Object.is(seq, -0)
    && val !== undefined;
}

export function isCheckpointRows(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && Object.values(value).every(isCheckpointRow);
}

/** 官方 `lifecycleIdentityMatches`：createdAt / cwd / isSeeded 必须逐一相等。 */
export function lifecycleMatches(stored, header) {
  return stored.createdAt === header.createdAt
    && stored.cwd === header.cwd
    && (stored.isSeeded ?? false) === (header.isSeeded === true);
}

/** 官方 `currentLifecycleMatches`：formatVersion 必须等于 header.version（缺失/更高都不匹配）。 */
export function identityMatches(stored, header) {
  return stored.formatVersion === header.version && lifecycleMatches(stored, header);
}

/** 读取一个会话的缓存记录并做结构校验；返回 { ok, file, record?, reason? }。 */
export function readRecord(dshHome, sessionId) {
  const file = projcacheFile(dshHome, sessionId);
  if (!fs.existsSync(file)) return { ok: false, reason: 'missing', file };
  let doc;
  try { doc = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return { ok: false, reason: 'malformed', file }; }
  if (typeof doc !== 'object' || doc === null) return { ok: false, reason: 'malformed', file };
  const { version, record } = doc;
  const accepted = version === PROJCACHE_VERSION || PROJCACHE_COMPATIBLE_VERSIONS.includes(version);
  if (typeof version !== 'number' || !accepted) return { ok: false, reason: `version-${version}`, file };
  if (typeof record !== 'object' || record === null) return { ok: false, reason: 'malformed', file };
  const { identity, rows } = record;
  if (typeof identity !== 'object' || identity === null) return { ok: false, reason: 'malformed', file };
  if (!isCheckpointRows(rows)) return { ok: false, reason: 'rows', file };
  return { ok: true, file, record };
}

/** 官方 `serializeRecord`：紧凑 JSON + 结尾换行。 */
export function serializeRecord(version, record) {
  return `${JSON.stringify({ version, record })}\n`;
}

function moveAside(file) {
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 12); // YYYYMMDDHHmm
  const dest = `${file}.bak.${stamp}`;
  fs.renameSync(file, dest);
  return dest;
}

/**
 * 写入/更新一个会话的 title 检查点（原子写）。
 * - 无记录 → 新建（只含 title 行；其余投影缺失时 DSH 打开会话会冷折叠补齐）
 * - 有记录且 identity 匹配 → 保留其它行，只替换 title 行（seq 推到 lastSeq）
 * - 有记录但 identity 不匹配（DSH 端换过生命周期）或结构不可用 → 不覆盖，挪成 .bak.<stamp> 后新建
 * @returns {{action:'created'|'updated'|'replaced', file:string, backup?:string}}
 */
export function writeTitleCheckpoint(dshHome, { header, lastSeq, title }) {
  const file = projcacheFile(dshHome, header.id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const existing = readRecord(dshHome, header.id);
  let rows = {};
  let backup;
  if (existing.ok) {
    if (identityMatches(existing.record.identity, header)) rows = { ...existing.record.rows };
    else backup = moveAside(file);
  } else if (existing.reason !== 'missing') {
    backup = moveAside(file);
  }
  rows.title = { ver: TITLE_ROW_VERSION, seq: lastSeq, val: title };
  const record = { identity: identityOfHeader(header), rows };
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, serializeRecord(PROJCACHE_VERSION, record));
  fs.renameSync(tmp, file);
  return { action: backup ? 'replaced' : existing.ok ? 'updated' : 'created', file, backup };
}

/**
 * 校验一个会话的缓存能否给侧栏提供正确标题：
 * 记录可读 + identity 与 header 匹配 + title 行版本正确 + 值与日志最后标题一致。
 */
export function checkTitleCheckpoint(dshHome, header, expectedTitle) {
  const r = readRecord(dshHome, header.id);
  if (!r.ok) return { ok: false, reason: r.reason };
  if (!identityMatches(r.record.identity, header)) return { ok: false, reason: 'identity-mismatch' };
  const row = r.record.rows.title;
  if (!row) return { ok: false, reason: 'title-row-missing' };
  if (row.ver !== TITLE_ROW_VERSION) return { ok: false, reason: `title-ver-${row.ver}` };
  if (expectedTitle != null && row.val !== expectedTitle) return { ok: false, reason: 'title-mismatch', actual: row.val };
  return { ok: true, title: row.val };
}
