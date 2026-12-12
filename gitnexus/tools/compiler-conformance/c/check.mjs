import { execFileSync } from 'node:child_process';
import { clangReport } from '../native/clang.mjs';
import { checkProjects, readProjects } from '../native/projects.mjs';

console.log(execFileSync('clang', ['--version'], { encoding: 'utf8' }).split('\n')[0]);
const projects = readProjects(new URL('./fixtures.json', import.meta.url), ['.c', '.h']);
await checkProjects(projects, (project) => clangReport(project, 'clang', ['-std=c17']));
