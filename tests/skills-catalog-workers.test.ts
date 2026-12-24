import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { closeDurableRuntime, getDurableRuntime } from "@minhtri2710/pi-durable-shared/durable-runtime";
import { RELOAD_GRACE_MS } from "@minhtri2710/pi-durable-shared/reload-grace";
import skillsCatalog from "../extensions/skills-catalog.ts";
import { registerWorkerSkills, searchSkills, workerSkillsExtension, WORKER_EXTENSION_NAME, type SearchableSkill } from "../extensions/skills-catalog-core.ts";

const REGISTRY = Symbol.for("pi-durable-shared.worker-extensions");

async function fixture() {
	const directory = await mkdtemp(join(tmpdir(), "pi-skills-workers-"));
	const file = (name: string) => join(directory, name + ".md");
	await writeFile(file("security-audit"), "---\nname: security-audit\n---\nCheck every input for injection.\n");
	await writeFile(file("manual-security"), "Manual only.\n");
	const skills = [
		{ name: "security-audit", description: "Audit code for security vulnerabilities", filePath: file("security-audit") },
		{ name: "manual-security", description: "Manual security review", filePath: file("manual-security"), disableModelInvocation: true },
		{ name: "release-notes", description: "Write release notes", filePath: file("release-notes") },
	];
	return { directory, skills };
}

test("searchSkills loads the matching skills a model may invoke, and says so when none match", async () => {
	const { directory, skills } = await fixture();
	try {
		const found = await searchSkills({ queries: ["security audit vulnerabilities"] }, skills);
		assert.deepEqual(found.structured.matches.map((match) => match.name), ["security-audit"]);
		assert.match(found.text, /Check every input for injection/);
		const none = await searchSkills({ queries: ["completely unrelated gardening"] }, skills);
		assert.deepEqual(none.structured, { matches: [] });
		assert.equal(none.text, "No matching skills found.");
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("searchSkills names close visible skills for an unknown exact name, and shows the queries array for misuse", async () => {
	const { directory, skills } = await fixture();
	try {
		await assert.rejects(searchSkills({ skill: "security" }, skills), {
			message: 'Unknown skill "security". Exact names close to it: security-audit. To search by topic, use queries: ["security"].',
		});
		await assert.rejects(searchSkills({ skill: "gardening" }, skills), { message: 'Unknown skill "gardening". To search by topic, use queries: ["gardening"].' });
		// A skill the model may not invoke is unknown to it, and never offered as a close name.
		await assert.rejects(searchSkills({ skill: "manual-security" }, skills), {
			message: 'Unknown skill "manual-security". Exact names close to it: security-audit. To search by topic, use queries: ["manual-security"].',
		});
		await assert.rejects(searchSkills({ skill: "security-audit", queries: ["audit"] }, skills), /queries \(an array: \{"queries": \["pdf forms"\]\}\)/);
		await assert.rejects(searchSkills({}, skills), /queries \(an array/);
		const twice = [skills[0]!, { ...skills[0]!, description: "Copy" }];
		await assert.rejects(searchSkills({ skill: "security-audit" }, twice), /^Error: Ambiguous skill "security-audit"/);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("searchSkills with several queries returns each query's best match once, at its highest score", async () => {
	const { directory, skills } = await fixture();
	try {
		await writeFile(skills[2].filePath, "Summarise merged changes.\n");
		const found = await searchSkills({ queries: ["security audit", "release notes", "audit vulnerabilities"] }, skills);
		assert.deepEqual(found.structured.matches.map(({ name, score }) => ({ name, score })), [{ name: "security-audit", score: 6 }, { name: "release-notes", score: 6 }]);
		assert.match(found.text, /Check every input for injection[\s\S]*Summarise merged changes/);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("registering offers skill_search to durable workers, keeps other entries, and searches the latest skills", async () => {
	const { directory, skills } = await fixture();
	const globals = globalThis as Record<symbol, unknown>;
	const saved = globals[REGISTRY];
	const other = { name: "workers.ext.other" };
	globals[REGISTRY] = new Map<string, unknown>([[other.name, other]]);
	try {
		let current = skills.slice(2);
		const unregister = registerWorkerSkills(() => current);
		const registry = globals[REGISTRY] as Map<string, any>;
		assert.equal(registry.get(other.name), other);
		const extension = registry.get(WORKER_EXTENSION_NAME);
		const tool = extension.tools.find((item: any) => item.name === "skill_search");
		assert.equal(tool.replay, "safe");
		assert.equal((await tool.execute({ queries: ["security audit"] })).structuredOutput.matches.length, 0);
		current = skills;
		const result = await tool.execute({ queries: ["security audit"] });
		assert.equal(result.structuredOutput.matches[0].name, "security-audit");
		assert.equal(result.structuredOutput.matches[0].content, "Check every input for injection.");
		assert.deepEqual(result.details.skillReads, [{ name: "security-audit" }]);
		const page = await tool.execute({ skill: "security-audit", offset: 6 });
		assert.equal(page.structuredOutput.matches[0].content, "every input for injection.");
		assert.equal(result.output[0].type, "text");
		const section = extension.sections.find((item: any) => item.key === "skill_search");
		assert.match(section.render({ agent: { tools: [{ name: "skill_search" }] } }), /skill_search/);
		assert.equal(section.render({ agent: { tools: [{ name: "bash" }] } }), undefined);
		assert.match(section.render({ agent: { tools: [{ name: "codemode" }], callable: [{ name: "skill_search" }] } }), /skill_search/);
		assert.equal(section.render({ agent: { tools: [{ name: "codemode" }], callable: [{ name: "bash" }] } }), undefined);

		// An unregister from a replaced registration leaves the replacement; the current one removes the entry.
		const unregisterAgain = registerWorkerSkills(() => current);
		const replacement = registry.get(WORKER_EXTENSION_NAME);
		assert.notEqual(replacement, extension);
		unregister();
		assert.equal(registry.get(WORKER_EXTENSION_NAME), replacement);
		unregisterAgain();
		assert.equal(registry.has(WORKER_EXTENSION_NAME), false);
		assert.equal(registry.get(other.name), other);
	} finally {
		if (saved === undefined) delete globals[REGISTRY]; else globals[REGISTRY] = saved;
		await rm(directory, { recursive: true, force: true });
	}
});

test("after a reload the worker extension is withdrawn unless a next instance registered its own", (t) => {
	const globals = globalThis as Record<symbol, unknown>;
	const saved = globals[REGISTRY];
	globals[REGISTRY] = new Map<string, unknown>();
	t.mock.timers.enable({ apis: ["setTimeout"] });
	try {
		const load = () => {
			const handlers = new Map<string, any>();
			skillsCatalog({ on: (name: string, handler: any) => handlers.set(name, handler), registerCommand() {}, registerTool() {}, getCommands: () => [], appendEntry() {} } as any);
			return (reason: string) => handlers.get("session_shutdown")({ type: "session_shutdown", reason });
		};
		const registry = globals[REGISTRY] as Map<string, unknown>;
		const shutdownOld = load();
		shutdownOld("reload");
		const shutdownNext = load();
		const replacement = registry.get(WORKER_EXTENSION_NAME);
		t.mock.timers.tick(RELOAD_GRACE_MS);
		assert.equal(registry.get(WORKER_EXTENSION_NAME), replacement, "the old instance's timer leaves the replacement");
		shutdownNext("reload");
		assert.equal(registry.has(WORKER_EXTENSION_NAME), true, "the extension stays through the grace");
		t.mock.timers.tick(RELOAD_GRACE_MS);
		assert.equal(registry.has(WORKER_EXTENSION_NAME), false, "no instance followed the reload: the extension is withdrawn");
	} finally {
		if (saved === undefined) delete globals[REGISTRY]; else globals[REGISTRY] = saved;
	}
});

/**
 * Runs `tasks` as successive inputs of one durable worker conversation whose skill_search extension sees `getSkills`,
 * offering the tools `tools`, and returns the messages of each model request. With `restart`, the runtime is closed and
 * what the extension held in memory is dropped before each task but the first; `calls` are tool calls the model makes
 * first.
 */
async function workerRequests(getSkills: () => readonly SearchableSkill[], tools: string[], tasks: string[], { restart = false, calls = [] as ReturnType<typeof fauxToolCall>[] } = {}) {
	const faux = fauxProvider(), model = faux.getModel(), sessionId = `memory-${crypto.randomUUID()}`;
	const sessionDir = restart ? await mkdtemp(join(tmpdir(), "pi-skills-store-")) : "";
	const requests: any[][] = [];
	const answer = (message: ReturnType<typeof fauxAssistantMessage>) => (context: any) => { requests.push(structuredClone(context.messages)); return message; };
	faux.setResponses([...calls.map((call) => answer(fauxAssistantMessage(call, { stopReason: "toolUse" }))), ...tasks.map(() => answer(fauxAssistantMessage("done")))] as never);
	const registry = { getAll: () => [model], getProvider: () => undefined, hasConfiguredAuth: () => true, getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }), stream: faux.provider.stream, streamSimple: faux.provider.streamSimple };
	const ctx = { cwd: process.cwd(), sessionManager: { getSessionId: () => sessionId, getSessionDir: () => sessionDir }, modelRegistry: registry } as any;
	const open = (extension = workerSkillsExtension) => getDurableRuntime(ctx, "pi-config-test", [extension(getSkills)]);
	try {
		let runtime = await open();
		let worker = await runtime.harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: model.provider, modelId: model.id }, tools: tools.map((name) => ({ name })) as never } }, BACKGROUND_CONTEXT);
		for (const [index, content] of tasks.entries()) {
			if (restart && index > 0) {
				await closeDurableRuntime(ctx, "pi-config-test");
				const globals = globalThis as Record<symbol, unknown>;
				for (const key of Object.getOwnPropertySymbols(globals)) if (Symbol.keyFor(key)?.startsWith("pi-config.")) delete globals[key];
				const fresh = "../extensions/skills-catalog-core.ts?restart=" + crypto.randomUUID();
				runtime = await open(((await import(fresh)) as typeof import("../extensions/skills-catalog-core.ts")).workerSkillsExtension);
				worker = (await runtime.harness.conversation(worker.id, BACKGROUND_CONTEXT))!;
			}
			assert.equal((await (await worker.submit({ type: "input", content }, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT)).status, "done");
		}
	} finally {
		await closeDurableRuntime(ctx, "pi-config-test");
		if (sessionDir) await rm(sessionDir, { recursive: true, force: true });
	}
	assert.equal(requests.length, calls.length + tasks.length);
	return requests;
}

/** Each request begins with the messages of the one before it, unchanged. */
function assertEarlierUnchanged(requests: any[][]) {
	for (const [index, request] of requests.slice(1).entries()) assert.deepEqual(request.slice(0, requests[index]!.length), requests[index], "request " + (index + 2));
}

const skillBlocks = (messages: any[]) => JSON.stringify(messages).match(/<skill name=/g)?.length ?? 0;
const firstUser = (messages: any[]) => messages.find((message) => message.role === "user");

test("a worker offered skill_search gets the one skill its task matches, leading its first user message", async () => {
	const { directory, skills } = await fixture();
	try {
		const [request] = await workerRequests(() => skills, ["skill_search"], ["audit security vulnerabilities in the login handler"]);
		assert.equal(skillBlocks(request!), 1);
		const [block, task] = firstUser(request!).content;
		assert.match(block.text, /^<skill name="security-audit" location="[^"]+">\n[\s\S]*Check every input for injection\.\n<\/skill>$/);
		assert.equal(task.text, "audit security vulnerabilities in the login handler");
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("a worker whose task matches no skill gets no skill block", async () => {
	const { directory, skills } = await fixture();
	try {
		const [request] = await workerRequests(() => skills, ["skill_search"], ["water the garden"]);
		assert.equal(skillBlocks(request!), 0);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("a worker not offered skill_search gets no skill block", async () => {
	const { directory, skills } = await fixture();
	try {
		const [request] = await workerRequests(() => skills, [], ["audit security vulnerabilities in the login handler"]);
		assert.equal(skillBlocks(request!), 0);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("a worker whose first request comes before the main session's skills are known gets its skill once they are", async () => {
	const { directory, skills } = await fixture();
	try {
		let current: readonly SearchableSkill[] = [];
		const [first, second] = await workerRequests(() => { const seen = current; current = skills; return seen; }, ["skill_search"], ["audit security vulnerabilities in the login handler", "now check the logout handler"]);
		assert.equal(skillBlocks(first!), 0);
		assert.equal(skillBlocks(second!), 1);
		assertEarlierUnchanged([first!, second!]);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("every request of a worker conversation carries the same skill block, also after the skill index changes", async () => {
	const { directory, skills } = await fixture();
	try {
		let current: readonly SearchableSkill[] = skills;
		const [first, second] = await workerRequests(() => { const seen = current; current = []; return seen; }, ["skill_search"], ["audit security vulnerabilities in the login handler", "now check the logout handler"]);
		assert.equal(skillBlocks(first!), 1);
		assert.equal(skillBlocks(second!), 1);
		const prefix = (messages: any[]) => JSON.stringify(messages.slice(0, messages.indexOf(firstUser(messages)) + 1));
		assert.equal(prefix(second!), prefix(first!));
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("skills that arrive between the tool rounds of a run add the block after what was sent, where it stays", async () => {
	const { directory, skills } = await fixture();
	try {
		let current: readonly SearchableSkill[] = [];
		const requests = await workerRequests(() => { const seen = current; current = skills; return seen; }, ["skill_search"], ["audit security vulnerabilities in the login handler", "now check the logout handler"],
			{ calls: [fauxToolCall("skill_search", { queries: ["gardening"] })] });
		assert.deepEqual(requests.map(skillBlocks), [0, 1, 1]);
		assertEarlierUnchanged(requests);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("after a restart with other skills a worker conversation keeps its earlier messages", async () => {
	const { directory, skills } = await fixture();
	try {
		for (const [before, after, blocks] of [[skills, skills.slice(2), 1], [skills.slice(2), skills, 0]] as const) {
			let current: readonly SearchableSkill[] = before;
			const requests = await workerRequests(() => { const seen = current; current = after; return seen; }, ["skill_search"], ["audit security vulnerabilities in the login handler", "now check the logout handler"], { restart: true });
			assert.deepEqual(requests.map(skillBlocks), [blocks, blocks]);
			assertEarlierUnchanged(requests);
		}
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("a skill too long for the budget is cut, and the other queries keep their best match, whatever the order", async () => {
	const directory = await mkdtemp(join(tmpdir(), "pi-skills-budget-"));
	try {
		const skills = ["alpha", "beta", "gamma"].map((name) => ({ name, description: "topic", filePath: join(directory, name + ".md") }));
		await writeFile(skills[0]!.filePath, "a".repeat(25_000));
		await writeFile(skills[1]!.filePath, "Short beta.");
		await writeFile(skills[2]!.filePath, "g".repeat(25_000));
		for (const queries of [["alpha", "beta", "gamma"], ["beta", "gamma", "alpha"], ["gamma", "alpha", "beta"]]) {
			const { text, structured } = await searchSkills({ queries }, skills);
			assert.deepEqual(structured.matches.map((match) => match.name), queries);
			assert.ok(text.length <= 24_000 && text.length > 23_000, String(text.length));
			const of = (name: string) => structured.matches.find((match) => match.name === name)!;
			assert.equal(of("beta").content, "Short beta.");
			assert.equal(of("beta").nextOffset, undefined);
			for (const name of ["alpha", "gamma"]) assert.ok(of(name).nextOffset! > 11_000, name);
		}
		const many = Array.from({ length: 10 }, (_, index) => ({ name: "skill" + index, description: "topic", filePath: skills[1]!.filePath }));
		assert.equal((await searchSkills({ queries: many.map((skill) => skill.name) }, many)).structured.matches.length, 10);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("a worker gets a whole skill_search page of a skill in a three-byte script, or of very short lines", async () => {
	const directory = await mkdtemp(join(tmpdir(), "pi-skills-bytes-"));
	try {
		const filePath = join(directory, "tutorial.md");
		const extension = workerSkillsExtension(() => [{ name: "tutorial", description: "example", filePath }]);
		for (const body of ["步骤示例".repeat(6500), "ab\n".repeat(9000)]) {
			await writeFile(filePath, body);
			const faux = fauxProvider(), models = createModels(), registry = createRegistry();
			models.setProvider(faux.provider);
			registry.install(extension);
			let received = "";
			faux.setResponses([
				fauxAssistantMessage(fauxToolCall("skill_search", { skill: "tutorial" }), { stopReason: "toolUse" }),
				(context) => { received = JSON.stringify(context.messages.filter((message) => message.role === "toolResult")); return fauxAssistantMessage("done"); },
			]);
			const harness = await Harness.open(new MemoryStorage(), { models: () => models, registry, env: () => new NodeExecutionEnv({ cwd: directory }) }, BACKGROUND_CONTEXT);
			harness.resume();
			try {
				const model = faux.getModel();
				const worker = await harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: model.provider, modelId: model.id }, extensions: [extension] } }, BACKGROUND_CONTEXT);
				assert.equal((await (await worker.submit({ type: "input", content: "go" }, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT)).status, "done");
			} finally { await harness.close(BACKGROUND_CONTEXT); }
			assert.match(received, /Continue: skill_search .*<\/skill>/);
			assert.doesNotMatch(received, /Output truncated/);
		}
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("more queries than the budget has room for return the first ones' matches, and an empty skill keeps its place", async () => {
	const directory = await mkdtemp(join(tmpdir(), "pi-skills-many-"));
	try {
		const skill = async (name: string, body: string) => { const filePath = join(directory, name + ".md"); await writeFile(filePath, body); return { name, description: "topic", filePath }; };
		const many = await Promise.all(Array.from({ length: 150 }, (_, index) => skill("skill" + index, "Body text. ".repeat(100))));
		const queries = many.map((item) => item.name);
		const { text, structured } = await searchSkills({ queries }, many);
		const found = structured.matches.map((match) => match.name);
		assert.ok(found.length > 8 && text.length <= 24_000, found.length + " matches, " + text.length + " characters");
		assert.deepEqual(found, queries.slice(0, found.length));
		const mixed = [await skill("long", "x".repeat(25_000)), await skill("empty", ""), await skill("short", "Short body.")];
		assert.deepEqual((await searchSkills({ queries: ["long", "empty", "short"] }, mixed)).structured.matches.map((match) => match.name), ["long", "empty", "short"]);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});
