import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSessionBytes } from '../lib/wb-source.mjs';
import { convertTurns, withEndSeed, normalizeTitle, pickRawTitle, buildSessionHeader } from '../lib/convert.mjs';

function wb(lines) {
  return Buffer.from(`${lines.map((l) => JSON.stringify(l)).join('\n')}\n`, 'utf8');
}
const user = (ts, text, extra = []) => ({ type: 'message', role: 'user', timestamp: ts, content: [{ type: 'input_text', text }, ...extra] });
const assistant = (ts, text) => ({ type: 'message', role: 'assistant', timestamp: ts, content: [{ type: 'output_text', text }] });
const call = (ts, callId, name, args) => ({ type: 'function_call', timestamp: ts, callId, name, arguments: JSON.stringify(args) });
const result = (ts, callId, status, text) => ({ type: 'function_call_result', timestamp: ts, callId, status, output: { type: 'text', text } });

test('turn/step/tool events follow DSH seed shape', () => {
  const buf = wb([
    { type: 'session-meta', id: 'x', sessionId: 's', timestamp: 1 },
    user(1000, '帮我看看'),
    { type: 'reasoning', timestamp: 1100, content: [], rawContent: [{ type: 'reasoning_text', text: '思考' }] },
    assistant(1200, '好的'),
    call(1210, 'c1', 'Bash', { command: 'ls' }),
    result(1300, 'c1', 'completed', 'a\nb'),
    assistant(1400, '看完了'),
    user(2000, '谢谢'),
    assistant(2100, '不客气'),
  ]);
  const parsed = parseSessionBytes(buf);
  assert.equal(parsed.turns.length, 2);
  const conv = convertTurns({ turns: parsed.turns, title: '示例标题', titleAfterFirst: true });
  const types = conv.events.map((e) => e.type);
  assert.deepEqual(types, [
    'turn/start', 'step/start', 'system/message', 'user/message',
    'assistant/message', 'tool/call', 'tool/result',
    'step/end', 'step/start', 'assistant/message', 'step/end', 'turn/end',
    'session/title',
    'turn/start', 'step/start', 'user/message', 'assistant/message', 'step/end', 'turn/end',
  ]);
  // seq 连续、time 非降
  conv.events.forEach((e, i) => { assert.equal(e.seq, i); if (i > 0) assert.ok(e.time >= conv.events[i - 1].time); });
  // 工具三件套
  const am = conv.events.find((e) => e.type === 'assistant/message');
  const blocks = am.data.message.content;
  assert.deepEqual(blocks.map((b) => b.type), ['reasoning', 'text', 'tool-call']);
  assert.equal(blocks[2].id, 'c1');
  assert.equal(am.data.message.source.kind, 'model');
  assert.equal(am.data.message.source.provider, 'deepseek-account');
  assert.equal(am.data.message.source.model, 'deepseek-flash');
  const callEv = conv.events.find((e) => e.type === 'tool/call');
  const resEv = conv.events.find((e) => e.type === 'tool/result');
  assert.equal(callEv.data.arguments, '{"command":"ls"}');
  assert.ok(resEv.sourceEventSeqs[0] < resEv.seq);
  assert.equal(resEv.data.message.toolCallId, 'c1');
  assert.equal(resEv.data.message.isError, false);
  // 首轮 system/message 是空 content
  const sys = conv.events.find((e) => e.type === 'system/message');
  assert.deepEqual(sys.data.message.content, []);
  assert.equal(conv.turns, 2);
});

test('missing tool result and no-reply turn degrade safely', () => {
  const buf = wb([user(1, 'q'), call(2, 'c9', 'Bash', {}), user(3, '没回答呢')]);
  const parsed = parseSessionBytes(buf);
  const conv = convertTurns({ turns: parsed.turns });
  const res = conv.events.find((e) => e.type === 'tool/result');
  assert.equal(res.data.message.isError, true);
  assert.match(res.data.message.content[0].text, /缺少/);
  const ends = conv.events.filter((e) => e.type === 'turn/end');
  assert.equal(ends.length, 2);
  assert.equal(ends[0].data.reason.kind, 'completed');
  assert.equal(ends[1].data.reason.kind, 'error');
  assert.equal(ends[1].data.reason.error.code, 'WB_TURN_NO_REPLY');
});

test('images resolve or degrade to placeholder', () => {
  const ref = { type: 'input_image', image: { type: 'image_blob_ref', blob_id: 'a'.repeat(64), mime: 'image/png', size: 10, blob_path: 'x.png' } };
  const buf = wb([user(1, '看图', [ref]), assistant(2, 'ok')]);
  const parsed = parseSessionBytes(buf);
  const okConv = convertTurns({
    turns: parsed.turns,
    resolveImage: () => ({ ok: true, sha256: 'a'.repeat(64), mediaType: 'image/png', bytes: 10, width: 5, height: 6 }),
  });
  const content = okConv.events.find((e) => e.type === 'user/message').data.content;
  assert.equal(content[0].type, 'text');
  assert.equal(content[1].type, 'image');
  assert.equal(content[1].attachment.attachmentId, `sha256:${'a'.repeat(64)}`);
  assert.equal(content[1].attachment.width, 5);
  const badConv = convertTurns({ turns: parsed.turns, resolveImage: () => ({ ok: false, reason: 'missing' }) });
  const c2 = badConv.events.find((e) => e.type === 'user/message').data.content;
  assert.equal(c2[1].type, 'text');
  assert.match(c2[1].text, /图片未迁移/);
});

test('incremental batch continues turn/seq/time', () => {
  const buf = wb([user(100, 'a'), assistant(110, 'b'), user(200, 'c'), assistant(210, 'd')]);
  const parsed = parseSessionBytes(buf);
  const first = convertTurns({ turns: parsed.turns.slice(0, 1), title: 'T', titleAfterFirst: true });
  const firstEvents = withEndSeed(first.events, first.nextSeq, first.lastTime);
  assert.equal(firstEvents.at(-1).type, 'session/end-seed');
  const second = convertTurns({
    turns: parsed.turns.slice(1), startTurn: first.lastTurn, startSeq: first.nextSeq + 1, startTime: first.lastTime,
  });
  const all = [...firstEvents, ...second.events];
  all.forEach((e, i) => assert.equal(e.seq, i));
  const turnStarts = all.filter((e) => e.type === 'turn/start').map((e) => e.data.turn);
  assert.deepEqual(turnStarts, [1, 2]);
  assert.equal(all.at(-1).data.turn, 2);
});

test('normalizeTitle truncates to 80 UTF-8 bytes and collapses whitespace', () => {
  assert.equal(normalizeTitle('  a\n\n b  '), 'a b');
  const long = normalizeTitle('这是一个非常长的标题'.repeat(10));
  assert.ok(Buffer.byteLength(long, 'utf8') <= 80);
  assert.ok(long.length > 0);
  assert.equal(pickRawTitle({ custom_title: 'c', title: 't' }, 'ai'), 'c');
  assert.equal(pickRawTitle({ custom_title: '', title: 't' }, 'ai'), 't');
  assert.equal(pickRawTitle({ custom_title: '', title: '' }, 'ai'), 'ai');
});


test('buildSessionHeader omits agentPreset so imported sessions use the deployment default preset', () => {
  const header = buildSessionHeader({ id: 'session-abc', cwd: 'D:////WS', createdAt: 123 });
  assert.deepEqual(header, {
    type: 'session', version: 4, id: 'session-abc', createdAt: 123,
    cwd: 'D:////WS', isSeeded: false, delegationDepth: 0,
  });
  assert.equal('agentPreset' in header, false);
});
