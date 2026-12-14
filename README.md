# dsh-better-subagent

适用于 DSH 0.2.2-rc.5 的 Host 插件，提供可续用子智能体、Agent Teams 成员管理、状态与记录查询，以及本机 REST API。

## 安装

要求 Node.js >= 24.9.0 和 DSH 0.2.2-rc.5。创建子智能体前，需注册原生 `spawn` 或 `fork` 后端；Team 工具还需加载 `agentTeams` 服务，并在根 Lead Session 开启 Team 模式。

在插件目录打包：

```sh
npm pack --ignore-scripts
```

将生成的 `.tgz` 绝对路径交给 DSH 插件管理器的 `install_bundle` 操作。安装包无需构建或运行安装脚本。

## 工具

| 工具 | 用途 |
| --- | --- |
| `better_subagent` | 创建可续用子智能体；`context` 可选 `fresh` 或 `fork`。 |
| `better_send_message` | 按 `agent_id` 向子智能体树成员发送消息。 |
| `better_interrupt_agent` | 中断指定成员或其后代。 |
| `better_list_agents` | 轻量列出成员名称、ID 和运行状态。 |
| `better_subagent_status` | 查询状态、结束原因和最近轮次。 |
| `better_subagent_messages` | 分页读取成员记录。 |
| `better_subagent_models` | 查询获准模型及其推理强度。 |
| `better_spawn_teammate` | 在 Team 模式下创建具名成员并选择模型。 |
| `better_set_agent_model` | 为同一 Team 树中驻留的成员切换模型。 |

工具参数和完整操作说明见 [配套 Skill](skills/dsh-better-subagent/SKILL.md)。提示词及消息可用 `{str, args, bufSize}` 格式；支持 `%s`、`%d`、`%file` 和 `%%`，字节上限由 `bufSize` 控制。

## 本机 REST API

加载 `agentTeams` 后，API 监听 `127.0.0.1:3007`。它只供本机脚本调用，不支持 CORS；除 `/health` 外均需 `Authorization: Bearer <apiToken>`。请设置随机令牌（32–4096 个 UTF-8 字节），并保护 profile 配置文件。

每个管理请求都要指定当前驻留的 Team 根 Lead：GET 使用 `session_id` 查询参数，POST/PATCH 使用 JSON 字段。创建成员和改模型要求该 Lead 已开启 Team 模式。

| 方法与路径 | 用途 |
| --- | --- |
| `GET /health` | 检查 API 状态及令牌是否已配置。 |
| `GET /v1/teammates` | 列出直接成员或后代；支持 `scope`、`offset`、`limit`。 |
| `POST /v1/teammates` | 创建成员：`session_id`、`name`、`description`、`prompt`；可选 `context`、`provider`、`model`、`reasoning_effort`。 |
| `GET /v1/teammates/{agent_id}` | 查询成员状态。 |
| `GET /v1/teammates/{agent_id}/messages` | 分页读取成员记录。 |
| `POST /v1/teammates/{agent_id}/messages` | 发送消息。 |
| `POST /v1/teammates/{agent_id}/interrupt` | 请求中断成员。 |
| `PATCH /v1/teammates/{agent_id}/model` | 切换驻留成员的模型。 |

示例：

```sh
curl -H "Authorization: Bearer $DSH_BETTER_SUBAGENT_API_TOKEN" \
  "http://127.0.0.1:3007/v1/teammates?session_id=<lead-session-id>"

curl -X POST -H "Authorization: Bearer $DSH_BETTER_SUBAGENT_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"session_id":"<lead-session-id>","name":"reviewer","description":"Review the change","prompt":"Review the change and report findings."}' \
  http://127.0.0.1:3007/v1/teammates
```

API 不提供删除成员的操作；中断只停止当前工作，不会删除会话或 Team 目录记录。

## 配置

默认配置可直接使用。可按需覆盖：

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `freshProvider` | `spawn` | 独立上下文的原生创建后端。 |
| `forkProvider` | `fork` | 继承父级已完成轮次的原生后端。 |
| `allowedModels` | `[]` | 可选模型路由列表，格式为 `[{"provider":"...","model":"..."}]`。 |
| `defaultBufSize` | `65536` | 格式化提示词的默认 UTF-8 字节上限；最大 64 MiB。 |
| `apiToken` | `""` | REST API Bearer Token；未配置时控制请求不可用。 |
| `suppressLeadSettlementNotices` | `true` | 从根 Lead 收件箱和模型输入中移除自动完成通知。 |

查询响应的上限也可通过 `maxMessagesPerQuery`、`maxListEntries`、`maxResponseBytes`、`summaryChars` 和 `fullChunkChars` 调整。
