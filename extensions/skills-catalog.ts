import { CustomEditor, type ExtensionAPI, type ExtensionContext, type ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { EditorComponent } from "@earendil-works/pi-tui";
import { addSkillCatalogHint, expandSkillTokens, findAutoloadSkill, getAutoloadedSkills, getLastState, loadSkill, registerWorkerSkills, searchSkills, SKILL_AUTOLOAD, SKILL_SEARCH_DESCRIPTION, SKILL_SEARCH_HINT, skillSearchParameters, skillSearchOutput, STATE_ENTRY } from "./skills-catalog-core.ts";

/** How long after a reload this instance's worker extension stays registered: a next instance replaces it sooner; none does when the reload disabled the extension. */
export const RELOAD_GRACE_MS = 5_000;

/** What Pi's editor offers beyond the EditorComponent contract; `tryTriggerAutocomplete` is private in its types. */
type AutocompleteEditor = EditorComponent & { getCursor(): { line: number; col: number }; getLines(): string[]; isShowingAutocomplete(): boolean; tryTriggerAutocomplete(): void };

const isAutocompleteEditor = (editor: EditorComponent): editor is AutocompleteEditor => ["getCursor", "getLines", "isShowingAutocomplete", "tryTriggerAutocomplete"].every((method) => typeof (editor as unknown as Record<string, unknown>)[method] === "function");

function isFuzzyMatch(query: string, value: string) {
	let index = 0;
	for (const character of query) {
		index = value.indexOf(character, index);
		if (index === -1) return false;
		index++;
	}
	return true;
}

function findSlashToken(text: string) {
	const token = text.match(/\/[^\s]*$/u)?.[0];
	if (!token) return undefined;
	const index = text.length - token.length;
	if (index > 0 && !/[\s([{<]/u.test(text[index - 1])) return undefined;
	return { token, index };
}

function installSkillsAutocompleteEditor(ui: ExtensionUIContext) {
	const existingFactory = ui.getEditorComponent();
	ui.setEditorComponent((tui, theme, keybindings) => {
		const base: EditorComponent = existingFactory
			? existingFactory(tui, theme, keybindings)
			: new CustomEditor(tui, theme, keybindings);
		// An editor from another extension may lack Pi's autocomplete methods: it stays as it is.
		if (!isAutocompleteEditor(base)) return base;
		const editor = base;
		const handleInput = editor.handleInput.bind(editor);
		editor.handleInput = function (this: AutocompleteEditor, data: string) {
			const previousText = this.getText();
			handleInput(data);
			if (this.getText() === previousText) return;

			const { line, col } = this.getCursor();
			const beforeCursor = (this.getLines()[line] ?? "").slice(0, col);
			const command = findSlashToken(beforeCursor);
			// Pi opens its own slash menu only at the start of the first line; anywhere else the skill menu is ours.
			if (!command || (line === 0 && !beforeCursor.slice(0, command.index).trim())) return;
			if (!this.isShowingAutocomplete()) this.tryTriggerAutocomplete();
		};
		return editor;
	});
}

export default function skillsCatalog(pi: ExtensionAPI) {
	let catalogEnabled = false;
	let skillsIndex: { name: string; description: string; filePath: string; disableModelInvocation?: boolean }[] = [];
	// Read when a suggestion is asked for: skills found by resources_discover arrive after session_start, or fall back to skillsIndex when enableSkillCommands is false.
	const skillSlashCommands = () => {
		const registered = pi.getCommands().filter((command) => command.source === "skill").map((command) => command.name.slice("skill:".length));
		return registered.length > 0 ? registered : skillsIndex.map((skill) => skill.name);
	};
	let autocompleteEditorInstalled = false;

	pi.on("before_agent_start", async (event, ctx) => {
		const branch = ctx.sessionManager.getBranch();
		catalogEnabled = getLastState(branch);
		const skills = event.systemPromptOptions.skills ?? [];
		skillsIndex = skills;
		if (catalogEnabled && event.systemPromptOptions.sections.skills) {
			event.systemPromptOptions.sections.skills = addSkillCatalogHint(event.systemPromptOptions.sections.skills);
		}
		if (!catalogEnabled) {
			delete event.systemPromptOptions.sections.skills;
			event.systemPromptOptions.skills = [];
			event.systemPromptOptions.sections.skill_search = SKILL_SEARCH_HINT + " Skill names and descriptions are not included in the prompt.";

			// Only a user prompt carries text to match; custom-message runs (for example job notices) have none.
			if (event.messageType === "user" && skills.length > 0) {
				const autoloadedSkills = new Set(getAutoloadedSkills(branch));
				const match = findAutoloadSkill(event.prompt, skills.filter((skill) => !skill.disableModelInvocation && !autoloadedSkills.has(skill.name)));
				if (match) {
					try {
						return {
							message: {
								customType: SKILL_AUTOLOAD,
								content: await loadSkill(match.skill),
								display: false,
								details: { skill: match.skill.name, score: match.score },
							},
						};
					} catch {
						return;
					}
				}
			}
			return;
		}
	});

	pi.on("context_with_system", (event) => {
		if (catalogEnabled) return;
		for (const message of event.messages) {
			if (message.role === "system" && message.sections?.skills) message.sections.skills = null;
		}
		return { messages: event.messages };
	});

	function restoreState(ctx: ExtensionContext) {
		const branch = ctx.sessionManager.getBranch();
		catalogEnabled = getLastState(branch);
	}

	pi.on("session_start", (_event, ctx) => {
		skillsIndex = [];
		offerWorkerSkills();
		restoreState(ctx);
		if (autocompleteEditorInstalled) return;
		if ((ctx.mode !== undefined && ctx.mode !== "tui") || (ctx as { hasUI?: boolean }).hasUI === false || !ctx.ui?.addAutocompleteProvider) return;
		ctx.ui.addAutocompleteProvider((current) => ({
			...current,
			async getSuggestions(lines, cursorLine, cursorCol, options) {
				const beforeCursor = (lines[cursorLine] ?? "").slice(0, cursorCol);
				const command = findSlashToken(beforeCursor);
				if (!command) return current.getSuggestions(lines, cursorLine, cursorCol, options);

				const prefix = command.token.toLowerCase();
				const query = prefix.slice(1).replace(/^skill:/u, "");
				const matched = skillSlashCommands()
					.filter((name) => isFuzzyMatch(query, name.toLowerCase()))
					.sort((left, right) => Number(!left.toLowerCase().startsWith(query)) - Number(!right.toLowerCase().startsWith(query)) || left.localeCompare(right));
				const existing = await current.getSuggestions(lines, cursorLine, cursorCol, options);
				if (matched.length === 0) return existing;
				const completions = matched.map((name) => ({ value: `skill:${name}`, label: `skill:${name}` }));
				const values = new Set(existing?.items.map((item) => item.value) ?? []);
				return { items: [...(existing?.items ?? []), ...completions.filter((item) => !values.has(item.value))], prefix };
			},
			applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
				if (!item.value.startsWith("skill:")) return current.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
				const line = lines[cursorLine] ?? "";
				const beforeCursor = line.slice(0, cursorCol);
				const command = findSlashToken(beforeCursor);
				if (!command) return current.applyCompletion(lines, cursorLine, cursorCol, item, prefix);

				const start = command.index;
				const afterCursor = line.slice(cursorCol);
				const tokenSuffix = afterCursor.match(/^[\p{L}\p{N}_:-]*/u)?.[0] ?? "";
				const afterToken = afterCursor.slice(tokenSuffix.length);
				const completed = `/${item.value}`;
				const separator = afterToken.length === 0 ? " " : "";
				const newLine = `${line.slice(0, start)}${completed}${separator}${afterToken}`;
				const newLines = [...lines];
				newLines[cursorLine] = newLine;
				return { lines: newLines, cursorLine, cursorCol: start + completed.length + separator.length };
			},
		}));
		installSkillsAutocompleteEditor(ctx.ui);
		autocompleteEditorInstalled = true;
	});

	// Pi expands `/skill:name` at the start of a message only; a skill named anywhere else is added here, before Pi reads the text.
	// A leading `/skill:name` stays Pi's, without the whitespace before it that would stop Pi from seeing it; another slash command's arguments are left as they are.
	pi.on("input", async (event) => {
		const input = event.text.trimStart();
		const leadingSkill = input.startsWith("/skill:");
		if (input.startsWith("/") && !leadingSkill) return { action: "continue" as const };
		const skills = new Map(pi.getCommands().filter((command) => command.source === "skill").map((command) => {
			const name = command.name.slice("skill:".length);
			return [name, { name, filePath: command.sourceInfo.path }] as const;
		}));
		for (const skill of skillsIndex) {
			if (!skills.has(skill.name)) skills.set(skill.name, { name: skill.name, filePath: skill.filePath });
		}
		const names = new Set<string>();
		const leading = /^\/skill:([^\s]+)/.exec(input)?.[1];
		if (leading && skills.has(leading)) names.add(leading);
		const text = await expandSkillTokens(leadingSkill ? input : event.text, skills, names) ?? (leadingSkill && input !== event.text ? input : undefined);
		if (names.size) pi.appendEntry("skill-invocation", { names: [...names] });
		return text === undefined ? { action: "continue" as const } : { action: "transform" as const, text };
	});

	pi.on("session_tree", (_event, ctx) => restoreState(ctx));

	pi.registerCommand("skills", {
		description: "Show or hide the skill catalog in the model context; toggle single skills in /config",
		getArgumentCompletions: (prefix) => {
			const values = ["on", "off"];
			const hits = values.filter((value) => value.startsWith(prefix));
			return hits.length ? [...hits, ...values.filter((value) => !value.startsWith(prefix))].map((value) => ({ value, label: value })) : null;
		},
		handler: async (args, ctx) => {
			const action = args.trim().toLowerCase();
			if (action !== "on" && action !== "off") {
				ctx.ui.notify(`Usage: /skills on|off (the catalog is ${catalogEnabled ? "shown" : "hidden"}). Toggle single skills in /config.`, "info");
				return;
			}
			catalogEnabled = action === "on";
			pi.appendEntry(STATE_ENTRY, { enabled: catalogEnabled });
			ctx.ui.notify(`Skill catalog ${catalogEnabled ? "enabled" : "disabled"} for model context on the next turn.`, "info");
		},
	});

	pi.registerTool({
		name: "skill_search",
		label: "Search Skills",
		description: SKILL_SEARCH_DESCRIPTION,
		annotations: { readOnlyHint: true },
		parameters: skillSearchParameters,
		outputSchema: skillSearchOutput,
		async execute(_toolCallId, params) {
			const { text, structured, details } = await searchSkills(params, skillsIndex);
			return { content: [{ type: "text", text }], details, structuredContent: structured };
		},
	});

	// Registered at load, and again by each session start: a shutdown that is no reload withdraws the extension. A reload withdraws
	// it after RELOAD_GRACE_MS, which leaves a next instance's registration in place and removes it when the reload disabled this extension.
	let unregisterWorkerSkills: (() => void) | undefined;
	let withdrawTimer: ReturnType<typeof setTimeout> | undefined;
	function withdrawWorkerSkills() { clearTimeout(withdrawTimer); withdrawTimer = undefined; unregisterWorkerSkills?.(); unregisterWorkerSkills = undefined; }
	function offerWorkerSkills() { clearTimeout(withdrawTimer); withdrawTimer = undefined; unregisterWorkerSkills ??= registerWorkerSkills(() => skillsIndex); }
	offerWorkerSkills();
	pi.on("session_shutdown", (event) => {
		if (event.reason !== "reload") withdrawWorkerSkills();
		else { clearTimeout(withdrawTimer); withdrawTimer = setTimeout(withdrawWorkerSkills, RELOAD_GRACE_MS); withdrawTimer.unref?.(); }
	});
}
