# gitee-pr-bot

轮询多个 Gitee 仓库的 open PR，按显式配置运行 AI 评审（claude -p headless），结果分级处理：

- **评审通过** → 发飞书通知；AI 结论仅供参考，机器人不会自动批准 PR
- **测试门禁** → pass 的 PR 每轮查 gate 流水线（`gatePipelineFile`，如 `pr-gate.yml`）对该 head sha 的构建结论：SUCCESS 才 force 置「测试」检查项（CI 绿已核实，force 只用于对抗门禁不同步）；FAILED/CANCELED 不置并通知（每 sha 一次）；还在跑或无记录则等下轮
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
  → 新 PR / 新提交 → 取 diff →（显式同意后）claude -p 评审（结构化 JSON 结论）
  → pass   → 飞书通知（不自动批准，需人工审查）
  → pr-gate 对该 sha 构建为绿 → 置「测试通过」→ 飞书通知（机器人不执行合并）
  → issues → 评论暂存 state/pending/*.md → 飞书通知 + 给出 send 命令
  → 人工确认：编辑暂存文件（可选）→ node cli.mjs send <repo> <编号>
```

## 安装

1. `git clone` 本仓库到本机
2. `cp config.example.json config.json`，填：
   - `repos[]`：仓库与动作开关（`skipDrafts` / `gatePipelineFile` / `localPath`）
   - `review.allowExternalData`：默认为 `false`；仅在确认 PR 元数据和完整 diff 可以发送给 Claude 配置的评审提供方后，才显式设为 `true`
   - `notify.userId`：接收通知的飞书 open_id（`ou_` 开头）
   - `credentials.tokenFile`：Gitee 私人令牌文件路径（PAT 需能读 PR、写评论和设置测试门禁）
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

## 凭据与数据边界

- Gitee PAT 只从 `credentials.tokenFile` 或环境变量 `GITEE_BOT_TOKEN` 读取，不进仓库（`config.json` 已 gitignore）
- PAT 通过 HTTP `Authorization` 请求头发送，不放入 URL 查询参数
- 评审会将仓库名、PR 标题/描述、作者登录名、分支名和完整 diff 传给 `exec.claude` 配置的评审进程及其服务提供方。`review.allowExternalData` 默认关闭；设置为 `true` 前应确认数据处理与隐私要求。需要严格保密的仓库不要启用外部评审提供方
- AI 评审结论仅供参考，机器人不自动批准 PR；「测试」门禁仅在独立核实 CI 构建成功后设置，机器人从不执行合并
- 评审评论发出时自带标注：`AI 评审（经人工确认后发出）`

## 日志

`logs/bot.jsonl`，一行一事件：`ts / actor / action / subject / outcome / reason`。
