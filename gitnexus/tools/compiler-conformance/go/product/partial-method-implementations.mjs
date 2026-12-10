import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createKnowledgeGraph } from '../../../../dist/core/graph/graph.js';
import { goScopeResolver } from '../../../../dist/core/ingestion/languages/go/scope-resolver.js';
import { createSemanticModel } from '../../../../dist/core/ingestion/model/semantic-model.js';
import { processParsing } from '../../../../dist/core/ingestion/parsing-processor.js';
import { runScopeResolution } from '../../../../dist/core/ingestion/scope-resolution/pipeline/run.js';
import { createWorkerPool } from '../../../../dist/core/ingestion/workers/worker-pool.js';
import { runInSequence } from '../../../../test/helpers/run-in-sequence.mjs';
import { runGoOracle } from '../go-report.mjs';

test('a partial structure graph publishes a compiler-selected method pair only when both endpoints exist', async (t) => {
  const project = fileURLToPath(
    new URL('../../../../test/fixtures/compiler-conformance/go-runtime-dispatch/', import.meta.url),
  );
  const pairs = runGoOracle(project)
    .methodImpls.filter((pair) => pair.from.startsWith('generic/'))
    .map(({ from, to }) => [from.split('#')[0], to.split('#')[0]]);
  assert.deepEqual(pairs, [['generic/string_validator.go', 'generic/validator.go']]);
  const files = globSync('generic/*.go', { cwd: project }).map((file) => ({
    path: file.replaceAll('\\', '/'),
    content: readFileSync(path.join(project, file), 'utf8'),
  }));
  const worker = new URL(
    '../../../../dist/core/ingestion/workers/parse-worker.js',
    import.meta.url,
  );
  const pool = createWorkerPool(worker, 1);
  t.after(() => pool.terminate());

  await runInSequence([undefined, ...pairs[0]], async (missing) => {
    const graph = createKnowledgeGraph();
    const model = createSemanticModel();
    const structure = files.filter((file) => file.path !== missing);
    const data = await processParsing(graph, structure, model.symbols, pool);
    const preExtractedParsedFiles = new Map(data.parsedFiles.map((file) => [file.filePath, file]));
    runScopeResolution({ graph, model, files, preExtractedParsedFiles }, goScopeResolver);
    const published = Array.from(graph.iterRelationshipsByType('METHOD_IMPLEMENTS'), (edge) =>
      [edge.sourceId, edge.targetId].map((id) => {
        const node = graph.getNode(id);
        assert.ok(node, `Missing method endpoint ${id}`);
        return node.properties.filePath;
      }),
    );
    assert.deepEqual(published, missing === undefined ? pairs : []);
  });
});
