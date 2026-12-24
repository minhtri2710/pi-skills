import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CustomEditor, initTheme } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, getCurrentSystemMessage, getSystemMessageText } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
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
			sessionManager: { getBranch: () => branch, buildContextEntries: () => branch },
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
		const result = await registrations.tools.get("skill_search").execute("call", { queries: ["audit security vulnerabilities"] });
		assert.match(result.content[0].text, /# Security audit/);
		assert.equal(result.details.matches[0].name, "security-audit");
		// details.matches lists only skills actually loaded within the 24,000-char budget.
		const alphaPath = join(directory, "alpha.md"), betaPath = join(directory, "beta.md");
		await Promise.all([writeFile(alphaPath, "a".repeat(13_000), "utf8"), writeFile(betaPath, "b".repeat(13_000), "utf8")]);
		await handlers.get("before_agent_start")![0]({
			messageType: "user",
			prompt: "ordinary",
			systemPromptOptions: {
				skills: [
					{ name: "alpha-audit", description: "Audit security", filePath: alphaPath },
					{ name: "beta-audit", description: "Audit security", filePath: betaPath },
				],
				sections: {},
			},
		}, ctx);
		const budgeted = await registrations.tools.get("skill_search").execute("call", { queries: ["audit security"] });
		const budgetText = budgeted.content[0].text;
		assert.deepEqual(budgeted.details.matches.map((m: any) => m.name), ["alpha-audit", "beta-audit"]);
		assert.ok(budgetText.length <= 24_000);
		assert.match(budgetText, /<\/skill>\n\n<skill name="beta-audit"/);
		assert.match(budgetText, /\[Skill content truncated\.\]/);

		const manualOnly = { name: "manual-only", description: "Manual only security instruction", filePath, disableModelInvocation: true };
		await handlers.get("before_agent_start")![0]({ messageType: "user", prompt: "ordinary prompt", systemPromptOptions: { skills: [manualOnly], sections: {} } }, ctx);
		const manualSearch = await registrations.tools.get("skill_search").execute("call", { queries: ["manual only security"] });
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
	const ctx: any = { ui: { notify: (message: string) => notes.push(message) }, sessionManager: { getBranch: () => activeBranch, buildContextEntries: () => activeBranch } };
	pi.appendEntry = (customType: string, data: unknown) => branch.push({ type: "custom", customType, data });
	skillsCatalog(pi);
	const directory = await mkdtemp(join(tmpdir(), "pi-skills-ext-test-"));
	const filePath = join(directory, "SKILL.md");
	await writeFile(filePath, "---\nname: security-audit\ndescription: Audit security vulnerabilities\n---\nbody", "utf8");
	const skills = [{ name: "security-audit", description: "Audit security vulnerabilities", filePath }];
	try {
		await registrations.commands.get("skills").handler("on", ctx);
		// Real Pi passes options.skills and promptGuidelines (never pre-populated sections.skills).
		const shown: any = { skills: [...skills], promptGuidelines: [], sections: {} };
		await handlers.get("before_agent_start")![0]({ messageType: "user", prompt: "audit security vulnerabilities", systemPromptOptions: shown }, ctx);
		assert.deepEqual(shown.skills.map((skill: any) => skill.name), ["security-audit"]);
		assert.ok(shown.promptGuidelines.some((line: string) => /skill_search/.test(line) && /\/skill:name/.test(line)));
		// Another branch never turned it on.
		activeBranch = [];
		handlers.get("session_tree")![0]({}, ctx);
		const hidden: any = { skills: [...skills], promptGuidelines: [], sections: {} };
		await handlers.get("before_agent_start")![0]({ messageType: "user", prompt: "ordinary", systemPromptOptions: hidden }, ctx);
		assert.deepEqual(hidden.skills, []);
		assert.equal(hidden.sections.skills, undefined);
		assert.deepEqual(hidden.promptGuidelines, []);
		activeBranch = branch;
		await registrations.commands.get("skills").handler("off", ctx);
		const offOptions: any = { skills: [...skills], promptGuidelines: [], sections: {} };
		const autoload = await handlers.get("before_agent_start")![0]({ messageType: "user", prompt: "audit security vulnerabilities", systemPromptOptions: offOptions }, ctx);
		assert.deepEqual(offOptions.skills, []);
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
	const ctx: any = { sessionManager: { getBranch: () => [], buildContextEntries: () => [] } };
	const options = { skills: [{ name: "security-audit", description: "Audit security vulnerabilities", filePath: "/skills/security/SKILL.md" }], sections: { skills: "<available_skills>security audit</available_skills>" } };
	const result = await handlers.get("before_agent_start")![0]({ messageType: "user", prompt: "/skills list security audit", systemPromptOptions: options }, ctx);
	assert.equal(result, undefined);
	const explicitSkill = await handlers.get("before_agent_start")![0]({ messageType: "user", prompt: '<skill name="security-audit">instructions</skill>', systemPromptOptions: options }, ctx);
	assert.equal(explicitSkill, undefined);
});

test("a run started by a custom message skips autoload without a prompt", async () => {
	const { pi, handlers } = createFakePi();
	skillsCatalog(pi);
	const ctx: any = { sessionManager: { getBranch: () => [], buildContextEntries: () => [] } };
	const options = { skills: [{ name: "security-audit", description: "Audit security vulnerabilities", filePath: "/skills/security/SKILL.md" }], sections: {} };
	const result = await handlers.get("before_agent_start")![0]({ messageType: "custom", message: { customType: "background-bash", content: "audit security vulnerabilities" }, systemPromptOptions: options }, ctx);
	assert.equal(result, undefined);
});

test("skill commands found after session_start are offered, whatever the case of their name", async () => {
	const { pi, handlers, commands } = createFakePi();
	skillsCatalog(pi);
	const providers: any[] = [];
	const ctx: any = {
		sessionManager: { getBranch: () => [], buildContextEntries: () => [] },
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

test("a mid-message skill token reaches a local Pi provider as fixture skill content", async () => {
	const directory = await mkdtemp(join(tmpdir(), "pi-skills-agent-test-"));
	const priorHome = process.env.HOME;
	let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
	try {
		const agentDir = join(directory, "agent"), skillDir = join(directory, "skills/security-audit"), filePath = join(directory, "skills/security-audit/SKILL.md");
		await mkdir(agentDir, { recursive: true });
		await mkdir(skillDir, { recursive: true });
		process.env.HOME = agentDir;
		await writeFile(filePath, "---\nname: security-audit\ndescription: Audit code\n---\nUNIQUE_SKILL_PAYLOAD_7f4c");
		const settings = SettingsManager.create(directory, agentDir);
		const skill = { name: "security-audit", description: "Audit code", filePath, baseDir: skillDir, sourceInfo: { source: "test", scope: "temporary" as const, origin: "top-level" as const, path: filePath, baseDir: skillDir }, disableModelInvocation: false };
		const resourceLoader = new DefaultResourceLoader({ cwd: directory, agentDir, settingsManager: settings, noExtensions: true, noSkills: true, extensionFactories: [skillsCatalog], skillsOverride: () => ({ skills: [skill], diagnostics: [] }) });
		await resourceLoader.reload();
		assert.deepEqual(resourceLoader.getSkills().skills.map(({ name }) => name), ["security-audit"]);
		const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
		const faux = fauxProvider();
		modelRuntime.registerNativeProvider(faux.provider);
		const seen: boolean[] = [];
		faux.setResponses([(context) => {
			const userTexts = context.messages.filter((message) => message.role === "user").map((message) => Array.isArray(message.content) ? message.content.map((block) => block.type === "text" ? block.text : "").join("\n") : "");
			seen.push(userTexts.some((text) => {
				const prefix = text.indexOf("please use "), payload = text.indexOf("UNIQUE_SKILL_PAYLOAD_7f4c"), suffix = text.indexOf(" to check this");
				return prefix >= 0 && payload > prefix && suffix > payload && !text.includes("/skill:security-audit");
			}));
			return fauxAssistantMessage("ack");
		}]);
		session = (await createAgentSession({ cwd: directory, agentDir, modelRuntime, model: faux.getModel(), thinkingLevel: "off", resourceLoader, sessionManager: SessionManager.inMemory(directory), settingsManager: settings, noTools: "all" })).session;
		await session.prompt("please use /skill:security-audit to check this", { expandPromptTemplates: false });
		assert.equal(seen.length, 1);
		assert.equal(seen[0], true);
		faux.setResponses([(context) => {
			const lastUser = context.messages.filter((message) => message.role === "user").at(-1);
			const text = lastUser && Array.isArray(lastUser.content) ? lastUser.content.map((block) => block.type === "text" ? block.text : "").join("\n") : "";
			const payload = text.indexOf("UNIQUE_SKILL_PAYLOAD_7f4c"), request = text.indexOf("please follow the instructions");
			seen.push(payload >= 0 && request > payload);
			return fauxAssistantMessage("ack");
		}]);
		await session.prompt("/skill:security-audit please follow the instructions", { expandPromptTemplates: true });
		assert.equal(seen.length, 2);
		assert.equal(seen[1], true);
	} finally {
		session?.dispose();
		if (priorHome === undefined) delete process.env.HOME;
		else process.env.HOME = priorHome;
		await rm(directory, { recursive: true, force: true });
	}
});

test("a /skill:name in the middle of a message inserts skill content at the token", async () => {
	const directory = await mkdtemp(join(tmpdir(), "pi-skills-ext-test-"));
	try {
		const filePath = join(directory, "SKILL.md");
		await writeFile(filePath, "---\nname: security-audit\ndescription: d\n---\nAudit steps", "utf8");
		const { pi, handlers, commands } = createFakePi();
		commands[0].sourceInfo.path = filePath;
		skillsCatalog(pi);
		const [input] = handlers.get("input")!;
		const result = await input({ type: "input", text: "check this with /skill:security-audit please", source: "interactive" }, {});
		assert.equal(result.action, "transform");
		assert.match(result.text, /^check this with <skill name="security-audit" location="[^"]+">\nReferences are relative to [^\n]+\n\nAudit steps\n<\/skill> please$/s);
		assert.deepEqual(await input({ type: "input", text: "/skill:security-audit please", source: "interactive" }, {}), { action: "continue" });
		assert.deepEqual(await input({ type: "input", text: "no skill here", source: "interactive" }, {}), { action: "continue" });
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("skill completion preserves closing punctuation after a mid-token replacement", async () => {
	const { pi, handlers } = createFakePi();
	skillsCatalog(pi);
	const providers: any[] = [];
	const ctx: any = { sessionManager: { getBranch: () => [], buildContextEntries: () => [] }, ui: { addAutocompleteProvider: (factory: any) => providers.push(factory), getEditorComponent: () => undefined, setEditorComponent() {} } };
	await handlers.get("session_start")![0]({ type: "session_start", reason: "startup" }, ctx);
	const autocomplete = providers[0]({ getSuggestions: async () => null, applyCompletion: () => ({}) });
	const line = "review (/sec) now", cursor = line.indexOf(")");
	const applied = autocomplete.applyCompletion([line], 0, cursor, { value: "skill:security-audit", label: "" }, "/sec");
	assert.equal(applied.lines[0], "review (/skill:security-audit) now");
	assert.equal(applied.cursorCol, "review (/skill:security-audit".length);
});

test("the autocomplete editor hook leaves an editor without Pi's autocomplete methods alone, and opens the menu at a slash that starts a later line", async () => {
	const { pi, handlers } = createFakePi();
	skillsCatalog(pi);
	let factory: any;
	let plainText = "";
	const plainEditor = { handleInput(data: string) { plainText += data; }, getText: () => plainText };
	const ui: any = { addAutocompleteProvider() {}, getEditorComponent: () => () => plainEditor, setEditorComponent: (next: any) => { factory = next; } };
	await handlers.get("session_start")![0]({ type: "session_start", reason: "startup" }, { sessionManager: { getBranch: () => [], buildContextEntries: () => [] }, ui });
	const editor = factory({}, {}, {});
	assert.equal(editor, plainEditor);
	editor.handleInput("/");
	assert.equal(plainEditor.getText(), "/");
});

test("the autocomplete editor hook opens the menu for a slash at the start of a later line, not of the first", async () => {
	for (const [line, expected] of [[1, 1], [0, 0]] as const) {
		const { pi, handlers } = createFakePi();
		skillsCatalog(pi);
		let factory: any, text = "", triggered = 0;
		const editor: any = {
			handleInput(data: string) { text += data; },
			getText: () => text, getCursor: () => ({ line, col: text.length - (line === 1 ? "first".length : 0) }), getLines: () => line ? ["first", text.slice("first".length)] : [text], isShowingAutocomplete: () => false, tryTriggerAutocomplete: () => { triggered++; },
		};
		const ui: any = { addAutocompleteProvider() {}, getEditorComponent: () => () => editor, setEditorComponent: (next: any) => { factory = next; } };
		await handlers.get("session_start")![0]({ type: "session_start", reason: "startup" }, { sessionManager: { getBranch: () => [], buildContextEntries: () => [] }, ui });
		const wrapped = factory({}, {}, {});
		if (line === 1) text = "first";
		wrapped.handleInput("/");
		assert.equal(triggered, expected, "line " + line);
	}
});

/** A catalog whose session has no skill slash commands (enableSkillCommands: false) and one indexed skill, `security-audit`. */
async function indexedSkill(directory: string) {
	const filePath = join(directory, "SKILL.md");
	await writeFile(filePath, "---\nname: security-audit\ndescription: Audit code for security vulnerabilities\n---\nAudit body", "utf8");
	const { pi, handlers, registrations } = createFakePi();
	(pi as any).getCommands = () => [];
	skillsCatalog(pi);
	await handlers.get("before_agent_start")![0](
		{ type: "before_agent_start", prompt: "hello", messageType: "user", systemPromptOptions: { sections: { skills: "<available_skills></available_skills>" }, skills: [{ name: "security-audit", description: "Audit code for security vulnerabilities", filePath }] } },
		{ sessionManager: { getBranch: () => [], buildContextEntries: () => [] } },
	);
	return { handlers, registrations };
}

test("a non-TUI session_start adds no autocomplete", async () => {
	const { pi, handlers } = createFakePi();
	skillsCatalog(pi);
	let added = false;
	await handlers.get("session_start")![0]({ type: "session_start", reason: "startup" }, { mode: "rpc", sessionManager: { getBranch: () => [], buildContextEntries: () => [] }, ui: { addAutocompleteProvider: () => { added = true; } } });
	assert.equal(added, false);
});

test("a /skill: token inside a slash command's arguments is left untouched", async () => {
	const directory = await mkdtemp(join(tmpdir(), "pi-skills-fixes-"));
	try {
		const { handlers } = await indexedSkill(directory);
		assert.deepEqual(await handlers.get("input")![0]({ type: "input", text: "/config check /skill:security-audit", source: "interactive" }, {}), { action: "continue" });
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("a leading /skill: token is left to Pi without the whitespace before it, and later /skill: tokens still expand", async () => {
	const directory = await mkdtemp(join(tmpdir(), "pi-skills-fixes-"));
	try {
		const { handlers } = await indexedSkill(directory);
		const input = handlers.get("input")![0];
		const both = await input({ type: "input", text: " /skill:security-audit then /skill:security-audit again", source: "interactive" }, {});
		assert.equal(both.action, "transform");
		assert.ok(both.text.startsWith("/skill:security-audit then <skill name=\"security-audit\""), both.text);
		assert.deepEqual(await input({ type: "input", text: "\n /skill:security-audit now", source: "interactive" }, {}), { action: "transform", text: "/skill:security-audit now" });
		assert.deepEqual(await input({ type: "input", text: "/skill:security-audit now", source: "interactive" }, {}), { action: "continue" });
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("a /skill: token expands from the skills index when Pi has no skill commands", async () => {
	const directory = await mkdtemp(join(tmpdir(), "pi-skills-fixes-"));
	try {
		const { handlers } = await indexedSkill(directory);
		const expanded = await handlers.get("input")![0]({ type: "input", text: "please run /skill:security-audit now", source: "interactive" }, {});
		assert.equal(expanded.action, "transform");
		assert.match(expanded.text, /Audit body/);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("skill pages round-trip in Code Mode; only listed, enabled Markdown can be opened", async t => {
	const dir = await mkdtemp(join(tmpdir(), "pi-refs-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const filePath = join(dir, "SKILL.md"), refs = join(dir, "references");
	const body = "abcd𐀀".repeat(8200), reference = "references/node/use.md";
	await mkdir(join(refs, "node"), { recursive: true });
	await writeFile(filePath, "---\nname: example\n---\n" + body);
	await writeFile(join(dir, reference), "Reference body");
	await writeFile(join(dir, "private.md"), "Private");
	await symlink(join(dir, "private.md"), join(refs, "linked.md"));
	await symlink(dir, join(refs, "loop"));
	const { pi, registrations, handlers } = createFakePi();
	skillsCatalog(pi);
	const context = { sessionManager: { getBranch: () => [], buildContextEntries: () => [] } };
	const skills = [{ name: "example", filePath, description: "Demo" }, { name: "hidden", filePath, description: "Blocked", disableModelInvocation: true }];
	await handlers.get("before_agent_start")![0]({ systemPromptOptions: { skills, sections: {} } }, context);
	const call = (args: object) => registrations.tools.get("skill_search").execute("id", args);
	const first = await call({ queries: ["example"] });
	assert.deepEqual(first.details.skillReads, [{ name: "example" }]);
	let part = first.structuredContent.matches[0], full = part.content;
	assert.deepEqual(part.references, [reference]);
	assert.ok(part.nextOffset && first.content[0].text.length <= 24_000);
	while (part.nextOffset) {
		assert.equal(part.nextOffset, full.length);
		part = (await call({ skill: "example", offset: part.nextOffset })).structuredContent.matches[0];
		assert.ok(part.content && !/^[\udc00-\udfff]/.test(part.content));
		full += part.content;
	}
	assert.equal(full, body);
	const read = await call({ skill: "example", reference });
	assert.equal(read.structuredContent.matches[0].content, "Reference body");
	assert.deepEqual(read.details.skillReads, [{ name: "example", reference }]);
	for (const path of ["references/../private.md", "references/linked.md", "references/loop/private.md", filePath]) {
		await assert.rejects(call({ skill: "example", reference: path }), /Unknown skill reference/);
	}
	await assert.rejects(call({ skill: "hidden", reference }), (error: Error) => /^Unknown skill "hidden"\./.test(error.message) && !/Exact names/.test(error.message));
	await assert.rejects(call({ skill: "example", offset: body.length + 1 }), /Invalid skill offset/);
});

test("skill_search returns its matches as structuredContent", async () => {
	const directory = await mkdtemp(join(tmpdir(), "pi-skills-fixes-"));
	try {
		const { registrations } = await indexedSkill(directory);
		const result = await registrations.tools.get("skill_search").execute("id", { queries: ["security audit"] });
		assert.equal(result.structuredContent.matches.length, 1);
		assert.equal(result.structuredContent.matches[0].name, "security-audit");
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("a before_agent_start with no skills empties the index, so skill_search finds nothing", async () => {
	const directory = await mkdtemp(join(tmpdir(), "pi-skills-fixes-"));
	try {
		const { handlers, registrations } = await indexedSkill(directory);
		await handlers.get("before_agent_start")![0](
			{ type: "before_agent_start", prompt: "hello", messageType: "user", systemPromptOptions: { sections: {}, skills: [] } },
			{ sessionManager: { getBranch: () => [], buildContextEntries: () => [] } },
		);
		const result = await registrations.tools.get("skill_search").execute("id", { queries: ["security audit"] });
		assert.equal(result.structuredContent.matches.length, 0);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("session_start clears skillsIndex from the previous session", async () => {
	const directory = await mkdtemp(join(tmpdir(), "pi-skills-reset-"));
	try {
		const { handlers, registrations } = await indexedSkill(directory);
		assert.equal((await registrations.tools.get("skill_search").execute("id", { queries: ["security audit"] })).structuredContent.matches.length, 1);
		await handlers.get("session_start")![0]({ type: "session_start", reason: "new" }, { mode: "rpc", sessionManager: { getBranch: () => [], buildContextEntries: () => [] } });
		assert.equal((await registrations.tools.get("skill_search").execute("id", { queries: ["security audit"] })).structuredContent.matches.length, 0);
		assert.deepEqual(await handlers.get("input")![0]({ type: "input", text: "please run /skill:security-audit now", source: "interactive" }, {}), { action: "continue" });
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("session_shutdown resets autocompleteEditorInstalled so a subsequent session_start reinstalls it", async () => {
	const { pi, handlers } = createFakePi();
	skillsCatalog(pi);
	let installs = 0;
	const ui: any = {
		addAutocompleteProvider: () => { installs++; },
		getEditorComponent: () => undefined,
		setEditorComponent() {},
	};
	const ctx: any = { sessionManager: { getBranch: () => [], buildContextEntries: () => [] }, ui };
	await handlers.get("session_start")![0]({ type: "session_start", reason: "startup" }, ctx);
	await handlers.get("session_start")![0]({ type: "session_start", reason: "resume" }, ctx);
	assert.equal(installs, 1);
	await handlers.get("session_shutdown")![0]({ type: "session_shutdown", reason: "quit" }, ctx);
	await handlers.get("session_start")![0]({ type: "session_start", reason: "startup" }, ctx);
	assert.equal(installs, 2);
});

test("/skills on reaches the real Pi system prompt with both the skill catalog and skill_search hint", async () => {
	const directory = await mkdtemp(join(tmpdir(), "pi-skills-prompt-test-"));
	const priorHome = process.env.HOME;
	let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
	try {
		const agentDir = join(directory, "agent"), skillDir = join(directory, "skills/security-audit"), filePath = join(directory, "skills/security-audit/SKILL.md");
		await mkdir(agentDir, { recursive: true });
		await mkdir(skillDir, { recursive: true });
		process.env.HOME = agentDir;
		await writeFile(filePath, "---\nname: security-audit\ndescription: Audit code\n---\nAudit body");
		const settings = SettingsManager.create(directory, agentDir);
		const skill = { name: "security-audit", description: "Audit code", filePath, baseDir: skillDir, sourceInfo: { source: "test", scope: "temporary" as const, origin: "top-level" as const, path: filePath, baseDir: skillDir }, disableModelInvocation: false };
		const resourceLoader = new DefaultResourceLoader({ cwd: directory, agentDir, settingsManager: settings, noExtensions: true, noSkills: true, extensionFactories: [skillsCatalog], skillsOverride: () => ({ skills: [skill], diagnostics: [] }) });
		await resourceLoader.reload();
		const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
		const faux = fauxProvider();
		modelRuntime.registerNativeProvider(faux.provider);
		const prompts: string[] = [];
		faux.setResponses([
			(context) => {
				const sys = context.messages.filter((message) => message.role === "system").map(getSystemMessageText).join("\n");
				prompts.push(sys);
				return fauxAssistantMessage("ack");
			},
		]);
		const sessionManager = SessionManager.inMemory(directory);
		sessionManager.appendCustomEntry("skills-catalog-state", { enabled: true });
		session = (await createAgentSession({ cwd: directory, agentDir, modelRuntime, model: faux.getModel(), thinkingLevel: "off", resourceLoader, sessionManager, settingsManager: settings })).session;
		await session.prompt("hello");
		assert.equal(prompts.length, 1);
		assert.match(prompts[0]!, /security-audit/);
		assert.match(prompts[0]!, /Use skill_search for matching specialized instructions; use \/skill:name for explicit invocation\./);
	} finally {
		session?.dispose();
		if (priorHome === undefined) delete process.env.HOME;
		else process.env.HOME = priorHome;
		await rm(directory, { recursive: true, force: true });
	}
});

test("toggling the catalog changes what the model is told from then on, not the messages already sent", async () => {
	const directory = await mkdtemp(join(tmpdir(), "pi-skills-toggle-test-"));
	const priorHome = process.env.HOME;
	let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
	try {
		const agentDir = join(directory, "agent"), skillDir = join(directory, "skills/security-audit"), filePath = join(directory, "skills/security-audit/SKILL.md");
		await mkdir(agentDir, { recursive: true });
		await mkdir(skillDir, { recursive: true });
		process.env.HOME = agentDir;
		await writeFile(filePath, "---\nname: security-audit\ndescription: Audit code\n---\nAudit body");
		const settings = SettingsManager.create(directory, agentDir);
		const skill = { name: "security-audit", description: "Audit code", filePath, baseDir: skillDir, sourceInfo: { source: "test", scope: "temporary" as const, origin: "top-level" as const, path: filePath, baseDir: skillDir }, disableModelInvocation: false };
		const resourceLoader = new DefaultResourceLoader({ cwd: directory, agentDir, settingsManager: settings, noExtensions: true, noSkills: true, extensionFactories: [skillsCatalog], skillsOverride: () => ({ skills: [skill], diagnostics: [] }) });
		await resourceLoader.reload();
		const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
		const faux = fauxProvider();
		modelRuntime.registerNativeProvider(faux.provider);
		const requests: any[][] = [];
		const toggles = ["on", "off", "on", "off"];
		faux.setResponses([undefined, ...toggles].map(() => (context: any) => { requests.push(structuredClone(context.messages)); return fauxAssistantMessage("ack"); }));
		session = (await createAgentSession({ cwd: directory, agentDir, modelRuntime, model: faux.getModel(), thinkingLevel: "off", resourceLoader, sessionManager: SessionManager.inMemory(directory), settingsManager: settings })).session;
		await session.prompt("hello");
		for (const toggle of toggles) {
			await session.prompt("/skills " + toggle);
			await session.prompt("hello");
		}
		assert.equal(requests.length, 5);
		for (const [index, request] of requests.slice(1).entries()) assert.deepEqual(request.slice(0, requests[index]!.length), requests[index], "request " + (index + 2));
		const told = requests.map((request) => {
			const sections = getCurrentSystemMessage(request)?.sections ?? {};
			return { catalog: sections.skills?.includes("security-audit") ?? false, search: Boolean(sections.skill_search) };
		});
		const hidden = { catalog: false, search: true }, shown = { catalog: true, search: false };
		assert.deepEqual(told, [hidden, shown, hidden, shown, hidden]);
	} finally {
		session?.dispose();
		if (priorHome === undefined) delete process.env.HOME;
		else process.env.HOME = priorHome;
		await rm(directory, { recursive: true, force: true });
	}
});

test("a leading /skill: token followed by a line break reaches Pi with a space, which ends the name there", async () => {
	const directory = await mkdtemp(join(tmpdir(), "pi-skills-fixes-"));
	try {
		const { handlers } = await indexedSkill(directory);
		const input = (text: string) => handlers.get("input")![0]({ type: "input", text, source: "interactive" }, {});
		assert.deepEqual(await input("/skill:security-audit\ncheck this\nand that"), { action: "transform", text: "/skill:security-audit check this\nand that" });
		assert.deepEqual(await input("/skill:unknown\ncheck this"), { action: "continue" });
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});
