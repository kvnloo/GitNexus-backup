import type { Capture, NameClaim } from 'gitnexus-shared';
import { nodeToCapture, syntheticCapture, type SyntaxNode } from '../../utils/ast-helpers.js';

function localTypeSpecs(statement: SyntaxNode): readonly SyntaxNode[] {
  let declaration: SyntaxNode | null = statement;
  while (declaration?.type === 'labeled_statement') declaration = declaration.lastNamedChild;
  return declaration?.type === 'type_declaration' ? declaration.namedChildren : [];
}

function scopeNameClaims(scope: SyntaxNode, claims: readonly NameClaim[]): Capture | undefined {
  return claims.length
    ? syntheticCapture('@scope.name-claims', scope, JSON.stringify(claims))
    : undefined;
}

/** Package aliases own their spelling throughout the package, including
 * predeclared names such as int. An alias introduces no new method owner. */
function goPackageTypeAliasClaims(scope: SyntaxNode): Capture | undefined {
  const claims: NameClaim[] = [];
  for (const statement of scope.namedChildren) {
    if (statement.type !== 'type_declaration') continue;
    for (const spec of statement.namedChildren) {
      if (spec.type !== 'type_alias') continue;
      const name = spec.childForFieldName('name');
      if (!name) continue;
      const { text, range } = nodeToCapture('@scope.name-claims', name);
      claims.push({ name: text, kind: 'blocked', range, hoisted: true });
    }
  }
  return scopeNameClaims(scope, claims);
}

function localTypeName(spec: SyntaxNode): SyntaxNode | null {
  if (spec.type !== 'type_alias') {
    const base = spec.childForFieldName('type')?.type;
    if (spec.type !== 'type_spec' || (base !== 'type_identifier' && base !== 'qualified_type')) {
      return null;
    }
  }
  return spec.childForFieldName('name');
}

/** Both local definitions and aliases claim their spelling from the identifier on.
 * Neither lets a package namesake supply the receiver's method set. */
function localGoTypeNameClaims(scope: SyntaxNode): Capture | undefined {
  const statements = scope.namedChildren.find((child) => child.type === 'statement_list');
  if (!statements) return undefined;
  const claims: NameClaim[] = [];
  for (const statement of statements.namedChildren) {
    for (const spec of localTypeSpecs(statement)) {
      const name = localTypeName(spec);
      if (!name) continue;
      const { text, range } = nodeToCapture('@scope.name-claims', name);
      const { startLine, startCol } = range;
      claims.push({
        name: text,
        kind: 'blocked',
        range,
        availableFrom: { startLine, startCol },
        inactive: 'outer',
      });
    }
  }
  return scopeNameClaims(scope, claims);
}

export function addGoTypeNameClaims(grouped: Record<string, Capture>, scope?: SyntaxNode): void {
  if (!scope) return;
  const claims =
    scope.type === 'source_file' ? goPackageTypeAliasClaims(scope) : localGoTypeNameClaims(scope);
  if (claims) grouped[claims.name] = claims;
}
