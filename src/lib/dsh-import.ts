import type {
  DshImportAction,
  DshImportActionOp,
  DshImportPlan,
  DshImportSyncResult,
  DshImportVerifyReport,
  DshLinkItem,
  DshLinkState,
  DshLinkSyncResult,
} from "./types";

/** 计划动作的筛选条件。 */
export type DshPlanFilter = "all" | DshImportActionOp;

/** 按工作区分组后的计划列表项。 */
export interface DshPlanGroup {
  key: string;
  title: string;
  path: string;
  /** 该工作区是否为本次新建（仅对 WorkBuddy 源有意义）。 */
  isNewWorkspace: boolean;
  /** 计划在该工作区下动的会话数（新增 + 追加）。 */
  pending: number;
  counts: Record<DshImportActionOp, number>;
  actions: DshImportAction[];
}

const SKIP_REASON_LABELS: Record<string, string> = {
  alias: "跨账号副本（已归并到其他会话）",
  "up-to-date": "已是最新",
  "dsh-modified": "DSH 侧已改动，跳过",
  "dsh-file-missing": "DSH 侧会话文件缺失",
  "cwd-missing": "工作目录不存在",
  "active-working": "会话正在使用中（仅同步已完成轮次）",
  "active-recent": "近期仍在活动（仅同步已完成轮次）",
  "wb-generating": "正在生成，完成后可同步",
  "empty-source": "无正文内容",
  "no-turns": "无对话轮次",
  "id-exists-unlinked": "目标已存在但未登记",
  "source-rewritten": "源文件已重写",
  "source-mid-turn": "源文件处于轮次中间",
  "cwd-changed": "工作目录已变更",
  "dup-imported": "重复记录（待去重清理）",
};

/** 跳过原因的中文说明（未知原因原样展示，不隐藏信息）。 */
export function reasonLabel(reason?: string): string {
  if (!reason) return "";
  if (reason.startsWith("dup-of-")) return "重复副本";
  return SKIP_REASON_LABELS[reason] ?? reason;
}

/** 单条计划动作的徽标文案与语气。 */
export function actionBadge(action: DshImportAction): { label: string; tone: DshImportActionOp } {
  if (action.op === "create") return { label: "待新增", tone: "create" };
  if (action.op === "append") return { label: "待追加", tone: "append" };
  const detail = reasonLabel(action.reason);
  return { label: detail ? `跳过 · ${detail}` : "跳过", tone: "skip" };
}

/** 计划里待处理（新增 + 追加）的会话数。 */
export function pendingCount(plan: DshImportPlan | null | undefined): number {
  if (!plan) return 0;
  return (plan.totals.create ?? 0) + (plan.totals.append ?? 0);
}

/**
 * 按工作区把计划动作分组，并按 `filter` 过滤（分组本身仍保留，方便看到组内其它状态）。
 * 顺序：先按 `workspacePlan` 的工作区顺序，再把未出现在 workspacePlan 的（如目录缺失）追加在后面。
 */
export function groupPlanActions(plan: DshImportPlan | null | undefined, filter: DshPlanFilter = "all"): DshPlanGroup[] {
  if (!plan || !Array.isArray(plan.actions)) return [];
  const wsByCwd = new Map((plan.workspacePlan ?? []).map((ws) => [ws.cwd, ws]));
  const groups = new Map<string, DshPlanGroup>();
  for (const action of plan.actions) {
    const cwd = action.cwd ?? "";
    const key = cwd || `missing:${action.rawCwd ?? action.wbId}`;
    let group = groups.get(key);
    if (!group) {
      const ws = cwd ? wsByCwd.get(cwd) : undefined;
      group = {
        key,
        title: action.wsTitle ?? ws?.title ?? action.rawCwd ?? "未知工作目录",
        path: cwd || action.rawCwd || "(目录不可用)",
        isNewWorkspace: Boolean(ws && !ws.existingId),
        pending: 0,
        counts: { create: 0, append: 0, skip: 0 },
        actions: [],
      };
      groups.set(key, group);
    }
    group.counts[action.op] += 1;
    if (action.op !== "skip") group.pending += 1;
    if (filter === "all" || action.op === filter) group.actions.push(action);
  }
  return [...groups.values()].filter((group) => group.actions.length > 0);
}

/** 同步结果的文案摘要（toast / 结果面板共用）。 */
export function summarizeSyncResult(result: DshImportSyncResult): string {
  const failed = result.failed?.length ?? 0;
  const base = `成功 ${result.ok} 个会话${failed > 0 ? `，失败 ${failed} 个` : ""}`;
  return result.aliasCount > 0 ? `${base}，登记别名 ${result.aliasCount} 个` : base;
}

/** 校验结果的文案摘要。 */
export function summarizeVerifyResult(report: DshImportVerifyReport): string {
  const total = report.checked?.length ?? 0;
  const errors = report.errors?.length ?? 0;
  const warnings = report.warnings?.length ?? 0;
  if (report.ok) {
    return `校验通过：${total} 个会话${warnings > 0 ? `，${warnings} 条提示` : ""}`;
  }
  return `校验未通过：${errors} 个错误，${warnings} 条提示（共 ${total} 个会话）`;
}

/** 字节数的人类可读格式（与界面其它页面的文件大小展示一致）。 */
export function formatBytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 10 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}


// ---------------------------------------------------------------------------
// DSH ↔ WorkBuddy 会话关联
// ---------------------------------------------------------------------------

/** 关联列表的筛选条件（与「关联会话」页的状态筛选同风格）。 */
export type DshLinkFilter = "all" | "latest" | "wbAhead" | "dshAhead" | "diverge" | "issue";

export type DshLinkBadgeVariant = "success" | "warning" | "destructive" | "secondary";

/** 关联状态 → 中文徽标与语气（与「关联会话」状态徽标一致）。 */
export function linkStateMeta(status: DshLinkState): { label: string; variant: DshLinkBadgeVariant } {
  switch (status) {
    case "latest":
      return { label: "已一致", variant: "success" };
    case "workbuddy-ahead":
      return { label: "WorkBuddy 有新内容", variant: "warning" };
    case "dsh-ahead":
      return { label: "DSH 有新内容", variant: "warning" };
    case "diverge":
      return { label: "双方有分歧", variant: "destructive" };
    case "missing":
      return { label: "文件缺失", variant: "destructive" };
    default:
      return { label: "无法校验", variant: "secondary" };
  }
}

/** 按筛选条件判断关联项是否展示。 */
export function matchLinkFilter(item: DshLinkItem, filter: DshLinkFilter): boolean {
  switch (filter) {
    case "all":
      return true;
    case "latest":
      return item.status === "latest";
    case "wbAhead":
      return item.status === "workbuddy-ahead";
    case "dshAhead":
      return item.status === "dsh-ahead";
    case "diverge":
      return item.status === "diverge";
    case "issue":
      return item.status === "missing" || item.status === "unknown";
    default:
      return true;
  }
}

/** 一键同步结果文案摘要。 */
export function summarizeLinkSync(result: DshLinkSyncResult): string {
  const ok = result.ok ?? 0;
  const failed = result.failed ?? 0;
  const skipped = result.skipped ?? 0;
  if (ok === 0 && failed === 0 && skipped === 0) return result.message || "没有需要同步的会话";
  const parts = [`成功 ${ok} 个（WorkBuddy→DSH ${result.forward ?? 0}、DSH→WorkBuddy ${result.reverse ?? 0}）`];
  if (failed > 0) parts.push(`失败 ${failed} 个`);
  if (skipped > 0) parts.push(`跳过 ${skipped} 个`);
  return parts.join("，");
}
