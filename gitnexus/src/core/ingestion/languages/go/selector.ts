import type { ReferenceSite, SymbolDefinition, TypeRef } from 'gitnexus-shared';
import type { SemanticModel } from '../../model/semantic-model.js';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type {
  ReceiverMemberResolution,
  ScopeResolver,
} from '../../scope-resolution/contract/scope-resolver.js';
import type { WorkspaceResolutionIndex } from '../../scope-resolution/workspace-index.js';
import { buildMro, defaultLinearize } from '../../scope-resolution/passes/mro.js';
import {
  findClassBindingInScope,
  findReceiverTypeBinding,
} from '../../scope-resolution/scope/walkers.js';
import { decodeReceiverChain } from '../../utils/receiver-chain-codec.js';
import { goValueMethodSetContains } from './interface-impls.js';
import { goMapValueType, goQualifiedTypeLookupSpelling } from './interpret.js';
import { isExportedGoName } from './name-fallback-visibility.js';
import { sameGoPackage } from './package-siblings.js';

const directBases = new WeakMap<SymbolDefinition, readonly string[]>();
const fieldScopes = new WeakMap<
  ScopeResolutionIndexes,
  WorkspaceResolutionIndex['classScopeByDefId']
>();

export function recordGoFieldScopes(
  scopes: ScopeResolutionIndexes,
  index: WorkspaceResolutionIndex,
): void {
  fieldScopes.set(scopes, index.classScopeByDefId);
}

/** Preserve direct embedding paths as well as the flattened dispatch order.
 * Selectors at equal depth conflict, including paths to the same declaration. */
export const buildGoMro: ScopeResolver['buildMro'] = (graph, files, lookup) => {
  const bases = new Map<string, readonly string[]>();
  const order = buildMro(graph, files, lookup, (id, parents, all) => {
    if (parents.length > 0) bases.set(id, parents);
    return defaultLinearize(id, parents, all);
  });
  for (const file of files) {
    for (const def of file.localDefs) {
      const parents = bases.get(def.nodeId);
      if (parents) directBases.set(def, parents);
      else directBases.delete(def);
    }
  }
  return order;
};

type Level = ReadonlyMap<SymbolDefinition, number>;

function nextEmbeddingLevel(
  level: Level,
  seen: Set<string>,
  scopes: ScopeResolutionIndexes,
): Level {
  const next = new Map<SymbolDefinition, number>();
  for (const def of level.keys()) seen.add(def.nodeId);
  for (const [def, paths] of level) {
    for (const id of directBases.get(def) ?? []) {
      if (seen.has(id)) continue;
      const base = scopes.defs.get(id);
      if (base) next.set(base, Math.min(2, (next.get(base) ?? 0) + paths));
    }
  }
  return next;
}

interface Selection {
  readonly definition: SymbolDefinition;
  readonly paths: number;
}

function membersAtLevel(level: Level, name: string, model: SemanticModel): Selection[] {
  const members: Selection[] = [];
  for (const [owner, paths] of level) {
    const methods = model.methods.lookupAllByOwner(owner.nodeId, name);
    const fields = model.fields.lookupAllByOwner(owner.nodeId, name);
    for (const definition of [...methods, ...fields]) members.push({ definition, paths });
  }
  return members;
}

function nearestMembers(
  owner: SymbolDefinition,
  name: string,
  scopes: ScopeResolutionIndexes,
  model: SemanticModel,
): Selection[] {
  let level: Level = new Map([[owner, 1]]);
  const seen = new Set<string>();
  while (level.size > 0) {
    const matches = membersAtLevel(level, name, model);
    if (matches.length > 0) return matches;
    level = nextEmbeddingLevel(level, seen, scopes);
  }
  return [];
}

function selectionRejection(
  matches: Selection[],
  name: string,
  file: string,
  scopes: ScopeResolutionIndexes,
): ReceiverMemberResolution | undefined {
  const selected = matches[0];
  if (!selected) return undefined;
  const candidateIds = matches.map(({ definition }) => definition.nodeId);
  if (matches.length > 1 || selected.paths > 1) {
    return {
      kind: 'inapplicable',
      candidateIds,
      detail: 'ambiguous selector at the same embedding depth',
    };
  }
  if (!isExportedGoName(name) && !sameGoPackage(file, selected.definition.filePath, scopes)) {
    return {
      kind: 'inapplicable',
      candidateIds,
      detail: 'unexported selector from another package',
    };
  }
  return undefined;
}

function ownerOf(binding: TypeRef, scopes: ScopeResolutionIndexes): SymbolDefinition | undefined {
  const qualified = goQualifiedTypeLookupSpelling(binding, scopes);
  const scope = typeof qualified === 'object' ? qualified.scope : binding.declaredAtScope;
  const spelling =
    typeof qualified === 'object' ? qualified.spelling : (qualified ?? binding.rawName);
  return findClassBindingInScope(
    scope,
    spelling,
    scopes,
    (name) => (name.startsWith('*') ? name.slice(1).trim() : undefined),
    { purpose: 'type', position: binding.lookupPosition },
  );
}

function fieldPath(site: ReferenceSite, scopes: ScopeResolutionIndexes) {
  const chain = decodeReceiverChain(site.receiverChain);
  if (chain?.truncated) return undefined;
  if (chain) {
    const fields: string[] = [];
    for (const step of chain.steps) {
      if (step.kind !== 'field') break;
      fields.push(step.name);
    }
    return { base: chain.baseReceiverName, fields, scope: site.inScope, position: site.atRange };
  }
  const name = site.explicitReceiver?.name;
  if (!name) return undefined;
  const alias = findReceiverTypeBinding(site.inScope, name, scopes, { position: site.atRange });
  if (alias?.source !== 'assignment-inferred' || !alias.rawName.includes('.')) return undefined;
  const [base, ...fields] = alias.rawName.split('.');
  return { base, fields, scope: alias.declaredAtScope, position: alias.lookupPosition };
}

/** A receiver folded through an ambiguous or inaccessible field has no method
 * set. Check the original path even when a short variable holds its result. */
function rejectedFieldReceiver(
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
  model: SemanticModel,
  file: string,
): ReceiverMemberResolution | undefined {
  const path = fieldPath(site, scopes);
  if (!path?.base || !path.fields.length) return undefined;
  let ref = findReceiverTypeBinding(path.scope, path.base, scopes, { position: path.position });
  for (const name of path.fields) {
    const owner = ref && ownerOf(ref, scopes);
    if (!owner) break;
    const matches = nearestMembers(owner, name, scopes, model);
    const invalid = selectionRejection(matches, name, file, scopes);
    if (invalid) return invalid;
    const selected = matches[0]?.definition;
    if (!selected?.ownerId) break;
    if (selected.type === 'Method') {
      return {
        kind: 'inapplicable',
        candidateIds: [selected.nodeId],
        detail: 'method value has no methods',
      };
    }
    ref = fieldScopes.get(scopes)?.get(selected.ownerId)?.typeBindings.get(name);
  }
  return undefined;
}

function mapElementLacksAddress(site: ReferenceSite, scopes: ScopeResolutionIndexes): boolean {
  const chain = decodeReceiverChain(site.receiverChain);
  if (chain?.steps.length !== 1 || chain.truncated || chain.steps[0]?.kind !== 'index') {
    return false;
  }
  const ref = findReceiverTypeBinding(site.inScope, chain.baseReceiverName, scopes, {
    position: site.atRange,
  });
  const element = ref && goMapValueType(ref.declaredSpelling ?? ref.rawName);
  return element !== undefined && !element.startsWith('*');
}

/** A terminal negative answer stops the ordinary flattened-MRO fallback.
 * Positive selection still uses the shared method/field emitter and arity checks. */
export const resolveGoMember: NonNullable<ScopeResolver['resolveReceiverMember']> = (
  owner,
  name,
  site,
  scopes,
  model,
) => {
  const file = scopes.scopeTree.getScope(site.inScope)?.filePath;
  if (!file) return undefined;
  const rejected = rejectedFieldReceiver(site, scopes, model, file);
  if (rejected) return rejected;
  const matches = nearestMembers(owner, name, scopes, model);
  const invalid = selectionRejection(matches, name, file, scopes);
  if (invalid) return invalid;
  const def = matches[0]?.definition;
  if (
    def &&
    'goReceiverKind' in def &&
    def.goReceiverKind === 'pointer' &&
    (site.explicitReceiver?.addressable === false || mapElementLacksAddress(site, scopes)) &&
    (def.ownerId === owner.nodeId || goValueMethodSetContains(scopes, owner, def) === false)
  ) {
    return {
      kind: 'inapplicable',
      candidateIds: [def.nodeId],
      detail:
        site.explicitReceiver?.addressable === false
          ? 'receiver is not addressable'
          : 'map element is not addressable',
    };
  }
  return undefined;
};
