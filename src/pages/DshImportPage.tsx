import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  ArrowLeft,
  ArrowLeftRight,
  ArrowRight,
  CircleAlert,
  CircleCheck,
  Download,
  Eraser,
  Folder,
  History,
  Link2,
  ListChecks,
  Loader2,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Trash2,
  TriangleAlert,
} from "lucide-react";
import { toast } from "sonner";

import { DemoAction } from "@/components/demo-action";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import * as api from "@/lib/api";
import {
  actionBadge,
  formatBytes,
  groupPlanActions,
  linkStateMeta,
  matchLinkFilter,
  pendingCount,
  summarizeLinkSync,
  summarizeSyncResult,
  summarizeVerifyResult,
  type DshLinkFilter,
  type DshPlanFilter,
  type DshPlanGroup,
} from "@/lib/dsh-import";
import { IMPORT_TARGETS } from "@/lib/import-targets";
import type {
  DshImportBackupRun,
  DshImportDedupeResult,
  DshImportPlan,
  DshImportPurgeResult,
  DshImportRollbackResult,
  DshImportStatus,
  DshImportSyncResult,
  DshImportVerifyReport,
  DshLinkApplyResult,
  DshLinkItem,
  DshLinkStatusResult,
  DshLinkSyncResult,
} from "@/lib/types";

type BusyKey =
  | "refresh"
  | "plan"
  | "sync"
  | "verify"
  | "dedupe"
  | "dedupeApply"
  | "purge"
  | "rollback"
  | "linkSync"
  | "linkApply"
  | "linksCheck";

const BUSY_LABELS: Record<BusyKey, string> = {
  refresh: "正在读取状态与导入计划…",
  plan: "正在生成导入计划…",
  sync: "正在执行导入，请勿关闭应用（DSH 需保持退出）…",
  verify: "正在校验 DSH 存储…",
  dedupe: "正在检测重复记录…",
  dedupeApply: "正在清理重复记录…",
  purge: "正在清除已导入内容…",
  rollback: "正在回滚导入…",
  linkSync: "正在同步关联会话…",
  linkApply: "正在建立/修复会话关联…",
  linksCheck: "正在校验会话关联状态…",
};

interface ConfirmState {
  title: string;
  description: ReactNode;
  confirmLabel: string;
  destructive?: boolean;
  onConfirm: () => void;
}

function formatTime(value?: string | number | null): string {
  if (value === null || value === undefined || value === "") return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return new Intl.DateTimeFormat("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).format(date);
}

/** 一次性状态卡：标签 + 主数值 + 一行说明。 */
function StatCard({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <Card className="min-w-0 gap-1 rounded-xl px-4 py-3.5 shadow-none">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="truncate text-2xl font-semibold tabular-nums tracking-tight" title={value}>
        {value}
      </div>
      {hint ? (
        <div className="truncate text-xs text-muted-foreground" title={hint}>
          {hint}
        </div>
      ) : null}
    </Card>
  );
}

/** 维护操作的一行：图标 + 标题说明 + 右侧按钮 + 可选结果区。 */
function OperationRow({
  icon,
  title,
  description,
  actions,
  children,
}: {
  icon: ReactNode;
  title: string;
  description: string;
  actions: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-3 px-4 py-4 sm:px-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex items-center gap-2 text-sm font-medium text-foreground">
            {icon}
            {title}
          </div>
          <p className="max-w-2xl text-xs leading-5 text-muted-foreground">{description}</p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">{actions}</div>
      </div>
      {children ? <div className="min-w-0 space-y-2">{children}</div> : null}
    </div>
  );
}

/** 计划动作的小徽标。 */
function ActionBadge({ action }: { action: Parameters<typeof actionBadge>[0] }) {
  const { label, tone } = actionBadge(action);
  return (
    <Badge
      variant={tone === "create" ? "success" : tone === "append" ? "warning" : "secondary"}
      className="shrink-0 whitespace-nowrap text-[11px]"
      title={action.reason}
    >
      {label}
    </Badge>
  );
}

/** 一个工作区在导入计划里的卡片（分组展示会话与各自状态）。 */
function PlanWorkspaceCard({ group }: { group: DshPlanGroup }) {
  return (
    <Card className="min-w-0 gap-2 rounded-xl px-4 py-3.5 shadow-none">
      <div className="flex min-w-0 items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex min-w-0 items-center gap-2 text-sm font-semibold">
            <Folder className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span className="truncate" title={group.title}>
              {group.title}
            </span>
            {group.isNewWorkspace ? (
              <Badge variant="success" className="shrink-0 text-[10px]">
                新建工作区
              </Badge>
            ) : null}
          </div>
          <div className="mt-0.5 truncate pl-6 font-mono text-[11px] text-muted-foreground" title={group.path}>
            {group.path}
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap items-center justify-end gap-1">
          {group.counts.create > 0 ? (
            <Badge variant="success" className="text-[11px] tabular-nums">
              新增 {group.counts.create}
            </Badge>
          ) : null}
          {group.counts.append > 0 ? (
            <Badge variant="warning" className="text-[11px] tabular-nums">
              追加 {group.counts.append}
            </Badge>
          ) : null}
          {group.counts.skip > 0 ? (
            <Badge variant="secondary" className="text-[11px] tabular-nums">
              跳过 {group.counts.skip}
            </Badge>
          ) : null}
        </div>
      </div>
      <ul className="mt-1 max-h-[15rem] space-y-0.5 overflow-y-auto pr-1">
        {group.actions.map((action) => (
          <li
            key={action.wbId}
            className="flex min-w-0 items-start justify-between gap-2 rounded-md px-2 py-1.5 hover:bg-muted/40"
          >
            <div className="min-w-0">
              <div className="truncate text-sm" title={action.title || action.wbId}>
                {action.title || "（无标题）"}
              </div>
              <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted-foreground">
                <span className="tabular-nums">{action.turnsTotal ?? 0} 轮</span>
                {action.bytes ? <span className="tabular-nums">{formatBytes(action.bytes)}</span> : null}
                {action.op === "append" ? <span>将追加 {action.turnsToSync ?? 0} 轮</span> : null}
                {action.op === "skip" && action.aliasOf ? (
                  <span className="truncate" title={action.aliasOf}>
                    规范副本 {action.aliasOf.slice(0, 8)}…
                  </span>
                ) : null}
                {action.notes?.[0] ? <span className="truncate">{action.notes[0]}</span> : null}
              </div>
            </div>
            <ActionBadge action={action} />
          </li>
        ))}
      </ul>
    </Card>
  );
}

/** 单个 DSH ↔ WorkBuddy 关联卡片（对应「关联会话」里的会话组卡片）。 */
function LinkCard({
  item,
  busy,
  syncDisabled,
  syncHint,
  onSync,
}: {
  item: DshLinkItem;
  busy: boolean;
  syncDisabled: boolean;
  syncHint?: string;
  onSync: () => void;
}) {
  const badge = linkStateMeta(item.status);
  const actionable = item.direction === "to-dsh" || item.direction === "to-wb";
  const actionLabel = item.direction === "to-wb" ? "同步回 WorkBuddy" : "同步到 DSH";
  const fallbackHint =
    item.status === "latest"
      ? "两边内容一致，无需同步"
      : item.status === "workbuddy-ahead"
        ? "WorkBuddy 正在生成新内容，完成后可同步"
        : item.status === "dsh-ahead"
          ? "DSH 当前没有可反向同步的新轮次"
          : item.status === "diverge"
            ? "双方内容有分歧，不会自动覆盖"
            : "当前无法同步";
  const buttonDisabled = syncDisabled || !actionable;
  const buttonLabel = busy ? "同步中…" : actionable ? actionLabel : item.status === "latest" ? "已同步" : "同步";
  const buttonTitle = busy ? "正在同步…" : actionable ? syncHint || actionLabel : fallbackHint;
  return (
    <Card className="min-w-0 gap-2 rounded-xl px-4 py-3.5 shadow-none">
      <div className="flex min-w-0 items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="truncate text-sm font-semibold" title={item.title || item.wbId}>
            {item.title || "（无标题）"}
          </div>
          <div className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground" title={item.cwd}>
            {item.cwd || "(未知目录)"}
          </div>
        </div>
        <Badge variant={badge.variant} className="shrink-0 whitespace-nowrap text-[11px]">
          {badge.label}
        </Badge>
      </div>
      <div className="grid gap-1.5 rounded-lg border border-border/60 bg-muted/25 p-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <span className="inline-flex min-w-0 items-center gap-1.5">
            <Badge variant="outline" className="h-5 shrink-0 px-1.5 text-[10px] font-medium">
              WorkBuddy
            </Badge>
            <span className="truncate">{item.wb.exists ? `${item.wb.turns ?? "?"} 轮` : "文件缺失"}</span>
            {item.wb.newTurns > 0 ? (
              <Badge variant="warning" className="h-5 shrink-0 px-1.5 text-[10px]">
                +{item.wb.newTurns} 轮
              </Badge>
            ) : null}
          </span>
          <span className="text-[11px] text-muted-foreground" title={item.wb.path ?? undefined}>
            {item.wb.exists ? `更新于 ${formatTime(item.wb.updatedAt)}` : "未找到会话文件"}
          </span>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <span className="inline-flex min-w-0 items-center gap-1.5">
            <Badge variant="outline" className="h-5 shrink-0 px-1.5 text-[10px] font-medium">
              DSH
            </Badge>
            <span className="truncate">
              {item.dsh.exists ? `${item.dsh.turns ?? "?"} 轮 · ${item.dsh.events ?? "?"} 事件` : "文件缺失"}
            </span>
            {item.dsh.newTurns > 0 ? (
              <Badge variant="warning" className="h-5 shrink-0 px-1.5 text-[10px]">
                +{item.dsh.newTurns} 轮
              </Badge>
            ) : null}
          </span>
          <span className="text-[11px] text-muted-foreground">上次同步 {formatTime(item.base.syncedAt)}</span>
        </div>
      </div>
      <p className="text-xs leading-5 text-muted-foreground">
        {item.statusText}
        {item.aliasCount > 0 ? ` · 另有 ${item.aliasCount} 个 WorkBuddy 副本` : ""}
      </p>
      <div className="flex flex-wrap items-center justify-end gap-2">
        {actionable && (item.wb.pendingTurns ?? 0) > 0 ? (
          <span className="text-[11px] text-muted-foreground">
            另有 {item.wb.pendingTurns} 轮正在生成，稍后再同步
          </span>
        ) : null}
        <span title={buttonTitle}>
          <DemoAction>
            <Button
              size="sm"
              variant="outline"
              disabled={buttonDisabled}
              title={buttonTitle}
              onClick={onSync}
            >
              {busy ? (
                <Loader2 className="animate-spin" />
              ) : actionable ? (
                item.direction === "to-dsh" ? (
                  <ArrowRight />
                ) : (
                  <ArrowLeft />
                )
              ) : item.status === "latest" ? (
                <CircleCheck />
              ) : (
                <ArrowLeftRight />
              )}
              {buttonLabel}
            </Button>
          </DemoAction>
        </span>
      </div>
    </Card>
  );
}

export default function DshImportPage() {
  const [status, setStatus] = useState<DshImportStatus | null>(null);
  const [plan, setPlan] = useState<DshImportPlan | null>(null);
  const [runs, setRuns] = useState<DshImportBackupRun[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState<BusyKey | null>(null);

  const [planFilter, setPlanFilter] = useState<DshPlanFilter>("all");
  const [planError, setPlanError] = useState<string | null>(null);

  const [syncResult, setSyncResult] = useState<DshImportSyncResult | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);

  const [verifyResult, setVerifyResult] = useState<DshImportVerifyReport | null>(null);
  const [verifyError, setVerifyError] = useState<string | null>(null);

  const [dedupePreview, setDedupePreview] = useState<DshImportDedupeResult | null>(null);
  const [dedupeResult, setDedupeResult] = useState<DshImportDedupeResult | null>(null);
  const [dedupeError, setDedupeError] = useState<string | null>(null);

  const [purgeResult, setPurgeResult] = useState<DshImportPurgeResult | null>(null);
  const [purgeError, setPurgeError] = useState<string | null>(null);

  const [rollbackRun, setRollbackRun] = useState("");
  const [rollbackResult, setRollbackResult] = useState<DshImportRollbackResult | null>(null);
  const [rollbackError, setRollbackError] = useState<string | null>(null);
  const [runsError, setRunsError] = useState<string | null>(null);

  const [linkStatus, setLinkStatus] = useState<DshLinkStatusResult | null>(null);
  const [linkError, setLinkError] = useState<string | null>(null);
  const [linkActionError, setLinkActionError] = useState<string | null>(null);
  const [linkSyncResult, setLinkSyncResult] = useState<DshLinkSyncResult | null>(null);
  const [linkApplyResult, setLinkApplyResult] = useState<DshLinkApplyResult | null>(null);
  const [linkFilter, setLinkFilter] = useState<DshLinkFilter>("all");
  const [linkBusyId, setLinkBusyId] = useState<string | null>(null);

  const [confirmSpec, setConfirmSpec] = useState<ConfirmState | null>(null);

  const activeTarget = IMPORT_TARGETS[0];
  const busyAny = busy !== null;
  const dshRunning = Boolean(status?.dshRunning);
  const writeDisabled = busyAny || dshRunning;
  const pending = useMemo(() => pendingCount(plan), [plan]);
  const groups = useMemo(() => groupPlanActions(plan, planFilter), [plan, planFilter]);

  const linkTotals = linkStatus?.totals;
  const linkDshRunning = linkStatus?.dshRunning ?? dshRunning;
  const linkWbRunning = Boolean(linkStatus?.workbuddyRunning);
  const linkReverseBlocked = linkWbRunning && (linkTotals?.dshAhead ?? 0) > 0;
  const linkFilterOptions = useMemo(() => {
    if (!linkStatus) return [];
    const t = linkStatus.totals;
    return [
      { value: "all" as DshLinkFilter, label: "全部", count: t.linked },
      { value: "latest" as DshLinkFilter, label: "已一致", count: t.latest },
      { value: "wbAhead" as DshLinkFilter, label: "WorkBuddy 有新内容", count: t.wbAhead },
      { value: "dshAhead" as DshLinkFilter, label: "DSH 有新内容", count: t.dshAhead },
      { value: "diverge" as DshLinkFilter, label: "分歧", count: t.diverge },
      { value: "issue" as DshLinkFilter, label: "异常", count: t.missing + t.unknown },
    ];
  }, [linkStatus]);
  const visibleLinks = useMemo(
    () => (linkStatus?.links ?? []).filter((item) => matchLinkFilter(item, linkFilter)),
    [linkStatus, linkFilter],
  );

  const filterOptions = useMemo(() => {
    if (!plan) return [];
    return [
      { value: "all" as DshPlanFilter, label: "全部", count: plan.totals.wbLive ?? plan.actions.length },
      { value: "create" as DshPlanFilter, label: "待新增", count: plan.totals.create ?? 0 },
      { value: "append" as DshPlanFilter, label: "待追加", count: plan.totals.append ?? 0 },
      { value: "skip" as DshPlanFilter, label: "跳过", count: plan.totals.skip ?? 0 },
    ];
  }, [plan]);

  const refreshLinkStatus = useCallback(async () => {
    try {
      const next = await api.dshLinksStatus();
      setLinkStatus(next);
      setLinkError(null);
    } catch (error) {
      setLinkError(api.asError(error));
    }
  }, []);

  const reloadRuns = useCallback(async () => {
    try {
      const result = await api.dshImportRuns();
      setRuns(result.runs);
      setRunsError(null);
    } catch (error) {
      setRunsError(api.asError(error));
    }
  }, []);

  const reloadAfterMutation = useCallback(async () => {
    try {
      const [nextStatus, nextPlan] = await Promise.all([api.dshImportStatus(), api.dshImportPlan()]);
      setStatus(nextStatus);
      setPlan(nextPlan);
      setLoadError(null);
    } catch (error) {
      setLoadError(api.asError(error));
    }
    await reloadRuns();
    await refreshLinkStatus();
  }, [reloadRuns, refreshLinkStatus]);

  useEffect(() => {
    let live = true;
    async function init() {
      setLoading(true);
      setBusy("refresh");
      try {
        const [nextStatus, nextPlan] = await Promise.all([api.dshImportStatus(), api.dshImportPlan()]);
        if (!live) return;
        setStatus(nextStatus);
        setPlan(nextPlan);
        setLoadError(null);
      } catch (error) {
        if (live) setLoadError(api.asError(error));
      } finally {
        if (live) {
          setLoading(false);
          setBusy(null);
        }
      }
      if (!live) return;
      try {
        const result = await api.dshImportRuns();
        if (live) {
          setRuns(result.runs);
          setRunsError(null);
        }
      } catch (error) {
        if (live) setRunsError(api.asError(error));
      }
      if (!live) return;
      try {
        const nextLinkStatus = await api.dshLinksStatus();
        if (live) {
          setLinkStatus(nextLinkStatus);
          setLinkError(null);
        }
      } catch (error) {
        if (live) setLinkError(api.asError(error));
      }
    }
    void init();
    return () => {
      live = false;
    };
  }, []);

  // 自动选择最新一条备份用于回滚；备份列表变化后保持当前选择有效。
  useEffect(() => {
    setRollbackRun((current) => {
      if (current && runs.some((run) => run.runId === current)) return current;
      return runs[0]?.runId ?? "";
    });
  }, [runs]);

  async function refreshAll() {
    if (busyAny) return;
    setBusy("refresh");
    setLoadError(null);
    try {
      const [nextStatus, nextPlan] = await Promise.all([api.dshImportStatus(), api.dshImportPlan()]);
      setStatus(nextStatus);
      setPlan(nextPlan);
      toast.success("状态已刷新");
    } catch (error) {
      const message = api.asError(error);
      setLoadError(message);
      toast.error("读取 DSH 导入状态失败", { description: message });
    } finally {
      setBusy(null);
    }
    await reloadRuns();
    await refreshLinkStatus();
  }

  async function previewPlan() {
    if (busyAny) return;
    setBusy("plan");
    setPlanError(null);
    try {
      const nextPlan = await api.dshImportPlan();
      setPlan(nextPlan);
      setPlanFilter("all");
      toast.success("导入计划已更新", { description: `待新增 ${nextPlan.totals.create} 个、待追加 ${nextPlan.totals.append} 个` });
    } catch (error) {
      const message = api.asError(error);
      setPlanError(message);
      toast.error("生成导入计划失败", { description: message });
    } finally {
      setBusy(null);
    }
  }

  async function runSync() {
    if (busyAny) return;
    setBusy("sync");
    setSyncError(null);
    setSyncResult(null);
    try {
      const result = await api.dshImportSync({ apply: true });
      setSyncResult(result);
      if (result.failed.length > 0) toast.warning("导入完成，但存在失败项", { description: summarizeSyncResult(result) });
      else toast.success("导入完成", { description: summarizeSyncResult(result) });
      await reloadAfterMutation();
    } catch (error) {
      const message = api.asError(error);
      setSyncError(message);
      toast.error("执行导入失败", { description: message });
    } finally {
      setBusy(null);
    }
  }

  async function runVerify() {
    if (busyAny) return;
    setBusy("verify");
    setVerifyError(null);
    try {
      const report = await api.dshImportVerify({ all: true });
      setVerifyResult(report);
      if (report.ok) toast.success("校验通过", { description: summarizeVerifyResult(report) });
      else toast.error("校验未通过", { description: summarizeVerifyResult(report) });
    } catch (error) {
      const message = api.asError(error);
      setVerifyError(message);
      toast.error("校验 DSH 存储失败", { description: message });
    } finally {
      setBusy(null);
    }
  }

  async function detectDuplicates() {
    if (busyAny) return;
    setBusy("dedupe");
    setDedupeError(null);
    setDedupeResult(null);
    try {
      const result = await api.dshImportDedupe({ apply: false });
      setDedupePreview(result);
      if (result.totalRemove > 0) toast.warning("发现重复会话", { description: `${result.groups.length} 组，共 ${result.totalRemove} 条可清理` });
      else toast.success("未发现重复记录");
    } catch (error) {
      const message = api.asError(error);
      setDedupeError(message);
      toast.error("检测重复记录失败", { description: message });
    } finally {
      setBusy(null);
    }
  }

  async function runDedupe() {
    if (busyAny) return;
    setBusy("dedupeApply");
    setDedupeError(null);
    try {
      const result = await api.dshImportDedupe({ apply: true });
      setDedupePreview(null);
      setDedupeResult(result);
      if (result.removedCount && result.removedCount > 0) {
        toast.success("重复记录已清理", { description: `移除 ${result.removedCount} 条，原始记录已移入备份目录` });
      } else {
        toast.success("没有重复记录，无需清理");
      }
      await reloadAfterMutation();
    } catch (error) {
      const message = api.asError(error);
      setDedupeError(message);
      toast.error("清理重复记录失败", { description: message });
    } finally {
      setBusy(null);
    }
  }

  async function runPurge() {
    if (busyAny) return;
    setBusy("purge");
    setPurgeError(null);
    try {
      const result = await api.dshImportPurge();
      setPurgeResult(result);
      toast.success("已清除导入内容", { description: "已移入备份目录，可随时恢复" });
      await reloadAfterMutation();
    } catch (error) {
      const message = api.asError(error);
      setPurgeError(message);
      toast.error("清除导入内容失败", { description: message });
    } finally {
      setBusy(null);
    }
  }

  async function runRollback(runId: string) {
    if (busyAny || !runId) return;
    setBusy("rollback");
    setRollbackError(null);
    try {
      const result = await api.dshImportRollback(runId);
      setRollbackResult(result);
      toast.success(`已回滚到 ${result.runId}`);
      await reloadAfterMutation();
    } catch (error) {
      const message = api.asError(error);
      setRollbackError(message);
      toast.error("回滚失败", { description: message });
    } finally {
      setBusy(null);
    }
  }

  function requestSync() {
    if (writeDisabled || pending === 0 || !plan) return;
    setConfirmSpec({
      title: "执行导入？",
      description: (
        <div className="space-y-2">
          <p>
            将把 WorkBuddy 的待处理会话写入 DSH：待新增 {plan.totals.create} 个、待追加 {plan.totals.append} 个；新建工作区 {plan.totals.newWorkspaces} 个、复用 {plan.totals.reusedWorkspaces} 个。
          </p>
          <p>DSH 必须已完全退出（含托盘与后台）。写入前会自动备份，可在「回滚」中恢复。</p>
        </div>
      ),
      confirmLabel: "确认导入",
      onConfirm: () => {
        setConfirmSpec(null);
        void runSync();
      },
    });
  }

  function requestDedupe() {
    const preview = dedupePreview;
    if (writeDisabled || !preview || preview.totalRemove === 0) return;
    setConfirmSpec({
      title: `清理 ${preview.totalRemove} 条重复记录？`,
      description: "按轮次指纹判定同一对话的副本，保留内容最完整的一条；其余会话文件与投影缓存会移入备份目录（可恢复）。DSH 需保持退出。",
      confirmLabel: "清理重复",
      destructive: true,
      onConfirm: () => {
        setConfirmSpec(null);
        void runDedupe();
      },
    });
  }

  function requestPurge() {
    if (writeDisabled) return;
    setConfirmSpec({
      title: "清除已导入内容？",
      description: "将移除本工具导入的全部会话、工作区与投影缓存，并清空映射表；全部移入备份目录而非物理删除。DSH 需保持退出。",
      confirmLabel: "确认清除",
      destructive: true,
      onConfirm: () => {
        setConfirmSpec(null);
        void runPurge();
      },
    });
  }

  async function recheckLinks() {
    if (busyAny) return;
    setBusy("linksCheck");
    setLinkError(null);
    try {
      const next = await api.dshLinksStatus();
      setLinkStatus(next);
      setLinkError(null);
      if (next.totals.syncable === 0 && next.totals.diverge === 0 && next.totals.missing + next.totals.unknown === 0) {
        toast.success("一致性校验通过", { description: `${next.totals.latest} 个关联会话两边内容一致` });
      } else {
        toast.info("关联状态已更新", {
          description: `待同步 ${next.totals.syncable} 个，分歧 ${next.totals.diverge} 个，异常 ${next.totals.missing + next.totals.unknown} 个`,
        });
      }
    } catch (error) {
      const message = api.asError(error);
      setLinkError(message);
      toast.error("校验会话关联状态失败", { description: message });
    } finally {
      setBusy(null);
    }
  }

  async function runLinkApply() {
    if (busyAny) return;
    setBusy("linkApply");
    setLinkActionError(null);
    setLinkApplyResult(null);
    try {
      const result = await api.dshLinksApply({ apply: true });
      setLinkApplyResult(result);
      const changed = result.totals.established + result.totals.repaired;
      if (changed > 0) {
        toast.success("会话关联已建立", {
          description: `新建 ${result.totals.established} 个、修复基线 ${result.totals.repaired} 个${result.totals.skipped > 0 ? `，跳过 ${result.totals.skipped} 个` : ""}`,
        });
      } else if (result.totals.skipped > 0) {
        toast.info("没有可新建的关联，部分对应会话被跳过", { description: result.skipped[0]?.reason });
      } else {
        toast.info("所有对应会话均已关联");
      }
      if (changed > 0) await reloadAfterMutation();
      else await refreshLinkStatus();
    } catch (error) {
      const message = api.asError(error);
      setLinkActionError(message);
      toast.error("建立关联失败", { description: message });
    } finally {
      setBusy(null);
    }
  }

  async function runLinkSync(only?: string) {
    if (busyAny) return;
    setBusy("linkSync");
    setLinkBusyId(only ?? null);
    setLinkActionError(null);
    setLinkSyncResult(null);
    try {
      const result = await api.dshLinksSync({ apply: true, ...(only ? { only } : {}) });
      setLinkSyncResult(result);
      const failed = result.failed ?? 0;
      if (failed > 0) toast.warning("关联会话同步完成，但有失败项", { description: summarizeLinkSync(result) });
      else if ((result.ok ?? 0) > 0) toast.success("关联会话同步完成", { description: summarizeLinkSync(result) });
      else toast.info(result.message || "没有需要同步的会话");
      await reloadAfterMutation();
    } catch (error) {
      const message = api.asError(error);
      setLinkActionError(message);
      toast.error("同步关联会话失败", { description: message });
    } finally {
      setBusy(null);
      setLinkBusyId(null);
    }
  }

  function requestLinkSync() {
    if (busyAny || !linkStatus || !linkTotals) return;
    if (linkTotals.syncable === 0) return;
    const totals = linkTotals;
    setConfirmSpec({
      title: "一键同步关联会话？",
      description: (
        <div className="space-y-2">
          <p>
            将同步 {totals.syncable} 个会话：WorkBuddy → DSH {totals.wbAhead} 个，DSH → WorkBuddy {totals.dshAhead} 个。
          </p>
          {totals.diverge + totals.missing + totals.unknown > 0 ? (
            <p>
              另有 {totals.diverge} 个分歧、{totals.missing + totals.unknown} 个异常将被跳过，不会自动覆盖任何一方。
            </p>
          ) : null}
          <p>
            需要先完全退出 DSH
            {totals.dshAhead > 0 ? "；有反向同步目标，WorkBuddy 也需先完全退出" : ""}
            。同步前会自动备份，可在备份目录中恢复。
          </p>
        </div>
      ),
      confirmLabel: "确认同步",
      onConfirm: () => {
        setConfirmSpec(null);
        void runLinkSync();
      },
    });
  }

  function requestRollback() {
    if (writeDisabled || !rollbackRun) return;
    const target = rollbackRun;
    setConfirmSpec({
      title: `回滚到 ${target}？`,
      description: "将恢复该次导入前的 workspace.json 与映射表、还原被追加的会话，并把新建会话目录移入备份目录的 removed/。DSH 需保持退出。",
      confirmLabel: "确认回滚",
      onConfirm: () => {
        setConfirmSpec(null);
        void runRollback(target);
      },
    });
  }

  const planMeta = plan?.totals;

  return (
    <div className="mx-auto w-full max-w-[1180px] min-w-0 px-6 py-8 sm:px-8 sm:py-9">
      <div className="flex min-w-0 flex-col">
        <header className="mb-6">
          <div className="flex min-w-0 flex-wrap items-start justify-between gap-4">
            <div className="min-w-0">
              <h1 className="text-[28px] font-semibold tracking-tight">DSH 导入</h1>
              <p className="mt-2 max-w-2xl text-sm leading-6 text-muted-foreground">
                集中管理把 WorkBuddy 工作区与会话导入 {activeTarget.title} 的全部操作：预览、执行导入、会话关联与双向同步、校验、去重、回滚与清除。
              </p>
            </div>
            <div className="flex max-w-full flex-wrap items-center justify-end gap-2">
              <Button variant="outline" size="sm" className="shrink-0" disabled={busyAny} onClick={() => void refreshAll()}>
                {busy === "refresh" ? <Loader2 className="animate-spin" /> : <RefreshCw />}
                刷新
              </Button>
              <Button variant="outline" size="sm" className="shrink-0" disabled={busyAny} onClick={() => void previewPlan()}>
                {busy === "plan" ? <Loader2 className="animate-spin" /> : <ListChecks />}
                {busy === "plan" ? "生成中…" : "预览计划"}
              </Button>
              <DemoAction>
                <Button
                  size="sm"
                  className="shrink-0 bg-brand text-brand-foreground hover:bg-brand/90"
                  disabled={writeDisabled || pending === 0}
                  title={dshRunning ? "请先完全退出 DSH" : pending === 0 ? "当前没有待导入的会话" : `执行导入（待处理 ${pending} 个）`}
                  onClick={requestSync}
                >
                  {busy === "sync" ? <Loader2 className="animate-spin" /> : <Download />}
                  {busy === "sync" ? "导入中…" : `执行导入${pending > 0 ? ` (${pending})` : ""}`}
                </Button>
              </DemoAction>
            </div>
          </div>
          <div className="mt-4 flex flex-wrap items-center gap-2" role="tablist" aria-label="导入目标">
            {IMPORT_TARGETS.map((target) => {
              const active = target.id === activeTarget.id;
              return (
                <span
                  key={target.id}
                  role="tab"
                  aria-selected={active}
                  className={
                    active
                      ? "inline-flex items-center gap-2 rounded-lg border border-brand bg-brand/5 px-3 py-1.5 text-xs font-medium text-foreground"
                      : "inline-flex items-center gap-2 rounded-lg border border-border px-3 py-1.5 text-xs text-muted-foreground"
                  }
                  title={target.description}
                >
                  {target.label}
                </span>
              );
            })}
            <span className="text-xs text-muted-foreground">{activeTarget.description}</span>
          </div>
        </header>

        {busy && busy !== "refresh" ? (
          <p role="status" aria-live="polite" className="mb-4 flex items-center gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin" aria-hidden="true" />
            {BUSY_LABELS[busy]}
          </p>
        ) : null}

        {loadError ? (
          <Alert variant="destructive" className="mb-4">
            <CircleAlert />
            <AlertTitle>读取 DSH 导入状态失败</AlertTitle>
            <AlertDescription>
              <p className="break-words">{loadError}</p>
              <Button variant="outline" size="sm" disabled={busyAny} onClick={() => void refreshAll()}>
                重试
              </Button>
            </AlertDescription>
          </Alert>
        ) : null}

        {syncError ? (
          <Alert variant="destructive" className="mb-4">
            <CircleAlert />
            <AlertTitle>执行导入失败</AlertTitle>
            <AlertDescription>
              <p className="break-words">{syncError}</p>
            </AlertDescription>
          </Alert>
        ) : null}

        {syncResult ? (
          <Alert variant={syncResult.failed.length > 0 ? "destructive" : "success"} className="mb-4">
            {syncResult.failed.length > 0 ? <CircleAlert /> : <CircleCheck />}
            <AlertTitle>{syncResult.failed.length > 0 ? "导入完成，但有失败项" : "导入完成"}</AlertTitle>
            <AlertDescription>
              <p>
                {summarizeSyncResult(syncResult)} · 备份运行 <span className="font-mono">{syncResult.runId}</span>
              </p>
              <p className="break-all font-mono text-[11px]">{syncResult.backupRoot}</p>
              {syncResult.warnings.length > 0 ? (
                <ul className="list-disc space-y-0.5 pl-4 text-xs">
                  {syncResult.warnings.slice(0, 5).map((warning) => (
                    <li key={warning}>{warning}</li>
                  ))}
                </ul>
              ) : null}
              {syncResult.failed.length > 0 ? (
                <ul className="list-disc space-y-0.5 pl-4 text-xs">
                  {syncResult.failed.slice(0, 8).map((item, index) => (
                    <li key={`${item.wbId ?? index}-${index}`}>
                      <span className="font-mono">{(item.wbId ?? "").slice(0, 8)}</span> {item.error}
                    </li>
                  ))}
                </ul>
              ) : null}
            </AlertDescription>
          </Alert>
        ) : null}

        {loading && !status ? (
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4" aria-label="正在加载 DSH 导入状态">
            {Array.from({ length: 4 }, (_, index) => (
              <Card key={index} className="gap-2 rounded-xl px-4 py-3.5 shadow-none">
                <Skeleton className="h-3 w-20" />
                <Skeleton className="h-7 w-16" />
                <Skeleton className="h-3 w-28" />
              </Card>
            ))}
          </div>
        ) : status ? (
          <>
            {dshRunning ? (
              <Alert variant="warning" className="mb-4">
                <TriangleAlert />
                <AlertTitle>DSH 正在运行</AlertTitle>
                <AlertDescription>
                  写入类操作（执行导入、去重清理、回滚、清除）需要先完全退出 DSH（含托盘与后台进程）。状态概览与预览仍可正常使用。
                </AlertDescription>
              </Alert>
            ) : null}
            <section aria-label="状态概览" className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
              <StatCard label="WorkBuddy 会话" value={String(status.wb.liveSessions)} hint={`非空正文 ${status.wb.jsonlFiles} 个文件`} />
              <StatCard
                label="DSH 工作区"
                value={String(status.dsh.workspaces.length)}
                hint={`登记会话 ${status.dsh.registeredSessions} · 盘上 ${status.dsh.diskSessions}`}
              />
              <StatCard label="导入映射" value={String(status.links.count)} hint={`最近更新 ${formatTime(status.links.updatedAt)}`} />
              <StatCard
                label="运行环境"
                value={dshRunning ? "DSH 运行中" : "DSH 未运行"}
                hint={status.dshExe ? "已检测到 DSH 可执行文件" : "未检测到 DSH 可执行文件"}
              />
            </section>
          </>
        ) : null}

        <section aria-labelledby="dsh-links-title" className="mt-8 min-w-0">
          <div className="mb-4 flex min-w-0 flex-wrap items-center justify-between gap-3">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <h2 id="dsh-links-title" className="text-base font-semibold tracking-tight">
                会话关联
              </h2>
              <Badge
                variant="secondary"
                className="h-6 min-w-6 rounded-full border-0 px-1.5 text-[11px] tabular-nums text-muted-foreground shadow-none"
                aria-label={`${linkTotals?.linked ?? 0} 个已关联会话`}
              >
                {linkTotals?.linked ?? 0}
              </Badge>
              {linkStatus ? (
                <span className="text-xs text-muted-foreground">
                  WorkBuddy ↔ DSH · 一致性校验于 {formatTime(linkStatus.generatedAt)}
                </span>
              ) : null}
            </div>
            <div className="flex max-w-full flex-wrap items-center justify-end gap-2">
              <Button variant="outline" size="sm" disabled={busyAny} onClick={() => void recheckLinks()}>
                {busy === "linksCheck" ? <Loader2 className="animate-spin" /> : <RefreshCw />}
                {busy === "linksCheck" ? "校验中…" : "校验状态"}
              </Button>
              <DemoAction>
                <Button variant="outline" size="sm" disabled={busyAny} onClick={() => void runLinkApply()}>
                  {busy === "linkApply" ? <Loader2 className="animate-spin" /> : <Link2 />}
                  {busy === "linkApply" ? "关联中…" : "建立关联"}
                </Button>
              </DemoAction>
              <DemoAction>
                <Button
                  size="sm"
                  className="shrink-0 bg-brand text-brand-foreground hover:bg-brand/90"
                  disabled={
                    busyAny ||
                    linkDshRunning ||
                    linkReverseBlocked ||
                    (linkTotals?.syncable ?? 0) === 0
                  }
                  title={
                    linkDshRunning
                      ? "请先完全退出 DSH"
                      : linkReverseBlocked
                        ? "请先完全退出 WorkBuddy（存在反向同步目标）"
                        : (linkTotals?.syncable ?? 0) === 0
                          ? (linkTotals?.wbAhead ?? 0) > 0
                            ? "WorkBuddy 的新内容还在生成中，完成后再同步"
                            : "没有需要同步的关联会话"
                          : `一键同步（待同步 ${linkTotals?.syncable ?? 0} 个）`
                  }
                  onClick={requestLinkSync}
                >
                  {busy === "linkSync" && !linkBusyId ? <Loader2 className="animate-spin" /> : <ArrowLeftRight />}
                  {busy === "linkSync" && !linkBusyId
                    ? "同步中…"
                    : `一键同步${(linkTotals?.syncable ?? 0) > 0 ? ` (${linkTotals?.syncable})` : ""}`}
                </Button>
              </DemoAction>
            </div>
          </div>

          {linkError ? (
            <Alert variant="destructive" className="mb-3">
              <CircleAlert />
              <AlertTitle>读取会话关联状态失败</AlertTitle>
              <AlertDescription>
                <p className="break-words">{linkError}</p>
                <Button variant="outline" size="sm" disabled={busyAny} onClick={() => void refreshLinkStatus()}>
                  重试
                </Button>
              </AlertDescription>
            </Alert>
          ) : null}

          {linkWbRunning && (linkTotals?.dshAhead ?? 0) > 0 ? (
            <Alert variant="warning" className="mb-3">
              <TriangleAlert />
              <AlertTitle>WorkBuddy 正在运行</AlertTitle>
              <AlertDescription>
                反向同步（DSH → WorkBuddy）需要先完全退出 WorkBuddy（含托盘与后台进程）；正向同步到 DSH 不受影响。
              </AlertDescription>
            </Alert>
          ) : null}

          {linkActionError ? (
            <Alert variant="destructive" className="mb-3">
              <CircleAlert />
              <AlertTitle>关联操作失败</AlertTitle>
              <AlertDescription>
                <p className="break-words">{linkActionError}</p>
              </AlertDescription>
            </Alert>
          ) : null}

          {linkSyncResult ? (
            <Alert variant={(linkSyncResult.failed ?? 0) > 0 ? "destructive" : "success"} className="mb-3">
              {(linkSyncResult.failed ?? 0) > 0 ? <CircleAlert /> : <CircleCheck />}
              <AlertTitle>
                {(linkSyncResult.failed ?? 0) > 0
                  ? "关联会话同步完成，但有失败项"
                  : (linkSyncResult.ok ?? 0) > 0
                    ? "关联会话同步完成"
                    : "关联会话同步"}
              </AlertTitle>
              <AlertDescription>
                <p>{summarizeLinkSync(linkSyncResult)}</p>
                {linkSyncResult.backupRoot ? (
                  <p className="break-all font-mono text-[11px]">{linkSyncResult.backupRoot}</p>
                ) : null}
                {(linkSyncResult.results?.length ?? 0) > 0 ? (
                  <ul className="list-disc space-y-0.5 pl-4 text-xs">
                    {(linkSyncResult.results ?? []).slice(0, 8).map((item, index) => (
                      <li key={`${item.wbId}-${index}`} className="break-words">
                        <span className="font-mono">{item.wbId.slice(0, 8)}</span>{" "}
                        {item.ok
                          ? `${item.action === "to-dsh" ? "同步到 DSH" : "反向同步到 WorkBuddy"} ${item.turns ?? 0} 轮`
                          : item.skipped
                            ? `跳过：${item.error || item.reason || "已跳过"}`
                            : `失败：${item.error || "未知错误"}`}
                      </li>
                    ))}
                    {(linkSyncResult.results?.length ?? 0) > 8 ? (
                      <li>… 其余 {(linkSyncResult.results?.length ?? 0) - 8} 项</li>
                    ) : null}
                  </ul>
                ) : null}
                {(linkSyncResult.warnings?.length ?? 0) > 0 ? (
                  <ul className="list-disc space-y-0.5 pl-4 text-xs">
                    {(linkSyncResult.warnings ?? []).slice(0, 5).map((warning, index) => (
                      <li key={`${index}-${warning}`} className="break-words">
                        {warning}
                      </li>
                    ))}
                  </ul>
                ) : null}
              </AlertDescription>
            </Alert>
          ) : null}

          {linkApplyResult ? (
            <Alert variant="success" className="mb-3">
              <CircleCheck />
              <AlertTitle>会话关联已更新</AlertTitle>
              <AlertDescription>
                <p>
                  新建关联 {linkApplyResult.totals.established} 个，修复基线 {linkApplyResult.totals.repaired} 个，跳过 {linkApplyResult.totals.skipped} 个。
                </p>
                {linkApplyResult.skipped.length > 0 ? (
                  <ul className="list-disc space-y-0.5 pl-4 text-xs">
                    {linkApplyResult.skipped.slice(0, 5).map((item) => (
                      <li key={`${item.wbId}-${item.dshId}`} className="break-words">
                        <span className="font-mono">{item.wbId.slice(0, 8)}</span> {item.reason}
                      </li>
                    ))}
                  </ul>
                ) : null}
              </AlertDescription>
            </Alert>
          ) : null}

          {!linkStatus && loading ? (
            <div className="grid gap-3 md:grid-cols-2" aria-label="正在加载会话关联状态">
              {Array.from({ length: 2 }, (_, index) => (
                <Card key={index} className="gap-3 rounded-xl px-4 py-3.5 shadow-none">
                  <Skeleton className="h-4 w-1/2" />
                  <Skeleton className="h-16 w-full" />
                  <Skeleton className="h-3 w-2/3" />
                </Card>
              ))}
            </div>
          ) : linkStatus ? (
            <>
              <Tabs
                value={linkFilter}
                onValueChange={(value) => setLinkFilter(value as DshLinkFilter)}
                className="mb-4 min-w-0 max-w-full gap-0"
              >
                <TabsList className="h-auto max-w-full flex-wrap justify-start gap-0.5" aria-label="按关联状态筛选">
                  {linkFilterOptions.map((option) => (
                    <TabsTrigger key={option.value} value={option.value} className="h-8 gap-1.5 px-2.5 hover:bg-background/60">
                      {option.label}
                      <span
                        className={`rounded-full px-1.5 text-[11px] tabular-nums ${
                          linkFilter === option.value ? "bg-muted" : "bg-background/70"
                        }`}
                      >
                        {option.count}
                      </span>
                    </TabsTrigger>
                  ))}
                </TabsList>
              </Tabs>
              {visibleLinks.length === 0 ? (
                <div className="flex min-h-40 flex-col items-center justify-center rounded-xl border border-dashed p-6 text-center">
                  <p className="max-w-lg text-sm text-muted-foreground">
                    {linkFilter === "all"
                      ? "还没有已关联的会话：将 WorkBuddy 会话导入 DSH 后会自动建立关联，也可点击「建立关联」补齐基线。"
                      : "当前筛选条件下没有匹配的会话"}
                  </p>
                  {linkFilter !== "all" ? (
                    <Button variant="outline" size="sm" className="mt-3" onClick={() => setLinkFilter("all")}>
                      查看全部
                    </Button>
                  ) : null}
                </div>
              ) : (
                <div className="grid min-w-0 gap-3 md:grid-cols-2">
                  {visibleLinks.map((item) => {
                    const reverse = item.direction === "to-wb";
                    const blocked = linkDshRunning || (reverse && linkWbRunning);
                    const hint = linkDshRunning
                      ? "请先完全退出 DSH"
                      : reverse && linkWbRunning
                        ? "请先完全退出 WorkBuddy"
                        : undefined;
                    return (
                      <LinkCard
                        key={item.wbId}
                        item={item}
                        busy={busy === "linkSync" && linkBusyId === item.wbId}
                        syncDisabled={busyAny || blocked}
                        syncHint={hint}
                        onSync={() => void runLinkSync(item.wbId)}
                      />
                    );
                  })}
                </div>
              )}
            </>
          ) : null}
        </section>

        <section aria-labelledby="dsh-plan-title" className="mt-8 min-w-0">
          <div className="mb-4 flex flex-wrap items-center gap-2">
            <h2 id="dsh-plan-title" className="text-base font-semibold tracking-tight">
              导入计划
            </h2>
            <Badge
              variant="secondary"
              className="h-6 min-w-6 rounded-full border-0 px-1.5 text-[11px] tabular-nums text-muted-foreground shadow-none"
              aria-label={`${plan?.totals.wbLive ?? 0} 个 WorkBuddy 会话`}
            >
              {plan?.totals.wbLive ?? 0}
            </Badge>
            {plan ? (
              <span className="text-xs text-muted-foreground">
                生成于 {formatTime(plan.generatedAt)} · 待处理 {pending} 个
              </span>
            ) : null}
          </div>

          {planError ? (
            <Alert variant="destructive" className="mb-3">
              <CircleAlert />
              <AlertTitle>生成导入计划失败</AlertTitle>
              <AlertDescription>
                <p className="break-words">{planError}</p>
                <Button variant="outline" size="sm" disabled={busyAny} onClick={() => void previewPlan()}>
                  重试
                </Button>
              </AlertDescription>
            </Alert>
          ) : null}

          {!plan && loading ? (
            <div className="grid gap-3 md:grid-cols-2" aria-label="正在加载导入计划">
              {Array.from({ length: 2 }, (_, index) => (
                <Card key={index} className="gap-3 rounded-xl px-4 py-3.5 shadow-none">
                  <Skeleton className="h-4 w-1/2" />
                  <Skeleton className="h-3 w-2/3" />
                  <Skeleton className="h-24 w-full" />
                </Card>
              ))}
            </div>
          ) : !plan ? (
            <div className="flex min-h-56 flex-col items-center justify-center rounded-xl border border-dashed p-6 text-center">
              <ListChecks className="size-7 text-muted-foreground" />
              <h3 className="mt-3 text-sm font-medium">还没有导入计划</h3>
              <p className="mt-2 text-sm text-muted-foreground">点击「预览计划」生成当前待导入清单。</p>
            </div>
          ) : (
            <>
              <div className="my-4 flex flex-wrap items-center justify-between gap-2">
                <Tabs value={planFilter} onValueChange={(value) => setPlanFilter(value as DshPlanFilter)} className="min-w-0 max-w-full gap-0">
                  <TabsList className="h-auto max-w-full flex-wrap justify-start gap-0.5" aria-label="按导入状态筛选">
                    {filterOptions.map((option) => (
                      <TabsTrigger key={option.value} value={option.value} className="h-8 gap-1.5 px-2.5 hover:bg-background/60">
                        {option.label}
                        <span
                          className={`rounded-full px-1.5 text-[11px] tabular-nums ${
                            planFilter === option.value ? "bg-muted" : "bg-background/70"
                          }`}
                        >
                          {option.count}
                        </span>
                      </TabsTrigger>
                    ))}
                  </TabsList>
                </Tabs>
                <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  <span>新增工作区 {planMeta?.newWorkspaces ?? 0}</span>
                  <span>复用工作区 {planMeta?.reusedWorkspaces ?? 0}</span>
                  <span>别名登记 {planMeta?.aliasLinked ?? 0}</span>
                </div>
              </div>
              {groups.length === 0 ? (
                <div className="flex min-h-40 flex-col items-center justify-center rounded-xl border border-dashed p-6 text-center">
                  <p className="text-sm text-muted-foreground">
                    {planFilter === "all" ? "没有可导入的会话" : "当前筛选条件下没有匹配的会话"}
                  </p>
                  {planFilter !== "all" ? (
                    <Button variant="outline" size="sm" className="mt-3" onClick={() => setPlanFilter("all")}>
                      查看全部
                    </Button>
                  ) : null}
                </div>
              ) : (
                <div className="grid min-w-0 gap-3 md:grid-cols-2">
                  {groups.map((group) => (
                    <PlanWorkspaceCard key={group.key} group={group} />
                  ))}
                </div>
              )}
            </>
          )}
        </section>

        <section aria-labelledby="dsh-ops-title" className="mt-8 min-w-0">
          <div className="mb-4 flex flex-wrap items-center gap-2">
            <h2 id="dsh-ops-title" className="text-base font-semibold tracking-tight">
              维护操作
            </h2>
            <span className="text-xs text-muted-foreground">校验与检测可随时执行；写入类操作需要先完全退出 DSH。</span>
          </div>
          <Card className="min-w-0 gap-0 divide-y divide-border/60 overflow-hidden rounded-xl py-0 shadow-none">
            <OperationRow
              icon={<ShieldCheck className="size-4 text-muted-foreground" aria-hidden="true" />}
              title="校验 DSH 存储"
              description="校验工作区不变量、会话日志（DSH 官方校验器）、附件引用与重复记录。"
              actions={
                <DemoAction>
                  <Button variant="outline" size="sm" disabled={busyAny} onClick={() => void runVerify()}>
                    {busy === "verify" ? <Loader2 className="animate-spin" /> : <ShieldCheck />}
                    {busy === "verify" ? "校验中…" : "校验"}
                  </Button>
                </DemoAction>
              }
            >
              {verifyError ? (
                <Alert variant="destructive">
                  <CircleAlert />
                  <AlertTitle>校验失败</AlertTitle>
                  <AlertDescription>
                    <p className="break-words">{verifyError}</p>
                  </AlertDescription>
                </Alert>
              ) : null}
              {verifyResult ? (
                <Alert variant={verifyResult.ok ? "success" : "destructive"}>
                  {verifyResult.ok ? <CircleCheck /> : <CircleAlert />}
                  <AlertTitle>{summarizeVerifyResult(verifyResult)}</AlertTitle>
                  <AlertDescription>
                    {verifyResult.errors.length > 0 ? (
                      <ul className="list-disc space-y-0.5 pl-4 text-xs">
                        {verifyResult.errors.slice(0, 8).map((item, index) => (
                          <li key={`${index}-${item}`} className="break-words">
                            {item}
                          </li>
                        ))}
                        {verifyResult.errors.length > 8 ? <li>… 其余 {verifyResult.errors.length - 8} 条错误</li> : null}
                      </ul>
                    ) : null}
                    {verifyResult.warnings.length > 0 ? (
                      <ul className="list-disc space-y-0.5 pl-4 text-xs">
                        {verifyResult.warnings.slice(0, 5).map((item, index) => (
                          <li key={`${index}-${item}`} className="break-words">
                            {item}
                          </li>
                        ))}
                      </ul>
                    ) : null}
                    {(verifyResult.duplicates?.length ?? 0) > 0 ? (
                      <p className="text-xs">发现 {verifyResult.duplicates?.length} 组重复会话，可执行「去重清理」。</p>
                    ) : null}
                  </AlertDescription>
                </Alert>
              ) : null}
            </OperationRow>

            <OperationRow
              icon={<Eraser className="size-4 text-muted-foreground" aria-hidden="true" />}
              title="去重清理"
              description="检测并清理 DSH 中同一对话的多条记录（按轮次指纹判定，保留内容最完整的一条；移入备份目录，可恢复）。"
              actions={
                <>
                  <DemoAction>
                    <Button variant="outline" size="sm" disabled={busyAny} onClick={() => void detectDuplicates()}>
                      {busy === "dedupe" ? <Loader2 className="animate-spin" /> : <Eraser />}
                      {busy === "dedupe" ? "检测中…" : "检测重复"}
                    </Button>
                  </DemoAction>
                  {dedupePreview && dedupePreview.totalRemove > 0 ? (
                    <DemoAction>
                      <Button
                        variant="destructive"
                        size="sm"
                        disabled={writeDisabled}
                        title={dshRunning ? "请先完全退出 DSH" : undefined}
                        onClick={requestDedupe}
                      >
                        {busy === "dedupeApply" ? <Loader2 className="animate-spin" /> : <Trash2 />}
                        {busy === "dedupeApply" ? "清理中…" : `清理 ${dedupePreview.totalRemove} 条`}
                      </Button>
                    </DemoAction>
                  ) : null}
                </>
              }
            >
              {dedupeError ? (
                <Alert variant="destructive">
                  <CircleAlert />
                  <AlertTitle>去重操作失败</AlertTitle>
                  <AlertDescription>
                    <p className="break-words">{dedupeError}</p>
                  </AlertDescription>
                </Alert>
              ) : null}
              {dedupePreview ? (
                dedupePreview.totalRemove === 0 ? (
                  <Alert variant="success">
                    <CircleCheck />
                    <AlertTitle>未发现重复记录</AlertTitle>
                  </Alert>
                ) : (
                  <div className="rounded-lg border border-border bg-muted/30 p-3 text-xs">
                    <p className="font-medium text-foreground">
                      发现 {dedupePreview.groups.length} 组重复，共 {dedupePreview.totalRemove} 条可清理
                    </p>
                    <ul className="mt-2 space-y-1 text-muted-foreground">
                      {dedupePreview.groups.slice(0, 5).map((group) => (
                        <li key={group.keep} className="break-all">
                          {group.cwd}：保留 <span className="font-mono">{group.keep.slice(0, 16)}…</span>（{group.keepTurns} 轮），移除 {group.remove.length} 条
                        </li>
                      ))}
                      {dedupePreview.groups.length > 5 ? <li>… 其余 {dedupePreview.groups.length - 5} 组省略</li> : null}
                    </ul>
                  </div>
                )
              ) : null}
              {dedupeResult ? (
                <Alert variant="success">
                  <CircleCheck />
                  <AlertTitle>重复记录清理完成</AlertTitle>
                  <AlertDescription>
                    <p>
                      移除 {dedupeResult.removedCount ?? 0} 条重复记录
                      {dedupeResult.runId ? (
                        <>
                          {" "}
                          · 备份运行 <span className="font-mono">{dedupeResult.runId}</span>
                        </>
                      ) : null}
                    </p>
                    {dedupeResult.backupRoot ? <p className="break-all font-mono text-[11px]">{dedupeResult.backupRoot}</p> : null}
                  </AlertDescription>
                </Alert>
              ) : null}
            </OperationRow>

            <OperationRow
              icon={<History className="size-4 text-muted-foreground" aria-hidden="true" />}
              title="回滚导入"
              description="按备份回滚某次导入：恢复 workspace.json 与映射表、还原被追加的会话，并把新建会话目录移入 removed/。"
              actions={
                <>
                  <Select value={rollbackRun} onValueChange={setRollbackRun} disabled={busyAny || runs.length === 0}>
                    <SelectTrigger size="sm" className="w-56 bg-background text-xs" aria-label="选择回滚备份">
                      <SelectValue placeholder={runs.length > 0 ? "选择备份运行" : "暂无备份记录"} />
                    </SelectTrigger>
                    <SelectContent>
                      {runs.map((run) => (
                        <SelectItem key={run.runId} value={run.runId} className="text-xs">
                          {run.runId} · 新建 {run.createdDirs} / 追加 {run.appended}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <DemoAction>
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={writeDisabled || !rollbackRun}
                      title={dshRunning ? "请先完全退出 DSH" : undefined}
                      onClick={requestRollback}
                    >
                      {busy === "rollback" ? <Loader2 className="animate-spin" /> : <RotateCcw />}
                      {busy === "rollback" ? "回滚中…" : "回滚"}
                    </Button>
                  </DemoAction>
                </>
              }
            >
              {runsError ? (
                <Alert variant="warning">
                  <TriangleAlert />
                  <AlertTitle>读取备份记录失败</AlertTitle>
                  <AlertDescription>
                    <p className="break-words">{runsError}</p>
                  </AlertDescription>
                </Alert>
              ) : null}
              {rollbackError ? (
                <Alert variant="destructive">
                  <CircleAlert />
                  <AlertTitle>回滚失败</AlertTitle>
                  <AlertDescription>
                    <p className="break-words">{rollbackError}</p>
                  </AlertDescription>
                </Alert>
              ) : null}
              {rollbackResult ? (
                <Alert variant="success">
                  <CircleCheck />
                  <AlertTitle>已回滚到 {rollbackResult.runId}</AlertTitle>
                  <AlertDescription>
                    <p>
                      恢复追加会话 {rollbackResult.restoredAppends} 个，移走新建会话 {rollbackResult.removedCreated} 个，workspace.json 已恢复。
                    </p>
                  </AlertDescription>
                </Alert>
              ) : null}
            </OperationRow>

            <OperationRow
              icon={<Trash2 className="size-4 text-muted-foreground" aria-hidden="true" />}
              title="清除已导入"
              description="移除本工具导入的全部会话、工作区与投影缓存，并清空映射表；全部移入备份目录而非物理删除，用于重新开始导入。"
              actions={
                <DemoAction>
                  <Button
                    variant="destructive"
                    size="sm"
                    disabled={writeDisabled}
                    title={dshRunning ? "请先完全退出 DSH" : undefined}
                    onClick={requestPurge}
                  >
                    {busy === "purge" ? <Loader2 className="animate-spin" /> : <Trash2 />}
                    {busy === "purge" ? "清除中…" : "清除已导入"}
                  </Button>
                </DemoAction>
              }
            >
              {purgeError ? (
                <Alert variant="destructive">
                  <CircleAlert />
                  <AlertTitle>清除导入内容失败</AlertTitle>
                  <AlertDescription>
                    <p className="break-words">{purgeError}</p>
                  </AlertDescription>
                </Alert>
              ) : null}
              {purgeResult ? (
                <Alert variant="success">
                  <CircleCheck />
                  <AlertTitle>已清除导入内容</AlertTitle>
                  <AlertDescription>
                    <p>
                      移除会话 {purgeResult.sessions.length} 个、投影缓存 {purgeResult.projcache.length} 个、工作区 {purgeResult.workspacesRemoved.length} 个。
                    </p>
                    <p className="break-all font-mono text-[11px]">{purgeResult.backupRoot}</p>
                  </AlertDescription>
                </Alert>
              ) : null}
            </OperationRow>
          </Card>
        </section>
      </div>

      <AlertDialog
        open={confirmSpec !== null}
        onOpenChange={(open) => {
          if (!open && !busyAny) setConfirmSpec(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{confirmSpec?.title}</AlertDialogTitle>
            <AlertDialogDescription>{confirmSpec?.description}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busyAny}>取消</AlertDialogCancel>
            <Button
              variant={confirmSpec?.destructive ? "destructive" : "default"}
              disabled={busyAny}
              onClick={() => confirmSpec?.onConfirm()}
            >
              {confirmSpec?.confirmLabel ?? "确认"}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
