// WorkBuddy 会话（user/assistant/reasoning/function_call/result + image_blob_ref）→ DSH v4 种子会话事件。
// 事件形状照 DSH 官方导入插件 @deepseek-ai/dsh-deepseek-chat-import 的 LogBuilder 构造。
import crypto from 'node:crypto';
import { DEFAULT_ROUTE } from './context-fit.mjs';

// 必须使用 DSH 已注册的 provider/model（compact 摘要按 answered route 选适配器；
// 之前的伪 provider `workbuddy-import` 会导致 `no adapter registered for provider`）。
export const PROVIDER = DEFAULT_ROUTE.provider;
export const MODEL = DEFAULT_ROUTE.model;
export const MAX_TITLE_BYTES = 80;

const defaultIdGen = () => crypto.randomUUID();

/** 与 @deepseek-ai/dsh-session-title 的 normalizeSessionTitle 等价：清洗控制符/转义、折叠空白、UTF-8 预算截断。 */
export function normalizeTitle(input, maxBytes = MAX_TITLE_BYTES) {
  let text = String(input ?? '');
  text = text
    .replace(/\u001B\][^\u0007\u001B]*(?:\u0007|\u001B\\)/gu, '')
    .replace(/\u001B\[[0-?]*[ -/]*[@-~]/gu, '')
    .replace(/\u001B[@-Z\\-_]/gu, '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/gu, '')
    .replace(/[\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let out = '';
  let used = 0;
  for (const ch of text) {
    const bytes = Buffer.byteLength(ch, 'utf8');
    if (used + bytes > maxBytes) break;
    out += ch;
    used += bytes;
  }
  return out.trimEnd();
}

/** 标题来源优先级：custom_title > title > 最新 ai-title。 */
export function pickRawTitle(row, aiTitle) {
  for (const candidate of [row.custom_title, row.title, aiTitle]) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate;
  }
  return '';
}

function reasoningText(raw) {
  const fromContent = Array.isArray(raw.content) ? raw.content.map((b) => (b && typeof b.text === 'string' ? b.text : '')).join('') : '';
  if (fromContent.trim()) return fromContent;
  if (Array.isArray(raw.rawContent)) {
    const joined = raw.rawContent
      .map((b) => (b && (b.type === 'reasoning_text' || b.type === 'text') && typeof b.text === 'string' ? b.text : ''))
      .join('\n');
    if (joined.trim()) return joined;
  }
  if (typeof raw.text === 'string') return raw.text;
  return fromContent || '';
}

function assistantTextBlocks(raw) {
  const out = [];
  for (const block of raw.content || []) {
    if (!block || typeof block !== 'object') continue;
    if ((block.type === 'output_text' || block.type === 'text' || block.type === 'input_text') && typeof block.text === 'string') {
      if (block.text.length > 0) out.push({ type: 'text', text: block.text });
    } else if (typeof block.text === 'string' && block.text.length > 0) {
      out.push({ type: 'text', text: block.text });
    }
  }
  return out;
}

function resultContent(raw) {
  const o = raw.output;
  if (typeof o === 'string') return [{ type: 'text', text: o }];
  if (o && typeof o === 'object' && !Array.isArray(o)) {
    if (typeof o.text === 'string') return [{ type: 'text', text: o.text }];
    if (Object.keys(o).length === 0) return [{ type: 'text', text: '' }];
    return [{ type: 'text', text: JSON.stringify(o) }];
  }
  if (Array.isArray(o)) return [{ type: 'text', text: JSON.stringify(o) }];
  return [{ type: 'text', text: '' }];
}

function imageRefOf(block) {
  if (!block) return null;
  if (block.type === 'input_image' && block.image && typeof block.image === 'object') return block.image;
  if (block.type === 'image_blob_ref') return block;
  return null;
}

function defaultImageName(ref) {
  if (typeof ref.original_filename === 'string' && ref.original_filename) return ref.original_filename;
  const p = typeof ref.blob_path === 'string' ? ref.blob_path : '';
  const base = p.split(/[\\/]/).pop() || '';
  return base || `image.${(ref.mime || 'image/png').split('/')[1] || 'png'}`;
}

/**
 * 转换一批轮次为 DSH 事件（seq 从 startSeq 连续，time 非降，turn 从 startTurn+1 起）。
 * @param {object} opts
 * @param {Array} opts.turns 已解析的 WorkBuddy 轮次数组
 * @param {number} opts.startSeq 下一个事件 seq
 * @param {number} opts.startTurn 已写入的最后一个 turn 号（新轮从 +1 开始）
 * @param {number} opts.startTime 上一个事件的 time（新事件 time 不得更小）
 * @param {(ref:object)=>{ok:boolean, reason?:string, sha256?:string}} opts.resolveImage 图片能否迁移
 * @param {string} [opts.title] 仅当 titleAfterFirst 时有意义
 * @param {boolean} [opts.titleAfterFirst] 在第一轮结束后写 session/title（新建会话时标题事件的位置与官方一致）
 * @param {()=>string} [opts.idGen]
 * @returns {{events:Array, nextSeq:number, lastTurn:number, lastTime:number, warnings:string[], images:Set<string>, turns:number}}
 */
export function convertTurns(opts) {
  const {
    turns, startSeq = 0, startTurn = 0, startTime = 0, resolveImage, title = '', titleAfterFirst = false,
    provider = PROVIDER, model = MODEL,
  } = opts;
  const idGen = opts.idGen || defaultIdGen;
  const ctx = { seq: startSeq, turn: startTurn, time: startTime, events: [], warnings: [], images: new Set() };

  const at = (t) => {
    if (typeof t === 'number' && Number.isFinite(t)) ctx.time = Math.max(ctx.time, t);
  };
  const add = (type, data, extra) => {
    const event = { type, seq: ctx.seq, time: ctx.time, data, ...(extra || {}) };
    ctx.seq += 1;
    ctx.events.push(event);
    return event.seq;
  };

  const warn = (msg) => { if (ctx.warnings.length < 200) ctx.warnings.push(msg); };

  const userContent = (message) => {
    const content = [];
    for (const block of message.content || []) {
      if (!block || typeof block !== 'object') continue;
      if ((block.type === 'input_text' || block.type === 'text') && typeof block.text === 'string') {
        content.push({ type: 'text', text: block.text });
        continue;
      }
      const ref = imageRefOf(block);
      if (ref) {
        const name = defaultImageName(ref);
        const resolved = typeof resolveImage === 'function' ? resolveImage(ref) : { ok: false, reason: 'no resolver' };
        if (resolved && resolved.ok) {
          ctx.images.add(resolved.sha256);
          content.push({
            type: 'image',
            attachment: {
              attachmentId: `sha256:${resolved.sha256}`,
              mediaType: resolved.mediaType,
              bytes: resolved.bytes,
              name,
              ...(resolved.width ? { width: resolved.width } : {}),
              ...(resolved.height ? { height: resolved.height } : {}),
            },
          });
        } else {
          warn(`图片 ${name} 未迁移：${resolved?.reason || 'unknown'}`);
          content.push({ type: 'text', text: `[图片未迁移：${name}（${resolved?.reason || 'unknown'}）]` });
        }
        continue;
      }
      if (typeof block.text === 'string' && block.text) {
        content.push({ type: 'text', text: block.text });
      } else {
        warn(`忽略未知 user 内容块 ${block.type}`);
      }
    }
    if (content.length === 0) content.push({ type: 'text', text: '' });
    return content;
  };

  for (const wbTurn of turns) {
    ctx.turn += 1;
    const turn = ctx.turn;
    at(wbTurn.ts);
    add('turn/start', { turn });
    let step = 1;
    add('step/start', { turn, step });
    if (turn === 1) {
      add(
        'system/message',
        {
          turn,
          step,
          message: { id: idGen(), role: 'system', content: [], source: { kind: 'system-prompt' } },
        },
        { surfaceOp: 'append' },
      );
    }
    add(
      'user/message',
      { id: idGen(), role: 'user', content: userContent(wbTurn.user), source: { kind: 'user' } },
      { surfaceOp: 'append' },
    );

    let cur = { blocks: [], calls: [] };
    let hadReply = false;

    const flush = () => {
      if (cur.blocks.length === 0 && cur.calls.length === 0) return;
      const settled = cur;
      cur = { blocks: [], calls: [] };
      hadReply = true;
      const content = [
        ...settled.blocks,
        ...settled.calls.map((call) => ({ type: 'tool-call', id: call.callId, name: call.name, arguments: call.arguments })),
      ];
      add(
        'assistant/message',
        {
          turn,
          step,
          message: {
            id: idGen(),
            role: 'assistant',
            content,
            source: { kind: 'model', provider, model },
          },
          stream: [],
        },
        { surfaceOp: 'append' },
      );
      for (const call of settled.calls) {
        const callSeq = add('tool/call', { turn, step, callId: call.callId, name: call.name, arguments: call.arguments });
        const content = call.result ? call.result.content : [{ type: 'text', text: '[WorkBuddy 记录缺少该工具调用的结果]' }];
        const isError = call.result ? call.result.isError : true;
        add(
          'tool/result',
          {
            turn,
            step,
            message: {
              id: idGen(),
              role: 'tool',
              content,
              isError,
              source: { kind: 'tool', callId: call.callId },
              toolCallId: call.callId,
            },
          },
          { surfaceOp: 'append', sourceEventSeqs: [callSeq] },
        );
      }
    };

    const startNewStep = () => {
      flush();
      add('step/end', { turn, step });
      step += 1;
      add('step/start', { turn, step });
    };

    for (const item of wbTurn.items) {
      const raw = item.raw || {};
      at(raw.timestamp);
      if (item.kind === 'reasoning') {
        if (cur.calls.length > 0) startNewStep();
        const text = reasoningText(raw);
        if (text.trim()) cur.blocks.push({ type: 'reasoning', text });
      } else if (item.kind === 'assistant') {
        if (cur.calls.length > 0) startNewStep();
        for (const block of assistantTextBlocks(raw)) cur.blocks.push(block);
      } else if (item.kind === 'call') {
        const callId = typeof raw.callId === 'string' && raw.callId ? raw.callId : `wb_${idGen()}`;
        const args = typeof raw.arguments === 'string' ? raw.arguments : JSON.stringify(raw.arguments ?? {});
        cur.calls.push({ callId, name: raw.name || 'unknown', arguments: args, result: null });
      } else if (item.kind === 'result') {
        const callId = raw.callId;
        const call = cur.calls.find((c) => c.callId === callId);
        if (!call) {
          warn(`工具结果 ${callId} 没有对应的调用，忽略`);
          continue;
        }
        if (call.result) {
          warn(`工具调用 ${callId} 出现重复结果，保留首个`);
          continue;
        }
        call.result = { isError: raw.status !== 'completed', content: resultContent(raw) };
      }
    }
    flush();

    if (hadReply) {
      add('step/end', { turn, step });
      add('turn/end', { turn, reason: { kind: 'completed' } });
    } else {
      add('step/end', { turn, step });
      add('turn/end', {
        turn,
        reason: { kind: 'error', error: { code: 'WB_TURN_NO_REPLY', message: 'WorkBuddy 记录中该提问没有回答' } },
      });
    }

    if (titleAfterFirst && turn === 1 && title) {
      add('session/title', { title, messageSeqs: [], source: { kind: 'user' } });
    }
  }

  return {
    events: ctx.events,
    nextSeq: ctx.seq,
    lastTurn: ctx.turn,
    lastTime: ctx.time,
    warnings: ctx.warnings,
    images: ctx.images,
    turns: turns.length,
  };
}


/**
 * 构造导入会话的 DSH header（v4 session）。
 *
 * 不写 `agentPreset`：该字段若写死成某个第三方预设（如 dsh-purge-community 提供的
 * `unrestricted`），在没装该插件、插件被禁用或换一台 DSH 的机器上恢复会话会直接失败，
 * 报 `Unknown agent preset: unrestricted`。DSH 对没有 preset 记录的会话（官方文档明示
 * 「由导入器或不带 preset 名单的 profile 写入的」）按部署当前默认预设运行，并在首次
 * 运行时自动补记 `agent-preset/selected`，因此导入的会话可跨环境直接使用。
 */
export function buildSessionHeader({ id, cwd, createdAt }) {
  return {
    type: 'session',
    version: 4,
    id,
    createdAt,
    cwd,
    isSeeded: false,
    delegationDepth: 0,
  };
}

/** 在事件数组末尾加 `session/end-seed`（官方导入种子日志的收尾标记，data 为 {}）。 */
export function withEndSeed(events, nextSeq, time) {
  const seq = nextSeq;
  const last = { type: 'session/end-seed', seq, time, data: {} };
  return [...events, last];
}
