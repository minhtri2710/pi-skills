import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { Type } from "typebox";
import { defineDoc, defineExtension, defineTool, GenerationTask, hook, UserEntry, type Extension, type GenerationHooks, type HookApi, type TaskRuntime, type ToolRegistration } from "@earendil-works/pi-durable";
import { registerWorkerExtension } from "@minhtri2710/pi-durable-shared/worker-extensions";

export const STATE_ENTRY = "skills-catalog-state";
const STOP_WORDS = new Set([
	"about", "after", "also", "and", "any", "are", "can", "could", "for", "from", "have", "help", "how", "into", "make", "need", "please", "that", "the", "this", "use", "using", "with", "work",
	"am", "an", "as", "at", "be", "by", "do", "he", "if", "in", "is", "it", "me", "my", "no", "of", "on", "or", "so", "to", "up", "us", "we",
	"bị", "là", "ra", "từ", "và", "về", "đã", "đi", "để", "ở",
	"các", "có", "cho", "giúp", "khi", "một", "này", "tôi", "trong", "với",
]);

/** A `/skill:name` token: at the start of the text, or after whitespace or an opening bracket. */
const SKILL_TOKEN = /(?<![^\s([{<])\/skill:([\p{L}\p{N}_-]+)/gu;

/** The fields of a session entry read here; a custom entry's payload is whatever its writer stored. */
type Entry = { type: string; customType?: string; data?: unknown; details?: unknown };
type SkillInfo = { name: string; description: string };

export function getLastState(entries: readonly Entry[]) {
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index];
		const enabled = entry.type === "custom" && entry.customType === STATE_ENTRY ? (entry.data as { enabled?: unknown } | undefined)?.enabled : undefined;
		if (typeof enabled === "boolean") return enabled;
	}
	return false;
}

/** The skills autoloaded into the active context entries (from `sessionManager.buildContextEntries()`). */
export function getAutoloadedSkills(entries: readonly Entry[]) {
	const names = new Set<string>();
	for (const entry of entries) {
		const skill = entry.type === "custom_message" && entry.customType === SKILL_AUTOLOAD ? (entry.details as { skill?: unknown } | undefined)?.skill : undefined;
		if (typeof skill === "string") names.add(skill);
	}
	return [...names];
}

function tokenize(value: string): string[] {
	return value.toLocaleLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

/** The spellings `term` may have in the singular, itself first: "queries" is also "query", "boxes" also "box". */
function singulars(term: string) {
	if (term.length < 4 || !term.endsWith("s") || term.endsWith("ss")) return [term];
	return [term, term.slice(0, -1), ...(term.endsWith("ies") ? [`${term.slice(0, -3)}y`] : term.endsWith("es") ? [term.slice(0, -2)] : [])];
}

export function matchSkills<T extends SkillInfo>(query: string, skills: readonly T[]) {
	// A single letter says nothing about which skill is meant; two letters may (ui, qa, pr).
	const queryTerms = new Map<string, string[]>();
	for (const term of tokenize(query)) {
		if (term.length < 2 || STOP_WORDS.has(term)) continue;
		// "form" and "forms" are one term, so a query naming both does not count twice.
		const spellings = singulars(term);
		if (![...queryTerms.values()].some((known) => known.some((spelling) => spellings.includes(spelling)))) queryTerms.set(term, spellings);
	}
	if (queryTerms.size === 0) return [];
	return skills.map((skill) => {
		const nameTerms = new Set(tokenize(skill.name).flatMap(singulars));
		const descriptionTerms = new Set(tokenize(skill.description).flatMap(singulars));
		const matchedTerms = [...queryTerms.values()].filter((spellings) => spellings.some((term) => nameTerms.has(term) || descriptionTerms.has(term)));
		const nameMatches = matchedTerms.filter((spellings) => spellings.some((term) => nameTerms.has(term))).length;
		const score = matchedTerms.length + nameMatches * 2;
		return { skill, score, matchedTerms: matchedTerms.length, nameMatches };
	}).filter((match) => match.matchedTerms > 0)
		.sort((left, right) => right.score - left.score || left.skill.name.localeCompare(right.skill.name));
}

/** A `/skill:name` anywhere in the prompt (see expandSkillTokens), or a skill block Pi or this extension already inserted. */
export function isExplicitSkillInvocation(prompt: string) {
	return prompt.matchAll(SKILL_TOKEN).next().done === false || prompt.includes('<skill name="');
}

/** How many consecutive words must hold the words that autoload a skill: scattered ones meet by chance. */
const AUTOLOAD_WINDOW = 4;
/** In a prompt of more words than this, one word of a skill's name beside a description word still meets by chance. */
const AUTOLOAD_SHORT_PROMPT = 30;

/** The prompt's words. A path or a fenced block names files and code, not a request: it keeps words apart and adds none. */
function autoloadWords(prompt: string) {
	let text = "", end = 0;
	for (const [start, stop] of fencedRanges(prompt)) {
		text += prompt.slice(end, start) + " /".repeat(AUTOLOAD_WINDOW) + " ";
		end = stop;
	}
	return (text + prompt.slice(end)).split(/\s+/).flatMap((chunk) => /[/\\]/.test(chunk) ? [""] : tokenize(chunk));
}

export function findAutoloadSkill<T extends SkillInfo>(prompt: string, skills: readonly T[]) {
	if (isExplicitSkillInvocation(prompt) || prompt.trimStart().startsWith("/")) return undefined;
	const words = autoloadWords(prompt);
	const windows = words.map((_word, index) => words.slice(index, index + AUTOLOAD_WINDOW).join(" "));
	// Description words alone ("config", "file", "fix") match too many prompts; name words tie the prompt to the skill.
	const nameWords = words.length > AUTOLOAD_SHORT_PROMPT ? 2 : 1;
	const tied = (match: { matchedTerms: number; nameMatches: number }) => match.matchedTerms >= 2 && match.nameMatches >= nameWords;
	return matchSkills(prompt, skills).find((candidate) => tied(candidate) && windows.some((window) => matchSkills(window, [candidate.skill]).some(tied)));
}

export function stripFrontmatter(content: string) {
	const input = content.replace(/^\uFEFF/, "");
	const lines = input.split(/(\r?\n)/u);
	if (lines[0] !== "---") return input.trim();
	for (let index = 2; index < lines.length; index += 2) {
		if (lines[index] === "---") return lines.slice(index + 2).join("").trim();
	}
	return input.trim();
}

export const SKILL_CATALOG_HINT = "Use skill_search for matching specialized instructions; use /skill:name for explicit invocation.";

type SkillRef = { name: string; filePath: string };
const TRUNCATED = "\n[Skill content truncated.]";
const escapeAttribute = (value: string) => value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const skillBlock = (skill: SkillRef, body: string) =>
	`<skill name="${escapeAttribute(skill.name)}" location="${escapeAttribute(skill.filePath)}">\nReferences are relative to ${escapeAttribute(dirname(skill.filePath))}.\n\n${body}\n</skill>`;

export async function loadSkill(skill: SkillRef, maxChars = 24_000) {
	const body = stripFrontmatter(await readFile(skill.filePath, "utf8"));
	const { content, nextOffset } = page(body, 0, maxChars);
	return skillBlock(skill, content + (nextOffset === undefined ? "" : TRUNCATED + "\nContinue: skill_search " + JSON.stringify({ skill: skill.name, offset: nextOffset })));
}

function fencedRanges(text: string): [number, number][] {
	const ranges: [number, number][] = [];
	let fence: { char: string; len: number; start: number } | undefined;
	let offset = 0;
	for (const line of text.matchAll(/[^\n]*\n|[^\n]+/g)) {
		const raw = line[0];
		const content = raw.replace(/\r?\n$/, "");
		if (!fence) {
			const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(content);
			if (open && (open[1][0] !== "`" || !open[2].includes("`"))) {
				fence = { char: open[1][0], len: open[1].length, start: offset };
			}
		} else {
			const close = new RegExp(`^ {0,3}${fence.char}{${fence.len},}[ \\t]*$`);
			if (close.test(content)) {
				ranges.push([fence.start, offset + raw.length]);
				fence = undefined;
			}
		}
		offset += raw.length;
	}
	if (fence) ranges.push([fence.start, text.length]);
	return ranges;
}

const inRanges = (offset: number, ranges: readonly [number, number][]) => ranges.some(([start, end]) => offset >= start && offset < end);

/**
 * Pi expands `/skill:name` only at the start of a message. For each token after the first message character that names a known skill, this inserts
 * that skill's block at the token, skipping tokens inside fenced code blocks. A known skill at the start stays for Pi, which ends its
 * name at a space only: another whitespace character after it becomes one. undefined: nothing to change.
 */
export async function expandSkillTokens(text: string, skills: ReadonlyMap<string, SkillRef>, loaded?: Set<string>) {
	const fences = fencedRanges(text);
	const names = new Set([...text.matchAll(SKILL_TOKEN)].filter((match) => (match.index ?? 0) > 0 && !inRanges(match.index ?? 0, fences)).map((match) => match[1]));
	const blocks = new Map<string, string>();
	await Promise.all([...names].map(async (name) => {
		const skill = skills.get(name);
		if (!skill) return;
		try { blocks.set(name, await loadSkill(skill, Infinity)); } catch { return; }
	}));
	const leading = /^\/skill:([\p{L}\p{N}_-]+)[^\S ]/u.exec(text)?.[1];
	const source = leading !== undefined && skills.has(leading) ? text.replace(/\s/u, " ") : text;
	if (!blocks.size) return source === text ? undefined : source;
	for (const name of blocks.keys()) loaded?.add(name);
	return source.replace(SKILL_TOKEN, (token, name: string, offset: number) => offset === 0 || inRanges(offset, fences) ? token : blocks.get(name) ?? token);
}

const MAX_RESULTS = 8;
/** The most characters one search returns, all its skills together. */
const MAX_RESULT_CHARS = 24_000;
const SEPARATOR = "\n\n";
const NO_MATCH = "No matching skills found.";
export type SearchableSkill = { name: string; description: string; filePath: string; disableModelInvocation?: boolean };

/**
 * Each query's matches ranked on their own, then taken rank by rank across the queries: a skill matching many words of one query
 * cannot push out the best match of another. A skill several queries match appears once, with its highest score.
 */
function mergeMatches<T extends SkillInfo>(queries: readonly string[], skills: readonly T[]) {
	const rankings = queries.map((query) => matchSkills(query, skills));
	const merged = new Map<string, ReturnType<typeof matchSkills<T>>[number]>();
	for (let rank = 0; rank < Math.max(0, ...rankings.map((ranking) => ranking.length)); rank++) {
		for (const ranking of rankings) {
			const match = ranking[rank];
			if (!match) continue;
			// A later set keeps the skill's first position, only raising its score.
			if (match.score > (merged.get(match.skill.name)?.score ?? 0)) merged.set(match.skill.name, match);
		}
	}
	// The best matches come first, one for each query unless queries share it.
	return { ranked: [...merged.values()], best: new Set(rankings.flatMap((ranking) => ranking.slice(0, 1).map((match) => match.skill.name))).size };
}

export const skillSearchParameters = Type.Object({
	queries: Type.Optional(Type.Array(Type.String(), { minItems: 1, description: 'Search texts, always an array even for one search: ["pdf forms"]. There is no "query" parameter.' })),
	skill: Type.Optional(Type.String({ minLength: 1, description: "Exact name of one skill to read, as a search match lists it. Not with queries." })),
	reference: Type.Optional(Type.String({ minLength: 1, description: "With skill: a path its references list, to read that file instead." })),
	offset: Type.Optional(Type.Integer({ minimum: 0, description: "With skill: the nextOffset of the previous page, to continue reading." })),
}, { additionalProperties: false });
export const skillSearchOutput = Type.Object({ matches: Type.Array(Type.Object({
	name: Type.String(), description: Type.String(), filePath: Type.String(), score: Type.Number(), content: Type.String(),
	references: Type.Optional(Type.Array(Type.String())), reference: Type.Optional(Type.String()), nextOffset: Type.Optional(Type.Integer()),
})) });

/** Only regular Markdown under this package's references tree. Never descend into a link or another skill. */
async function references(skill: SkillRef) {
	const paths = new Map<string, string>();
	if (basename(skill.filePath) !== "SKILL.md") return paths;
	const root = dirname(await realpath(skill.filePath));
	async function walk(dir: string) {
		const folder = join(root, dir);
		if (!(await lstat(folder).catch(() => undefined))?.isDirectory()) return;
		const files = await readdir(folder, { withFileTypes: true });
		if (files.some(item => item.name.toLowerCase() === "skill.md")) return;
		for (const item of files) {
			if (item.name.startsWith(".") || /[\x00-\x1f\x7f\\]/.test(item.name)) continue;
			const file = dir + "/" + item.name;
			if (item.isDirectory()) await walk(file);
			else if (item.isFile() && /\.md$/i.test(item.name)) paths.set(file, join(root, file));
		}
	}
	await walk("references");
	return paths;
}

function page(body: string, offset: number, room: number) {
	if (!Number.isSafeInteger(offset) || offset < 0 || (offset > 0 && offset >= body.length) || /[\udc00-\udfff]/.test(body.charAt(offset))) throw new Error("Invalid skill offset");
	let end = Math.min(body.length, offset + room);
	if (end < body.length && /[\udc00-\udfff]/.test(body.charAt(end))) end--;
	return { content: body.slice(offset, end), ...(end < body.length ? { nextOffset: end } : {}) };
}

/** The error for an exact skill name no visible skill has: the closest visible names, and how to search instead. */
function unknownSkill(name: string, visible: readonly SkillInfo[]) {
	const lower = name.toLocaleLowerCase();
	const close = new Set(visible.filter((skill) => {
		const candidate = skill.name.toLocaleLowerCase();
		return candidate.includes(lower) || lower.includes(candidate);
	}).map((skill) => skill.name));
	for (const match of matchSkills(name.replace(/[-_]/g, " "), visible)) close.add(match.skill.name);
	const names = [...close].slice(0, 5);
	return `Unknown skill "${name}".${names.length ? ` Exact names close to it: ${names.join(", ")}.` : ""} To search by topic, use queries: [${JSON.stringify(name)}].`;
}

/** The exact-page and ranked paths share one content budget and the same read evidence on both hosts. */
export async function searchSkills(params: Type.Static<typeof skillSearchParameters>, skills: readonly SearchableSkill[]) {
	const visible = skills.filter(skill => !skill.disableModelInvocation);
	const exact = params.skill ? params : undefined;
	if (params.queries ? exact || params.reference !== undefined || params.offset !== undefined : !exact)
		throw new Error(
			'Use either queries (an array: {"queries": ["pdf forms"]}) or skill (an exact name) with optional reference and offset, not both');
	const { ranked, best } = params.queries ? mergeMatches(params.queries, visible)
		: { ranked: visible.filter(s => s.name === params.skill).map(skill => ({ skill, score: 0 })), best: 1 };
	if (exact && ranked.length > 1) throw new Error(`Ambiguous skill "${params.skill}": several skills have that name`);
	if (exact && !ranked.length) throw new Error(unknownSkill(params.skill!, visible));
	const matches: Type.Static<typeof skillSearchOutput>["matches"] = [];
	const blocks: string[] = [];
	const pages: { best: boolean; least: number; size: number; write(limit: number): number | undefined }[] = [];
	let cut = false;
	for (const [index, { skill, score }] of ranked.slice(0, Math.max(MAX_RESULTS, best)).entries()) {
		const { name, description, filePath } = skill;
		const reference = exact?.reference, offset = exact?.offset ?? 0;
		const paths = offset && !reference ? new Map<string, string>() : await references(skill).catch(error => { if (exact) throw error; return new Map<string, string>(); });
		const path = reference === undefined ? filePath : paths.get(reference);
		if (!path) throw new Error("Unknown skill reference. Use an exact listed path.");
		let body: string;
		try {
			if (reference && await realpath(path) !== path) throw new Error("Invalid skill reference");
			body = await readFile(path, "utf8");
			if (!reference) body = stripFrontmatter(body);
		} catch (error) { if (exact) throw error; continue; }
		const refs = offset || reference ? [] : [...paths.keys()].sort();
		const listed = refs.length ? "\nReferences: " + refs.join(", ") : "";
		const ref = { name, filePath: path };
		const continuation = (next: number) => TRUNCATED + "\nContinue: skill_search " + JSON.stringify({ skill: name, reference, offset: next });
		const roomOf = (limit: number, inventory: string) => limit - skillBlock(ref, inventory + continuation(body.length)).length;
		// A reference list too long for a shared budget is left to the read of that one skill.
		const elsewhere = refs.length ? "\nReferences: listed by skill_search " + JSON.stringify({ skill: name }) : "";
		// What a block takes beside its body: the separator after it, and the one a cut block before it did not count.
		const beside = (inventory: string) => -roomOf(0, inventory) + 2 * SEPARATOR.length;
		pages.push({
			best: index < best,
			least: beside(elsewhere) + 2,
			size: beside(listed) + body.length - offset,
			write(limit) {
				const inventory = exact || roomOf(limit, listed) >= 2 ? listed : elsewhere;
				const room = roomOf(limit, inventory);
				if (room < 2) return undefined;
				const part = page(body, offset, room);
				const block = skillBlock(ref, part.content + inventory + (part.nextOffset ? continuation(part.nextOffset) : ""));
				blocks.push(block);
				matches.push({ name, description, filePath: path, score, ...part, ...(reference ? { reference } : {}), ...(refs.length ? { references: refs } : {}) });
				if (part.nextOffset) cut = true;
				return block.length + SEPARATOR.length;
			},
		});
	}
	// The most room one best match gets: what the shorter ones leave, in equal parts for the longer ones.
	const shareOf = (items: typeof pages) => {
		const sizes = items.filter((item) => item.best).map((item) => item.size).sort((left, right) => left - right);
		let share = MAX_RESULT_CHARS, unclaimed = MAX_RESULT_CHARS;
		for (const [index, size] of sizes.entries()) {
			share = Math.floor(unclaimed / (sizes.length - index));
			if (size > share) break;
			unclaimed -= size;
		}
		return share;
	};
	let share = shareOf(pages);
	// With more queries than there is room for, the last ones' matches go until each one left has room for some text.
	while (pages.length > 1 && pages.some((item) => item.best && Math.min(item.least, item.size) > share)) { pages.pop(); share = shareOf(pages); }
	let remaining = MAX_RESULT_CHARS;
	for (const [index, item] of pages.entries()) {
		if (cut && !item.best) break;
		const reserved = pages.slice(index + 1).reduce((sum, other) => sum + (other.best ? Math.min(other.size, share) : 0), 0);
		const used = item.write(remaining - reserved);
		if (used === undefined) {
			if (!blocks.length) throw new Error("Skill reference index exceeds the response budget");
			break;
		}
		remaining -= used;
	}
	const metadata = matches.map(({ name, description, filePath, score }) => ({ name, description, filePath, score }));
	const skillReads = matches.map(({ name, reference }): { name: string } | { name: string; reference: string } => reference ? { name, reference } : { name });
	return { text: blocks.join(SEPARATOR) || NO_MATCH, structured: { matches }, details: { matches: metadata, skillReads } };
}

/** The custom message type of an autoloaded skill, and the hint a prompt without the skill catalog gets about skill_search. */
export const SKILL_AUTOLOAD = "skill-autoload";
export const SKILL_SEARCH_HINT = "Use skill_search to find and load specialized skill instructions when the task clearly matches an installed skill.";
export const SKILL_SEARCH_DESCRIPTION =
	"Search and load skills with queries, an array of search texts ({\"queries\": [\"pdf forms\"]}). Matches include" +
		" content and references. Read one with skill (exact name), optional reference (listed path) and offset" +
		" (nextOffset to continue).";

export const WORKER_EXTENSION_NAME = "workers.ext.pi-config-skills";
const HINT_SECTION = "skill_search";
/** The most of a preloaded SKILL.md body a worker gets: every request of its conversation carries it. */
const PRELOAD_MAX_CHARS = 12_000;

type RequestMessages = Parameters<GenerationHooks["beforeRequest"]>[0]["messages"];
type RequestContext = Parameters<GenerationHooks["beforeRequest"]>[2];
type UserMessage = Extract<RequestMessages[number], { role: "user" }>;

type Anchor = { role: string; timestamp: number };
/**
 * A worker conversation's preload, stored with it so that no restart moves it: the skill block its requests carry, or
 * null, decided once; `after` is the message the block follows when requests went out before it was decided
 * (`waiting`), so what they sent stays as it was.
 */
const PreloadDoc = defineDoc<{ waiting?: true; block?: string | null; after?: Anchor }>({
	kind: "pi-config.skill-preload",
	version: 1,
	scope: "conversation",
	history: "rewindable",
	fork: "asOf",
	initial: () => ({}),
	checkpointWhen: () => true,
});

// HookApi offers no write, and nothing else runs between the decision and the request that has to keep it. A hook is
// handed its task's runtime (pi-durable 1.11.0, harness/generation.js), so this commits through it; drop the cast once
// HookApi can write a conversation document.
const savePreload = (api: HookApi, context: RequestContext, change: { waiting?: true; block?: string | null; after?: Anchor }) =>
	(api as HookApi & Pick<TaskRuntime<unknown, { phase: string }, unknown, object>, "commit">).commit(async (tx) => {
		Object.assign(await tx.doc(PreloadDoc, api.conversationId), change);
		return undefined;
	}, context);

/** Whether the request's system messages show the skill_search hint, which renders exactly while the tool is offered. */
function hintShown(messages: RequestMessages) {
	let shown = false;
	for (const message of messages) {
		const value = message.role === "system" ? message.sections?.[HINT_SECTION] : undefined;
		if (value !== undefined) shown = value !== null;
	}
	return shown;
}

const userText = (message: UserMessage) => typeof message.content === "string" ? message.content : message.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n");

/** The text of the conversation's first user entry: its task, also after a compaction summarised it away. */
async function firstUserText(api: HookApi, context: RequestContext) {
	let cursor;
	do {
		const page = await api.entries({ order: "ascending" }, 16, cursor, context);
		const message = page.items.find((entry) => UserEntry.is(entry))?.model?.[0];
		if (message?.role === "user") return userText(message);
		cursor = page.next;
	} while (cursor !== undefined);
	return undefined;
}

async function decidePreload(messages: RequestMessages, api: HookApi, context: RequestContext, skills: readonly SearchableSkill[]) {
	if (!hintShown(messages)) return null;
	const task = await firstUserText(api, context);
	const match = task === undefined ? undefined : findAutoloadSkill(task, skills.filter((skill) => !skill.disableModelInvocation));
	if (!match) return null;
	try { return await loadSkill(match.skill, PRELOAD_MAX_CHARS); } catch { return null; }
}

/**
 * The request with `block` at the same place in every request of the conversation: as a message after `after`, or
 * leading the first user message, also once a compaction has replaced the message it followed.
 */
function withPreload(messages: RequestMessages, block: string, after: Anchor | undefined) {
	const anchor = after ? messages.findLastIndex((message) => message.role === after.role && message.timestamp === after.timestamp) : -1;
	if (anchor >= 0) return { messages: messages.toSpliced(anchor + 1, 0, { role: "user", content: [{ type: "text", text: block }], timestamp: after!.timestamp }) };
	const index = messages.findIndex((message) => message.role === "user");
	if (index < 0) return undefined;
	const user = messages[index] as UserMessage;
	const content = typeof user.content === "string" ? [{ type: "text" as const, text: user.content }] : user.content;
	return { messages: messages.with(index, { ...user, content: [{ type: "text", text: block }, ...content] }) };
}

/**
 * The extension durable workers (pi-swarm, pi-teamwork, the pi-orchestrator executor) can select: a skill_search
 * tool over the main session's latest skills, and a hint rendered only while the request offers the tool to the model
 * (agent.tools) or to scripts (agent.callable, all that codemode only-mode leaves in agent.tools being codemode).
 * While the hint shows, the skill the worker's task matches (findAutoloadSkill, as the main session autoloads one) is in every request (withPreload): workers rarely search on their own.
 */
export function workerSkillsExtension(getSkills: () => readonly SearchableSkill[]) {
	const skillSearch = defineTool({
		name: "skill_search",
		description: SKILL_SEARCH_DESCRIPTION,
		parameters: skillSearchParameters,
		structuredOutputSchema: skillSearchOutput,
		// searchSkills bounds the result in characters, each at most three UTF-8 bytes; the Harness must not cut it again.
		outputLimits: { maxBytes: MAX_RESULT_CHARS * 3, maxLines: MAX_RESULT_CHARS },
		replay: "safe",
		async execute(args) {
			const { text, structured, details } = await searchSkills(args, getSkills());
			return { output: [{ type: "text" as const, text }], structuredOutput: structured, details };
		},
	}) as ToolRegistration;
	return defineExtension({
		name: WORKER_EXTENSION_NAME,
		tools: [skillSearch],
		sections: [{
			key: HINT_SECTION,
			render: (input) => [...input.agent.tools, ...(input.agent.callable ?? [])].some((tool) => tool.name === "skill_search") ? SKILL_SEARCH_HINT : undefined,
		}],
		hooks: [hook(GenerationTask, {
			beforeRequest: async ({ messages }, api, context) => {
				const stored = await api.snapshot(PreloadDoc, api.conversationId, context);
				let block = stored?.block, after = stored?.after;
				if (block === undefined) {
					const skills = getSkills();
					// The main session's skills are not known yet: decided on a later request, not remembered as none.
					if (skills.length === 0) {
						if (!stored?.waiting) await savePreload(api, context, { waiting: true });
						return undefined;
					}
					block = await decidePreload(messages, api, context, skills);
					const last = messages.at(-1);
					after = block !== null && stored?.waiting && last ? { role: last.role, timestamp: last.timestamp } : undefined;
					await savePreload(api, context, { block, ...(after ? { after } : {}) });
				}
				return block === null ? undefined : withPreload(messages, block, after);
			},
		})],
	}) as Extension<ToolRegistration>;
}

/** Offers the extension to durable workers. Returns the function that withdraws it, unless another registration has replaced it since. */
export const registerWorkerSkills = (getSkills: () => readonly SearchableSkill[]) => registerWorkerExtension(workerSkillsExtension(getSkills));
