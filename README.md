# DSH CLI 子代理 / CLI subagents

`subagent_cli` delegates one independent text task, returning a name first and
a completion notice later. Choose `backend: "droid" | "codex" | "claude"`;
`description` and `prompt` are required. Optional: `cwd`, `name`, `model`,
`reasoning_effort`. Example (a real call may incur charges):

```json
{"backend":"claude","description":"检查边界条件","prompt":"只读审查给出的算法，列出遗漏的边界条件。"}
```

All three use the existing DSH provider name (default `droid`) and the DSH
subprocess service. A missing CLI, failed authentication or unsupported option
does **not** fall back to another model or weaker permissions. Ensure the
selected executable is trusted and available on DSH's PATH. Authenticate each
CLI locally first; the plugin does not pass Factory credentials to other CLIs.
The delegated prompt and material the CLI reads can go to its model provider.
No inherited conversation, images or follow-ups. Use only trusted directories.

### Codex and Claude Code: restricted analysis, not an edit bridge

- Codex CLI (`codexCommand`, default `codex`): `exec --json --ephemeral`,
  `--sandbox read-only`, approval policy `never`, shell tool, plugins, hooks,
  multi-agent and web search disabled; ignore user config and request an empty
  MCP table. Give the prompt relevant excerpts: without shell the CLI may be
  unable to inspect files. Normal Git trust requirements still apply.
- Claude Code (`claudeCommand`, default `claude`): print JSON, safe and restricted
  modes, strict MCP config, no slash commands or session persistence. Built-in
  tools are limited to Read/Glob/Grep; `dontAsk` and no permission prompts.
- These are fixed CLI controls, not prompt instructions or an OS-level DSH
  sandbox. Host-managed policies and the CLI binaries remain trusted. No
  custom flags from the tool; Droid defaults, `extraArgs` and `permission`
  never apply to these two backends. Prompts travel over stdin. Only a successful
  final answer is returned; malformed/incomplete or >4 MiB stdout fails closed.
  All backends and the model probe use bounded, non-spilling stderr collection;
  plugin warnings report categories only, not raw stderr or error bodies.
- Set `cliToolName` (default `subagent_cli`) to empty to keep only the legacy
  tool. Empty legacy `toolName` continues to disable all tool registrations.
- Offline tests: `node --import ./test/resolve-hook.mjs --test test/*.test.mjs`.
  The tests mock the new subprocesses and use a local fake ACP agent. CLI flags
  checked against `--help` for Codex 0.167.0 and Claude Code 2.1.332, not live
  model calls. Older versions may reject these controls; do not strip them.

### 兼容过渡：目标项目名 `dsh-plugin-subagent-cli`

当前远端仍叫 `dsh-plugin-subagent-droid`，本地仓库、包名、补丁入口、客户端命名空间、
Cordis 行 ID、provider、`FACTORY_API_KEY` 和旧工具都原地保留。已有安装可继续使用旧路径，
无需搬迁凭据；不要并行启用两个副本。当前只更改显示名称和增加通用入口。

正式迁移需另行授权：① 先为现有版本保留可回滚的安装源和配置备份；② 在托管平台改名后，
以 `dsh-plugin-subagent-cli` 新建同名检出，保留旧检出供原安装使用；③ 在新检出中同步包名、
补丁的包引用、客户端模块 ID 和资源引用，保留原配置键、凭据引用、工具别名和稳定行 ID；
④ 在隔离 profile 验证安装、升级和回退；⑤ 逐个 profile 停用旧包后再切到新包，确认设置、
旧工具和通用工具均正常后才退役旧入口。失败时停用新包，恢复旧包和原配置，不删除密钥。

## Factory Droid compatibility

`dsh-plugin-subagent-droid` lets DSH agents delegate standalone tasks to the
local [Factory Droid](https://docs.factory.ai) CLI through a `subagent_droid`
tool. Each call starts `droid exec --output-format acp` in the delegated
working directory, sends the task over the Agent Client Protocol, and returns
Droid's final answer. Droid's intermediate messages and tool calls stay out of
the parent conversation.

The plugin uses only the official CLI. It does not call Factory APIs itself or
imitate the CLI.

## Tool

`subagent_droid` takes `description`, `prompt`, and optional `cwd`, `name`,
`model`, and `reasoning_effort`. `model` is a Droid model id such as
`claude-opus-5-5`, `claude-opus-5`, `claude-fable-5.2`, or `auto`;
`reasoning_effort` is one of the levels that model offers (`low`, `medium`,
`high`, …). Omitted values fall back to the plugin's `model` and
`reasoningEffort` settings, then to Droid's defaults. `droid exec --model` is
ignored in ACP mode, so the plugin switches the session's model and effort
after it is created. An id Droid does not offer fails the run before any work
starts.

When the plugin starts (and again once a key is first saved, if none was
available), it opens one Droid ACP session without a prompt, reads the offered
models, and closes it. This makes no model call. The tool description then
lists every non-deprecated model as `id rate [efforts]`, with `*` marking each
model's default effort. The list is cached until the plugin reloads (disable
and enable it after a Droid update). If the read fails, the tool still works
and shows example ids instead. Set `modelCatalog: false` to skip it. The tool returns at once; the final answer arrives as a completion
notice.

## Requirements

- `droid` on the `PATH` of the DSH process (tested with Droid CLI 1.26.0).
- A Factory API key. Save it in **Settings → CLI subagents**. The key is
  stored in the DSH credential store and passed to droid as `FACTORY_API_KEY`
  only when a run starts. Without a saved key, `FACTORY_API_KEY` from the DSH
  launch environment is used. The DSH subprocess layer removes credential-like
  variables from the environment, so the plugin passes the key explicitly.

## Permissions

Droid asks before acting. The plugin answers under the parent Session's DSH
policy (`permission: dsh`, the default):

| Droid request | Answer |
| --- | --- |
| read, search, think | allowed |
| fetch | allowed |
| edit / delete / move, Session in `workspace-write`, every named path inside the workspace or an extra writable root | allowed |
| anything in `danger-full-access` | allowed |
| everything else (commands, edits outside the workspace, read-only Session) | asks DSH approval; denied when it is rejected, unavailable, or the parent turn has ended |

Approvals use the DSH approval service, so they show up wherever DSH approvals
already do, including connected answerers such as Feishu. An approval needs an
open parent turn. A Droid request that arrives after the parent agent has
ended its turn is denied, and the result explains why.

Allowed answers use Droid's one-time option (`allow_once`), so Droid never keeps
a lasting grant from DSH.

Other policies: `reject` allows only read, search, and think requests and
denies the rest; `allow` approves every request.

The droid process itself is not run inside the DSH file sandbox. The policy
above controls what Droid asks permission for; it does not confine Droid at the
OS level.

## Configuration

| Field | Default | Meaning |
| --- | --- | --- |
| `command` | `droid` | Droid executable |
| `toolName` | `subagent_droid` | Model-facing tool name; empty registers no tool |
| `modelCatalog` | `true` | Read Droid's model list at startup for the tool description |
| `model` | empty | Default Droid model id; empty uses Droid's default |
| `reasoningEffort` | empty | Default reasoning effort; empty uses the model default |
| `extraArgs` | `[]` | Extra `droid exec` arguments |
| `permission` | `dsh` | `dsh`, `reject`, or `allow` |
| `apiKeyRef` | `FACTORY_API_KEY` | Credential reference for the key |
| `droidMode` | `normal` | Droid ACP session mode set before the task. Droid starts ACP sessions in `auto-medium`, which runs edits and medium-risk commands without asking; `normal` auto-approves only reads, so every other action reaches the permission policy above. Startup fails when Droid does not offer the mode. Empty keeps Droid's default |

## Droid limitations

- Text prompts only; images in the task are dropped.
- Each call is one fresh Droid session; follow-up messages are not supported.
- No agent presets or structured output.
- Only Droid's final answer is returned; its intermediate tool calls are not shown.
