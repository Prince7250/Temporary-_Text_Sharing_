import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = fileURLToPath(new URL('../', import.meta.url));
const compiler = resolve(projectRoot, 'node_modules/typescript/bin/tsc');
const projects = [
  ['Frontend', 'tsconfig.app.json', '-p'],
  ['Worker source', 'tsconfig.worker.json', '-p'],
  ['Worker runtime', 'tsconfig.worker-runtime.json', '-p'],
  ['Worker tests', 'tsconfig.worker-tests.json', '-p'],
  ['Browser-facing tests and source contracts', 'tsconfig.browser-tests.json', '-b'],
  ['Node DR scripts', 'tsconfig.dr.json', '-p'],
  ['Chrome extension', 'tsconfig.extension.json', '-p']
];

for (const [label, config, mode] of projects) {
  process.stdout.write(`Type-checking ${label}: ${config}\n`);
  const result = spawnSync(process.execPath, [compiler, mode, config, '--pretty', 'false'], {
    stdio: 'inherit',
    shell: false,
    cwd: projectRoot
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

process.stdout.write('All strict TypeScript projects passed.\n');
