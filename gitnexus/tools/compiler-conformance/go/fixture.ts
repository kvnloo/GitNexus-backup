import path from 'node:path';
import { resolveParseCacheIdentity } from '../../../dist/core/parse-cache-identity.js';
import { runPipelineFromRepo } from '../../../dist/core/ingestion/pipeline.js';
import { compareCodeUnits } from '../compare.mjs';

export type { PipelineResult } from '../../../dist/types/pipeline.js';

export function analyzeFixture(project: string) {
  return runPipelineFromRepo(
    path.resolve(import.meta.dirname, '../../../test/fixtures', project),
    () => {},
  );
}

export function edgeSet(edges: Array<{ source: string; target: string }>): string[] {
  return edges.map(({ source, target }) => `${source} → ${target}`).sort(compareCodeUnits);
}

/** Match the same main-thread and worker artifacts as the compiled analysis under test. */
export async function compiledParseIdentity() {
  const identity = await resolveParseCacheIdentity(
    new URL('../../../dist/core/run-analyze.js', import.meta.url).href,
  );
  if (identity.ok === false) throw new Error(identity.reason);
  return identity.identity;
}
