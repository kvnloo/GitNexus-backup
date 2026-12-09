import { sourceRangeKey, syntheticCapture, type SyntaxNode } from '../../utils/ast-helpers.js';
import { assertCloneable } from '../../workers/clone-safety.js';

type ConstantInitializer =
  | { kind: 'type' | 'alias'; name: string; qualifier?: string }
  | { kind: 'conversion'; range: string };

export interface GoConstantFact {
  name: string;
  initializer: ConstantInitializer;
}

export interface GoConstantCaptures {
  constants: GoConstantFact[];
}

// Scope extraction and side-channel collection are synchronous on each worker.
let latest: { file: string; facts: GoConstantCaptures } | undefined;

const constantLiterals = new Set([
  'int_literal',
  'float_literal',
  'imaginary_literal',
  'rune_literal',
  'interpreted_string_literal',
  'raw_string_literal',
]);

function constantName(node: SyntaxNode, kind: 'type' | 'alias'): ConstantInitializer | undefined {
  if (node.type === 'identifier' || node.type === 'type_identifier')
    return { kind, name: node.text };
  const qualifier = node.childForFieldName('package') ?? node.childForFieldName('operand');
  const member = node.childForFieldName('name') ?? node.childForFieldName('field');
  if (
    qualifier &&
    member &&
    (qualifier.type === 'identifier' || qualifier.type === 'package_identifier')
  ) {
    return { kind, name: member.text, qualifier: qualifier.text };
  }
  return undefined;
}

function constantInitializer(node: SyntaxNode): ConstantInitializer | undefined {
  if (node.type !== 'call_expression') return constantName(node, 'alias');
  const args = node
    .childForFieldName('arguments')
    ?.namedChildren.filter((arg) => arg.type !== 'comment');
  const argument = args?.length === 1 ? args[0] : undefined;
  if (!argument || !constantLiterals.has(argument.type)) return undefined;
  return { kind: 'conversion', range: sourceRangeKey(syntheticCapture('', node, '').range) };
}

function constSpecValues(spec: SyntaxNode, rhs: SyntaxNode) {
  const expressions = rhs.namedChildren.filter((child) => child.type !== 'comment');
  const type = spec.childForFieldName('type');
  if (!type) return expressions.map(constantInitializer);
  const annotation = constantName(type, 'type');
  return expressions.map(() => annotation);
}

function collectConstGroup(declaration: SyntaxNode, facts: GoConstantFact[]): void {
  let values: (ConstantInitializer | undefined)[] = [];
  for (const spec of declaration.namedChildren) {
    if (spec.type !== 'const_spec') continue;
    const names = spec.namedChildren.filter((child) => child.type === 'identifier');
    const rhs = spec.childForFieldName('value');
    if (rhs) values = constSpecValues(spec, rhs);
    // An empty ConstSpec repeats the preceding expression list and optional type.
    // Pair each expression with its own name, including blanks in the positional count.
    if (names.length !== values.length) continue;
    for (const [index, name] of names.entries()) {
      const initializer = values[index];
      if (initializer && name.text !== '_') facts.push({ name: name.text, initializer });
    }
  }
}

export function recordGoConstantCaptures(file: string, root: SyntaxNode): void {
  const constants: GoConstantFact[] = [];
  for (const declaration of root.namedChildren) {
    if (declaration.type === 'const_declaration') collectConstGroup(declaration, constants);
  }
  latest = constants.length ? { file, facts: { constants } } : undefined;
}

export function collectGoConstantCaptures(file: string): GoConstantCaptures | undefined {
  return assertCloneable(latest?.file === file ? latest.facts : undefined);
}
