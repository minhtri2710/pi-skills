import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { expandSkillTokens, findAutoloadSkill, getAutoloadedSkills, getLastState, isExplicitSkillInvocation, loadSkill, matchSkills, stripFrontmatter } from "../extensions/skills-catalog-core.ts";

const skills = [
	{ name: "frontend-design", description: "Design polished responsive frontend interfaces" },
	{ name: "security-audit", description: "Audit code for security vulnerabilities" },
	{ name: "bug-diagnosis", description: "Diagnose hard bugs and failing tests" },
];

test("session catalog setting uses the most recent state on the active branch", () => {
	assert.equal(getLastState([
		{ type: "custom", customType: "skills-catalog-state", data: { enabled: true } },
		{ type: "custom", customType: "other", data: { enabled: false } },
		{ type: "custom", customType: "skills-catalog-state", data: { enabled: false } },
	]), false);
	assert.equal(getLastState([{ type: "custom", customType: "skills-catalog-state", data: { enabled: true } }]), true);
	assert.equal(getLastState([]), false);
});

test("a two-letter name and a plural match a skill, whichever side has the plural, and count once", () => {
	const catalog = [{ name: "ui-review", description: "Review a screen" }, { name: "query-tuning", description: "Tune a slow index" }, { name: "pdf-forms", description: "Fill in forms" }, { name: "css", description: "Write CSS" }];
	const names = (query: string) => matchSkills(query, catalog).map((match) => match.skill.name);
	assert.deepEqual(names("ui"), ["ui-review"]);
	assert.deepEqual(names("queries"), ["query-tuning"]);
	assert.deepEqual(names("indexes"), ["query-tuning"]);
	assert.deepEqual(names("form"), ["pdf-forms"]);
	assert.deepEqual(names("cs"), [], "a word that ends in ss is no plural");
	assert.equal(matchSkills("form forms", catalog)[0]!.matchedTerms, 1);
});

test("small words do not match a skill, a real two-term match still does", () => {
	const git = [{ name: "git-commit", description: "Commit staged changes in git with a good message" }];
	// "commit" is a name hit; the small word "in" also appears in the description but must not count as a second term.
	assert.equal(findAutoloadSkill("what is the commit in this repo", git), undefined);
	assert.equal(findAutoloadSkill("commit my changes", git)?.skill.name, "git-commit");
});

test("skill matching ranks name hits and avoids generic one-word autoloads", () => {
	assert.equal(matchSkills("frontend responsive design", skills)[0].skill.name, "frontend-design");
	assert.equal(findAutoloadSkill("please help me", skills), undefined);
	// Two description words without a name word do not autoload.
	assert.equal(findAutoloadSkill("failing tests again", skills), undefined);
	assert.equal(findAutoloadSkill("bug in failing tests", skills)?.skill.name, "bug-diagnosis");
	assert.equal(findAutoloadSkill("audit security vulnerabilities", skills)?.skill.name, "security-audit");
	assert.equal(findAutoloadSkill("/skills list security audit", skills), undefined);
	assert.equal(findAutoloadSkill("/skill:security-audit", skills), undefined);
	assert.equal(findAutoloadSkill('<skill name="security-audit">body</skill>\n\nAudit code', skills), undefined);
	assert.equal(isExplicitSkillInvocation("/skill:security-audit"), true);
	assert.equal(isExplicitSkillInvocation("audit security vulnerabilities"), false);
});

test("scattered words, paths and fenced blocks autoload nothing; a skill asked for by name still loads", () => {
	const browser = [{ name: "agent-browser", description: "Browser automation CLI for AI agents. Use when the user needs to interact with websites, navigate pages, fill forms, test web apps, or use cloud browsers." }];
	const loads = (prompt: string) => findAutoloadSkill(prompt, browser)?.skill.name === "agent-browser";
	assert.equal(loads("so sánh agent cua Pi voi browser cua Antigravity"), false);
	const review = "I reviewed all 14 packages again. Antigravity has a browser subagent and custom agents in `.agents/agents/*.md`, " +
		"nesting more than one level, cloud remote agents, MCP apps and hooks, while our teamwork package runs every worker in place in the current directory.";
	assert.equal(loads(review), false);
	assert.equal(loads(`${review} Now use agent-browser to check the page.`), true);
	assert.equal(loads("use agent-browser to open the page"), true);
	assert.equal(loads("read docs/browser agents/list.md"), false);
	assert.equal(loads("why does this fail\n```\nbrowser agent\n```"), false);
});

test("frontmatter is removed without changing the skill instructions", () => {
	assert.equal(stripFrontmatter("---\nname: x\ndescription: y\n---\n\n# Instructions\nDo the work."), "# Instructions\nDo the work.");
	assert.equal(stripFrontmatter("\uFEFF---\r\nname: x\r\n---\r\nBody"), "Body");
	assert.equal(stripFrontmatter("# No frontmatter"), "# No frontmatter");
});

test("loading a skill resolves its directory and bounds output", async () => {
	const directory = await mkdtemp(join(tmpdir(), "pi-skills-[x]-"));
	try {
		const filePath = join(directory, "SKILL.md");
		await writeFile(filePath, "---\nname: test\ndescription: test\n---\n0123456789", "utf8");
		const loaded = await loadSkill({ name: "test", filePath }, 5);
		const literal = (value: string) => new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
		assert.match(loaded, literal(`location="${filePath}"`));
		assert.match(loaded, literal(`References are relative to ${directory}.`));
		assert.match(loaded, /01234\n\[Skill content truncated\.\]/);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("a skill autoloaded before a compaction that dropped it may load again; one the compaction kept may not", () => {
	const session = SessionManager.inMemory("/tmp");
	session.appendCustomMessageEntry("skill-autoload", "dropped", false, { skill: "dropped" });
	session.appendMessage({ role: "user", content: "b", timestamp: 1 });
	const keptId = session.appendCustomMessageEntry("skill-autoload", "kept", false, { skill: "kept" });
	session.appendMessage({ role: "user", content: "d", timestamp: 2 });
	session.appendCompaction("summary", keptId, 100);
	const afterId = session.appendCustomMessageEntry("skill-autoload", "after", false, { skill: "after" });
	assert.deepEqual(getAutoloadedSkills(session.buildContextEntries()), ["kept", "after"]);
	// A later compaction that keeps only what follows it drops the earlier ones too.
	session.appendCompaction("summary2", afterId, 100);
	assert.deepEqual(getAutoloadedSkills(session.buildContextEntries()), ["after"]);
	// A first kept entry that is not on the branch leaves only what follows the compaction.
	const other = SessionManager.inMemory("/tmp");
	other.appendCustomMessageEntry("skill-autoload", "dropped", false, { skill: "dropped" });
	other.appendCompaction("summary", "gone", 100);
	other.appendCustomMessageEntry("skill-autoload", "after", false, { skill: "after" });
	assert.deepEqual(getAutoloadedSkills(other.buildContextEntries()), ["after"]);
});

test("autoloaded skills are tracked from custom message entries on the branch", () => {
	assert.deepEqual(getAutoloadedSkills([
		{ type: "custom_message", customType: "skill-autoload", details: { skill: "security-audit" } },
		{ type: "custom_message", customType: "other", details: { skill: "ignored" } },
		{ type: "custom_message", customType: "skill-autoload", details: { skill: "bug-diagnosis" } },
		{ type: "custom_message", customType: "skill-autoload", details: { skill: "security-audit" } },
	]), ["security-audit", "bug-diagnosis"]);
	assert.deepEqual(getAutoloadedSkills([]), []);
});

test("an empty frontmatter keeps the body, even one that holds a horizontal rule", () => {
	assert.equal(stripFrontmatter("---\n---\nBody\n\n---\n\nMore"), "Body\n\n---\n\nMore");
	assert.equal(stripFrontmatter("---\r\n---\r\nBody"), "Body");
	assert.equal(stripFrontmatter("---\nname: x\n---\nBody\n---\nrule"), "Body\n---\nrule");
});

test("a skill name and path are escaped in the block's attributes and body directory line", async () => {
	const directory = await mkdtemp(join(tmpdir(), "pi-skills-test-<x>&\"-"));
	try {
		const filePath = join(directory, "a\"b<c.md");
		await writeFile(filePath, "body", "utf8");
		const loaded = await loadSkill({ name: 'x" evil="1', filePath });
		assert.match(loaded, /^<skill name="x&quot; evil=&quot;1" location="[^"]*pi-skills-test-&lt;x&gt;&amp;&quot;-[^"]*a&quot;b&lt;c\.md">/);
		assert.ok(loaded.includes(`References are relative to ${directory.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}.`));
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("expandSkillTokens skips /skill:name inside fenced code blocks", async () => {
	const directory = await mkdtemp(join(tmpdir(), "pi-skills-fence-"));
	try {
		const filePath = join(directory, "SKILL.md");
		await writeFile(filePath, "---\nname: audit\n---\nAudit steps", "utf8");
		const skills = new Map([["audit", { name: "audit", filePath }]]);
		assert.equal(await expandSkillTokens("example:\n```\n/skill:audit\n```", skills), undefined);
		assert.equal(await expandSkillTokens("example:\n```md\nrun /skill:audit\n```", skills), undefined);
		assert.equal(await expandSkillTokens("example:\n~~~~\n/skill:audit\n~~~~", skills), undefined);
		assert.equal(await expandSkillTokens("example:\n```\n/skill:audit\n", skills), undefined);
		assert.equal(await expandSkillTokens("example:\n````\n```\n/skill:audit\n```\n````", skills), undefined);
		const loaded = new Set<string>();
		const mixed = await expandSkillTokens("before /skill:audit\n```\n/skill:audit\n```\nafter /skill:audit", skills, loaded);
		assert.ok(mixed);
		assert.deepEqual([...loaded], ["audit"]);
		assert.equal(mixed.split("Audit steps").length, 3);
		assert.ok(mixed.includes("```\n/skill:audit\n```"));
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("a /skill:name in the middle of a message inserts that skill once; a leading one is left to Pi", async () => {
	const directory = await mkdtemp(join(tmpdir(), "pi-skills-test-"));
	try {
		const filePath = join(directory, "SKILL.md");
		await writeFile(filePath, "---\nname: audit\n---\nAudit steps", "utf8");
		const skills = new Map([["audit", { name: "audit", filePath }]]);
		const expanded = await expandSkillTokens("please run /skill:audit and then (/skill:audit) again", skills);
		assert.ok(expanded?.startsWith("please run <skill name=\"audit\""));
		assert.equal(expanded?.split("Audit steps").length, 3);
		assert.equal(await expandSkillTokens("/skill:audit now", skills), undefined);
		assert.equal(await expandSkillTokens("a /skill:missing b", skills), undefined);
		assert.equal(await expandSkillTokens("a/skill:audit b", skills), undefined);
		assert.equal(await expandSkillTokens("plain text", skills), undefined);
		assert.equal(isExplicitSkillInvocation("do this /skill:audit"), true);
		assert.equal(findAutoloadSkill("security audit /skill:security-audit", [{ name: "security-audit", description: "Audit security" }]), undefined);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});
