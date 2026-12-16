import { combineAnswers, memoryQuestion, type CombinedAnswer, type MemoryIdea, type ProjectAnswer } from './memoryRules.js';
import type { ProjectMemoryClient } from './projectMemory.js';

/**
 * One project memory lookup: the agent's fixed question plus the cards, asked of every project at
 * once, then combined. Never throws: projects that fail are listed, and combined is null only when
 * none answered.
 */

export interface LookupResult {
  question: string;
  combined: CombinedAnswer | null;
  failed: { project: string; reason: string }[];
}

const reasonOf = (e: unknown): string => (e instanceof Error ? e.message : 'No answer.');

export async function lookUpMemory(client: ProjectMemoryClient, template: string, ideas: readonly MemoryIdea[], task: string): Promise<LookupResult> {
  const question = memoryQuestion(template, ideas);
  const settled = await Promise.allSettled(client.projects.map((p) => client.ask(p, question, task)));
  const answered: ProjectAnswer[] = settled.flatMap((s, i) => (s.status === 'fulfilled' ? [{ project: client.projects[i] ?? '', ...s.value }] : []));
  const failed = settled.flatMap((s, i) => (s.status === 'rejected' ? [{ project: client.projects[i] ?? '', reason: reasonOf(s.reason) }] : []));
  return { question, combined: combineAnswers(answered), failed };
}
