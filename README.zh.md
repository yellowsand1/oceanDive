# oceanDive

[![CI](https://github.com/yellowsand1/oceanDive/actions/workflows/ci.yml/badge.svg)](https://github.com/yellowsand1/oceanDive/actions/workflows/ci.yml)
[![Release](https://github.com/yellowsand1/oceanDive/actions/workflows/release.yml/badge.svg)](https://github.com/yellowsand1/oceanDive/actions/workflows/release.yml)

[English](README.md) | 中文

把 [Freefall](https://github.com/walidboulanouar/freefall)（语音 + 屏幕的 computer-use 代理）接入
[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（`dsh`）的插件：提供一个 Cordis 服务、12 个面向模型的工具和一个运行时 Skill。

插件默认自行启动内置的 **Freefall 运行时**：随插件附带的 Freefall 0.2.0 Python brain（及其本地截屏与输入后端）副本，并在私有本地控制通道上启动它。无需另外安装 Freefall 或运行 Freefall 应用；首次启动会在私有 Python 虚拟环境中安装随包固定的依赖。也可以把 `runtime.backend` 设为 `external`（或设置 `socketPath`），改用已有的 Freefall brain/应用，连接方式与 `freefall mcp` 使用的仅属主本地控制通道相同。Freefall 的纯逻辑（命令语法、绘制语法、即时命令、离线决策启发式、安全闸门、流式去重守卫）被移植为 TypeScript，因此有两个工具完全不需要运行时：

- **`oceandive_check`**：离线预览安全闸门对命令行给出的判定；
- **`oceandive_instant`**：匹配短语（“scroll down”“zoom in”“type hello”等）并规划出对应的命令行。

逆向分析与移植细节见 [docs/reverse-engineering.md](docs/reverse-engineering.md)。与 Freefall 应用相比仍缺哪些能力、优先级与补法见 [docs/gaps.md](docs/gaps.md)（Live 实时语音/视频、background 模式、无障碍元素 `#N`、指针通道、`open`/`copy`、覆盖层、原生决策后端、桌面 UI 等）。

## 提供的内容

一个 bundle 行（`id: oceandive`）会挂载 Cordis 服务 `ctx.oceandive`、12 个工具以及 1 个运行时 Skill。

| 工具 | 需要运行时？ | 作用 |
|---|---|---|
| `oceandive_observe` | 是 | 以 JPEG 图片附件形式返回最新的屏幕帧，并附带帧像素尺寸、seq、状态标签、输入模式和任务列表。只读。 |
| `oceandive_act` | 是 | 按顺序把 Freefall 命令行送入 brain 的安全闸门与当前输入模式执行，返回每行的结果字符串。 |
| `oceandive_instant` | 仅需帧尺寸时 | 用 Freefall 的即时命令语法匹配短语并规划命令行。只规划，不执行。 |
| `oceandive_check` | 否 | 用移植的安全闸门 + 离线启发式风险决策器检查命令行，逐行给出 allow / confirm / deny / skipped。 |
| `oceandive_decide` | 是 | 向 brain 配置的决策后端询问当前屏幕的类型化问题：`predicate`、`choice` 或 `score`。 |
| `oceandive_run_task` | 是 | 让 Freefall 的规划器执行自然语言任务（可选 `mode`、`provider`、`decider` 覆盖），立即返回任务。 |
| `oceandive_task_status` | 是 | 按数字 id 查询任务：标题、状态、备注、来源；可选 `wait_ms` 轮询直到完成或停止（最长 30 秒）。 |
| `oceandive_tasks` | 是 | 列出 brain 中的任务。 |
| `oceandive_history` | 内置运行时 | 开启 `runtime.logSessions` 时读取 `runtime.dir/runs/*.jsonl` 中最近的 Freefall 会话遥测事件（可选 `limit`、事件 `type`、`session` 过滤）。 |
| `oceandive_point` | 是 | 把一步简短的鼠标指令（如 `Click the "Apply" button`）交给 Freefall 可选的指针通道（Dexter）。 |
| `oceandive_stop` | 是 | 取消当前任务与待执行命令。 |
| `oceandive_set_mode` | 是 | 在空闲时切换模式：`dry-run`、`drive`（内置运行时需 `runtime.allowDrive: true`，或外部应用授权）、`guide`；`background` 需要 Freefall 应用客户端。 |

**运行时 Skill** `oceandive`（`source: 'runtime'`，可用 `skill: false` 关闭）教会模型工作循环（观察 → 选最小机制 → 检查风险行 → 执行或启动任务 → 验证）、完整命令语法、输入模式与安全规则。

插件不会绕过 Freefall 的安全闸门，也不会自行发送系统输入事件。内置运行时下，Freefall 的本地 `Session` 会规划、闸控并审计每一行，再由 Freefall 自己的截屏/输入后端操作本机；`drive` 模式需要显式设置 `runtime.allowDrive: true`，闸门需要确认的行会在有活动审批通道时转交 dsh 的用户审批（否则 fail-closed）。外部 brain 下，截屏与输入注入仍由 Freefall 客户端（应用）完成，所有工具遵守所连接应用的模式、确认与规则。

## 环境要求

- **DeepSeek Harness** `0.2.2-rc.1` 或更新（`engines.dsh: >=0.2.2-rc.1 <0.4.0-0`，peer 范围同时覆盖 0.3.0 的预发布版本）。见[兼容性与测试情况](#兼容性与测试情况)。
- **Node.js** `^22.19.0 || >=24.0.0`（与 dsh 自身一致）。
- 内置运行时（默认）下，在线工具需要 **Python 3.11+**。首次启动时插件会在 `runtime.dir` 下创建私有虚拟环境，并安装随包固定的依赖（`vendor/freefall/requirements-runtime.txt`，macOS 上包含 pyobjc 框架），因此首次启动需要一次网络访问。
- 仅当 `runtime.backend: external`（或设置了 `socketPath`）时需要 **外部 Freefall brain**：用 `freefall serve` 启动的 Freefall `0.2.x`（或 macOS 应用自带的 brain），在配置端口上可访问，并有 Freefall 客户端（应用）连接到它。Freefall 0.2.0 的源码以 MIT 许可附带在 `vendor/freefall/` 下，由插件启动。
- 从 Freefall 源码重新生成差分测试夹具（`pnpm run oracle`）也需要 Python 3.11。

离线工具（`oceandive_check`，以及传入 `width`/`height` 时的 `oceandive_instant`）不需要任何运行时或 Python。

## 安装

安装到 dsh profile（与任何 bundle 相同）：

```sh
# 从本地检出安装（本仓库）
dsh plugin --profile <name> add ./oceanDive

# 从 `pnpm pack` 生成的 tarball 安装（prepack 会构建 lib/）
dsh plugin --profile <name> add ./oceanDive-0.2.0.tgz

# 从 GitHub Release 的预构建 tarball 安装（安装时无需构建）
dsh plugin --profile <name> add https://github.com/yellowsand1/oceanDive/releases/download/v0.2.0/oceanDive-0.2.0.tgz

# 从 GitHub 安装（pnpm 通过 `prepare` 构建）
dsh plugin --profile <name> add github:yellowsand1/oceanDive
```

git 安装拿到的是源码，需要允许 pnpm 运行本包的 `prepare` 脚本（执行 `tsc`，需要包的 devDependency `typescript`）。pnpm ≥10 默认拒绝，按提示把包名加入 profile 的 `pnpm-workspace.yaml`：

```yaml
allowBuilds:
  oceanDive: true
```

检查层并启动：

```sh
dsh --profile <name> --dump-config   # 可见 "# == oceanDive" 与 oceandive 行
dsh --profile <name>
```

bundle patch 只有一行且不带配置，所有默认值来自 schema：

```yaml
- insert:
    - id: oceandive
      name: oceanDive
```

## 配置

在 profile 的 `cordis.patch.yml`（`$DSH_HOME/profiles/<name>/cordis.patch.yml`）中按行 id 覆盖。patch 会整体替换该行的 `config`，需要保留的键要一并写出：

```yaml
- id: oceandive
  config:
    port: 8765
    timeoutMs: 120000
    skill: true
    runtime:
      backend: bundled
      python: python3
      bootstrap: true
      allowDrive: false
      confirmations: true
    check:
      confirmations: true
      threshold: 0.6
      levels: 5
      platform: auto
      fastPath: true
      timeoutMs: 2500
```

| 键 | 默认值 | 含义 |
|---|---|---|
| `port` | `8765` | Freefall brain 端口（WebSocket 端点 `ws://127.0.0.1:<port>/v1/session` 及其控制通道）。整数 1–65535。 |
| `socketPath` | 未设置 | 用外部 brain 覆盖控制端点：POSIX 下为 unix socket 路径，Windows 下为 brain 的 endpoint JSON 文件。会强制 `runtime.backend: external`。 |
| `timeoutMs` | `120000` | 等待一次 brain 控制响应的毫秒数。 |
| `skill` | `true` | 是否注册 `oceandive` 运行时 Skill。工具始终注册。 |
| `runtime.backend` | `bundled` | `bundled` 由插件启动随包附带的 Freefall Python 运行时；`external` 使用已有的 Freefall brain（设置 `socketPath` 时强制为 external）。 |
| `runtime.python` | `python3` | 用于创建托管虚拟环境的 Python 3.11+ 解释器（`bootstrap` 为 false 时则是准备好的解释器）。 |
| `runtime.dir` | `$DSH_HOME/oceandive/runtime` 或 `~/.cache/oceanDive/runtime` | 托管目录：虚拟环境、运行时日志与控制端点。 |
| `runtime.bootstrap` | `true` | 首次启动时按 `vendor/freefall/requirements-runtime.txt` 创建/更新托管虚拟环境。 |
| `runtime.allowDrive` | `false` | 是否允许内置运行时的 Freefall `drive` 模式（真实鼠标与键盘输入）。 |
| `runtime.confirmations` | `true` | 内置运行时：为 `true` 时闸门需要询问的行通过私有本地确认通道转交 dsh 的 `ctx.approval`，只有 `allowed-once` 才放行；没有审批服务、活动 agent 上下文或授权时拒绝（`(not confirmed)`）；为 `false` 时按 Freefall 关闭确认的规则处理（quit/close 仍会询问，可批准或拒绝）。后台 `run_task` 在工具返回后保留自己的审批上下文：dsh 对该 agent 的轮次仍打开时后续确认仍可请求审批；轮次关闭、任务结束（done 或 stopped）或没有应答器时 fail-closed。 |
| `runtime.provider` | 未设置 | 可选的 `run_task` 规划器提供方覆盖，例如 `openrouter:google/gemini-3.1-flash-lite`、`deepseek:deepseek-flash`（需在运行时环境中提供 `DEEPSEEK_API_KEY`），或 `dsh:<model>`（需配合 `runtime.dshLlmProvider`）；Freefall 的环境变量与配置仍然生效。 |
| `runtime.decider` | 未设置 | 可选的 `decide` 与闸门决策后端覆盖，例如 `local` 或 `openai:gpt-6-luna`（没有对应 key 时回退到 `local`）。 |
| `runtime.dshLlmProvider` | 未设置 | 供 Freefall `dsh:<model>` 提供方 spec 使用的已注册 dsh `ctx.llm` 提供方路由（例如 `deepseek`），配合 `runtime.provider: dsh:<model>` 和/或 `runtime.decider: structured:dsh:<model>`。内置运行时随后调用仅回环的 OpenAI 兼容桥，把请求与屏幕图像（经 dsh 附件服务保存）转交 `ctx.llm`；仅内置运行时生效。 |
| `runtime.display` | 未设置（`0`） | 内置运行时采集显示器：`0` 表示鼠标所在显示器，或 1 起始的显示器序号（0–64）。 |
| `runtime.excludeBundleIds` | `[]` | 内置运行时：macOS ScreenCaptureKit 采集时要排除的 bundle id 列表。 |
| `runtime.fps` | 未设置（`4`） | 内置运行时采集帧率（0.1–30 帧/秒）。 |
| `runtime.maxEdge` | 未设置（`1280`） | 内置运行时采集帧的最长边像素（320–4096）。 |
| `runtime.jpegQuality` | 未设置（`70`） | 内置运行时采集帧的 JPEG 质量（1–100）。 |
| `runtime.captureBackend` | 未设置（`auto`） | 采集后端偏好：`auto`、`sck`（macOS ScreenCaptureKit）或 `mss`。仅内置运行时生效。 |
| `runtime.maxTurns` | 未设置 | 每个任务的最大规划轮次（`0` = Freefall 模式默认值，最大 100）。仅内置运行时生效。 |
| `runtime.maxSeconds` | 未设置（`120`） | 单个规划任务或批次最长运行秒数（1–3600）。仅内置运行时生效。 |
| `runtime.maxTokens` | 未设置（`600`） | 每轮规划器最大输出 token 数（64–8192）。仅内置运行时生效。 |
| `runtime.framesPerTurn` | 未设置（`1`） | 每轮发给规划器的帧数（1–8）。仅内置运行时生效。 |
| `runtime.riskThreshold` | 未设置（`0.6`） | 安全闸门开始询问的风险分（0–1）。仅内置运行时生效。 |
| `runtime.riskTimeoutMs` | 未设置（`2500`） | 安全闸门决策器超时毫秒数（100–60000）。仅内置运行时生效。 |
| `runtime.riskCheck` | `mutating` | 安全闸门风险检查模式：`mutating`（默认）或 `off`（跳过风险决策器，deny 规则仍生效）。仅内置运行时生效。 |
| `runtime.riskFastPath` | `true` | 普通具名文本输入框动作跳过风险决策器调用。仅内置运行时生效。 |
| `runtime.ringSize` | `8` | Freefall 帧环保留的帧数（1–64）。仅内置运行时生效。 |
| `runtime.changeThreshold` | `1.5` | 采集变化阈值：保留新帧所需的平均像素差（0–255）。仅内置运行时生效。 |
| `runtime.heartbeatS` | `2` | 即使画面未变也至少每隔这么多秒保留一帧（0.1–60）。仅内置运行时生效。 |
| `runtime.logSessions` | `false` | 在 `runtime.dir/runs` 下写 Freefall 会话遥测 JSONL（计时/事件；可能包含输入文本），可由 `oceandive_history` 读取。仅内置运行时生效。 |
| `check.confirmations` | `true` | 离线检查：风险动作是否需要确认。 |
| `check.threshold` | `0.6` | 离线检查：风险分（0–1）达到该值即询问。 |
| `check.levels` | `5` | 离线检查：风险等级数（2–10）。 |
| `check.platform` | `auto` | 离线检查：`auto` 跟随宿主（`win32` → Windows，其余按 macOS，与 Freefall brain 一致），也可强制 `macos` / `windows` / `linux`。 |
| `check.fastPath` | `true` | 离线检查：对普通的具名文本输入框动作跳过风险检查。 |
| `check.timeoutMs` | `2500` | 离线检查：单次检查的决策器预算（离线决策器即时返回，通常无关紧要）。 |

每次工具调用也可覆盖检查默认值：`oceandive_check` 接受 `platform`、`confirmations`、`threshold`、`levels`、`fastPath`；`oceandive_instant` 接受 `platform`（`auto` | `macos` | `windows` | `linux`）。

## 使用

默认的内置运行时无需任何启动步骤：插件会自行启动运行时，首次启动可能需要一点时间把固定的 Python 依赖安装进私有虚拟环境。若改用外部 Freefall brain（`runtime.backend: external` 或 `socketPath`），启动它并连接应用（默认端口 8765）：

```sh
freefall serve --provider openrouter:anthropic/claude-haiku-5.5 --decider openai:gpt-6-luna
```

之后让模型使用这些工具，或在其他插件中调用服务（`ctx.oceandive`）：

```ts
// 在注入 'oceandive' 的插件中：
const frame = await ctx.oceandive.observe()             // { seq, label, mode, width, height, tasks, image, imageNote }
const lines = await ctx.oceandive.act(['click 640 400']) // 运行时返回的结果字符串
const verdicts = await ctx.oceandive.check({ lines: ['type "send Bob the report"'] })
const instant = await ctx.oceandive.instant({ text: 'scroll down', width: frame.width, height: frame.height })
const task = await ctx.oceandive.runTask({ text: 'Find Jev in the browser' })
```

典型的模型流程：

1. `oceandive_observe` → 获得屏幕帧图片及其像素尺寸（`width`、`height`）。
2. 请求看起来像即时短语时，带 `width`/`height`（点击类还需要 `pointer_x`/`pointer_y`）调用 `oceandive_instant`；若 `matched` 为真，把返回的 `lines` 交给 `oceandive_act`。
3. 对风险行（发送、删除、支付、凭据）先跑 `oceandive_check` 预览判定；记住它只是离线启发式预览，`oceandive_act` 始终走 brain 的真实闸门。
4. 明确的命令行用 `oceandive_act`；需要规划器在新帧上完成的目标用 `oceandive_run_task`，再用 `oceandive_task_status` 和新的 `oceandive_observe` 跟进。
5. 用户要求或出错时用 `oceandive_stop`。

### 命令语法（`oceandive_act` 与 `oceandive_check`）

每行一条命令；坐标是最新观察帧的像素坐标。

```text
move X Y            click X Y [left|right|middle] [xN]     double X Y
drag X1 Y1 X2 Y2    scroll X Y DX DY                        type "text"
press KEY[+KEY]     hold KEY | release KEY                  wait MS
hold mouse [left|right|middle] | release mouse
inspect X Y W H     say "short reply"                       done "summary"
task add "..." | task activate ID | task done ID | note "..."
point "Click the \"Apply\" button"    （指针通道，配置后可用）
press #N            type #N "text"      focus #N             （无障碍元素 N）
open "Safari"       open "Downloads"    open "https://example.com"
open "mailto:hello@example.com?subject=Hi%20there"
point X Y ["label"] | point #N ["label"]                     （Guide 模式：只指示，不执行）
circle X Y R | arrow X1 Y1 X2 Y2 | highlight X Y W H | box ... | label ... | card ... | text ... | answer ... | clear
```

元素引用（`#N`）只在线可用：brain 会用应用在本回合交给规划器的无障碍元素表解析它。离线时 `oceandive_check` 会把这类行标为 skipped（附带解析器原因），`oceandive_instant` 不会产生这类行。

### 工具细节

- **`oceandive_observe`**（`include_image?: boolean`，默认 true）调用 brain 的 `observe`，解析 JPEG 的 SOF 头得到帧的像素尺寸，并通过 dsh 附件服务保存图片（`ctx.get('attachments')?.saveImage`）。渲染结果是紧凑的 JSON 摘要加图片块。附件服务缺失或保存失败时，仍返回帧元数据，`image` 为 `null`，`imageNote` 说明原因。附件归一化后的尺寸可能与帧的 `width`/`height` 不同；命令始终使用帧的像素坐标。
- **`oceandive_act`**（`lines: string[]`）在联系 brain 之前拒绝空列表、空行与行内换行，然后把整批行发给 brain 的 `act`。该操作与规划器回合一样经过安全闸门、模式检查与客户端确认；某行被拒绝或被打断时提前停止。
- **`oceandive_instant`**（`text`，可选 `app`、`width`、`height`、`pointer_x`、`pointer_y`、`platform`）运行移植的 `instant.match` 语法。匹配成功需要帧：传入来自 `oceandive_observe` 的 `width`/`height`，或两者都不传，让插件读取 brain 的最新帧（只调用 `observe`，图片丢弃）。同时给出 `pointer_x`/`pointer_y` 时滚动落在指针处，否则落在帧中心；点击类短语需要指针。“again”“a little more”等重复短语依赖 brain 的上次滚动状态，离线返回 `matched: false`；brain 在线时 `oceandive_run_task` 会自行执行即时命令。
- **`oceandive_check`**（`lines`，可选 `context`、`under`、`targets`、`held`、`platform`、`confirmations`、`threshold`、`levels`、`fastPath`）用离线 `LocalDecider` 新建一个移植的 `SafetyGate`，按顺序评估每一行（因此 `hold`/`release` 状态会跨行保留）。`targets` 是动作将落在其上的无障碍元素信息（`role`、`title`、`label`、`placeholder`、`help`、`id`、`subrole`、`dialog`、`ancestor`、`enabled`）；`under` 和 `context` 是真实闸门会用来提问的字符串。每条结果包含 `status`、`reason`、`risk`、`backend`、`fast`。它刻意只是预览：brain 可能使用不同的决策模型、更多 targets 以及应用侧确认。
- **`oceandive_decide`**（`questions: [{ name, kind, instructions, options?, levels? }]`，可选 `decider`）：`choice` 需要非空 `options`；`score` 的 `levels` 为 2–10；`predicate` 返回概率。只向 brain 发送各类问题文档化的字段。返回归一化的答案（`probability`、`choice`、`probabilities`、`score`、`latency_ms`、`backend`、`confidence`）。内置运行时下，`decider` 可为本次调用覆盖决策后端（例如 `local`，或配置了 `runtime.dshLlmProvider` 时的 `structured:dsh:<model>`）。
- **`oceandive_run_task`**（`text`，可选 `mode`、`provider`、`decider`）调用 brain 的 `run_task`；brain 能匹配例程或即时命令时直接执行，否则用模型规划。`drive` 需要 `runtime.allowDrive: true`（内置运行时）或应用内授权（外部 brain）。`provider`/`decider` 是 `vendor:model` 字符串，例如 `openrouter:anthropic/claude-haiku-5.5`、`fake:demo`、`local`，或 `dsh:<model>`（内置运行时且配置了 `runtime.dshLlmProvider`）。非即时任务需要配置规划器提供方（例如 `OPENROUTER_API_KEY`、`runtime.provider`，或 dsh `ctx.llm` 桥）。
- **`oceandive_task_status`**（`task_id`，可选 `wait_ms`）/ **`oceandive_tasks`**：返回归一化任务（`task_id`、`title`、`state`、`notes`、`origin`）；`wait_ms`（0–30000）轮询直到任务进入终态（`done` 或 `stopped`）或等待结束。
- **`oceandive_history`**（可选 `limit` 1–200 默认 50、`type` 事件类型过滤、`session` 会话 id 过滤）：在 `runtime.logSessions: true` 后读取内置运行时 `runs/*.jsonl` 的最近 Freefall 会话遥测；跳过畸形/截断行，只读取该运行目录（`session` 指定一个 `runs/<session>.jsonl` 文件）；外部 brain 返回清晰错误。
- **`oceandive_point`**（`instruction`）：经 `act` 发送一条 `point "..."` 行，`\` 与 `"` 的转义与 `freefall mcp` 的 `freefall_point` 完全一致。需要配置指针通道（例如 `FREEFALL_POINTER`），并且客户端只捕获一个目标应用。
- **`oceandive_stop`** 调用 brain 的 `stop`；**`oceandive_set_mode`**（`mode`）在空闲时调用 `set_mode`。内置运行时提供 `dry-run`、`drive`（仅当 `runtime.allowDrive: true`）与 `guide`；`background` 需要 Freefall 应用客户端。常见 brain 错误会附带提示（未知任务、drive 授权、模式不可用）。

## 安全与隐私

- 插件只通过本地控制通道与 Freefall 通信：内置运行时下，POSIX 为私有 `runtime.dir`（目录权限 `0700`）下的 unix socket，Windows 为回环 TCP 端口，使用 `runtime.dir/control.json` 中每次运行随机的 token；外部 brain 下仍是 `~/.freefall/` 下的端点。插件本身不发网络请求，也没有遥测。内置运行时首次 bootstrap 会用 pip 从 PyPI 下载固定的 Python wheel，Freefall 的规划器/决策器提供方会按你的配置发起请求。
- 屏幕帧只会经由 Freefall 自身、按 Freefall 的设置和你为它配置的模型提供方离开本机，或在配置 `runtime.dshLlmProvider` 时经由 dsh 的 `ctx.llm`（使用 dsh 自己的模型提供方与凭据，由 dsh 配置决定）。本插件会把观察到的帧交给 dsh 附件存储（附件服务存在时），让模型能把它作为工具结果图片看到。可选的 dsh LLM 桥只监听 `127.0.0.1`，使用每次启动随机的 bearer token，规划器请求在插件内部只走回环。
- 插件不会读取、保存或索要凭据。Freefall 的闸门与命令解析器会拒绝索要密码或验证码的覆盖层文本；密码框和安全输入框由 Freefall 处理，本插件从不读取它们。
- `oceandive_act` 与 `oceandive_point` 走 brain 的真实安全闸门、当前模式与确认（外部 brain 为应用侧确认）。内置运行时且 `runtime.confirmations: true` 时，闸门需要询问的行经私有本地确认通道发给 dsh 的 `ctx.approval`；只有显式 `allowed-once` 才放行，没有审批服务、活动 agent 轮次或授权时拒绝（`(not confirmed)`）。`runtime.confirmations: false` 时按 Freefall 关闭确认的规则处理（quit/close 仍询问，可批准或拒绝）。`oceandive_check` 只是本地启发式预览（离线 `LocalDecider`），不是授权：不要把 `oceandive_check` 的 `allow` 当作绕过 brain 拒绝或确认提示的许可。
- 某行被拒绝或未确认时，如实汇报并询问用户。内置运行时由 Freefall 自己的操作系统输入监控提供急停（连按两次 Esc 在下一个输入前停止当前运行），真实用户输入会打断当前运行；下一次调用自动复位。输入监控不可用时，真实 drive 运行时拒绝启动。后台 `run_task` 在工具调用返回后保留自己的审批上下文：该 agent 的 dsh 轮次仍打开时后续确认仍可请求审批；轮次关闭、任务结束（done 或 stopped）或没有应答器时 fail-closed。
- 工具失败时保留 brain 的原始错误文本（必要时附加上下文提示）。通过 `exec.signal` 取消会中止控制连接；超时的调用不会在插件里留下后台工作。

## 兼容性与测试情况

- **声明兼容**：`engines.dsh: >=0.2.2-rc.1 <0.4.0-0`；对 `@deepseek-ai/dsh-{tools,skill,llm,attachment,util-values}` 的 peer 范围覆盖 `>=0.2.2-rc.1 <0.3.0-0 || >=0.3.0-rc.1 <0.4.0-0`；`@deepseek-ai/cordis ^4.1.0`、`@deepseek-ai/schemastery ^3.19.0`。`dsh.compatibility` 列出 `0.2.2-rc.1` 与 `0.3.0-rc.2`。
- **本环境实际验证（dsh 0.2.2-rc.1，Node 24.14）**：分别从本地检出和 `pnpm pack` 生成的 tarball 用 `dsh plugin add` 把 bundle 装进临时 profile，`--dump-config` 中可见该层；启动 web profile 并挂载探针插件，确认 `ctx.oceandive`、12 个工具与 `oceandive` 运行时 Skill 均已注册；探针通过 dsh 真实工具执行器（参数校验、规范输出校验、内容渲染）分别对假控制服务器和插件内置运行时（静态帧 + 录制型输入后端、`runtime.allowDrive: true`、关闭确认）执行工具，覆盖录制到的指针/键盘事件、任务、真实 dsh `ctx.llm` 服务 + 假适配器（规划器提示与屏幕图像经回环桥）、per-call `structured:dsh` decider 覆盖，以及 `oceandive_history` 读取运行时遥测 JSONL。默认托管 venv 的 bootstrap 也在本机用真实 Python 3.11 跑通过一次（pip 安装到 `runtime.dir/venv`）。需要密钥的可选真实模型冒烟也已在本机用启动环境中的 DeepSeek key 跑通过一次（不打印密钥）：Freefall 直连 `structured:deepseek:deepseek-flash` + 规划器，以及完整真实 dsh web profile → 插件回环桥 → dsh `ctx.llm` 路由 `deepseek-official/deepseek-flash`；CI 因需要密钥不运行它们。
- **dsh 0.3.0-rc.2**：本插件用到的 API（`defineTool`、`ToolDefinition.output`、`SkillRegistration`、`AttachmentStore.saveImage`、Cordis `Service`/`Context`）已对照 0.3.0-rc.2 源码检查，但未实际启动该版本。
- **内置运行时**：Freefall 0.2.0 的 Python 源码附带在 `vendor/freefall/` 下，由 `python/oceandive_runtime.py` 启动。自动化测试使用静态帧截屏器与录制型输入后端，覆盖 observe、act（dry-run 与 drive 的规划、闸门与事件录制）、协议错误、陈旧端点、启动错误退出码、decide、即时 run_task、任务、模式、确认与 drive 授权、Esc 两次急停与用户输入打断（合成监控事件）、经 dsh approval 批准/拒绝的确认桥、无输入监控时拒绝真实 drive、采集参数透传，以及通过假 OpenAI 兼容桥的 `dsh:<model>` 规划器路由；supervisor 单元测试覆盖托管 venv 的 bootstrap 与失败、依赖戳失效重装、启动超时、并发启动、win32 回环 token 端点、确认桥 fail-closed 路径、dsh LLM 桥（`tests/llm-proxy.test.ts`）与审批路由。`pnpm test` 目前为 7 个文件 / 90 项测试，`scripts/runtime-smoke.mjs` 为 54 项检查。CI 在 Ubuntu、macOS 与 Windows 上运行运行时冒烟测试。macOS 上验证过内置运行时通过真实 ScreenCaptureKit 截屏；真实操作系统输入注入（Quartz/Win32）未由自动化测试触发（只录制事件）。
- **外部 brain**：通信协议取自 Freefall 0.2.0 的 `mcp/__init__.py`（`Bridge`）与 `server/session.py`（`Session.call`）；测试用说同一协议的假 unix socket 服务器与带 token 的回环服务器覆盖了 `{offline: true}`、`{error: ...}`、畸形响应、超时与中止。没有可用的真实 Freefall 应用。
- **Windows**：endpoint 文件 + token 路径与 TCP 传输已实现，并用假回环服务器做单元测试（在 macOS 上以 `platform: 'win32'` 运行）；随包附带的 Python 运行时冒烟测试与真实 dsh profile 内置运行时集成（含 `ctx.llm` 桥、structured decider、history）都在 CI 的真实 Windows runner 上通过；真实 Windows 主机上的 MSS 截屏与 Win32 输入注入仍未人工验收。

## 开发

```sh
pnpm install
pnpm run build          # tsc -> lib/
pnpm test               # build + vitest
pnpm run typecheck
pnpm run oracle         # 从 Freefall 的 Python 源码重新生成 tests/fixtures/oracle.json
pnpm run test:runtime   # 内置 Freefall 运行时冒烟测试（需要 Python 3.11+ 与 requirements-runtime.txt）
```

运行时冒烟测试使用静态帧与录制型输入后端，不会接触真实屏幕或发送系统输入事件。可这样准备解释器：

```sh
python3.11 -m venv .venv-runtime
.venv-runtime/bin/pip install -r vendor/freefall/requirements-runtime.txt
OCEANDIVE_PYTHON=.venv-runtime/bin/python pnpm run test:runtime
```

差分 oracle 可从 Freefall 检出重新生成：

```sh
git clone https://github.com/walidboulanouar/freefall refs/freefall   # 0.2.0；refs/ 已被 git 忽略
FREEFALL_SRC=refs/freefall/src pnpm run oracle   # 默认即 refs/freefall/src
```

`tests/fixtures/oracle.json` 包含 1,440 条由 Freefall 0.2.0 自身 Python 模块（`commands`、`draw`、`instant`、`decide.local`、`safety.gate`、`open_links`、`brain.stream_guard`）产生的用例；`tests/oracle.test.ts` 断言 TypeScript 移植对每一条都返回完全相同的结果。此外 `tests/plugin.test.ts` 用真实 Cordis 服务对接假控制服务器，校验每个工具的规范输出满足其声明的输出 schema；`tests/bridge.test.ts` 覆盖传输、协议错误、超时、中止与 Windows endpoint 流程。夹具使用 Python 3.11 生成；Python 3.12 把浮点 `sum()` 改成了补偿求和，会让 `LocalDecider` 的选择概率在最后一位上产生差异，因此 CI 的 oracle 任务固定使用 Python 3.11。

也可以对一次性 web profile 在本地运行 dsh 集成检查：

```sh
DSH_HOME=/tmp/dsh-it dsh --profile it --from-default-profile web --dump-config > /dev/null
DSH_HOME=/tmp/dsh-it dsh plugin --profile it add .
DSH_HOME=/tmp/dsh-it node scripts/dsh-integration.mjs it
```

该脚本会用指向假控制 socket 的 patch 启动 `dsh --profile it --no-open --port 0`，并挂载 `tests/dsh/probe.mjs`，通过 `ctx.tools.execute`（含真实附件服务）执行每个 `oceandive_*` 工具并断言结果。加 `--bundled` 则改为让插件启动内置运行时（静态帧 + 录制型输入后端）并挂载 `tests/dsh/probe-bundled.mjs`；再加 `--bootstrap` 从零走一遍托管 venv 的 bootstrap（此时 `OCEANDIVE_PYTHON` 只需指向 Python 3.11+ 解释器）：

```sh
OCEANDIVE_PYTHON=python3 DSH_HOME=/tmp/dsh-it node scripts/dsh-integration.mjs it --bundled --bootstrap
```

源码布局：

| 路径 | 作用 |
|---|---|
| `src/core/` | Freefall 纯逻辑的 TypeScript 移植：命令、绘制、按键、open 链接、平台、即时命令、决策契约、离线决策器、安全闸门、流式守卫。 |
| `src/protocol.ts` | 控制协议常量、负载类型与运行时校验器；控制端点路径函数。 |
| `src/bridge.ts` | `OceanDiveClient`：NDJSON 控制通道传输与八个操作的带类型封装。 |
| `src/jpeg.ts` | 读取 JPEG SOF 尺寸，用于帧尺寸。 |
| `src/config.ts` | Schemastery `Config` schema 与 `resolveConfig`。 |
| `src/operations.ts` | 离线 `runCheck`（安全闸门预览）与 `runInstant`（即时匹配 + 规划）。 |
| `src/tools.ts` | 12 个 `defineTool` 定义、schema 与渲染函数。 |
| `src/history.ts` | `oceandive_history` 使用的本地 Freefall 遥测 JSONL 读取器。 |
| `src/llm-proxy.ts` | Freefall `dsh:<model>` provider 到 dsh `ctx.llm` 的仅回环兼容桥。 |
| `src/skill.ts` | `oceandive` 运行时 Skill 内容。 |
| `src/service.ts` | `OceanDiveService`（`ctx.oceandive`）：注册、观察图片附件、宿主方法。 |
| `src/index.ts` | 默认导出服务及公共具名导出。 |
| `src/runtime.ts` | `BundledRuntime`：托管 venv 的 bootstrap、启动内置运行时、等待端点、停止运行时。 |
| `python/oceandive_runtime.py` | 本地 Freefall 运行时 shim：把 Freefall `Session` + 本地截屏/输入后端暴露为控制协议。 |
| `vendor/freefall/` | 随包附带的 Freefall 0.2.0 Python brain（MIT）、固定的 `requirements-runtime.txt` 与来源说明。 |
| `scripts/oracle.py` | 差分 oracle 生成器（运行原始 Python 模块）。 |
| `scripts/runtime-smoke.mjs` | 内置运行时冒烟测试（静态帧 + 录制输入）。 |
| `scripts/dsh-integration.mjs`、`tests/dsh/probe.mjs` | 真实 dsh 集成检查：用假 brain socket 启动 web profile 并执行全部工具。 |
| `scripts/real-llm-smoke.mjs` | 可选的真实 provider API 冒烟（structured decider + dry-run 规划器）。 |
| `scripts/dsh-real-llm-smoke.mjs`、`tests/dsh/probe-real-llm.mjs` | 隔离 `DSH_HOME` 中的真实 dsh `ctx.llm` provider 可选冒烟。 |

需要密钥的可选真实模型检查（没有凭据时跳过，CI 不运行；key 只从启动环境读取且不打印）：

```sh
# Freefall 直连 provider：structured decider + dry-run 规划器（静态帧）
OCEANDIVE_PYTHON=python3 DEEPSEEK_API_KEY=... node scripts/real-llm-smoke.mjs
# 隔离 dsh profile → 插件回环桥 → dsh ctx.llm → DeepSeek
OCEANDIVE_PYTHON=python3 DEEPSEEK_API_KEY=... node scripts/dsh-real-llm-smoke.mjs
```

## CI 与发布

`.github/workflows/ci.yml` 在推送到 `main`、pull request 以及手动触发时运行：

- **test** — 在 Node 22.19.0 与 Node 24.x 上执行 `pnpm install --frozen-lockfile`、`pnpm run typecheck` 与 `pnpm test`；
- **oracle** — 拉取固定提交的 Freefall 0.2.0，校验 `vendor/freefall/src/freefall` 与上游完全一致，再重新生成 `tests/fixtures/oracle.json`，若与已提交的夹具不一致则失败；
- **runtime** — 在 Ubuntu、macOS 与 Windows 上用 Python 3.11 安装 `vendor/freefall/requirements-runtime.txt`，并对内置运行时运行 `scripts/runtime-smoke.mjs`（静态帧截屏 + 录制输入）；
- **package** — 运行 `pnpm pack` 并核对 tarball 文件清单（含 `python/` 与 `vendor/freefall/` 源码、不得含 Python 字节码缓存），把 tarball 与本地检出分别安装到全新的 dsh 0.2.2-rc.1 profile 并校验合成配置中的 `# == oceanDive` 与 `id: oceandive` 行，再用探针插件与假 brain Unix socket 启动 web profile，通过真实的 `ctx.tools.execute` 执行全部 12 个工具（并检查图片附件与参数校验拒绝）；随后用插件内置的 Freefall Python 运行时（静态帧 + 录制型输入后端）重复一次，检查录制事件、即时任务、dsh `ctx.llm` 规划器桥、per-call structured decider 与 history，分别覆盖预装解释器与插件托管 venv 的 bootstrap 两条路径；
- **integration（macOS、Windows）** — 在 macOS 与 Windows 上重复真实 dsh profile 安装与内置运行时集成：执行全部 12 个工具、经假适配器的 dsh `ctx.llm` 规划器桥、per-call structured decider 覆盖与 `oceandive_history`；macOS 还运行假控制 socket 流程。

`.github/workflows/release.yml` 在推送 `v*` 标签时触发（也可在 **Actions → Release → Run workflow** 中指定已有标签手动运行）：校验标签与 `package.json` 版本一致，运行类型检查、测试与内置运行时冒烟测试，校验 tarball 含运行时文件且不含 Python 字节码缓存，再打包 `oceanDive-<version>.tgz` 及对应的 SHA-256 校验文件，并把两者附到 GitHub Release。由于 npm 不接受新建包使用大小写混合的包名 `oceanDive`，暂未自动化 npm 发布。`.github/dependabot.yml` 每周检查 GitHub Actions 与 pnpm 依赖更新。

## 限制

- `oceandive_instant` 离线时无法解析“again”/“a little more”，因为它不知道 brain 的上次滚动；这类请求请用 `oceandive_run_task` 或显式命令行。
- `oceandive_check` 无法解析 `#N` 元素引用（没有元素表），且只使用离线启发式决策器；把它的判定当作预览。
- 插件假定 Freefall brain 提供 Freefall 0.2.x 的控制操作（`observe`、`act`、`decide`、`run_task`、`task_status`、`tasks`、`stop`、`set_mode`）；其他版本会得到清晰的远程或协议错误。
- `oceandive_observe` 依赖 dsh 附件服务提供图片；没有附件服务时返回元数据与说明，而不是图片。
- 内置运行时提供 `dry-run`、`drive`（需 `runtime.allowDrive: true`，且只有 Freefall 的 OS 输入监控可用时才允许真实 drive；Linux 没有监控，因此拒绝真实 drive）与 `guide`（不执行动作的规划；没有可见绘制覆盖层）。`background` 模式、无障碍元素命令（`#N`）、指针通道（`oceandive_point`）、`open`/`copy` 行与覆盖层需要 Freefall 应用客户端（外部 brain）。`runtime.confirmations: true` 时闸门需要询问的行会转交 dsh 审批；后台 `run_task` 的确认在 dsh 仍有打开轮次时使用该任务保留的上下文，否则 fail-closed。
- `oceandive_history` 只读取开启 `runtime.logSessions: true` 后写入的内置运行时 `runs/` 目录日志，不是回放引擎，也不读取外部 brain 的日志。
- 非即时类型的 `run_task` 需要规划器模型。内置运行时下，可以让 Freefall 直接调用自己的提供方（例如 `runtime.provider: deepseek:deepseek-flash` + `DEEPSEEK_API_KEY`，或 `OPENROUTER_API_KEY`），也可以用 `runtime.provider: dsh:<model>` + `runtime.dshLlmProvider: <已注册的 dsh 路由>` 把规划器接入 dsh 的 `ctx.llm`。Freefall 的 `structured:dsh:<model>` 决策器也可以使用同一座桥（例如 `runtime.decider: structured:dsh:<model>`，需用户显式选择）；Freefall 原生的决策后端（`openai:...`、`jev` 等）仍独立，默认/离线 `local` 决策器仍是兜底。若 dsh 解析出的模型 `inputModalities` 不含 `image`，桥会在调用前返回清晰的 400。该桥需要 dsh 附件服务来承载屏幕图像。
- Freefall Live（realtime 语音/视频）尚未通过控制协议或本插件暴露。完整缺口与路线图见 [docs/gaps.md](docs/gaps.md)。

## 许可

MIT，见 [LICENSE](LICENSE)。`src/core/` 的纯逻辑移植与 `vendor/freefall/` 中附带的 Freefall Python 源码均源自 Freefall（https://github.com/walidboulanouar/freefall），Copyright (c) 2026 Freefall contributors，MIT License。
