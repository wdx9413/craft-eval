import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const kit = fileURLToPath(new URL('../../personal-agent-kit/', import.meta.url));
const brain = fileURLToPath(new URL('../../personal-brain/', import.meta.url));
const kitOptions = { skip: !existsSync(kit) && '缺少同级 personal-agent-kit，任务接续测试不适用' };
const brainOptions = { skip: !existsSync(brain) && '缺少同级 personal-brain，正式笔记测试不适用' };

function fixture(t, ...command) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'craft-personal-')));
  t.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 5 }));
  const options = {
    cwd, encoding: 'utf8', timeout: 10000, windowsHide: true,
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      HOME: cwd, USERPROFILE: cwd, TMPDIR: cwd, TMP: cwd, TEMP: cwd },
  };
  const candidates = process.platform === 'win32' ? ['python', 'py'] : ['python3', 'python'];
  const python = candidates.find(bin => spawnSync(bin, ['-I', '-B', '-c',
    'import sys; sys.exit(sys.version_info < (3, 11))'], options).status === 0);
  assert.ok(python, '此项需要 Python 3.11 或更高版本');
  function run(args, exit = 0) {
    const result = spawnSync(python, ['-X', 'utf8', '-B', ...command, ...args], options);
    assert.ifError(result.error);
    assert.equal(result.status, exit, `${args.join(' ')}\n${result.stderr || result.stdout}`);
    assert.doesNotMatch(result.stderr, /Traceback \(most recent call last\)/u);
    return result.stdout.trim();
  }
  return { cwd, run, options };
}

function projects(t) {
  // flow.py imports plan.py from the same directory, which -I would omit.
  const { cwd, run } = fixture(t, '-s', join(kit, 'flow.py'));
  writeFileSync(join(cwd, 'plan.json'), JSON.stringify({
    tasks: { 校对: [], 排版: ['校对'], 发布: ['排版'] }, review: ['校对'], paused: ['发布'],
  }));
  const flow = (db, ...args) => JSON.parse(run(['--db', db, ...args]));
  const submit = (db, evidence) => {
    flow(db, 'init', 'plan.json');
    flow(db, 'start', '校对', '--by', 'author');
    flow(db, 'submit', '校对', '--by', 'author', '--note', evidence);
    return flow(db, 'handoff');
  };
  return { flow, submit, run };
}

test('切换项目后按任务簿接续同名任务，验收只解锁本项目的下游步骤', kitOptions, t => {
  const { flow, submit, run } = projects(t);
  const a = 'course.sqlite';
  const b = 'talk.sqlite';
  const course = submit(a, '课件校对记录');
  const talk = submit(b, '演讲稿校对记录');
  assert.equal(course.pending.校对.evidence, '课件校对记录');
  assert.equal(talk.pending.校对.evidence, '演讲稿校对记录');
  assert.deepEqual(flow(a, 'handoff'), course);
  const accept = ['accept', '校对', '--by', 'reader', '--note', '核对原稿', '--at'];
  run(['--db', a, ...accept, String(course.sequence - 1)], 1);
  assert.deepEqual(flow(a, 'handoff'), course);
  flow(a, ...accept, String(course.sequence));
  const next = flow(a, 'handoff');
  assert.deepEqual(next.ready, ['排版']);
  assert.deepEqual(next.paused, ['发布']);
  assert.deepEqual(next.pending, {});
  assert.deepEqual(flow(b, 'handoff'), talk);
});

test('重开已验收的任务需要操作人、最新序号和原因，原验收留在历史中', kitOptions, t => {
  const { flow, submit, run } = projects(t);
  const db = 'book.sqlite';
  const { sequence } = submit(db, '书稿校对记录');
  const accepted = flow(db, 'accept', '校对', '--by', 'reader', '--at', String(sequence), '--note', '初版已核对');
  const reopen = ['reopen', '校对'];
  const by = ['--by', 'reader'];
  const at = ['--at', String(accepted.sequence)];
  const note = ['--note', '附录新增同名条目'];
  for (const args of [[...at, ...note], [...by, ...note], [...by, ...at]]) {
    run(['--db', db, ...reopen, ...args], 2);
  }
  run(['--db', db, ...reopen, ...by, '--at', String(sequence), ...note], 1);
  assert.deepEqual(flow(db, 'status'), accepted);
  flow(db, ...reopen, ...by, ...at, ...note);
  const next = flow(db, 'handoff');
  assert.equal(next.sequence, accepted.sequence + 1);
  assert.deepEqual(next.open.map(({ task, by }) => [task, by]), [['校对', 'author']]);
  assert.deepEqual(next.ready, []);
  assert.deepEqual(next.paused, ['发布']);
  assert.deepEqual(next.pending, {});
  const history = flow(db, 'history');
  assert.deepEqual(history.map(row => row.action), ['start', 'submit', 'accept', 'reopen']);
  assert.equal(history.at(-1).by, 'reader');
  assert.equal(history.at(-1).note, '附录新增同名条目');
  const revised = flow(db, 'submit', '校对', '--by', 'author', '--note', '已按编号核对附录');
  assert.equal(revised.pending.校对.evidence, '已按编号核对附录');
  const accept = ['accept', '校对', '--by', 'reader', '--note', '附录已复核', '--at'];
  run(['--db', db, ...accept, String(accepted.sequence)], 1);
  assert.deepEqual(flow(db, ...accept, String(revised.sequence)).ready, ['排版']);
});

test('从选事到周复盘只统计本次有效验收，不展示证据正文或擅自恢复暂停项', kitOptions, t => {
  const { cwd, run } = fixture(t, '-s');
  writeFileSync(join(cwd, 'day.json'), JSON.stringify({
    tasks: { 查资料: [], 试讲: ['查资料'], 发邀请: ['试讲'] }, review: ['查资料'], paused: ['发邀请'],
  }));
  const db = 'session.sqlite';
  const flow = (...args) => JSON.parse(run([join(kit, 'flow.py'), '--db', db, ...args]));
  const brief = mode => JSON.parse(run([join(kit, 'brief.py'), mode, '--db', db, '--json']));
  flow('init', 'day.json');
  const start = brief('today');
  assert.deepEqual(start.focus.map(r => r.task), ['查资料']);
  assert.equal(start.focus[0].sequence, 0);
  flow('start', '查资料', '--by', 'author');
  flow('submit', '查资料', '--by', 'author', '--tokens', '70', '--note', '不可出现在简报的私人正文');
  const waiting = brief('today');
  assert.equal(waiting.focus.length, 0);
  assert.equal(waiting.waiting[0].action, '待验收');
  assert.doesNotMatch(JSON.stringify(waiting), /私人正文/u);
  const at = String(waiting.waiting[0].sequence);
  const accepted = flow('accept', '查资料', '--by', 'reader', '--at', at, '--minutes', '6',
    '--wrong', '0', '--reuse', 'neutral', '--note', '来源与材料一致');
  assert.equal(brief('today').focus[0].task, '试讲');
  const result = brief('week');
  assert.deepEqual(result.first_pass, [1, 1]);
  assert.equal(result.minutes.sum, 6);
  assert.equal(result.wrong.measured, 1);
  assert.equal(result.missed.measured, 0);
  assert.equal(result.tokens_per_accepted, 70);
  flow('reopen', '查资料', '--by', 'reader', '--at', String(accepted.sequence), '--note', '来源过期');
  assert.equal(brief('week').reviewed, 0);
  const last = brief('today');
  assert.deepEqual(last.focus.map(r => r.task), ['查资料']);
  assert.deepEqual(last.paused.map(r => r.task), ['发邀请']);
});

test('正式笔记到期后只返回复查所需的字段，复核后才能重新检索', brainOptions, t => {
  const { cwd, run } = fixture(t, '-I', join(brain, 'notes.py'));
  const notes = (...args) => run(['--root', 'notes', ...args]);
  const queue = () => JSON.parse(notes('review-queue'));
  const seed = (folder, key, due) => {
    const dir = join(cwd, folder);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${key}.md`);
    const meta = { title: `样例标题-${key}`, tags: ['样例标签'], created: '2000-01-01', due };
    writeFileSync(file, `<!-- ${JSON.stringify(meta)} -->\n# ${meta.title}\n\n样例正文\n\n**来源**  样例练习\n`);
    return file;
  };
  const past = '2000-01-02';
  const future = '9999-12-31';
  const expired = seed('notes/craft/checks', 'expired', past);
  const current = seed('notes', 'current', future);
  seed('local', 'draft', past);
  const before = readFileSync(expired, 'utf8');
  const untouched = readFileSync(current, 'utf8');
  const library = () => notes('library', '样例正文');
  const visible = library();
  assert.match(visible, /current/u);
  assert.doesNotMatch(visible, /expired|draft/u);
  assert.deepEqual(JSON.parse(notes('due')), ['expired']);
  const rows = queue();
  assert.ok(Array.isArray(rows));
  assert.equal(rows.length, 1);
  assert.deepEqual(Object.keys(rows[0]).sort(), ['due', 'key', 'reason']);
  assert.equal(rows[0].key, 'expired');
  assert.equal(rows[0].due, past);
  assert.match(rows[0].reason, /\S/u);
  assert.doesNotMatch(JSON.stringify(rows), /样例|draft/u);
  assert.equal(readFileSync(expired, 'utf8'), before);
  notes('review', 'expired', future);
  assert.deepEqual(queue(), []);
  assert.match(library(), /expired/u);
  assert.equal(readFileSync(current, 'utf8'), untouched);
});

const build = process.env.CRAFT_PLUGIN_BUILD;
test('打包的 Context 与正式笔记库共用名称，分开确认草稿和入库，待验证的判断仍需复查', {
  skip: brainOptions.skip || (!build && '未指定 CRAFT_PLUGIN_BUILD，跳过插件与笔记库联调'),
}, t => {
  assert.ok(isAbsolute(build), 'CRAFT_PLUGIN_BUILD 必须为已核对的插件绝对路径');
  const { cwd, run, options } = fixture(t, '-I', join(brain, 'notes.py'));
  const library = join(cwd, 'library');
  const data = join(cwd, 'data');
  const project = join(cwd, 'project');
  for (const folder of [project, library, join(data, 'curation'), join(data, 'config')]) mkdirSync(folder, { recursive: true });
  const init = spawnSync('git', ['init', '-q', library], options);
  assert.equal(init.status, 0, init.stderr);
  writeFileSync(join(library, '.gitignore'), 'local/\n');
  writeFileSync(join(data, 'config/context-sources.json'), JSON.stringify({ sources: [{
    id: 'brain', provider: 'git', root: library, scope: 'global', mode: 'curate', format: 'personal_brain',
    folder: 'local/craft', publicFolder: 'notes/craft', include: ['experience'], directoryTemplate: '{member}/{year}',
  }] }), { mode: 0o600 });
  const input = join(data, 'curation/method.json');
  const draft = key => writeFileSync(input, JSON.stringify({ key, title: '试讲检验', created: '2025-01-02', tags: ['试验'],
    member: 'experience', judgment: '状态 待验证。请听众复述下一步。', source: '虚构练习',
    counterexample: '记住了动作却漏掉前提', review: '换一道未见过的题再测' }));
  const curate = (code, action, ...args) => {
    const result = spawnSync(process.execPath, [join(build, 'craft-context/bin/craft-ctx.mjs'), 'curate', action,
      '--target', 'brain', '--file', 'method.json', '--json', ...args], { ...options, cwd: project,
      env: { ...options.env, CRAFT_DATA_DIR: data, CRAFT_TRACE: 'off' } });
    assert.equal(result.status, code, result.stderr + result.stdout);
    return JSON.parse(result.stdout);
  };
  const notes = (...args) => run(['--root', join(library, 'notes'), ...args]);
  draft('practice');
  const plan = curate(0, 'plan');
  curate(1, 'apply', '--plan', plan.planId);
  assert.equal(existsSync(join(library, 'local')), false);
  curate(0, 'apply', '--plan', plan.planId, '--confirm-personal');
  const publish = curate(0, 'plan', '--public');
  const apply = ['--plan', publish.planId, '--public', '--confirm-personal'];
  curate(1, 'apply', ...apply);
  assert.deepEqual(JSON.parse(notes('review-queue')), []);
  const saved = curate(0, 'apply', ...apply, '--confirm-public');
  assert.equal(saved.committed, false);
  assert.equal(saved.pushed, false);
  assert.deepEqual(JSON.parse(notes('review-queue')), [{ key: 'practice', reason: 'trial', due: null }]);
  assert.doesNotMatch(notes('library', '试讲检验'), /practice/u);
  const published = join(library, 'notes/craft', publish.file);
  const pending = readFileSync(published, 'utf8');
  writeFileSync(published, pending.replace('状态 待验证。', '状态：已验证。'));
  assert.deepEqual(JSON.parse(notes('review-queue')), []);
  assert.match(notes('library', '试讲检验'), /practice/u);
  draft('existing');
  const before = curate(0, 'plan');
  const existing = join(library, 'local/existing.md');
  const original = readFileSync(join(library, 'local/craft', plan.file));
  writeFileSync(existing, original);
  assert.equal(curate(0, 'plan').action, 'conflict');
  curate(1, 'apply', '--plan', before.planId, '--confirm-personal');
  assert.equal(existsSync(join(library, 'local/craft', before.file)), false);
  assert.deepEqual(readFileSync(existing), original);
  // Use the public shelf of the same isolated fixture for both readers.
  writeFileSync(join(data, 'config/context-sources.json'), JSON.stringify({sources:[{
    id: 'brain', provider: 'local_dir', mode: 'read_only', tier: 'personal',
    scope: 'global', root: library, folder: 'notes'
  }]}));
  for (const [status, visible] of [['- **状态**：待验证（新反例）', false], ['状态：已验证。', true]]) {
    writeFileSync(published, pending.replace('状态 待验证。', status));
    const result = spawnSync(process.execPath, [join(build, 'craft-context/bin/craft-ctx.mjs'),
      'search', '试讲检验', '--source', 'brain', '--json'], {...options, cwd: project,
      env: {...options.env, CRAFT_DATA_DIR: data, CRAFT_TRACE: 'off'}});
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.deepEqual(JSON.parse(result.stdout).items.map(item => item.document), visible ? ['craft/' + publish.file] : []);
    assert.equal(notes('library', '试讲检验').includes('practice'), visible);
  }
  assert.deepEqual(JSON.parse(run(['--root', join(library, 'local'), 'audit'])), []);
});
