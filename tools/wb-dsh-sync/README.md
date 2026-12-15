# wb-dsh-sync：把 WorkBuddy 的工作区与会话导入 DSH（DeepSeek Harness）

对标 wb-switch 的「会话关联 / 同步」，但目标端是 DSH（`DSH_HOME`，默认 `~/.dsh-home`，本机 `D:\dsh-home`）。

- **v2 语义**：首次为种子导入（`create`），之后重复运行为**增量追加**（`append`：WorkBuddy 后续新增的轮次追加到同一 DSH 会话；标题变化也会追加 `session/title`）。
- 只依赖 Node ≥ 22 内置模块（`node:zlib` 的 zstd、`node:sqlite`、`node:crypto`），无需安装依赖。
- 若本机装有 DSH，会自动用 **DSH 自己的 `validateSessionLog`**（`ELECTRON_RUN_AS_NODE=1` 加载 `app.asar` 内 `@deepseek-ai/dsh-session-store`）做写前校验与 `verify`。

## 用法

```bash
# 只读计划（先看要做什么）
node tools/wb-dsh-sync/cli.mjs plan

# 只读计划（JSON）
node tools/wb-dsh-sync/cli.mjs plan --json

# 真正写入（要求 DSH 完全退出）
node tools/wb-dsh-sync/cli.mjs sync --apply

# 只同步指定会话（id 或前缀，试点/补漏用）
node tools/wb-dsh-sync/cli.mjs sync --apply --only=49e1782b,2b4257f7

# 离线校验 DSH 存储（不变量 + 官方 validateSessionLog + 附件引用）
node tools/wb-dsh-sync/cli.mjs verify
node tools/wb-dsh-sync/cli.mjs verify --all

# 按备份回滚某次 sync
node tools/wb-dsh-sync/cli.mjs rollback --run=20261215-154903

# 现状概览
node tools/wb-dsh-sync/cli.mjs inspect
```

选项：`--wb-home=<dir>`（默认 `~/.workbuddy`）、`--dsh-home=<dir>`（默认 `$DSH_HOME` 或 `~/.dsh-home`）、
`--state-dir=<dir>`（默认 `~/.wb-switch/dsh_import`）、`--active-window=<分钟>`（默认 10）、
`--no-title-sync`、`--no-dedupe`、`--json`、`--all`。

## 映射约定

| WorkBuddy | DSH |
|---|---|
| 会话 id `<uuid>` | `session-<uuid>`（确定性 → 幂等，重复执行不产生新会话） |
| 会话 `cwd`（canonical = `realpath`） | `workspace.path`（canonical 同串）；空项目目录键 = DSH `projectKey(cwd)` |
| `projects/<dir>/<sid>.jsonl` | `sessions/<projectKey>/<sessionId>/session.v4.jsonl.zstd` |
| `sessions.custom_title > title > ai-title` | `session/title`（官方 `normalizeSessionTitle`，≤80 UTF-8 字节） |
| `message(user)` | `turn/start → step/start → user/message`（首轮先写空 `system/message`） |
| `reasoning` / `message(assistant)` | `assistant/message`（`reasoning` / `text` 块） |
| `function_call` + `function_call_result` | `assistant/message` 的 `tool-call` 块 + `tool/call` + `tool/result`（`sourceEventSeqs` 指向调用） |
| `image_blob_ref` / `input_image` | `image` 块（`attachmentId: sha256:<blob_id>`）；blob 复制到 `attachments/v1/objects/<2hex>/<sha256>` |
| 轮结束 | `step/end → turn/end {kind:'completed'}`（无回答的轮 `kind:'error'` + `WB_TURN_NO_REPLY`） |
| — | 每个会话日志末尾追加 `session/end-seed {}`（种子导入收尾） |

- **头**：`{type:'session', version:4, id, createdAt:首事件时间, cwd, isSeeded:false, delegationDepth:0, agentPreset:'unrestricted'}`
  （`isSeeded:false` + 末尾 `session/end-seed {}` 与 DSH 官方导入插件一致）。
- **zstd**：多帧拼接，首帧仅 header 行，其后每批（64 行）一帧，每帧 `ZSTD_c_checksumFlag=1`（与 DSH 写入端同参）。
- **活跃会话**：`status='working'` 或 10 分钟内修改过的会话先跳过（`active-working` / `active-recent`），空闲后下一轮 sync 自动导入。

## 跨账号同对话副本（去重 / 别名）

WorkBuddy 切换账号的「会话同步」会把同一对话复制到两个账号下（`sessionId` 不同、内容除易变字段外相同）。
`plan/sync` 默认按「同 cwd + 去除易变字段后的内容摘要」识别副本：只导入一份（更新时间最新者），
其余在 `links.json` 记为 `{aliasOf: <规范 wbId>, alias:true}`，不再单独建 DSH 会话（`dup-of-…` 跳过）。
需要原样全部导入时加 `--no-dedupe`。

## 增量（v2）规则

`links.json` 每个会话记录 `turns / lastSeq / lastTime / wbOffset / wbDigest / title`：

- 源前缀校验：`sha256(wb 文件[0..wbOffset))` 必须等于 `wbDigest`，否则 `source-rewritten`（跳过，不瞎写）。
- 目标端校验：DSH 日志最后事件必须仍是导入时写的 `session/end-seed` 且 `seq == lastSeq`；若 DSH 里已经有新事件 → `dsh-modified`（跳过，保留 DSH 端）。
- 增量切片必须从轮首开始（`orphanItems>0` → `source-mid-turn`）；源文件末尾未写完的行忽略（下轮再处理）。
- 通过后在文件尾部**追加新帧**（事件 seq 续接、time 非降、turn 续号，末尾再写一个 `session/end-seed`），写前把原文件复制到备份。

## 安全保证

1. **DSH 必须退出**：`sync --apply` / `rollback` 先查 `tasklist`，检测到 `DeepSeek Harness.exe` 直接拒绝。
2. **写前备份**：`<state-dir>/backups/<runId>/` 下保存 `workspace.json`、`links.json`、每个将被追加的会话原文件，以及 `backup-manifest.json`（含创建目录/追加目标/新附件清单，随时可回滚）。
3. **只新增/追加**：不覆盖已存在的会话目录（`id-exists-unlinked`/`dsh-file-missing` 等冲突一律跳过并报告）。
4. **写前校验**：`workspace.json` 四条不变量（`workspaceIds` 一一对应且无重复、path 唯一、`sessionIds` 全局唯一、引用文件存在）；每个会话事件经 DSH 官方 `validateSessionLog` 通过才写。
5. **原子写**：`workspace.json`/`links.json` 走 tmp + rename；新会话文件 tmp + rename。
6. **可回滚**：`rollback --run=<id>` 恢复 workspace.json/links.json、恢复追加文件、把新建会话目录移入 `removed/`（不物理删除）。

## 已知边界

- `cwd` 目录已不存在的 WB 会话（如旧的 `C:\Users\Recall\WorkBuddy\毕设`）跳过：DSH 工作区要求目录真实存在（`cwd-missing`）。
- 文件末尾正在写的半行不导入；活跃/最近改动的会话延迟到下一轮。
- DSH 侧已有新对话事件（在 DSH 里续聊过）后，本工具不再向该会话追加（`dsh-modified`）。
- 标题归一化/校验优先用官方实现（`worker-validate.mjs`），找不到 DSH 时退回本地等价实现。
