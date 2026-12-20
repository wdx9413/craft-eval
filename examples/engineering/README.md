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
