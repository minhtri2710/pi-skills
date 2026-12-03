import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CustomEditor, initTheme } from "@earendil-works/pi-coding-agent";
import { KeybindingsManager, TUI_KEYBINDINGS } from "@earendil-works/pi-tui";
import skillsCatalog from "../extensions/skills-catalog.ts";

initTheme();

function createFakePi() {
	const handlers = new Map<string, any[]>();
	const commands = [{
		name: "skill:security-audit",
		description: "Audit code for security vulnerabilities",
		source: "skill",
		sourceInfo: { path: "/skills/security-audit/SKILL.md", baseDir: "/skills/security-audit" },
	}];
	const registrations = { commands: new Map<string, any>(), tools: new Map<string, any>() };
	const pi: any = {
		on(name: string, handler: any) {
			const eventHandlers = handlers.get(name) ?? [];
			eventHandlers.push(handler);
			handlers.set(name, eventHandlers);
		},
		registerCommand(name: string, options: any) { registrations.commands.set(name, options); },
		registerTool(tool: any) { registrations.tools.set(tool.name, tool); },
		getCommands() { return commands; },
		appendEntry() {},
	};
	return { pi, handlers, registrations, commands };
}

test("catalog hides metadata but keeps explicit slash commands and search", async () => {
	const directory = await mkdtemp(join(tmpdir(), "pi-skills-ext-test-"));
	try {
		const skillDir = join(directory, "security-audit");
		await mkdir(skillDir);
		const filePath = join(skillDir, "SKILL.md");
		await writeFile(filePath, "---\nname: security-audit\ndescription: Audit code for security vulnerabilities\n---\n# Security audit\nReview source code.", "utf8");

		const { pi, handlers, registrations, commands } = createFakePi();
		commands[0].sourceInfo.path = filePath;
		commands[0].sourceInfo.baseDir = skillDir;
		skillsCatalog(pi);
		const autocompleteProviders: any[] = [];
		let editorFactory: any;
		let existingEditorFactoryCalls = 0;
		let currentEditorFactory = (tui: any, theme: any, keybindings: any) => {
			existingEditorFactoryCalls++;
			return new CustomEditor(tui, theme, keybindings);
		};
		const branch: any[] = [];
		const ctx: any = {
			cwd: directory,
			sessionManager: { getBranch: () => branch },
			ui: {
				addAutocompleteProvider: (factory: any) => autocompleteProviders.push(factory),
				getEditorComponent: () => currentEditorFactory,
				setEditorComponent: (factory: any) => { editorFactory = currentEditorFactory = factory; },
			},
			getSystemPromptOptions: () => ({ skills: [{ name: "security-audit" }] }),
		};
		await handlers.get("session_start")![0]({ type: "session_start", reason: "startup" }, ctx);
		const options: any = { skills: [{ name: "security-audit", description: "Audit code for security vulnerabilities", filePath, baseDir: skillDir }], sections: { skills: "<available_skills>private</available_skills>" } };
		ctx.getSystemPromptOptions = () => options;
		await handlers.get("before_agent_start")![0]({ messageType: "user", prompt: "ordinary prompt", systemPromptOptions: options }, ctx);
		assert.equal(options.sections.skills, undefined);
		assert.deepEqual(options.skills, []);
		assert.equal(autocompleteProviders.length, 1);
		const autocomplete = autocompleteProviders[0]({
			getSuggestions: async () => null,
			applyCompletion(lines: string[], cursorLine: number, cursorCol: number) {
				return { lines, cursorLine, cursorCol };
			},
		});
		assert.equal(autocomplete.triggerCharacters?.includes("/"), undefined);
		const completions = await autocomplete.getSuggestions(["/security"], 0, "/security".length, { signal: new AbortController().signal });
		assert.equal(completions.items[0].value, "skill:security-audit");
		assert.equal(completions.prefix, "/security");
		const namedCompletions = await autocomplete.getSuggestions(["/skill:sec"], 0, "/skill:sec".length, { signal: new AbortController().signal });
		assert.equal(namedCompletions.items[0].value, "skill:security-audit");
		const invalidMidline = await autocomplete.getSuggestions(["please /missing"], 0, "please /missing".length, { signal: new AbortController().signal });
		assert.equal(invalidMidline, null);
		const invalidCharacterBoundary = await autocomplete.getSuggestions(["please:/sec"], 0, "please:/sec".length, { signal: new AbortController().signal });
		assert.equal(invalidCharacterBoundary, null);
		const embeddedSlash = "review this /sec";
		const embeddedCursor = embeddedSlash.length;
		const embeddedCompletions = await autocomplete.getSuggestions([embeddedSlash], 0, embeddedCursor, { signal: new AbortController().signal });
		assert.equal(embeddedCompletions.items[0].value, "skill:security-audit");
		const middleLine = "review this /sec next";
		const middleCursor = middleLine.indexOf(" next");
		const middleCompletions = await autocomplete.getSuggestions([middleLine], 0, middleCursor, { signal: new AbortController().signal });
		assert.equal(middleCompletions.items[0].value, "skill:security-audit");
		assert.equal(middleCompletions.prefix, "/sec");
		const applied = autocomplete.applyCompletion([middleLine], 0, middleCursor, middleCompletions.items[0], middleCompletions.prefix);
		assert.equal(applied.lines[0], "review this /skill:security-audit next");
		assert.equal(applied.cursorCol, "review this /skill:security-audit".length);

		const liveEditor = editorFactory(
			{ terminal: { rows: 24 }, requestRender() {} },
			{ borderColor: (value: string) => value, selectList: {} },
			new KeybindingsManager(TUI_KEYBINDINGS),
		);
		assert.equal(existingEditorFactoryCalls, 1);
		liveEditor.setAutocompleteProvider(autocomplete);
		liveEditor.setText("review this   next");
		for (let index = 0; index < 5; index++) liveEditor.handleInput("\u001b[D");
		for (const character of "/sec") liveEditor.handleInput(character);
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(liveEditor instanceof CustomEditor, true);
		assert.equal(liveEditor.isShowingAutocomplete(), true);
		liveEditor.handleInput("\t");
		assert.equal(liveEditor.getText(), "review this  /skill:security-audit next");

		assert.equal(registrations.commands.has("skills"), true);
		const result = await registrations.tools.get("skill_search").execute("call", { query: "audit security vulnerabilities" });
		assert.match(result.content[0].text, /# Security audit/);
		assert.equal(result.details.matches[0].name, "security-audit");
		// details.matches lists only skills actually loaded within the 24,000-char budget.
		const bigPath = join(directory, "big.md");
		await writeFile(bigPath, "x".repeat(30_000), "utf8");
		await handlers.get("before_agent_start")![0]({
			messageType: "user",
			prompt: "ordinary",
			systemPromptOptions: {
				skills: [
					{ name: "alpha-audit", description: "Audit security", filePath: bigPath },
					{ name: "beta-audit", description: "Audit security", filePath },
				],
				sections: {},
			},
		}, ctx);
		const budgeted = await registrations.tools.get("skill_search").execute("call", { query: "audit security" });
		assert.deepEqual(budgeted.details.matches.map((m: any) => m.name), ["alpha-audit"]);

		const manualOnly = { name: "manual-only", description: "Manual only security instruction", filePath, disableModelInvocation: true };
		await handlers.get("before_agent_start")![0]({ messageType: "user", prompt: "ordinary prompt", systemPromptOptions: { skills: [manualOnly], sections: {} } }, ctx);
		const manualSearch = await registrations.tools.get("skill_search").execute("call", { query: "manual only security" });
		assert.equal(manualSearch.details.matches.length, 0);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("/skills on and off show or hide the catalog per branch; off restores autoload", async () => {
	const { pi, handlers, registrations } = createFakePi();
	const branch: any[] = [];
	const notes: string[] = [];
	let activeBranch = branch;
	const ctx: any = { ui: { notify: (message: string) => notes.push(message) }, sessionManager: { getBranch: () => activeBranch } };
	pi.appendEntry = (customType: string, data: unknown) => branch.push({ type: "custom", customType, data });
	skillsCatalog(pi);
	const directory = await mkdtemp(join(tmpdir(), "pi-skills-ext-test-"));
	const filePath = join(directory, "SKILL.md");
	await writeFile(filePath, "---\nname: security-audit\ndescription: Audit security vulnerabilities\n---\nbody", "utf8");
	const skills = [{ name: "security-audit", description: "Audit security vulnerabilities", filePath }];
	try {
		const section = "<available_skills>\n  <skill>\n    <name>security-audit</name>\n  </skill>\n</available_skills>";
		await registrations.commands.get("skills").handler("on", ctx);
		const shown: any = { skills, sections: { skills: section } };
		await handlers.get("before_agent_start")![0]({ messageType: "user", prompt: "audit security vulnerabilities", systemPromptOptions: shown }, ctx);
		assert.match(shown.sections.skills, /security-audit[\s\S]*skill_search/u);
		assert.equal(handlers.get("context_with_system")![0]({ messages: [{ role: "system", sections: { skills: section } }] }), undefined);
		// Another branch never turned it on.
		activeBranch = [];
		handlers.get("session_tree")![0]({}, ctx);
		const hidden: any = { skills, sections: { skills: section } };
		await handlers.get("before_agent_start")![0]({ messageType: "user", prompt: "ordinary", systemPromptOptions: hidden }, ctx);
		assert.equal(hidden.sections.skills, undefined);
		activeBranch = branch;
		await registrations.commands.get("skills").handler("off", ctx);
		const autoload = await handlers.get("before_agent_start")![0]({ messageType: "user", prompt: "audit security vulnerabilities", systemPromptOptions: { skills, sections: {} } }, ctx);
		assert.equal(autoload.message.details.skill, "security-audit");
		await registrations.commands.get("skills").handler("list", ctx);
		assert.match(notes.at(-1)!, /Usage: \/skills on\|off .*\/config/u);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("slash-prefixed input does not trigger automatic skill loading", async () => {
	const { pi, handlers } = createFakePi();
	skillsCatalog(pi);
	const ctx: any = { sessionManager: { getBranch: () => [] } };
	const options = { skills: [{ name: "security-audit", description: "Audit security vulnerabilities", filePath: "/skills/security/SKILL.md" }], sections: { skills: "<available_skills>security audit</available_skills>" } };
	const result = await handlers.get("before_agent_start")![0]({ messageType: "user", prompt: "/skills list security audit", systemPromptOptions: options }, ctx);
	assert.equal(result, undefined);
	const explicitSkill = await handlers.get("before_agent_start")![0]({ messageType: "user", prompt: '<skill name="security-audit">instructions</skill>', systemPromptOptions: options }, ctx);
	assert.equal(explicitSkill, undefined);
});

test("a run started by a custom message skips autoload without a prompt", async () => {
	const { pi, handlers } = createFakePi();
	skillsCatalog(pi);
	const ctx: any = { sessionManager: { getBranch: () => [] } };
	const options = { skills: [{ name: "security-audit", description: "Audit security vulnerabilities", filePath: "/skills/security/SKILL.md" }], sections: {} };
	const result = await handlers.get("before_agent_start")![0]({ messageType: "custom", message: { customType: "background-bash", content: "audit security vulnerabilities" }, systemPromptOptions: options }, ctx);
	assert.equal(result, undefined);
});

test("skill commands found after session_start are offered, whatever the case of their name", async () => {
	const { pi, handlers, commands } = createFakePi();
	skillsCatalog(pi);
	const providers: any[] = [];
	const ctx: any = {
		sessionManager: { getBranch: () => [] },
		ui: { addAutocompleteProvider: (factory: any) => providers.push(factory), getEditorComponent: () => undefined, setEditorComponent() {} },
	};
	await handlers.get("session_start")![0]({ type: "session_start", reason: "startup" }, ctx);
	commands.push({ name: "skill:Deploy-Prod", description: "", source: "skill", sourceInfo: { path: "/x", baseDir: "/x" } });
	const autocomplete = providers[0]({ getSuggestions: async () => null, applyCompletion: () => ({}) });
	const signal = new AbortController().signal;
	const found = await autocomplete.getSuggestions(["/deploy"], 0, "/deploy".length, { signal });
	assert.equal(found.items[0].value, "skill:Deploy-Prod");
	assert.equal(found.prefix, "/deploy");
});
