# dsh-napcat-qq

**在 QQ 里和 [DeepSeek Harness](https://github.com/deepseek-ai) 智能体聊天。**
把 QQ 消息接到本机运行的 DSH agent，让模型带着工具（读写文件、跑命令、查资料）干活，再把结果发回 QQ。

> 名字里的 `napcat` 是历史原因。插件只依赖**标准 OneBot v11 HTTP**，任何兼容实现都能接：
> NapCat、LuckyLilliaBot(LLBot)、LLOneBot 等。协议端怎么变，插件都不用改。

---

## 它做什么

| 场景 | 行为 |
| --- | --- |
| **私聊** | 每个人一个独立会话，`workspace-write` 沙箱 + 自动放行工具审批（= 全权限），适合"自己的 AI 助手" |
| **群聊** | 必须 @ 机器人才响应；固定 `read-only` 沙箱 + 审批直接拒绝（只能看、不能改） |
| 会话 | 每个私聊 / 每个群 = 一个独立 DSH session，上下文各自累积，重启后自动 resume |

## 架构

```
        QQ（机器人小号）
              │  ① 收到消息
              ▼
   OneBot v11 协议端（NapCat / LLBot / …）
              │  ② HTTP POST 事件上报  →  http://127.0.0.1:8765/onebot
              ▼
   ┌──────────────────────────┐
   │  dsh-napcat-qq（本插件）  │  ③ 按会话映射成 DSH session
   │  ctx.agents.create /     │     并 followup 喂入用户文本
   │  resume + followup       │
   └──────────┬───────────────┘
              │  ④ 驱动 agent 跑一轮
              ▼
   DeepSeek Harness Agent（DeepSeek 模型 + 本机工具）
              │  ⑤ 监听 assistant/message，turn/end 时取整轮文本
              ▼
   OneBot v11 HTTP API（默认 http://127.0.0.1:3000）
              │  send_private_msg / send_group_msg
              ▼
        QQ（回到用户）
```

## 特性

- 每个私聊 / 每个群独立上下文，互不串味
- 权限隔离：私聊可写、群聊只读（用 `sandbox/mode` + `approval/policy` 两条日志事件实现）
- 群聊触发方式：`at`（必须 @）/ `prefix`（指定前缀）/ `all`
- 私聊、群聊白名单
- 同一 `message_id` 重复上报自动去重
- 长回复按长度自动分片（QQ 单条过长会发送失败）
- 模型报错 / 回合异常会把错误原因发回 QQ，不会静默失败
- 兼容 `array` 与 `string`（CQ 码）两种上报格式

## 安装

### 1. 准备协议端

任选一个 OneBot v11 实现并登录**机器人小号**，然后配置两条连接：

| 连接 | 配置 |
| --- | --- |
| HTTP 服务器（插件调它发消息） | 监听 `127.0.0.1:3000` |
| HTTP 客户端 / 上报（它推事件给插件） | `http://127.0.0.1:8765/onebot`，格式 `array`（或 `string`） |

### 2. 安装插件

把本目录放进 DSH profile 的 `plugins/` 下并注册（`dsh.profile.bundles` + `node_modules` 里加一个 `file:` 依赖或 junction），**重启 DSH** 后生效。

```jsonc
// <profile>/package.json
{
  "dsh": { "profile": { "bundles": ["@local/dsh-napcat-qq"] } },
  "dependencies": { "@local/dsh-napcat-qq": "file:./plugins/dsh-napcat-qq" }
}
```

### 3. 配置

配置写在 profile 的 `cordis.patch.yml`（用户层，升级不会覆盖）：

```yaml
- id: '@local/dsh-napcat-qq'
  config:
    privateAllow: ['你的QQ号']        # 只允许自己私聊，强烈建议填
    groupAllow: ['群号']              # 留空 = 所有群（仍需 @）
    selfId: '机器人QQ号'              # 留空则取上报里的 self_id
    workspace: 'D:\qq-workspace'      # agent 的工作目录
    apiBase: 'http://127.0.0.1:3000'  # OneBot HTTP API
    port: 8765                        # 接收上报的本地端口
    groupTrigger: 'at'                # at | prefix | all
```

## 配置项

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `host` | `127.0.0.1` | 接收上报的监听地址，**不要改成 0.0.0.0 暴露到公网** |
| `port` | `8765` | 接收上报的端口 |
| `token` | `''` | 上报校验令牌（`Bearer` 或 `?access_token=`），留空不校验 |
| `selfId` | `''` | 机器人 QQ 号，留空自动从事件取 |
| `apiBase` | `http://127.0.0.1:3000` | OneBot HTTP API 地址 |
| `apiToken` | `''` | 调 API 用的 token |
| `workspace` | `<DSH_HOME>/qq-workspace` | agent 的 cwd |
| `privateAllow` | `[]` | 私聊白名单，空 = 不限 |
| `groupAllow` | `[]` | 群白名单，空 = 不限 |
| `groupTrigger` | `at` | 群聊触发方式 |
| `groupPrefix` | `#` | `prefix` 模式的前缀 |
| `ack` | `false` | 收到消息先回"收到，我看看…" |
| `privateAutoApprove` | `true` | 私聊自动放行工具审批（关掉会一直卡审批） |
| `replyChunk` | `900` | 单条回复最大长度，超出自动分片 |
| `debug` | `false` | 调试日志 |

## 权限与安全

- 私聊 = **全权限**：agent 能在 `workspace` 内读写文件、执行命令（审批自动放行）。所以务必用 `privateAllow` 只放自己的号。
- 群聊 = **只读**：写文件、跑命令会被沙箱拒绝，审批也直接拒绝，不产生"待审批"卡死。
- `8765` 只监听回环地址；不要把协议端的 3000 / 8765 端口映射到公网。
- 机器人小号被风控/封号的风险由使用者自负。

## 自测（不需要协议端）

```bash
node selftest.mjs
```

用假的 `ctx` + 假的 OneBot API，覆盖 17 项断言：建会话、文本投递、权限写入、审批放行/拒绝、
回复发送与分片、消息去重、群聊 @ 判定、CQ 码解析、错误回合回报。

![自测报告](assets/selftest-report.png)

## 实现要点（给二次开发者）

- `ctx.agents.create({ sessionId, meta: { cwd }, setup })` / `ctx.agents.resume({ resumeSessionId })` 拿真 agent；`create` 只建不跑，驱动靠 `agent.followup({ content: [{ type: 'text', text }] })`。
- 权限写在 create/resume 之后，覆盖默认 preset：`session.append('sandbox/mode', { mode })`、`session.append('approval/policy', { policy })`。
- 私聊 `approval/policy = 'ask'` + `ctx.on('approval/request', (req, next) => ...)` 注册应答器；群聊 `'never'`（在 waterfall 之前就 rejected）。
- 回复从 `session/event` 取：`assistant/message` 按 `turn` 攒文本，`turn/end` 时统一发送；`reason.kind === 'error'` 时发错误文本。

## 免责声明

非官方项目，与腾讯、DeepSeek 无关。仅供个人学习与自用；请遵守 QQ 平台规则与所在地法律法规，
不要用于群发、营销、骚扰或任何违法用途。使用第三方协议端存在账号风险，后果自负。

## License

MIT
