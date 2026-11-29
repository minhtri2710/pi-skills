import { CONFIG_DIR_NAME, DefaultPackageManager, DynamicBorder, getAgentDir, getSettingsListTheme, parseFrontmatter, SettingsManager } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, SettingsList, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { randomUUID } from "node:crypto";
import { readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";

const TABS = ["Skills", "Extensions", "Tools", "MCP"];
const strip = (pattern) => /^[!+-]/.test(pattern) ? pattern.slice(1) : pattern;

async function skillLabel(path) {
	const fallback = basename(path) === "SKILL.md" ? basename(dirname(path)) : basename(path).replace(/\.[^.]+$/, "");
	try {
		const { frontmatter } = parseFrontmatter(await readFile(path, "utf8"));
		return { label: typeof frontmatter.name === "string" && frontmatter.name.trim() ? frontmatter.name.trim() : fallback, description: typeof frontmatter.description === "string" ? frontmatter.description.trim() : "" };
	} catch {
		return { label: fallback, description: "" };
	}
}

/** Skills and extensions as Pi resolves them from its settings; temporary ones (`-e`, `--skill`) cannot be saved. */
export async function loadResources({ cwd, agentDir, projectTrusted }) {
	const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted });
	const resolved = await new DefaultPackageManager({ cwd, agentDir, settingsManager }).resolve(async () => "skip");
	const saved = (resource) => resource.metadata.scope !== "temporary";
	const skills = await Promise.all(resolved.skills.filter(saved).map(async (resource) => ({ type: "skills", path: resource.path, enabled: resource.enabled, metadata: resource.metadata, ...await skillLabel(resource.path) })));
	const roots = resolved.extensions.map((resource) => resource.metadata.packageRoot);
	const extensions = resolved.extensions.filter(saved).map((resource) => {
		const root = resource.metadata.packageRoot;
		const label = root ? basename(root) + (roots.filter((other) => other === root).length > 1 ? ` / ${relative(root, resource.path)}` : "") : basename(resource.path).replace(/^index\.[jt]s$/, basename(dirname(resource.path)));
		return { type: "extensions", path: resource.path, enabled: resource.enabled, metadata: resource.metadata, label, description: resource.metadata.source };
	});
	return { settingsManager, skills, extensions };
}

/** Runs `task` after the earlier ones for `key`, so each reads what the one before wrote. */
const queues = new Map();
function serial(key, task) {
	const run = (queues.get(key) ?? Promise.resolve()).then(task);
	const queued = run.catch(() => {});
	queues.set(key, queued);
	void queued.then(() => { if (queues.get(key) === queued) queues.delete(key); });
	return run;
}

/**
 * Enables or disables one skill or extension the way `pi config` does: a `+path` or `-path` entry in the settings that
 * declare it, top-level or in its package's filter.
 */
export function toggleResource(settingsManager, item, enabled, where) {
	return serial(settingsManager, () => writeResource(settingsManager, item, enabled, where));
}

async function writeResource(settingsManager, item, enabled, { cwd, agentDir }) {
	const project = item.metadata.scope === "project";
	// Reread the files, so a change made since /config opened is kept; a file that does not parse is reported on every toggle.
	settingsManager.drainErrors();
	await settingsManager.reload();
	const failed = () => {
		const errors = settingsManager.drainErrors().filter(({ scope }) => scope === (project ? "project" : "global"));
		if (errors.length) throw new Error(errors.map(({ error }) => error.message).join("; "));
	};
	failed();
	const settings = project ? settingsManager.getProjectSettings() : settingsManager.getGlobalSettings();
	// Only filters are replaced: a plain entry is what loads the resource (top-level) or an include (package filter).
	const mark = (list, pattern) => [...list.filter((entry) => !/^[!+-]/.test(entry) || strip(entry) !== pattern), `${enabled ? "+" : "-"}${pattern}`];
	if (item.metadata.origin === "top-level") {
		const pattern = relative(item.metadata.baseDir ?? (project ? join(cwd, CONFIG_DIR_NAME) : agentDir), item.path);
		const next = mark(settings[item.type] ?? [], pattern);
		if (item.type === "skills") project ? settingsManager.setProjectSkillPaths(next) : settingsManager.setSkillPaths(next);
		else project ? settingsManager.setProjectExtensionPaths(next) : settingsManager.setExtensionPaths(next);
	} else {
		const packages = [...(settings.packages ?? [])];
		const index = packages.findIndex((entry) => (typeof entry === "string" ? entry : entry.source) === item.metadata.source);
		if (index < 0) throw new Error(`${item.metadata.source} is no longer in the settings; reopen /config.`);
		const entry = typeof packages[index] === "string" ? { source: packages[index] } : { ...packages[index] };
		entry[item.type] = mark(entry[item.type] ?? [], relative(item.metadata.baseDir ?? dirname(item.path), item.path));
		packages[index] = entry;
		project ? settingsManager.setProjectPackages(packages) : settingsManager.setPackages(packages);
	}
	await settingsManager.flush();
	failed();
}

// A parse error can quote a credential from the file, so only the file is named.
function parseMcp(file, text) {
	try { return JSON.parse(text); } catch { throw new Error(`${file} is not valid JSON`); }
}

const mcpFiles = ({ cwd, agentDir, projectTrusted }) => [join(agentDir, "mcp.json"), ...(projectTrusted ? [join(cwd, CONFIG_DIR_NAME, "mcp.json")] : [])];

/** MCP servers in the user's and, in a trusted project, the project's `mcp.json`; ON means enabled, not connected. */
export async function loadMcp(where) {
	const items = [];
	for (const file of mcpFiles(where)) {
		let text;
		try { text = await readFile(file, "utf8"); } catch (error) { if (/** @type {NodeJS.ErrnoException} */ (error).code === "ENOENT") continue; throw error; }
		const servers = parseMcp(file, text).mcpServers ?? {};
		for (const [name, server] of Object.entries(servers)) {
			items.push({ type: "mcp", file, name, label: name, enabled: server?.enabled !== false, description: `${server?.url ?? [server?.command, ...(server?.args ?? [])].filter(Boolean).join(" ")} (${file === mcpFiles(where)[0] ? "user" : "project"})` });
		}
	}
	return items;
}

/** Sets a server's `enabled` in its file, replaced atomically with the same permissions; other content is kept. */
export function toggleMcp(item, enabled) {
	return serial(item.file, () => writeMcp(item, enabled));
}

async function writeMcp(item, enabled) {
	// rename() would replace a symlink with a plain file, so the file it points to is replaced instead.
	const file = await realpath(item.file);
	const text = await readFile(file, "utf8");
	const document = parseMcp(item.file, text);
	const server = document.mcpServers?.[item.name];
	if (!server) throw new Error(`${item.name} is no longer in ${item.file}; reopen /config.`);
	if (enabled) delete server.enabled; else server.enabled = false;
	const indent = /^([ \t]+)"/m.exec(text)?.[1] ?? "  ";
	const temporary = `${file}.${randomUUID()}.tmp`;
	try {
		await writeFile(temporary, `${JSON.stringify(document, null, indent)}\n`, { mode: (await stat(file)).mode & 0o777, flag: "wx" });
		await rename(temporary, file);
	} finally {
		await rm(temporary, { force: true });
	}
}

/** Tools for this session, as `setActiveTools()` changes them; Pi records the loadout, so a resumed session keeps it. */
export function loadTools(pi) {
	const active = new Set(pi.getActiveTools());
	return pi.getAllTools().filter((tool) => tool.exposure !== "hidden").map((tool) => ({ type: "tools", name: tool.name, label: tool.name, enabled: active.has(tool.name), description: (tool.description ?? "").split("\n")[0] }))
		.sort((a, b) => a.label.localeCompare(b.label));
}

export function toggleTool(pi, item, enabled) {
	const active = pi.getActiveTools();
	pi.setActiveTools(enabled ? [...active, item.name] : active.filter((name) => name !== item.name));
	if (pi.getActiveTools().includes(item.name) !== enabled) throw new Error(`Pi did not ${enabled ? "activate" : "deactivate"} ${item.name}.`);
}

/** Tabs of on/off lists: Tab and Shift+Tab switch tabs, typing filters, Enter or Space toggles, Esc closes. */
export class ConfigView {
	constructor(tabs, { rows, requestRender, done, notify, border = (text) => text }) {
		/** Framed above and below like /settings; Pi's border color is passed in, as jiti gives extensions their own theme copy. */
		this.border = new DynamicBorder(border);
		this.tabs = tabs;
		this.index = 0;
		this.rows = rows;
		this.requestRender = requestRender;
		this.done = done;
		this.notify = notify;
		/** Saves still running; /config waits for them after it closes. */
		this.saving = new Set();
		/** @type {SettingsList} */
		this.list = this.build();
	}

	build() {
		const tab = this.tabs[this.index];
		const items = tab.items.map((item, position) => ({ id: String(position), label: item.label, description: item.description || undefined, currentValue: item.enabled ? "on" : "off", values: ["on", "off"] }));
		return this.list = new SettingsList(items, Math.max(5, Math.min(items.length, this.rows - 8)), getSettingsListTheme(), (id, value) => this.change(tab, id, value), () => this.done(), { enableSearch: true });
	}

	change(tab, id, value) {
		const item = tab.items[Number(id)];
		const enabled = value === "on";
		const save = Promise.resolve().then(() => tab.toggle(item, enabled)).then((actual = enabled) => {
			item.enabled = actual;
			if (actual !== enabled) this.notify(`${item.label}: Pi does not apply a filter here; it stays ${actual ? "on" : "off"}.`, "warning");
		}, (error) => {
			this.notify(`${item.label}: ${error.message}`, "error");
		}).finally(() => {
			this.saving.delete(save);
			if (this.tabs[this.index] === tab) this.list.updateValue(id, item.enabled ? "on" : "off");
			this.requestRender();
		});
		this.saving.add(save);
	}

	handleInput(data) {
		const step = matchesKey(data, Key.tab) ? 1 : matchesKey(data, Key.shift("tab")) ? -1 : 0;
		if (step) {
			this.index = (this.index + step + this.tabs.length) % this.tabs.length;
			this.build();
		} else this.list.handleInput(data);
		this.requestRender();
	}

	render(width) {
		const tabs = this.tabs.map((tab, index) => index === this.index ? `[${tab.title}]` : ` ${tab.title} `).join(" ");
		const tab = this.tabs[this.index];
		const [line] = this.border.render(width);
		return [line, truncateToWidth(tabs, width), ...wrapTextWithAnsi(tab.hint, width), "", ...(tab.items.length ? this.list.render(width) : [tab.empty]), line];
	}

	invalidate() { this.list.invalidate(); }
}

export default function config(pi) {
	pi.registerCommand("config", {
		description: "Toggle skills, extensions, tools and MCP servers",
		handler: async (_args, ctx) => {
			if (ctx.mode !== "tui") {
				ctx.ui.notify("/config needs interactive Pi", "warning");
				return;
			}
			const where = { cwd: ctx.cwd, agentDir: getAgentDir(), projectTrusted: ctx.isProjectTrusted() };
			let resources, servers;
			try {
				[resources, servers] = await Promise.all([loadResources(where), loadMcp(where)]);
			} catch (error) {
				ctx.ui.notify(`Could not read the configuration: ${error instanceof Error ? error.message : String(error)}`, "error");
				return;
			}
			let reload = false;
			// A resource toggle is read back from Pi, so a filter Pi ignores shows as such instead of a false "off".
			const resource = async (item, enabled) => {
				await toggleResource(resources.settingsManager, item, enabled, where);
				reload = true;
				const fresh = await loadResources(where);
				return fresh[item.type].find((other) => other.path === item.path)?.enabled ?? enabled;
			};
			const tabs = [
				{ title: TABS[0], items: resources.skills, toggle: resource, hint: "Saved to settings; Pi reloads when /config closes.", empty: "No skills" },
				{ title: TABS[1], items: resources.extensions, toggle: resource, hint: "Saved to settings; Pi reloads when /config closes.", empty: "No extensions" },
				{ title: TABS[2], items: loadTools(pi), toggle: (item, enabled) => toggleTool(pi, item, enabled), hint: "This session only, kept on resume. Not a permission: other extensions can change tools too.", empty: "No tools" },
				{ title: TABS[3], items: servers, toggle: async (item, enabled) => { await toggleMcp(item, enabled); reload = true; }, hint: "Saved to mcp.json; ON means enabled, not connected (see /mcp).", empty: "No MCP servers" },
			];
			/** @type {ConfigView | undefined} */
			let view;
			await ctx.ui.custom((tui, theme, _keybindings, done) => view = new ConfigView(tabs, { rows: tui.terminal?.rows ?? 24, requestRender: () => tui.requestRender(), done, notify: (message, level) => ctx.ui.notify(message, level), border: (text) => theme.fg("border", text) }));
			// A toggle shows at once but saves after; one closed mid-save still counts.
			await Promise.all(view?.saving ?? []);
			if (!reload) return;
			await ctx.waitForIdle();
			await ctx.reload();
		},
	});
}
