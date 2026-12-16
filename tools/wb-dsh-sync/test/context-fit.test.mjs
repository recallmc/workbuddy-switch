import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  DEFAULT_ROUTE, LEGACY_PROVIDER, resolveImportRoute, rewriteLegacyProvider,
  buildContextCheckpoint, computeSurface, inspectContextFit, buildSummaryText,
} from '../lib/context-fit.mjs';

function ev(type, seq, time, data, extra = {}) {
  return { type, seq, time, data, surfaceOp: 'append', ...extra };
}

function sampleEvents() {
  const sys = ev('system/message', 0, 0, { turn: 1, step: 1, message: { id: 's', role: 'system', content: [], source: { kind: 'system-prompt' } } });
  const out = [sys];
  const pad = '内容'.repeat(200);
  for (let i = 1; i <= 3; i += 1) {
    const u = ev('user/message', out.length, i * 100, { id: `u${i}`, role: 'user', content: [{ type: 'text', text: `问题${i} ${pad}` }], source: { kind: 'user' } });
    out.push(u);
    const a = ev('assistant/message', out.length, i * 100 + 1, {
      turn: i, step: 1,
      message: { id: `a${i}`, role: 'assistant', content: [{ type: 'text', text: `回答${i} ${pad}` }], source: { kind: 'model', provider: LEGACY_PROVIDER, model: LEGACY_PROVIDER } },
      stream: [],
    });
    out.push(a);
  }
  return out;
}

test('resolveImportRoute 读取 DSH 默认模型配置并支持环境变量覆盖', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-ctx-route-'));
  try {
    const dir = path.join(root, 'profiles', 'desktop');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'cordis.patch.yml'), [
      '- id: agent-default-model',
      '  name: "@deepseek-ai/dsh-agent-default-model"',
      '  config:',
      '    provider: test-provider',
      '    model: test-model',
      '- id: next-plugin',
      '  config: {}',
      '',
    ].join('\n'));
    assert.deepEqual(resolveImportRoute(root, {}), { provider: 'test-provider', model: 'test-model' });
    assert.deepEqual(resolveImportRoute(root, { WB_DSH_IMPORT_PROVIDER: 'env-p', WB_DSH_IMPORT_MODEL: 'env-m' }), { provider: 'env-p', model: 'env-m' });
    assert.deepEqual(resolveImportRoute(path.join(root, 'missing'), {}), DEFAULT_ROUTE);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('rewriteLegacyProvider 只改写 legacy assistant source', () => {
  const events = sampleEvents();
  const rewritten = rewriteLegacyProvider(events, { provider: 'deepseek-account', model: 'deepseek-flash' });
  assert.equal(rewritten, 3);
  for (const e of events.filter((x) => x.type === 'assistant/message')) {
    assert.deepEqual(e.data.message.source, { kind: 'model', provider: 'deepseek-account', model: 'deepseek-flash' });
  }
  assert.equal(inspectContextFit(events).legacyProviderEvents, 0);
  assert.equal(rewriteLegacyProvider(events), 0);
});

test('buildContextCheckpoint 生成 DSH 原生压缩事件并正确替换 surface', () => {
  const events = sampleEvents();
  const header = { type: 'session', version: 4, id: 'session-test', createdAt: 0, cwd: 'D:\\WS', isSeeded: false, delegationDepth: 0, agentPreset: 'unrestricted' };
  const cp = buildContextCheckpoint(header, events, { route: { provider: 'deepseek-account', model: 'deepseek-flash' }, triggerTokens: 100, retainTokens: 150 });
  assert.ok(cp, '应触发压缩');
  assert.equal(cp.events.length, 4);
  const [startEv, summaryEv, replEv, endEv] = cp.events;
  assert.deepEqual(cp.events.map((e) => e.type), ['compaction/start', 'compaction/summary', 'user/message', 'compaction/end']);
  assert.equal(startEv.data.turn, null);
  assert.equal(summaryEv.data.provider, 'deepseek-account');
  assert.equal(summaryEv.data.model, 'deepseek-flash');
  assert.ok(Array.isArray(summaryEv.data.shadowedSeqs) && summaryEv.data.shadowedSeqs.length > 0);
  assert.deepEqual(summaryEv.data.shadowedRange, { start: cp.shadowedSeqs[0], end: cp.shadowedSeqs.at(-1) });
  assert.equal(replEv.data.source.kind, 'compact-checkpoint');
  assert.equal(replEv.data.source.compactionId, startEv.data.compactionId);
  assert.equal(replEv.surfaceOp.op, 'replace');
  assert.equal(replEv.surfaceOp.startSeq, cp.shadowedSeqs[0]);
  assert.equal(replEv.surfaceOp.endSeq, cp.shadowedSeqs.at(-1));
  assert.ok(replEv.sourceEventSeqs.includes(startEv.seq));
  assert.ok(replEv.sourceEventSeqs.includes(summaryEv.seq));
  for (const seq of cp.shadowedSeqs) assert.ok(replEv.sourceEventSeqs.includes(seq));
  assert.equal(endEv.data.compactionId, startEv.data.compactionId);
  assert.equal(cp.events[0].seq, events.at(-1).seq + 1);
  assert.ok(cp.events.every((e, i) => i === 0 || e.seq === cp.events[i - 1].seq + 1));
  // 替换后 surface 只剩 system + 检查点 + 保留的最近轮次
  const next = [...events, ...cp.events];
  const surface = computeSurface(next);
  assert.equal(surface[0].type, 'system/message');
  assert.equal(surface[1].seq, replEv.seq);
  assert.ok(surface.length >= 3);
  const after = inspectContextFit(next);
  assert.equal(after.legacyProviderEvents, 3); // 未显式改写时原 provider 保留
  assert.ok(after.activeTokens < inspectContextFit(events).activeTokens);
});

test('buildContextCheckpoint 在上下文低于阈值时返回 null', () => {
  const events = sampleEvents();
  const cp = buildContextCheckpoint({ id: 's' }, events, { triggerTokens: 10_000_000, retainTokens: 1000 });
  assert.equal(cp, null);
});

test('buildSummaryText 复用 cb_summary 并生成轮次要点', () => {
  const events = [
    ev('user/message', 1, 1, { source: { kind: 'user' }, content: [{ type: 'text', text: '第一问' }] }),
    ev('assistant/message', 2, 2, { message: { role: 'assistant', content: [{ type: 'text', text: '第一答' }], source: { kind: 'model' } } }),
    ev('user/message', 3, 3, { source: { kind: 'user' }, content: [{ type: 'text', text: '<cb_summary>\nOld summary body\n</cb_summary>' }] }),
    ev('user/message', 4, 4, { source: { kind: 'user' }, content: [{ type: 'text', text: '第二问' }] }),
    ev('assistant/message', 5, 5, { message: { role: 'assistant', content: [{ type: 'text', text: '第二答' }], source: { kind: 'model' } } }),
  ];
  const text = buildSummaryText(events);
  assert.match(text, /Old summary body/);
  assert.match(text, /第一问/);
  assert.match(text, /第一答/);
  assert.match(text, /第二问/);
  assert.match(text, /第二答/);
});


test('二次压缩：继承上次检查点摘要，surface 仍按 replace 正确折叠', () => {
  const events = sampleEvents();
  const header = { id: 's' };
  const opts = { route: { provider: 'deepseek-account', model: 'deepseek-flash' }, triggerTokens: 100, retainTokens: 150 };
  const cp1 = buildContextCheckpoint(header, events, opts);
  assert.ok(cp1);
  let current = [...events, ...cp1.events];
  // 追加一轮新对话
  const pad = '后续'.repeat(200);
  const baseSeq = current.length;
  current.push(ev('user/message', baseSeq, 3000, { id: 'u9', role: 'user', content: [{ type: 'text', text: `新问题 ${pad}` }], source: { kind: 'user' } }));
  current.push(ev('assistant/message', baseSeq + 1, 3001, { turn: 9, step: 1, message: { id: 'a9', role: 'assistant', content: [{ type: 'text', text: `新回答 ${pad}` }], source: { kind: 'model', provider: 'deepseek-account', model: 'deepseek-flash' } }, stream: [] }));
  const cp2 = buildContextCheckpoint(header, current, opts);
  assert.ok(cp2);
  assert.match(cp2.summaryText, /此前对话的早期内容已由导入工具压缩|WorkBuddy→DSH 导入工具/);
  const replacement = cp2.events.find((e) => e.type === 'user/message');
  const previewOld = cp1.events.find((e) => e.type === 'user/message');
  assert.ok(cp2.shadowedSeqs.includes(previewOld.seq), '二次压缩应把上次检查点也纳入被替换范围');
  const surface = computeSurface([...current, ...cp2.events]);
  assert.equal(surface[0].type, 'system/message');
  assert.equal(surface[1].seq, replacement.seq);
  assert.ok(surface.some((e) => e.seq === baseSeq));
});
