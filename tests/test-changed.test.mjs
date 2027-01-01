import assert from 'node:assert/strict';
import {execFileSync,spawnSync} from 'node:child_process';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';

test('daily Eval selects direct compiled imports, the dynamic model trial and edited tests without changing prepublish checks',t=>{
  const {scripts}=JSON.parse(readFileSync(join(import.meta.dirname,'../package.json'),'utf8'));
  assert.equal(scripts.prepublishOnly,'npm run test:full');
  assert.match(scripts['test:full'],/npm run build .*dist\/tests\/\*\.test\.js .*test:coverage:web-research/);
  const cwd=mkdtempSync(join(tmpdir(),'eval-diff-'));
  t.after(()=>rmSync(cwd,{recursive:true,force:true}));
  const git=(...args)=>execFileSync('git',args,{cwd,encoding:'utf8'}).trim();
  const write=(file,body='')=>writeFileSync(join(cwd,file),body);
  git('init','-q');mkdirSync(join(cwd,'tests'));mkdirSync(join(cwd,'src'));
  write('src/model.ts');write('tests/direct.test.ts',"import '../src/model.js';");
  write('tests/delivery-trial.test.ts');write('tests/unrelated.test.ts');git('add','.');
  const base=git('write-tree');
  const list=()=>spawnSync(process.execPath,[join(import.meta.dirname,'../scripts/ci/test-changed.mjs'),'--list','--base',base],{cwd,encoding:'utf8'});
  assert.notEqual(list().status,0);
  write('src/model.ts','changed');git('add','src/model.ts');write('tests/new.test.ts');
  const result=list();assert.equal(result.status,0,result.stderr);
  assert.deepEqual(result.stdout.trim().split(/\r?\n/),['tests/delivery-trial.test.ts','tests/direct.test.ts','tests/new.test.ts']);
  write('src/unmapped.ts');assert.match(list().stderr,/No related tests/);
  write('package.json',JSON.stringify({type:'module'}));
  // The fixture is removed before the outer Node runner finishes resolving nested source maps.
  write('tsconfig.json',JSON.stringify({compilerOptions:{target:'ES2022',module:'NodeNext',rootDir:'.',strict:true,inlineSources:true,
    typeRoots:[join(import.meta.dirname,'../node_modules/@types')],types:['node']},include:['src/sample.ts','tests/smoke.test.ts']}));
  mkdirSync(join(cwd,'dist'));write('dist/kept','release');git('add','.');
  const runBase=git('write-tree');
  const env={...process.env};delete env.NODE_TEST_CONTEXT;
  const run=()=>spawnSync(process.execPath,[join(import.meta.dirname,'../scripts/ci/test-changed.mjs'),'--base',runBase],{cwd,encoding:'utf8',env});
  write('src/sample.ts','export const sample:number=42;');
  write('tests/smoke.test.ts',`import test from 'node:test';import assert from 'node:assert/strict';import {sample} from '../src/sample.js';
    test('compiled smoke',()=>assert.equal(sample,42));`);
  write('tests/check.test.mjs',"import test from 'node:test';test('source smoke',()=>{});");
  const passed=run();assert.equal(passed.status,0,passed.stdout+passed.stderr);
  assert.match(passed.stdout,/compiled smoke/);assert.match(passed.stdout,/source smoke/);
  const report=passed.stdout.match(/coverage separately: (.*)/)[1].trim();
  assert.match(readFileSync(join(cwd,report),'utf8'),/SF:src[\\/]sample\.ts/);
  assert.equal(existsSync(join(cwd,report,'..','build')),false);
  write('src/sample.ts','export const sample:number=0;');
  const failed=run();assert.equal(failed.status,1);assert.match(failed.stdout,/compiled smoke/);
  assert.equal(readFileSync(join(cwd,'dist','kept'),'utf8'),'release');
});
