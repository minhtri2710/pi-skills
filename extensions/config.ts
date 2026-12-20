import { CONFIG_DIR_NAME, DefaultPackageManager, DynamicBorder, getAgentDir, getSettingsListTheme, parseFrontmatter, SettingsManager, type ExtensionAPI, type PackageSource, type PathMetadata, type ResolvedResource } from "@earendil-works/pi-coding-agent";
import { processState } from "@minhtri2710/pi-durable-shared/process-state";
import { Key, matchesKey, SettingsList, stripTerminalSequences, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { randomUUID } from "node:crypto";
import { readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, normalize, relative, resolve } from "node:path";

const TABS = ["Skills", "Extensions", "Tools", "MCP"];
type Where = { cwd: string; agentDir: string; projectTrusted: boolean };
type ResourceItem = { type: "skills" | "extensions"; path: string; enabled: boolean; metadata: PathMetadata; label: string; description: string };
type McpItem = { type: "mcp"; file: string; name: string; label: string; enabled: boolean; description: string };
type ToolItem = { type: "tools"; name: string; label: string; enabled: boolean; description: string };
type Item = { label: string; description?: string; enabled: boolean };
/** One tab of /config: `toggle` may answer with the state Pi really applied. */
type Tab = { title: string; items: Item[]; toggle(item: Item, enabled: boolean): unknown; hint: string; empty: string };
// The cast is sound: a tab's toggle only ever receives items of its own list.
const tab = <T extends Item>(title: string, items: T[], toggle: (item: T, enabled: boolean) => unknown, hint: string, empty: string): Tab => ({ title, items, toggle: (item, enabled) => toggle(item as T, enabled), hint, empty });
const strip = (pattern: string) => /^[!+-]/.test(pattern) ? pattern.slice(1) : pattern;

async function skillLabel(path: string) {
	const fallback = basename(path) === "SKILL.md" ? basename(dirname(path)) : basename(path).replace(/\.[^.]+$/, "");
	try {
		const { frontmatter } = parseFrontmatter(await readFile(path, "utf8"));
		return { label: typeof frontmatter.name === "string" && frontmatter.name.trim() ? frontmatter.name.trim() : fallback, description: typeof frontmatter.description === "string" ? frontmatter.description.trim() : "" };
	} catch {
		return { label: fallback, description: "" };
	}
}

/** Skills and extensions as Pi resolves them from its settings; temporary ones (`-e`, `--skill`) cannot be saved. */
export async function loadResources({ cwd, agentDir, projectTrusted }: Where) {
	const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted });
	// A settings file that does not parse is a failed open, as it is for a toggle.
	const unreadable = settingsManager.drainErrors();
	if (unreadable.length) throw new Error(unreadable.map(({ error }) => error.message).join("; "));
	const resolved = await new DefaultPackageManager({ cwd, agentDir, settingsManager, commandOutput: "capture" }).resolve(async () => "skip");
	const saved = (resource: ResolvedResource) => resource.metadata.scope !== "temporary";
	const skills = await Promise.all(resolved.skills.filter(saved).map(async (resource): Promise<ResourceItem> => ({ type: "skills", path: resource.path, enabled: resource.enabled, metadata: resource.metadata, ...await skillLabel(resource.path) })));
	const roots = resolved.extensions.map((resource) => resource.metadata.packageRoot);
	const extensions = resolved.extensions.filter(saved).map((resource): ResourceItem => {
		const root = resource.metadata.packageRoot;
		let label: string;
		if (root) {
			label = basename(root) + (roots.filter((other) => other === root).length > 1 ? ` / ${relative(root, resource.path)}` : "");
		} else if (resource.metadata.source === "builtin" || resource.path.startsWith("builtin:")) {
			label = resource.path;
		} else {
			const file = basename(resource.path);
			label = /^index\.[jt]s$/.test(file) ? basename(dirname(resource.path)) : file;
		}
		return { type: "extensions", path: resource.path, enabled: resource.enabled, metadata: resource.metadata, label, description: resource.metadata.source };
	});
	return { settingsManager, skills, extensions };
}

/** Runs `task` after the earlier ones for `key`, so each reads what the one before wrote. */
// Process-wide, so a /reload's second copy of this module queues behind the first's writes instead of racing them.
const queues = () => processState("pi-config.queues", () => new Map<unknown, Promise<unknown>>());
function serial<T>(key: unknown, task: () => Promise<T>): Promise<T> {
	const map = queues();
	const run = (map.get(key) ?? Promise.resolve()).then(task);
	const queued = run.catch(() => {});
	map.set(key, queued);
	void queued.then(() => { if (map.get(key) === queued) map.delete(key); });
	return run;
}

/** The settings.json that declares `item`, as `SettingsManager.create` names it: the key its writes are queued under, whichever manager writes it. */
const settingsFile = (item: ResourceItem, { cwd, agentDir }: Pick<Where, "cwd" | "agentDir">) => item.metadata.scope === "project" ? join(resolve(cwd), CONFIG_DIR_NAME, "settings.json") : join(resolve(agentDir), "settings.json");

/**
 * Enables or disables one skill or extension the way `pi config` does: a `+path` or `-path` entry in the settings that
 * declare it, top-level or in its package's filter.
 */
export function toggleResource(settingsManager: SettingsManager, item: ResourceItem, enabled: boolean, where: Pick<Where, "cwd" | "agentDir">) {
	return serial(settingsFile(item, where), () => writeResource(settingsManager, item, enabled, where));
}

async function writeResource(settingsManager: SettingsManager, item: ResourceItem, enabled: boolean, { cwd, agentDir }: Pick<Where, "cwd" | "agentDir">) {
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
	// A filter that names the same file another way (./a, a/, an absolute path) is replaced too, or it would override the new one.
	const same = (entry: string, pattern: string) => {
		const value = strip(entry).replace(/\/+$/, "");
		if (pattern.startsWith("builtin:") || /^<[a-z-]+:/i.test(pattern)) return normalize(value) === normalize(pattern);
		const candidates = [pattern];
		if (basename(pattern) === "SKILL.md") candidates.push(dirname(pattern));
		return candidates.some((candidate) => normalize(value) === normalize(candidate) || resolve(base, value) === resolve(base, candidate));
	};
	// An empty package filter turns the whole package off; "+path" alone would turn all of it on, so the other files are excluded first.
	const mark = (list: string[], pattern: string, emptyMeansOff: boolean) => [...(emptyMeansOff && list.length === 0 ? ["!**"] : []), ...list.filter((entry) => !/^[!+-]/.test(entry) || !same(entry, pattern)), `${enabled ? "+" : "-"}${pattern}`];
	const base = item.metadata.baseDir ?? (item.metadata.origin === "top-level" ? (project ? join(cwd, CONFIG_DIR_NAME) : agentDir) : dirname(item.path));
	if (item.metadata.origin === "top-level") {
		const pattern = item.metadata.source === "builtin" || item.path.startsWith("builtin:") ? item.path : relative(base, item.path);
		const next = mark(settings[item.type] ?? [], pattern, false);
		if (item.type === "skills") {
			if (project) settingsManager.setProjectSkillPaths(next);
			else settingsManager.setSkillPaths(next);
		} else {
			if (project) settingsManager.setProjectExtensionPaths(next);
			else settingsManager.setExtensionPaths(next);
		}
	} else {
		const packages = [...(settings.packages ?? [])];
		const index = packages.findIndex((entry) => (typeof entry === "string" ? entry : entry.source) === item.metadata.source);
		if (index < 0) throw new Error(`${item.metadata.source} is no longer in the settings; reopen /config.`);
		const current = packages[index];
		const entry: Exclude<PackageSource, string> = typeof current === "string" ? { source: current } : { ...current };
		const filters = typeof current === "string" ? undefined : current[item.type];
		entry[item.type] = mark(filters ?? [], relative(base, item.path), filters !== undefined);
		packages[index] = entry;
		if (project) settingsManager.setProjectPackages(packages);
		else settingsManager.setPackages(packages);
	}
	await settingsManager.flush();
	failed();
}

const sanitizeText = (text: string) => stripTerminalSequences(text).replace(/[\r\n\t]+/g, " ").replace(/[\u0000-\u001f\u007f-\u009f\p{Cf}]/gu, "");

// A parse error can quote a credential from the file, so only the file is named.
type McpServer = { enabled?: boolean; url?: string; command?: string; args?: unknown; type?: string };
function parseMcp(file: string, text: string): { mcpServers?: Record<string, McpServer | undefined> } {
	let parsed: unknown;
	try { parsed = JSON.parse(text.replace(/^\uFEFF/, "")); } catch { throw new Error(`${file} is not valid JSON`); }
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`${file} is not valid JSON`);
	const doc = parsed as { mcpServers?: unknown };
	if (doc.mcpServers !== undefined && (!doc.mcpServers || typeof doc.mcpServers !== "object" || Array.isArray(doc.mcpServers))) throw new Error(`${file} is not valid JSON`);
	if (doc.mcpServers) {
		for (const server of Object.values(doc.mcpServers as Record<string, unknown>)) {
			if (!server || typeof server !== "object" || Array.isArray(server)) continue;
			const enabled = (server as { enabled?: unknown }).enabled;
			if (enabled !== undefined && typeof enabled !== "boolean") throw new Error(`${file} has an invalid enabled value (must be boolean)`);
		}
	}
	return doc as { mcpServers?: Record<string, McpServer | undefined> };
}

const mcpFiles = ({ cwd, agentDir, projectTrusted }: Where) => [join(agentDir, "mcp.json"), ...(projectTrusted ? [join(cwd, CONFIG_DIR_NAME, "mcp.json")] : [])];

/** MCP servers in the user's and, in a trusted project, the project's `mcp.json`; ON means enabled, not connected. */
export async function loadMcp(where: Where) {
	const items: McpItem[] = [];
	const inherited = new Map<string, { enabled: boolean; target: string }>();
	for (const [fileIndex, file] of mcpFiles(where).entries()) {
		let text: string;
		try { text = await readFile(file, "utf8"); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
		const servers = parseMcp(file, text).mcpServers ?? {};
		for (const [name, server] of Object.entries(servers)) {
			// Only an object is a server; Pi's loader skips the rest.
			if (!server || typeof server !== "object" || Array.isArray(server)) continue;
			const isOverride = server.command === undefined && server.url === undefined && server.type === undefined;
			const target = server.url ?? [server.command, ...(Array.isArray(server.args) ? server.args : [])].filter(Boolean).join(" ");
			let enabled: boolean;
			if (fileIndex === 0) {
				enabled = server.enabled !== false;
				inherited.set(name, { enabled, target });
			} else if (isOverride) {
				enabled = server.enabled ?? inherited.get(name)?.enabled ?? true;
			} else {
				enabled = server.enabled !== false;
			}
			const shownTarget = target || inherited.get(name)?.target || "";
			const scopeLabel = fileIndex === 0 ? "user" : isOverride && inherited.has(name) ? "project override" : "project";
			items.push({ type: "mcp", file, name, label: sanitizeText(name), enabled, description: sanitizeText(`${shownTarget ? `${shownTarget} ` : ""}(${scopeLabel})`) });
		}
	}
	return items;
}

/** Sets a server's `enabled` in its file, replaced atomically with the same permissions; other content is kept. */
export function toggleMcp(item: McpItem, enabled: boolean) {
	return serial(item.file, () => writeMcp(item, enabled));
}

async function writeMcp(item: McpItem, enabled: boolean) {
	// rename() would replace a symlink with a plain file, so the file it points to is replaced instead.
	const file = await realpath(item.file);
	const text = await readFile(file, "utf8");
	const document = parseMcp(item.file, text);
	const servers = document.mcpServers;
	const server = servers && Object.hasOwn(servers, item.name) ? servers[item.name] : undefined;
	if (!server || typeof server !== "object" || Array.isArray(server)) throw new Error(`${item.name} is no longer in ${item.file}; reopen /config.`);
	// A project override with no definition of its own would otherwise inherit the global server's enabled: false.
	if (!enabled) server.enabled = false;
	else if (server.command === undefined && server.url === undefined && server.type === undefined) server.enabled = true;
	else delete server.enabled;
	const indent = /^([ \t]+)"/m.exec(text)?.[1] ?? "  ";
	const temporary = `${file}.${randomUUID()}.tmp`;
	try {
		await writeFile(temporary, `${JSON.stringify(document, null, indent)}\n`, { mode: (await stat(file)).mode & 0o777, flag: "wx" });
		await rename(temporary, file);
	} catch (error) {
		// The write's own failure is what the user sees; a leftover temporary file that cannot be removed is not.
		await rm(temporary, { force: true }).catch(() => {});
		throw error;
	}
}

/** Tools for this session, as `setActiveTools()` changes them; Pi records the loadout, so a resumed session keeps it. */
export function loadTools(pi: ExtensionAPI) {
	const active = new Set(pi.getActiveTools());
	return pi.getAllTools().filter((tool) => tool.exposure !== "hidden").map((tool): ToolItem => ({ type: "tools", name: tool.name, label: tool.name, enabled: active.has(tool.name), description: (tool.description ?? "").split("\n")[0] }))
		.sort((a, b) => a.label.localeCompare(b.label));
}

export function toggleTool(pi: ExtensionAPI, item: ToolItem, enabled: boolean) {
	const active = pi.getActiveTools();
	pi.setActiveTools(enabled ? [...new Set([...active, item.name])] : active.filter((name) => name !== item.name));
	if (pi.getActiveTools().includes(item.name) !== enabled) throw new Error(`Pi did not ${enabled ? "activate" : "deactivate"} ${item.name}.`);
}

type ViewTheme = { fg(color: "border" | "accent" | "dim", text: string): string; bold(text: string): string };
const plainTheme: ViewTheme = { fg: (_color, text) => text, bold: (text) => text };

/**
 * Tabs of on/off lists: Tab and Shift+Tab switch tabs, typing filters, Enter or Space toggles, Esc closes.
 * Not Focusable: pi-tui 1.10.0's SettingsList does not forward focus to its search input, so there is nothing to hand
 * `focused` to. Implement Focusable here, forwarding to the list, once SettingsList forwards focus to its search input.
 */
export class ConfigView {
	border: DynamicBorder;
	theme: ViewTheme;
	tabs: Tab[];
	index: number;
	requestRender: () => void;
	done: () => void;
	notify: (message: string, level: "info" | "warning" | "error") => void;
	saving: Set<Promise<void>>;
	/** The newest toggle of each item: an older one that finishes later must not overwrite it. */
	latest = new Map<Item, number>();
	list!: SettingsList;

	constructor(tabs: Tab[], { requestRender, done, notify, theme = plainTheme }: { requestRender: () => void; done: () => void; notify: ConfigView["notify"]; theme?: ViewTheme }) {
		/** Framed above and below like /settings, in the theme the host passes to ctx.ui.custom(). */
		this.border = new DynamicBorder((text) => theme.fg("border", text));
		this.theme = theme;
		this.tabs = tabs;
		this.index = 0;
		this.requestRender = requestRender;
		this.done = done;
		this.notify = notify;
		/** Saves still running; /config waits for them after it closes. */
		this.saving = new Set();
		this.list = this.build();
	}

	build() {
		const tab = this.tabs[this.index];
		const items = tab.items.map((item, position) => ({ id: String(position), label: sanitizeText(item.label), description: item.description ? sanitizeText(item.description) : undefined, currentValue: item.enabled ? "on" : "off", values: ["on", "off"] }));
		return this.list = new SettingsList(items, Math.min(items.length, 10), getSettingsListTheme(), (id, value) => this.change(tab, id, value), () => this.done(), { enableSearch: true });
	}

	change(tab: Tab, id: string, value: string) {
		const item = tab.items[Number(id)];
		const enabled = value === "on";
		const order = (this.latest.get(item) ?? 0) + 1;
		this.latest.set(item, order);
		const current = () => this.latest.get(item) === order;
		const save = Promise.resolve().then(() => tab.toggle(item, enabled)).then((result) => {
			if (!current()) return;
			const actual = typeof result === "boolean" ? result : enabled;
			item.enabled = actual;
			if (actual !== enabled) this.notify(`${item.label}: Pi does not apply a filter here; it stays ${actual ? "on" : "off"}.`, "warning");
		}, (error: unknown) => {
			if (current()) this.notify(`${item.label}: ${error instanceof Error ? error.message : String(error)}`, "error");
		}).finally(() => {
			this.saving.delete(save);
			// An older toggle that finishes late leaves the row to the newer one.
			if (current() && this.tabs[this.index] === tab) this.list.updateValue(id, item.enabled ? "on" : "off");
			this.requestRender();
		});
		this.saving.add(save);
	}

	handleInput(data: string) {
		const step = matchesKey(data, Key.tab) ? 1 : matchesKey(data, Key.shift("tab")) ? -1 : 0;
		if (step) {
			this.index = (this.index + step + this.tabs.length) % this.tabs.length;
			this.build();
		} else this.list.handleInput(data);
		this.requestRender();
	}

	render(width: number): string[] {
		const { fg, bold } = this.theme;
		const tabs = this.tabs.map((tab, index) => index === this.index ? bold(fg("accent", `[${tab.title}]`)) : fg("dim", ` ${tab.title} `)).join(" ");
		const tab = this.tabs[this.index];
		const [line] = this.border.render(width);
		return [line, truncateToWidth(tabs, width), ...wrapTextWithAnsi(fg("dim", tab.hint), width), "", ...(tab.items.length ? this.list.render(width) : [tab.empty]), line];
	}

	invalidate() { this.list.invalidate(); }
}

export default function config(pi: ExtensionAPI) {
	pi.registerCommand("config", {
		description: "Toggle skills, extensions, tools and MCP servers",
		handler: async (_args, ctx) => {
			if (ctx.mode !== "tui") {
				ctx.ui.notify("/config needs interactive Pi", "warning");
				return;
			}
			const where = { cwd: ctx.cwd, agentDir: getAgentDir(), projectTrusted: ctx.isProjectTrusted() };
			let loaded;
			try {
				loaded = await Promise.all([loadResources(where), loadMcp(where)]);
			} catch (error) {
				ctx.ui.notify(`Could not read the configuration: ${error instanceof Error ? error.message : String(error)}`, "error");
				return;
			}
			const [resources, servers] = loaded;
			let reload = false;
			// A resource toggle is read back from Pi in the same queue turn, so a filter Pi ignores shows as such instead of a false "off".
			const resource = async (item: ResourceItem, enabled: boolean) => {
				const fresh = await serial(settingsFile(item, where), async () => {
					await writeResource(resources.settingsManager, item, enabled, where);
					return loadResources(where);
				});
				const actual = fresh[item.type].find((other) => other.path === item.path)?.enabled ?? enabled;
				if (actual !== item.enabled) reload = true;
				return actual;
			};
			const tabs = [
				tab(TABS[0], resources.skills, resource, "Saved to settings; Pi reloads when /config closes.", "No skills"),
				tab(TABS[1], resources.extensions, resource, "Saved to settings; Pi reloads when /config closes.", "No extensions"),
				tab(TABS[2], loadTools(pi), (item, enabled) => toggleTool(pi, item, enabled), "This session only, kept on resume. Not a permission: other extensions can change tools too.", "No tools"),
				tab(TABS[3], servers, async (item, enabled) => { await toggleMcp(item, enabled); reload = true; }, "Saved to mcp.json; ON means enabled, not connected (see /mcp).", "No MCP servers"),
			];
			let view: ConfigView | undefined;
			await ctx.ui.custom<void>((tui, theme, _keybindings, done) => {
				view = new ConfigView(tabs, { requestRender: () => tui.requestRender(), done: () => done(), notify: (message, level) => ctx.ui.notify(message, level), theme });
				return view;
			}, { blocked: { kind: "question", message: "Configure Pi resources" } });
			// A toggle shows at once but saves after; one closed mid-save still counts.
			await Promise.all(view?.saving ?? []);
			if (!reload) return;
			const busy = typeof ctx.isIdle === "function" && !ctx.isIdle();
			if (busy) ctx.ui.setStatus?.("pi-config", "Waiting for current turn to finish before reloading...");
			try {
				await ctx.waitForIdle();
			} finally {
				if (busy) ctx.ui.setStatus?.("pi-config", undefined);
			}
			await ctx.reload();
		},
	});
}
