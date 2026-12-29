# gitee-pr-bot

轮询多个 Gitee 仓库的 open PR，自动跑一轮 AI 评审（claude -p headless），结果分级处理：

- **评审通过** → 以本人 Gitee 身份自动置「审查通过」（本人 PR 带 force，可配置），发飞书通知
- **测试门禁** → pass 的 PR 每轮查 gate 流水线（`gatePipelineFile`，如 `pr-gate.yml`）对该 head sha 的构建结论：SUCCESS 才 force 置「测试」检查项（CI 绿已核实，force 只用于对抗门禁不同步）；FAILED/CANCELED 不置并通知（每 sha 一次）；还在跑或无记录则等下轮。合并门禁三件套由此补齐审查+测试两项
- **发现问题** → 评论文本暂存本地 + 飞书通知；人工确认后才发评论（`send` 命令）
- **草稿 PR** → 只通知到达，跳过评审；转正式后自动评审
- PR 有新提交 → 暂存评论作废，自动重评；评审失败下一轮重试

触发方式为本地轮询（无需公网 webhook）；通知走 lark-cli（bot 身份发到本人飞书）。

## 取 diff 的兜底

Gitee 的 files 接口对个别文件会给不出补丁文本（`patch.diff` 为空，与令牌无关）。遇到“声明了变更却没有补丁”的文件时，机器人用自己名下的裸镜像（`state/repos/<owner>_<repo>.git`）拉 `refs/pull/<n>/head` 用 git 重算 diff；镜像首次从 `localPath` 指向的本地检出播种（不走网络），之后只增量拉取。两路都拿不到补丁时拒绝评审（不盲评），不会“没看到代码就 pass”。

## 流程

```
计划任务每 5 分钟 → node cli.mjs run（单轮，带锁防重入）
  → 拉 open PR 列表，对比 state/state.json 里的 head sha
  → 新 PR / 新提交 → 取 diff → claude -p 评审（结构化 JSON 结论）
  → pass   → 置「审查通过」（本人 PR 带 force）→ 飞书通知
  → pr-gate 对该 sha 构建为绿 → 置「测试通过」→ 飞书通知（机器人不执行合并）
  → issues → 评论暂存 state/pending/*.md → 飞书通知 + 给出 send 命令
  → 人工确认：编辑暂存文件（可选）→ node cli.mjs send <repo> <编号>
```

## 安装

1. `git clone` 本仓库到本机
2. `cp config.example.json config.json`，填：
   - `repos[]`：仓库与动作开关（`autoApprove` / `approveOwnPrs` / `skipDrafts` / `gatePipelineFile` / `localPath`）
   - `notify.userId`：接收通知的飞书 open_id（`ou_` 开头）
   - `credentials.tokenFile`：Gitee 私人令牌文件路径（PAT 需能读 PR、写评论、approve）
   - `exec.larkEntry`：lark-cli 的 `run.js` 绝对路径（Windows 下 PATH 里的是 sh 脚本，Node 直接 spawn 不了）
   - `exec.claude`：claude 可执行文件绝对路径（`.exe` 或入口 js）
3. 验证：`node cli.mjs run --dry-run`（只读，不发任何东西）

## 注册 Windows 计划任务（当前用户即可）

直接 `schtasks` 建的任务有两个坑：默认电池供电不启动，且每轮会闪一个控制台窗口。用 PowerShell 注册：

```powershell
$action  = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\conhost.exe" -Argument '--headless "C:\path\to\node.exe" C:\path\to\gitee-pr-bot\cli.mjs run'
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 5) -RepetitionDuration (New-TimeSpan -Days 3650)
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable $true -MultipleInstances IgnoreNew
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive
Register-ScheduledTask -TaskName "gitee-pr-bot" -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force
```

- `conhost.exe --headless`：node 是控制台程序，在登录会话里直接跑会每轮闪窗
- 保留默认的电池限制（电池上不轮询）；`StartWhenAvailable` 让电池/睡眠期间错过的触发点在插电后立即补跑一轮，恢复轮是全量对账，会自动处理暂停期间到达的 PR
- 保留 Interactive 登录：claude 与 lark-cli 的凭据依赖用户配置，换成后台登录类型会取不到
- node 升级后路径会变，需要重新注册

用 `watch` 常驻也行（`node cli.mjs watch`），但计划任务单轮模式更稳：进程崩了下一轮自动再来。单轮带锁（`state/lock.json`，`poll.lockTimeoutSec` 默认 1800s 视为死锁接管；锁用独占创建防并发抢占）防重入。按每个 PR 评审最长 600s（`review.timeoutSec`）估算，1800s 覆盖单轮约 3 个 PR；单轮 PR 更多时调大该值。

## 命令

```
node cli.mjs run                 # 跑一轮
node cli.mjs run --dry-run       # 只读演练：不 approve / 不写评论 / 不发通知
node cli.mjs watch               # 常驻循环
node cli.mjs send <owner/name> <PR编号>
                                 # 把暂存评论发出去（先核对 PR 仍 open 且 sha 未变）
node cli.mjs status              # 待发评论清单 + 完整状态
node cli.mjs review-diff <文件>  # 本地测试评审链路（diff 文件 → JSON 结论）
```

`send` 前可以编辑暂存文件（`state/pending/<owner>_<repo>-<编号>.md`），发出的是编辑后的内容。

## 凭据与边界

- Gitee PAT 只从 `credentials.tokenFile` 或环境变量 `GITEE_BOT_TOKEN` 读取，不进仓库（`config.json` 已 gitignore）
- 评审动作只读仓库（拉 diff）；写动作仅「审查通过」与「测试通过」两个门禁项及发评论，**机器人从不执行合并**
- 机器人使用本人身份：Gitee 上审查显示为本账号审查，属"授权 AI 代审"。本人 PR 同样自动置门禁（`approveOwnPrs` 默认开启；Gitee 不允许作者自审，本人 PR 的审查通过走 force，仅仓库管理员生效）
- 评审评论发出时自带标注：`AI 评审（经人工确认后发出）`

## 日志

`logs/bot.jsonl`，一行一事件：`ts / actor / action / subject / outcome / reason`。
