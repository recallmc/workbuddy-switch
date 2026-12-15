// DSH 新增事件 → WorkBuddy JSONL 记录（反向同步，DSH ⇒ WorkBuddy）。
//
// 正向导入（lib/convert.mjs）把 WorkBuddy 轮次写成 DSH 种子事件；本模块按相反方向：
//   - 只处理 `user/message`（source.kind === 'user'）开启的对话轮次；DSH 的 runtime-context /
//     skill-catalog / time-context 等系统注入不是用户提问，忽略；
//   - assistant/message 里的 reasoning / text / tool-call 块 → reasoning / message(assistant) /
//     function_call 记录；tool/result 事件 → function_call_result 记录；
//   - 用户消息中的 image 附件复制回 WorkBuddy blobs 并写成 image_blob_ref 块；
//   - 其余运行期事件（step/turn、request/*、job/*、agent/* 等）不写入 WorkBuddy。
//
// 写出的记录保持与 WorkBuddy 既有 JSONL 同形（id/timestamp/type/role/content/sessionId/cwd 等），
// 仅带最小可用的 providerData，避免伪造请求/用量。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { attachmentObjectPath, sha256 } from './dsh-store.mjs';

/** 是否为「用户真正发出的提问」事件（排除 runtime-context / skill-catalog / time-context 等注入）。 */
export function isRealUserMessage(ev) {
  if (!ev || ev.type !== 'user/message') return false;
  const data = ev.data || {};
  if (data.role && data.role !== 'user') return false;
  const kind = data.source && data.source.kind;
  if (kind) return kind === 'user';
  // 旧日志没有 source 时按用户消息处理
  return true;
}

/**
 * 从 DSH 全量事件中抽取 `seq > baselineSeq` 的新增对话轮次。
 * 每个 user/message(source.kind=user) 开启一轮；assistant/message / tool/call / tool/result
 * 归入当前轮；未归属到任何轮次的元事件不参与转换，但基线 endSeq 会覆盖到日志末尾。
 *
 * @returns {Array<{ts:number,userSeq:number,startSeq:number,endSeq:number,lastTime:number,
 *   userContent:Array,items:Array,model:string|null,title:string|null}>}
 */
export function extractDshTurns(events, baselineSeq = -1) {
  const turns = [];
  let cur = null;
  let lastSeq = baselineSeq;
  for (const ev of events || []) {
    if (!ev || typeof ev.seq !== 'number' || ev.seq <= baselineSeq) continue;
    if (isRealUserMessage(ev)) {
      if (cur) cur.endSeq = lastSeq;
      const time = typeof ev.time === 'number' ? ev.time : Date.now();
      cur = {
        ts: time,
        userSeq: ev.seq,
        startSeq: ev.seq,
        endSeq: ev.seq,
        lastTime: time,
        userContent: Array.isArray(ev.data?.content) ? ev.data.content : [],
        items: [],
        model: null,
        title: null,
      };
      turns.push(cur);
      lastSeq = ev.seq;
      continue;
    }
    lastSeq = ev.seq;
    if (!cur) continue;
    if (typeof ev.time === 'number' && ev.time > cur.lastTime) cur.lastTime = ev.time;
    if (ev.type === 'assistant/message') {
      const msg = ev.data?.message || {};
      const blocks = Array.isArray(msg.content) ? msg.content : [];
      if (msg.source?.model) cur.model = cur.model || msg.source.model;
      cur.items.push({ kind: 'assistant', ts: typeof ev.time === 'number' ? ev.time : cur.ts, blocks });
    } else if (ev.type === 'tool/call') {
      const d = ev.data || {};
      cur.items.push({
        kind: 'call',
        ts: typeof ev.time === 'number' ? ev.time : cur.ts,
        callId: d.callId,
        name: d.name,
        arguments: d.arguments,
      });
    } else if (ev.type === 'tool/result') {
      cur.items.push({ kind: 'result', ts: typeof ev.time === 'number' ? ev.time : cur.ts, data: ev.data || {} });
    } else if (ev.type === 'session/title') {
      if (typeof ev.data?.title === 'string') cur.title = ev.data.title;
    }
  }
  if (cur) cur.endSeq = lastSeq;
  return turns;
}

/**
 * WorkBuddy 反向图片解析器：DSH 附件库 → ~/.workbuddy/blobs/<2hex>/<sha256>.<ext>。
 * 返回 { ok, sha256, block }，block 即 WorkBuddy 的 image_blob_ref 块。
 */
export function makeWbReverseImageResolver(env) {
  const cache = new Map();
  return (attachment) => {
    const id = typeof attachment?.attachmentId === 'string' ? attachment.attachmentId : '';
    const hash = id.startsWith('sha256:') ? id.slice('sha256:'.length) : '';
    if (!/^[0-9a-f]{64}$/.test(hash)) return { ok: false, reason: 'invalid attachmentId' };
    if (cache.has(hash)) return cache.get(hash);
    const source = attachmentObjectPath(env.dshHome, hash);
    if (!fs.existsSync(source)) {
      const fail = { ok: false, reason: 'DSH 附件文件不存在' };
      cache.set(hash, fail);
      return fail;
    }
    try {
      const buf = fs.readFileSync(source);
      if (sha256(buf) !== hash) {
        const fail = { ok: false, reason: 'DSH 附件内容校验失败' };
        cache.set(hash, fail);
        return fail;
      }
      const mediaType = typeof attachment?.mediaType === 'string' && attachment.mediaType ? attachment.mediaType : 'image/png';
      const subtype = mediaType.split('/')[1] || 'png';
      const ext = subtype === 'jpeg' ? 'jpg' : subtype;
      const dest = path.join(env.wbHome, 'blobs', hash.slice(0, 2), `${hash}.${ext}`);
      if (!fs.existsSync(dest)) {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        const tmp = `${dest}.tmp-${process.pid}-${Date.now()}`;
        fs.writeFileSync(tmp, buf);
        fs.renameSync(tmp, dest);
      }
      const block = {
        original_filename: typeof attachment?.name === 'string' && attachment.name ? attachment.name : `image.${ext}`,
        type: 'image_blob_ref',
        blob_id: hash,
        mime: mediaType,
        size: buf.length,
        blob_path: dest,
      };
      const ok = { ok: true, sha256: hash, block };
      cache.set(hash, ok);
      return ok;
    } catch (error) {
      const fail = { ok: false, reason: error.message };
      cache.set(hash, fail);
      return fail;
    }
  };
}

const DEFAULT_PROVIDER_MODEL = { model: 'dsh', requestModelId: 'dsh', requestModelName: 'DeepSeek Harness' };

/**
 * 把 extractDshTurns 的轮次转换为 WorkBuddy JSONL 记录（有序数组）。
 * @param {object} opts
 * @param {Array} opts.turns
 * @param {string} opts.wbId
 * @param {string} opts.wbCwd
 * @param {(attachment:object)=>{ok:boolean,sha256?:string,block?:object,reason?:string}} [opts.resolveImage]
 * @param {string|null} [opts.initialParentId] 首条记录挂到既有最后一条记录之后
 * @returns {{records:Array, warnings:string[], images:Set<string>}}
 */
export function buildWbRecordsFromTurns(opts) {
  const { turns, wbId, wbCwd, resolveImage = null, initialParentId = null } = opts;
  const records = [];
  const warnings = [];
  const images = new Set();
  let parentId = initialParentId;

  const randId = () => crypto.randomUUID();
  const hex32 = () => crypto.randomBytes(16).toString('hex');
  const provider = (reqId, step, model) => ({
    conversationRequestId: reqId,
    messageId: hex32(),
    stepSeq: step,
    ...(model ? { model, requestModelId: model, requestModelName: model } : DEFAULT_PROVIDER_MODEL),
    traceId: crypto.randomBytes(16).toString('hex'),
    agent: 'cli',
  });
  const pushWithParent = (record, withParent) => {
    if (withParent && parentId) record.parentId = parentId;
    records.push(record);
    parentId = record.id;
  };

  for (const turn of turns || []) {
    const reqId = crypto.randomUUID();
    const model = turn.model || null;
    let step = 1;
    const userTs = Number.isFinite(turn.ts) ? turn.ts : Date.now();

    // 用户消息内容块：DSH text → input_text；image → 迁移回 WorkBuddy blobs 后写 image_blob_ref。
    const userContent = [];
    for (const block of turn.userContent || []) {
      if (!block || typeof block !== 'object') continue;
      if ((block.type === 'text' || block.type === 'input_text') && typeof block.text === 'string') {
        userContent.push({ type: 'input_text', text: block.text });
        continue;
      }
      if (block.type === 'image' && block.attachment) {
        const resolved = resolveImage ? resolveImage(block.attachment) : { ok: false, reason: 'no resolver' };
        if (resolved && resolved.ok) {
          images.add(resolved.sha256);
          userContent.push(resolved.block);
        } else {
          const name = block.attachment?.name || 'image';
          warnings.push(`图片 ${name} 未迁移回 WorkBuddy：${resolved?.reason || 'unknown'}`);
          userContent.push({ type: 'input_text', text: `[图片未迁移：${name}（${resolved?.reason || 'unknown'}）]` });
        }
        continue;
      }
      if (typeof block.text === 'string' && block.text.length > 0) {
        userContent.push({ type: 'input_text', text: block.text });
        continue;
      }
      warnings.push(`忽略未知 DSH user 内容块 ${block.type}`);
    }
    if (userContent.length === 0) userContent.push({ type: 'input_text', text: '' });

    const userRecord = {
      id: randId(),
      timestamp: userTs,
      type: 'message',
      role: 'user',
      content: userContent,
      providerData: { startsNewUserRequest: true, agent: 'cli', conversationRequestId: reqId },
      sessionId: wbId,
      cwd: wbCwd,
    };
    pushWithParent(userRecord, false);

    // 收集本轮所有工具调用（assistant/message 的 tool-call 块 + 独立 tool/call 事件），
    // 用于 tool/result 回填 name。
    const calls = new Map();
    for (const item of turn.items || []) {
      if (item.kind === 'assistant') {
        for (const block of item.blocks || []) {
          if (block && block.type === 'tool-call' && block.id) {
            calls.set(block.id, {
              name: block.name || 'unknown',
              arguments: typeof block.arguments === 'string' ? block.arguments : JSON.stringify(block.arguments ?? {}),
            });
          }
        }
      } else if (item.kind === 'call' && item.callId) {
        if (!calls.has(item.callId)) {
          calls.set(item.callId, {
            name: item.name || 'unknown',
            arguments: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {}),
          });
        }
      }
    }

    const emittedCalls = new Set();
    let pendingTexts = [];
    let pendingTextTs = null;
    const flushText = () => {
      if (pendingTexts.length === 0) return;
      const rec = {
        id: randId(),
        timestamp: pendingTextTs ?? userTs,
        type: 'message',
        role: 'assistant',
        providerData: provider(reqId, step, model),
        status: 'completed',
        content: pendingTexts.map((text) => ({ type: 'output_text', text })),
        sessionId: wbId,
        cwd: wbCwd,
      };
      step += 1;
      pushWithParent(rec, true);
      pendingTexts = [];
      pendingTextTs = null;
    };
    const emitReasoning = (text, ts) => {
      if (!text) return;
      flushText();
      const rec = {
        id: randId(),
        timestamp: ts ?? userTs,
        type: 'reasoning',
        content: [],
        rawContent: [{ type: 'reasoning_text', text }],
        sessionId: wbId,
        cwd: wbCwd,
      };
      pushWithParent(rec, true);
    };
    const emitCall = (callId, name, args, ts) => {
      if (!callId || emittedCalls.has(callId)) return;
      flushText();
      const rec = {
        id: randId(),
        timestamp: ts ?? userTs,
        type: 'function_call',
        providerData: provider(reqId, step, model),
        callId,
        name: name || 'unknown',
        arguments: typeof args === 'string' ? args : JSON.stringify(args ?? {}),
        sessionId: wbId,
        cwd: wbCwd,
      };
      pushWithParent(rec, true);
      emittedCalls.add(callId);
    };

    for (const item of turn.items || []) {
      if (item.kind === 'assistant') {
        for (const block of item.blocks || []) {
          if (!block || typeof block !== 'object') continue;
          if (block.type === 'reasoning') {
            emitReasoning(typeof block.text === 'string' ? block.text : '', item.ts);
          } else if (block.type === 'text') {
            if (typeof block.text === 'string') {
              pendingTexts.push(block.text);
              if (pendingTextTs === null) pendingTextTs = item.ts;
            }
          } else if (block.type === 'tool-call') {
            const callId = block.id || `dsh_${randId()}`;
            const args = typeof block.arguments === 'string' ? block.arguments : JSON.stringify(block.arguments ?? {});
            emitCall(callId, block.name, args, item.ts);
            calls.set(callId, { name: block.name || 'unknown', arguments: args });
          } else if (typeof block.text === 'string' && block.text.length > 0) {
            pendingTexts.push(block.text);
            if (pendingTextTs === null) pendingTextTs = item.ts;
          } else {
            warnings.push(`忽略未知 DSH assistant 内容块 ${block.type}`);
          }
        }
        flushText();
      } else if (item.kind === 'call') {
        const callId = item.callId;
        if (!callId || emittedCalls.has(callId)) continue;
        const args = typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {});
        emitCall(callId, item.name, args, item.ts);
        calls.set(callId, { name: item.name || 'unknown', arguments: args });
      } else if (item.kind === 'result') {
        flushText();
        const data = item.data || {};
        const msg = data.message || {};
        const callId = msg.toolCallId || msg.source?.callId || data.toolCallId || '';
        const callMeta = calls.get(callId);
        const name = callMeta?.name || 'unknown';
        const blocks = Array.isArray(msg.content) ? msg.content : [];
        const texts = [];
        let skippedImages = 0;
        for (const block of blocks) {
          if (!block || typeof block !== 'object') continue;
          if (block.type === 'image') {
            skippedImages += 1;
            continue;
          }
          if (typeof block.text === 'string') texts.push(block.text);
        }
        if (skippedImages > 0) warnings.push(`工具结果中的 ${skippedImages} 张图片未迁移回 WorkBuddy（仅保留文本）`);
        const outText = texts.join('\n');
        const rec = {
          id: randId(),
          timestamp: item.ts ?? userTs,
          type: 'function_call_result',
          name,
          callId,
          status: msg.isError ? 'incomplete' : 'completed',
          output: { type: 'text', text: outText },
          providerData: {
            ...provider(reqId, step, model),
            toolResult: { content: outText, renderer: { type: 'text' } },
          },
          sessionId: wbId,
          cwd: wbCwd,
        };
        pushWithParent(rec, true);
      }
    }
    flushText();
  }

  return { records, warnings, images };
}
