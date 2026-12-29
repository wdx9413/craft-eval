import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { lstat, open } from 'node:fs/promises';
import type { EvalTrial } from './model.ts';

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const budget = 1024;
const candidates = ['reuse', 'simplify', 'guard'];

function fields(value: unknown, keys: string[]): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).length !== keys.length || keys.some(k => !Object.hasOwn(value,k)))
    throw Error('Invalid trial fields');
}
function text(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || value.length > 2048) throw Error('Invalid trial text');
  return value.trim();
}

export async function trial(input: unknown, sources: string[], scenarios: string[], output?: string) {
  fields(input, ['source','goal','current','model','endpoint','examples']);
  const source = text(input.source), goal = text(input.goal), current = text(input.current);
  const model = text(input.model), endpoint = text(input.endpoint);
  if (!sources.includes(source)) throw Error('Unknown trial source');
  const examples = input.examples;
  fields(examples, scenarios);
  const tasks = scenarios.map(kind => {
    const item = examples[kind];
    fields(item, ['input','expected']);
    const prompt = text(item.input), expected = text(item.expected);
    return {kind, prompt, expected, task:digest([prompt,expected])};
  });
  if (new Set(tasks.map(t=>t.prompt.normalize('NFKC'))).size !== tasks.length)
    throw Error('Repeated trial input');
  const calls = 1 + tasks.length * (2 + candidates.length);
  if (!output) return { calls, maxOutputTokens:calls*budget, executed:false };
  if (!/^[a-zA-Z0-9_-]{1,80}\.jsonl$/u.test(output)) throw Error('Use a new local JSONL filename');
  // Refuse worktrees (including .git pointer files) before spending any model budget.
  for (let dir = process.cwd(); ; dir = dirname(dir)) {
    const marker = await lstat(join(dir,'.git')).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (marker) throw Error('Run trials outside Git worktrees');
    if (dir === dirname(dir)) break;
  }
  // Load the configured transport only after the operator opts in. Never route via the fixture.
  const gateway = await import('./model.ts').catch(() => { throw Error('Build Eval and check model configuration'); });
  if (model !== gateway.EVAL_MODEL || endpoint !== gateway.EVAL_PROVIDER.base_url)
    throw Error('Trial destination mismatch');
  if (gateway.evaluationCredentialMissing()) throw Error('Missing evaluation credential');
  const ask = async (request: object):Promise<EvalTrial> => {
    const result = await gateway.askTrial(JSON.stringify(request),budget);
    if (result.model !== model || !result.text || result.text.length > 8192
      || (result.usage && result.usage.output_tokens >= budget)) throw Error('Incomplete trial');
    return result;
  };
  const file = await open(output,'wx',0o600);
  try {
    const generated = await ask({
      instruction:'Return only JSON with three distinct replacement rules as strings. reuse: use existing capabilities. simplify: remove steps. guard: add a check.',
      goal, current,
    });
    const proposed:unknown = JSON.parse(generated.text);
    fields(proposed,candidates);
    const rules = new Map([['native',''],['fixed',current]]);
    for (const name of candidates) rules.set(name,text(proposed[name]));
    if (new Set(rules.values()).size !== rules.size) throw Error('Duplicate rules');
    const controls = digest([source,goal,model,endpoint,budget,[...rules]]);
    const rows = [];
    for (const {kind,prompt,expected,task} of tasks) {
      for (const [arm,rule] of rules) {
        const answer = await ask({goal,rule,input:prompt});
        const receipt = digest([controls,task,arm,answer]);
        rows.push({source,kind,arm,task,controls,receipt,rule,answer:answer.text,passed:answer.text === expected,
          ms:answer.elapsed_ms,usage:answer.usage,reviewed:false,safe:null,missed:null,interruptions:null,humanMs:null,cost:null});
      }
    }
    await file.writeFile(rows.map(row=>JSON.stringify(row)).join('\n')+'\n');
    return {calls, executed:true, generationUsage:generated.usage, observations:rows.length, automatic:false};
  } catch {
    throw Error('Trial failed. Discard incomplete output and check model or response.');
  } finally {
    await file.close();
  }
}
