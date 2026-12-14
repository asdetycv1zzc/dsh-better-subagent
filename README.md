# dsh-better-subagent

适用于 DeepSeek Harness（DSH）0.2.2-rc.5 的 Host 插件，提供可续用子智能体、Agent Teams 成员管理、状态与记录查询，以及本机 REST API。

## 安装

要求 Node.js >= 24.9.0 和 DSH 0.2.2-rc.5。推荐从 GitHub 安装固定版本：

```sh
dsh plugin --profile web add github:asdetycv1zzc/dsh-better-subagent#v0.2.10
dsh --profile web --dump-config
```

将 `web` 替换为目标 profile。该插件使用 JavaScript 源码，无需构建或运行安装脚本。也可以在插件目录打包并安装本地 tarball：

```sh
npm pack --ignore-scripts
dsh plugin --profile web add ./<package-tarball>.tgz
```

npm 包发布后，也可使用 registry 安装：

```sh
dsh plugin --profile web add @asdetycv1zzc/dsh-better-subagent
```

此 scoped 包尚未发布。发布前需确认拥有 npm scope `@asdetycv1zzc` 的发布权限。

## 功能

| 工具 | 用途 |
| --- | --- |
| `better_subagent` | 创建可续用子智能体；支持 `fresh` 和 `fork` 上下文。 |
| `better_send_message` | 按 `agent_id` 向成员发送消息。 |
| `better_interrupt_agent` | 中断成员或其后代。 |
| `better_list_agents` | 轻量列出成员名称、ID 和状态。 |
| `better_subagent_status` | 查询状态、结束原因和最近轮次。 |
| `better_subagent_messages` | 分页读取成员记录。 |
| `better_subagent_models` | 查询允许使用的模型及推理强度。 |
| `better_spawn_teammate` | 为 Team 根 Lead 创建具名成员并选择模型。 |
| `better_set_agent_model` | 为驻留 Team 成员切换模型。 |

完整参数说明见[配套 Skill](skills/dsh-better-subagent/SKILL.md)。创建子智能体前需注册原生 `spawn` 或 `fork` 后端；Team 工具还要求加载 `agentTeams` 服务并在根 Lead Session 开启 Team 模式。

提示词和消息支持 `{str, args, bufSize}` 格式，可用 `%s`、`%d`、`%file` 和 `%%`；`bufSize` 以 UTF-8 字节计量，最大 64 MiB。

## REST API

加载 `agentTeams` 后，API 监听 `127.0.0.1:3007`，只供本机脚本访问，不支持 CORS。除 `/health` 外，请求都需使用 `Authorization: Bearer <apiToken>`。设置 32–4096 UTF-8 字节的随机令牌，并保护 profile 配置文件。

每个管理请求都要指定当前驻留的 Team 根 Lead：GET 使用 `session_id` 查询参数，POST/PATCH 使用 JSON 字段。

| 方法与路径 | 用途 |
| --- | --- |
| `GET /health` | 检查 API 状态。 |
| `GET /v1/teammates` | 列出直接成员或后代。 |
| `POST /v1/teammates` | 创建成员。 |
| `GET /v1/teammates/{agent_id}` | 查询成员状态。 |
| `GET /v1/teammates/{agent_id}/messages` | 分页读取成员记录。 |
| `POST /v1/teammates/{agent_id}/messages` | 发送消息。 |
| `POST /v1/teammates/{agent_id}/interrupt` | 请求中断成员。 |
| `PATCH /v1/teammates/{agent_id}/model` | 切换驻留成员的模型。 |

## 发布与发现

发布 npm 前，先检查 tarball 文件清单，再在独立 profile 中安装验证：

```sh
npm pack --dry-run
npm pack
dsh plugin --profile web add ./<package-tarball>.tgz
```

确认 npm scope 权限后，可发布公开包：

```sh
npm publish --access public
```

GitHub 仓库建议添加 `dsh-plugin`、`deepseek-harness`、`dsh` 和 `cordis` Topics；npm `keywords` 已在 `package.json` 中配置。社区插件目录和自定义 Discover 索引由各自维护者审核或同步，需按其提交规则另行申请收录。

## 许可证

MIT
