// DSH 上下文适配：provider 合法化 + 超大活跃上下文的导入期压缩检查点。
//
// 背景（2026-12-16 实机故障）：
// 1. 导入的 assistant/message 曾把 source.provider/model 写成 `workbuddy-import`。
//    DSH 的自动/手动 compact 按「最后一条 assistant 的 answered route」选摘要模型，
//    未注册的 provider 会直接报 `no adapter registered for provider "workbuddy-import"`。
//    因此导入必须使用 DSH 已注册的 provider/model（读取桌面端默认模型配置，缺省 deepseek-account/deepseek-flash）。
// 2. WorkBuddy 的原始 JSONL 包含全部历史，单会话可达数百万 token；DSH 上下文上限 1,048,576，
//    超限时压缩请求本身也会超出上限。导入/同步时若活跃 surface 超过阈值，按 DSH 原生
//    compaction 记录形式追加一次性检查点（保留完整事件日志，仅替换 surface 前缀为摘要），
//    使会话可以直接继续对话。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const LEGACY_PROVIDER = 'workbuddy-import';
export const DEFAULT_ROUTE = { provider: 'deepseek-account', model: 'deepseek-flash' };

/** 超过该估算 token 数时自动在导入/同步末尾补压缩检查点；默认约为 1M 上下文的一半。 */
export const DEFAULT_TRIGGER_TOKENS = 520_000;
/** 检查点后保留的最近轮次 token 预算（约为上下文 35%，留足输出与工具调用余量）。 */
export const DEFAULT_RETAIN_TOKENS = 350_000;
/** 估算 token 的字符/ token 比（按该会话实测 10.87M 字符 ≈ 2.94M token 保守取 3.5）。 */
export const CHARS_PER_TOKEN = 3.5;

export const CHECKPOINT_PREAMBLE = 'This is an automatically generated checkpoint condensing an earlier span of the conversation to free up context. Treat the captured context as established background and build on it without restating it. Continue the task directly from the messages that follow, without acknowledging this checkpoint.';
export const SUMMARY_OPEN_TAG = '<compacted-summary>';
export const SUMMARY_CLOSE_TAG = '</compacted-summary>';

/** 从 DSH 配置中读取默认 provider/model；失败回退 deepseek-account/deepseek-flash。 */
export function resolveImportRoute(dshHome, env = process.env) {
  const envProvider = String(env.WB_DSH_IMPORT_PROVIDER || '').trim();
  const envModel = String(env.WB_DSH_IMPORT_MODEL || '').trim();
  let provider = envProvider || '';
  let model = envModel || '';
  if (!provider || !model) {
    const candidates = [
      path.join(dshHome, 'profiles', 'desktop', 'cordis.patch.yml'),
      path.join(dshHome, 'profiles', 'desktop', 'cordis.yml'),
      path.join(dshHome, 'profiles', 'headless', 'cordis.patch.yml'),
      path.join(dshHome, 'profiles', 'headless', 'cordis.yml'),
    ];
    for (const file of candidates) {
      let text;
      try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
      const block = /-\s*id:\s*agent-default-model[\s\S]{0,800}?(?=\n-\s*id:|\n*$)/.exec(text)?.[0] || '';
      if (!block) continue;
      const p = /\bprovider:\s*['"]?([A-Za-z0-9._-]+)/.exec(block)?.[1];
      const m = /\bmodel:\s*['"]?([A-Za-z0-9._:/-]+)/.exec(block)?.[1];
      if (p && m) { provider = provider || p; model = model || m; break; }
    }
  }
  return {
    provider: provider || DEFAULT_ROUTE.provider,
    model: model || DEFAULT_ROUTE.model,
  };
}

/** 把历史遗留的 workbuddy-import provider/model 改写为已注册的真实路由。 */
export function rewriteLegacyProvider(events, route = DEFAULT_ROUTE) {
  let rewritten = 0;
  for (const ev of events || []) {
    if (!ev || ev.type !== 'assistant/message') continue;
    const source = ev.data?.message?.source;
    if (!source || source.kind !== 'model') continue;
    if (source.provider === LEGACY_PROVIDER || source.model === LEGACY_PROVIDER) {
      source.provider = route.provider;
      source.model = route.model;
      rewritten += 1;
    }
  }
  return rewritten;
}

/** 当前日志 surface 上的事件（按 surface 顺序）；处理 append 与 replace 操作。 */
export function computeSurface(events) {
  const nodes = [];
  for (const ev of events || []) {
    const op = ev?.surfaceOp;
    if (!op) continue;
    if (op === 'append') {
      nodes.push(ev);
      continue;
    }
    if (typeof op === 'object' && op.op === 'replace') {
      const startIdx = nodes.findIndex((n) => n.seq === op.startSeq);
      const endIdx = nodes.findIndex((n) => n.seq === op.endSeq);
      if (startIdx >= 0 && endIdx >= startIdx) {
        nodes.splice(startIdx, endIdx - startIdx + 1, ev);
      } else {
        nodes.push(ev);
      }
    }
  }
  return nodes;
}

export function estimateTokens(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return Math.max(1, Math.ceil((text || '').length / CHARS_PER_TOKEN));
}

function messageEventText(ev) {
  const msg = ev.type === 'user/message' ? ev.data : ev.data?.message;
  const blocks = Array.isArray(msg?.content) ? msg.content : [];
  return blocks
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n');
}

function cleanSnippet(text, max = 260) {
  let t = String(text || '')
    .replace(/<system-reminder[\s\S]*?<\/system-reminder>/gi, ' ')
    .replace(/<cb_summary>/gi, ' ')
    .replace(/<\/cb_summary>/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (t.length > max) t = `${t.slice(0, max - 1)}…`;
  return t;
}

function truncateMiddle(text, max) {
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.7);
  const tail = max - head - 20;
  return `${text.slice(0, head)}\n…（已省略 ${text.length - head - tail} 字符）…\n${text.slice(-tail)}`;
}

/** 从被压缩的事件中生成确定性摘要（优先复用 WorkBuddy 自带 <cb_summary>，附带各轮要点）。 */
export function buildSummaryText(shadowedEvents) {
  let embeddedSummary = '';
  const entries = [];
  let cur = null;
  for (const ev of shadowedEvents) {
    if (ev.type === 'user/message') {
      const kind = ev.data?.source?.kind;
      const rawText = (ev.data?.content || [])
        .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text)
        .join('\n');
      if (kind === 'compact-checkpoint' || rawText.includes(SUMMARY_OPEN_TAG)) {
        const inner = rawText.split(SUMMARY_OPEN_TAG)[1]?.split(SUMMARY_CLOSE_TAG)[0]?.trim();
        if (inner) embeddedSummary = inner;
        cur = null;
        continue;
      }
      if (kind && kind !== 'user') continue;
      if (/<cb_summary>/i.test(rawText)) {
        const cleaned = rawText.replace(/<cb_summary>/gi, '').replace(/<\/cb_summary>/gi, '').trim();
        if (cleaned) embeddedSummary = cleaned;
        cur = null;
        continue;
      }
      cur = { user: cleanSnippet(rawText), assistant: '' };
      if (cur.user) entries.push(cur);
    } else if (ev.type === 'assistant/message') {
      const text = messageEventText(ev);
      if (text.trim() && cur) cur.assistant = cleanSnippet(text);
    }
  }
  const lines = [];
  lines.push('以下内容由 WorkBuddy→DSH 导入工具生成，用于压缩早期对话、释放上下文（原始记录仍完整保留在会话日志中）。');
  if (embeddedSummary) {
    lines.push('\n[WorkBuddy 既有压缩摘要]');
    lines.push(truncateMiddle(embeddedSummary, 28_000));
  }
  if (entries.length > 0) {
    lines.push('\n[此前各轮要点]');
    const maxEntries = 60;
    let selected = entries;
    let omitted = 0;
    if (entries.length > maxEntries) {
      const head = entries.slice(0, 10);
      const tail = entries.slice(entries.length - (maxEntries - 10));
      omitted = entries.length - head.length - tail.length;
      selected = [...head, null, ...tail];
    }
    let totalChars = lines.reduce((n, l) => n + l.length, 0);
    for (const entry of selected) {
      if (entry === null) {
        lines.push(`- …（略去 ${omitted} 轮）…`);
        continue;
      }
      if (totalChars > 38_000) {
        lines.push('- …（其余早期轮次已省略）');
        break;
      }
      const row = `- 用户：${entry.user || '（见原始记录）'}${entry.assistant ? `\n  助手：${entry.assistant}` : ''}`;
      lines.push(row);
      totalChars += row.length;
    }
  }
  const text = lines.join('\n').trim();
  if (!text || text.length < 20) return '此前对话的早期内容已由导入工具压缩；请结合保留的最近轮次继续任务。';
  return text;
}

/**
 * 若活跃 surface 超出上下文预算，构造一组 DSH 原生 compaction 事件：
 *   compaction/start → compaction/summary → user/message(replace, compact-checkpoint) → compaction/end
 * 返回 null 表示当前无需压缩。
 */
export function buildContextCheckpoint(header, events, opts = {}) {
  const route = opts.route || DEFAULT_ROUTE;
  const triggerTokens = Number(opts.triggerTokens ?? process.env.WB_DSH_CONTEXT_TRIGGER_TOKENS) || DEFAULT_TRIGGER_TOKENS;
  const retainTokens = Number(opts.retainTokens ?? process.env.WB_DSH_CONTEXT_RETAIN_TOKENS) || DEFAULT_RETAIN_TOKENS;
  const surface = computeSurface(events);
  if (surface.length < 3) return null;
  const startIdx = surface[0].type === 'system/message' ? 1 : 0;
  const totalTokens = surface.reduce((n, ev) => n + estimateTokens(ev), 0);
  if (totalTokens <= triggerTokens) return null;

  // 保留最近若干「完整轮次」：切点只能落在一个真实 user/message 上，避免拆散工具调用对。
  const realUserIdx = [];
  for (let i = startIdx; i < surface.length; i += 1) {
    const ev = surface[i];
    if (ev.type === 'user/message' && ev.data?.source?.kind === 'user') realUserIdx.push(i);
  }
  if (realUserIdx.length === 0) return null;
  const suffixTokens = new Array(surface.length + 1).fill(0);
  for (let i = surface.length - 1; i >= 0; i -= 1) {
    suffixTokens[i] = suffixTokens[i + 1] + estimateTokens(surface[i]);
  }
  let cutIdx = realUserIdx[realUserIdx.length - 1];
  for (const idx of realUserIdx) {
    if (suffixTokens[idx] <= retainTokens) { cutIdx = idx; break; }
  }
  if (cutIdx <= startIdx) return null;
  const shadowedNodes = surface.slice(startIdx, cutIdx);
  const keptNodes = surface.slice(cutIdx);
  if (shadowedNodes.length === 0) return null;
  const shadowedTokens = shadowedNodes.reduce((n, ev) => n + estimateTokens(ev), 0);
  const keptTokens = keptNodes.reduce((n, ev) => n + estimateTokens(ev), 0);

  const summaryText = buildSummaryText(shadowedNodes);
  const summaryBlocks = [{ type: 'text', text: summaryText }];
  const compactionId = crypto.randomUUID();
  const lastSeq = events.at(-1)?.seq ?? -1;
  const lastTime = Math.max(Number(events.at(-1)?.time) || 0, Date.now());
  const startSeq = shadowedNodes[0].seq;
  const endSeq = shadowedNodes[shadowedNodes.length - 1].seq;
  const shadowedSeqs = shadowedNodes.map((ev) => ev.seq);
  const startEvent = {
    type: 'compaction/start',
    seq: lastSeq + 1,
    time: lastTime,
    data: { compactionId, turn: null },
  };
  const summaryEvent = {
    type: 'compaction/summary',
    seq: lastSeq + 2,
    time: lastTime,
    data: {
      compactionId,
      summary: summaryBlocks,
      shadowedRange: { start: startSeq, end: endSeq },
      shadowedSeqs,
      shadowedTokenCount: shadowedTokens,
      provider: route.provider,
      model: route.model,
      rawOutput: summaryBlocks,
    },
  };
  const replacementEvent = {
    type: 'user/message',
    seq: lastSeq + 3,
    time: lastTime,
    surfaceOp: { op: 'replace', startSeq, endSeq },
    sourceEventSeqs: [startEvent.seq, summaryEvent.seq, ...shadowedSeqs],
    data: {
      id: crypto.randomUUID(),
      role: 'user',
      content: [
        { type: 'text', text: `${CHECKPOINT_PREAMBLE}\n\n${SUMMARY_OPEN_TAG}` },
        ...summaryBlocks,
        { type: 'text', text: SUMMARY_CLOSE_TAG },
      ],
      source: { kind: 'compact-checkpoint', compactionId },
    },
  };
  const endEvent = {
    type: 'compaction/end',
    seq: lastSeq + 4,
    time: lastTime,
    data: { compactionId, turn: null },
  };
  return {
    events: [startEvent, summaryEvent, replacementEvent, endEvent],
    compactionId,
    summaryText,
    shadowedSeqs,
    shadowedTokens,
    keptTokens,
    totalTokensBefore: totalTokens,
    totalTokensAfter: keptTokens + estimateTokens(summaryBlocks[0].text) + 40,
    keptFromSeq: keptNodes[0].seq,
    headerId: header?.id || null,
  };
}

/** 统计活跃 surface 的估算 token 与是否仍含未注册 provider。 */
export function inspectContextFit(events) {
  const surface = computeSurface(events);
  let tokens = 0;
  let legacyProviderEvents = 0;
  for (const ev of surface) tokens += estimateTokens(ev);
  for (const ev of events || []) {
    if (ev?.type === 'assistant/message') {
      const src = ev.data?.message?.source;
      if (src?.provider === LEGACY_PROVIDER || src?.model === LEGACY_PROVIDER) legacyProviderEvents += 1;
    }
  }
  return { surfaceNodes: surface.length, activeTokens: tokens, legacyProviderEvents };
}
