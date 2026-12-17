# Menu

Running `/cowboy` opens an interactive menu for inspecting agents, spawning tasks manually, and changing settings. You can also jump straight to specific screens with the CLI subcommands listed in [Commands](../README.md#commands). Most settings in the menu write to the keys documented in [Configuration](Configuration.md).

## `/cowboy` - Agents (main screen)

The main menu opens with the title `Agents`.

| Row               | What it does                                                                      |
| ----------------- | --------------------------------------------------------------------------------- |
| `Model overrides` | Opens the `Model Settings` screen.                                                |
| `Orchestrator`    | Sets the orchestrator template used when a spawn does not specify one.            |
| `Agent`           | Sets the default agent template used when `cowboy_agent` omits `agent_type`.      |
| `Status`          | Opens the `Status` screen (same as `/cowboy status`).                             |
| `Spawn agent`     | Opens the manual spawn wizard (same as `/cowboy spawn`).                          |
| `Settings`        | Opens the `Settings` screen.                                                      |
| `Enabled`         | Turns `pi-cowboy` on or off. See [Turning pi-cowboy off](#turning-pi-cowboy-off). |

The `Agent` row on this screen sets the default template for tool calls that omit `agent_type`. To pick a template for a single manual run, use the `Type` row in `Spawn Options` (`/cowboy spawn`).

### Turning pi-cowboy off

Running `/cowboy disable` (or flipping `Enabled` to `OFF`) unloads the cowboy tools for the session and collapses the main menu to the `Enabled` switch alone. Agents that are already running continue working in the background, and `/cowboy worktree` remains available.

Run `/cowboy enable` or flip `Enabled` back to `ON` to restore the tools and menu.

## `/cowboy` > `Model overrides`

Opens the `Model Settings` screen. Each row displays the configured model and thinking level as `model · level`. Selecting a model prompts immediately for its thinking level, saving both values to the chosen configuration layer (`session`, `global`, or `project`). Non-global values display a `[session]` or `[project]` tag adjacent to the overridden field, or at the end of the row if both fields originate from that layer. A thinking level inherited from the parent session displays `[parent]` when no configuration layer names one.

| Row                                         | What it does                                                                                                                                                                                                      |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Pi Default Model`                          | Default model and thinking level for Pi-family launches (`pi`, `pig`, and `pi-bolt`). See [Model resolution](../README.md#model-resolution) and [`agent.defaultThinking`](Configuration.md#agentdefaultthinking). |
| `OpenCode Default Model`                    | Default model and thinking level for agents launched under `opencode`. See [`agent.defaultThinkingByHarness`](Configuration.md#agentdefaultthinkingbyharness).                                                    |
| `Claude Default Model`                      | Default model and thinking level for agents launched under `claude` (`anthropic/<alias>`). See [Model resolution](../README.md#model-resolution).                                                                 |
| `Codex Default Model`                       | Default model and thinking level for agents launched under `codex`.                                                                                                                                               |
| Per-type override rows                      | Grouped by resolved model ID. Each row shows the thinking level the spawn would use (with the layer that named it), then the layer its model key comes from. Selecting a type picks a new pair, as below.         |
| `Override another type...`                  | Adds a model and thinking level override for an agent type that currently inherits both.                                                                                                                          |
| `Clear all model and thinking overrides...` | Clears model and thinking overrides at the `session`, `global`, `project`, or `all` level. Shown only when at least one override is set.                                                                          |

Default rows for OpenCode, Claude, and Codex appear only when that harness's binary is installed on `PATH` in a supported version (`opencode` requires 2.x; older versions trigger a one-time notice at session start).

### Picking a pair

Selecting a default row, an agent type row, or an entry under `Override another type...` prompts sequentially for the configuration layer, the model, and the model's supported thinking level:

| Step                             | Description                                                                                                                                                                                                                                                           |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Session` / `Global` / `Project` | Target configuration layer for the model and thinking level.                                                                                                                                                                                                          |
| Model search                     | Available models from the harness catalog (plus previously configured models on Pi rows). Selecting `(none)` clears both model and thinking overrides at the chosen layer.                                                                                            |
| Level list                       | Thinking levels supported by the selected model, plus `None` to use the template, configured default, or parent session's level (on Pi rows). Selecting a model that does not support thinking controls skips this step and removes any existing token at that layer. |
| `Clear...`                       | Clears both overrides at the selected layer. Available only when at least one override exists at that layer.                                                                                                                                                          |

An agent type remains listed as long as an override exists for either its model or its thinking level at any layer.

## `/cowboy` > `Settings`

Opens the `Settings` screen.

| Row                    | What it does                                   |
| ---------------------- | ---------------------------------------------- |
| `Concurrency Settings` | Opens the `Concurrency Settings` screen.       |
| `Agent behavior`       | Opens the `Agent settings` screen.             |
| `System prompt`        | Opens the `System Prompt` screen.              |
| `Show cowboy 🤠`       | Toggles the cowboy status indicator on or off. |
| `Grazing 🐄`           | Toggles the grazing cows indicator on or off.  |

## `/cowboy` > `Settings` > `Concurrency Settings`

Caps how many agents can run at the same time. Every level is enforced independently, and a running agent occupies a slot in each limit that applies to it. See [`concurrency`](Configuration.md#concurrency).

| Row                               | What it does                                                                                                                                   |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `Default concurrency limit`       | Global limit applied to every running agent across all harnesses, providers, and models.                                                       |
| `Per-harness limits`              | Opens a list of harnesses to cap how many agents can run at once under each harness.                                                           |
| `Per-provider limits`             | Opens a harness picker, then lists that harness's providers so you can cap concurrent agents per provider.                                     |
| `Per-model limits`                | Opens a harness picker, then lists that harness's models so you can cap concurrent agents per model.                                           |
| `Clear all concurrency limits...` | Removes concurrency limits at the `session`, `global`, `project`, or `all` level. Shown only when at least one concurrency override is active. |

Each limit can be saved at the `session`, `global`, or `project` scope, and active overrides from the session or project layers display a `[session]` or `[project]` tag.

## `/cowboy` > `Settings` > `Agent behavior`

Opens the `Agent settings` screen, organized into three sections:

### Spawn defaults

| Row                       | What it does                                                                                                                                                                                                                                                                                                   |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Default harness`         | Harness used when an agent template omits `harness_type`. Lists all harnesses this machine can launch (built-ins found on `PATH` and registered plugin harnesses) while noting any missing built-ins. See [`agent.harnessType`](Configuration.md#agentharnesstype) and [`harness_type`](Agent%20Templates.md). |
| `Watchdog polling period` | How often live agents' panes are read to keep their reported phase current: `blocked` while an agent waits for you, `stalled` when it has been quiet with no undelivered report for the stall threshold. Blank turns polling off. See [`agent.watchdogInterval`](Configuration.md#agentwatchdoginterval).      |
| `Stall threshold`         | How long a live agent may look quiet with no undelivered report waiting before it reads as `stalled`, in seconds: at least `5`, `60` by default. A blank value is refused. See [`agent.stallThreshold`](Configuration.md#agentstallthreshold).                                                                 |

Default thinking levels are configured per model in the `Model Settings` screen, as available levels depend on the resolved model.

### Worktrees

| Row                        | What it does                                                                                                                                                                                                                     |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Worktree root`            | Directory where agent worktrees are created. Leave blank to use the default. See [`agent.worktreeRoot`](Configuration.md#agentworktreeroot).                                                                                     |
| `Worktree prefix`          | Prefix on generated worktree names (branch, directory, agent name). Leave blank for no prefix. See [`agent.worktreePrefix`](Configuration.md#agentworktreeprefix).                                                               |
| `Worktree materialization` | How new worktrees are populated: `copy-on-write` clones files from the parent working tree, while `checkout` runs a standard git checkout. See [`agent.worktreeMaterialization`](Configuration.md#agentworktreematerialization). |
| `Worktree checkout`        | Whether a new worktree starts clean at `HEAD` (`clean`) or carries uncommitted changes from the parent (`dirty`). See [`agent.worktreeCheckoutType`](Configuration.md#agentworktreecheckouttype).                                |

### Tools

| Row                      | What it does                                                                                                                            |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| `Disable default agents` | Skips the built-in agent types on the next session so only `.toml` templates from the user, shared, and project directories are loaded. |

## `/cowboy` > `Settings` > `System prompt`

Opens the `System Prompt` screen.

| Row                          | What it does                                                                                                                                                                    |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `System prompt mode`         | How the agent system prompt is built: `replace`, `inherit`, or `custom`. See [`agent.systemPromptMode`](Configuration.md#agentsystempromptmode).                                |
| `Create prompt file`         | Creates a starter `prompt.md` file. Shown only when `System prompt mode` is `custom` and the file does not exist yet.                                                           |
| `Include context files`      | Loads `AGENTS.md` context files from the project and `~/.pi/agent` into the agent prompt. See [`agent.includeContextFiles`](Configuration.md#agentincludecontextfiles).         |
| `Load skills implicitly`     | Gives Pi-family agents all available skills when their template omits `skills`. See [`agent.loadSkillsImplicitly`](Configuration.md#agentloadskillsimplicitly).                 |
| `Load extensions implicitly` | Gives Pi-family agents all available extensions when their template omits `extensions`. See [`agent.loadExtensionsImplicitly`](Configuration.md#agentloadextensionsimplicitly). |

## `/cowboy status` - Status

Lists every spawned, queued, and settled agent from the session. Selecting an agent opens the actions available for its current state:

| Action             | What it does                                                                                                                                                                                                                                                       |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `View shell`       | Focuses the agent's multiplexer terminal pane (available while the agent is running and after it settles).                                                                                                                                                         |
| `View result`      | Opens a scrollable viewer showing the report from a completed agent.                                                                                                                                                                                               |
| `View error`       | Opens a scrollable viewer showing the error message from a failed agent.                                                                                                                                                                                           |
| `Open result file` | Opens the agent's result file in the default application. Shown on macOS only, and only once the run has written a non-empty report.                                                                                                                               |
| `Merge`            | Merges the agent's branch into `main` (same as `merge_cowboy_branch`). Shown for a settled agent whose branch still holds commits `main` lacks, and retired once the merge lands.                                                                                  |
| `Handover`         | Hands an agent's session to another harness. Shown for every agent; a run that is still in flight is stopped first, after a confirmation. A harness that cannot export its own session is reported when you pick it. See [Handing over](#handing-over).            |
| `Export`           | Copies an agent's handover text to the clipboard, or writes it to a file you choose. Shown for an agent whose harness can export its own session; it works while the agent is still running. See [Exporting](#exporting).                                          |
| `Stop`             | Interrupts a running agent while keeping its pane, worktree, and branch intact (same as `stop_cowboy_agent`).                                                                                                                                                      |
| `Clean up`         | Closes the pane, removes the worktree, and deletes the branch once merged (same as `cleanup_cowboy_agent`). Keeps worktrees containing uncommitted changes and reports the reason; for retained worktrees, the menu offers an option to force removal (see below). |

Below the individual agents, the list displays bulk actions when applicable:

| Bulk action                     | What it does                                                                                             |
| ------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `Stop N active agent(s)`        | Stops all currently running agents.                                                                      |
| `Clean up N settled agent(s)`   | Cleans up all settled agents (completed, failed, and stopped). Running agents are never touched.         |
| `Clean up N completed agent(s)` | Cleans up only agents that completed without errors. Shown when at least one completed agent is present. |

If a cleanup keeps a worktree (for example, because of uncommitted changes), the reason is recorded on that agent's entry in the status list.

### Handing over

`Handover` opens a submenu of target harnesses. You will see a list of every harness that you can hand-over an agent's session to, and below them two transcript toggles, `Include thinking` and `Include tool calls`, unchecked by default: the quoted session carries only the user and assistant turns unless you ask for more. Enter or Space flips a toggle and hands nothing over; the selection applies to the target you pick afterwards.

A handover reads a finished session, so an agent that is still running has to end first. Picking `Handover` for one asks before anything happens; confirming stops the run (as `Stop` does) and then opens the target list, and declining leaves the agent running. An agent that is still queued, or ended before it launched, has no session and is reported as such. When no other harness is available, the menu reports that instead of opening an empty list.

### Exporting

`Export` reads the agent's session without stopping, archiving, or relaunching anything, so it works while the agent is still running. It offers two destinations:

- `Export to clipboard` copies the handover text.
- `Export to file` opens an editable path, prefilled with the default below.

Below the two destinations are the same transcript toggles a handover offers, `Include thinking` and `Include tool calls`, unchecked by default. Enter or Space flips one and reads nothing; the selection is kept when you step back from the path field or an overwrite prompt, and applies to whichever destination you pick.

An agent whose harness cannot export its own session has no `Export` row. The exported text is the same handover text a handover would give the next harness: the run's session, quoted, with the chain that led to it.

#### Export path

```text
/tmp/<worktree name>-<harness>-<session id>.md
```

- `<worktree name>`: the final component of the agent's worktree path, or `main-<agent id>` for an agent that ran in the parent working directory.
- `<harness>`: the harness that ran the session.
- `<session id>`: the id that harness gave the session.

Each field has every character outside `A-Za-z0-9._-` replaced with `-`, so a worktree at `…/worktrees/cow-fix-login-abcd1234` appears as `cow-fix-login-abcd1234`. The file's contents keep every id verbatim.

The path is only a suggestion: edit it before pressing Enter to write anywhere else. If a file already exists there, the menu asks before replacing it, and declining returns to the path field. A write that fails — a missing directory, a permission error — reports the error and leaves the field open with your path, so you can correct it.

### Forcing cleanup

Cleanup normally refuses to remove any worktree that cannot be verified as safe to delete, such as one with uncommitted changes or an unverifiable state. The status menu is the only place you can override this refusal; the `cleanup_cowboy_agent` tool never forces removal.

When cleaning up an individual agent, the menu attempts standard cleanup first. If cleanup is refused due to uncommitted changes or unverified states, the menu prompts whether to force the removal. Declining the prompt reports the safety checks that prevented deletion. Bulk cleanup runs synchronously within the menu; navigation remains paused until the operation finishes.

## `/cowboy spawn` - Spawn Options

Opens the manual spawn wizard (`Spawn Options`).

| Row              | What it does                                                                                                                                                                                                                                                                                                                                                                              |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Spawn`          | Prompts for the worktree name (if `New worktree` is selected) and the task prompt, then launches the agent.                                                                                                                                                                                                                                                                               |
| `Type`           | Agent template to use for this spawn.                                                                                                                                                                                                                                                                                                                                                     |
| `Harness`        | Harness that launches this agent, defaulting to the template's `harness_type` and then [`agent.harnessType`](Configuration.md#agentharnesstype). Changing it re-seeds `Model` and `Thinking level` from that harness's defaults, because a model key and a level belong to the harness that runs them.                                                                                    |
| `Model`          | Model override for this spawn.                                                                                                                                                                                                                                                                                                                                                            |
| `Background`     | `ON` returns immediately and runs in the background; `OFF` waits for the result in the current turn.                                                                                                                                                                                                                                                                                      |
| `Fork session`   | `Yes` forks the parent session's conversation context into the spawned agent.                                                                                                                                                                                                                                                                                                             |
| `Orchestrate`    | `auto` (the default) has the agent write its result file once, when the task ends, unless other instructions tell it to update the file as it goes. `manual` still names the result file but has the agent write it only when the user explicitly asks; the spawn stays tracked and unsettled until it reports or is stopped. The selected orchestrator's guidance applies in both modes. |
| `Worktree`       | Chooses where the agent works (shown only when inside a Git repository).                                                                                                                                                                                                                                                                                                                  |
| `Base branch`    | The base branch, by default it is the active branch in the active worktree (shown only when `Worktree` is `New worktree`).                                                                                                                                                                                                                                                                |
| `Thinking level` | Reasoning effort for this spawn. The list follows the selected harness's model, and `None` uses the template, configured default, or parent session's level. See [`agent.defaultThinking`](Configuration.md#agentdefaultthinking) and [`thinking`](Agent%20Templates.md).                                                                                                                 |
| `Description`    | Short label shown in the status list. If left blank, `pi-cowboy` derives one from the first line of the prompt.                                                                                                                                                                                                                                                                           |

The `Worktree` row offers:

| Choice                 | What it does                                                                                                                        |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `New worktree`         | Creates a dedicated worktree and branch using the name you enter after selecting `Spawn`.                                           |
| `Inherits parent cwd`  | Runs the agent directly in the parent session's working directory.                                                                  |
| Existing worktree rows | Runs the agent inside an existing linked worktree without taking ownership of it. Each row shows the worktree's checked-out branch. |

The new branch still takes its own name (`cow-<task>-<id>`, or the name you type); `Base branch` only decides which commit it starts from. A base other than the main checkout's current branch is checked out by git itself, so nothing uncommitted from the parent working tree is carried over.

## `/cowboy worktree`

Creates a standalone Git worktree under `agent.worktreeRoot` and opens a dedicated multiplexer workspace, tab, and shell pane for it without launching an agent.

You can pass the name inline (`/cowboy worktree my-branch`) or enter it when prompted, then pick a checkout mode (`clean` or `dirty`). Because no agent is attached, this worktree does not appear in `/cowboy status` and is not removed by `cleanup_cowboy_agent`.
