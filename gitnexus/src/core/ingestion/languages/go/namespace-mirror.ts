import { importEdgeFiles, type ParsedFile, type Scope, type TypeRef } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { WorkspaceResolutionIndex } from '../../scope-resolution/workspace-index.js';
import { followChainPostFinalize } from '../../scope-resolution/passes/imported-return-types.js';
import { isNamespaceNameShadowed } from '../../scope-resolution/scope/walkers.js';
import { followedStep } from '../../utils/type-ref-chain.js';
import { isExportedGoName } from './name-fallback-visibility.js';
import { recordGoFieldScopes } from './selector.js';

function namespaceTargets(
  module: Scope,
  indexes: ScopeResolutionIndexes,
): Map<string, Set<string>> {
  const targets = new Map<string, Set<string>>();
  for (const edge of indexes.imports.edgesAt(module.id) ?? []) {
    if (edge.kind !== 'namespace') continue;
    const files = targets.get(edge.localName) ?? new Set<string>();
    for (const file of importEdgeFiles(edge, indexes.imports)) files.add(file);
    targets.set(edge.localName, files);
  }
  return targets;
}

function packageVariableType(
  member: string,
  files: ReadonlySet<string>,
  modules: WorkspaceResolutionIndex['moduleScopeByFile'],
): TypeRef | undefined {
  let selected: TypeRef | undefined;
  for (const file of files) {
    const module = modules.get(file);
    const local = module?.bindings.get(member);
    if (!local?.some((binding) => binding.origin === 'local' && binding.def.type === 'Variable'))
      continue;
    const variable = module?.typeBindings.get(member);
    if (selected !== undefined || variable === undefined) return undefined;
    selected = variable;
  }
  return selected;
}

/** Resolve a value selector at the declaration of its alias, before another
 * package's bare type names or the receiver's use site can change its meaning. */
function bindPackageVariableAliases(
  scope: Scope,
  targets: ReadonlyMap<string, ReadonlySet<string>>,
  modules: WorkspaceResolutionIndex['moduleScopeByFile'],
  indexes: ScopeResolutionIndexes,
): void {
  for (const [name, ref] of scope.typeBindings) {
    if (ref.source !== 'assignment-inferred' || !ref.rawName.includes('.')) continue;
    const [qualifier, member, suffix] = ref.rawName.split('.');
    if (!qualifier || !member || suffix !== undefined || !isExportedGoName(member)) continue;
    const files = targets.get(qualifier);
    if (!files || isNamespaceNameShadowed(qualifier, scope.id, indexes, false, ref.lookupPosition))
      continue;
    const variable = packageVariableType(member, files, modules);
    const bindings = scope.typeBindings as Map<string, TypeRef>;
    if (variable !== undefined) {
      bindings.set(name, followedStep(ref, variable));
    } else {
      // A function value has no methods, and a bare type is not an expression.
      // Neither can give the alias the type of a constructed or returned value.
      bindings.delete(name);
    }
  }
}

function mirrorImportedBindings(
  importer: Scope,
  source: Scope | undefined,
  indexes: ScopeResolutionIndexes,
): void {
  if (!source) return;
  for (const [name, ref] of source.typeBindings) {
    if (!/^[A-Z]/.test(name) || importer.typeBindings.has(name)) continue;
    const terminal = followChainPostFinalize(ref, source.id, indexes);
    (importer.typeBindings as Map<string, TypeRef>).set(name, terminal);
  }
}

/**
 * Mirror exported typeBindings from namespace-import target modules
 * into the importer's module scope.
 *
 * Go uses namespace imports (`import "pkg"`) where the target package's
 * exported symbols are visible as `pkg.Func`. For cross-package return-type
 * resolution to work, the importer needs the target package's exported
 * typeBindings (e.g. `NewUser → User`) mirrored into its own module scope.
 *
 * Exported-symbol filter: Go uses uppercase first letter for exported names.
 */
export function mirrorGoNamespaceTypeBindings(
  parsedFiles: readonly ParsedFile[],
  indexes: ScopeResolutionIndexes,
  workspaceIndex: WorkspaceResolutionIndex,
): void {
  recordGoFieldScopes(indexes, workspaceIndex);
  const moduleScopeByFile = workspaceIndex.moduleScopeByFile;

  for (const parsed of parsedFiles) {
    const importerModule = moduleScopeByFile.get(parsed.filePath);
    if (importerModule === undefined) continue;

    const nsTargets = namespaceTargets(importerModule, indexes);
    for (const scope of parsed.scopes) {
      bindPackageVariableAliases(scope, nsTargets, moduleScopeByFile, indexes);
    }

    for (const targetFiles of nsTargets.values()) {
      for (const targetFile of targetFiles) {
        mirrorImportedBindings(importerModule, moduleScopeByFile.get(targetFile), indexes);
      }
    }
  }
}
