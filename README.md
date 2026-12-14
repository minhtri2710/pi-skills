# Pi Config and Skills Catalog

Pi extensions: `/config` toggles skills, extensions, tools and MCP servers; the skill catalog extension removes skill descriptions from the model context by default while retaining slash discovery and explicit `/skill:name` calls. It also offers an on-demand `skill_search` tool and conservative automatic loading when the prompt matches at least two non-generic terms including at least one term from the skill name.

## Install

```sh
pi install /path/to/pi-config
```

Restart Pi after installing, or load for one run:

```sh
pi --extension /path/to/pi-config
```

## Use

- At the start of a message, type `/` or `/fragment` for Pi's native slash-command menu. After ordinary text, type a slash token such as ` /fragment` at the cursor to filter skill names available for explicit `/skill:name` invocation, including in the middle of a line. Select a result to insert `/skill:name`.
- Run `/config` for tabs of on/off lists. Tab and Shift+Tab switch tabs, typing filters, Enter or Space toggles, Esc closes.
  - Skills and Extensions: saved as `+path` or `-path` entries in the settings that declare them, the way `pi config` does. Pi reloads when `/config` closes.
  - Tools: this session only, kept on resume. Other extensions can change tools too, so this is not a permission.
  - MCP: sets `enabled` in `~/.pi/agent/mcp.json` or, in a trusted project, `.pi/mcp.json`. ON means enabled, not connected.
- Run `/skills on` or `/skills off` to show or hide the skill catalog metadata in the model context.
- When the catalog is hidden, Pi can call `skill_search` with `queries`, a list of phrasings or skill names, to match installed skill names and descriptions and load `SKILL.md` content. Each query is ranked on its own and the results merge rank by rank, so every query keeps its best match; a skill several queries match appears once. Each match returns its name, description and `filePath`; a caller that gets only the structured matches (as from code mode) reads the chosen skill's `filePath`. A normal prompt matching at least two non-generic words (including at least one word in the skill name) also loads the top matching skill as a hidden session message.

A `/skill:name` written after ordinary text is expanded as if it began the message, but a message that starts with `/` is left to Pi: no `/skill:` mention in it is expanded.

Skills with `disable-model-invocation: true` are excluded from model-facing skill lists, but remain available for explicit `/skill:name` calls.

Search and automatic matching use exact word overlap, not semantic embeddings. Automatic loading requires at least two matching terms (with at least one in the skill name) and does not run for slash-command input. Combined `skill_search` output is limited to 24,000 characters across returned skills.

## Durable workers

While this extension is loaded, durable workers (pi-swarm workers, pi-teamwork tasks, the pi-orchestrator executor) can select a `skill_search` tool of the extension `workers.ext.pi-config-skills`. It runs the same search over the skills of the main session's latest turn, and a one-line prompt hint appears only while a worker's request offers the tool. It is offered, not forced: pi-teamwork's built-in roles and project orchestrator, and `run_workflow` agents that name no `tools`, get it by default; a custom pi-teamwork role or a task or agent with its own `tools` gets it only when it lists `skill_search`. While a worker is offered the tool, the one skill its task (its first message) matches by the main session's autoload rules leads that message in every request of its conversation, its SKILL.md cut at 12000 characters and chosen once per conversation, so the prompt cache prefix does not move. It registers through pi-durable-shared's worker-extension registry and is withdrawn when the session shuts down. On `/reload` it stays registered for 5 seconds: the reloaded instance's registration replaces it without a gap, and when the reload disabled this extension, it is withdrawn once that time passes.

Run tests with `npm test` from this directory.
