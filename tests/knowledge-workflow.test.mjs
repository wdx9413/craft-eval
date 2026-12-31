import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cap = fileURLToPath(new URL('../../craft-capability/', import.meta.url));
function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'craft-knowledge-'));
  t.after(() => rmSync(home, {recursive:true, force:true}));
  const root = join(home, 'sample');
  mkdirSync(root);
  function run(tool, args=[], status=0) {
    const file = tool === 'ctx' ? 'craft-context/dist/cli.js' : 'craft-super-code/scripts/'+tool+'.mjs';
    const p = spawnSync(process.execPath, [join(cap,file), ...args,'--json'], {
      cwd:root, env:{HOME:home,PATH:process.env.PATH}, encoding:'utf8'
    });
    assert.equal(p.status,status,p.stderr || p.stdout.slice(0,240));
    return status===2 ? p.stdout+p.stderr : JSON.parse(p.stdout);
  }
  return {root,run};
}
for (const [file,lang] of [['pom.xml','java'],['pyproject.toml','python'],['tsconfig.json','typescript']]) {
  test('只读接入 '+lang,t=>{
    const {root,run}=fixture(t);
    writeFileSync(join(root,file),'{}');
    const report=run('classify');
    assert.ok(report.project.stack.languages.some(name=>name.includes(lang)));
    assert.deepEqual(readdirSync(root),[file]);
  });
}
test('单项配置独立回退，任务指定值优先',t=>{
  const {root,run}=fixture(t);
  mkdirSync(join(root,'.super-code'));
  writeFileSync(join(root,'.super-code/policy.json'),JSON.stringify({coverage:{lineThreshold:91}}));
  assert.deepEqual(run('classify').thresholds,{lineThreshold:91,branchThreshold:85});
  assert.deepEqual(run('classify',['--coverage-risk','critical']).thresholds,{lineThreshold:100,branchThreshold:100});
  assert.deepEqual(run('classify',['--line-threshold','95','--branch-threshold','87']).thresholds,
    {lineThreshold:95,branchThreshold:87});
});
test('档案按来源复核，草稿不作为事实',t=>{
  const {root,run}=fixture(t);
  const file=join(root,'README.md');
  const rule='退款前必须验证订单状态';
  writeFileSync(file,rule);
  run('ctx',['note','--summary','待确认的退款例外']);
  assert.equal(run('ctx',['review']).items.length,1);
  const args=['note','--subject','domain','--summary',rule,'--path','README.md','--conclusion',rule,
    '--boundary','所有退款请求','--verify','核对仓库业务规则原文','--verified','--force-new'];
  run('ctx',args);
  assert.equal(run('ctx',['profile']).items.length,1);
  writeFileSync(file,'该规则已撤销');
  assert.equal(run('ctx',['profile']).items.length,0);
  assert.equal(run('ctx',['search','退款']).items.length,0);
  assert.equal(run('ctx',['review']).items.length,2);
});

test('未确认偏好、团队写入和无来源结论不能成为事实',t=>{
  const {run}=fixture(t);
  const fact=['--summary','All refunds require approval','--conclusion','All refunds require approval',
    '--boundary','all tasks','--verify','I checked it','--verified'];
  const result=run('ctx',['upsert','--member','knowledge','--kind','rule',...fact]);
  assert.equal(result.entry.trustState,'draft');
  assert.equal(run('ctx',['search','refunds']).items.length,0);
  assert.equal(run('ctx',['profile']).items.length,0);
  assert.match(run('ctx',['upsert','--member','memory','--kind','preference','--task','one',...fact],2),/confirm-user/);
  assert.match(run('ctx',['note','--scope','team',...fact],2),/confirm-share/);
  assert.equal(run('ctx',['search','refunds','--task','two']).items.length,0);
});

test('契约和数据变更需要关联文档，普通路径不误报',t=>{
  const {run}=fixture(t);
  const targets=file=>run('classify',['--files',file]).project.impact.targets;
  assert.ok(targets('src/order.proto').includes('contracts'));
  assert.ok(targets('db/table.sql').includes('data'));
  assert.deepEqual(targets('src/capital.ts'),[]);
  assert.deepEqual(targets('README.md'),[]);
});

test('关联源变化和只改日期不能证明文档更新',t=>{
  const {root,run}=fixture(t);
  const git=(...args)=>assert.equal(spawnSync('git',args,{cwd:root}).status,0);
  git('init','-q');
  const write=(name,body)=>writeFileSync(join(root,name),body);
  write('rules.ts','export const max=5');
  const doc='[来源](rules.ts)\n最多五次\nLast verified: ';
  write('README.md',doc+'2026-01-01');
  git('add','.');
  git('-c','user.name=Test','-c','user.email=local','-c','commit.gpgSign=false','commit','-qm','baseline');
  write('rules.ts','export const max=6');
  const audit=run('docs-drift',[],1);
  assert.ok(audit.findings.some(f=>f.kind==='source-changed'));
  write('README.md',doc+'2026-12-01');
  assert.ok(run('docs-drift',[],1).findings.some(f=>f.kind==='missing-document-update'));
  write('README.md',doc.replace('五','六')+'2026-12-01');
  assert.deepEqual(run('docs-drift').updated,['README.md']);
});

test('CI 下限和配置变动在同一任务内生效',t=>{
  const {root,run}=fixture(t);
  mkdirSync(join(root,'.super-code'));
  const policy = value=>writeFileSync(join(root,'.super-code/policy.json'),
    JSON.stringify({coverage:{branchThreshold:value},ci:{coverage:{lineThreshold:94}}}));
  policy(83);
  const args=['--task-id','check','--mode','manual','--files','app.js','--acceptance','订单查询','--line-threshold','81'];
  const plan=run('classify',[...args,'--gate','plan','--approve-plan']);
  assert.deepEqual(plan.thresholds,{lineThreshold:94,branchThreshold:83});
  assert.equal(plan.configuration.sources.lineThreshold,'ci.coverage');
  policy(80);
  const audit=run('classify',[...args,'--gate','acceptance','--verify-exit','0'],1);
  assert.equal(audit.action,'BLOCKED');
  assert.match(audit.blockingReason,/配置/);
});

test('仓内规则独立于个人存储，目录规则按路径发现',t=>{
  const {root,run}=fixture(t);
  mkdirSync(join(root,'orders'));
  writeFileSync(join(root,'orders','AGENTS.md'),'订单操作不得跳过幂等检查');
  writeFileSync(join(root,'README.md'),'检查命令为 node --test');
  run('ctx',['note','--summary','待确认的例外']);
  rmSync(join(root,'.craft'),{recursive:true,force:true});
  const report=run('classify',['--files','orders/index.ts']);
  assert.deepEqual(report.project.knowledge,['orders/AGENTS.md','README.md']);
  assert.equal(report.project.context,'unverified');
  assert.ok(report.checks.includes('验证'));
});

test('问题与模块档案支持查看、修订与回读',t=>{
  const {root,run}=fixture(t);
  const save=(subject,summary,...extra)=>run('ctx',['note','--subject',subject,'--summary',summary,
    '--path','orders.md','--force-new',...extra]);
  writeFileSync(join(root,'orders.md'),'订单创建必须幂等');
  const first=save('issue','重复提交订单');
  const second=save('module','订单创建必须幂等','--verified','--conclusion','订单创建必须幂等',
    '--boundary','创建订单','--verify','核对订单说明');
  const revised=save('issue','重复提交已有回归场景','--action','update','--target',first.entry.id,'--expected-revision','1');
  assert.equal(revised.entry.revision,2);
  assert.equal(run('ctx',['show',first.entry.id]).entry.summary,'重复提交已有回归场景');
  assert.equal(run('ctx',['profile','--path','orders.md']).items[0].id,second.entry.id);
  assert.equal(run('ctx',['review']).items[0].subjectType,'issue');
});

test('故意遗漏场景或实现文件不得通过计划检查',async()=>{
  const {organize}=await import('../../craft-capability/craft-super-code/scripts/lib/delivery-plan.mjs');
  const task={acceptanceItems:['查询订单','拒绝重复提交'],scopeFiles:['order.js','test-order.js']};
  const item={id:'orders',goal:'验证创建订单约束',check:'运行订单入口检查',needs:[],
    scenarios:task.acceptanceItems,files:task.scopeFiles};
  assert.throws(()=>organize(task,[{...item,scenarios:['查询订单']}]),/遗漏验收场景/);
  assert.throws(()=>organize(task,[{...item,files:['order.js']}]),/遗漏范围内文件/);
  assert.equal(organize(task,[item]).length,1);
});

test('作者不能冒充独立产品验收者',async t=>{
  const {root,run}=fixture(t);
  const git=(...args)=>assert.equal(spawnSync('git',args,{cwd:root}).status,0);
  git('init','-q');
  git('-c','user.name=Test','-c','user.email=local','-c','commit.gpgSign=false','commit','--allow-empty','-qm','baseline');
  run('classify',['--task-id','orders','--gate','plan','--mode','manual','--approve-plan',
    '--files','order.js,test-order.js','--acceptance','创建订单']);
  writeFileSync(join(root,'order.js'),'export const count=1;');
  writeFileSync(join(root,'test-order.js'),'import assert from "node:assert";assert.equal(1,1);');
  // Keep classification, implementation and QA in the same isolated home.
  const deliver=(action,rows,status=0)=>run('craft-delivery',[action,'--task-id','orders',
    '--actor','author','--data',JSON.stringify(rows)],status);
  const row={item:'创建订单',files:['order.js'],tests:['test-order.js'],entry:'调用创建入口',expected:'订单数量加一'};
  assert.equal(deliver('map',[row]).recorded,'map');
  assert.match(deliver('qa',[{item:row.item,result:'pass'}],2),/Independent actor/);
});

test('同名文件跨仓隔离，来源撤销会影响派生规则',t=>{
  const {root,run}=fixture(t);
  const rule='创建订单需要确认结果';
  writeFileSync(join(root,'rules.md'),rule);
  const args=['--summary',rule,'--conclusion',rule,'--boundary','所有订单','--verify','查阅规则','--verified'];
  const source=run('ctx',['note','--subject','domain','--path','rules.md',...args]);
  run('ctx',['upsert','--member','knowledge','--kind','rule','--derives-from',source.entry.id,'--force-new',...args]);
  assert.equal(run('ctx',['profile']).items.length,2);
  const other=fixture(t);
  writeFileSync(join(other.root,'rules.md'),rule);
  assert.equal(other.run('ctx',['profile']).items.length,0);
  rmSync(join(root,'rules.md'));
  assert.equal(run('ctx',['review']).items.length,2);
  assert.equal(run('ctx',['profile']).items.length,0);
});
