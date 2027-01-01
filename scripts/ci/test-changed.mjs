import {execFileSync,spawnSync} from 'node:child_process';
import {mkdirSync,mkdtempSync,readdirSync,readFileSync,rmSync} from 'node:fs';
import {basename,extname,join} from 'node:path';
import {parseArgs} from 'node:util';

const args=process.argv.slice(2);
const {values:{base,list}}=parseArgs({args:args[0]==='--'?args.slice(1):args,options:{base:{type:'string',default:'HEAD'},list:{type:'boolean'}}});
const git=(...args)=>execFileSync('git',args,{encoding:'utf8'});
const tree=git('rev-parse','--verify','--end-of-options',`${base}^{tree}`).trim();
const files=new Set([...git('diff','--no-ext-diff','--no-renames','--name-only','-z',tree,'--').split('\0'),
  ...git('ls-files','--others','--exclude-standard','-z').split('\0')].filter(Boolean));
const suites=readdirSync('tests',{withFileTypes:true}).filter(e=>e.isFile()&&/^[^.].*\.test\.(?:ts|mjs)$/.test(e.name)).map(e=>'tests/'+e.name);
const sources=new Map(suites.map(test=>[test,readFileSync(test,'utf8')]));
const selected=new Set();
for(const file of files){
  if(sources.has(file)){selected.add(file);continue;}
  if(!/\.(?:m?js|ts)$/.test(file))continue;
  const stem=basename(file,extname(file));
  const compiled=file.replace(/\.ts$/,'.js');
  const related=suites.filter(test=>test.startsWith(`tests/${stem}.test.`)||sources.get(test).includes(file)||sources.get(test).includes(compiled));
  // The model path is loaded dynamically, only after trial opt-in. The test replaces the transport.
  if(/^src\/(?:delivery-|model|redaction-port)/.test(file))related.push('tests/delivery-trial.test.ts');
  if(file==='src/cli.ts'||file==='src/delivery-study.ts')related.push('tests/delivery-study.test.ts');
  if(!related.length)throw Error(`No related tests for ${file}. Add a named test or a mapping.`);
  for(const test of related){
    if(!sources.has(test))throw Error(`Missing test: ${test}`);
    selected.add(test);
  }
}
if(!selected.size)throw Error('No related tests. Check the working tree or specify --base <ref>.');
const tests=[...selected].sort();
console.log(tests.join('\n'));
if(!list){
  // Eval tests import both .ts and emitted .js paths. Never clean or reuse an existing release build.
  mkdirSync('coverage',{recursive:true});
  const directory=mkdtempSync(join('coverage','eval-'));
  const build=join(directory,'build'),report=join(directory,'lcov.info');
  try{
    const compiler=join(import.meta.dirname,'../../node_modules/typescript/bin/tsc');
    if(tests.some(test=>test.endsWith('.ts')))execFileSync(process.execPath,[compiler,'-p','tsconfig.json','--outDir',build,'--noEmitOnError','--sourceMap'],{stdio:'inherit'});
    const targets=tests.map(test=>test.endsWith('.ts')?join(build,test.replace(/\.ts$/,'.js')):test);
    // Exclude test sources, not production scripts named test-*.mjs.
    const run=spawnSync(process.execPath,['--enable-source-maps','--test','--test-concurrency=2','--experimental-test-coverage','--test-coverage-exclude=tests/**',
      '--test-reporter=spec','--test-reporter-destination=stdout','--test-reporter=lcov',`--test-reporter-destination=${report}`,...targets],{stdio:'inherit'});
    if(run.error)throw run.error;
    process.exitCode=run.status??1;
    if(!process.exitCode)console.log(`Related tests only. Check Git diff coverage separately: ${report}`);
  }finally{rmSync(build,{recursive:true,force:true});}
}
