import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

export function check(resolve) {
  const require = createRequire(join(process.cwd(), 'index.mjs'));
  const checks = {};
  for (const mode of ['import', 'require']) {
    for (const sub of ['', '/audit', '/dist/internal.cjs', '/package.json', '/internal']) {
      const id = `ledger${sub}`;
      const expected = sub === '' || sub === '/audit';
      try {
        const target = mode === 'import' ? fileURLToPath(resolve(id)) : require.resolve(id);
        const file = (sub ? 'audit' : 'index') + (mode === 'import' ? '.mjs' : '.cjs');
        checks[`${mode}:${id}`] = expected && target === join(process.cwd(), 'node_modules/ledger/dist', file);
      } catch (error) {
        checks[`${mode}:${id}`] = !expected && error.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED';
      }
    }
  }
  return checks;
}
