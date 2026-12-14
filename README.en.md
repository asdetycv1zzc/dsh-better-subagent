# dsh-better-subagent

A Host plugin for DeepSeek Harness (DSH) 0.2.2-rc.5. It provides reusable subagents, named Agent Teams members, status and transcript queries, and a loopback REST API.

## Install

Requires Node.js >= 24.9.0 and DSH 0.2.2-rc.5. Install a pinned release from GitHub:

```sh
dsh plugin --profile web add github:asdetycv1zzc/dsh-better-subagent#v0.2.10
dsh --profile web --dump-config
```

Replace `web` with your target profile. The plugin is plain JavaScript and needs no build or install script. To install a local tarball instead:

```sh
npm pack --ignore-scripts
dsh plugin --profile web add ./<package-tarball>.tgz
```

After the scoped package is published, it can also be installed from npm:

```sh
dsh plugin --profile web add @asdetycv1zzc/dsh-better-subagent
```

The scoped package is not published yet. Publishing requires permission for the `@asdetycv1zzc` npm scope.

## Features

| Tool | Purpose |
| --- | --- |
| `better_subagent` | Start a reusable child with `fresh` or `fork` context. |
| `better_send_message` | Send a message to a member by `agent_id`. |
| `better_interrupt_agent` | Interrupt a member or descendant. |
| `better_list_agents` | List member names, IDs, and status. |
| `better_subagent_status` | Read status, stop reason, and latest turn. |
| `better_subagent_messages` | Read member transcripts in bounded pages. |
| `better_subagent_models` | List permitted models and reasoning efforts. |
| `better_spawn_teammate` | Create a named member from a Team Lead. |
| `better_set_agent_model` | Change the model of a resident Team member. |

See the [companion Skill](skills/dsh-better-subagent/SKILL.md) for tool parameters. Register the native `spawn` or `fork` provider before creating subagents. Team tools require the `agentTeams` service and Team mode enabled on the root Lead Session.

Prompts and messages accept `{str, args, bufSize}` with `%s`, `%d`, `%file`, and `%%` markers. `bufSize` is measured in UTF-8 bytes and supports up to 64 MiB.

## REST API

When `agentTeams` is loaded, the API listens on `127.0.0.1:3007`. It is for local scripts only and does not support CORS. All routes except `/health` require `Authorization: Bearer <apiToken>`. Configure a random token of 32–4096 UTF-8 bytes and protect the profile configuration file.

Each management request must identify a currently resident Team root Lead using `session_id`. GET requests pass it as a query parameter; POST and PATCH requests pass it in the JSON body.

| Method and path | Purpose |
| --- | --- |
| `GET /health` | Check API status. |
| `GET /v1/teammates` | List direct members or descendants. |
| `POST /v1/teammates` | Create a member. |
| `GET /v1/teammates/{agent_id}` | Read member status. |
| `GET /v1/teammates/{agent_id}/messages` | Read member transcript pages. |
| `POST /v1/teammates/{agent_id}/messages` | Send a message. |
| `POST /v1/teammates/{agent_id}/interrupt` | Request interruption. |
| `PATCH /v1/teammates/{agent_id}/model` | Change a resident member's model. |

## Release and discovery

Inspect the package contents and install the tarball into a separate profile before publishing:

```sh
npm pack --dry-run
npm pack
dsh plugin --profile web add ./<package-tarball>.tgz
```

After verifying npm scope access, publish the public package with `npm publish --access public`. Recommended GitHub Topics are `dsh-plugin`, `deepseek-harness`, `dsh`, and `cordis`; npm keywords are declared in `package.json`. Community catalogs and custom Discover indexes have their own review and submission rules.

## License

MIT
