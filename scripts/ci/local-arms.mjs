// Deterministic contract replay. This does not run a model or infer adoption.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { matrix } from '../autonomy.mjs';

const market = fs.realpathSync(process.argv[2]);
const release = JSON.parse(fs.readFileSync(path.join(market, 'release.json')));
const roles = matrix.find((row) => row.name === 'all').available;
const docs = fs.readFileSync(path.resolve(import.meta.dirname, '../../../craft-capability/docs/advice.md'), 'utf8').replace(/\r\n/g, '\n');
const samples = [...docs.matchAll(/\x60{3}json\n([\s\S]*?)\n\x60{3}/gu)].map((match) => JSON.parse(match[1]));
assert.equal(samples.length, roles.length);
const inputs = Object.fromEntries(roles.map((role, index) => [role, samples[index]]));

const checks = {
  'super-code': (result) => result.next,
  context: (result) => result.suggestions[0].action,
  codebase: (result) => result.retest,
  slim: (result) => result.keep[0],
  usage: (result) => result.remaining,
  datasec: (result) => result.retention[0].action,
};
const expected = {
  'super-code': ['docs'],
  context: 'observe',
  codebase: ['service', 'consumer'],
  slim: [0, 2],
  usage: 4500,
  datasec: 'review_deletion',
};

// Independent local fixture for one narrow operation per external role.
const replacement = `
import sys,json
role=sys.argv[1]
d=json.load(sys.stdin)
if role=='slim':
    out=[0,d['reads'][0]['lines'].index('error')+1]
elif role=='usage':
    out=d['budget']-sum(a['tokens'] for a in d['attempts'])
elif role=='datasec':
    out='review_deletion' if d['copies'][0]['expires']<=d['now'] else 'monitor'
elif role=='codebase':
    ids=d['changed']+[e['to'] for e in d['links'] if e['from'] in d['changed']]
    out=[e['repo'] for e in d['entities'] if e['id'] in ids]
elif role=='context':
    out='observe' if len({a['task'] for a in d['lessons']})<2 else 'trial'
elif role=='super-code':
    out=[n['id'] for n in d['nodes'] if not n['claims'] and not n['needs'] and not n['done']]
print(json.dumps(out))
`;

function run(cwd, command, args, input) {
  const child = spawnSync(command, args, { cwd,
    input: JSON.stringify(input),
    encoding: 'utf8',
    timeout: 5000,
    env: { PATH: process.env.PATH, HOME: cwd, TMPDIR: cwd } });
  assert.equal(child.status, 0, 'Fixture provider failed');
  return JSON.parse(child.stdout);
}

function install(cwd, role) {
  const name = `craft-${role}`;
  const source = path.join(market, 'plugins', name);
  const target = path.join(cwd, name);
  fs.cpSync(source, target, { recursive: true });
  const hash = createHash('sha256');
  for (const file of fs.readdirSync(target, { recursive: true }).sort()) {
    const full = path.join(target, file);
    const stat = fs.lstatSync(full);
    if (stat.isDirectory()) continue;
    assert.ok(stat.isFile());
    hash.update(file.split(path.sep).join('/')).update('\0').update(fs.readFileSync(full));
  }
  assert.equal(hash.digest('hex'), release.cli_plugins[name].payload_digest);
  const cli = path.join(target, 'bin', `${name}-advice.mjs`);
  return (input) => {
    const out = run(cwd, process.execPath, [cli], input);
    assert.equal(out.task, input.task);
    assert.equal(out.revision, input.revision);
    return out.result;
  };
}

function exercise({ name, available }) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'craft-arm-'));
  try {
    const executed = [];
    const local = new Map();
    const providers = [];
    for (const id of available) {
      const role = id.replace(/^external-/u, '');
      const input = inputs[role];
      const start = performance.now();
      if (id === role) {
        local.set(role, install(cwd, role));
        assert.deepEqual(checks[role](local.get(role)(input)), expected[role]);
      } else {
        const actual = run(cwd, 'python3', ['-I', '-c', replacement, role], input);
        assert.deepEqual(actual, expected[role]);
      }
      providers.push({ role,
        task: input.task,
        revision: input.revision,
        status: 'ok',
        durationMs: Math.round(performance.now() - start),
        source: id });
      executed.push(id);
    }
    const missing = roles.filter((role) => !providers.some((p) => p.role === role));
    for (const role of roles) {
      assert.equal(fs.existsSync(path.join(cwd, `craft-${role}`)), local.has(role));
    }
    if (local.has('super-code')) {
      const nodes = roles.map((id) => ({
        id, needs: [], claims: [], roles: [id], resources: [id], done: false,
      }));
      const plan = local.get('super-code')({ task: 'demo', revision: 'head', nodes, providers });
      for (const step of plan.steps) {
        assert.deepEqual(step.missing, missing.filter((role) => role === step.id));
        if (step.id === 'datasec') assert.equal(step.action, 'confirm_active_protection');
        else if (step.missing.length) assert.equal(step.action, 'manual_investigation');
        else assert.equal(step.action, 'implement');
      }
      assert.equal(plan.steps.length, nodes.length);
    }
    const history = [];
    if (name === 'consecutive') {
      const input = structuredClone(inputs.context);
      for (const task of ['first', 'second', 'third']) {
        input.task = task;
        const action = checks.context(local.get('context')(input));
        history.push(action);
        input.lessons.push({ ...input.lessons[0], task, ok: task === 'first' });
      }
      assert.deepEqual(history, ['observe', 'trial', 'suspend']);
    }
    return { name, executed, missing, history, replacement: executed.find((id) => id.startsWith('external-')) };
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

// The named experiments include only a subset of the possible installations.
const cases = [...matrix];
for (let mask = 0; mask < 2 ** roles.length; mask++) {
  const available = roles.filter((role, i) => Math.floor(mask / (2 ** i)) % 2 === 1);
  if (!matrix.some((arm) => arm.available.join() === available.join())) {
    cases.push({ name: `subset-${mask}`, available });
  }
}
const rows = cases.map(exercise);
process.stdout.write(JSON.stringify({ runtime: 'local-contract', causal: false, rows }));
