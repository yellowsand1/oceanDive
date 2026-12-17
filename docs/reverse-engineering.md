# Freefall 逆向分析与 oceanDive 插件移植说明

本文记录对 `yellowsand1/freefall`（Freefall 0.2.0，上游为 `walidboulanouar/freefall`，MIT）的逆向分析结论，以及
`oceanDive` 插件的设计、移植与验证方法。文末附英文摘要。

## TL;DR

- Freefall 由 **Python brain**（`src/freefall/`，96 个 `.py` 文件，约 2.4 万行）、**macOS Swift 客户端**（`app/`）和
  **Rust 客户端/协议 crate**（`clients/`，含 Windows/Linux 客户端与两个"Rust brain"纯逻辑 crate）组成。
- 客户端与 brain 之间是 **WebSocket 会话协议 v1**（`ws://127.0.0.1:8765/v1/session`，JSON envelope + 13 字节二进制媒体头）。
  这是"应用 → brain"的方向，插件**不**实现这一侧。
- brain 另开一个 **仅本机、仅属主可用的控制通道**（POSIX unix socket `~/.freefall/control-<port>.sock`；Windows 为回环
  TCP + `control-<port>.json` 里的随机 token），协议是一问一答的 NDJSON：`{op, ...args}` →
  `{value}` / `{error}` / `{offline: true}`。`freefall mcp`（MCP 服务器）就是这条通道的客户端；**本插件使用同一条通道**。
- 控制通道有 8 个操作：`observe`、`act`、`decide`、`run_task`、`task_status`、`tasks`、`stop`、`set_mode`。其中
  `act`/`decide`/`run_task`/`tasks`/`set_mode` 在 brain 内走完整的规划器/决策器/安全闸门/模式校验链路，插件无法绕过。
- Freefall 的**纯逻辑**可以脱离依赖直接运行（`PYTHONPATH=src python3`），因此被逐行移植到 TypeScript 做成了插件的
  离线能力（`oceandive_check`、`oceandive_instant`），并用 Freefall 自身的 Python 模块生成 1,440 条差分测试用例做等价性验证。
  Freefall 仓库自己也在 `clients/brain/{gate,lines}` 做了同样思路的 Rust 移植与 parity 测试，本插件延续了这一做法。
- Freefall 0.2.0 的 **Python brain 源码原样附带**在 `vendor/freefall/`（MIT），插件默认启动自己的本地运行时
  （`python/oceandive_runtime.py` + 托管 venv，`runtime.backend: bundled`），因此不需要另外安装 Freefall 或运行它的
  应用；`runtime.backend: external` 仍可连接已有的 brain/应用。运行时仍运行 Freefall 的代码与 Python 依赖。
- 插件是 dsh 的一个 bundle：一个 Cordis `Service`（`ctx.oceandive`）、12 个 `defineTool` 工具、一个运行时 Skill
  `oceandive`；插件本身不发网络请求、不保存凭据、不自行发送系统输入事件（内置运行时通过 Freefall 自己的闸门与后端）。

## 1. 仓库结构（Freefall 0.2.0）

```
src/freefall/             Python brain（__version__ = "0.2.0"）
  server/                 WebSocket 会话（session.py 1457 行）+ 控制通道（__init__.py）
  mcp/__init__.py         freefall mcp：Bridge（控制通道客户端）+ MCP 工具定义
  commands.py             命令行语法与解析（715 行）
  draw.py                 覆盖层绘制语法（box / circle / arrow / card / answer / pen ...）
  instant.py              即时命令：短语 → Intent → 命令行（420 行）
  decide/base.py          决策契约（Question / Answer / Decider / MalformedDecision）
  decide/local.py         离线启发式决策器 LocalDecider（259 行）
  safety/gate.py          安全闸门 SafetyGate（896 行）
  brain/stream_guard.py   流式文本去重/乱序/重启守卫（127 行）
  open_links.py           open 的 URL 规则；platforms.py 平台规则；act/keys.py 按键名与组合键
  capture/ audio/ live/ providers/ tasks/ point/ ...   其余运行期模块
app/                      macOS Swift 应用（截屏、语音、输入注入、绘制覆盖层、FixtureApp）
clients/                  Rust workspace：protocol、core、windows、linux、brain/{pycompat,gate,lines}
protocol/                 freefall-protocol.v1.json（JSON Schema 2020-12）+ README
tests/                    brain 测试（含协议一致性测试）
```

`clients/MONOREPO.md` 说明了各实现的职责：brain 负责规划，每个 OS 的客户端负责截屏、读无障碍树与注入输入，所有实现
共用 `protocol/` 里的同一份协议并由测试互相校验。`clients/brain/gate` 与 `clients/brain/lines` 是 brain 的 Rust 移植
（目前是纯规则与语法部分），以 Python 为参考实现跑 parity 测试。

## 2. 会话协议 v1（应用 ↔ brain，插件不直接使用）

- 端点：`ws://127.0.0.1:8765/v1/session`（`server/serve` 监听；`Hub.websocket` 对路径不是 `/v1/session` 的连接以 1008 关闭）。
- 文本帧：每条是一个 JSON envelope `{type, id, session, ts, data}`；`type` 为事件名，`data` 为该事件的负载。完整事件表
  与负载 schema 在 `protocol/freefall-protocol.v1.json`，未知字段会被拒绝（`additionalProperties: false`）。
- 二进制帧：13 字节头 `struct.Struct(">BdI")` = 1 字节 kind + 8 字节双精度时间戳 + 4 字节序号，后接负载。kind 2 为
  麦克风 PCM16 24 kHz，kind 3 为 agent 语音（`Session.emit_media`）；其它 kind 由客户端处理（`Session.media`）。
- 首条消息必须是 `session.create`（`type` + 对象 `data`，10 秒超时），否则关闭连接；`session.created` 回报
  `brain: "freefall/0.2"`、provider、decider、`voice_local` 等。
- 客户端规则（`protocol/README.md`）：dry-run 是默认模式；guide 模式下客户端自己拒绝一切输入类命令；`session.create.platform`
  决定 brain 为哪个键盘规划（非 macOS 用 ctrl 快捷键，`cmd` 映射到 Windows/Super 键）；私有模式下安全输入框及其子树
  从不读取；Esc 连按两次是急停（`computer.input.nack` scope `escape`）。

插件只作为"外部控制者"（与 `freefall mcp` 同级）接入，全部通过下一节的控制通道，避免重复实现客户端。

## 3. 本地控制通道（`freefall mcp` 与插件实际使用的接口）

实现：`src/freefall/server/__init__.py`（`Hub.control`、`socket_path`、`_start_windows_control`）与
`src/freefall/server/session.py`（`Session.call`）；客户端参考实现是 `src/freefall/mcp/__init__.py` 的 `Bridge`。

### 3.1 端点与鉴权

| 平台 | 位置 | 保护 |
|---|---|---|
| POSIX | `~/.freefall/control-<port>.sock`（`port` 默认 8765） | `~/.freefall` 必须为 0700 且属主是当前用户（否则 `PermissionError`）；socket 文件由 `asyncio.start_unix_server` 创建 |
| Windows | `~/.freefall/control-<port>.json`，内容 `{"port": <loopback 端口>, "token": "<64 hex>"}` | 只监听 `127.0.0.1`；每个请求必须带 `token`，服务端用 `hmac.compare_digest` 校验；文件临时写入后 `os.replace`，退出时删除 |

目录由 `socket_path()` 在启动时创建/收紧权限（如果目录是本人所有、组/其他可读但不可写，会被 chmod 0700；否则报错）。
POSIX 下不校验对端身份，但依赖目录权限保证只有属主能连；Windows 下 token 是一次性的（`secrets.token_hex(32)`）。

### 3.2 帧格式

一次连接一个请求：客户端写入一行 JSON `{op, ...args}\n`（Windows 额外带 `token`，服务端先 `pop` 再比较），服务端读取
一行（5 秒超时，`limit` 客户端侧 16 MiB / 服务端读取 `readline`），写回一行 JSON 后关闭连接：

- `{"value": <任意 JSON>}`：成功；
- `{"error": "<字符串>"}`：失败（未知操作、模式不可用、需要 drive 授权、未知任务、无效命令批等）；
- `{"offline": true}`：brain 在运行，但当前没有任何应用会话连接；
- 多于一个应用会话连接时返回 `{"error": "connect only one app for MCP control"}`；
- 任何未预期异常 → `{"error": "control request failed"}`（不泄露 traceback）。

`freefall mcp` 的 `Bridge.call(op, **args)` 先尝试控制通道（`FREEFALL_PORT` 环境变量，默认 8765；Windows 下读
endpoint 文件，`unauthorized` 视为旧 endpoint 并回退）；控制通道不可用或返回 `offline` 时，它在进程内自建
`Session(load_config())`（本地抓屏、仅 dry-run）。**本插件默认把这条本地路径做成独立运行时**：把 Freefall 0.2.0 的
Python brain 源码原样附带在 `vendor/freefall/`，由 `python/oceandive_runtime.py` 用 Freefall 本地 `Session` 启动并暴露
同一条 NDJSON 控制协议（`runtime.backend: bundled`，默认）；`external` 模式只连外部 brain，不实现进程内回退，只报告
带修复建议的 `OCEANDIVE_OFFLINE` 错误。

### 3.3 操作表（`Session.call`）

| op | 参数 | 返回值（`value`） | 备注 |
|---|---|---|---|
| `observe` | — | `{jpeg: base64, seq, label, mode, tasks}` | `label` 是 brain 状态字符串（如 `Listening`）；`tasks` 同 `tasks` 操作；无帧时 `error: "no screen frame"` |
| `act` | `lines: string[]` | `string[]`（`brain().raw(lines)` 的 `confirmed`） | brain 先 `parse_line` 校验整批（含元素表与帧尺寸），任一行非法则 `error: "invalid command batch"`；每行经过与规划器相同的模式检查、安全闸门、客户端确认；某行被 deny/打断则停止；返回每行的结果说明（含 `(skipped: ...)`、`(refused: ...)`、`(denied: ...)`、`(error: ...)` 等） |
| `decide` | `questions: [{name, kind, instructions, options?, levels?}]` | `Answer[]` 的 `asdict` | 用 brain 配置的决策器（`cfg.decider`，无 key 时退回 `local`）；把最近帧作为图片传给决策器 |
| `run_task` | `text, mode?, provider?, decider?` | 任务描述（`describe(t)`） | 以 `user=False` 启动（MCP/模型来源，origin 记为 `model`）；先尝试 routine 与即时命令，再交给规划器；`mode` 缺省用当前模式；`validate_mode` 要求客户端支持该模式，`drive` 还要求 `consent` |
| `task_status` | `id: number` | 任务描述 | 未知 id → `error: "unknown task"` |
| `tasks` | — | 任务描述数组 | 任务 `{task_id, title, state, notes, origin}`，`state` 为 `active`/`queued`/`done`，被 `stop` 过的显示 `stopped` |
| `stop` | — | `{stopped: true}` | 取消当前任务与待执行命令，之后需要新帧才能继续 |
| `set_mode` | `mode` | `{mode}` | 仅空闲时允许（先 `idle()`）；`validate_mode`：模式必须是会话支持的模式，`drive` 需要应用显式授权 |

`freefall mcp` 的 `freefall_point` 不是独立 op：MCP 工具把指令转义成一行 `point "..."`，调用 `act`（`lines=[...]`）。`freefall mcp` 的
`freefall_observe` 把 `jpeg` 从结果里 `pop` 出来，返回文本 JSON + MCP 图片内容；本插件对应地返回 JSON 摘要 + dsh 图片块
（先保存到 attachment 服务）。

## 4. 移植到 TypeScript 的纯逻辑

| Freefall 源文件 | 行数 | 插件文件 | 内容 |
|---|---:|---|---|
| `commands.py` | 715 | `src/core/commands.ts` | 命令行解析 `parse_line`、`LineParser` 流式解析（围栏代码块、prose 收集、`parse_all`）、`grid_to_frame`、`format_command`、`describe_command`、元素表与元素文本、`coordinate_space` / `model_space` |
| `draw.py` | 656 | `src/core/draw.ts` | 全部绘制动词（含 `el_*` 元素绘制）、选项（color/icon/width/speed/straight/keep/id）、`asks_for_secret`、`strip_links`、`tokenize`、`parse_draw`、`format_line`、`to_frame`、`is_legacy`、`text_of` |
| `safety/gate.py` | 896 | `src/core/gate.ts` | deny 文本规则（macOS 通用 + Windows 专用，含原子组模拟）、确认/关闭/发送/安全组合键、`ruleCheck`、`fastPath`（`fastAllow`/`fastField`）、`risk`、floor 规则、`assess`、`orderedVerdict`、`finalize`（held 状态、confirmations off、live 确认） |
| `instant.py` | 420 | `src/core/instant.ts` | 即时短语正则表（`SCROLL`、`PRESS`、`CLICK`、`TYPE`、`OPEN`、`REPEAT` 等）、浏览器限定短语、`match`、`plan`、`pointer_in_frame` |
| `decide/local.py` | 259 | `src/core/local-decider.ts` | `risky` / `imperative` / `risk_level` 及其多语言正则、不可见字符与 37 对西里尔/希腊形近字归一化、`LocalDecider.decide`（predicate/choice/score） |
| `decide/base.py` | 140 | `src/core/decide.ts` | `Question`/`Answer`/`Decider` 类型与 `MalformedDecision`、问题构造器 |
| `brain/stream_guard.py` | 127 | `src/core/stream-guard.ts` | `StreamGuard`：基于 `(text, offset, attempt)` 的去重、乱序等待、重启/分歧检测 |
| `open_links.py` | 53 | `src/core/open-links.ts` | `instant_link`、`link_error`、`urlsplit` 子集、端口/主机校验、UTF-8 `unquote` |
| `act/keys.py`、`platforms.py` | — | `src/core/keys.ts`、`src/core/platforms.ts` | 键名/别名/修饰键位、`parse_combo`；`resolve_platform`（`None` → 宿主 OS，`win32` → windows，否则 macOS） |

### 4.1 Python 与 JavaScript 语义差异的处理

- `round()`：Python 银行家舍入，JS `Math.round` 不是 → `pyRound`（ties to even）。用于网格坐标换算与 `plan` 的页滚动像素。
- `str.isprintable()`：JS 无对应物 → 按 Unicode 类别 `Cc/Cf/Cs/Co/Cn/Zl/Zp/Zs`（空格除外）判定 `isPrintable`。
- 正则边界与 `\w`/`\d`：Python 默认 Unicode 语义（`\w` 含字母数字下划线、`\d` 含全角数字等）→ 用 `(?<![\p{L}\p{N}_])` /
  `(?![\p{L}\p{N}_])` 并加 `u` 标志；`\d` 用 `[0-9]` 或显式 `\p{Nd}` 视原意而定。
- NFKC + casefold：JS `normalize('NFKC')` 后手写 `caseFold`（处理 `ß→ss`、`ς→σ` 等）用于形近字/不可见字符归一化。
- Python 占有量词（`\s*+`、`\s++`、`[^)]*+`、`` [^`]*+ ``）在 JS 中不存在 → 用 `(?=(?<n>...))\k<n>` 原子组模拟。
- `re.X`（verbose）模式：JS 无此标志 → 手工压缩为等价的单行模式，保留分组编号/命名组。
- 字符串长度为码点数：JS `.length` 是 UTF-16 码元 → `charLength`（`[...s].length`）用于长度上限校验。
- f-string 中的 `!r`：Python `repr()` 单引号优先、必要时双引号 → `pyRepr`；`ValueError` 消息中的元组表示 → `pyTuple`。
- `urllib.parse.urlsplit` 的宽松/异常行为：手写子集 `urlsplit`、`hostnameOf`、`portOf`（区分缺省端口 `None` 与显式 `:0`，
  未加方括号的多冒号 netloc 视为非法），`unquote` 按 UTF-8 替换错误解码。

这些差异在差分 oracle 中都有覆盖（例如错误消息文本、拒绝原因、risk 分数、边界坐标）。

## 5. 插件设计

### 5.1 分层

```
dsh (Cordis)
  └─ OceanDiveService (src/service.ts, ctx.oceandive)     注册工具 + Skill；观察帧 → attachment
       ├─ createOceanDiveTools (src/tools.ts)             12 个 defineTool：schema / render / execute
       ├─ runInstant / runCheck (src/operations.ts)      离线纯逻辑（移植的 core）
       ├─ OceanDiveClient (src/bridge.ts)                 控制通道 NDJSON 客户端 + 类型化封装
       │    └─ protocol.ts (校验器/常量)  errors.ts (OCEANDIVE_* 错误码)
       ├─ BundledRuntime (src/runtime.ts)                 托管 venv + Python shim 子进程
       ├─ ConfirmationBridge (src/confirm.ts)             私有确认端点 → dsh ctx.approval
       ├─ LlmProxy (src/llm-proxy.ts)                     回环 OpenAI 兼容桥 → dsh ctx.llm
       ├─ readRunHistory (src/history.ts)                 runs/*.jsonl 遥测读取
       ├─ jpeg.ts                                        JPEG SOF 尺寸解析（帧像素尺寸）
       ├─ config.ts                                      Schemastery Config + resolveConfig
       └─ skill.ts                                       运行时 Skill `oceandive`
```

- `OceanDiveService extends Service`：`static inject = ['tools', 'skills']`、`static Config = Config`；构造函数中解析配置、创建
  `OceanDiveClient`，用 `ctx.effect(() => ctx.tools.register(tool))` 注册 12 个工具，`config.skill` 为真时注册 Skill。卸载/
  热重载时 Cordis 运行 disposer，工具与 Skill 一并移除。
- 对外暴露的方法：`observe({includeImage, signal})`、`act(lines, signal)`、`instant(params)`、`check(params)`、
  `decide(questions, signal, decider?)`、`runTask(args, signal)`、`taskStatus(id, signal, waitMs?)`、`tasks(signal)`、
  `history(limit?)`、`point(instruction, signal)`、`stop(signal)`、`setMode(mode, signal)`。其他插件可
  `inject: ['oceandive']` 后直接调用。
- 工具统一用 `defineTool`：参数 schema（隐式开放对象；嵌套对象显式 `additionalProperties: false`）、`output.schema`（规范输出
  schema，执行器会校验）、`output.render`（文本或 文本+图片块）、`presentCall`（UI 卡片提示）。所有在线返回值都先经
  `protocol.ts` 的运行时校验（`parseObservation`/`parseTask`/`parseAnswers` 等），协议漂移时抛 `OceanDiveProtocolError` 而不是
  把脏数据交给 schema 校验报 `INVALID_TOOL_OUTPUT`。
- **observe 的图片**：brain 只给 base64 JPEG，没有宽高字段。插件解码 JPEG（`src/jpeg.ts` 扫描 marker，读第一个
  SOF0–SOF15 段，跳过 DHT C4/JPG C8/DAC CC），得到帧像素宽高；再把原始字节交给 `ctx.get('attachments')?.saveImage({data,
  mediaType: 'image/jpeg', name: 'oceandive-frame-<seq>.jpg'})`。规范输出里 `width`/`height` 永远是帧像素尺寸（命令坐标空间），
  `image` 是 attachment 引用（归一化后的宽高可能不同）。附件服务缺失或保存失败时返回 `image: null` 与 `imageNote`，帧元数据
  仍然可用。
- **错误语义**：`OceanDiveOfflineError`（`OCEANDIVE_OFFLINE`：socket 不存在/连接被拒 → 提示 `freefall serve` 或打开应用并检查
  `port`；返回 `{offline:true}` → 提示 brain 在但应用未连接；Windows `unauthorized` → 提示旧 endpoint 文件）、
  `OceanDiveRemoteError`（`OCEANDIVE_REMOTE`：保留原始 `error` 字符串并对 `unknown task`、`drive requires explicit app consent`、
  `mode unavailable on this client` 追加可操作提示）、`OceanDiveTimeoutError`、`OceanDiveProtocolError`、`OCEANDIVE_INSTANT`
  （`plan` 的 `InstantError`，如无指针时点击）、`OCEANDIVE_NO_FRAME`（即时命令匹配但既无 width/height 又无法从 brain 取帧）。
- **取消与超时**：`exec.signal` 透传到每次 `exchange`；连接、写入、读取都可被中止；单次请求有 `timeoutMs` 上限（默认 120 秒），
  连接阶段另有 5 秒上限；超时/中止时销毁 socket，不在后台遗留任务。
- **参数校验**：`defineTool` 自带的 JSON Schema 校验先拦截类型/枚举/整数错误；execute 内再做语义校验
  （`oceandive_act` 空列表/空行/内嵌换行、`oceandive_instant` width/height 与 pointer_x/pointer_y 成对、正数；`oceandive_check`
  threshold 0–1、levels 2–10；`oceandive_decide` choice 必须有非空 options、score 的 levels 2–10；`oceandive_run_task` 非空
  text/provider/decider），违规抛 `ToolArgsError`。`oceandive_decide` 只向 brain 发送各类问题文档化的字段（choice 的
  `options`、score 的 `levels`），与 `freefall mcp` 的 `Decision` 模型一致。`oceandive_decide` 的可选 `decider`
  仅内置运行时可用（外部 brain 报 `OCEANDIVE_REMOTE`），`oceandive_task_status` 的 `wait_ms`（0–30000）在服务层轮询等待任务结束。

### 5.2 工具与 `freefall mcp` 的对应关系

| 本插件工具 | Freefall MCP 工具 / brain op | 差异 |
|---|---|---|
| `oceandive_observe` | `freefall_observe` / `observe` | dsh 图片块 + attachment；解析 JPEG 得到帧宽高；`include_image:false` 可跳过图片；附件缺失/失败时降级为元数据 + `imageNote` |
| `oceandive_act` | `freefall_act` / `act` | 同样的行批；执行前做结构性校验；`exec.signal` 可取消 |
| `oceandive_decide` | `freefall_decide` / `decide` | 同样的 Question 形状（`levels` 2..10）；返回前归一化/校验 Answer；可选 per-call `decider`（内置运行时） |
| `oceandive_run_task` | `freefall_run_task` / `run_task` | 相同参数 `text/mode/provider/decider` |
| `oceandive_task_status` | `freefall_task_status` / `task_status` | 参数名 `task_id`（MCP 为 `id`），发送时映射为 `id`；可选 `wait_ms` 轮询等待完成 |
| `oceandive_tasks` | `freefall_tasks` / `tasks` | 归一化任务字段 |
| `oceandive_point` | `freefall_point` / `act` + `point "..."` | 相同的 `\`、`"` 转义规则 |
| `oceandive_stop` | `freefall_stop` / `stop` | 相同 |
| `oceandive_set_mode` | `freefall_set_mode` / `set_mode` | 相同；常见错误追加提示 |
| `oceandive_history` | —（新增，本地遥测） | 读取内置运行时 `runs/*.jsonl` 最近事件，可选 `type`/`session` 过滤；需要 `runtime.logSessions: true`；外部 brain 返回清晰错误 |
| `oceandive_instant` | —（新增，离线） | 移植 `instant.match`/`instant.plan`；帧尺寸取参数或 brain 最新 `observe`；只规划不执行 |
| `oceandive_check` | —（新增，离线） | 移植 `SafetyGate` + `LocalDecider`；逐行评估，跨行维护 hold/release 状态；返回逐行 verdict 与计数 |

### 5.3 运行时 Skill

`src/skill.ts` 注册 `name: 'oceandive'`、`source: 'runtime'` 的 Skill，内容涵盖：工具表、观察→选最小机制→检查风险→执行→验证→停止
的循环、完整命令语法与 `#N` 元素引用的在线/离线差异、四种模式、安全规则（不得绕过闸门/不得以任何形式索要凭据、Esc 两次急停）、
即时命令列表、`oceandive_decide` 的问题形状、离线行为与 `OCEANDIVE_OFFLINE` 的处理建议。

### 5.4 配置

`port`（8765）、`socketPath`（可选覆盖，强制 `runtime.backend: external`）、`timeoutMs`（120000）、`skill`（true）、
`runtime.{backend='bundled', python='python3', dir=默认目录, bootstrap=true, allowDrive=false, confirmations=true,
provider?, decider?, dshLlmProvider?, display?, excludeBundleIds=[], fps?, maxEdge?, jpegQuality?, captureBackend='auto',
maxTurns?, maxSeconds?, maxTokens?, framesPerTurn?, riskThreshold?, riskTimeoutMs?, logSessions=false}`、
`check.{confirmations=true, threshold=0.6, levels=5, platform='auto', fastPath=true, timeoutMs=2500}`。`resolveConfig` 在
schema 之外再做一次范围校验，供直接构造服务/测试使用。`check.platform: 'auto'` 与 `Freefall` 的 `platform=None` 一致：
由宿主 OS 决定（`win32` → windows，否则 macos）。`display`/`excludeBundleIds`/`fps`/`maxEdge`/`jpegQuality` 透传给内置
运行时 shim 的同名参数，再作为 `load_config` 覆盖项写入 `Freefall` 的 `Config` 字段（外部 brain 模式下这些配置不生效，
由外部 brain 自己的配置决定）。`runtime.confirmations: true` 表示闸门确认交给 dsh `ctx.approval`（无审批通道/上下文/
授权则拒绝），`false` 表示 Freefall 关闭确认的规则。`runtime.provider: 'dsh:<model>'` 必须同时给出
`runtime.dshLlmProvider: '<已注册的 dsh ctx.llm 路由>'`；仅配置 `dshLlmProvider` 也可启动 §5.5 的 `ctx.llm` 桥，供
`runtime.decider: 'structured:dsh:<model>'`、单次 `oceandive_decide` 的 `decider` 或单次 `run_task` 的 `dsh:`
provider 覆盖使用。`captureBackend`、`maxTurns`、`maxSeconds`、`maxTokens`、`framesPerTurn`、`riskThreshold`、
`riskTimeoutMs`、`riskCheck`、`riskFastPath`、`ringSize`、`changeThreshold`、`heartbeatS`、`logSessions` 透传为 shim
参数并作为 Freefall `load_config` 覆盖项；外部 brain 模式不读取这些
采集/规划参数（`logSessions` 仅内置运行时写 `runtime.dir/runs`）。

### 5.5 内置运行时（vendored Freefall Python brain）

- `vendor/freefall/src/freefall/` 是与 Freefall 0.2.0（commit `49a36d7b450b8f146618f6f240d7ba27dfef876b`）逐字节一致的
  Python 源码副本（排除 `__pycache__`），附 `LICENSE`、`UPSTREAM.md`、`pyproject.toml` 与固定的
  `requirements-runtime.txt`（httpx/pydantic/websockets/mss/pillow；macOS 另含 pyobjc 框架）。
- `python/oceandive_runtime.py` 是一个 shim：把仓库内 `vendor/freefall/src` 放进 `sys.path`，读取 Freefall 配置
  （`~/.config/freefall/config.toml`、`./freefall.toml`、`FREEFALL_*` 环境变量、可选的 `--provider`/`--decider`/
  `--display`/`--exclude-bundle-id`/`--fps`/`--max-edge`/`--jpeg-quality`/`--capture-backend`/`--max-turns`/
  `--max-seconds`/`--max-tokens`/`--frames-per-turn`/`--risk-threshold`/`--risk-timeout-ms`/`--risk-check`/
  `--risk-fast-path`/`--ring-size`/`--change-threshold`/`--heartbeat-s`/`--log-sessions`），用
  Freefall 的本地 `Session(cfg)`，监听与 `Hub.control` 相同的 NDJSON 协议（POSIX 私有 unix socket；Windows 回环 TCP
  + `control.json` 随机 token）。会话模式为 `dry-run`/`guide`/`drive`，`drive` 需要 shim 的 `--allow-drive`
  （对应 `runtime.allowDrive`），`confirmations` 对应 `runtime.confirmations`。`--capture-backend` 在非假帧模式下
  包装 `freefall.capture.backends.make_backend` 以强制使用指定后端；`--log-sessions` 设置 Freefall `log_sessions`
  并写入 `runtime.dir/runs`。
- shim 用几处最小补丁把本地 `Session` 接到真实后端与安全机制：
  - `WireSink` 在非 dry-run 且本地时把 `live` 置真并使用 Freefall 的 `make_input_backend(True)`（macOS Quartz /
    Windows Win32；测试用录制型后端），共享会话级 `KillSwitch`；
  - 接入 Freefall 自己的 `UserInputMonitor`（`freefall.act.interrupt`，OS listen-only tap/低级钩子）：Esc 两次触发
    `KillSwitch`，真实用户输入调用 `Brain.interrupt`；`Brain` 初始化时接上 `user_event_count` 与 `user_idle`；`act`/
    `decide`/`run_task` 开始前若急停已触发且空闲则复位。启动行打印 `input_monitor=on|unavailable`；当需要真实输入
    且输入监控不可用时拒绝启动（退出码 78）。Linux 上 Freefall 监控不可用，因此真实 drive 被拒绝。测试用
    `OCEANDIVE_RUNTIME_TEST_INPUT_EVENTS` 调度合成事件，不向系统发送真实输入；
  - 确认桥：`WireGate.ask` 通过 `OCEANDIVE_RUNTIME_CONFIRM_ENDPOINT` 连接插件的私有确认服务器（POSIX unix socket /
    Windows 回环 TCP + token），发送 `{line, reason, risk}` 并等待 `{approved}`；没有配置端点、超时、畸形回复或异常
    时返回 `false`（fail-closed）。插件侧由 `src/confirm.ts` 接收并调用 dsh `ctx.approval.request`，仅
    `allowed-once` 放行，且只在有活动工具调用上下文时可用；
  - `decide` 在无 key 时回退 `local`（与 `freefall mcp` 相同）；
  - `dsh` 规划器提供方：`install_dsh_provider()` 在 `freefall.providers` 注册 `dsh` vendor（`DshProvider` 继承
    `OpenAICompatibleProvider`，NORM1000 坐标网格，base URL 与 bearer token 来自 `OCEANDIVE_LLM_PROXY_URL/TOKEN`）。
    `cfg.key_envs['dsh'] = ['OCEANDIVE_LLM_PROXY_TOKEN']` 让 Freefall 的 `require_key` 接受桥的 token；没有桥环境变量
    时 `DshProvider` 抛出清晰的 `ProviderError`。
  - per-call decider：`call_with_reset` 在 `decide` op 中取出非空 `decider`，用 `contextvars.ContextVar` 包装
    `freefall.server.session.get_decider`，仅在该次调用期间覆盖 `cfg.decider`，随后复位（不影响并发/后续调用）；
  - 后台确认：shim 的确认 payload 带有 `source`（`act` 为直接命令批次；否则 `task`）以及后台任务的 `task_id`；
    插件按来源把 `act` 确认路由到唯一活动工具上下文、把 `task` 确认路由到该任务保留的审批上下文（去掉已结束
    工具调用的 signal），终态（`done`/`stopped`）或任务消失时清除，前后台并发不会互借上下文。
- **dsh `ctx.llm` 规划器桥**（`src/llm-proxy.ts`，仅在配置了 `runtime.dshLlmProvider` 时由服务启动）：仅绑定
  `127.0.0.1:0` 的 OpenAI Chat Completions 兼容服务器，每次启动随机 256-bit bearer token。它把 Freefall
  `OpenAICompatibleProvider` 发来的 `system`/`user`/`assistant` 消息转换为 dsh `GenerateOptions`（`provider` 为配置的
  dsh 路由、`model` 来自 `dsh:<model>` 后缀），流式 `StreamChunk` 转回 SSE `chat.completion.chunk`（含 usage 与
  finish）；`image_url` 中的 base64 data URL 先经 `ctx.get('attachments').saveImage` 变成 `ImageAttachmentRef`，再作为
  `ImageBlock` 放进手写的 `createUserMessage`；assistant 历史用 `createAssistantMessage` 保留。上游错误在未发送响应头
  前返回 HTTP 502 JSON，在已开始流式输出后发送 SSE `error` 事件；请求体上限 32 MiB、单图 8 MiB、最多 16 张图、
  `max_tokens` 1..8192。请求包含图像时桥会查询 `llm.resolveModelInfo(this.provider, model)`；若模型声明的
  `inputModalities` 不含 `image`，在调用上游前返回清晰的 400。服务在启动运行时前启动代理并用
  `BundledRuntime.setEnv()` 把 URL/token 注入子进程；停止时按
  运行时 → LLM 桥 → 确认桥的顺序释放。该桥向 Freefall 注册 `dsh:<model>` provider：规划器使用它；Freefall 的
`structured:dsh:<model>` decider（`freefall.decide.structured` 包装同一个 provider）也可使用它，其他原生 decider 不变。
- `BundledRuntime`（`src/runtime.ts`）负责管理生命周期：校验 Python ≥ 3.11，首次启动在 `runtime.dir/venv` 创建 venv
  并按 `requirements-runtime.txt` 的 sha256 戳安装/更新依赖，以 `python/oceandive_runtime.py --socket ...` 启动子进程，
  轮询端点就绪（30 秒超时，bootstrap 超时 10 分钟），日志写入 `runtime.dir/runtime.log`，服务释放时 `stop()`。
  `setEnv()` 允许服务在启动前注入本地桥端点环境变量（确认端点 + LLM 桥 URL/token）。启动参数还包含采集/规划
  配置（`--capture-backend`、`--max-turns`、`--max-seconds`、`--max-tokens`、`--frames-per-turn`、
  `--risk-threshold`、`--risk-timeout-ms`、`--log-sessions`），并始终把 `runs_dir` 覆盖为 `runtime.dir/runs`。
  服务还负责历史读取（`readRunHistory`）与后台审批上下文的保留/清理（终态 `done`/`stopped` 均清除）。
  测试可用 `OCEANDIVE_RUNTIME_FAKE_FRAME` 提供静态帧（假帧采集器会按 `max_edge` 缩放）、
  `OCEANDIVE_RUNTIME_RECORD_INPUT` 把输入事件写入文件、`OCEANDIVE_RUNTIME_TEST_INPUT_EVENTS` 合成监控事件、
  `OCEANDIVE_RUNTIME_DISABLE_INPUT_MONITOR` 关闭真实监控（仅在录制型/测试后端下可用于隔离宿主输入）。
- 上游真实截屏（macOS ScreenCaptureKit）已在本机通过内置运行时验证（116,042 字节 JPEG）；输入注入未在自动化中发送到系统，
  只用录制型后端校验了规划、闸门与事件内容（见 §6.2）。

## 6. 验证方法

### 6.1 差分 oracle（Python 参考实现 ↔ TypeScript 移植）

`scripts/oracle.py` 把 `refs/freefall/src`（可用 `FREEFALL_SRC` 覆盖）加入 `sys.path`，直接导入 Freefall 的 `commands`、`draw`、`instant`、`decide.base`、
`decide.local`、`safety.gate`、`open_links`、`brain.stream_guard`（这些模块不依赖 websockets 等运行期依赖），运行语料并写出
`tests/fixtures/oracle.json`。`tests/oracle.test.ts` 用 TypeScript 移植重放同一批输入并逐字段深比较。

当前夹具（Freefall 0.2.0 生成）：

| 分组 | 数量 | 覆盖内容 |
|---|---:|---|
| `parse` | 428 | 全部动词/别名/绘制/选项/引号/边界/元素表（含禁用元素、安全输入框、对话框）、无元素表时的拒绝原因、prose、非法输入（错误消息文本一致） |
| `stream` | 21 | `LineParser` 整段与分块流（代码围栏、未闭合引号、norm1000 网格换算） |
| `instant` | 618 | 全部即时短语 × app（Safari/Chrome/Firefox/Mail/none）与平台、重复窗口（again/a little more/another page）、`plan` 及无指针点击错误 |
| `plan` | 13 | 帧尺寸/指针/越界指针/页滚动 |
| `decider` | 58 | `risky`/`imperative`/`risk_level`（默认/3/10 级）与 `LocalDecider.decide` 的五类问题（排除 `latency_ms`） |
| `gate` | 95 | `assess`+`finalize`：deny 规则、确认/关闭/发送组合键、fast path（`press #2` / `type #2 "..."`）、floor、confirmations off、平台差异（Windows `del`/`format` 与关闭组合键）、hold 状态跨行、元素命令 |
| `links` | 48 | `instant_link` / `link_error`（mailto 字段、端口、userinfo、非 ASCII 域名、非法 scheme 等） |
| `format` | 142 | `format_command`、`describe_command`、`format_draw_line`、`draw.to_frame`、`is_legacy`、`text_of` |
| `guard` | 17 | `StreamGuard`：字符串直通、顺序/重复/重叠/乱序 delta、空洞、重启（相同/更长/分歧/行内）、旧 attempt、负偏移、同位置不同文本、超过 `MAX_PENDING`、plain 后再 delta |

测试过程中实际发现并修复的偏差：`linkError` 把"没有端口"误当成端口 0（`url.port is None` ≠ `0`）；`parseLine` 错误消息用
`JSON.stringify` 而非 Python `repr` 引号；`card`/`answer` 文本在 `asksForSecret` 检查之前就提前返回（Python 在两个分支之后
统一检查）；`COORDINATE_SPACES` 元组表示；以及 `bridge.normalizeQuestion` 需按 kind 只带 `options`/`levels`。

### 6.2 单元与集成测试

- `tests/plugin.test.ts`：真实 Cordis `new Context()` + `ctx.provide` 假 `tools`/`skills`/`attachments` 服务，`ctx.plugin(OceanDiveService,
  config)`；用假 unix socket 控制服务器（实现与 `Hub.control` 相同的 NDJSON 应答）跑通 12 个工具；每个工具的成功输出都用
  `validateJsonSchemaValue(tool.output.schema, value)` 校验；检查 render 的文本/图片块、附件保存参数与失败降级、参数校验、
  错误映射、卸载/重挂、`skill: false`、`defineTool` 的参数 schema 拦截。
- `tests/bridge.test.ts`：unix socket 与 Windows endpoint（`platform: 'win32'` + 回环 TCP 服务器校验 token）两条传输路径；离线、
  `{error}`、超时后恢复、预中止/在途中止、无响应关闭、非 JSON、形状错误、`unauthorized` 旧 endpoint、endpoint 缺失/畸形。
- `tests/oracle.test.ts`：上述 1,440 条差分用例。
- `tests/confirm.test.ts`（4 项）：`bundledConfirmEndpointPath` 的平台命名、unix 确认端点的批准/拒绝/畸形/缺失/非法输入、
  handler 抛错时 fail-closed、Windows 回环端点要求 token（错误 token 拒绝）。
- `tests/llm-proxy.test.ts`（5 项）：`LlmProxy` 把 `ctx.llm` 流式 chunk 转成 OpenAI SSE 并映射请求（system/user/assistant、
  max_tokens、temperature、usage、signal）、屏幕图像经假附件服务变为 `ImageBlock`、认证/输入/无附件/无 llm 的清晰错误、
  上游同步/流中错误映射、非视觉模型（`resolveModelInfo.inputModalities` 不含 `image`）在调用上游前返回 400；无真实网络。
- `tests/runtime.test.ts`（16 项）：假 Python 解释器测试 `BundledRuntime` 的 venv bootstrap 与依赖戳重装、pip/venv 失败、
  Python 版本不足、解释器缺失、启动超时、并发 `ensureStarted` 合并为一次启动、重启复用、默认安全参数（`--confirmations on`、
  无 `--allow-drive`）、`--allow-drive`/`--confirmations`/`--provider`/`--decider` 与采集/规划参数（含 `--capture-backend`、
  `--max-turns`、`--log-sessions` 等）透传、win32 回环 token 端点（`platform: 'win32'` + 假 TCP 服务器），以及
  `OceanDiveService` 在内置运行时模式下的工具调用、任务 `wait_ms` 等待、启动失败时离线工具仍可用且在线工具暴露
  `OCEANDIVE_RUNTIME` 错误，还有闸门确认经假 `approval` 服务路由/拒绝/不可用/抛错及无上下文 fail-closed、后台
  `run_task` 保留审批上下文（确认请求不带 signal）且 `stop` 后清理，以及 `runtime.provider: dsh:test-model` 时服务启动
  假 `ctx.llm` 桥、把 URL/token 注入子进程并经桥完成请求。
- `tests/unit.test.ts`（13 项）：配置范围/组合校验（含 `dsh:` 需要模型名与 provider、per-call 选项旁路）、
  `readRunHistory`（缺失目录返回 `enabled:false`、畸形/截断行跳过、limit 钳制 1..200、最多读取 20 个最新文件）。
- `scripts/runtime-smoke.mjs`：用真实 vendored 运行时（`python/oceandive_runtime.py` + `requirements-runtime.txt` 依赖）
  在静态帧 + 录制输入后端上跑 54 项检查：`observe` 元数据/JPEG、陈旧端点覆盖、`set_mode`、drive 下 `act` 的规划/闸门/
  录制事件、多行与 Unicode 输入、`decide`（local）、`run_task` 即时命令与 `tasks`/`task_status`/`stop`、模式校验、
  confirmations 开启时的拒绝（`(not confirmed)`）与无确认桥时的 fail-closed、未授权 `drive` 的拒绝、合成 Esc 两次急停与
  下一次调用复位、合成用户输入打断、确认桥批准/拒绝（真实 Python 客户端 ↔ 假确认服务器）、无输入监控时拒绝真实
  drive、采集/规划参数（`max-edge` 缩放后的 JPEG SOF 尺寸、`--max-turns`、`--capture-backend`、`--log-sessions` 写入
  `runs/*.jsonl` 等）生效、`dsh:<model>` 规划器经假 OpenAI SSE 服务器（校验 bearer token、model、任务文本与
  data URL 屏幕图像到达桥并启动任务）、`structured:dsh:<model>` 与 per-call `decider` 覆盖经同一座桥回答 predicate
  问题、app-only 的 live `open`/`copy` 返回 `needs the Freefall app client` 且 `#N` 被拒绝为 `invalid command batch`、
  缺失/未知 op 与畸形 JSON 的错误应答、
  坏帧/缺依赖/缺 `--socket` 的启动退出码，以及停止后清理控制端点。脚本在 POSIX 使用 unix socket，在 Windows 使用
  endpoint JSON + token 回环 TCP（CI 在 Ubuntu、macOS、Windows 上运行）；录制型场景关闭真实输入监控，避免宿主输入干扰测试。

### 6.3 真实 dsh 验证

用全局安装的 `dsh 0.2.2-rc.1`（Node 24.14）在临时 `DSH_HOME` 中：

1. `dsh plugin --profile ff add ./oceanDive` 成功安装为 `link:` 依赖并加入 `dsh.profile.bundles`；`--dump-config` 显示
   `# == oceanDive` 与 `- id: oceandive / name: oceanDive`。
2. 以 `web` 模板建 profile（`--from-default-profile web`），再次 `dsh plugin add`，启动 `dsh --profile ffw --no-open --port 0
   --host 127.0.0.1`：服务正常启动，无插件错误。
3. 通过 `--patch` 挂一个探针插件（`inject: ['tools','skills','oceandive']`；内置运行时探针再加 `llm`）：确认 `ctx.oceandive`
   可用、`ctx.tools.schemas()` 中有全部 12 个 `oceandive_*` 工具、`ctx.skills.get('oceandive')` 返回 `source=runtime` 的 `oceandive` Skill。
4. 探针同时启动假控制服务器，通过 `--patch` 覆盖 `oceandive` 行的 `socketPath`，调用真实 `ctx.tools.execute`（JSON 字符串参数
   → dsh 参数校验 → execute → 输出 schema 校验 → render）：12 个 `oceandive_*` 工具全部成功——`oceandive_observe` 在真实
   附件服务下保存 `oceandive-frame-3.jpg` 并返回 dsh 图片块，`oceandive_point` 按规则转义，`oceandive_decide` 返回归一化答案，
   任务与模式工具往返正常；非法枚举（`mode: "turbo"`）与缺少 choice options 的调用被 executor 以 `invalid arguments` 拒绝。
5. `pnpm pack` 生成 `oceanDive-<version>.tgz`（含 `lib/` 编译产物、`src/`、`python/`、`vendor/freefall/`、docs 与 patch），
   再以 tarball 安装到另一个 web 模板 profile（`dsh plugin add ./oceanDive-0.2.0.tgz`），`--dump-config` 与同样的探针
   执行结果一致，证明发布包路径可用。
6. 再用 `node scripts/dsh-integration.mjs <profile> --bundled` 启动 web profile，让插件自行启动内置 Freefall 运行时
   （静态帧 + 录制型输入后端，`runtime.allowDrive: true`、`confirmations: false`、`provider: dsh:fake-planner`、
   `dshLlmProvider: oceandive-fake`、`logSessions: true`、`bootstrap: false`），通过真实 `ctx.tools.execute` 跑通全部
   12 个工具：dry-run 模拟、drive 下的 click/type 录制事件、local decide、即时 `run_task`（`scroll down`）、
   非即时 `run_task` 经真实 dsh `ctx.llm` 服务 + 假 `LlmAdapter`（探针注册 provider `oceandive-fake`，声明
   text+image 输入）验证规划器系统/用户提示、任务文本与屏幕图像穿过回环桥、`task_status` 等待完成、per-call
   `decider: structured:dsh:fake-planner` 返回概率、`stop` 与 `oceandive_history` 读到遥测 JSONL。另用
   `--bundled --bootstrap`（`bootstrap: true`，本机真实 Python 3.11，约 9.6 秒完成 venv 创建与 pip 安装）验证了默认
   托管 venv 路径。本地 `DSH_HOME=/tmp/dsh-it-od` 已分别跑通假 socket 与 bundled 两条探针。
7. CI（`.github/workflows/ci.yml`）运行上述全部检查：test（Node 22.19/24）、oracle（额外 `diff -r` 校验 vendored 源码与
   固定上游提交一致）、runtime（Ubuntu/macOS/Windows 的运行时冒烟）、package（tarball 清单 + 假 socket dsh 集成 +
   内置运行时 dsh 集成，含 `--bootstrap` 再跑一遍）、integration（macOS 与 Windows：真实 dsh profile 安装、假 socket
   流程（macOS）与 bundled 集成（含 `ctx.llm` 假适配器、structured decider、history；Windows 用 `dsh.cmd`））。
   Release 工作流在发布前运行运行时冒烟并核对 tarball 含 `python/`、`vendor/freefall/`、`lib/runtime.js`、
   `lib/confirm.js`、`lib/llm-proxy.js`、`lib/history.js` 与 `docs/gaps.md` 且不含 `__pycache__`/`.pyc`。
8. 可选的真实模型冒烟（不在 CI 中运行，无密钥时跳过）：`scripts/real-llm-smoke.mjs` 用启动环境的
   `DEEPSEEK_API_KEY` 验证 Freefall 直连 `structured:deepseek:deepseek-flash` 与 dry-run 规划器；
   `scripts/dsh-real-llm-smoke.mjs` 创建临时隔离 `DSH_HOME`，把插件装进 web profile，通过真实 dsh `ctx.llm`
   路由 `deepseek-official/deepseek-flash` 完成 per-call structured decider 与规划器任务，并验证 `oceandive_history`
   的 `type` 过滤。两者均已在本机手动跑通（不打印密钥、不读写 `~/.dsh`）。

限制：外部 brain 侧没有可用的真实 Freefall 应用，协议实现按 Freefall 0.2.0 的 `Bridge`/`Session.call` 1:1 复刻，
并由假服务器测试覆盖。内置运行时在 macOS 上验证过真实 ScreenCaptureKit 截屏；自动化只使用静态帧与录制型输入后端，
没有向系统发送真实鼠标键盘事件（Quartz/Win32 注入路径未在自动化中触发）。CI 新增 macOS/Windows 的真实 dsh profile
integration job（Windows 使用 `dsh.cmd` 与 shell 参数转义），但真实 Windows 上的 MSS 捕获与输入注入仍未人工验收。
应用客户端专属能力（background、`#N`、pointer、open/copy、guide 覆盖层、私有捕获）在内置运行时明确报错，已有测试
锁定这些失败；真实 LLM API 调用仍需要密钥与显式 opt-in。dsh 0.3.0-rc.2 只做了源码级 API 对照，未启动。

## 7. 安全性评估

- 控制通道仅本机：内置运行时下 POSIX 是私有 `runtime.dir`（0700）里的 unix socket，Windows 是回环绑定 + 每次运行
  随机 token（`runtime.dir/control.json`）；外部模式仍是 `~/.freefall` 的端点（目录 0700，属主校验）。插件本身不监听
  端口、不发起外网请求、无遥测；内置运行时首次 bootstrap 用 pip 从 PyPI 下载固定 wheel，Freefall 的模型提供方按配置访问网络。
- 插件把 brain 返回的 JPEG 交给 dsh 附件服务保存（仅在 `oceandive_observe` 且附件服务可用时）；除 `runtime.dir` 下托管的
  venv/日志/端点外不写其他文件，不读写配置/凭据。
- 所有输入类动作经 Freefall 规划器/闸门；`run_task` 以 `user=False` 来源启动（与 MCP 相同），不会被应用误当成用户任务记忆。
  内置运行时的 `drive` 必须显式 `runtime.allowDrive: true`；真实 drive 在 Freefall 输入监控不可用时拒绝启动。急停（Esc 两次）
  与用户输入打断来自 Freefall 自己的 OS listen-only 监控，下一次 `act`/`decide`/`run_task` 前复位。闸门确认经私有端点
  （POSIX 0700 目录内 unix socket；Windows 回环 token）送到插件并转交 dsh `ctx.approval`，仅 `allowed-once` 放行；
  没有审批通道、活动上下文、拒绝/取消/超时/异常时一律 fail-closed。后台 `run_task` 返回时保留捕获的审批上下文
  （去掉已结束工具调用的 signal），任务完成/停止/查询结束时清除；只有 dsh 仍有打开轮次/应答器时后续确认才可能获批，
  否则 fail-closed。配置了 `runtime.dshLlmProvider` 时，规划器屏幕帧会经 dsh 附件服务送入插件内的仅回环 LLM 桥并交给
  dsh `ctx.llm`（由 dsh 配置的模型提供方处理）；桥使用每次启动随机 token，不接受非回环连接，不记录请求内容；模型
  `inputModalities` 不含 `image` 时在调用上游前返回 400。`runtime.logSessions: true` 会把 Freefall 会话遥测（可能含
  输入文本）写到 0700 运行目录的 `runs/*.jsonl`；`oceandive_history` 只读该目录，不读取外部 brain 或其他路径。
- `oceandive_check` 是离线启发式预览，不构成授权；文档与 Skill 都明确禁止用它绕过 brain 的拒绝或确认。
- 工具输出经运行时校验 + 输出 schema 双重约束；对 brain 响应有 64 MiB 行上限与超时/中止处理。

## 8. 英文摘要（English summary）

`yellowsand1/freefall` (Freefall 0.2.0) is a voice-and-screen computer-use agent: a Python "brain" (96 files, ~24k LOC),
a macOS Swift app, and Rust protocol/client crates. The app and brain speak a WebSocket session protocol v1
(`ws://127.0.0.1:8765/v1/session`, JSON envelope `{type,id,session,ts,data}`, binary media frames with a 13-byte `>BdI`
header). External agents such as `freefall mcp` instead use an owner-only local control channel: a unix socket at
`~/.freefall/control-<port>.sock` (directory `0700`) on POSIX, or a loopback TCP port with a token from
`~/.freefall/control-<port>.json` on Windows. It is one NDJSON request/response per connection with envelope
`{value}` / `{error}` / `{offline: true}` and eight operations: `observe`, `act`, `decide`, `run_task`, `task_status`,
`tasks`, `stop`, `set_mode`. `act`, `decide`, `run_task` and `set_mode` run through the brain's real safety gate, modes
and confirmations, so an external agent cannot bypass them.

`oceanDive` is a DeepSeek Harness bundle that exposes that channel as a Cordis service (`ctx.oceandive`, inject
`['tools','skills']`), twelve `defineTool` tools (`oceandive_observe`, `oceandive_act`, `oceandive_instant`,
`oceandive_check`, `oceandive_decide`, `oceandive_run_task`, `oceandive_task_status`, `oceandive_tasks`,
`oceandive_history`, `oceandive_point`, `oceandive_stop`, `oceandive_set_mode`) and an `oceandive` runtime Skill. Two tools work offline: `oceandive_check` previews
the safety gate with the ported `SafetyGate` + `LocalDecider`, and `oceandive_instant` plans instant phrases with the
ported `instant` grammar. The TypeScript port in `src/core/` covers Freefall's pure logic (commands, draw, keys, open
links, platforms, instant commands, decision contract, local decider, safety gate, stream guard) with explicit handling
of Python/JS semantic differences (ties-to-even rounding, `isprintable`, Unicode boundaries, NFKC casefold, possessive
quantifiers, verbose regexes, code-point length, `repr`). Equivalence is verified by a differential oracle generated
from Freefall's own Python modules (`scripts/oracle.py`, 1,440 cases in `tests/fixtures/oracle.json`) that
`tests/oracle.test.ts` replays against the port. The plugin was validated with unit/integration tests (real Cordis
`Context`, fake control servers, output-schema validation via `validateJsonSchemaValue`, unix and Windows-token
transports), and by installing the bundle into a temporary dsh 0.2.2-rc.1 profile and booting the web profile with a
probe plugin that confirmed registration and executed tools through dsh's real tool executor. By default the plugin
ships and starts its own runtime: Freefall 0.2.0's Python brain source is vendored unmodified under `vendor/freefall/`
(MIT), launched through `python/oceandive_runtime.py` on a private local control endpoint with a managed Python 3.11+
venv bootstrapped from pinned requirements (`runtime.backend: bundled`; `external` or a `socketPath` keeps using an
existing brain/app). Runtime tests cover the supervisor (managed-venv bootstrap and failures, requirements stamp
invalidation, startup timeout, concurrent startup, the win32 loopback-token endpoint, service startup errors) and a
smoke test against the vendored runtime on Ubuntu, macOS and Windows uses a still frame and a recording input backend
to cover observe, act, decide, instant tasks, modes, confirmations, drive consent, the Esc-twice kill switch and
user-input interruption (synthetic monitor events), the dsh approval confirmation bridge (granted/denied/fail-closed),
refusal to drive without an input monitor, capture tuning flags, the dsh `ctx.llm` planner bridge through a fake
OpenAI-compatible server, protocol errors and startup exit codes. The latest batch adds `runtime.logSessions` +
`oceandive_history` (reads recent `runs/*.jsonl` telemetry), per-call `decide` decider overrides (scoped by a Python
`ContextVar`), a non-vision model guard in the LLM bridge, retained best-effort background approval context, and
`task_status.wait_ms` polling. Planner calls can use Freefall's own providers (for example DeepSeek with
`DEEPSEEK_API_KEY`) or be routed through dsh `ctx.llm` with `runtime.provider: dsh:<model>` plus `runtime.dshLlmProvider`;
Freefall's JSON `structured:dsh:<model>` decider (or a per-call `decider`) can use the same bridge when explicitly
configured, while native decision backends and the default/offline `local` decider stay unchanged. Freefall Live (realtime
voice/video), background mode, accessibility `#N` elements, the pointer lane, `open`/`copy` and overlays require the
Freefall app client or a realtime model and are not implemented in the bundled runtime; the smoke test asserts the
explicit app-client errors rather than faking success, and `docs/gaps.md` records the full gap list and roadmap. CI also
verifies the vendored source matches the pinned upstream commit and runs the bundled runtime inside dsh both with a
preinstalled interpreter and with the plugin-managed bootstrap; a separate macOS/Windows integration job boots real dsh
profiles with a fake `LlmAdapter` and exercises the planner bridge, structured decider and history. The test suite now
runs 7 files / 90 tests and the runtime smoke 54 checks. The release workflow runs the smoke test and verifies runtime
files in the tarball before publishing. Real ScreenCaptureKit capture was verified on macOS, while real OS input
injection was not exercised and no real DeepSeek API call was made (no key). Windows dsh integration is configured in CI;
real Windows MSS capture/input injection and a live external Freefall brain/app were not exercised, and dsh 0.3.0-rc.2
was checked at the API-source level only.
