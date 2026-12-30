import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));

test('npm package files include every local module imported by shipped CLI files', async () => {
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  const shipped = new Set(pkg.files);
  const missing = [];
  for (const file of pkg.files) {
    if (!/\.(mjs|js)$/.test(file)) continue;
    const source = await readFile(join(root, file), 'utf8');
    const pattern = /(?:from\s+|import\s*\()\s*["'](\.\/[^"']+)["']/g;
    let match;
    while ((match = pattern.exec(source))) {
      const relative = match[1].replace(/^\.\//, '');
      if (!shipped.has(relative)) missing.push(`${file} imports ./${relative}`);
      if (!existsSync(join(root, relative))) missing.push(`${file} imports missing ./${relative}`);
    }
  }
  assert.deepEqual(missing, []);
});
