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
运行时、11 个工具、离线 check/instant、安全闸门与确认链路、急停/打断、可配置的采集参数、规划器可经 dsh
`ctx.llm` 路由、差分 oracle、跨平台 CI 与真实 dsh 集成测试。第 5 层的桌面 UI、Live 语音视频和第 4 层的
background/私有目标捕获仍是缺口。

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
  - 已知边界：**`run_task` 在工具返回之后由后台任务发起的确认没有活动工具上下文，会 fail-closed**（见下）。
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
  - 测试：`tests/llm-proxy.test.ts`（4 项：流式转换与请求映射、图像附件、认证/输入/服务不可用、上游错误）、
    `tests/runtime.test.ts`（15 项，含 service 启动桥并把端点交给子进程）、`tests/unit.test.ts` 配置校验、
    `scripts/runtime-smoke.mjs`（47 项，含真实 shim 的 `dsh:<model>` 规划器经假 OpenAI SSE 服务器完成
    `run_task` 并验证 model/token/任务文本/屏幕图像都到达桥，以及 `structured:dsh:<model>` 决策器经同一座桥回答
    predicate 问题）。
  - 边界：桥提供 Freefall 的 `dsh:<model>` provider；规划器默认使用它，`structured:dsh:<model>` 决策器需显式配置，
    原生的 Freefall 决策后端（`openai:...`/`jev`/`local` 等）不经过它；需要真实 dsh profile 中已注册该 provider
    route；未做真实模型 API 调用测试。
- [x] **测试**：`tests/confirm.test.ts`（4 项：端点命名、unix 批准/拒绝/畸形/非法输入、handler 异常 fail-closed、
  win32 token）、`tests/runtime.test.ts`（15 项，含 approval 服务假实现、dsh LLM 桥 env 注入与 fail-closed 路径）、
  `tests/llm-proxy.test.ts`（4 项）、`scripts/runtime-smoke.mjs`（47 项，含急停、用户打断、确认桥批准/拒绝、
  无监控拒绝 drive、采集参数与 dsh 规划器/structured decider 桥）。
  `pnpm test` 共 7 个文件 / 85 项。

## 仍缺的功能（按优先级）

### P1 — 模型来源：把 dsh / DeepSeek 接进 Freefall 的规划与决策

- [~] **Freefall 直接使用 DeepSeek（已有路径，未做真实网络验证）**：
  Freefall 0.2.0 自带 `deepseek` provider（默认模型 `deepseek:deepseek-flash`，读取 `DEEPSEEK_API_KEY`，base URL
  `https://api.deepseek.com`）。可配置：
  ```yaml
  runtime:
    provider: deepseek:deepseek-flash
    decider: local
  ```
  并在 dsh 进程环境中提供 `DEEPSEEK_API_KEY`（或使用 Freefall 自己的 `~/.config/freefall/config.toml` /
  `FREEFALL_*` 配置；插件不读取 `~/.dsh/.credentials.yaml`）。CI 只验证配置透传与启动行，不调用真实模型。
  若希望复用 dsh profile 内配置的 DeepSeek 提供方，用上面的 `dsh:<model>` + `runtime.dshLlmProvider` 路径。
- [x] **使用 dsh `ctx.llm` 作为规划器模型来源（以及可选的 structured decider）**：见上节，
  `runtime.provider: dsh:<model>` + `runtime.dshLlmProvider` 已实现并通过假 `ctx.llm` / 假 OpenAI 桥测试；
  `runtime.decider: structured:dsh:<model>` 复用同一 Freefall structured decider + 桥。仍缺：
  - [~] **用 dsh `ctx.llm` 作为安全闸门 / `oceandive_decide` 的 decider**：只有 Freefall 的 JSON
    `structured:dsh:<model>` 路径可用（需显式配置且需要模型输出合法 JSON）；原生的 decisions API 后端
    （OpenAI Decisions、Jev、Nemotron）仍独立。保持本地 `local` 启发式兜底是安全默认，未验证模型 decider 在
    安全闸门上的可靠性与延迟。
  - [ ] **真实 dsh profile 中的 `ctx.llm` 路由联调**：当前用假 `ctx.llm` 流和假 OpenAI SSE 服务器验证协议；
    未在真实 dsh 会话中调用真实 DeepSeek 模型（需要密钥）。
  - [ ] **非视觉规划模型**：如果 dsh 所选模型不支持图像，Freefall 仍会发送屏幕帧；桥按 dsh 模型适配器的
    能力投影（可能报错或丢弃图像），需要有针对性的提示/降级策略。
- [ ] **模型/提供方选择的端到端测试**：需要可选的真实 API 冒烟（有密钥时才跑）与无网络时清晰报错。
- [ ] **按工具调用覆盖 decider 的线上路径**：`oceandive_decide` 没有 runtime 级 decider 之外的 per-call 覆盖；
  规划器的 `provider`/`decider` 只有 `run_task` 支持。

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
  私有捕获执行，当前设置该模式会报 `mode unavailable on this client`。
- [ ] **无障碍元素 `#N`**：`press #N`、`type #N "..."`、`focus #N`、`point #N` 需要应用客户端在每一轮提供
  element table；本地运行时直接拒绝（`element commands need a client with an element table`）。离线
  `oceandive_check` 也无法解析 `#N`。
- [ ] **指针通道 `oceandive_point`**：本地 `Session.pointer()` 仅在 `private_capture`（远程客户端只捕获单个目标
  应用）时返回指针后端；内置运行时没有指针通道，`point` 行在本地无可用后端。工具本身存在且协议可转义，但
  内置运行时下无法完成其核心功能（外部 brain + Freefall 应用 + 已配置的 pointer 后端才可用）。
- [ ] **`open` / `copy` 行**：本地 `Executor` 在 live 时明确拒绝（`open needs the Freefall app client`、
  `copy needs the Freefall app client`）；dry-run 下只做规划。`open` 还涉及 URL/应用白名单与系统打开行为，
  若要本地实现需要单独的安全评估。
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

- [ ] **`run_task` 后台确认**：工具调用已经返回后，规划器在后续轮次触发的确认没有活动工具上下文，当前会
  fail-closed 并让任务失败。需要持久化的审批通道/异步审批队列，或在任务因待确认暂停时向模型/用户暴露状态，
  让用户可以通过 dsh 批准/拒绝后继续；在此之前 Skill 与文档明确提示后台确认会被拒绝。
- [ ] **后台任务事件流**：目前只能轮询 `oceandive_task_status` / `oceandive_tasks`；没有把任务进度、确认请求、
  中断事件主动推给 dsh 会话。
- [ ] **取消语义**：`oceandive_stop` 与 `exec.signal` 取消控制连接/任务；没有把急停（Esc 两次）与 `stop` 的
  状态统一暴露给模型（急停后下一次调用会复位）。

### P2 — 可观测性、历史与配置完整性

- [ ] **历史/审计/回放**：Freefall 的 runs/审计数据（`data_dir`、`runs_dir`）没有通过工具或服务暴露；插件只有
  `runtime.dir/runtime.log` 文件日志，没有结构化事件、指标或追踪。
- [ ] **完整 Freefall 配置暴露**：插件只暴露了常用子集。`capture_backend`、`private_capture`、`pointer`、
  `stt`/`tts`、Live provider、`keys`/`base_urls`、`max_turns`、`max_seconds`、`data_dir`/`runs_dir`、音频设备等仍需
  通过 Freefall 自己的配置文件或 `FREEFALL_*` 环境变量设置；外部 brain 模式不会读取插件里的采参数。
- [ ] **更丰富的观察结果**：`oceandive_observe` 只返回最新帧（JPEG + 尺寸/seq/label/mode/tasks），没有指针位置、
  窗口/应用列表、显示器几何、帧历史（FrameRing）或当前 element table。
- [ ] **可配置的运行诊断**：`OCEANDIVE_RUNTIME` 错误覆盖 bootstrap/启动失败；模型侧错误（缺 key、限流、超时）
  与任务失败的分类/重试策略较弱。

### P2 — 外部 brain、跨平台与发布

- [ ] **真实 Freefall 应用联调**：没有可用的真实应用客户端；外部 brain 的协议按 0.2.0 `Bridge`/`Session.call`
  1:1 实现并由假服务器覆盖，但应用侧确认（非 dsh approval）、pointer/私有捕获、background、overlay 未联调。
- [ ] **外部 brain 的 Live/WS**：插件只走控制通道，不代理 WebSocket 会话，也不支持 `live.start/stop`。
- [ ] **平台验证**：dsh 插件本身未在真实 Windows 主机启动；dsh 0.3.0-rc.2 仅对既有 API 做过源码级对照（新增
  `dsh-llm` 消息构造与 `ctx.llm` 桥未在 0.3 上验证）；Linux 的输入监控与真实输入不可用。
- [ ] **npm 发布**：npm 拒绝新建包名 `oceanDive`（大小写混合），目前只发布 GitHub Release tarball，未自动化 npm。

### 测试缺口（诚实清单）

- [x] 自动化从不发送真实系统鼠标/键盘事件；使用静态帧 + 录制型输入后端 + 合成监控事件。
- [x] 确认桥在单元层（unix/win32、畸形、异常）、shim 冒烟层（真实 Python 桥 + 假确认服务器）与 dsh service 层
  （假 `approval` 服务）都有覆盖。
- [ ] 没有在真实 dsh 会话里由真人/真实 answerer 触发一次交互式 approval 的端到端测试（当前 approval 是测试用假实现）。
- [ ] 没有真实 ScreenCaptureKit 的 CI 测试（仅本机手动验证过一次）；Windows 真实捕获/输入无自动化。
- [ ] 没有真实 LLM / realtime 模型 API 的 CI 测试（需密钥；可做成显式 opt-in）。
- [ ] 没有真实外部 Freefall 应用、Live 音频设备、性能/长时间稳定性（soak）测试。

## 建议的下一步顺序

1. **提交并验证 P0 与模型桥**：急停/输入监控、确认桥、采集参数、`dsh:<model>` 规划器桥与文档/CI。
2. **真实模型联调（可选）**：在真实 dsh profile 里用 DeepSeek 验证 `runtime.provider: dsh:<model>` +
   `runtime.dshLlmProvider`，加一个需要密钥才运行的 opt-in 冒烟；为无视觉模型提供清晰提示。
3. **Live 范围决策**：若保留，做显式开关 + fake realtime 的集成测试，并写清需要 Gemini/OpenAI realtime 密钥；
   若不做，在 README/限制中明确标为不在范围内（当前已是未实现状态）。
4. **后台确认**：为 `run_task` 的待确认状态设计持久化审批/恢复流程，解决后台任务 fail-closed 的可用性问题。
5. **应用侧能力取舍**：background、`#N`、pointer、open/copy、guide 覆盖层优先通过外部 Freefall 应用；
   若要本地实现，逐项做安全评估与静态/录制测试。
6. **可观测性与配置**：暴露任务/审计历史与更多 Freefall 配置，完善结构化错误。
