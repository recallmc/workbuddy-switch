/**
 * 会话内容指纹：用于识别「同一对话的多个副本」。
 *
 * 背景（2026-12-15 排查）：WorkBuddy 里同一段对话常存在多个副本（跨账号导入、手动复制、
 * 客户端迁移都会产生新 sessionId 的同内容 jsonl）。原先的去重靠 `parseSessionBytes().contentDigest`，
 * 但它是**逐字节精确**摘要，存在两个致命缺陷：
 *
 *   1. 副本正文里**内嵌了各自的 sessionId / 请求哈希**。例如助手消息文本
 *      `429 queue.waiting.title (01a1bf6720607e17af177a9db43dff99/0159df99-9a06-4bd8-...)`，
 *      两个副本只有尾巴上的 id 不同 —— 键级黑名单（VOLATILE_KEYS）剔不掉**字符串内部**的 id，
 *      于是摘要必然不同，去重失效。
 *   2. 副本的**轮数可能不同**（一份是另一份的前缀：用户在其中一份里多聊了几轮）。
 *      全量摘要对「前缀包含」关系完全无感，同样判为不同会话。
 *
 * 这里的指纹改为**按轮**计算：对每一轮的用户消息内容做归一化后取哈希，得到一个指纹序列。
 * 判定规则是「同 cwd 下，两个指纹序列存在前缀包含关系 ⇒ 同一对话的副本」。
 *
 * 归一化只抹掉「必然因副本而异」的噪声，绝不改动语义内容：
 *   - UUID → <id>，16 位以上十六进制串 → <hex>
 *   - 折叠连续空白
 * 这样内嵌 sessionId / traceId / 请求哈希的差异被消除，而真实文本差异全部保留。
 */
import crypto from 'node:crypto';

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const HEX_RE = /\b[0-9a-f]{16,}\b/gi;

/** 抹掉 id 类噪声并折叠空白；语义内容原样保留。 */
export function normalizeText(input) {
  return String(input ?? '')
    .replace(UUID_RE, '<id>')
    .replace(HEX_RE, '<hex>')
    .replace(/\s+/g, ' ')
    .trim();
}

export function fingerprintOf(input) {
  return crypto.createHash('sha256').update(normalizeText(input)).digest('hex').slice(0, 16);
}

/** 提取一条 WorkBuddy user message 的可比较内容（content 优先，退回整条）。 */
export function wbTurnContent(turn) {
  const u = turn?.user;
  if (!u) return '';
  const c = u.content;
  if (c === undefined || c === null) return JSON.stringify(u);
  return JSON.stringify(c);
}

/** WorkBuddy 解析结果 → 每轮指纹序列。 */
export function wbTurnFingerprints(turns) {
  return (turns || []).map((t) => fingerprintOf(wbTurnContent(t)));
}

/** DSH 侧 user/message 事件 → 可比较内容。 */
export function dshUserContent(event) {
  const c = event?.data?.content;
  if (c === undefined || c === null) return JSON.stringify(event?.data ?? {});
  return JSON.stringify(c);
}

/** DSH 日志事件 → 每轮指纹序列（每个 user/message 视为一轮）。 */
export function dshTurnFingerprints(events) {
  return (events || []).filter((e) => e.type === 'user/message').map((e) => fingerprintOf(dshUserContent(e)));
}

/**
 * 两个指纹序列是否属于同一对话（完全相同，或其中一个是另一个的前缀）。
 * 长度为 0 的序列一律判否 —— 没有用户消息就没有可比内容，不能据此认定重复。
 */
export function isSameConversation(a, b) {
  const n = Math.min(a.length, b.length);
  if (n === 0) return false;
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * 在同一 cwd 的候选里做并查集分组，找出互为副本的组。
 * @param {Array<{key:string, fps:string[], updatedAt?:number, id:string}>} items
 * @returns {Array<Array<number>>} 每个组的下标数组（只返回成员数 ≥ 2 的组）
 */
export function groupDuplicates(items) {
  const parent = items.map((_, i) => i);
  const find = (i) => {
    while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; }
    return i;
  };
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      if (!isSameConversation(items[i].fps, items[j].fps)) continue;
      const ra = find(i), rb = find(j);
      if (ra !== rb) parent[rb] = ra;
    }
  }
  const groups = new Map();
  for (let i = 0; i < items.length; i++) {
    const r = find(i);
    if (!groups.has(r)) groups.set(r, []);
    groups.get(r).push(i);
  }
  return [...groups.values()].filter((g) => g.length >= 2);
}

/**
 * 从一组副本中选出规范副本：
 *  1. 指纹序列最长者（内容最完整，避免把后续新增轮次丢给别名）
 *  2. 并列取 updatedAt 最新
 *  3. 再并列取 id 字典序最小（保证结果稳定、可复现）
 * @returns {{canonical:number, aliases:number[]}}
 */
export function pickCanonical(items, indexes) {
  const sorted = [...indexes].sort((x, y) => {
    const a = items[x], b = items[y];
    if (b.fps.length !== a.fps.length) return b.fps.length - a.fps.length;
    const ua = Number(a.updatedAt) || 0, ub = Number(b.updatedAt) || 0;
    if (ub !== ua) return ub - ua;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  return { canonical: sorted[0], aliases: sorted.slice(1) };
}
