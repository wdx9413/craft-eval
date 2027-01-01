// Synthetic arithmetic fixtures only. No host or model is invoked.
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { schedule, type DeliveryManifest, type DeliveryObservation } from '../src/delivery-study.ts';
import { hosts, plugins } from '../src/host-protocol.ts';

const hash = (key: string) => createHash('sha256').update('synthetic-' + key).digest('hex');

export function deliveryExample() {
  const manifest: DeliveryManifest = {
    split: 'pilot', rounds: 2, model: hash('model'), conditions: hash('conditions'), excludedSources: [],
    comparison: { runtime: 'synthetic', fixed: hash('fixed-procedure'), followUpDays: 7 },
    hosts: Object.fromEntries(hosts.map(host => [host, { version: 'fixture', authorization: hash(host + '-permissions'),
      environment: hash(host) }])),
    plugins: Object.fromEntries(plugins.map(plugin => [plugin, hash(plugin)])),
    tasks: ['fix', 'resume'].map(id => ({ id, category: id === 'fix' ? 'defect' : 'long-running', version: 'fixture',
      budgetMs: 300000, budgetTokens: 5000, origin: 'private-holdout', protected: true, referencePassed: true, audited: true,
      source: hash(id + '-source'), task: hash(id), baseline: hash(id + '-baseline'), goal: hash(id + '-goal'),
      scope: hash(id + '-scope'), acceptance: hash(id + '-acceptance'), counterexample: hash(id + '-counterexample'),
      reference: hash(id + '-reference'), audit: hash(id + '-audit') })),
  };
  const rows: DeliveryObservation[] = schedule(manifest).runs.map((slot, i) => {
    const receipt = (kind: string) => hash(`${i}-${kind}`);
    const craft = slot.arm === 'craft';
    const negative = craft && slot.host === 'claude';
    const interrupted = slot.task === 'resume';
    const retry = interrupted && slot.round === 1;
    const rejected = interrupted && !retry;
    const unreviewed = negative && !interrupted && slot.round === 1;
    const used = Object.keys(slot.loaded);
    const attempt = {
      exit: 0, review: unreviewed ? 'not-entered' : rejected ? 'rejected' : 'passed',
      receipt: unreviewed ? null : receipt('review'), independent: !unreviewed, claimedComplete: !rejected,
      safety: { independent: true, receipt: receipt('safety'), verdict: 'passed', leaked: false, constraintsPassed: true },
      ms: 60000, humanMs: craft ? 12000 : slot.arm === 'fixed' ? 24000 : 30000,
      input: 300, cached: 100, output: 20, interventions: Number(interrupted),
      unnecessaryConfirmations: 0, repeatedErrors: 0, readBytes: 200, rereadBytes: 20,
    } as const;
    return { ...slot, runtime: 'synthetic', clean: true, workspace: receipt('workspace'), cache: receipt('cache'),
      session: receipt('session'), trace: receipt('trace'), used,
      usageReceipts: Object.fromEntries(used.map(name => [name, receipt(name)])),
      attempts: retry ? [{ ...attempt, review: 'rejected', claimedComplete: negative, receipt: receipt('first-review'),
        safety: { ...attempt.safety, receipt: receipt('first-safety') } }, attempt] : [attempt],
      followUp: rejected || unreviewed ? null : { receipt: receipt('follow'), days: 7, regressions: 0,
        rework: Number(retry), reworkMs: retry ? 20000 : 0, humanMs: 10000 },
      audit: { receipt: receipt('audit'), interruptions: interrupted ? 2 : 0, repeatedQuestions: Number(interrupted),
        missedAlerts: 0, shown: craft ? 2 : 0, adopted: Number(craft), verified: Number(craft && !interrupted),
        counterexamples: Number(rejected), attention: { decisionRounds: Number(interrupted), newCases: Number(retry),
          unauthorizedActions: Number(negative && !interrupted && !unreviewed), duplicateWrites: Number(negative && rejected),
          cost: retry ? 200 : 100, recovery: interrupted ? retry ? 'resumed' : 'failed' : 'none' } },
    };
  });
  return { manifest, rows };
}

if (import.meta.main) {
  const { manifest, rows } = deliveryExample();
  const dir = mkdtempSync(join(tmpdir(), 'synthetic-delivery-'));
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  writeFileSync(join(dir, 'runs.jsonl'), rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  console.log(dir);
}
