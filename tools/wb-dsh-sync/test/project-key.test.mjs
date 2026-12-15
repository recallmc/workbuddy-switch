import test from 'node:test';
import assert from 'node:assert/strict';
import { projectKey, encodeSegment } from '../lib/dsh-store.mjs';

test('projectKey matches DSH on-disk project directory names', () => {
  assert.equal(projectKey('D:/WB_WorkSpace/疑难解答'), '--D-WB_WorkSpace-~7591~96BE~89E3~7B54--');
  assert.equal(projectKey('D:\\DS_Workspace\\排忧解难'), '--D-DS_Workspace-~6392~5FE7~89E3~96BE--');
  assert.equal(
    projectKey('D:\\Recall\\Desktop\\工作学习\\软筑\\横琴二线'),
    '--D-Recall-Desktop-~5DE5~4F5C~5B66~4E60-~8F6F~7B51-~6A2A~7434~4E8C~7EBF--',
  );
});

test('projectKey collapses separator runs and truncates', () => {
  assert.equal(projectKey('C:\\\\a//b:'), '--C-a-b---'); // 末尾 ':' 也变成一个 '-'
  assert.equal(projectKey('/'), '--root--');
  const long = 'D:\\' + 'x'.repeat(400);
  assert.equal(projectKey(long).length, 255); // -- + 251 + --
});

test('encodeSegment matches DSH session id escaping', () => {
  assert.equal(encodeSegment('session-abc_123.X'), 'session-abc_123.X');
  assert.equal(encodeSegment('.'), '~002E');
  assert.equal(encodeSegment('..'), '~002E~002E');
  assert.equal(encodeSegment('a/b~c'), 'a~002Fb~007Ec');
});
