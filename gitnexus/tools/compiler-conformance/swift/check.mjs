import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sourcePositions } from '../native/positions.mjs';
import { checkProjects, readProjects } from '../native/projects.mjs';
import { compilerReport } from '../native/report.mjs';

function parseTree(root, files, file, flags) {
  // -primary-file typechecks against all the other sources and only reports
  // the selected file. Byte offsets are relative to that file.
  const output = execFileSync(
    'swiftc',
    [
      '-frontend',
      '-typecheck',
      '-dump-ast',
      '-dump-ast-format',
      'json',
      ...flags,
      '-primary-file',
      file,
      ...files.filter((other) => other !== file),
    ],
    { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
  );
  const tree = JSON.parse(output);
  assert.equal(tree._kind, 'source_file');
  assert.equal(tree.filename, file);
  return tree;
}

// Compile only the explicitly listed source modules in dependency order.
// The package manifest is input to the analyzer and is never executed.
function* sourceTrees({ root, files, modules }) {
  const temp = mkdtempSync(join(tmpdir(), 'gitnexus-swift-'));
  try {
    const seen = [];
    for (const name of modules ?? ['Fixture']) {
      assert.match(name, /^[A-Za-z][A-Za-z0-9_]*$/);
      const sources = modules
        ? files.filter((file) => file.startsWith('Sources/' + name + '/'))
        : files;
      assert.ok(sources.length, 'No sources for ' + name);
      const flags = [
        '-warnings-as-errors',
        '-module-name',
        name,
        '-package-name',
        'Fixture',
        '-I',
        temp,
      ];
      if (modules) {
        execFileSync(
          'swiftc',
          [
            ...flags,
            '-emit-module',
            '-emit-module-path',
            join(temp, name + '.swiftmodule'),
            ...sources,
          ],
          { cwd: root },
        );
      }
      for (const file of sources) {
        seen.push(file);
        yield { file, tree: parseTree(root, sources, file, flags) };
      }
    }
    if (modules) seen.push('Package.swift');
    assert.deepEqual(seen.sort(), files, 'Every source must belong to exactly one module');
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

// The front end starts at 'func'. A Swift declaration in the graph
// includes its explicit access modifier. Align the two source anchors.
function declarationStart(bytes, node) {
  const offset = node.range.start;
  const modifier = node.access + ' ';
  const before = offset - modifier.length;
  return before >= 0 && bytes.toString('utf8', before, offset) === modifier ? before : offset;
}

function swiftReport(project) {
  const definitions = new Map();
  const calls = [];
  for (const { file, tree } of sourceTrees(project)) {
    const bytes = readFileSync(join(project.root, file));
    const position = sourcePositions(bytes);
    function visit(node, from) {
      if (node === null || typeof node !== 'object') return;
      if (node._kind === 'func_decl' && !node.implicit) {
        const name = node.name.base_name.name;
        from = file + '#' + position(declarationStart(bytes, node));
        if (project.names.has(name)) {
          assert.ok(
            node.usr && !definitions.has(node.usr),
            'Missing or duplicate Swift USR for ' + name,
          );
          definitions.set(node.usr, { name, at: from });
        }
      }
      if (node._kind === 'call_expr') {
        const fn = node.fn?._kind === 'dot_syntax_call_expr' ? node.fn.fn : node.fn;
        const name = fn?.decl?.base_name;
        if (project.names.has(name)) {
          // Swift's end offset is the start of the closing token. These
          // fixtures use parenthesized calls, never trailing closures.
          assert.equal(bytes[node.range.end], 41, 'Expected a closing parenthesis');
          calls.push({
            name,
            file,
            from,
            id: fn.decl.decl_usr,
            start: position(node.range.start),
            end: position(node.range.end + 1),
          });
        }
      }
      for (const child of Object.values(node)) visit(child, from);
    }
    visit(tree);
  }
  return compilerReport('swiftc', definitions, calls);
}

console.log(execFileSync('swiftc', ['--version'], { encoding: 'utf8' }).trim());
await checkProjects(
  readProjects(new URL('./fixtures.json', import.meta.url), ['.swift']),
  swiftReport,
);
