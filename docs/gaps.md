# oceanDive 与 Freefall 的差距清单（Roadmap / 缺口审计）

这份文档如实记录 oceanDive 目前实现了 Freefall 的哪些价值、还缺什么、每项的优先级和可行的补法。
它不是营销页：**oceanDive 不是 Freefall 桌面应用的完整替代品**，而是把 Freefall 0.2.0 的本地 brain
以 dsh 插件形态提供出来，并优先补齐安全与工具链上的关键缺口。

状态图例：`[x]` 已实现并有自动化测试；`[~]` 部分实现；`[ ]` 未实现。

## 原项目的核心价值

Freefall 的价值可以拆成六层：

1. **看见屏幕**：真实屏幕采集（macOS ScreenCaptureKit / Windows MSS）、帧环、按应用排除。
2. **做决策**：规划器把自然语言变成命令；decider 回答关于屏幕的谓词/选择/打分问题；离线启发式兜底。
3. **安全地行动**：安全闸门（allow / confirm / deny）、用户确认、急停（Esc 两次）、用户输入打断、drive 显式授权。
4. **跨模式执行**：dry-run、drive（真实鼠标键盘）、background（不移动指针、通过辅助功能直接操作目标应用）、
   guide（指向/绘制/解释，不操作）。
5. **界面与语音**：macOS 应用界面、任务/历史/审计、设置与权限引导、Live 实时语音/视频对话（需要 realtime 模型）。
6. **可扩展的 brain 协议**：本地控制通道与 WebSocket 会话协议，供 MCP、应用和其他代理接入。

oceanDive 当前真正交付的是：**在 dsh 里以模型工具调用 Freefall 的 brain**——自带 vendored Python
运行时、12 个工具、离线 check/instant、安全闸门与确认链路、急停/打断、可配置的采集/规划参数、规划器与
structured decider 可经 dsh `ctx.llm` 路由、会话遥测读取、差分 oracle、跨平台 CI 与真实 dsh 集成测试。
第 5 层的桌面 UI、Live 语音视频和第 4 层的 background/私有目标捕获仍是缺口。

## 本轮已补上（Unreleased）

### P0 安全：真实 OS 输入监控、急停与确认桥

- [x] **急停与用户打断**：内置运行时接入 Freefall 自己的 `UserInputMonitor`（macOS Quartz listen-only tap /
  Windows 低级钩子）与共享 `KillSwitch`。
  - 连按两次 Esc 停止当前行批次，下一条 `act`/`decide`/`run_task` 前自动复位；
  - 真实用户的鼠标/键盘输入会打断正在执行的任务（`Brain.interrupt`）；
  - 启动行打印 `input_monitor=on|unavailable`；当 `--allow-drive` 且使用真实输入后端时，如果输入监控不可用
    则拒绝启动（退出码 78），不会在没有急停的情况下驱动真实输入；
  - 测试通过 `OCEANDIVE_RUNTIME_TEST_INPUT_EVENTS` 注入合成事件，不向系统发送真实输入。
  - 已知边界：Linux 上 Freefall 的 `UserInputMonitor` 不可用，因此真实 drive 会被拒绝（录制型/测试后端不受影响）。
- [x] **闸门确认 → dsh approval**：
  - 内置运行时启动私有确认端点（POSIX `confirm.sock`；Windows 回环 TCP + 每次启动随机 token 的 `confirm.json`）；
  - 闸门需要询问的行通过本地桥到达插件，再由插件调用 dsh 的 `ctx.approval.request`（绑定当前活动工具调用的
    `agent`/`callId`/`toolName`/`signal`）；只有 `allowed-once` 才放行；
  - 没有 approval 服务、没有活动 agent 上下文、拒绝、取消、超时、畸形请求或桥异常时一律 fail-closed
    （`(not confirmed)`）；
  - `oceandive_act` 内多行与 `oceandive_point` 的确认同步可用；`runtime.confirmations: false` 时仍遵循
    Freefall 的关闭确认规则（quit/close 仍会询问并可通过桥批准/拒绝）。
  - 后台 `run_task`：shim 在确认 payload 中标记 `source`（`act`/`task`）与后台 `task_id`，插件按来源路由到唯一
    活动工具上下文或该任务保留的 agent 上下文（去掉已结束工具调用的 signal），避免前后台并发时互借上下文；
    任务进入终态（`done` 或 `stopped`）、停止、observe/tasks/task_status 发现终态或任务消失时清除。若 dsh 仍有
    打开的轮次/应答器，后续确认仍可经 bridge 请求审批。已知边界：dsh 轮次关闭或没有 answerer（例如测试环境）
    时审批返回 unavailable 并 fail-closed。
- [x] **采集/显示参数暴露**：`runtime.{display, excludeBundleIds, fps, maxEdge, jpegQuality}` 透传到 Freefall
  `load_config` 覆盖项，并经由 shim 参数、假帧缩放与运行时冒烟测试验证。

### P1 模型：dsh `ctx.llm` 规划器桥

- [x] **`runtime.provider: dsh:<model>` + `runtime.dshLlmProvider: <dsh 路由>`**（也可用
  `runtime.decider: structured:dsh:<model>` 让 Freefall 的 JSON structured decider 走同一座桥）：
  - 插件在启动内置运行时前启动仅 `127.0.0.1` 的 OpenAI Chat Completions 兼容桥（`src/llm-proxy.ts`，
    每次启动随机 256-bit bearer token），把 Freefall 规划器请求（system/user/assistant 消息、流式
    text-delta、usage、finish/error）转换为 dsh `ctx.llm.stream` 调用；
  - OpenAI 格式的 `image_url` 屏幕图像先经 dsh 附件服务 `saveImage` 存为附件引用，再放进 `ImageBlock`，
    由 dsh 所选模型适配器按自己的能力投影；没有附件服务时返回清晰的 503；
  - Freefall 侧注册 `dsh` provider（`DshProvider`，继承 OpenAI 兼容实现，NORM1000 坐标网格，使用桥的
    token 通过 Freefall 的 key 检查），shim 通过 `OCEANDIVE_LLM_PROXY_URL/TOKEN` 获得端点；
  - 流式中断/取消、请求大小（32 MiB）、图像大小（8 MiB）、图像数量（16）、`max_tokens`（1..8192）都有
    边界与明确错误；
  - 非视觉模型保护：请求包含图像时，桥调用 dsh `llm.resolveModelInfo`；若解析出的 `inputModalities` 不含
    `image`，在调用上游前返回清晰的 400；提供方未实现 `resolveModelInfo` 时保持兼容行为。
  - per-call decider 覆盖：`oceandive_decide` 新增可选 `decider`（仅内置运行时；外部 brain 明确报错），
    shim 通过 `contextvars.ContextVar` 包住 `session.get_decider`，只影响本次 `decide` 调用。
  - 真实 dsh profile 集成：`tests/dsh/probe-bundled.mjs` 注册假 `LlmAdapter`（声明 text+image 输入），
    通过真实 dsh `ctx.llm` 服务验证规划器提示 + 屏幕图像 + per-call `structured:dsh` decider + history。
  - 测试：`tests/llm-proxy.test.ts`（5 项：流式转换与请求映射、图像附件、认证/输入/服务不可用、上游错误、
    非视觉模型 400）、`tests/runtime.test.ts`（16 项，含 service 启动桥并把端点交给子进程）、`tests/unit.test.ts` 配置校验、
    `scripts/runtime-smoke.mjs`（54 项，含真实 shim 的 `dsh:<model>` 规划器经假 OpenAI SSE 服务器完成
    `run_task` 并验证 model/token/任务文本/屏幕图像都到达桥，以及 `structured:dsh:<model>` 与 per-call decider
    覆盖经同一座桥回答 predicate 问题）。
  - 边界：桥提供 Freefall 的 `dsh:<model>` provider；规划器默认使用它，`structured:dsh:<model>` 决策器需显式配置，
    原生的 Freefall 决策后端（`openai:...`/`jev`/`local` 等）不经过它；需要真实 dsh profile 中已注册该 provider
    route；真实模型 API 调用仍未测试（没有在 CI 中使用密钥）。
- [x] **规划参数与遥测配置**：`runtime.{captureBackend, maxTurns, maxSeconds, maxTokens, framesPerTurn,
  riskThreshold, riskTimeoutMs, logSessions}` 透传到 Freefall `load_config` 覆盖项与采集后端选择；shim 固定
  `runs_dir` 到 `runtime.dir/runs`；冒烟测试验证 CLI 参数、640×400 缩放 JPEG、`runs/*.jsonl` 写入（含覆盖
  `FREEFALL_RUNS_DIR` 的检查）与 `captureBackend` 选择。
- [x] **会话历史读取**：`src/history.ts` + 第 12 个工具 `oceandive_history`（`limit` 1–200，默认 50，可选事件
  `type` 与 `session` id 过滤）。开启 `runtime.logSessions: true` 后读取内置运行时 `runtime.dir/runs/*.jsonl`
  最近事件；跳过畸形/截断行，最多读 20 个最新文件，只返回带字符串 `type` 的对象；未开启、目录不存在或 session
  不存在返回 `enabled: false`；外部 brain 返回清晰错误。
- [x] **长任务等待**：`oceandive_task_status` 新增可选 `wait_ms`（0–30000），在 service 层按短间隔轮询直到终态
  （`done` 或 `stopped`）或超时，可被 abort signal 取消。
- [x] **模型错误提示与配置校验**：Freefall `No key for ...` 错误映射为可操作提示（`runtime.provider:
  deepseek:deepseek-flash` + `DEEPSEEK_API_KEY`，或 `runtime.provider: dsh:<model>` + `runtime.dshLlmProvider`）；
  `dsh:` 无模型名、`provider: dsh:<model>` 缺 `dshLlmProvider`、`decider: structured:dsh:<model>` 缺 `dshLlmProvider`
  等非法配置在加载时拒绝。
- [x] **测试**：`tests/confirm.test.ts`（4 项：端点命名、unix 批准/拒绝/畸形/非法输入、handler 异常 fail-closed、
  win32 token、source/task_id 解析）、`tests/runtime.test.ts`（16 项，含 approval 服务假实现、按 source/task_id
  路由的后台 `run_task` 上下文与终态清理、dsh LLM 桥 env 注入与 fail-closed 路径）、`tests/llm-proxy.test.ts`（5 项）、
  `tests/unit.test.ts`（history 读取器测试：缺失目录、畸形/截断行、limit 钳制、`type`/`session` 过滤；配置校验）、
  `scripts/runtime-smoke.mjs`（54 项，含急停、用户打断、确认桥批准/拒绝与 `source: act` 元数据、无监控拒绝 drive、
  采集/规划/风险参数、dsh 规划器/structured decider/per-call 覆盖、history JSONL（含 `FREEFALL_RUNS_DIR` 覆盖检查）、
  app-only `open`/`copy`/`#N` 明确报错与非法调参退出码 78）。`pnpm test` 共 7 个文件 / 90 项。

## 仍缺的功能（按优先级）

### P1 — 模型来源：把 dsh / DeepSeek 接进 Freefall 的规划与决策

- [x] **Freefall 直接使用 DeepSeek（可选真实冒烟已在本机通过，CI 不调用真实网络）**：
  Freefall 0.2.0 自带 `deepseek` provider（默认模型 `deepseek:deepseek-flash`，读取 `DEEPSEEK_API_KEY`，base URL
  `https://api.deepseek.com`）。可配置：
  ```yaml
  runtime:
    provider: deepseek:deepseek-flash
    decider: local
  ```
  并在 dsh 进程环境中提供 `DEEPSEEK_API_KEY`（或使用 Freefall 自己的 `~/.config/freefall/config.toml` /
  `FREEFALL_*` 配置；插件不读取 `~/.dsh/.credentials.yaml`）。CI 只验证配置透传与启动行，不调用真实模型；
  可选真实冒烟 `scripts/real-llm-smoke.mjs` 已在本机用启动环境 key 跑通 structured decider 与规划器。
  若希望复用 dsh profile 内配置的 DeepSeek 提供方，用上面的 `dsh:<model>` + `runtime.dshLlmProvider` 路径。
- [x] **使用 dsh `ctx.llm` 作为规划器模型来源（以及可选的 structured decider）**：见上节，
  `runtime.provider: dsh:<model>` + `runtime.dshLlmProvider` 已实现并通过假 `ctx.llm` / 假 OpenAI 桥测试；
  `runtime.decider: structured:dsh:<model>` 复用同一 Freefall structured decider + 桥。仍缺：
  - [~] **用 dsh `ctx.llm` 作为安全闸门 / `oceandive_decide` 的 decider**：只有 Freefall 的 JSON
    `structured:dsh:<model>` 路径可用（需显式配置且需要模型输出合法 JSON）；原生的 decisions API 后端
    （OpenAI Decisions、Jev、Nemotron）仍独立。保持本地 `local` 启发式兜底是安全默认，未验证模型 decider 在
    安全闸门上的可靠性与延迟。
  - [x] **真实 dsh profile 中的 `ctx.llm` 路由联调**：CI 的 package 与 integration job 在真实 dsh web profile 中
    加载插件探针，通过 dsh 的 `ctx.llm` 服务注册假 `LlmAdapter`，验证规划器提示、屏幕图像、per-call structured
    decider 与 history 全链路；另有可选的真实 DeepSeek 冒烟（见上），已在本机隔离 `DSH_HOME` 中调用真实
    `deepseek-official/deepseek-flash` 完成 decider 与规划器全链路并通过，CI 不运行（需要密钥）。
  - [x] **非视觉规划模型保护**：请求含图像时桥会查询 `llm.resolveModelInfo`，模型 `inputModalities` 不含
    `image` 时在调用上游前返回清晰 400；模型信息不可得时保持兼容并交给适配器处理。
- [x] **真实模型 API 的可选端到端冒烟**：新增 `scripts/real-llm-smoke.mjs`（Freefall 直连 provider 的 structured decider + dry-run 规划器）与
  `scripts/dsh-real-llm-smoke.mjs` + `tests/dsh/probe-real-llm.mjs`（隔离 `DSH_HOME` 中的真实 dsh web profile → 插件回环桥 →
  dsh `ctx.llm` 路由 → 真实模型）。无密钥时清晰跳过（`OCEANDIVE_REAL_LLM_REQUIRE=1` 强制失败），永不打印密钥、不读写
  `~/.dsh`。两项均已在本机用启动环境中的 DeepSeek key 手动跑通（`deepseek:deepseek-flash` 与
  `deepseek-official/deepseek-flash`，2026-12-17）；CI 仍不运行真实密钥测试。
- [x] **按工具调用覆盖 decider**：`oceandive_decide` 支持可选 `decider`（内置运行时；外部 brain 明确报错），
  已在 shim 冒烟与真实 dsh profile 集成中验证 `structured:dsh:<model>` per-call 覆盖。规划器 `provider`/`decider`
  仍由 `runtime.*` 配置或 Freefall 自身 run_task 参数控制。

### P1 — Live 实时语音/视频

- [ ] **Freefall Live 模式**：上游 Live 只在 WebSocket 会话的 `live.start` / `live.stop` 中可用，依赖
  `LiveAgent` 与 realtime 模型（`gemini-live:*`、`openai-realtime:*`、实验性 `qwen:*`、测试 `fake:*`），
  还需要麦克风采集、音频播放、VAD/打断与音视频帧循环。本地控制通道（`Hub.control`）根本没有暴露 Live 操作，
  我们的 shim 也没有实现。
- [ ] **模型来源问题**：dsh 目前主要对接 DeepSeek 的普通聊天补全（`ctx.llm`），它不是 realtime 音视频模型；
  Freefall 中 DeepSeek 只用于规划器（`deepseek:<model>`）和语音识别（`deepseek:asr`），没有 DeepSeek realtime。
  因此 Live 要么要求用户另外提供 Gemini/OpenAI realtime key，要么明确不做；不能假装用 dsh 的文本模型替代。
- [ ] **语音输入/输出（非 Live）**：麦克风、STT、TTS、push-to-talk、语音命令在桌面应用或 Web UI 中，插件未暴露。
- 建议决策：先明确 Live 是否属于 dsh 插件范围；若做，增加受显式配置开关保护的 `live_*` 工具、音频设备权限检查、
  真实 Provider 与 `fake:*` 的集成测试，并在文档里写清模型来源与费用。

### P1 — 需要应用客户端的本地能力（background / 辅助功能 / 指针 / open / copy / 覆盖层）

- [ ] **background 模式**：本地 `Session` 只能提供 dry-run/drive/guide；background 通过应用侧的辅助功能与
  私有捕获执行，设置该模式会报 `mode unavailable on this client`（已有测试锁定该明确错误）。
- [ ] **无障碍元素 `#N`**：`press #N`、`type #N "..."`、`focus #N`、`point #N` 需要应用客户端在每一轮提供
  element table；本地运行时直接拒绝（本地 `Session.raw` 返回 `invalid command batch`；执行器层为 `element commands need a client with an element table`），已有冒烟测试锁定。离线
  `oceandive_check` 也无法解析 `#N`。
- [ ] **指针通道 `oceandive_point`**：本地 `Session.pointer()` 仅在 `private_capture`（远程客户端只捕获单个目标
  应用）时返回指针后端；内置运行时没有指针通道，`point` 行在本地无可用后端。工具本身存在且协议可转义，但
  内置运行时下无法完成其核心功能（外部 brain + Freefall 应用 + 已配置的 pointer 后端才可用）。
- [ ] **`open` / `copy` 行**：本地 `Executor` 在 live 时明确拒绝（`open needs the Freefall app client`、
  `copy needs the Freefall app client`）；dry-run 下只做规划。冒烟测试已断言这两个错误如实返回，不伪装成功。
  `open` 还涉及 URL/应用白名单与系统打开行为，若要本地实现需要单独的安全评估。
- [ ] **guide 的可见绘制/覆盖层**：本地 `Session.brain()` 设 `draw=False, draw_visible=False`，因此 guide 模式目前
  只是“拒绝执行动作并返回规划”，没有应用侧的指针、圆圈、箭头、高亮、label/card 等覆盖层显示；`say` 也没有
  语音输出。
- [ ] **私有/目标应用捕获与桌面 UI**：`private_capture`、应用菜单、任务/历史/审计查看器、权限引导、通知、
  设置页、Keychain 集成等都属于 macOS Swift 应用与 Web 客户端；插件用 dsh 自身作为界面，不复制这些 UI。
- [~] **采集参数**：`display`、`excludeBundleIds`、`fps`、`maxEdge`、`jpegQuality` 已透传并测试配置加载与假帧缩放；
  - [ ] 真实 ScreenCaptureKit 下按 bundle id 排除应用、多显示器选择、真实帧率/JPEG 质量未由自动化验证；
  - [ ] Windows 真实 MSS 捕获与 Win32 输入注入未在真实 Windows 主机上验证；Linux 无真实输入后端（且监控不可用，
    真实 drive 会被拒绝）。

### P2 — 确认与长任务语义

- [~] **`run_task` 后台确认**：服务层保留 `run_task` 捕获的 approval 上下文（去掉已结束工具调用 signal）；shim 在确认
  请求中标记 `source: act|task` 与后台 `task_id`，插件按来源路由，避免前后台并发时借用错误上下文。任务进入终态
  （`done` 或 `stopped`）、stop、observe/tasks/task_status 发现终态或任务消失时清除；若 dsh 轮次仍打开，后台后续
  确认可继续请求 approval。仍是尽力而为：dsh 轮次关闭/无 answerer 时 fail-closed；尚未实现持久化审批队列或
  “任务因待确认暂停”的状态回传给模型/用户。
- [~] **后台任务等待/事件流**：`oceandive_task_status` 支持 `wait_ms` 轮询等待终态（`done` 或 `stopped`，可取消）；
  仍没有把任务进度、确认请求、中断事件主动推给 dsh 会话的 push/订阅机制。
- [ ] **取消语义**：`oceandive_stop` 与 `exec.signal` 取消控制连接/任务；没有把急停（Esc 两次）与 `stop` 的
  状态统一暴露给模型（急停后下一次调用会复位）。

### P2 — 可观测性、历史与配置完整性

- [~] **历史/审计/回放**：新增 `runtime.logSessions` 与 `oceandive_history`，可读取内置运行时
  `runtime.dir/runs/*.jsonl` 的最近 Freefall 会话遥测事件（跳过畸形行、限制文件数与条数、仅本地目录；bundled shim
  强制 `runs_dir` 指向 `runtime.dir/runs`，不受用户 `runs_dir`/`FREEFALL_RUNS_DIR` 影响）；外部 brain 有自己目录并
  返回清晰错误。支持按事件 `type` 与 `session` 过滤；仍不是完整会话回放/审计 UI，也没有指标或追踪。
- [~] **Freefall 配置暴露**：新增 `captureBackend`、`maxTurns`、`maxSeconds`、`maxTokens`、`framesPerTurn`、
  `riskThreshold`、`riskTimeoutMs`、`riskCheck`、`riskFastPath`、`ringSize`、`changeThreshold`、`heartbeatS`、
  `logSessions`（`runs_dir` 固定为 `runtime.dir/runs`）。仍需通过 Freefall 配置文件或 `FREEFALL_*` 设置的有：
  `private_capture`、`pointer`、`stt`/`tts`、Live provider、`keys`/`base_urls`、`data_dir`、音频设备等；
  外部 brain 模式不会读取插件里的采集/规划参数。
- [ ] **更丰富的观察结果**：`oceandive_observe` 只返回最新帧（JPEG + 尺寸/seq/label/mode/tasks），没有指针位置、
  窗口/应用列表、显示器几何、帧历史（FrameRing）或当前 element table。
- [~] **可配置的运行诊断**：`OCEANDIVE_RUNTIME` 错误覆盖 bootstrap/启动失败；模型缺 key、认证失败（401/403）、
  限流/配额（429）、路由/模型不存在（404）、提供方超时与任务超时都有可操作提示；仍没有自动重试策略和结构化
  错误码映射。

### P2 — 外部 brain、跨平台与发布

- [ ] **真实 Freefall 应用联调**：没有可用的真实应用客户端；外部 brain 的协议按 0.2.0 `Bridge`/`Session.call`
  1:1 实现并由假服务器覆盖，但应用侧确认（非 dsh approval）、pointer/私有捕获、background、overlay 未联调。
- [ ] **外部 brain 的 Live/WS**：插件只走控制通道，不代理 WebSocket 会话，也不支持 `live.start/stop`。
- [~] **平台验证**：CI 运行时冒烟覆盖 Ubuntu/macOS/Windows，新增 `integration` job 在 macOS 与 Windows 上执行
  真实 dsh profile 安装 + 内置运行时集成（含 `ctx.llm` 桥、structured decider、history；Windows 用 `dsh.cmd`）；
  CI 已在 Windows runner 上启动真实 dsh profile 插件集成（`dsh.cmd`）；真实 Windows 主机上的 MSS 捕获与 Win32
  输入注入仍未人工验收；dsh 0.3.0-rc.2 仅做源码级对照；
  Linux 的输入监控与真实输入不可用。
- [ ] **npm 发布**：npm 拒绝新建包名 `oceanDive`（大小写混合），目前只发布 GitHub Release tarball，未自动化 npm。

### 测试缺口（诚实清单）

- [x] 自动化从不发送真实系统鼠标/键盘事件；使用静态帧 + 录制型输入后端 + 合成监控事件。
- [x] 确认桥在单元层（unix/win32、畸形、异常）、shim 冒烟层（真实 Python 桥 + 假确认服务器）与 dsh service 层
  （假 `approval` 服务）都有覆盖。
- [ ] 没有在真实 dsh 会话里由真人/真实 answerer 触发一次交互式 approval 的端到端测试（当前 approval 是测试用假实现）。
- [ ] 没有真实 ScreenCaptureKit 的 CI 测试（仅本机手动验证过一次）；Windows 真实捕获/输入无自动化。
- [ ] 没有在 CI 中运行真实 LLM / realtime 模型 API 测试（需密钥；已提供显式 opt-in 脚本并本机实测通过）。
- [ ] 没有真实外部 Freefall 应用、Live 音频设备、性能/长时间稳定性（soak）测试。
- [ ] 应用客户端专属能力（background、`#N`、pointer、open/copy、guide 覆盖层、私有捕获）在本地运行时无法执行；
  已有测试确保它们以明确错误 fail-closed，而不是静默假装成功。

## 建议的下一步顺序

1. **真实模型联调（可选，需密钥）**：在真实 dsh profile 里用 DeepSeek 验证 `runtime.provider: dsh:<model>` +
   `runtime.dshLlmProvider`，加一个显式 opt-in 的 API 冒烟。
2. **Live 范围决策**：若保留，做显式开关 + fake realtime 的集成测试，并写清需要 Gemini/OpenAI realtime 密钥；
   若不做，在 README/限制中明确标为不在范围内（当前已是未实现状态）。
3. **后台确认持久化**：为 `run_task` 的待确认状态设计异步审批队列/状态回传，解决 dsh 轮次关闭时仍 fail-closed 的问题。
4. **应用侧能力取舍**：background、`#N`、pointer、open/copy、guide 覆盖层优先通过外部 Freefall 应用；
   若要本地实现，逐项做安全评估与静态/录制测试。
5. **可观测性增强**：基于 `oceandive_history` 增加按会话/类型过滤与故障诊断；继续补齐 Freefall 配置。
