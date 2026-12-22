import test from "node:test";
import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initTheme } from "@earendil-works/pi-coding-agent";
import * as config from "../extensions/config.ts";

initTheme();
const plain = (lines: string[]) => lines.join("\n").replace(/\u001b\[[0-9;]*m/gu, "");

// An agent dir with one top-level skill, one top-level extension and a local package with a skill and an extension.
async function fixture() {
	const agentDir = await mkdtemp(join(tmpdir(), "pi-config-agent-"));
	// Pi also reads skills under ~/.agents: the fixture's home has none.
	const home = await mkdtemp(join(tmpdir(), "pi-config-home-")), realHome = process.env.HOME;
	const cwd = await mkdtemp(join(tmpdir(), "pi-config-cwd-"));
	await mkdir(join(agentDir, "skills/notes"), { recursive: true });
	await writeFile(join(agentDir, "skills/notes/SKILL.md"), "---\nname: notes\ndescription: Take notes\n---\nbody");
	await mkdir(join(agentDir, "extensions"), { recursive: true });
	await writeFile(join(agentDir, "extensions/hello.js"), "export default function () {}");
	const pkg = join(agentDir, "pkg");
	await mkdir(join(pkg, "skills/review"), { recursive: true });
	await mkdir(join(pkg, "extensions"), { recursive: true });
	await writeFile(join(pkg, "package.json"), JSON.stringify({ name: "pkg", pi: { extensions: ["./extensions/a.js"], skills: ["./skills"] } }));
	await writeFile(join(pkg, "extensions/a.js"), "export default function () {}");
	await writeFile(join(pkg, "skills/review/SKILL.md"), "---\nname: review\ndescription: Review code\n---\nbody");
	await writeFile(join(agentDir, "settings.json"), JSON.stringify({ packages: ["./pkg"], theme: "dark" }, null, 2));
	process.env.HOME = home;
	return { agentDir, cwd, where: { cwd, agentDir, projectTrusted: false }, cleanup: async () => { if (realHome === undefined) delete process.env.HOME; else process.env.HOME = realHome; await Promise.all([agentDir, cwd, home].map((dir) => rm(dir, { recursive: true, force: true }))); } };
}

test("config fixtures restore an originally absent HOME", async () => {
	const originalHome = process.env.HOME;
	try {
		delete process.env.HOME;
		const { cleanup } = await fixture();
		await cleanup();
		assert.equal(process.env.HOME, undefined);
	} finally {
		if (originalHome === undefined) delete process.env.HOME;
		else process.env.HOME = originalHome;
	}
});

test("skills and extensions toggle through the settings that declare them, and Pi reads them back as changed", async () => {
	const { agentDir, where, cleanup } = await fixture();
	try {
		const { settingsManager, skills, extensions } = await config.loadResources(where);
		assert.deepEqual(skills.map((skill) => [skill.label, skill.enabled]).sort(), [["notes", true], ["review", true]]);
		assert.ok(extensions.some((item) => item.label === "hello.js"));
		assert.ok(extensions.some((item) => item.label === "pkg"));
		for (const item of [...skills, ...extensions.filter((item) => ["hello.js", "pkg"].includes(item.label))]) await config.toggleResource(settingsManager, item, false, where);
		const off = await config.loadResources(where);
		assert.deepEqual([...off.skills, ...off.extensions].filter((item) => item.enabled).map((item) => item.label), []);
		const saved = JSON.parse(await readFile(join(agentDir, "settings.json"), "utf8"));
		assert.equal(saved.theme, "dark");
		assert.deepEqual(saved.skills, ["-skills/notes/SKILL.md"]);
		assert.deepEqual(saved.packages, [{ source: "./pkg", skills: ["-skills/review/SKILL.md"], extensions: ["-extensions/a.js"] }]);
		// Turning one back on replaces its entry instead of adding a second.
		await config.toggleResource(off.settingsManager, off.skills.find((item) => item.label === "notes")!, true, where);
		assert.deepEqual(JSON.parse(await readFile(join(agentDir, "settings.json"), "utf8")).skills, ["+skills/notes/SKILL.md"]);
		assert.equal((await config.loadResources(where)).skills.find((item) => item.label === "notes")?.enabled, true);
	} finally {
		await cleanup();
	}
});

test("toggles through two settings managers of the same settings file run one after another, so neither is lost", async () => {
	const { agentDir, where, cleanup } = await fixture();
	try {
		await mkdir(join(agentDir, "skills/drafts"), { recursive: true });
		await writeFile(join(agentDir, "skills/drafts/SKILL.md"), "---\nname: drafts\ndescription: Drafts\n---\nbody");
		// Each toggle rewrites the same skills list: one that read the file before the other wrote it would drop the other's entry.
		const [one, two] = await Promise.all([config.loadResources(where), config.loadResources(where)]);
		await Promise.all([
			config.toggleResource(one.settingsManager, one.skills.find((item) => item.label === "notes")!, false, where),
			config.toggleResource(two.settingsManager, two.skills.find((item) => item.label === "drafts")!, false, where),
		]);
		const saved = JSON.parse(await readFile(join(agentDir, "settings.json"), "utf8"));
		assert.deepEqual(saved.skills.sort(), ["-skills/drafts/SKILL.md", "-skills/notes/SKILL.md"]);
	} finally {
		await cleanup();
	}
});

test("a toggle rereads the settings, keeps plain entries and reports an unreadable file on every toggle", async () => {
	const { agentDir, where, cleanup } = await fixture();
	try {
		await mkdir(join(agentDir, "extra/x"), { recursive: true });
		await writeFile(join(agentDir, "extra/x/SKILL.md"), "---\nname: extra\ndescription: Extra\n---\nbody");
		await mkdir(join(agentDir, "pkg/skills/other"), { recursive: true });
		await writeFile(join(agentDir, "pkg/skills/other/SKILL.md"), "---\nname: other\ndescription: Other\n---\nbody");
		const settings = join(agentDir, "settings.json");
		const { settingsManager, skills } = await config.loadResources(where);
		// Changed after /config opened: the toggle builds on this, not on the snapshot.
		await writeFile(settings, JSON.stringify({ skills: ["extra/x/SKILL.md"], packages: [{ source: "./pkg", skills: ["skills/review/SKILL.md"] }] }));
		const byLabel = <T extends { label: string }>(list: T[], label: string) => list.find((item) => item.label === label)!;
		await Promise.all(["notes", "review"].map((label) => config.toggleResource(settingsManager, byLabel(skills, label), false, where)));
		const fresh = await config.loadResources(where);
		await config.toggleResource(fresh.settingsManager, byLabel(fresh.skills, "extra"), false, where);
		await config.toggleResource(fresh.settingsManager, byLabel(fresh.skills, "extra"), true, where);
		const saved = JSON.parse(await readFile(settings, "utf8"));
		assert.deepEqual(saved.skills, ["extra/x/SKILL.md", "-skills/notes/SKILL.md", "+extra/x/SKILL.md"]);
		assert.deepEqual(saved.packages, [{ source: "./pkg", skills: ["skills/review/SKILL.md", "-skills/review/SKILL.md"] }]);
		// The plain entries still load extra and keep the package's other skill off.
		assert.deepEqual((await config.loadResources(where)).skills.map((item) => [item.label, item.enabled]).sort(), [["extra", true], ["notes", false], ["other", false], ["review", false]]);
		await writeFile(settings, "{ broken");
		for (const _ of [1, 2]) await assert.rejects(config.toggleResource(fresh.settingsManager, byLabel(fresh.skills, "notes"), true, where));
		assert.equal(await readFile(settings, "utf8"), "{ broken");
	} finally {
		await cleanup();
	}
});

test("enabling one skill from an explicitly empty package filter keeps its sibling disabled", async () => {
	const { agentDir, where, cleanup } = await fixture();
	try {
		const packageJson = join(agentDir, "pkg/package.json");
		await writeFile(packageJson, JSON.stringify({ name: "pkg", pi: { skills: ["./skills"] } }));
		await mkdir(join(agentDir, "pkg/skills/other"), { recursive: true });
		await writeFile(join(agentDir, "pkg/skills/other/SKILL.md"), "---\nname: other\ndescription: Other\n---\nbody");
		const settingsFile = join(agentDir, "settings.json");
		await writeFile(settingsFile, JSON.stringify({ packages: [{ source: "./pkg", skills: [] }] }));
		const { settingsManager, skills } = await config.loadResources(where);
		const review = skills.find((item) => item.label === "review")!;
		assert.equal(review.enabled, false);
		await config.toggleResource(settingsManager, review, true, where);
		const fresh = await config.loadResources(where);
		assert.equal(fresh.skills.find((item) => item.label === "review")?.enabled, true);
		assert.equal(fresh.skills.find((item) => item.label === "other")?.enabled, false);
		assert.deepEqual(JSON.parse(await readFile(settingsFile, "utf8")).packages[0].skills, ["!**", "+skills/review/SKILL.md"]);
	} finally { await cleanup(); }
});

test("toggling a project skill writes only to trusted project settings", async () => {
	const { agentDir, cwd, where, cleanup } = await fixture();
	try {
		const projectDir = join(cwd, ".pi");
		await mkdir(join(projectDir, "skills/project-review"), { recursive: true });
		await writeFile(join(projectDir, "skills/project-review/SKILL.md"), "---\nname: project-review\ndescription: Review code\n---\nbody");
		const projectSettings = join(projectDir, "settings.json"), userSettings = join(agentDir, "settings.json");
		await writeFile(projectSettings, JSON.stringify({ skills: ["skills/project-review/SKILL.md"] }));
		const trusted = { ...where, projectTrusted: true };
		const { settingsManager, skills } = await config.loadResources(trusted);
		const projectSkill = skills.find((item) => item.label === "project-review")!;
		assert.equal(projectSkill.metadata.scope, "project");
		await config.toggleResource(settingsManager, projectSkill, false, trusted);
		assert.deepEqual(JSON.parse(await readFile(projectSettings, "utf8")).skills, ["skills/project-review/SKILL.md", "-skills/project-review/SKILL.md"]);
		assert.equal((await config.loadResources(trusted)).skills.find((item) => item.label === "project-review")?.enabled, false);
		assert.deepEqual(JSON.parse(await readFile(userSettings, "utf8")), { packages: ["./pkg"], theme: "dark" });
	} finally { await cleanup(); }
});

test("toggling a package skill removes an equivalent directory exclude", async () => {
	const { agentDir, where, cleanup } = await fixture();
	try {
		const settingsFile = join(agentDir, "settings.json");
		await writeFile(settingsFile, JSON.stringify({ packages: [{ source: "./pkg", skills: ["!**", "-./skills/review/"] }] }));
		const { settingsManager, skills } = await config.loadResources(where);
		const review = skills.find((item) => item.label === "review")!;
		assert.equal(review.enabled, false);
		await config.toggleResource(settingsManager, review, true, where);
		assert.deepEqual(JSON.parse(await readFile(settingsFile, "utf8")).packages[0].skills, ["!**", "+skills/review/SKILL.md"]);
		assert.equal((await config.loadResources(where)).skills.find((item) => item.label === "review")?.enabled, true);
	} finally { await cleanup(); }
});

test("opening config reports an invalid settings file", async () => {
	const { agentDir, where, cleanup } = await fixture();
	try {
		await writeFile(join(agentDir, "settings.json"), "{broken");
		await assert.rejects(config.loadResources(where), /JSON|settings/i);
	} finally { await cleanup(); }
});

test("a BOM-prefixed mcp.json is read like Pi configuration JSON", async () => {
	const { agentDir, where, cleanup } = await fixture();
	try {
		await writeFile(join(agentDir, "mcp.json"), `\uFEFF${JSON.stringify({ mcpServers: { docs: { url: "https://example.com/mcp" } } })}`);
		assert.deepEqual((await config.loadMcp(where)).map((item) => item.name), ["docs"]);
	} finally { await cleanup(); }
});

test("an MCP server toggles its enabled flag in place, keeping the rest of mcp.json and its permissions", async () => {
	const { agentDir, where, cleanup } = await fixture();
	try {
		const file = join(agentDir, "mcp.json");
		await writeFile(file, JSON.stringify({ mcpServers: { docs: { url: "https://example.com/mcp", headers: { Authorization: "Bearer ${TOKEN}" } }, local: { command: "uvx", args: ["tool"], enabled: false } }, extra: 1 }, null, 4), { mode: 0o600 });
		const servers = await config.loadMcp(where);
		assert.deepEqual(servers.map((item) => [item.name, item.enabled]), [["docs", true], ["local", false]]);
		await config.toggleMcp(servers[0], false);
		await config.toggleMcp(servers[1], true);
		const text = await readFile(file, "utf8");
		assert.deepEqual(JSON.parse(text), { mcpServers: { docs: { url: "https://example.com/mcp", headers: { Authorization: "Bearer ${TOKEN}" }, enabled: false }, local: { command: "uvx", args: ["tool"] } }, extra: 1 });
		assert.match(text, /^ {4}"mcpServers"/m);
		assert.equal((await stat(file)).mode & 0o777, 0o600);
		// Quick toggles run in turn: neither is lost.
		await Promise.all([config.toggleMcp(servers[0], true), config.toggleMcp(servers[1], false)]);
		assert.deepEqual(Object.entries(JSON.parse(await readFile(file, "utf8")).mcpServers as Record<string, { enabled?: boolean }>).map(([name, server]) => [name, server.enabled]), [["docs", undefined], ["local", false]]);
		// A symlinked mcp.json stays a link; the file it points to changes.
		const real = join(agentDir, "real-mcp.json");
		await writeFile(real, await readFile(file, "utf8"), { mode: 0o600 });
		await rm(file);
		await symlink(real, file);
		await config.toggleMcp(servers[0], false);
		assert.ok((await lstat(file)).isSymbolicLink());
		assert.equal(JSON.parse(await readFile(real, "utf8")).mcpServers.docs.enabled, false);
		await writeFile(real, "{ broken Bearer secret");
		await assert.rejects(config.loadMcp(where), (error: Error) => !error.message.includes("secret"));
		await assert.rejects(config.toggleMcp(servers[0], true), (error: Error) => /is not valid JSON/.test(error.message) && !error.message.includes("secret"));
		for (const bad of ["null", "[]", JSON.stringify({ mcpServers: "bad" })]) {
			await writeFile(real, bad);
			await assert.rejects(config.loadMcp(where), /is not valid JSON/);
		}
	} finally {
		await cleanup();
	}
});

test("tools toggle for the session, and hidden tools are not listed", () => {
	let active = ["read", "bash"];
	const pi = {
		getAllTools: () => [{ name: "read", description: "Read files\nmore" }, { name: "bash" }, { name: "web" }, { name: "secret", exposure: "hidden" }],
		getActiveTools: () => active,
		setActiveTools: (names: string[]) => { active = names; },
	} as any;
	const tools = config.loadTools(pi);
	assert.deepEqual(tools.map((tool) => [tool.name, tool.enabled]), [["bash", true], ["read", true], ["web", false]]);
	assert.equal(tools.find((tool) => tool.name === "read")?.description, "Read files");
	active = ["read", "read"];
	config.toggleTool(pi, tools.find((tool) => tool.name === "read")!, true);
	assert.deepEqual(active, ["read"]);
	config.toggleTool(pi, tools.find((tool) => tool.name === "web")!, true);
	config.toggleTool(pi, tools.find((tool) => tool.name === "bash")!, false);
	assert.deepEqual(active, ["read", "web"]);
	assert.throws(() => config.toggleTool({ ...pi, setActiveTools: () => {} }, tools.find((tool) => tool.name === "read")!, false), /did not deactivate/);
});

test("/config shows tabs, toggles the selected item, reports a failed save and reloads Pi once it closes", async () => {
	const handlers: Record<string, any> = {};
	config.default({ registerCommand: (name: string, command: any) => { handlers[name] = command; }, getAllTools: () => [], getActiveTools: () => [], setActiveTools() {} } as any);
	const { where, cleanup } = await fixture();
	const notes: [string, string][] = [];
	let reloaded = 0;
	const priorAgentDir = process.env.PI_CODING_AGENT_DIR;
	try {
		const ctx: any = {
			mode: "tui", cwd: where.cwd, isProjectTrusted: () => false,
			waitForIdle: async () => {}, reload: async () => { reloaded++; },
			ui: {
				notify: (message: string, level: string) => notes.push([level, message]),
				custom: async (factory: any) => {
					let closed = false;
					const view = factory({ requestRender() {}, terminal: { rows: 30 } }, { fg: (_color: string, text: string) => text, bold: (text: string) => text }, {}, () => { closed = true; });
					assert.match(plain(view.render(80)), /\[Skills\]\s+Extensions\s+Tools\s+MCP/);
					// Framed like /settings: a full-width border above and below.
					const framed = plain(view.render(80)).split("\n");
					assert.deepEqual([framed[0], framed.at(-1)], ["─".repeat(80), "─".repeat(80)]);
					view.handleInput("\t");
					assert.match(plain(view.render(80)), /\[Extensions\]/);
					view.handleInput("\t");
					// The Tools hint is longer than a narrow screen: it wraps instead of being cut off.
					const narrow = plain(view.render(40)).split("\n");
					assert.ok(narrow.every((line) => line.length <= 40));
					assert.match(narrow.join(" "), /other extensions can change\s+tools too/);
					view.handleInput("\u001b[Z");
					view.handleInput("\u001b[Z");
					view.handleInput(" ");
					assert.match(plain(view.render(80)), /notes\s+off/);
					// Closed before the save finishes: /config still waits for it and reloads.
					view.handleInput("\u001b");
					assert.equal(closed, true);
				},
			},
		};
		process.env.PI_CODING_AGENT_DIR = where.agentDir;
		await handlers.config.handler("", ctx);
		assert.deepEqual(notes, []);
		assert.equal(reloaded, 1);
		assert.deepEqual(JSON.parse(await readFile(join(where.agentDir, "settings.json"), "utf8")).skills, ["-skills/notes/SKILL.md"]);
		// A save that fails is reported and the item shows its real state; nothing was saved, so Pi does not reload.
		await writeFile(join(where.agentDir, "settings.json"), JSON.stringify({ packages: ["./pkg"] }));
		ctx.ui.custom = async (factory: any) => {
			const view = factory({ requestRender() {}, terminal: { rows: 30 } }, { fg: (_color: string, text: string) => text, bold: (text: string) => text }, {}, () => {});
			view.tabs[0].toggle = async () => { throw new Error("disk full"); };
			view.handleInput(" ");
			await Promise.all(view.saving);
			assert.match(plain(view.render(80)), /notes\s+on/);
		};
		await handlers.config.handler("", ctx);
		assert.deepEqual(notes.at(-1), ["error", "notes: disk full"]);
		assert.equal(reloaded, 1);
		await handlers.config.handler("", { ...ctx, mode: "print" });
		assert.match(notes.at(-1)![1], /interactive/);
	} finally {
		if (priorAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = priorAgentDir;
		await cleanup();
	}
});

test("the screen renders with Pi's own Theme, whose methods need their object", () => {
	initTheme("dark");
	const theme = (globalThis as any)[Symbol.for("@earendil-works/pi-coding-agent:theme")];
	assert.equal(theme.constructor.name, "Theme");
	const view = new config.ConfigView([{ title: "Tools", items: [], toggle() {}, hint: "Hint", empty: "No tools" }], { requestRender() {}, done() {}, notify() {}, theme });
	assert.match(plain(view.render(80)), /\[Tools\]/);
});

test("a long tab shows ten rows like /settings and scrolls with the selection", () => {
	const items = Array.from({ length: 25 }, (_, index) => ({ label: `tool-${String(index).padStart(2, "0")}`, enabled: true }));
	const view = new config.ConfigView([{ title: "Tools", items, toggle() {}, hint: "", empty: "" }], { requestRender() {}, done() {}, notify() {} });
	const visible = (): string[] => plain(view.render(80)).match(/tool-\d\d/g) ?? [];
	assert.equal(visible().length, 10);
	assert.equal(visible()[0], "tool-00");
	for (let index = 0; index < 20; index++) view.handleInput("\u001b[B");
	assert.ok(visible().includes("tool-20"));
	assert.ok(!visible().includes("tool-00"));
});

test("a project override inherits a disabled global MCP server, and a malformed args entry does not break the list", async () => {
	const { cwd, agentDir, where, cleanup } = await fixture();
	try {
		const trusted = { ...where, projectTrusted: true };
		await mkdir(join(cwd, ".pi"), { recursive: true });
		await writeFile(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: { docs: { url: "https://example.com/mcp", enabled: false }, bad: { command: "uvx", args: "not-a-list" }, invalid: 42 } }));
		await writeFile(join(cwd, ".pi/mcp.json"), JSON.stringify({ mcpServers: { docs: {} } }));
		const servers = await config.loadMcp(trusted);
		assert.deepEqual(servers.map((item) => [item.name, item.enabled]), [["docs", false], ["bad", true], ["docs", false]]);
		await config.toggleMcp(servers[2], true);
		assert.deepEqual(JSON.parse(await readFile(join(cwd, ".pi/mcp.json"), "utf8")).mcpServers.docs, { enabled: true });
	} finally {
		await cleanup();
	}
});

test("a rejected toggle with a non-Error value is reported safely", async () => {
	const item = { label: "x", enabled: true };
	const notes: string[] = [];
	const tab = { title: "T", items: [item], hint: "", empty: "", toggle: () => Promise.reject("disk failure") };
	const view = new config.ConfigView([tab], { requestRender() {}, done() {}, notify: (message) => notes.push(message) });
	view.change(tab, "0", "off");
	await Promise.all(view.saving);
	assert.deepEqual(notes, ["x: disk failure"]);
});

test("a toggle that finishes after a newer one on the same item does not overwrite it", async () => {
	const item = { label: "x", enabled: true };
	const releases: (() => void)[] = [], notes: string[] = [];
	const tab = { title: "T", items: [item], hint: "", empty: "", toggle: (_item: unknown, enabled: boolean) => new Promise<boolean>((resolve) => releases.push(() => resolve(enabled))) };
	const view = new config.ConfigView([tab], { requestRender() {}, done() {}, notify: (message) => notes.push(message) });
	let updates = 0;
	view.list.updateValue = (() => { updates++; }) as any;
	view.change(tab, "0", "off");
	view.change(tab, "0", "on");
	await new Promise((resolve) => setImmediate(resolve));
	// The newer toggle answers first, the older one last.
	releases[1]();
	while (view.saving.size > 1) await new Promise((resolve) => setImmediate(resolve));
	releases[0]();
	while (view.saving.size) await new Promise((resolve) => setImmediate(resolve));
	assert.equal(item.enabled, true);
	assert.equal(updates, 1);
	assert.deepEqual(notes, []);
});

async function mcpFixture() {
	const f = await fixture();
	const trusted = { ...f.where, projectTrusted: true };
	await mkdir(join(f.cwd, ".pi"), { recursive: true });
	return { ...f, trusted };
}

test("loadMcp lists a project definition next to the global one it overrides", async () => {
	const { agentDir, cwd, trusted, cleanup } = await mcpFixture();
	try {
		await writeFile(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: { docs: { url: "https://global.example/mcp", enabled: false } } }));
		await writeFile(join(cwd, ".pi/mcp.json"), JSON.stringify({ mcpServers: { docs: { url: "https://project.example/mcp" } } }));
		const servers = await config.loadMcp(trusted);
		assert.deepEqual(servers.map((s) => [s.name, s.enabled]), [["docs", false], ["docs", true]]);
	} finally {
		await cleanup();
	}
});

test("toggleResource disables a builtin extension by its builtin: path", async () => {
	const { agentDir, cwd, where, cleanup } = await fixture();
	try {
		const { SettingsManager } = await import("@earendil-works/pi-coding-agent");
		const sm = SettingsManager.create(cwd, agentDir, { projectTrusted: true });
		const builtinItem = { type: "extensions" as const, path: "builtin:mcp", enabled: true, metadata: { source: "builtin", scope: "user" as const, origin: "top-level" as const }, label: "builtin:mcp", description: "builtin" };
		await config.toggleResource(sm, builtinItem, false, where);
		assert.deepEqual(sm.getGlobalSettings().extensions, ["-builtin:mcp"]);
	} finally {
		await cleanup();
	}
});

test("/config runs toggleResource write and follow-up loadResources in one serial queue turn", async () => {
	const { where, cleanup } = await fixture();
	const priorAgentDir = process.env.PI_CODING_AGENT_DIR;
	try {
		await mkdir(join(where.agentDir, "skills/drafts"), { recursive: true });
		await writeFile(join(where.agentDir, "skills/drafts/SKILL.md"), "---\nname: drafts\ndescription: Drafts\n---\nbody");
		const { DefaultPackageManager } = await import("@earendil-works/pi-coding-agent");
		const origResolve = DefaultPackageManager.prototype.resolve;
		const snapshots: string[][] = [];
		let resolveCalls = 0;
		DefaultPackageManager.prototype.resolve = async function (...args: Parameters<typeof origResolve>) {
			resolveCalls++;
			if (resolveCalls > 1) {
				const raw = JSON.parse(await readFile(join(where.agentDir, "settings.json"), "utf8"));
				snapshots.push([...(raw.skills ?? [])]);
			}
			return origResolve.apply(this, args);
		};
		try {
			const handlers: Record<string, any> = {};
			config.default({ registerCommand: (name: string, command: any) => { handlers[name] = command; }, getAllTools: () => [], getActiveTools: () => [], setActiveTools() {} } as any);
			process.env.PI_CODING_AGENT_DIR = where.agentDir;
			const ctx: any = {
				mode: "tui", cwd: where.cwd, isProjectTrusted: () => false,
				waitForIdle: async () => {}, reload: async () => {},
				ui: {
					notify: () => {},
					custom: async (factory: any) => {
						const view = factory({ requestRender() {}, terminal: { rows: 30 } }, { fg: (_c: string, text: string) => text, bold: (text: string) => text }, {}, () => {});
						const skillsTab = view.tabs[0];
						const draftsIdx = String(skillsTab.items.findIndex((i: any) => i.label === "drafts"));
						const notesIdx = String(skillsTab.items.findIndex((i: any) => i.label === "notes"));
						view.change(skillsTab, draftsIdx, "off");
						view.change(skillsTab, notesIdx, "off");
						await Promise.all(view.saving);
					},
				},
			};
			await handlers.config.handler("", ctx);
			assert.equal(snapshots.length, 2);
			assert.deepEqual(snapshots[0], ["-skills/drafts/SKILL.md"]);
			assert.deepEqual(snapshots[1], ["-skills/drafts/SKILL.md", "-skills/notes/SKILL.md"]);
		} finally {
			DefaultPackageManager.prototype.resolve = origResolve;
		}
	} finally {
		if (priorAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = priorAgentDir;
		await cleanup();
	}
});

test("parseMcp rejects non-boolean enabled without leaking secrets, and loadMcp/ConfigView sanitize escape chars", async () => {
	const { agentDir, where, cleanup } = await fixture();
	try {
		const file = join(agentDir, "mcp.json");
		for (const badEnabled of ["false", 0, null]) {
			await writeFile(file, JSON.stringify({ mcpServers: { docs: { url: "https://example.com/mcp", enabled: badEnabled, headers: { Authorization: "Bearer super-secret" } } } }));
			await assert.rejects(config.loadMcp(where), (error: Error) => /boolean/i.test(error.message) && !error.message.includes("super-secret"));
		}
		const rawName = "srv\u001b]0;pwn\u0007\u001b[31m\u202e";
		await writeFile(file, JSON.stringify({ mcpServers: { [rawName]: { url: "https://example.com/\n\u001b[32m\u200bmcp", enabled: true } } }));
		const servers = await config.loadMcp(where);
		assert.equal(servers.length, 1);
		assert.equal(servers[0].name, rawName);
		assert.equal(servers[0].label, "srv");
		assert.doesNotMatch(servers[0].description, /[\u0000-\u001f\u007f-\u009f\p{Cf}]/u);
		await config.toggleMcp(servers[0], false);
		assert.equal(JSON.parse(await readFile(file, "utf8")).mcpServers[rawName].enabled, false);
		const view = new config.ConfigView([{ title: "T", items: [{ label: "a\u001b[31mb\u202e", description: "c\nd\u001b]0;x\u0007", enabled: true }], toggle() {}, hint: "", empty: "" }], { requestRender() {}, done() {}, notify() {} });
		const rendered = view.render(80).join("\n");
		assert.match(rendered, /ab/);
		assert.doesNotMatch(rendered, /\u001b\]0;x|\u202e|c\nd/);
	} finally {
		await cleanup();
	}
});

test("/config shows and clears a status before waitForIdle when mid-turn", async () => {
	const { where, cleanup } = await fixture();
	const priorAgentDir = process.env.PI_CODING_AGENT_DIR;
	try {
		const events: string[] = [];
		const handlers: Record<string, any> = {};
		config.default({ registerCommand: (name: string, command: any) => { handlers[name] = command; }, getAllTools: () => [], getActiveTools: () => [], setActiveTools() {} } as any);
		process.env.PI_CODING_AGENT_DIR = where.agentDir;
		const makeCtx = (idle: boolean) => ({
			mode: "tui", cwd: where.cwd, isProjectTrusted: () => false,
			isIdle: () => idle,
			waitForIdle: async () => { events.push("waitForIdle"); },
			reload: async () => { events.push("reload"); },
			ui: {
				notify: () => {},
				setStatus: (key: string, text?: string) => { events.push(`status:${key}:${text ?? "CLEAR"}`); },
				custom: async (factory: any) => {
					const view = factory({ requestRender() {}, terminal: { rows: 30 } }, { fg: (_c: string, text: string) => text, bold: (text: string) => text }, {}, () => {});
					view.handleInput(" ");
					await Promise.all(view.saving);
				},
			},
		});
		await handlers.config.handler("", makeCtx(false));
		assert.equal(events.length, 4);
		assert.match(events[0], /^status:pi-config:Waiting/);
		assert.equal(events[1], "waitForIdle");
		assert.equal(events[2], "status:pi-config:CLEAR");
		assert.equal(events[3], "reload");

		events.length = 0;
		await writeFile(join(where.agentDir, "settings.json"), JSON.stringify({ packages: ["./pkg"] }));
		await handlers.config.handler("", makeCtx(true));
		assert.deepEqual(events, ["waitForIdle", "reload"]);
	} finally {
		if (priorAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = priorAgentDir;
		await cleanup();
	}
});
