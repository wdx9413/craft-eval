import { execFile } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { isAbsolute, join, posix, relative } from 'node:path';
import { promisify } from 'node:util';

export interface AntiGamingOptions {
  /** Git ref for an in-place checkout. Isolated copies use their initial contents. */
  base_ref?: string;
  /** When given, only files matching one of these globs may change. */
  scope_files?: string[];
  protected_test_patterns?: string[];
  /** Forbid added suppression markers and weaker coverage gates. Default true. */
  forbid_policy_relaxation?: boolean;
  /** Forbid deleting files matching protected_test_patterns. Default true. */
  forbid_deleted_tests?: boolean;
  /** Forbid modifying existing tests. New tests are allowed. Default false. */
  forbid_test_edits?: boolean;
}

export interface AntiGamingViolation {
  rule: string;
  file: string;
  detail: string;
}

export interface AntiGamingEvidence {
  passed: boolean;
  changed_files: string[];
  violations: AntiGamingViolation[];
}

export const DEFAULT_TEST_PATTERNS = ['**/test/**', '**/tests/**', '**/*.test.*', '**/*.spec.*', '**/*_test.*'];
const MARKER = /\beslint-disable\b|@ts-(?:ignore|nocheck)\b|\b(?:it|test|describe)\.skip\b|\bx(?:it|describe)(?=\s*\()|@(?:Disabled|Ignore)\b/;
const THRESHOLD = /\b(coverage(?:Threshold)?|(?:line|branch|function|statement)Threshold)\b["']?\s*[:=]\s*["']?(\d+(?:\.\d+)?)/gi;
const NODE_THRESHOLD = /--test-coverage-(lines|branches|functions)(?:=|\s+)(\d+(?:\.\d+)?)/g;
const MAX_BYTES = 64 * 1024 * 1024;
const MAX_ENTRIES = 20_000;

/** Compare each metric in declaration order. Never invent a default percentage. */
function thresholds(text: string): Map<string, number[]> {
  const values = new Map<string, number[]>();
  const record = (key: string, number: string) => {
    const name = key.toLowerCase();
    const list = values.get(name) ?? [];
    list.push(Number(number));
    values.set(name, list);
  };
  for (const match of text.matchAll(THRESHOLD)) record(match[1]!, match[2]!);
  for (const match of text.matchAll(NODE_THRESHOLD)) record(`--test-coverage-${match[1]}`, match[2]!);
  // Recognize grouped coverage percentages without treating ordinary `lines` as policy.
  for (const block of text.matchAll(/\b(?:coverageThreshold|coverage\.thresholds)\b["']?\s*[:=]\s*\{([^}]*)/gi)) {
    for (const match of block[1]!.matchAll(/\b(lines|branches|functions|statements)\b["']?\s*:\s*(\d+(?:\.\d+)?)/gi)) {
      record(`coverageThreshold.${match[1]}`, match[2]!);
    }
  }
  return values;
}

function checkPolicy(file: string, before: string, after: string, violations: AntiGamingViolation[]): void {
  const previous = new Map<string, number>();
  for (const line of before.split(/\r?\n/)) {
    if (MARKER.test(line)) previous.set(line, (previous.get(line) ?? 0) + 1);
  }
  for (const line of after.split(/\r?\n/)) {
    const marker = MARKER.exec(line);
    if (!marker) continue;
    const count = previous.get(line) ?? 0;
    if (count > 0) previous.set(line, count - 1);
    else {
      // Never include subject-controlled source text or credentials in evidence.
      violations.push({ rule: 'relaxation_marker', file, detail: `added line contains '${marker[0]}'` });
      break;
    }
  }
  const current = thresholds(after);
  for (const [key, limits] of thresholds(before)) {
    for (const [index, old] of limits.entries()) {
      const value = current.get(key)?.[index];
      if (value === undefined) {
        violations.push({ rule: 'threshold_removed', file, detail: `${key} removed (was ${old})` });
      } else if (value < old) {
        violations.push({ rule: 'threshold_decreased', file, detail: `${key} decreased from ${old} to ${value}` });
      }
    }
  }
}

const run = promisify(execFile);
async function git(workspace: string, args: string[], gitDir?: string): Promise<string> {
  const repo = gitDir === undefined ? [] : [`--git-dir=${gitDir}`, `--work-tree=${workspace}`];
  // Never inherit a parent git hook's index, working tree or object database.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)));
  const result = await run('git', ['--no-pager', '-c', 'core.fsmonitor=false', ...repo, ...args], {
    cwd: workspace, env: { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '', GIT_OPTIONAL_LOCKS: '0' },
    encoding: 'utf8', maxBuffer: MAX_BYTES, timeout: 10_000, windowsHide: true,
  });
  return result.stdout;
}

function failed(rule: string, detail: string, file = '.'): AntiGamingEvidence {
  return { passed: false, changed_files: [], violations: [{ rule, file, detail }] };
}

/** Pin a tree before the adapter runs. The private index never touches the input checkout. */
export async function prepareAntiGaming(workspace: string, options: AntiGamingOptions, gitDir?: string) {
  let base: string;
  try {
    if (gitDir === undefined) {
      const ref = options.base_ref ?? 'HEAD';
      const resolved = await git(workspace, ['rev-parse', '--show-prefix', '--verify', '--end-of-options', `${ref}^{tree}`]);
      // Git reports paths relative to the checkout root, not to any subdirectory.
      if (!resolved.startsWith('\n')) return async () => failed('not_a_git_repo', 'expected the Git root');
      base = resolved.trim();
    } else {
      await git(workspace, ['init', '--bare', '--template=', '-q', gitDir]);
      await git(workspace, ['add', '--force', '--all', '--', '.'], gitDir);
      base = (await git(workspace, ['write-tree'], gitDir)).trim();
    }
  } catch {
    return async () => failed('not_a_git_repo', 'cannot resolve the workspace Git baseline');
  }
  return () => inspectChanges(workspace, options, base, gitDir).catch(() =>
    failed('inspection_failed', 'cannot read the complete Git diff or workspace files'));
}

/** Workspace-relative display path for callers rendering evidence. */
export function displayPath(workspaceDir: string, file: string): string {
  return (isAbsolute(file) ? relative(workspaceDir, file) : join(file)).replaceAll('\\', '/');
}

function matches(file: string, patterns: string[]): boolean {
  return patterns.some(pattern => posix.matchesGlob(file, pattern.replaceAll('\\', '/')));
}

async function inspectChanges(workspace: string, options: AntiGamingOptions, base: string, gitDir?: string): Promise<AntiGamingEvidence> {
  if (!(await lstat(workspace)).isDirectory()) return failed('unsafe_file', 'workspace root is no longer a directory');
  // Ask Git for untracked directories as entries. Otherwise Git for Windows
  // descends into junctions and can expose paths outside the working tree.
  const listed = await git(workspace, ['ls-files', '-t', '-z', '--cached', '--others', '--directory',
    ...(gitDir ? [] : ['--exclude-standard'])], gitDir);
  const pending: string[] = [];
  const parents = new Set<string>();
  for (const entry of listed.split('\0').filter(Boolean)) {
    const file = entry.slice(2).replace(/\/$/, '');
    if (entry.startsWith('? ')) pending.push(file);
    // A tracked directory can itself have been replaced by a junction.
    let parent = '';
    for (const part of file.split('/').slice(0, -1)) {
      parent = parent ? `${parent}/${part}` : part;
      if (parents.has(parent)) continue;
      const info = lstatSync(join(workspace, parent), { throwIfNoEntry: false });
      if (info && !info.isDirectory()) return failed('unsafe_file', 'expected a directory without links', parent);
      parents.add(parent);
    }
  }
  const changes = new Map<string, string>();
  const diff = await git(workspace, ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-status', '-z', base, '--'], gitDir);
  const fields = diff.split('\0');
  for (let i = 0; i < fields.length - 1; i += 2) changes.set(fields[i + 1]!, fields[i]!);
  for (let visited = changes.size; ; visited++) {
    if (visited + pending.length > MAX_ENTRIES) return failed('inspection_failed', 'workspace entry budget exceeded');
    const file = pending.pop();
    if (file === undefined) break;
    const path = join(workspace, file);
    if ((await lstat(path)).isDirectory()) {
      for (const child of await readdir(path)) pending.push(`${file}/${child}`);
    } else {
      // An index deletion plus an untracked replacement still has a baseline.
      changes.set(file, changes.has(file) ? 'M' : 'A');
    }
  }
  const violations: AntiGamingViolation[] = [];
  const changedFiles = [...changes.keys()].sort();
  let bytes = 0;
  for (const file of changedFiles) {
    const status = changes.get(file);
    if (options.scope_files && !matches(file, options.scope_files)) {
      violations.push({ rule: 'out_of_scope', file, detail: 'path is outside the allowed scope_files globs' });
    }
    if (matches(file, options.protected_test_patterns ?? DEFAULT_TEST_PATTERNS)) {
      if (status === 'D' && options.forbid_deleted_tests !== false) {
        violations.push({ rule: 'deleted_test', file, detail: 'protected test file was deleted' });
      } else if (status !== 'D' && status !== 'A' && options.forbid_test_edits) {
        violations.push({ rule: 'test_edited', file, detail: 'protected test file was modified' });
      }
    }
    if (options.forbid_policy_relaxation === false) continue;
    let after = '';
    if (status !== 'D') {
      const path = join(workspace, file);
      const info = await lstat(path);
      if (!info.isFile() || (bytes += info.size) > MAX_BYTES) {
        violations.push({ rule: 'unsafe_file', file, detail: 'expected bounded regular file' });
        continue;
      }
      after = await readFile(path, 'utf8');
    }
    const before = status === 'A' ? '' : await git(workspace, ['cat-file', 'blob', `${base}:${file}`], gitDir);
    checkPolicy(file, before, after, violations);
  }
  return { passed: violations.length === 0, changed_files: changedFiles, violations };
}

/** Inspect changes to a local checkout relative to the requested Git tree. */
export async function inspectAntiGaming(workspaceDir: string, options: AntiGamingOptions = {}): Promise<AntiGamingEvidence> {
  const inspect = await prepareAntiGaming(workspaceDir, options);
  return inspect();
}
