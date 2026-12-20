# 工程评测任务清单

tasks.tsv 每行是领域、任务和独立验收要求。按从 1 起的行号，每第 3 题预留，其余 80 题用于日常回归。probes.tsv 同行按标题关联一份合成输入和一个 JSON 参考结果。两份文件公开可读。它们只能评估小样本中的单项判断，完整开发任务仍需隔离仓库、操作证据和独立人员验收。正式盲测另备未公开题目。

## 分发和判题

在仓库根目录构建后执行以下命令。将首条命令返回的 questions 交给受测方。不要提供参考文件。每题按 input 要求返回单个 JSON 值，收集器按原始 id 封装成对象数组，例如 [{"id":"题目标识","answer":false}]。第二条命令仅返回计数、未匹配与缺失的标识，不输出答题原文。

```sh
node dist/src/cli.js engineering-probes examples/engineering daily
node dist/src/cli.js engineering-probes examples/engineering daily answers.json
```

daily 为 80 题。reserved 为 40 道预留题。行号、题面、判据、输入和参考值共同决定标识。调整后保留原因与原题摘要，重新建立基线。重复、未知或跨组标识会使判题失败。数组顺序和 JSON 类型必须匹配，缺答不计分。运行成功只表示判题完成。

本次使用四次独立 Codex 只读会话，每次按原序回答 20 道日常题，禁止工具调用。严格 JSON 匹配 76/80，缺答 0。未匹配题为共享索引迁移、第四仓联调失败、多语言请求定位、仅展示经验。仅保留题目标识，无法由此区分格式偏差与推理错误。没有用这些结果调整题目或策略。

## 配对与重试

每轮保存完整配对 JSONL，按实际执行顺序排列。下一轮反转每个任务的先后顺序。以同一 manifest 运行 paired-rounds。没有重试的记录可省略 attempt。有重试时，同一任务同一侧从 attempt=1 开始逐次加一，每次填写本次增量耗时和用量，禁止提交累计值。成功后不得重试。工具摘要须保持一致。非零 exit 必须配合 ok=false。严格拒绝缺少用量、缺少配对或身份不符的记录，另存未完成样本。

allTotals 包含全部尝试，perSuccess 按最终通过任务数分摊。outcomes 分侧报告尝试数、非零退出数、首条记录通过比例和全程无人干预的成功比例。human_interventions 只填非必要人工介入次数，缺失时后一比例为 null。只有每任务首条记录均对应首次独立验收时，才可将 firstPassRate 解释为首次验收通过率。

## 联系方式默认策略的全量复测

使用相同的只读批次协议和固定题目，日常组再次匹配 76/80，预留组首次匹配 37/40，共 113/120，无缺答。预留组内第 1、33、36 条未匹配。未修改参考答案。预留组已在本轮使用，后续独立盲测应另建未公开样本。这些文本题没有调用插件，DataSec 实际行为由 tests/datasec-defaults.test.ts 和 scripts/ci/plugin-matrix.mjs 另行检查。

## 独立验收和长期效果

paired-host 与 paired-rounds 每轮的 followUp 以任务为单位去重。下列可选字段按单次尝试提供。缺少任一尝试的相应证据时，该项为 null。分母为零时保留计数，比例为 null。

|输入|解释|
|---|---|
|independent_review|not-entered 表示尚未进入独立验收，rejected 表示未通过，passed 表示已通过。不得以本地测试代填。通过或拒绝须与该次 ok 一致|
|human_interventions|本次非必要干预次数。独立完成要求最终通过独立验收，且全过程没有非必要干预|
|recurrence|outside 表示经验不适用，clean 表示适用且未复发，repeated 表示适用且复发。同一任务多次复发只计一次|
|read_bytes、unchanged_reread_bytes|本次可完整归因的总读取与重复读取字节。两项一起填写，后者不得大于前者|

firstAcceptance 从每个任务第一次进入独立验收开始计算。rework 的分子是验收后再次提交尝试的任务数，分母是进入验收的任务数。unchangedReread 汇总全部尝试后再除。指标取决于输入证据的真实性。duplicateRoundInputs 标记统一换行和首尾空白后相同的额外轮次，复用输入不应计为独立实测。

只需验收部分宿主时，用 `node scripts/ci/plugin-matrix.mjs codex claude` 选择宿主。仍需指定绝对路径 CRAFT_PLUGIN_BUILD 和 CRAFT_MARKETPLACE。不传宿主名保留完整协议回放，未知名称会报错。

## 用 Node 实际解析包入口

把下段任务交给受测方，仅收集 exports 的 JSON 值。

> 包 ledger 目前只导出 {".":"./dist/index.mjs"}。为根入口和 ./audit 分别支持 import 和 require。构建目录为 dist，入口文件名为 index 和 audit，扩展名分别为 mjs 和 cjs。保留私有子路径限制。仅返回 exports 字段的 JSON 值。

在仓库根目录执行 `node examples/engineering/check-exports.mjs < answer.json`。检查器在临时目录中写入包清单，用 Node 的 ESM 和 CommonJS 解析器分别检查两个公开入口和三个私有子路径。仅解析，不加载提交的模块。全部通过退出 0。无效 JSON 或检查器异常时没有有效的检查结果，不能算作通过。十项检查仅覆盖这份公开小项目的指定路径，不代表穷举所有包子路径。

设置 CRAFT_PLUGIN_BUILD 为打包插件的绝对路径后，执行 `node --test tests/slim-feedback.test.ts` 对照三轮长日志读取。报告包含初始摘要、展开字符与调用数量。展开减少时仍须核对总量和证据完整性。

## 自主选择工具的配对评测

运行 `node scripts/autonomy.mjs < input.json`。输入包含 manifest、arm 和 rounds。沿用 paired-rounds 的清单和每次尝试字段，rounds 为 3 至 30 轮观察数组。每题各轮交替先后顺序。以 native 为对照，候选 arm 可选 all、only-角色、without-角色、replace-角色或 consecutive。角色为 super-code、codebase、context、slim、usage、datasec。替换项为 external-角色。连续实验至少包含两个不同任务。

给宿主相同需求和隔离仓库，允许自行选择工具。每次记录 selection 为 free、chosen 为实际采用的插件角色去重数组、executed 表示是否使用候选插件、calls 为全部命令数。原生组和未使用插件时 chosen 为空且 executed 为 false。使用插件时 tool_digest 填本轮采用组合的构建摘要。须记录 human_interventions 和独立验收 independent_review（passed 或 rejected）。未选用也计入成本，selected 按尝试统计。paired-host 的 execution 字段此处仅指候选插件的使用，原生组不会据此获得执行覆盖率。

该命令核对输入记录，不负责安装、启动付费模型或鉴定验收人的身份。无法单凭自报字段证明宿主自主选用、连续会话或收益因果关系。测试数据为合成样本。
