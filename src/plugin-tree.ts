import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { hosts, plugins } from './host-protocol.ts';

/** Compare the actual Git commit with the independent build. Never run code from that commit. */
export function checkPluginTree(repository: string, build: string) {
  const cwd = realpathSync.native(repository);
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/iu.test(name)));
  const git = (...args: string[]) => execFileSync('git', ['--no-replace-objects', ...args], { cwd, encoding: 'utf8',
    env: { ...env, GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' }, timeout: 10000, maxBuffer: 8 * 1024 * 1024 });
  if (realpathSync.native(git('rev-parse', '--show-toplevel').trim()) !== cwd) throw Error('Expected Git repository root');
  const commit = git('rev-parse', '--verify', 'HEAD^{commit}').trim();
  const algorithm = git('rev-parse', '--show-object-format').trim();
  const tree = new Map<string, string>();
  for (const entry of git('ls-tree', '-rz', commit, '--', 'plugins', '.claude-plugin/marketplace.json', '.agents/plugins/marketplace.json').split('\0').filter(Boolean)) {
    const [meta, file] = entry.split('\t');
    if (!meta || !file || !/^100(?:644|755) blob [0-9a-f]+$/u.test(meta)) throw Error('Unexpected Git object');
    tree.set(file, meta.split(' ')[2]!);
  }
  const names = plugins.map(name => `craft-${name}`);
  for (const file of ['.claude-plugin/marketplace.json', '.agents/plugins/marketplace.json']) {
    if (!tree.has(file)) throw Error(`Missing committed catalog ${file}`);
    const catalog = JSON.parse(git('show', `${commit}:${file}`));
    for (const name of names) {
      const rows = catalog.plugins.filter((item: {name: string}) => item.name === name);
      const source = rows[0]?.source;
      const location = file.startsWith('.agents/') ? source?.source === 'local' && source.path : source;
      if (rows.length !== 1 || location !== `./plugins/${name}`) throw Error(`Incorrect Git source for ${name}`);
    }
    tree.delete(file);
  }
  let files = 0;
  for (const name of names) {
    const root = path.join(build, name);
    if (!lstatSync(root).isDirectory()) throw Error(`Unexpected build path ${name}`);
    // Recursive readdir can descend through a directory link before we check its type.
    const entries = readdirSync(root, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) {
        const nested = path.join(entry.parentPath, entry.name);
        for (const child of readdirSync(nested, { withFileTypes: true })) entries.push(child);
        continue;
      }
      if (!entry.isFile()) throw Error('Unexpected build link');
      const full = path.join(entry.parentPath, entry.name);
      const file = 'plugins/' + path.relative(build, full).split(path.sep).join('/');
      const content = readFileSync(full);
      const oid = createHash(algorithm).update(`blob ${content.length}\0`).update(content).digest('hex');
      if (tree.get(file) !== oid) throw Error(`Missing or different committed payload ${file}`);
      tree.delete(file);
      files++;
    }
    for (const host of hosts) {
      const manifest = JSON.parse(readFileSync(path.join(root, `.${host}-plugin`, 'plugin.json'), 'utf8'));
      if (manifest.name !== name) throw Error(`Unexpected plugin identity ${name}`);
    }
  }
  if (tree.size) throw Error('Unexpected committed plugin resources');
  return { commit, files, plugins: names.length, catalogs: 2, installed: false, published: false };
}
