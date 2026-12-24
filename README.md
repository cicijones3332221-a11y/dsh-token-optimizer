# DSH Token Optimizer

一个**只观察、不干预**的 DeepSeek Harness（DSH）Host-only 插件：记录 token-meter 读数和工具 schema 规模，不做任何压缩、裁剪或改写。

纯 JavaScript，无 Rust、C++、native worker 或第三方依赖。目标环境：DSH `0.2.2-rc.5`、Node.js `24.x`（在 Linux aarch64 / Android proot 上开发验证）。

仓库：<https://github.com/cicijones3332221-a11y/dsh-token-optimizer>

## 边界

插件只读取以下内容：

- `ctx.tokenMeter.measure(agent.session)`
- `ctx.tools.schemas(agent)`：agent 作用域当前的注册表可见工具
- `agent.session.requestHeader().tools`：最近一次已提交模型请求的 `request/header` 工具 schema
- `ctx.agents.get()` / `ctx.agents.list()`、`agent/created`、`session/event` 中的 `turn/end`

它**不会**：

- 调用 `agent.ctx.tools.restrict()`
- 注册、删除或修改工具
- 修改工具执行结果
- 修改消息、历史、system prompt、prompt section/context
- 写入 session 事件
- 修改 dsh-mneme 或 dsh-qq-link 的配置和状态

同时也不会记录用户消息正文、工具参数内容、工具结果内容、密钥或环境变量。日志里的工具信息只有名称（可关闭）、字符规模统计和 schema 哈希指纹。

## 文件

```text
dsh-token-optimizer/
├── package.json
├── cordis.patch.yml
├── index.js
├── README.md
└── test/
    └── smoke.mjs
```

## 安装

从 GitHub 安装：

```sh
dsh plugin --profile web add github:cicijones3332221-a11y/dsh-token-optimizer
```

也可以把仓库克隆到本地，在 DSH 的 **Plugins** 页面选择本地插件目录，或用 `plugin_manager` 工具的 `install_bundle` 指向本地目录。安装后打开 Plugins 页面，确认 `token-optimizer` 这一行已加载。

当前版本还没有在正式 web profile 中长期加载验证；运行时行为由 `test/smoke.mjs` 的模拟 Cordis context 覆盖。

## 启停

- **停用插件**：在 Plugins 页面关闭 `token-optimizer` 这一行，或从 profile 移除该 bundle。
- **只停日志、保留插件**：把 `cordis.patch.yml` 的 `config.enabled` 改成 `false`。
- **恢复**：把 `enabled` 改回 `true`，或在 Plugins 页面重新启用。
- 本插件不提供运行时控制接口或工具，不会在会话里增加可调用工具。

## 配置项

`cordis.patch.yml` 默认写全以下字段；代码里也会对未知字段、非布尔值直接报错。

| 字段 | 默认值 | 作用 |
|---|---|---|
| `enabled` | `true` | 是否启用观察。`false` 时不注册任何监听。 |
| `logOnCreated` | `true` | 在 `agent/created` 时记录；插件启动时也会审计已经存活的 agent（`trigger: "existing-agent"`）。 |
| `logOnTurnEnd` | `true` | 在 `session/event` 的 `turn/end` 后记录一次快照。 |
| `includeToolNames` | `true` | 日志中是否包含 `toolNames` 和每个工具的字符规模明细；关闭后只保留汇总。 |

## 工具统计口径

日志里的 `tools` 明确分成三块，不再使用含义模糊的顶层 `toolCount`：

1. `tools.agentVisible`
   - 来源：`ctx.tools.schemas(agent)`。
   - 含义：该 agent 当前在注册表作用域中可见的工具。
   - 局限：没有传入 step 级的 `ResolvedToolSet`，所以带 `when` 条件的工具不会被评估；它不等同于某次请求真正发送的工具集合。
2. `tools.modelRequest`
   - 来源：`agent.session.requestHeader().tools`。
   - 含义：最近一次已经提交的模型请求的 `request/header`；这是实际进入那次请求的 `ToolSchema[]`（DSH 的 request header 记录，见下方源码依据）。
   - 如果没有请求头，标记 `available: false` 并给出 `reason`。
   - 注意：这是“最近一次已提交请求”，不是下一步/当前正在准备的请求。
3. `tools.currentStep`
   - 当前阶段固定 `available: false`。
   - 原因：`agent/created` 和 `turn/end` 这两个触发点都拿不到 step 局部 `ResolvedToolSet`，也拿不到待提交请求头；本插件不会为了拿到这些数据去增加每步扫描。
   - 绝不能把 `agentVisible` 当作 `currentStep` 或 `modelRequest`。

每个可用块都包含：

- `count`、`toolNames`（受 `includeToolNames` 控制）
- `schemaCharsTotal`、`schemaArrayChars`、`descriptionCharsTotal`、`parametersCharsTotal`
- `metric`：说明这是 `JSON.stringify` 的 UTF-16 code unit 数，不是 token
- `fingerprint`：schema 内容的 SHA-256 指纹
- `cache`：`{ hit, entries, maxEntries }`

## Schema 统计缓存

- 指纹基于规范化 JSON（对象键排序）后计算 SHA-256；同一内容产生同一指纹。
- 内容不变时直接复用统计结果，日志里 `cache.hit` 为 `true`。
- 工具集合或工具内容变化时指纹变化，重新统计，`cache.hit` 为 `false`。
- 缓存是内容寻址的 LRU，最多保留 64 个指纹；命中时把该指纹移到最新使用端，超过上限时淘汰最久未使用的条目，避免无限增长。
- `agentVisible` 和 `modelRequest` 共用这个内容寻址缓存：相同 schema 数组可以互相命中，不同来源不会因此被混为一谈，来源字段仍分别标注。
- 缓存只保存统计结果（计数、字符数、指纹等），不保存完整 schema 对象或工具定义。
- 异常 schema 输入（例如无法 JSON 序列化的值）会被读取层捕获并返回 `available: false` 与受控 `reason`，不会让宿主崩溃。

## Token Meter 测量时机

结论：**`turn/end` 是当前低侵入方案里最准确的测量点**。`agent/created` / `existing-agent` 只作为激活时快照。

源码依据：

- `ctx.tokenMeter.measure(session)` 的实现会读取会话当前 surface 和最近一次已记录的 `request/header`（`/opt/dsh/node_modules/@deepseek-ai/dsh-token-meter/src/index.ts:151`）。
- `agent/pre-step` 位于 AgentLoop 的 `preStep()` 中：先 `tools.resolve()`、再 `systemPrompt.assemble()`，然后才触发 `agent/pre-step`（`/opt/dsh/node_modules/@deepseek-ai/dsh-agent-loop/src/agent.ts:298-303`）。该事件 payload 只有 `{ agent, messages, turn, step, signal, modelSelection }`，不包含 step 级 `ResolvedToolSet` 或最终 `assembly.tools`（`/opt/dsh/node_modules/@deepseek-ai/dsh-agent/src/runtime-types.ts:351`）。
- `agent/request` 在 `step/start` 之后、system message 和已接受 user batch 提交之前运行，而且事件注释明确它不能修改消息（`/opt/dsh/node_modules/@deepseek-ai/dsh-agent/src/runtime-types.ts:374`；`/opt/dsh/node_modules/@deepseek-ai/dsh-agent-loop/src/agent.ts:460-485`）。此时新消息和新 `request/header` 还没有落盘，`measure()` 看到的仍是之前的已提交状态。
- `turn/end` 是持久事件；到它触发时，该轮的 assistant/tool/surface 消息和请求头都已提交。此时不传 `requestHeader` 调用 `measure()`，得到的是“上一轮结束后的真实已提交上下文状态”。
- 本插件没有监听 `agent/pre-step`、`agent/request`，也没有调用 `session.snapshotEvents()` / `deriveMessages()` 去重复扫描会话；`session.requestHeader()` 本身是增量缓存的 fold（`/opt/dsh/node_modules/@deepseek-ai/dsh-session/src/index.ts:1007`）。

`agent/created` / `existing-agent` 时如果还没有请求头，`measure()` 只能给出基于当前 surface 的估算，`baseline.kind` 会体现这一点；这不是错误，读取日志时要按 `baseline.kind` 区分。

## 日志格式

每次观察输出一行 JSON；schema 版本为 `dsh-token-optimizer/observation/v2`：

```json
{
  "schema": "dsh-token-optimizer/observation/v2",
  "plugin": "dsh-token-optimizer",
  "mode": "observe-only",
  "timestamp": "2026-12-22T14:00:00.000Z",
  "agentId": "session-...",
  "sessionId": "session-...",
  "trigger": "turn/end",
  "turn": 3,
  "tools": {
    "agentVisible": {
      "available": true,
      "source": "ctx.tools.schemas(agent)",
      "scope": "agent registry-visible tools; no step admission (when conditions not evaluated)",
      "count": 42,
      "toolNames": ["bash", "read"],
      "schemaCharsTotal": 12345,
      "schemaArrayChars": 12400,
      "descriptionCharsTotal": 2345,
      "parametersCharsTotal": 9000,
      "metric": "UTF-16 code units from JSON.stringify of the model-facing ToolSchema; not a token count",
      "fingerprint": "...",
      "cache": { "hit": true, "entries": 2, "maxEntries": 64 },
      "perTool": []
    },
    "modelRequest": {
      "available": true,
      "source": "agent.session.requestHeader().tools",
      "scope": "actual ToolSchema array of the latest committed model request (request/header); this is the last request, not the current/next step admission",
      "count": 41,
      "toolNames": ["bash", "read"],
      "schemaCharsTotal": 12000,
      "schemaArrayChars": 12100,
      "descriptionCharsTotal": 2300,
      "parametersCharsTotal": 8800,
      "metric": "UTF-16 code units from JSON.stringify of the model-facing ToolSchema; not a token count",
      "fingerprint": "...",
      "cache": { "hit": true, "entries": 2, "maxEntries": 64 },
      "perTool": []
    },
    "currentStep": {
      "available": false,
      "source": "step-local ResolvedToolSet / pending request header",
      "reason": "agent/created and turn/end listeners do not receive the step-local ResolvedToolSet or the pending request header; modelRequest is the latest committed request, not the current/next step set"
    }
  },
  "tokenMeasurement": {
    "ok": true,
    "source": "ctx.tokenMeter.measure(agent.session)",
    "logRevision": 7,
    "baseline": { "kind": "usage", "tokens": 1000 },
    "surfaceDeltaTokens": 50,
    "totalTokens": 1050,
    "surfaceTokens": 900,
    "nodeCount": 1
  },
  "measurementFailure": null
}
```

### 真实测量、估算、不可用的区别

- **真实/服务测量**：`tokenMeasurement` 由 `ctx.tokenMeter.measure()` 返回。它是基于当前 session surface 和已记录 `request/header` 的服务测量；`baseline.kind` 进一步区分：
  - `usage`：有 provider usage 锚点；
  - `estimated`：token-meter 用内置启发式估算；
  - `none`：还没有可测量内容。
  - 即使 `totalTokens` 是整数，也要按 `baseline.kind` 和 `source` 解释，不要把它当成恰好等于 provider 账单。
- **自行估算**：`tools.*.schemaChars*` 是插件用 `JSON.stringify` 统计的字符规模，不是 token 数；`fingerprint` 是内容指纹；这两类都属于自行计算。
- **不可用**：`tools.currentStep` 固定不可用；没有请求头时 `tools.modelRequest.available = false`；`measure()` 抛错时 `measurementFailure` 给出受控 `reason` 和错误名/错误码。未获得的数据不会用 `agentVisible` 冒充。

### 日志隐私与失败信息

- 日志不包含用户消息正文、工具参数正文、工具返回正文、工具 description 正文、密钥、环境变量或原始异常 message。
- 工具信息只有可选的工具名称、字符数统计、SHA-256 指纹和缓存状态；不输出 schema 原始 JSON。
- 失败时只记录受控的 `reason`（说明哪一步失败）和 `error.name` / 受限格式的 `error.code`；**不记录错误 message 和 stack**，避免下层异常把用户内容或凭据带进日志。
- 所有读取调用都在 try/catch 中；`ctx.agents.list()` 遍历失败、工具 schema 读取失败、request header 读取失败或 token meter 抛错都不会传播给宿主。
- 审计由 `queueMicrotask` 延后执行；插件卸载时 `disposed` 置位，待执行的 microtask 直接退出；Agent 已销毁时在 microtask 中重新查找不到就跳过。
- 测试覆盖了错误 message 中包含用户消息占位文本时不进入日志的情况。

## Agent / Session 身份关联

- DSH 0.2.2-rc.5 中，Agent 创建时 `initializeAgent()` 直接取 `const id = session.id`（`/opt/dsh/node_modules/@deepseek-ai/dsh-agent-loop/src/index.ts:469`），随后构造 `ReactLoopAgent(loopCtx, id, ..., session)`；
- `AgentRegistry.enter()` 还会强制检查 `agent.id !== agent.session.id` 并抛错（`/opt/dsh/node_modules/@deepseek-ai/dsh-agent/src/index.ts:475-478`），所以正常情况下两者相同。
- 即便如此，本插件在 `turn/end` 查找 Agent 时不再只依赖 id：先用 `ctx.agents.get(session.id)`，但会验证返回对象的 `agent.session === session` 才接受；不匹配则遍历 `ctx.agents.list()` 按 `session` 对象身份查找。Agent 已销毁时查不到就安静跳过，不记伪数据。

## API 与源码依据

- `ctx.tokenMeter.measure(session, requestHeader?)`：`/opt/dsh/node_modules/@deepseek-ai/dsh-token-meter/src/index.ts:151`；字段定义：`src/types.ts`。
- `ctx.tools.schemas(scope, toolSet?)`：`/opt/dsh/node_modules/@deepseek-ai/dsh-tools/src/index.ts:316`；model-facing schema 投影：`src/schema.ts:641`。
- `Session.requestHeader()`：`/opt/dsh/node_modules/@deepseek-ai/dsh-session/src/index.ts:1007`；`EpochHeader.tools`：`src/types.ts:246-252`。
- `agent/created`：`/opt/dsh/node_modules/@deepseek-ai/dsh-agent/src/runtime-types.ts:291`；`turn/end`：`/opt/dsh/node_modules/@deepseek-ai/dsh-session/src/types.ts:303`。
- `ctx.agents.get()` / `ctx.agents.list()`：`/opt/dsh/node_modules/@deepseek-ai/dsh-agent/src/index.ts:580`、`:588`。
- `ctx.on()` / `ctx.effect()`：`/opt/dsh/node_modules/@deepseek-ai/dsh/docs/cordis-api/events.md:125`、`fiber.md:8`。
- Host-only bundle 格式：`/opt/dsh/node_modules/@deepseek-ai/dsh-agent-preset/skills/dsh-doc/references/host-plugin.md`。

## 已知限制

1. **只观察，不优化**：当前版本没有任何裁剪、压缩、工具过滤或 prompt 操作。
2. **没有 current step 工具集合**：`currentStep` 固定 unavailable；`modelRequest` 是最近一次已提交请求，不是下一步预测。
3. **`agentVisible` 不含 `when` 评估**：`ctx.tools.schemas(agent)` 不传 `ResolvedToolSet`，带条件工具可能被计入；不要把它当实际请求工具集。
4. **`modelRequest` 是 DSH 的 request/header**：它记录的是 DSH 组装并交给模型调用的 active `ToolSchema[]`；provider 适配器在真正上线路由时可能做自己的协议投影，那一层不是本插件能观察的。
5. **触发点有限**：只在激活已有 agent、`agent/created`、`turn/end` 记录；没有每个模型 step 的峰值测量，这是为了低侵入而做的取舍。
6. **字符数不是 token**：schema 规模只是可靠、可复现的字符指标，不要当成 token 账单。
7. **tokenMeter 是必填服务**：`inject` 包含 `tokenMeter`；缺少该服务的 profile 不会激活本插件。
8. **日志可能很多**：`logOnTurnEnd` 在每个 `turn/end` 输出一行；工具列表可能很长，生产使用可设 `includeToolNames: false` 或关闭 `logOnTurnEnd`。
9. **未在 live DSH 中加载**：尚未在正式 profile 中安装或启用，运行时行为用模拟 Cordis context 做了 smoke test；真实 Host 加载与 Plugin Manager 展示路径尚未实测。
10. **未添加 Plugin Manager 展示元数据**：暂未加 locale/icon；如果安装后插件页需要正式标题、描述或图标，后续补 `locale/*.json` 和 `icon.svg`。
11. **与 Mneme / QQ Link 的 live 共存未测试**：代码没有改共享状态，也没有监听它们的写入事件，但长期真实会话共存仍需安装后验证。
