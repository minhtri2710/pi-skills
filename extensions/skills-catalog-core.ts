import { readFile } from "node:fs/promises";
import { dirname } from "node:path";

const STATE_ENTRY = "skills-catalog-state";
const STOP_WORDS = new Set([
	"about", "after", "also", "and", "any", "are", "can", "could", "for", "from", "have", "help", "how", "into", "make", "need", "please", "that", "the", "this", "use", "using", "with", "work",
	"các", "có", "cho", "giúp", "khi", "là", "một", "này", "tôi", "trong", "và", "với",
]);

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
	const queryTerms = new Set(tokenize(query).filter((term) => !STOP_WORDS.has(term)));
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

export function isExplicitSkillInvocation(prompt: string) {
	const input = prompt.trimStart();
	return input.startsWith("/skill:") || input.startsWith('<skill name="');
}

export function findAutoloadSkill<T extends SkillInfo>(prompt: string, skills: readonly T[]) {
	if (isExplicitSkillInvocation(prompt) || prompt.trimStart().startsWith("/")) return undefined;
	// Description words alone ("config", "file", "fix") match too many prompts; a name hit ties the prompt to the skill.
	return matchSkills(prompt, skills).find((candidate) => candidate.matchedTerms >= 2 && candidate.nameMatches > 0);
}

export function stripFrontmatter(content: string) {
	return content.replace(/^\uFEFF?---\s*\r?\n[\s\S]*?\r?\n---\s*(?:\r?\n|$)/, "").trim();
}

export function addSkillCatalogHint(value: string) {
	const hint = "Use skill_search for matching specialized instructions; use /skill:name for explicit invocation.";
	return value.includes("<available_skills>") ? value.replace("</available_skills>", `${hint}\n</available_skills>`) : value;
}

export async function loadSkill(skill: { name: string; filePath: string }, maxChars = 24_000) {
	const body = stripFrontmatter(await readFile(skill.filePath, "utf8"));
	const truncated = body.length > maxChars;
	return `<skill name="${skill.name}" location="${skill.filePath}">\nReferences are relative to ${dirname(skill.filePath)}.\n\n${body.slice(0, maxChars)}${truncated ? "\n[Skill content truncated.]" : ""}\n</skill>`;
}
