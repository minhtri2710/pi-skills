# pi-config reference

For people who already use pi-config and want the details. New here? Start with the [README](../README.md).

## Words used here

- **Skill**: a folder of instructions (`SKILL.md`) for one kind of task.
- **Skill catalog**: the list of skill names and descriptions Pi puts in the model's instructions.
- **Worker**: an agent started by pi-swarm, pi-teamwork or pi-orchestrator.

## The /config screen

- Skills and Extensions: saved as `+path` or `-path` entries in the settings that declare them, the way `pi config` does. Pi reloads when `/config` closes.
- Tools: this session only, kept on resume. Other extensions can change tools too, so this is not a permission.
- MCP: sets `enabled` in `~/.pi/agent/mcp.json` or, in a trusted project, `.pi/mcp.json`. ON means enabled, not connected.

The user-wide `mcp.json` is in Pi's agent folder, so it follows `PI_CODING_AGENT_DIR`.

## Naming a skill

At the start of a message, `/` opens Pi's own command menu. Later in a message, type ` /` and part of a name to filter skill names, then pick one to insert `/skill:name`.

A `/skill:name` written after ordinary text is expanded as if it began the message, and so is one after a leading `/skill:name`, which Pi expands itself. A message that starts with any other `/` command is left to Pi: no `/skill:` mention in it is expanded.

Skills with `disable-model-invocation: true` are excluded from model-facing skill lists, but remain available for explicit `/skill:name` calls.

## Search and automatic loading

When the catalog is hidden, Pi can call `skill_search` with `queries`, a list of phrasings or skill names, to match installed skill names and descriptions and load `SKILL.md` content. Each query is ranked on its own and the results merge rank by rank, so every query keeps its best match; a skill several queries match appears once.

Each match returns its name, description and `filePath`; a caller that gets only the structured matches (as from code mode) reads the chosen skill's `filePath`. A normal prompt that names a skill closely enough (see below) also loads the top matching skill as a hidden session message.

Search and automatic matching use word overlap, not semantic embeddings; a plural matches its singular, and single letters and common small words are ignored. Automatic loading requires at least two matching terms, at least one in the skill name, within four consecutive words; in a prompt of more than 30 words, two of them in the skill name. Words in paths, URLs and fenced code blocks do not count, and it does not run for slash-command input. It errs towards loading nothing: a skill with a one-word name is not autoloaded by a long prompt, so name it with `/skill:name`.

Combined `skill_search` output is limited to 24,000 characters across returned skills. Each query's best match gets a share of it: a skill longer than its share is cut, with the call that reads on. With more queries than there is room for (some dozens), only the first ones' matches are returned.

## Workers

While this extension is loaded, durable workers (pi-swarm workers, pi-teamwork tasks, the pi-orchestrator executor) can select a `skill_search` tool of the extension `workers.ext.pi-config-skills`. It runs the same search over the skills of the main session's latest turn, and a one-line prompt hint appears only while a worker's request offers the tool.

It is offered, not forced: pi-teamwork's built-in roles and project orchestrator, and `run_workflow` agents that name no `tools`, get it by default; a custom pi-teamwork role or a task or agent with its own `tools` gets it only when it lists `skill_search`. While a worker is offered the tool, the one skill its task (its first message) matches by the main session's autoload rules leads that message in every request of its conversation, its SKILL.md cut at 12000 characters and chosen once per conversation, so the prompt cache prefix does not move.

It registers through pi-durable-shared's worker-extension registry and is withdrawn when the session shuts down. On `/reload` it stays registered for a minute: the reloaded instance's registration replaces it without a gap, and when the reload disabled this extension, it is withdrawn once that time passes.

## Working on pi-config

Run `npm install --legacy-peer-deps`, then `npm run typecheck` and `npm test`.
