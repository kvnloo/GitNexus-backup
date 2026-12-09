import assert from 'node:assert/strict';
import { describe, before, it } from 'node:test';
import { getRelationships } from '../../../../test/helpers/resolution-graph.js';
import { analyzeFixture, type PipelineResult } from '../fixture.js';

function callsFrom(result: PipelineResult, caller: string) {
  return getRelationships(result, 'CALLS').filter((edge) => edge.source === caller);
}

describe('Go test-package visibility across all resolution confidence tiers', () => {
  let result: PipelineResult;
  before(async () => {
    result = await analyzeFixture('compiler-conformance/go-external-test-visibility');
  });
  for (const caller of ['CallQualifiedFromExternalTest', 'CallBareFromInternalTest']) {
    it(`${caller} resolves without global-name fallback`, () => {
      const edges = callsFrom(result, caller);
      assert.equal(edges.length, 1);
      assert.notEqual(edges[0].rel.reason, 'global-name-fallback');
    });
  }
  for (const caller of ['UsesTestHelper', 'CallBareFromExternalTest']) {
    it(`${caller} has neither a package-sibling edge nor a heuristic edge`, () => {
      assert.deepEqual(callsFrom(result, caller), []);
    });
  }
});

describe('Go namespace visibility', () => {
  let result: PipelineResult;
  before(async () => {
    result = await analyzeFixture('compiler-conformance/go-namespace-visibility');
  });
  it('uses the import binding for an exported qualified function', () => {
    assert.deepEqual(
      callsFrom(result, 'CallUpper').map((edge) => edge.rel.reason),
      ['import-resolved'],
    );
  });
  for (const caller of [
    'CallLower',
    'AliasLower',
    'TestExtLower',
    'MakeLower',
    'ChainLower',
    'DotLower',
  ]) {
    it(`${caller} has no fallback or derived call from an inaccessible name`, () => {
      assert.deepEqual(callsFrom(result, caller), []);
    });
  }
  it('publishes access only for the exported package variable', () => {
    const reads = getRelationships(result, 'ACCESSES').filter(
      (edge) => edge.source === 'ReadUpper' || edge.source === 'ReadLower',
    );
    assert.deepEqual(
      reads.map((edge) => [edge.source, edge.target]),
      [['ReadUpper', 'Shown']],
    );
  });
});

describe('Go declared types behind an unresolved import', () => {
  let result: PipelineResult;
  before(async () => {
    result = await analyzeFixture('lang-resolution/go-qualified-declared-types');
  });
  for (const caller of ['ArchiveForeign', 'ArchiveForeignField', 'SpinGadget', 'SpinGadgetField']) {
    it(`${caller} refuses even a workspace-unique namesake`, () => {
      assert.deepEqual(callsFrom(result, caller), []);
    });
  }
});

it('carries a bound method value through a local and through a callback parameter', async () => {
  const result = await analyzeFixture('compiler-conformance/go-qualified-chain-values');
  for (const caller of ['MethodValue', 'run']) {
    const saves = callsFrom(result, caller).filter((edge) => edge.target === 'Save');
    assert.deepEqual(
      saves.map((edge) => [edge.rel.reason, edge.rel.targetId]),
      [['callable-value-flow', 'Method:models/user.go:User.Save#0']],
    );
  }
});

for (const scenario of ['independent', 'selected', 'excluded-importer', 'nearest']) {
  it(`Go module visibility and method values in the ${scenario} workspace`, async () => {
    const result = await analyzeFixture(`compiler-conformance/go-module-visibility-${scenario}`);
    const valueCalls = callsFrom(result, 'PlaceOrderValue');
    if (scenario === 'selected') {
      assert.deepEqual(
        valueCalls.map((edge) => [edge.rel.reason, edge.rel.targetId]),
        [['callable-value-flow', 'Method:billing/repository/ledger.go:Ledger.Save#0']],
      );
      return;
    }
    assert.deepEqual(getRelationships(result, 'IMPORTS'), []);
    for (const caller of ['PlaceOrder', 'PlaceOrderField', 'PlaceOrderValue']) {
      assert.deepEqual(callsFrom(result, caller), []);
    }
  });
}
