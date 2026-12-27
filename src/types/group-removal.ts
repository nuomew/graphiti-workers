import { z } from 'zod';

const count = z.number().int().nonnegative().safe();
export const RemovalCountsSchema = z.object({
  graph: count,
  skills: count,
  profiles: count,
  sessions: count,
  pitfalls: count,
  blueprints: count,
  ontologies: count,
  jobs: count,
  active_jobs: count,
}).strict();

export type RemovalCounts = z.infer<typeof RemovalCountsSchema>;

export function canRemoveGroup(actual: RemovalCounts, expected: RemovalCounts): boolean {
  return actual.active_jobs === 0 && Object.values(actual).some(n => n > 0) &&
    RemovalCountsSchema.keyof().options.every(key => actual[key] === expected[key]);
}
