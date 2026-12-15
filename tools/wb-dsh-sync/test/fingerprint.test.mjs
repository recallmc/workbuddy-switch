import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeText,
  fingerprintOf,
  wbTurnFingerprints,
  dshTurnFingerprints,
  isSameConversation,
  groupDuplicates,
  pickCanonical,
} from '../lib/fingerprint.mjs';

test('normalizeText 抹掉 UUID 与长 hex，保留语义文本', () => {
  const a = '429 queue.waiting.title (01a1bf6720607e17af177a9db43dff99/0159df99-9a06-4bd8-91a4-3ae8f26f35d1)';
  const b = '429 queue.waiting.title (01a1bf6720607e17af177a9db43dff99/08ec5a20-4bfc-40b2-8e72-1fb540b8caa9)';
  assert.equal(normalizeText(a), normalizeText(b));
  assert.equal(fingerprintOf(a), fingerprintOf(b));
  // 语义差异必须保留
  assert.notEqual(fingerprintOf('帮我清理磁盘'), fingerprintOf('帮我清理注册表'));
});

test('normalizeText 折叠空白差异', () => {
  assert.equal(fingerprintOf('a\n\n  b\tc'), fingerprintOf('a b c'));
});

test('指纹对内嵌 sessionId 的副本一致（回归：精确摘要失效的场景）', () => {
  const turnsA = [{ user: { content: [{ type: 'output_text', text: 'ok (0159df99-9a06-4bd8-91a4-3ae8f26f35d1)' }] } }];
  const turnsB = [{ user: { content: [{ type: 'output_text', text: 'ok (08ec5a20-4bfc-40b2-8e72-1fb540b8caa9)' }] } }];
  assert.deepEqual(wbTurnFingerprints(turnsA), wbTurnFingerprints(turnsB));
});

test('前缀包含关系判为同一对话（回归：副本轮数不同）', () => {
  const short = ['a', 'b'];
  const long = ['a', 'b', 'c'];
  assert.ok(isSameConversation(short, long));
  assert.ok(isSameConversation(long, short));
  assert.ok(isSameConversation(short, [...short]));
  // 中途分叉不是副本
  assert.ok(!isSameConversation(['a', 'b'], ['a', 'x']));
  // 空序列不判重复
  assert.ok(!isSameConversation([], []));
  assert.ok(!isSameConversation([], ['a']));
});

test('groupDuplicates 按前缀关系分组', () => {
  const items = [
    { id: '1', fps: ['a', 'b'] },
    { id: '2', fps: ['a', 'b', 'c'] },
    { id: '3', fps: ['x'] },
  ];
  const groups = groupDuplicates(items);
  assert.equal(groups.length, 1);
  assert.deepEqual([...groups[0]].sort(), [0, 1]);
});

test('pickCanonical 取指纹序列最长者，并列取 updatedAt 最新、再取 id 最小', () => {
  const items = [
    { id: 'aaa', fps: ['a'], updatedAt: 100 },
    { id: 'bbb', fps: ['a', 'b', 'c'], updatedAt: 50 },
    { id: 'ccc', fps: ['a', 'b', 'c'], updatedAt: 80 },
  ];
  // 最长优先；同为 3 轮时取 updatedAt 更大的 ccc
  const r = pickCanonical(items, [0, 1, 2]);
  assert.equal(items[r.canonical].id, 'ccc');
  assert.deepEqual(r.aliases.map((i) => items[i].id).sort(), ['aaa', 'bbb']);
});

test('pickCanonical 轮数与时间都并列时取 id 字典序最小（结果稳定）', () => {
  const items = [
    { id: 'zzz', fps: ['a'], updatedAt: 100 },
    { id: 'aaa', fps: ['a'], updatedAt: 100 },
  ];
  const r = pickCanonical(items, [0, 1]);
  assert.equal(items[r.canonical].id, 'aaa');
});

test('dshTurnFingerprints 只取 user/message 事件', () => {
  const events = [
    { type: 'system/message', data: { content: [{ type: 'text', text: 'sys' }] } },
    { type: 'user/message', data: { content: [{ type: 'text', text: 'hello' }] } },
    { type: 'assistant/message', data: { message: { content: [] } } },
    { type: 'user/message', data: { content: [{ type: 'text', text: 'world' }] } },
  ];
  const fps = dshTurnFingerprints(events);
  assert.equal(fps.length, 2);
  assert.equal(fps[0], fingerprintOf(JSON.stringify([{ type: 'text', text: 'hello' }])));
});
