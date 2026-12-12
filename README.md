# DSH Droid subagent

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
- A Factory API key. Save it in **Settings → Droid subagent**. The key is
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

## Limitations

- Text prompts only; images in the task are dropped.
- Each call is one fresh Droid session; follow-up messages are not supported.
- No agent presets or structured output.
- Only Droid's final answer is returned; its intermediate tool calls are not shown.
