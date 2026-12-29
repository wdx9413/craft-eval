import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { deliveryCli } from '../src/delivery-study.ts';

test('explicit model trials isolate the oracle and never grant review', async t => {
  const dir = mkdtempSync(join(tmpdir(),'trial-'));
  const cwd = process.cwd(), env = process.env;
  t.after(()=>{ process.chdir(cwd); process.env=env; rmSync(dir,{recursive:true,force:true}); });
  process.chdir(dir);
  const model = 'local-example', endpoint = 'http://127.0.0.1:8000/v1';
  process.env = {CRAFT_EVAL_MODEL:model, CRAFT_EVAL_BASE_URL:endpoint, CRAFT_EVAL_API_KEY_ENV:'TEST_KEY'};
  const source = 'a'.repeat(64);
  const plan = {events:{truncatedLog:false}, cases:[{source,kind:'regression'}]};
  const examples = {negative:{input:'excluded',expected:'NO'},positive:{input:'normal',expected:'YES'},
    holdout:{input:'secret-case',expected:'oracle'}};
  const fixture = {source,model,endpoint,goal:'classify',current:'base',examples};
  const save = (data:unknown)=>writeFileSync('cases.json',JSON.stringify(data));
  const args = ['trial','pipeline.json','cases.json'];
  const run = (name='observations.jsonl')=>deliveryCli([...args,'--allow-model',name]);
  const prompts:string[]=[];
  const rules = {reuse:'existing',simplify:'short',guard:'check'};
  let result = JSON.stringify(rules), returned = model, tokens = 5;
  t.mock.method(globalThis,'fetch',async (_url:string,init:RequestInit)=>{
    assert.equal(init.redirect,'error');
    const content = JSON.parse(String(init.body)).messages[0].content;
    prompts.push(content);
    const answer = JSON.parse(content).input ? 'YES' : result;
    return Response.json({model:returned,choices:[{message:{role:'assistant',content:answer}}],
      usage:{prompt_tokens:3,completion_tokens:tokens}});
  });
  writeFileSync('pipeline.json',JSON.stringify(plan));
  save(fixture);
  assert.deepEqual(await deliveryCli(args),{calls:16,maxOutputTokens:16384,executed:false});
  await assert.rejects(deliveryCli([...args,'--allow-model']));
  await assert.rejects(run('../escape.jsonl'));
  await assert.rejects(run(),/credential/);
  process.env.TEST_KEY='fixture';
  for (const patch of [{model:'other'},{endpoint:'https://example.org'},{source:'b'.repeat(64)},
    {extra:true},{current:''},{examples:{...examples,holdout:examples.positive}}]) {
    save({...fixture,...patch});
    await assert.rejects(run());
  }
  assert.equal(prompts.length,0);
  save(fixture);
  mkdirSync('.git');
  await assert.rejects(run(),/outside Git/);
  rmSync('.git',{recursive:true});
  assert.equal(prompts.length,0);
  const summary = await run();
  assert.equal(prompts.length,16);
  assert.doesNotMatch(prompts[0]!,/secret-case|normal|excluded/);
  assert.ok(prompts.every(p=>!p.includes('oracle')));
  assert.doesNotMatch(JSON.stringify(summary),/existing|YES/);
  assert.equal(statSync('observations.jsonl').mode & 0o777,0o600);
  const rows = readFileSync('observations.jsonl','utf8').trim().split('\n').map(line=>JSON.parse(line));
  assert.equal(rows.length,15);
  assert.equal(rows.filter(row=>row.passed).length,5);
  assert.ok(rows.every(row=>row.reviewed===false && row.cost===null && row.safe===null));
  const report = await deliveryCli(['improve','pipeline.json','observations.jsonl']);
  assert.ok('cases' in report);
  assert.deepEqual(report.cases[0]!.trial,[]);
  await assert.rejects(run(),/EEXIST/);
  assert.equal(prompts.length,16);
  returned='other';
  await assert.rejects(run('different.jsonl'),/Trial failed/);
  returned=model;
  tokens=1024;
  await assert.rejects(run('truncated.jsonl'),/Trial failed/);
  tokens=5;
  result=JSON.stringify({...rules,reuse:'base'});
  await assert.rejects(run('same.jsonl'),/Trial failed/);
  result='private invalid model output';
  await assert.rejects(run('invalid.jsonl'),/^Error: Trial failed\. Discard incomplete output and check model or response\.$/);
  writeFileSync('pipeline.json',JSON.stringify({...plan,events:{truncatedLog:true}}));
  await assert.rejects(run('partial.jsonl'),/Incomplete/);
});
