import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createKnowledgeGraph } from '../../../../dist/core/graph/graph.js';
import { finalizeScopeModel } from '../../../../dist/core/ingestion/finalize-orchestrator.js';
import { namespaceTargets } from '../../../../dist/core/ingestion/languages/go/namespace-mirror.js';
import { goScopeResolver } from '../../../../dist/core/ingestion/languages/go/scope-resolver.js';
import { createSemanticModel } from '../../../../dist/core/ingestion/model/semantic-model.js';
import { processParsing } from '../../../../dist/core/ingestion/parsing-processor.js';
import { extractParsedFile } from '../../../../dist/core/ingestion/scope-extractor-bridge.js';
import { runScopeResolution } from '../../../../dist/core/ingestion/scope-resolution/pipeline/run.js';
import { createWorkerPool } from '../../../../dist/core/ingestion/workers/worker-pool.js';
import { bundledParseWorker } from '../../bundled-worker.mjs';
import { compareStringTuples } from '../../compare.mjs';
import { runGoOracle } from '../go-report.mjs';

const project = fileURLToPath(
  new URL(
    '../../../../test/fixtures/compiler-conformance/go-typed-package-constants/',
    import.meta.url,
  ),
);

test('grouped namespace imports preserve Go conversion and constant method targets', async (t) => {
  const oracle = runGoOracle(project);
  const declarations = new Map(oracle.declarations.map((def) => [def.id, def]));
  const callers = new Set([
    'Conversion',
    'ConvertedCall',
    'Direct',
    'PackageVariable',
    'Shadowed',
    'MissingReceiver',
    'WrongReceiver',
  ]);
  const expected = oracle.edges
    .filter((edge) => edge.kind === 'call' && callers.has(declarations.get(edge.from).name))
    .map(({ from, to }) => {
      const method = declarations.get(to);
      return [declarations.get(from).name, method.file, method.name];
    })
    .sort(compareStringTuples);
  assert.deepEqual(expected, [
    ['ConvertedCall', 'model/status.go', 'M'],
    ['Direct', 'model/status.go', 'M'],
    ['PackageVariable', 'model/status.go', 'M'],
    ['Shadowed', 'caller.go', 'M'],
  ]);

  const files = globSync('**/*.go', { cwd: project }).map((file) => ({
    path: file.replaceAll('\\', '/'),
    content: readFileSync(path.join(project, file), 'utf8'),
  }));
  const graph = createKnowledgeGraph();
  const model = createSemanticModel();
  const pool = createWorkerPool(bundledParseWorker, 1);
  t.after(() => pool.terminate());
  const data = await processParsing(graph, files, model.symbols, pool);
  const resolutionConfig = await goScopeResolver.loadResolutionConfig(project);
  let conversions;
  runScopeResolution(
    {
      graph,
      model,
      files,
      resolutionConfig,
      preExtractedParsedFiles: new Map(data.parsedFiles.map((file) => [file.filePath, file])),
      onResolved({ parsedFiles, indexes }) {
        const caller = parsedFiles.find((file) => file.filePath === 'caller.go');
        const group = indexes.imports
          .statementsAt(caller.moduleScope)
          .find((edge) => edge.localName === 'pkg' && edge.groupsFiles);
        assert.ok(group);
        assert.ok(indexes.imports.groupTargets(group).includes('model/status.go'));
        conversions = caller.referenceSites
          .filter(
            (site) =>
              site.name === 'T' && site.explicitReceiver?.name === 'pkg' && site.arity === 1,
          )
          .map((site) => site.kind);
      },
    },
    { ...goScopeResolver, groupsImportTargetKinds: ['namespace'] },
  );
  const actual = Array.from(graph.iterRelationshipsByType('CALLS'), (edge) => {
    const source = graph.getNode(edge.sourceId).properties;
    const target = graph.getNode(edge.targetId).properties;
    return [source.name, target.filePath, target.name];
  })
    .filter(([caller]) => callers.has(caller))
    .sort(compareStringTuples);
  assert.deepEqual(
    { conversions, calls: actual },
    { conversions: ['type-reference', 'type-reference'], calls: expected },
  );
});

test('a partial import index has no namespace targets for a file it did not finalize', () => {
  const [present, omitted] = ['model/other.go', 'model/status.go'].map((file) =>
    extractParsedFile(
      goScopeResolver.languageProvider,
      readFileSync(path.join(project, file), 'utf8'),
      file,
    ),
  );
  const oracle = runGoOracle(project);
  assert.deepEqual(
    oracle.diagnostics.filter((item) => item.file.startsWith('model/')),
    [],
  );
  const indexes = finalizeScopeModel([present]);
  assert.deepEqual(indexes.imports.statementsAt(present.moduleScope), []);
  assert.equal(indexes.imports.statementsAt(omitted.moduleScope), undefined);
  const module = omitted.scopes.find((scope) => scope.id === omitted.moduleScope);
  assert.deepEqual([...namespaceTargets(module, indexes)], []);
});
