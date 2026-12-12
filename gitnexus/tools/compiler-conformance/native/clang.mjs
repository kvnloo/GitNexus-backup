import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, normalize } from 'node:path';
import { sourcePositions } from './positions.mjs';
import { compilerReport } from './report.mjs';

const functions = new Set(['FunctionDecl', 'CXXMethodDecl']);
const invocations = new Set(['CallExpr', 'CXXMemberCallExpr']);
const transparent = new Set(['ImplicitCastExpr', 'ParenExpr']);

function callee(node) {
  let expression = node.inner?.[0];
  while (transparent.has(expression?.kind)) expression = expression.inner?.[0];
  if (expression?.kind === 'DeclRefExpr') return expression.referencedDecl;
  if (expression?.kind === 'MemberExpr')
    return { name: expression.name, id: expression.referencedMemberDecl };
}

// Clang prints a file name only when it changes. Use its source offsets
// for header prototypes as well as definitions and count each declaration
// once even when the header occurs in several translation units.
function declaration(node, source, positions, state) {
  const position = positions.get(source);
  assert.ok(position, 'Declaration outside the project in ' + source);
  const at = source + '#' + position(node.range.begin.offset);
  const { mangledName, name } = node;
  assert.ok(mangledName, 'No linkage name for ' + name);
  const local = node.kind === 'FunctionDecl' && node.storageClass === 'static';
  const linkage = JSON.stringify([local ? source : '', mangledName]);
  const entry = { name, at };
  if (state.declarations.has(at)) assert.deepEqual(state.declarations.get(at), entry);
  state.declarations.set(at, entry);
  if (node.inner?.some((child) => child.kind === 'CompoundStmt')) {
    assert.ok(!state.definitions.has(linkage), 'Duplicate definition for ' + linkage);
    state.definitions.set(linkage, at);
  }
  return { at, linkage };
}

const supportedErrors = ['too few arguments', 'too many arguments', 'ambiguous'];

function parseDiagnostics(stderr, file, bytes) {
  const diagnostics = [];
  for (const line of stderr.split('\n')) {
    if (!line.includes('error:')) continue;
    const [source, row, col, message] = line.split(':');
    assert.equal(source, file, line);
    assert.equal(message, ' error', line);
    const reason = supportedErrors.find((text) => line.includes(text));
    assert.ok(reason, line);
    // Clang diagnostic columns are one-based byte positions.
    let offset = 0;
    for (let n = 1; n < Number(row); n++) {
      offset = bytes.indexOf(10, offset) + 1;
      assert.ok(offset, line);
    }
    diagnostics.push({ offset: offset + Number(col) - 1, reason });
  }
  return diagnostics;
}

function compilerTree(root, file, compiler, flags) {
  const result = spawnSync(
    compiler,
    [
      ...flags,
      '-fsyntax-only',
      '-Werror',
      '-fno-color-diagnostics',
      '-fno-caret-diagnostics',
      '-Xclang',
      '-ast-dump=json',
      file,
    ],
    { cwd: root, encoding: 'utf8', timeout: 60_000, maxBuffer: 16 * 1024 * 1024 },
  );
  if (result.error) throw result.error;
  const diagnostics = parseDiagnostics(result.stderr, file, readFileSync(join(root, file)));
  assert.equal(result.status, diagnostics.length ? 1 : 0, result.stderr);
  return { ast: JSON.parse(result.stdout), diagnostics };
}

function rejectedCall(node, file, names, position, diagnostics) {
  const fn = node.inner?.[0];
  const name = fn?.kind === 'UnresolvedLookupExpr' ? fn.name : callee(node)?.name;
  if (!names.has(name)) return;
  const start = node.range.begin.offset;
  const end = node.range.end.offset + node.range.end.tokLen;
  const errors = diagnostics.filter(({ offset }) => start <= offset && offset < end);
  assert.equal(errors.length, 1, 'Expected one error at ' + file + ':' + position(start));
  const error = errors[0];
  assert.ok(!error.used, 'Diagnostic shared by two calls');
  error.used = true;
  const status = error.reason === 'ambiguous' ? 'ambiguous' : 'rejected';
  return { name, file, start: position(start), end: position(end), status };
}

function collectTranslationUnit(project, file, compiler, flags, state) {
  const { ast, diagnostics } = compilerTree(project.root, file, compiler, flags);
  const position = state.positions.get(file);
  // Declaration IDs are unique only within a single invocation of Clang.
  const symbols = new Map();
  const pending = [];
  let source = file;

  function visit(node, from) {
    if (node.loc?.file) source = normalize(node.loc.file);
    if (functions.has(node.kind) && !node.isImplicit) {
      if (project.names.has(node.name))
        symbols.set(node.id, declaration(node, source, state.positions, state));
      if (node.inner?.some((child) => child.kind === 'CompoundStmt')) {
        assert.equal(source, file, 'Put fixture definitions in source files');
        from = file + '#' + position(node.range.begin.offset);
      }
    }
    if (node.kind === 'RecoveryExpr') {
      const site = rejectedCall(node, file, project.names, position, diagnostics);
      if (site) state.rejected.push(site);
    }
    if (invocations.has(node.kind)) {
      const reference = callee(node);
      if (reference && project.names.has(reference.name)) {
        const { begin, end } = node.range;
        pending.push({
          name: reference.name,
          id: reference.id,
          file,
          from,
          start: position(begin.offset),
          end: position(end.offset + end.tokLen),
        });
      }
    }
    for (const child of node.inner ?? []) visit(child, from);
  }

  visit(ast);
  for (const error of diagnostics) {
    assert.ok(
      error.used,
      'Unexpected compiler diagnostic in ' + file + ' at ' + position(error.offset),
    );
    state.diagnostics.push(error.reason);
  }
  for (const call of pending) {
    const symbol = symbols.get(call.id);
    assert.ok(symbol, 'No compiler declaration for ' + call.name);
    state.calls.push({ ...call, ...symbol });
  }
}

export function clangReport(project, compiler, flags) {
  const positions = new Map(
    project.files.map((file) => [file, sourcePositions(readFileSync(join(project.root, file)))]),
  );
  const state = {
    positions,
    definitions: new Map(),
    declarations: new Map(),
    calls: [],
    rejected: [],
    diagnostics: [],
  };
  for (const file of project.files) {
    if (file.endsWith('.c') || file.endsWith('.cpp'))
      collectTranslationUnit(project, file, compiler, flags, state);
  }
  // A C call can bind through external linkage to the definition in a
  // different translation unit. C++ names the visible overload declaration.
  const calls = state.calls.map((call) => ({
    ...call,
    id: compiler === 'clang' ? state.definitions.get(call.linkage) : call.at,
  }));
  const report = compilerReport(compiler, state.declarations, calls);
  return { ...report, sites: [...report.sites, ...state.rejected], diagnostics: state.diagnostics };
}
