import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

import { parseSessionBytes } from '../lib/wb-source.mjs';
import { convertTurns, withEndSeed } from '../lib/convert.mjs';
import { encodeDshLog } from '../lib/dsh-store.mjs';
import {
  isRealUserMessage,
  extractDshTurns,
  buildWbRecordsFromTurns,
  makeWbReverseImageResolver,
} from '../lib/reverse.mjs';

const header = (id, cwd) => ({ type: 'session', version: 4, id, createdAt: 1, cwd, isSeeded: false, delegationDepth: 0, agentPreset: 'unrestricted' });
const prompt = (seq, time, text) => ({ type: 'user/message', seq, time, data: { id: `u-${seq}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } } });
const context = (seq, time, text) => ({ type: 'user/message', seq, time, data: { id: `c-${seq}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'runtime-context' } } });
const assistant = (seq, time, blocks) => ({ type: 'assistant/message', seq, time, data: { turn: 1, step: 1, message: { role: 'assistant', content: blocks }, stream: [] } });

test('isRealUserMessage 只认真实用户提问，忽略系统注入', () => {
  assert.equal(isRealUserMessage(prompt(1, 10, 'hi')), true);
  assert.equal(isRealUserMessage(context(2, 11, 'sys')), false);
  assert.equal(isRealUserMessage({ type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'x' }] } }), true);
  assert.equal(isRealUserMessage({ type: 'assistant/message' }), false);
});

test('extractDshTurns 按真实提问分轮并跳过 runtime-context / 元事件', () => {
  const events = [
    { type: 'turn/start', seq: 0, time: 100, data: { turn: 1 } },
    { type: 'step/start', seq: 1, time: 101, data: { turn: 1, step: 1 } },
    prompt(2, 102, '第一问'),
    context(3, 103, '<system-reminder>'),
    assistant(4, 104, [{ type: 'reasoning', text: '想' }, { type: 'text', text: '答一' }]),
    { type: 'tool/call', seq: 5, time: 105, data: { turn: 1, step: 1, callId: 'c1', name: 'Bash', arguments: '{"cmd":"ls"}' } },
    { type: 'tool/result', seq: 6, time: 106, data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'ok' }], isError: false } } },
    { type: 'turn/end', seq: 7, time: 107, data: { turn: 1 } },
    { type: 'session/end-seed', seq: 8, time: 108, data: {} },
    { type: 'turn/start', seq: 9, time: 200, data: { turn: 2 } },
    prompt(10, 201, '第二问'),
    assistant(11, 202, [{ type: 'text', text: '答二' }]),
    { type: 'turn/end', seq: 12, time: 203, data: { turn: 2 } },
  ];
  const turns = extractDshTurns(events, -1);
  assert.equal(turns.length, 2);
  assert.equal(turns[0].userContent[0].text, '第一问');
  assert.equal(turns[0].items.filter((i) => i.kind === 'assistant').length, 1);
  assert.equal(turns[0].items.filter((i) => i.kind === 'call').length, 1);
  assert.equal(turns[0].items.filter((i) => i.kind === 'result').length, 1);
  assert.equal(turns[0].endSeq, 9); // 包含下一轮 turn/start 等前导元事件
  assert.equal(turns[1].endSeq, 12);

  const delta = extractDshTurns(events, 8);
  assert.equal(delta.length, 1);
  assert.equal(delta[0].userContent[0].text, '第二问');
});

test('buildWbRecordsFromTurns 生成可被 WorkBuddy 解析的轮次记录', () => {
  const events = [
    prompt(0, 1000, '帮我看看'),
    assistant(1, 1100, [{ type: 'reasoning', text: '思考' }, { type: 'text', text: '好的' }]),
    assistant(2, 1200, [{ type: 'tool-call', id: 'c1', name: 'Bash', arguments: '{"cmd":"ls"}' }]),
    { type: 'tool/call', seq: 3, time: 1201, data: { callId: 'c1', name: 'Bash', arguments: '{"cmd":"ls"}' } },
    { type: 'tool/result', seq: 4, time: 1300, data: { message: { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'a\nb' }], isError: false } } },
    assistant(5, 1400, [{ type: 'text', text: '看完了' }]),
  ];
  const turns = extractDshTurns(events, -1);
  const { records, warnings } = buildWbRecordsFromTurns({ turns, wbId: 'wb-1', wbCwd: 'D:\\WS' });
  assert.deepEqual(warnings, []);
  assert.deepEqual(records.map((r) => r.type), [
    'message', 'reasoning', 'message', 'function_call', 'function_call_result', 'message',
  ]);
  const user = records[0];
  assert.equal(user.role, 'user');
  assert.equal(user.sessionId, 'wb-1');
  assert.equal(user.cwd, 'D:\\WS');
  assert.deepEqual(user.content, [{ type: 'input_text', text: '帮我看看' }]);
  const assistantRecords = records.filter((r) => r.role === 'assistant').map((r) => r.content[0].text);
  assert.deepEqual(assistantRecords, ['好的', '看完了']);
  const call = records.find((r) => r.type === 'function_call');
  assert.equal(call.name, 'Bash');
  assert.equal(call.callId, 'c1');
  const result = records.find((r) => r.type === 'function_call_result');
  assert.equal(result.callId, 'c1');
  assert.equal(result.status, 'completed');
  assert.equal(result.output.text, 'a\nb');

  // 写回后的文本能按 WorkBuddy 轮次解析，且每轮都有用户提问
  const buf = Buffer.from(`${records.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');
  const parsed = parseSessionBytes(buf);
  assert.equal(parsed.badLines.length, 0);
  assert.equal(parsed.turns.length, 1);
  assert.equal(parsed.turns[0].items.length, 5);
});

test('错误状态的工具结果映射为 incomplete', () => {
  const turns = extractDshTurns([
    prompt(0, 1000, '问'),
    assistant(1, 1100, [{ type: 'tool-call', id: 'c9', name: 'X', arguments: '{}' }]),
    { type: 'tool/result', seq: 2, time: 1200, data: { message: { role: 'tool', toolCallId: 'c9', content: [{ type: 'text', text: 'boom' }], isError: true } } },
  ], -1);
  const { records } = buildWbRecordsFromTurns({ turns, wbId: 'wb-2', wbCwd: 'D:\\WS' });
  const result = records.find((r) => r.type === 'function_call_result');
  assert.equal(result.status, 'incomplete');
  assert.equal(result.output.text, 'boom');
});

test('图片附件迁移回 WorkBuddy blobs 并写入 image_blob_ref', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-reverse-img-'));
  const dshHome = path.join(root, 'dsh');
  const wbHome = path.join(root, 'wb');
  const bytes = Buffer.from('fake-png-content');
  const hash = crypto.createHash('sha256').update(bytes).digest('hex');
  const objDir = path.join(dshHome, 'attachments', 'v1', 'objects', hash.slice(0, 2));
  fs.mkdirSync(objDir, { recursive: true });
  fs.writeFileSync(path.join(objDir, hash), bytes);

  const turns = extractDshTurns([{
    type: 'user/message', seq: 0, time: 1,
    data: { role: 'user', source: { kind: 'user' }, content: [
      { type: 'image', attachment: { attachmentId: `sha256:${hash}`, mediaType: 'image/png', name: 'shot.png' } },
      { type: 'text', text: '看图' },
    ] },
  }], -1);
  const resolveImage = makeWbReverseImageResolver({ dshHome, wbHome });
  const { records, warnings, images } = buildWbRecordsFromTurns({ turns, wbId: 'wb-img', wbCwd: 'D:\\WS', resolveImage });
  assert.deepEqual(warnings, []);
  assert.ok(images.has(hash));
  const clone = records[0].content.find((b) => b.type === 'image_blob_ref');
  assert.equal(clone.blob_id, hash);
  assert.equal(clone.mime, 'image/png');
  assert.equal(clone.size, bytes.length);
  assert.ok(fs.existsSync(path.join(wbHome, 'blobs', hash.slice(0, 2), `${hash}.png`)));
  fs.rmSync(root, { recursive: true, force: true });
});

test('缺失附件降级为文本占位并记录 warning', () => {
  const turns = extractDshTurns([{
    type: 'user/message', seq: 0, time: 1,
    data: { role: 'user', source: { kind: 'user' }, content: [
      { type: 'image', attachment: { attachmentId: `sha256:${'0'.repeat(64)}`, mediaType: 'image/png', name: 'gone.png' } },
    ] },
  }], -1);
  const resolver = makeWbReverseImageResolver({ dshHome: path.join(os.tmpdir(), 'no-such-dsh-home'), wbHome: path.join(os.tmpdir(), 'no-such-wb-home') });
  const { records, warnings } = buildWbRecordsFromTurns({ turns, wbId: 'wb-x', wbCwd: 'D:\\WS', resolveImage: resolver });
  assert.equal(warnings.length, 1);
  assert.match(records[0].content[0].text, /图片未迁移/);
});

test('正向转换 → 反向抽取 的往返保持轮次与内容', () => {
  const wbLines = [
    { type: 'message', role: 'user', timestamp: 1000, content: [{ type: 'input_text', text: '第一问' }] },
    { type: 'message', role: 'assistant', timestamp: 1100, content: [{ type: 'output_text', text: '第一答' }] },
    { type: 'message', role: 'user', timestamp: 2000, content: [{ type: 'input_text', text: '第二问' }] },
    { type: 'message', role: 'assistant', timestamp: 2100, content: [{ type: 'output_text', text: '第二答' }] },
  ];
  const buf = Buffer.from(`${wbLines.map((l) => JSON.stringify(l)).join('\n')}\n`, 'utf8');
  const parsed = parseSessionBytes(buf);
  const conv = convertTurns({ turns: parsed.turns });
  const events = withEndSeed(conv.events, conv.nextSeq, conv.lastTime).map((e, i) => ({ ...e, seq: i }));
  const dshLogBuf = encodeDshLog(header('session-wb-roundtrip', 'D:\\WS'), events);
  assert.ok(dshLogBuf.length > 0);
  const turns = extractDshTurns(events, -1);
  assert.equal(turns.length, 2);
  assert.deepEqual(turns.map((t) => t.userContent[0].text), ['第一问', '第二问']);
  const { records } = buildWbRecordsFromTurns({ turns, wbId: 'wb-roundtrip', wbCwd: 'D:\\WS' });
  const back = parseSessionBytes(Buffer.from(`${records.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8'));
  assert.equal(back.turns.length, 2);
  const replies = back.turns.map((t) => t.items.filter((i) => i.kind === 'assistant').map((i) => i.raw.content[0].text));
  assert.deepEqual(replies, [['第一答'], ['第二答']]);
});
