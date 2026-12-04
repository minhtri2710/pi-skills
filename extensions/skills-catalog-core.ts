import { readFile } from "node:fs/promises";
import { dirname } from "node:path";

export const STATE_ENTRY = "skills-catalog-state";
const STOP_WORDS = new Set([
	"about", "after", "also", "and", "any", "are", "can", "could", "for", "from", "have", "help", "how", "into", "make", "need", "please", "that", "the", "this", "use", "using", "with", "work",
	"các", "có", "cho", "giúp", "khi", "là", "một", "này", "tôi", "trong", "và", "với",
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

export function getAutoloadedSkills(entries: readonly Entry[]) {
	const names = new Set<string>();
	for (const entry of entries) {
		const skill = entry.type === "custom_message" && entry.customType === "skill-autoload" ? (entry.details as { skill?: unknown } | undefined)?.skill : undefined;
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
