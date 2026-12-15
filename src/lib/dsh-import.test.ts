import { describe, expect, it } from "vitest";

import { actionBadge, formatBytes, groupPlanActions, pendingCount, reasonLabel, summarizeSyncResult, summarizeVerifyResult } from "./dsh-import";
import type { DshImportAction, DshImportPlan } from "./types";

const action = (patch: Partial<DshImportAction>): DshImportAction => ({
  wbId: "wb-1",
  dshId: "session-wb-1",
  op: "skip",
  ...patch,
});

describe("reasonLabel", () => {
  it("把跳过原因翻译为中文，未知原因原样返回", () => {
    expect(reasonLabel("up-to-date")).toBe("已是最新");
    expect(reasonLabel("alias")).toContain("跨账号副本");
    expect(reasonLabel("dup-of-abcd1234")).toBe("重复副本");
    expect(reasonLabel("something-new")).toBe("something-new");
    expect(reasonLabel(undefined)).toBe("");
  });
});

describe("actionBadge", () => {
  it("区分新增 / 追加 / 跳过", () => {
    expect(actionBadge(action({ op: "create" }))).toEqual({ label: "待新增", tone: "create" });
    expect(actionBadge(action({ op: "append" }))).toEqual({ label: "待追加", tone: "append" });
    expect(actionBadge(action({ op: "skip", reason: "up-to-date" }))).toEqual({ label: "跳过 · 已是最新", tone: "skip" });
    expect(actionBadge(action({ op: "skip" }))).toEqual({ label: "跳过", tone: "skip" });
  });
});

describe("groupPlanActions", () => {
  const plan: DshImportPlan = {
    generatedAt: "2026-12-15T12:00:00.000Z",
    totals: { wbLive: 4, create: 1, append: 1, skip: 2, newWorkspaces: 0, reusedWorkspaces: 1, aliasLinked: 1, skipReasons: { "up-to-date": 2 } },
    workspacePlan: [
      { cwd: "D:/A", projectKey: "--A--", existingId: "ws-1", wsName: "A", title: "A[workbuddy]", sessions: [] },
      { cwd: "D:/B", projectKey: "--B--", existingId: null, wsName: "B", title: "B[workbuddy]", sessions: [] },
    ],
    actions: [
      action({ wbId: "1", cwd: "D:/A", wsTitle: "A[workbuddy]", op: "create", title: "s1" }),
      action({ wbId: "2", cwd: "D:/A", wsTitle: "A[workbuddy]", op: "skip", reason: "up-to-date", title: "s2" }),
      action({ wbId: "3", cwd: "D:/B", wsTitle: "B[workbuddy]", op: "append", title: "s3" }),
      action({ wbId: "4", rawCwd: "C:/Gone", op: "skip", reason: "cwd-missing", title: "s4" }),
    ],
  };

  it("按工作区分组并统计各状态数量", () => {
    const groups = groupPlanActions(plan);
    expect(groups.map((g) => g.title)).toEqual(["A[workbuddy]", "B[workbuddy]", "C:/Gone"]);
    expect(groups[0].counts).toEqual({ create: 1, append: 0, skip: 1 });
    expect(groups[0].pending).toBe(1);
    expect(groups[1].isNewWorkspace).toBe(true);
    expect(groups[0].isNewWorkspace).toBe(false);
    expect(groups[2].path).toBe("C:/Gone");
  });

  it("按 filter 过滤每个分组内的动作，但不丢弃整个分组", () => {
    const groups = groupPlanActions(plan, "create");
    expect(groups).toHaveLength(1);
    expect(groups[0].actions.map((a) => a.wbId)).toEqual(["1"]);
    expect(groups[0].counts).toEqual({ create: 1, append: 0, skip: 1 });
  });

  it("空计划返回空数组", () => {
    expect(groupPlanActions(null)).toEqual([]);
    expect(groupPlanActions(undefined, "skip")).toEqual([]);
  });
});

describe("pendingCount / summarize", () => {
  it("待处理数 = 新增 + 追加", () => {
    expect(pendingCount({ totals: { create: 2, append: 3 } } as DshImportPlan)).toBe(5);
    expect(pendingCount(null)).toBe(0);
  });

  it("同步结果摘要包含失败与别名数", () => {
    expect(summarizeSyncResult({ runId: "r", backupRoot: "/b", ok: 3, failed: [], warnings: [], aliasCount: 2 })).toBe("成功 3 个会话，登记别名 2 个");
    expect(summarizeSyncResult({ runId: "r", backupRoot: "/b", ok: 3, failed: [{ error: "x" }], warnings: [], aliasCount: 0 })).toBe("成功 3 个会话，失败 1 个");
  });

  it("校验结果摘要区分通过与不通过", () => {
    expect(summarizeVerifyResult({ ok: true, errors: [], warnings: [], checked: [{}, {}] as never })).toBe("校验通过：2 个会话");
    expect(summarizeVerifyResult({ ok: false, errors: ["e1"], warnings: [], checked: [] })).toBe("校验未通过：1 个错误，0 条提示（共 0 个会话）");
  });

  it("formatBytes 输出可读大小", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(2048)).toBe("2.0 KB");
    expect(formatBytes(5 * 1024 * 1024)).toBe("5.0 MB");
  });
});
