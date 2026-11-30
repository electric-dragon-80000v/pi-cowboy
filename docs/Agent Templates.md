# Agent Templates

An agent template is a `.toml` file that defines a reusable specialist agent with its own system prompt, model, harness, and tool permissions.

Here is a minimal template that defines a read-only release notes writer for Pi:

```toml
name = "release-notes"
display_name = "Release Notes"
description = "Prepares release notes for this repository."
system_prompt = '''
You prepare release notes for this repository. Read the history and tags
(git log, git tag) and report the changes as a message.
'''

[harness.pi]
model = "anthropic/claude-sonnet-4"
tools = ["read", "bash", "grep", "find"]
```

## File locations

`pi-cowboy` scans four directories for `.toml` agent templates at session start:

- Extension built-ins: `agents/` inside the `pi-cowboy` package
- User: `<agent dir>/agents/` (`~/.pi/agent/agents/` by default, or overridden by `PI_CODING_AGENT_DIR`)
- Shared: `<project>/.agents/agents/` (loaded only when the project is trusted)
- Project: `<project>/.pi/agents/` (loaded only when the project is trusted)

Because directories are scanned at session start, a new template file appears in the pickers on your next `pi` session.

`agent.defaultAgentType` may name a registered template, or an absolute path to a `.toml` file (`~/` is expanded). A name always wins: the file is read only when the value names no template this session registered, so a project that defines its own template under that name still overrides it. The path is injected only when it names an existing file. A file loaded this way is registered under the value the setting holds and is not offered in the type pickers — it is the configured value, not a discovery entry. When the value resolves nothing — an unknown name, a missing path, a relative path — the session reports `Selected agent type "…" could not be found. Falling back to general-purpose.` once, at start, as it loads the templates, and spawns use `general-purpose`. The Agents menu's `Agent` row shows that value in force, so the row reads as what a spawn will use rather than as the missing selection. Because a path is machine-specific, it belongs in the global config only.

Every template file must define a `name`. `pi-cowboy` skips any file that is missing `name`, contains invalid TOML, or includes an unrecognized key, and prints a one-line warning. A file named by `agent.defaultAgentType` is held to the same rules, and one it can read but not use is reported at startup with the reason instead of being skipped quietly.

## Merging across layers

Templates are matched across directories by `name`, with higher layers overriding lower ones in this order:

`default` < `extension` < `user` < `shared` < `project`

When two layers define a template with the same `name`, `pi-cowboy` merges them field by field: any field set in the higher layer replaces the lower layer's value, while omitted fields are inherited from the lower layer.

For example, if the extension ships a `release-notes` template and you create `~/.pi/agent/agents/release-notes.toml` with only a new description:

```toml
# ~/.pi/agent/agents/release-notes.toml
name = "release-notes"
description = "Prepares release notes for this repository."
```

The merged template uses your `description` and keeps the extension template's `system_prompt` and `[harness]` settings. Fields are never concatenated; setting a field replaces the inherited value outright.

The only exception to field-by-field inheritance is the pair of identity fields, `display_name` and `description`. Because those two fields label the template in the UI, an override file replaces both of them at once: if your override omits `display_name`, it falls back to `name`, and if it omits `description`, the description becomes empty (`""`).

## Fields

### Top-level fields

| Field                    | Type                   | Default                      | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------ | ---------------------- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `name`                   | string (required)      | (required)                   | Template identifier used in `cowboy_agent` calls and layer merging.                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `display_name`           | string                 | `name`                       | Label shown in the `/cowboy` menu.                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `description`            | string                 | `""`                         | Short summary of what the agent does.                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `system_prompt`          | string                 | inherited                    | Instructions for the agent. Omit to inherit from a lower layer; set to `""` to clear an inherited prompt.                                                                                                                                                                                                                                                                                                                                                                                              |
| `harness_type`           | harness ID             | `agent.harnessType`          | Harness used to launch this agent: `"pi"`, `"pig"`, `"pi-bolt"`, `"opencode"`, `"codex"`, `"claude"`, or a harness ID registered by a plugin ([Plugins](Plugins.md)). Unlike the global config default, an explicit template harness never falls back to `"pi"`. If a template names an unregistered harness, pi-cowboy skips it with a warning. If it names a registered harness that the machine cannot launch, pi-cowboy retains the template and falls back to an available harness at spawn time. |
| `worktree_checkout_type` | `"clean"` \| `"dirty"` | `agent.worktreeCheckoutType` | Whether a new worktree starts at `HEAD` (`"clean"`) or carries the parent's uncommitted work (`"dirty"`). See [`agent.worktreeCheckoutType`](Configuration.md#agentworktreecheckouttype).                                                                                                                                                                                                                                                                                                              |
| `hidden`                 | boolean                | `false`                      | Hide this template from the `agent_type` list in the UI and tool description while still allowing direct calls by `name`.                                                                                                                                                                                                                                                                                                                                                                              |

### Shared harness settings (`[harness]`)

Settings placed directly under `[harness]` apply regardless of which harness launches the agent:

| Field                   | Type    | Default                     | Description                                                                                                     |
| ----------------------- | ------- | --------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `include_context_files` | boolean | `agent.includeContextFiles` | Whether the agent's staged system prompt includes `AGENTS.md` context files from the project and `<agent dir>`. |

### Harness family sections

Because each harness family has its own model catalog, CLI flags, and tool names, model and tool settings are scoped under `[harness.<family>]`. When an agent launches, it reads only the section for its own harness family:

- `[harness.pi]` applies to the Pi family (`pi`, `pig`, and `pi-bolt`).
- `[harness.opencode]` applies to `opencode`.
- `[harness.codex]` applies to `codex`.
- `[harness.claude]` applies to `claude`.

A template can include configuration sections for multiple harness families. For backward compatibility, `[harness.pi]` keys (including `thinking`) may also be declared directly under `[harness]`. Top-level `[harness]` keys apply solely to the Pi family. If a key is defined in both locations, `[harness.pi]` takes precedence.

Each family's `thinking` token passes to the target harness without translation. Levels set in template sections take precedence below the per-type configuration layers described in [Thinking levels](Configuration.md#thinking-levels).

#### Env overrides

Every family table also accepts an `env` sub-table of variables the spawn carries in addition to the pane's environment:

```toml
[harness.codex.env]
MY_FLAG = "1"
```

Pi's table is also loadable flat as `[harness].env`, like every other Pi key; when both spellings set a variable, `[harness.pi.env]` wins.

Variables merge per key across template layers, and the template's value wins over the same variable in the machine's `harness.<id>.env` (see [Configuration](Configuration.md#harnessidenv)). If a variable name is reserved (`PATH`, `NODE_OPTIONS`, any `HERDR_*` prefix, or a name set by the family's launcher) or if a value contains a control character, `pi-cowboy` rejects the template with an error naming the variable. The values themselves reach the child through a staged file, never through the command line typed into the pane.

#### `[harness.pi]`

| Field            | Type                | Default                          | Description                                                                                                                          |
| ---------------- | ------------------- | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `model`          | string              | unset                            | Model from Pi's catalog as `"provider/model-id"`. See [Model keys](Configuration.md#model-keys) for precedence.                      |
| `thinking`       | thinking level      | `agent.defaultThinking`          | Reasoning effort: `"off"`, `"minimal"`, `"low"`, `"medium"`, `"high"`, `"xhigh"`, or `"max"`.                                        |
| `tools`          | string[]            | all tools                        | Allowlist of Pi tool names (for example, `["read", "bash", "grep", "find"]`).                                                        |
| `exclude_tools`  | string[]            | none excluded                    | Blocklist of Pi tool names. Set either `tools` or `exclude_tools`; if both are set, `tools` wins.                                    |
| `skills`         | boolean or string[] | `agent.loadSkillsImplicitly`     | `true` loads all Pi skills, `false` loads none, or a list of skill names loads only those skills (name, description, and file path). |
| `inlined_skills` | string[]            | `[]`                             | Skill names whose full Markdown contents are inlined directly into the agent's system prompt.                                        |
| `extensions`     | boolean or string[] | `agent.loadExtensionsImplicitly` | `true` loads all Pi extensions, `false` loads none, or a list of extension names loads only those extensions.                        |

#### `[harness.opencode]`

| Field           | Type     | Default                                   | Description                                                                                                                                                                                                          |
| --------------- | -------- | ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `model`         | string   | unset                                     | Model from opencode's catalog as `"provider/model-id"`. See [Model keys](Configuration.md#model-keys) for precedence.                                                                                                |
| `variant`       | string   | `agent.defaultThinkingByHarness.opencode` | Reasoning effort variant, appended to the model key as `"provider/model#variant"`. Because variants are catalog members of a specific model, setting `variant` without specifying `model` causes the launch to fail. |
| `tools`         | string[] | all tools                                 | Allowlist of opencode permission actions (for example, `["bash", "edit"]`).                                                                                                                                          |
| `exclude_tools` | string[] | none excluded                             | Blocklist of opencode permission actions. Set either `tools` or `exclude_tools`; if both are set, `tools` wins.                                                                                                      |

#### `[harness.codex]`

codex accepts no tools flag, so this section carries no tool pair.

| Field      | Type   | Default                                | Description                                                                                                                                                                 |
| ---------- | ------ | -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `model`    | string | unset                                  | Model from codex's catalog as `"provider/model-id"`. See [Model keys](Configuration.md#model-keys) for precedence.                                                          |
| `thinking` | string | `agent.defaultThinkingByHarness.codex` | Reasoning effort, passed as `model_reasoning_effort` in codex's own vocabulary (for example, `"minimal"`, `"low"`, `"medium"`, `"high"`, `"xhigh"`, `"max"`, or `"ultra"`). |

#### `[harness.claude]`

| Field           | Type     | Default                                 | Description                                                                                                                                                        |
| --------------- | -------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `model`         | string   | unset                                   | Model from claude's catalog as `"anthropic/<alias>"`; the launch passes the bare alias to `--model`. See [Model keys](Configuration.md#model-keys) for precedence. |
| `thinking`      | string   | `agent.defaultThinkingByHarness.claude` | Reasoning effort, passed as `--effort`: `"low"`, `"medium"`, `"high"`, `"xhigh"`, or `"max"`.                                                                      |
| `tools`         | string[] | all tools                               | Allowlist of claude tool names (for example, `["Bash", "Read"]`), passed to `--tools` exactly as written.                                                          |
| `exclude_tools` | string[] | none excluded                           | Blocklist of claude tool names, passed to `--disallowedTools`. Set either `tools` or `exclude_tools`; if both are set, `tools` wins.                               |
