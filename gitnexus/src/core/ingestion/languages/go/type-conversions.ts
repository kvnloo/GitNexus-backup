import {
  createOffsetLookup,
  nameClaimsFor,
  type BindingRef,
  type ReferenceSite,
  type ScopeId,
  type SymbolDefinition,
} from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { WorkspaceResolutionIndex } from '../../scope-resolution/workspace-index.js';
import {
  bindsTypeParameter,
  isNamespaceNameShadowed,
  lookupNameClaim,
} from '../../scope-resolution/scope/walkers.js';
import { sourceRangeKey } from '../../utils/ast-helpers.js';
import { indexGoDeclarationPackages, type GoDeclarationPackages } from './declaration-packages.js';
import { goSimpleName, isExportedGoName } from './name-fallback-visibility.js';

type ModuleScopes = WorkspaceResolutionIndex['moduleScopeByFile'];
type Declaration = SymbolDefinition | null | undefined;
interface ConversionContext {
  indexes: ScopeResolutionIndexes;
  modules: ModuleScopes;
  packages: GoDeclarationPackages;
}
const integerWidth = new Map([
  ['int8', 8],
  ['uint8', 8],
  ['byte', 8],
  ['int16', 16],
  ['uint16', 16],
  ['int32', 32],
  ['uint32', 32],
  ['rune', 32],
  ['int64', 64],
  ['uint64', 64],
  // The target architecture is unknown. Every supported word size represents this range.
  ['int', 32],
  ['uint', 32],
  ['uintptr', 32],
]);

function packageDeclarations(refs: readonly BindingRef[]): SymbolDefinition[] {
  return refs
    .filter(({ origin, def }) => origin === 'local' && !def.ownerId && def.type !== 'Method')
    .map(({ def }) => def);
}

function uniqueDeclaration(
  declarations: readonly SymbolDefinition[],
): SymbolDefinition | undefined {
  const first = declarations[0];
  return first && declarations.every((def) => def.nodeId === first.nodeId) ? first : undefined;
}

function scanDeclaration(
  name: string,
  files: ReadonlySet<string>,
  modules: ModuleScopes,
): Declaration {
  const declarations: SymbolDefinition[] = [];
  for (const file of files) {
    const module = modules.get(file);
    if (!module || nameClaimsFor(module, name).some((claim) => claim.kind === 'blocked'))
      return null;
    declarations.push(...packageDeclarations(module.bindings.get(name) ?? []));
  }
  return declarations.length ? (uniqueDeclaration(declarations) ?? null) : undefined;
}

// Each package partition and linked import target set can answer the same name repeatedly.
const declarationCache = new WeakMap<
  ModuleScopes,
  WeakMap<ReadonlySet<string>, Map<string, Declaration>>
>();

function packageSelection(name: string, files: ReadonlySet<string>, modules: ModuleScopes) {
  let partitions = declarationCache.get(modules);
  if (!partitions) {
    partitions = new WeakMap();
    declarationCache.set(modules, partitions);
  }
  let names = partitions.get(files);
  if (!names) {
    names = new Map();
    partitions.set(files, names);
  }
  if (!names.has(name)) names.set(name, scanDeclaration(name, files, modules));
  return names.get(name);
}

/** An imported name must denote one package declaration across all target files. */
export function findGoPackageDeclaration(
  name: string,
  files: ReadonlySet<string>,
  modules: ModuleScopes,
): SymbolDefinition | undefined {
  return packageSelection(name, files, modules) ?? undefined;
}

function nominal(def: SymbolDefinition | undefined): SymbolDefinition | undefined {
  return def?.type === 'Class' ? def : undefined;
}

function conversionOwner(
  site: ReferenceSite,
  file: string,
  namespaces: ReadonlyMap<string, ReadonlySet<string>>,
  ctx: ConversionContext,
): Declaration {
  const qualifier = site.explicitReceiver?.name;
  if (site.callForm === 'free' && qualifier === undefined) {
    return bareConversionOwner(site, file, ctx);
  }
  if (site.callForm !== 'member' || !qualifier || !isExportedGoName(site.name)) return undefined;
  const files = namespaces.get(qualifier);
  if (!files || isNamespaceNameShadowed(qualifier, site.inScope, ctx.indexes, false, site.atRange))
    return undefined;
  // Two imports can claim the same qualifier. One type in their combined
  // exports cannot establish which package the source meant.
  if (!ctx.packages.onePackage(files)) return null;
  const member = packageSelection(site.name, files, ctx.modules);
  return member === null ? null : nominal(member);
}

function unshadowedInteger(
  name: string | undefined,
  scope: ScopeId,
  ctx: ConversionContext,
): number | undefined {
  if (!name || !integerWidth.has(name)) return undefined;
  const file = ctx.indexes.scopeTree.getScope(scope)?.filePath;
  const files = file && ctx.packages.filesFor(file);
  if (
    !files ||
    packageSelection(name, files, ctx.modules) !== undefined ||
    bindsTypeParameter(scope, name, ctx.indexes)
  )
    return undefined;
  const claim = lookupNameClaim(scope, name, ctx.indexes, { purpose: 'type' });
  return claim.status === 'absent' ? integerWidth.get(name) : undefined;
}

function representableInteger(argument: string, type: string, bits: number): boolean | undefined {
  // Decimal integers and integral decimal floats. Other constant expressions
  // need Go's constant evaluator; no receiver type is inferred from those.
  const decimal = /^([+-]?(?:0|[1-9]\d{0,19}))(?:\.0+)?$/u.exec(argument);
  if (!decimal) return undefined;
  const value = BigInt(decimal[1]);
  const unsigned = type.startsWith('u') || type === 'byte';
  return (unsigned ? BigInt.asUintN(bits, value) : BigInt.asIntN(bits, value)) === value;
}

function provesIntegerConversion(
  site: ReferenceSite,
  owner: SymbolDefinition,
  callText: string,
  ctx: ConversionContext,
): boolean {
  const declaration = ctx.modules.get(owner.filePath);
  if (!declaration || !owner.declaredType || site.arity !== 1) return false;
  const bits = unshadowedInteger(owner.declaredType, declaration.id, ctx);
  if (!bits) return false;
  const open = callText.indexOf('(');
  if (open < 0 || !callText.endsWith(')')) return false;
  const arg = callText
    .slice(open + 1, -1)
    .trim()
    .replace(/,$/u, '')
    .trimEnd();
  const literal = representableInteger(arg, owner.declaredType, bits);
  if (literal !== undefined) return literal;
  if (!/^[_\p{L}][_\p{L}\p{Nd}]*$/u.test(arg)) return false;
  const fact = lookupNameClaim(site.inScope, arg, ctx.indexes, {
    position: site.atRange,
  }).typeBinding;
  return (
    fact?.source === 'parameter-annotation' &&
    unshadowedInteger(fact.declaredSpelling ?? fact.rawName, fact.declaredAtScope, ctx) !==
      undefined
  );
}

function bareConversionOwner(
  site: ReferenceSite,
  file: string,
  ctx: ConversionContext,
): SymbolDefinition | undefined {
  const start = site.lookupScope ?? site.inScope;
  const claim = lookupNameClaim(start, site.name, ctx.indexes, {
    position: site.atRange,
    purpose: 'value',
    callee: true,
  });
  if (claim.status === 'blocked' || bindsTypeParameter(start, site.name, ctx.indexes))
    return undefined;
  const lexical = nominal(uniqueDeclaration(claim.bindings.map(({ def }) => def)));
  if (claim.status === 'resolved' && (!lexical || claim.scope?.kind !== 'Module')) return lexical;
  const files = ctx.packages.filesFor(file);
  const selected = files && packageSelection(site.name, files, ctx.modules);
  if (selected === null || (lexical && selected && lexical.nodeId !== selected.nodeId))
    return undefined;
  return nominal(selected ?? lexical);
}

/** The call capture starts at its selector operand. Join its complete receiver
 * span to the proven one-argument conversion, including multiline operands. */
function receiverRangeKey(site: ReferenceSite, receiver: string): string {
  const { startLine, startCol } = site.atRange;
  const lastBreak = receiver.lastIndexOf('\n');
  const endCol = lastBreak < 0 ? startCol + receiver.length : receiver.length - lastBreak - 1;
  const endLine = startLine + receiver.split('\n').length - 1;
  return sourceRangeKey({ startLine, startCol, endLine, endCol });
}

function convertedReceiver(
  site: ReferenceSite,
  owners: ReadonlyMap<string, SymbolDefinition | null>,
): ReferenceSite | undefined {
  const receiver = site.explicitReceiver;
  if (site.kind !== 'call' || site.callForm !== 'member' || !receiver?.name.endsWith(')'))
    return undefined;
  const owner = owners.get(receiverRangeKey(site, receiver.name));
  if (owner === undefined) return undefined;
  return {
    ...site,
    explicitReceiver: owner
      ? { ...receiver, typeId: owner.nodeId, addressable: false }
      : { ...receiver, typeId: null },
  };
}

function typeReference(
  site: ReferenceSite,
  owner: SymbolDefinition,
  file: string,
  modules: ModuleScopes,
): ReferenceSite {
  const lookupScope = owner.filePath === file ? site.lookupScope : modules.get(owner.filePath)?.id;
  return { ...site, kind: 'type-reference', ...(lookupScope && { lookupScope }) };
}

function conversionAt(
  site: ReferenceSite,
  file: string,
  namespaceFiles: ReadonlyMap<string, ReadonlySet<string>>,
  ctx: ConversionContext,
  source: { content: string },
  offset: ReturnType<typeof createOffsetLookup>,
): { reference: ReferenceSite; value: SymbolDefinition | null } | undefined {
  const owner = conversionOwner(site, file, namespaceFiles, ctx);
  if (owner === undefined) return undefined;
  if (owner === null) {
    if (!site.explicitReceiver) return undefined;
    return {
      reference: { ...site, explicitReceiver: { ...site.explicitReceiver, typeId: null } },
      value: null,
    };
  }
  const { startLine, startCol, endLine, endCol } = site.atRange;
  const expression = source.content.slice(
    offset(source, startLine, startCol),
    offset(source, endLine, endCol),
  );
  return {
    reference: typeReference(site, owner, file, ctx.modules),
    value: provesIntegerConversion(site, owner, expression, ctx) ? owner : null,
  };
}

/** Go parses T(x) as a call until the name binds to a type. Each file keeps
 * its own conversion ranges so an outer selector uses the exact converted type. */
export function createGoTypeConversionRefiner(
  indexes: ScopeResolutionIndexes,
  modules: ModuleScopes,
  fileContents: ReadonlyMap<string, string>,
) {
  const nominalNames = new Set<string>();
  for (const def of indexes.defs.byId.values()) {
    if (def.type !== 'Class' || !modules.has(def.filePath)) continue;
    const name = goSimpleName(def);
    if (name) nominalNames.add(name);
  }
  const ctx = {
    indexes,
    modules,
    packages: indexGoDeclarationPackages(indexes, modules, fileContents),
  };
  const offset = createOffsetLookup();
  return (
    sites: readonly ReferenceSite[],
    namespaceFiles: ReadonlyMap<string, ReadonlySet<string>>,
    provenConversions?: Map<string, SymbolDefinition>,
  ): ReadonlyMap<ReferenceSite, ReferenceSite> => {
    const replacements = new Map<ReferenceSite, ReferenceSite>();
    const file = sites.length ? indexes.scopeTree.getScope(sites[0].inScope)?.filePath : undefined;
    if (!file) return replacements;
    const source = { content: fileContents.get(file) ?? '' };
    const owners = new Map<string, SymbolDefinition | null>();
    for (const site of sites) {
      if (site.kind !== 'call' || !nominalNames.has(site.name)) continue;
      const conversion = conversionAt(site, file, namespaceFiles, ctx, source, offset);
      if (!conversion) continue;
      replacements.set(site, conversion.reference);
      const key = sourceRangeKey(site.atRange);
      owners.set(key, conversion.value);
      if (conversion.value) provenConversions?.set(key, conversion.value);
    }
    if (owners.size === 0) return replacements;
    for (const site of sites) {
      const refined = convertedReceiver(site, owners);
      if (refined) replacements.set(site, refined);
    }
    return replacements;
  };
}
