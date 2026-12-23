import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export async function compactEncoders(directory: string): Promise<void> {
  const files = new Set(await readdir(directory));
  for (const file of files) {
    if (!/^[a-z0-9_]+\.json$/i.test(file)) continue;
    const name = file.slice(0, -5);
    if (!files.has(name + '.js') || !files.has(name + '.cjs')) continue;
    const json = await readFile(join(directory, file), 'utf8');
    const esm = join(directory, name + '.js');
    const cjs = join(directory, name + '.cjs');
    if (await readFile(esm, 'utf8') !== 'export default ' + json + ';') continue;
    if (await readFile(cjs, 'utf8') !== 'module.exports = ' + json + ';') continue;
    await writeFile(esm, `import data from './${file}' with { type: 'json' };\nexport default structuredClone(data);\n`);
    await writeFile(cjs, `const data = require('./${file}');\nmodule.exports = structuredClone(data.default ?? data);\n`);
  }
}
