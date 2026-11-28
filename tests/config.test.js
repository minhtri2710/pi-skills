import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const realAgentDir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi/agent");
const piNodeModules = join(realAgentDir, "install/releases", (await readFile(join(realAgentDir, "install/current-version"), "utf8")).trim(), "node_modules");
const { createJiti } = await import(pathToFileURL(join(piNodeModules, "jiti/lib/jiti.mjs")).href);
const { initTheme } = await import(pathToFileURL(join(piNodeModules, "@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js")).href);
initTheme();
const jiti = createJiti(import.meta.url, { alias: {
	"@earendil-works/pi-coding-agent": join(piNodeModules, "@earendil-works/pi-coding-agent/dist/index.js"),
	"@earendil-works/pi-tui": join(piNodeModules, "@earendil-works/pi-tui/dist/index.js"),
} });
const config = await jiti.import(join(import.meta.dirname, "../extensions/config.js"));
const plain = (lines) => lines.join("\n").replace(/\u001b\[[0-9;]*m/gu, "");

// An agent dir with one top-level skill, one top-level extension and a local package with a skill and an extension.
async function fixture() {
	const agentDir = await mkdtemp(join(tmpdir(), "pi-config-agent-"));
	// Pi also reads skills under ~/.agents: the fixture's home has none.
	const home = await mkdtemp(join(tmpdir(), "pi-config-home-")), realHome = process.env.HOME;
	process.env.HOME = home;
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
	return { agentDir, cwd, where: { cwd, agentDir, projectTrusted: false }, cleanup: () => { process.env.HOME = realHome; return Promise.all([agentDir, cwd, home].map((dir) => rm(dir, { recursive: true, force: true }))); } };
}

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
		await config.toggleResource(off.settingsManager, off.skills.find((item) => item.label === "notes"), true, where);
		assert.deepEqual(JSON.parse(await readFile(join(agentDir, "settings.json"), "utf8")).skills, ["+skills/notes/SKILL.md"]);
		assert.equal((await config.loadResources(where)).skills.find((item) => item.label === "notes").enabled, true);
	} finally {
		await cleanup();
	}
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
		await writeFile(file, "{ broken Bearer secret");
		await assert.rejects(config.loadMcp(where), (error) => !error.message.includes("secret"));
	} finally {
		await cleanup();
	}
});

test("tools toggle for the session, and hidden tools are not listed", () => {
	let active = ["read", "bash"];
	const pi = {
		getAllTools: () => [{ name: "read", description: "Read files\nmore" }, { name: "bash" }, { name: "web" }, { name: "secret", exposure: "hidden" }],
		getActiveTools: () => active,
		setActiveTools: (names) => { active = names; },
	};
	const tools = config.loadTools(pi);
	assert.deepEqual(tools.map((tool) => [tool.name, tool.enabled]), [["bash", true], ["read", true], ["web", false]]);
	assert.equal(tools.find((tool) => tool.name === "read").description, "Read files");
	config.toggleTool(pi, tools.find((tool) => tool.name === "web"), true);
	config.toggleTool(pi, tools.find((tool) => tool.name === "bash"), false);
	assert.deepEqual(active, ["read", "web"]);
	assert.throws(() => config.toggleTool({ ...pi, setActiveTools: () => {} }, tools.find((tool) => tool.name === "read"), false), /did not deactivate/);
});

test("/config shows tabs, toggles the selected item, reports a failed save and reloads Pi once it closes", async () => {
	const handlers = {};
	config.default({ registerCommand: (name, command) => { handlers[name] = command; }, getAllTools: () => [], getActiveTools: () => [], setActiveTools() {} });
	const { where, cleanup } = await fixture();
	const notes = [];
	let reloaded = 0;
	try {
		const ctx = {
			mode: "tui", cwd: where.cwd, isProjectTrusted: () => false,
			waitForIdle: async () => {}, reload: async () => { reloaded++; },
			ui: {
				notify: (message, level) => notes.push([level, message]),
				custom: async (factory) => {
					let closed = false;
					const view = factory({ requestRender() {}, terminal: { rows: 30 } }, { fg: (_color, text) => text }, {}, () => { closed = true; });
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
		ctx.ui.custom = async (factory) => {
			const view = factory({ requestRender() {}, terminal: { rows: 30 } }, { fg: (_color, text) => text }, {}, () => {});
			view.tabs[0].toggle = async () => { throw new Error("disk full"); };
			view.handleInput(" ");
			await Promise.all(view.saving);
			assert.match(plain(view.render(80)), /notes\s+on/);
		};
		await handlers.config.handler("", ctx);
		assert.deepEqual(notes.at(-1), ["error", "notes: disk full"]);
		assert.equal(reloaded, 1);
		await handlers.config.handler("", { ...ctx, mode: "print" });
		assert.match(notes.at(-1)[1], /interactive/);
	} finally {
		process.env.PI_CODING_AGENT_DIR = realAgentDir;
		await cleanup();
	}
});
