---
name: dsh-better-subagent
description: 使用 dsh-better-subagent 创建和续用子智能体、调用 Team REST API、查询运行状态和结束原因、为 Team 模式中的具名子智能体选择或调整模型，以及读取消息与工具调用。
---

# 子智能体协作

- 普通任务用 `better_subagent`。Team 根 Session 开启 Team 模式后，可用 `better_spawn_teammate` 创建具名子智能体，或用 `better_set_agent_model` 为已有驻留成员改模；填写需要的参数，并保存 `agent_id` 和名称。
- 如果 `better_spawn_teammate` 创建失败，错误会标出阶段并返回底层异常堆栈；完整堆栈也会写入 DSH Host 日志，可据此定位模型选择、提示词格式化、DSH activation 或 Agent 初始化问题。
- 插件默认从根 Lead 的收件箱和模型输入中移除自动 `subagent-settled` 完成通知；加载时会清理现有 Lead 已排队的通知，恢复旧会话时也会清理。只有通知触发的空步骤会在时间等上下文注入前结束，不调用模型；DSH 日志仍可能记录通知的入队、取消和空轮次。成员主动发送的消息照常保留，其他成员接收其子级通知的行为不变。把配置 `suppressLeadSettlementNotices` 设为 `false` 可恢复通知。Lead 可用 `better_subagent_status` 查状态、用 `better_subagent_messages` 读成员记录。

## 用本机 REST API 自动化 Team

API 地址是 `http://127.0.0.1:3007`。插件所在的 DSH profile 须加载 `agentTeams` 服务，API 才会启动。`GET /health` 不需要认证；健康响应中的 `token_configured` 应为 `true`。

- REST API 的 `GET /v1/teammates` 是轻量目录查询，成员行只返回 `name`、`agent_id`、`status`，首项仍是分页元数据；默认直接成员的状态来自驻留 Agent，不查询每位成员的详细历史。状态值为 `running`、`idle` 或 `unknown`；冷成员为 `idle`。`scope=descendants` 仍会沿当前 Team 子级目录遍历。已知 `agent_id` 时直接用 `GET /v1/teammates/{agent_id}` 查详细状态，发消息用 `POST /v1/teammates/{agent_id}/messages`，不必先拉名单。

### 配置令牌

在插件配置的 `apiToken` 字段中保存随机令牌，长度须为 32–4096 个 UTF-8 字节。可运行 `openssl rand -hex 32` 生成 64 个十六进制字符。也可在当前 profile 的 `cordis.patch.yml` 中添加以下配置：

```yaml
- id: dsh-better-subagent
  config:
    apiToken: "<paste-token-here>"
```

重载插件后，`/health` 会报告令牌配置状态。令牌保存在 profile 配置中，应限制配置文件的读取权限。

把同一个令牌放进调用脚本的环境变量。除 `/health` 外，每个请求都要带 `Authorization: Bearer <token>`：

```sh
export DSH_BETTER_SUBAGENT_API_TOKEN='<apiToken>'
curl http://127.0.0.1:3007/health
```

浏览器带有 `Origin` 请求头时会被拒绝；API 只供本机脚本使用，并且不开放 CORS。

### 指定 Team Lead

每次管理请求都要提供 `session_id`，它须指向当前驻留的 Team 根 Lead。API 不会恢复冷 Lead Session。创建成员和切换模型的请求要求 Lead 已开启 Team 模式。

| 请求方法 | `session_id` 的位置 |
| --- | --- |
| GET | URL 查询参数 |
| POST、PATCH | JSON 请求体 |

### 调用端点

| 请求 | 用途与参数 |
| --- | --- |
| `GET /v1/teammates?session_id=<id>&scope=children` | 轻量列出直接成员，成员行返回 `name`、`agent_id`、`status`；首项为分页元数据。`scope` 也可设为 `descendants`，并可传 `offset`、`limit`。驻留成员状态取自 Agent Registry，冷成员为 `idle`；不返回最近轮次或完整执行元数据。后代模式会遍历当前 Team 子级目录。 |
| `POST /v1/teammates` | 创建成员。JSON 字段：`session_id`、`name`、`description`、`prompt`；可选字段：`context`、`provider`、`model`、`reasoning_effort`。 |
| `GET /v1/teammates/<agent_id>?session_id=<id>` | 查询成员状态。 |
| `GET /v1/teammates/<agent_id>/messages?session_id=<id>` | 读取记录数量。传 `start` 和 `end` 可读记录范围；`view` 可选 `summary` 或 `full`。完整正文分页可用 `content_offset`、`content_chars` 和 `through_seq`。 |
| `POST /v1/teammates/<agent_id>/messages` | 发送消息。JSON 字段：`session_id`、`message`。 |
| `POST /v1/teammates/<agent_id>/interrupt` | 请求中断成员当前工作。JSON 字段：`session_id`。 |
| `PATCH /v1/teammates/<agent_id>/model` | 切换成员模型。JSON 字段：`session_id`、`provider`、`model`；可选 `reasoning_effort`。 |

下面的请求会创建一个成员：

```sh
curl -X POST \
  -H "Authorization: Bearer $DSH_BETTER_SUBAGENT_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"session_id":"<lead-session-id>","name":"reviewer","description":"Review the change","prompt":"Review the change and report findings."}' \
  http://127.0.0.1:3007/v1/teammates
```

下面的请求会列出后代并查询一个成员的状态：

```sh
curl -H "Authorization: Bearer $DSH_BETTER_SUBAGENT_API_TOKEN" \
  "http://127.0.0.1:3007/v1/teammates?session_id=<lead-session-id>&scope=descendants"

curl -H "Authorization: Bearer $DSH_BETTER_SUBAGENT_API_TOKEN" \
  "http://127.0.0.1:3007/v1/teammates/<agent-id>?session_id=<lead-session-id>"
```

成员名单走轻量目录查询；创建、发消息、中断、改模型和详细状态/记录查询会通过插件工具执行，并应用相应的 Team 与成员归属校验。DSH 没有永久删除成员的操作；要停止成员工作，请调用 `interrupt` 端点。

- `prompt` 和续发的 `message` 可用 `{str, args, bufSize}` 拼装；`%s` 填字符串，`%d` 填整数，`%file` 填路径对应的完整 UTF-8 文本，`%%` 填百分号。大整数用十进制字符串；`bufSize` 按字节计，默认 65536，最大 67108864。
- `context: "fresh"` 适合独立任务，`"fork"` 继承父级已完成的上下文。
- 创建或改模前先查 `better_subagent_models`；`provider` 和 `model` 必须成对，`reasoning_effort` 可选且须受该模型支持。已有成员改模仅适用于调用者 Team 树中仍驻留的 continuable 成员，工具不会自动恢复冷会话；新路由从目标的下一次模型请求起生效。
- 保存返回的 `agent_id`；轻量批量名单用 `better_list_agents` 查看 `name`、`agent_id`、`status`，无需读取成员历史。用 `better_send_message` 续发消息、用 `better_interrupt_agent` 中断成员。状态用 `better_subagent_status({agent_id})` 单独查询；`state` 区分 `running`、`completed`、`terminated`、`idle`、`unknown`，终止原因见 `reason`。
- 查询记录先调用 `better_subagent_messages({agent_id})` 获取数量，再指定从 0 开始的 `[start, end)` 范围；`view: "summary"` 看摘要，`"full"` 看完整内容。
- 长正文按 `next_content_offset` 续读同一条记录；范围分页用 `next_start`，以 `through_seq: snapshot_seq` 固定查询截止点。
