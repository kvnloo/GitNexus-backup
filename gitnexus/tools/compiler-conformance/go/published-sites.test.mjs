import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runPipelineFromRepo } from '../../../dist/core/ingestion/pipeline.js';
import { compareGoSnapshot, extractGitNexusGoSnapshot, readGoSnapshot } from './check.mjs';
import { runGoOracle } from './go-report.mjs';

async function namespaceFixture() {
  const dir = fileURLToPath(
    new URL(
      '../../../test/fixtures/compiler-conformance/go-namespace-visibility/',
      import.meta.url,
    ),
  );
  const oracle = runGoOracle(dir);
  let observation;
  const result = await runPipelineFromRepo(dir, () => {}, {
    onScopeResolved: (value) => {
      observation = value;
    },
  });
  compareGoSnapshot(oracle, extractGitNexusGoSnapshot(result, observation));
  const maker = [...result.graph.iterRelationshipsByType('CALLS')].find(
    (edge) => edge.sourceId.endsWith(':ChainUpper') && edge.targetId.endsWith(':Maker'),
  );
  assert.ok(maker);
  return { oracle, result, observation, maker };
}

test('rejects a second published edge to a valid target at a different call site', async () => {
  const { oracle, result, observation, maker } = await namespaceFixture();
  const outer = oracle.sites.find(
    (site) => site.file === 'main/main.go' && site.description === 'Pub',
  );
  assert.ok(outer);
  // Both Maker and Pub are valid callees of ChainUpper. Only the inner call selects Maker.
  result.graph.addRelationship({
    ...maker,
    id: `rel:CALLS:${maker.sourceId}->${maker.targetId}:${outer.start}:${outer.end}`,
  });
  assert.throws(
    () => compareGoSnapshot(oracle, extractGitNexusGoSnapshot(result, observation)),
    /main\/main.go:26:20\.\.26:37/,
  );
});

test('rejects an unlocated file-level call in a compiler-rejected source file', async () => {
  const { oracle, result, observation, maker } = await namespaceFixture();
  const file = [...result.graph.iterNodes()].find(
    (node) => node.label === 'File' && node.properties.filePath === 'main/main.go',
  );
  assert.ok(file);
  // Maker is called inside ChainUpper. No package initializer calls it.
  result.graph.addRelationship({
    ...maker,
    sourceId: file.id,
    id: 'CALLS:' + file.id + '->' + maker.targetId,
  });
  assert.throws(
    () => compareGoSnapshot(oracle, extractGitNexusGoSnapshot(result, observation)),
    /Unexpected published package-level CALLS in main\/main.go/,
  );
});

test('requires a published package initializer edge when its reference binding survives', async () => {
  const dir = fileURLToPath(
    new URL(
      '../../../test/fixtures/compiler-conformance/go-promoted-field-shadow/',
      import.meta.url,
    ),
  );
  const oracle = runGoOracle(dir);
  const actual = await readGoSnapshot(dir);
  compareGoSnapshot(oracle, actual);
  actual.packageCalls = [];
  assert.throws(
    () => compareGoSnapshot(oracle, actual),
    /Missing published package-level CALLS at main\.go:18:9\.\.18:12/,
  );
});
