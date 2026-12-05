import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerWorkerSkills, searchSkills, WORKER_EXTENSION_NAME } from "../extensions/skills-catalog-core.ts";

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
		const found = await searchSkills("security audit vulnerabilities", skills);
		assert.deepEqual(found.structured.matches.map((match) => match.name), ["security-audit"]);
		assert.match(found.text, /Check every input for injection/);
		const none = await searchSkills("completely unrelated gardening", skills);
		assert.deepEqual(none.structured, { matches: [] });
		assert.equal(none.text, "No matching skills found.");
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
		assert.equal((await tool.execute({ query: "security audit" })).structuredOutput.matches.length, 0);
		current = skills;
		const result = await tool.execute({ query: "security audit" });
		assert.equal(result.structuredOutput.matches[0].name, "security-audit");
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
