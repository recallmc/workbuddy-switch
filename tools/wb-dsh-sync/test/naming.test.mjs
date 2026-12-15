import test from 'node:test';
import assert from 'node:assert/strict';
import { WB_WORKSPACE_SUFFIX, workspaceTitle, isImportedWorkspaceTitle } from '../lib/naming.mjs';

test('imported workspaces are named 原工作区名[workbuddy]', () => {
  assert.equal(workspaceTitle('疑难解答'), '疑难解答[workbuddy]');
  assert.equal(workspaceTitle('recallmc.com'), 'recallmc.com[workbuddy]');
  assert.equal(WB_WORKSPACE_SUFFIX, '[workbuddy]');
});

test('imported titles are distinguishable from DSH-native ones', () => {
  assert.equal(isImportedWorkspaceTitle('软筑[workbuddy]'), true);
  assert.equal(isImportedWorkspaceTitle('软筑'), false);
  assert.equal(isImportedWorkspaceTitle(undefined), false);
  // 同名不同路径的两个工作区靠后缀区分（DSH 已有 D:\DS_Workspace\软筑）
  assert.notEqual(workspaceTitle('软筑'), '软筑');
});
