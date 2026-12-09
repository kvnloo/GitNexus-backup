import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { compareStringTuples } from '../../compare.mjs';
import { runPipelineFromRepo } from '../../../../dist/core/ingestion/pipeline.js';

async function accesses(fixture) {
  const dir = fileURLToPath(
    new URL('../../../../test/fixtures/compiler-conformance/' + fixture, import.meta.url),
  );
  const { graph } = await runPipelineFromRepo(dir, () => {}, { skipGraphPhases: true });
  return [...graph.iterRelationshipsByType('ACCESSES')]
    .map((edge) => [edge.sourceId, edge.targetId, edge.reason])
    .sort(compareStringTuples);
}

test('reads the field declared at the nearest accessible embedding depth', async () => {
  assert.deepEqual(await accesses('go-selector-promotion'), [
    ['Function:main.go:byPointer', 'Property:foreign/base.go:Base.Entry', 'read'],
    ['Function:main.go:byValue', 'Property:foreign/base.go:Base.Entry', 'read'],
    ['Function:main.go:direct', 'Property:main.go:Shadow.Entry', 'read'],
    ['Function:main.go:genericField', 'Property:foreign/base.go:Generic.Entry', 'read'],
    ['Function:main.go:inherited', 'Property:main.go:Shadow.Entry', 'read'],
  ]);
});

test('rejects ambiguous and inaccessible member reads', async () => {
  const members = (await accesses('go-selector-rejections')).filter(([caller]) =>
    /:(ambiguousField|ambiguousMethod|hiddenField|hiddenMethod|copyAmbiguous|copyHidden)$/.test(
      caller,
    ),
  );
  assert.deepEqual(members, []);
});

test('private fields are visible to same-package tests only', async () => {
  const reads = (await accesses('go-selector-rejections')).filter(([caller]) =>
    caller.includes('_test.go:'),
  );
  assert.deepEqual(reads, [
    ['Function:lib/internal_test.go:internalField', 'Property:lib/lib.go:Foreign.secret', 'read'],
  ]);
});
