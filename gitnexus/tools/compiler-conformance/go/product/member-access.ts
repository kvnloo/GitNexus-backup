import assert from 'node:assert/strict';
import { compareCodeUnits } from '../../compare.mjs';
import { before, describe, it } from 'node:test';
import { analyzeFixture, edgeSet, type PipelineResult } from '../fixture.js';
import { getRelationships } from '../../../../test/helpers/resolution-graph.js';

describe('Write access tracking (Go)', () => {
  let result: PipelineResult;
  before(async () => {
    result = await analyzeFixture('lang-resolution/go-write-access');
  });
  it('emits ACCESSES write edges for field assignments', () => {
    const accesses = getRelationships(result, 'ACCESSES');
    const writes = accesses.filter((e) => e.rel.reason === 'write');
    assert.equal(writes.length, 2);
    const nameWrite = writes.find((e) => e.target === 'Name');
    const addressWrite = writes.find((e) => e.target === 'Address');
    assert.ok(nameWrite);
    assert.equal(nameWrite.source, 'updateUser');
    assert.ok(addressWrite);
    assert.equal(addressWrite.source, 'updateUser');
  });
});

describe('Go inc/dec write access tracking (Phase B)', () => {
  let result: PipelineResult;
  before(async () => {
    result = await analyzeFixture('lang-resolution/go-inc-dec-write-access');
  });
  it('emits ACCESSES write edge for Count++ in increment', () => {
    const accesses = getRelationships(result, 'ACCESSES');
    const writes = accesses.filter((e) => e.rel.reason === 'write');
    const countInc = writes.find((e) => e.target === 'Count' && e.source === 'increment');
    assert.notEqual(countInc, undefined);
  });

  it('emits ACCESSES write edge for Total++ in increment', () => {
    const accesses = getRelationships(result, 'ACCESSES');
    const writes = accesses.filter((e) => e.rel.reason === 'write');
    const totalInc = writes.find((e) => e.target === 'Total' && e.source === 'increment');
    assert.notEqual(totalInc, undefined);
  });

  it('emits ACCESSES write edge for Count-- in decrement', () => {
    const accesses = getRelationships(result, 'ACCESSES');
    const writes = accesses.filter((e) => e.rel.reason === 'write');
    const countDec = writes.find((e) => e.target === 'Count' && e.source === 'decrement');
    assert.notEqual(countDec, undefined);
  });
});

describe('Go pointer-receiver field chains (#2766)', () => {
  const calls = (): string[] => edgeSet(getRelationships(result, 'CALLS'));
  const accesses = (): string[] =>
    getRelationships(result, 'ACCESSES').map((e) => `${e.source} → ${e.target}:${e.targetLabel}`);
  let result: PipelineResult;
  before(async () => {
    result = await analyzeFixture('lang-resolution/go-pointer-receiver-field-chain');
  });
  it('retargets the field ACCESSES to the property, not the method', () => {
    // Unlabeled on purpose: the negative must reject `→ Work` under ANY target
    // kind, which the kind-qualified rows below cannot express.
    const accessEdges = edgeSet(getRelationships(result, 'ACCESSES'));
    assert.ok(accessEdges.includes('RunSamePackage → dep'));
    assert.ok(!accessEdges.includes('RunSamePackage → Work'));
  });

  it('emits no method-targeted ACCESSES for a value receiver either', () => {
    const accessEdges = edgeSet(getRelationships(result, 'ACCESSES'));
    assert.ok(accessEdges.includes('RunFromValueReceiver → impl'));
    assert.ok(!accessEdges.includes('RunFromValueReceiver → DoWork'));
  });

  it('emits exactly the expected ACCESSES set, target kinds included', () => {
    assert.deepEqual(accesses().sort(compareCodeUnits), [
      // #2782 review: callee position is a POSITION, not a verdict. Go
      // dispatches `c.OnEvent()` through a func-typed struct field with exactly
      // the same syntax as a method call, so the capture layer cannot decide
      // which it is — `call_expression` looks identical and the tail may be
      // declared in another package. Suppressing every callee-position read
      // deleted the only ACCESSES evidence for callback structs, hook structs
      // and hand-rolled mocks; this row is that evidence.
      'CallFuncField → OnEvent:Property',
      // A METHOD VALUE resolves to a Method just like the phantom does, and is
      // the reason the suppression cannot key on target kind alone.
      'MethodValue → DoWork:Method',
      // A plain (non-func) field read, never in callee position.
      'ReadPlainField → Label:Property',
      'RunCart → cart:Property',
      'RunConcrete → impl:Property',
      'RunFromValueReceiver → impl:Property',
      'RunInterface → thing:Property',
      'RunSamePackage → dep:Property',
    ]);
  });

  it('still emits the call through the func-typed field', () => {
    assert.ok(calls().includes('CallFuncField → OnEvent'));
  });

  it('emits CALLS but no duplicate ACCESSES for a real method call', () => {
    assert.ok(calls().includes('RealMethodCall → DoWork'));
    // Unlabeled: the duplicate must be absent under any target kind.
    assert.ok(!edgeSet(getRelationships(result, 'ACCESSES')).includes('RealMethodCall → DoWork'));
  });
});
