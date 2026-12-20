import { comparePairedHosts } from '../src/paired-host.ts';

const roles = ['super-code', 'context', 'codebase', 'slim', 'usage', 'datasec'];
export const matrix = [
  { name: 'native', available: [] }, { name: 'all', available: roles },
  { name: 'consecutive', available: roles },
  ...roles.flatMap((role) => [
    { name: `only-${role}`, available: [role] },
    { name: `without-${role}`, available: roles.filter((name) => name !== role) },
    { name: `replace-${role}`, available: roles.map((name) => (name === role ? `external-${role}` : name)) },
  ]),
];

function expect(ok) {
  if (!ok) throw new Error('Incomplete autonomous comparison');
}

export function compare({ manifest, arm, rounds }) {
  const target = matrix.find((row) => row.name === arm);
  expect(target && arm !== 'native' && Array.isArray(manifest) && Array.isArray(rounds) &&
    rounds.length >= 3 && rounds.length <= 30);
  if (arm === 'consecutive') expect(manifest.length >= 2);
  const selected = Object.fromEntries(target.available.map((role) => [role, 0]));
  const previous = new Map();
  const seen = new Set();
  const builds = new Map();
  let notSelected = 0;
  const reports = rounds.map((rows) => {
    const text = rows.map((row) => JSON.stringify(row)).join('\n');
    const result = comparePairedHosts(text, manifest);
    const fingerprint = JSON.stringify(rows.map((row) => [
      row.name, row.mode, row.ms, row.ok, row.usage.input_tokens, row.usage.output_tokens,
      row.usage.cached_input_tokens, row.calls, row.human_interventions, [...row.chosen].sort(),
    ]));
    expect(!seen.has(fingerprint));
    seen.add(fingerprint);
    const first = new Set();
    for (const row of rows) {
      if (!first.has(row.name)) {
        expect(previous.get(row.name) !== row.mode);
        previous.set(row.name, row.mode);
        first.add(row.name);
      }
      const { chosen } = row;
      expect(row.selection === 'free' && Array.isArray(chosen) && new Set(chosen).size === chosen.length &&
        ['passed', 'rejected'].includes(row.independent_review) && row.human_interventions !== undefined &&
        row.calls >= chosen.length && row.executed === Boolean(chosen.length));
      if (row.mode === 'native') {
        expect(!chosen.length);
        continue;
      }
      expect(Boolean(chosen.length) === Boolean(row.tool_digest));
      if (!chosen.length) notSelected++;
      else {
        const key = [...chosen].sort().join(',');
        if (builds.has(key)) expect(builds.get(key) === row.tool_digest);
        builds.set(key, row.tool_digest);
      }
      for (const role of chosen) {
        expect(Object.hasOwn(selected, role));
        selected[role]++;
      }
    }
    return result;
  });
  const aggregate = (side) => {
    const sum = (project) => {
      const total = reports.reduce((n, report) => n + project(report), 0);
      expect(Number.isSafeInteger(total));
      return total;
    };
    const tokens = sum(({ allTotals }) => allTotals.input[side] + allTotals.output[side]);
    const ms = sum(({ allTotals }) => allTotals.ms[side]);
    const passed = sum(({ perSuccess }) => perSuccess[side].successes);
    return { tokens, ms, passed, tokensPerSuccess: passed ? tokens / passed : null };
  };
  const attempts = rounds.flat().filter((row) => row.mode === 'plugins').length;
  const adoption = (attempts - notSelected) / attempts;
  const summary = {
    native: aggregate('native'),
    plugins: aggregate('plugins'),
    adoption,
    allAttemptsUsedPlugins: notSelected === 0,
  };
  return { arm, selected, notSelected, rounds: reports, summary, causal: false };
}

if (import.meta.main) {
  try {
    const parts = [];
    let size = 0;
    for await (const part of process.stdin) {
      size += part.length;
      expect(size <= 4000000);
      parts.push(part);
    }
    const input = JSON.parse(Buffer.concat(parts).toString());
    process.stdout.write(JSON.stringify(compare(input)));
  } catch {
    process.stderr.write('Invalid autonomous comparison\n');
    process.exitCode = 2;
  }
}
