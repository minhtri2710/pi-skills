import { readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { Type } from "typebox";
import { defineExtension, defineTool, GenerationTask, hook, ProviderDoc, UserEntry, type Extension, type GenerationHooks, type HookApi, type ToolRegistration } from "@earendil-works/pi-durable";
import { processState } from "@minhtri2710/pi-durable-shared/process-state";
import { registerWorkerExtension } from "@minhtri2710/pi-durable-shared/worker-extensions";

export const STATE_ENTRY = "skills-catalog-state";
const STOP_WORDS = new Set([
	"about", "after", "also", "and", "any", "are", "can", "could", "for", "from", "have", "help", "how", "into", "make", "need", "please", "that", "the", "this", "use", "using", "with", "work",
	"các", "có", "cho", "giúp", "khi", "là", "một", "này", "tôi", "trong", "và", "với",
]);

/** A `/skill:name` token: at the start of the text, or after whitespace or an opening bracket. */
const SKILL_TOKEN = /(?<![^\s([{<])\/skill:([\p{L}\p{N}_-]+)/gu;

/** The fields of a session entry read here; a custom entry's payload is whatever its writer stored. */
type Entry = { type: string; id?: string; firstKeptEntryId?: string | null; customType?: string; data?: unknown; details?: unknown };
type SkillInfo = { name: string; description: string };

export function getLastState(entries: readonly Entry[]) {
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index];
		const enabled = entry.type === "custom" && entry.customType === STATE_ENTRY ? (entry.data as { enabled?: unknown } | undefined)?.enabled : undefined;
		if (typeof enabled === "boolean") return enabled;
	}
	return false;
}

/**
 * The entries of a branch (root first) that are still in the model's context: from the latest compaction's first kept entry on.
 * Those before it were summarised away, and what they carried is no longer there. A kept entry that is not on the branch leaves
 * only what follows the compaction.
 */
function entriesInContext(entries: readonly Entry[]) {
	const compaction = entries.findLastIndex((entry) => entry.type === "compaction");
	if (compaction < 0) return entries;
	const keptId = entries[compaction].firstKeptEntryId;
	const kept = keptId ? entries.findIndex((entry) => entry.id === keptId) : -1;
	return entries.slice(kept >= 0 && kept < compaction ? kept : compaction + 1);
}

/** The skills autoloaded into the context the model still has: one summarised away by a compaction may load again. */
export function getAutoloadedSkills(entries: readonly Entry[]) {
	const names = new Set<string>();
	for (const entry of entriesInContext(entries)) {
		const skill = entry.type === "custom_message" && entry.customType === SKILL_AUTOLOAD ? (entry.details as { skill?: unknown } | undefined)?.skill : undefined;
		if (typeof skill === "string") names.add(skill);
	}
	return [...names];
}

function tokenize(value: string): string[] {
	return value.toLocaleLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

export function matchSkills<T extends SkillInfo>(query: string, skills: readonly T[]) {
	// A word of one or two letters (is, in, of) says nothing about which skill is meant.
	const queryTerms = new Set(tokenize(query).filter((term) => term.length >= 3 && !STOP_WORDS.has(term)));
	if (queryTerms.size === 0) return [];
	return skills.map((skill) => {
		const nameTerms = new Set(tokenize(skill.name));
		const descriptionTerms = new Set(tokenize(skill.description));
		const matchedTerms = [...queryTerms].filter((term) => nameTerms.has(term) || descriptionTerms.has(term));
		const nameMatches = matchedTerms.filter((term) => nameTerms.has(term)).length;
		const score = matchedTerms.length + nameMatches * 2;
		return { skill, score, matchedTerms: matchedTerms.length, nameMatches };
	}).filter((match) => match.matchedTerms > 0)
		.sort((left, right) => right.score - left.score || left.skill.name.localeCompare(right.skill.name));
}

/** A `/skill:name` anywhere in the prompt (see expandSkillTokens), or a skill block Pi or this extension already inserted. */
export function isExplicitSkillInvocation(prompt: string) {
	return prompt.matchAll(SKILL_TOKEN).next().done === false || prompt.includes('<skill name="');
}

export function findAutoloadSkill<T extends SkillInfo>(prompt: string, skills: readonly T[]) {
	if (isExplicitSkillInvocation(prompt) || prompt.trimStart().startsWith("/")) return undefined;
	// Description words alone ("config", "file", "fix") match too many prompts; a name hit ties the prompt to the skill.
	return matchSkills(prompt, skills).find((candidate) => candidate.matchedTerms >= 2 && candidate.nameMatches > 0);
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

export function addSkillCatalogHint(value: string) {
	const hint = "Use skill_search for matching specialized instructions; use /skill:name for explicit invocation.";
	return value.includes("<available_skills>") ? value.replace("</available_skills>", `${hint}\n</available_skills>`) : value;
}

type SkillRef = { name: string; filePath: string };
const TRUNCATED = "\n[Skill content truncated.]";
const escapeAttribute = (value: string) => value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const skillBlock = (skill: SkillRef, body: string) => `<skill name="${escapeAttribute(skill.name)}" location="${escapeAttribute(skill.filePath)}">\nReferences are relative to ${dirname(skill.filePath)}.\n\n${body}\n</skill>`;

/** What a skill block adds around its body, truncation note included: a caller's budget for the whole block less this is the body's room. */
export const skillOverhead = (skill: SkillRef) => skillBlock(skill, TRUNCATED).length;

export async function loadSkill(skill: SkillRef, maxChars = 24_000) {
	const body = stripFrontmatter(await readFile(skill.filePath, "utf8"));
	return skillBlock(skill, body.length > maxChars ? body.slice(0, maxChars) + TRUNCATED : body);
}

/**
 * Pi expands `/skill:name` only at the start of a message. For each token after the first message character that names a known skill, this inserts
 * that skill's block at the token. undefined: nothing to add.
 */
export async function expandSkillTokens(text: string, skills: ReadonlyMap<string, SkillRef>) {
	const names = new Set([...text.matchAll(SKILL_TOKEN)].filter((match) => (match.index ?? 0) > 0).map((match) => match[1]));
	const blocks = new Map<string, string>();
	await Promise.all([...names].map(async (name) => {
		const skill = skills.get(name);
		if (!skill) return;
		try { blocks.set(name, await loadSkill(skill, Infinity)); } catch { return; }
	}));
	if (!blocks.size) return undefined;
	return text.replace(SKILL_TOKEN, (token, name: string, offset: number) => offset === 0 ? token : blocks.get(name) ?? token);
}

const MAX_RESULTS = 8;
const SEPARATOR = "\n\n";
const NO_MATCH = "No matching skills found.";
export type SearchableSkill = { name: string; description: string; filePath: string; disableModelInvocation?: boolean };
export type SkillMatches = { matches: { name: string; description: string; filePath: string; score: number }[] };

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
	return [...merged.values()];
}

/** The one skill_search implementation, for the main agent's tool and the durable workers' tool: the best matches of every query among the skills a model may invoke, their SKILL.md loaded within 24000 characters in all. */
export async function searchSkills(queries: readonly string[], skills: readonly SearchableSkill[]): Promise<{ text: string; structured: SkillMatches }> {
	const none = { text: NO_MATCH, structured: { matches: [] } };
	const matches = mergeMatches(queries, skills.filter((skill) => !skill.disableModelInvocation)).slice(0, MAX_RESULTS);
	let remaining = 24_000;
	const blocks: string[] = [];
	const loaded: typeof matches = [];
	for (const entry of matches) {
		if (remaining <= 0) break;
		const room = remaining - skillOverhead(entry.skill);
		if (room <= 0) break;
		let block;
		try {
			block = await loadSkill(entry.skill, room);
		} catch {
			continue;
		}
		remaining -= block.length + SEPARATOR.length;
		blocks.push(block);
		loaded.push(entry);
		if (block.endsWith("[Skill content truncated.]\n</skill>")) break;
	}
	if (blocks.length === 0) return none;
	return { text: blocks.join(SEPARATOR), structured: { matches: loaded.map(({ skill, score }) => ({ name: skill.name, description: skill.description, filePath: skill.filePath, score })) } };
}

/** The custom message type of an autoloaded skill, and the hint a prompt without the skill catalog gets about skill_search. */
export const SKILL_AUTOLOAD = "skill-autoload";
export const SKILL_SEARCH_HINT = "Use skill_search to find and load specialized skill instructions when the task clearly matches an installed skill.";
export const SKILL_SEARCH_DESCRIPTION = "Search installed skills by name and description and load the matches' SKILL.md. Put every phrasing or skill name in one call's queries. Each match already has name, description and filePath: never search again by name. When a result carries no SKILL.md text (structured output), read the chosen skill's filePath.";
export const skillSearchParameters = Type.Object({ queries: Type.Array(Type.String(), { minItems: 1, description: "All phrasings and skill names to search for, each matched on its own" }) });

export const WORKER_EXTENSION_NAME = "workers.ext.pi-config-skills";
const HINT_SECTION = "skill_search";
/** The most of a preloaded SKILL.md body a worker gets: every request of its conversation carries it. */
const PRELOAD_MAX_CHARS = 12_000;
/** Conversations whose preload decision is remembered; one that drops out decides again from the same first message. */
const PRELOAD_MEMO_LIMIT = 256;

type RequestMessages = Parameters<GenerationHooks["beforeRequest"]>[0]["messages"];
type RequestContext = Parameters<GenerationHooks["beforeRequest"]>[2];
type UserMessage = Extract<RequestMessages[number], { role: "user" }>;

// Per worker conversation (its provider sessionId): the skill block its requests carry, or null. Decided at its first
// request and kept, so every request has the same prefix; a later change of the skill index or the tools never moves it.
const preloads = processState("pi-config.worker-skill-preloads", () => new Map<string, string | null>());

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

/** The request with `block` leading its first user message, the same place in every request of the conversation. */
function withPreload(messages: RequestMessages, block: string) {
	const index = messages.findIndex((message) => message.role === "user");
	if (index < 0) return undefined;
	const user = messages[index] as UserMessage;
	const content = typeof user.content === "string" ? [{ type: "text" as const, text: user.content }] : user.content;
	return { messages: messages.with(index, { ...user, content: [{ type: "text", text: block }, ...content] }) };
}

/**
 * The extension durable workers (pi-swarm, pi-teamwork, the pi-orchestrator executor) can select: a skill_search tool over the main session's latest skills, and a hint rendered only while the request offers the tool to the model (agent.tools) or to scripts (agent.callable, all that codemode only-mode leaves in agent.tools being codemode).
 * While the hint shows, the skill the worker's task matches (findAutoloadSkill, as the main session autoloads one) leads its first user message in every request: workers rarely search on their own.
 */
export function workerSkillsExtension(getSkills: () => readonly SearchableSkill[]) {
	const skillSearch = defineTool({
		name: "skill_search",
		description: SKILL_SEARCH_DESCRIPTION,
		parameters: skillSearchParameters,
		replay: "safe",
		async execute(args) {
			const { text, structured } = await searchSkills(args.queries, getSkills());
			return { output: [{ type: "text" as const, text }], structuredOutput: structured };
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
				const sessionId = (await api.snapshot(ProviderDoc, api.conversationId, context))?.sessionId;
				if (sessionId === undefined) return undefined;
				let block = preloads.get(sessionId);
				if (block === undefined) {
					const skills = getSkills();
					// The main session's skills are not known yet: decided on a later request, not remembered as none.
					if (skills.length === 0) return undefined;
					block = await decidePreload(messages, api, context, skills);
					if (preloads.size >= PRELOAD_MEMO_LIMIT) preloads.delete(preloads.keys().next().value!);
					preloads.set(sessionId, block);
				}
				return block === null ? undefined : withPreload(messages, block);
			},
		})],
	}) as Extension<ToolRegistration>;
}

/** Offers the extension to durable workers. Returns the function that withdraws it, unless another registration has replaced it since. */
export const registerWorkerSkills = (getSkills: () => readonly SearchableSkill[]) => registerWorkerExtension(workerSkillsExtension(getSkills));
