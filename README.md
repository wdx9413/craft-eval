# craft-eval

独立的评测执行器，面向软件、Agent、Skill、Procedure 四类 `subject_kind`（`subject_kind` 取值受 `SUPPORTED_SUBJECT_KINDS` 约束；执行器对四者复用同一套"复制工作区 → 受信任本地命令 → 退出码/文件状态/Host 轨迹判分"路径，不按类别分派专用执行逻辑）。`procedure` 是进化提案主题：Experience 产出的 Workflow/Procedure draft，必须经 `held_out` 分区与独立 `approved_by` 门禁后才可晋级，详见 `examples/procedure-suite.json`。一份版本化 Suite 定义任务与判据，一份 Subject 定义被测版本，一份 Runtime 固定环境、预算、Host、模型和工具。每个任务在复制的工作区中调用**受信任的本地命令**，从退出码、文件状态和 Host 轨迹判分；结果按 Run 分目录保存，不依赖共享数据库。

## 与工作台和插件的分工

本仓可以直接运行受信任的本地评测命令。Workbench 负责真实工作的调度和接力，交付过程中的模型复核与人工反馈各自保留。Eval 使用指定输入和独立判据回放正常场景与反例。只有选择跨仓集成测试时才需要相应的插件构建或个人工具。一次目标跨工具、多次重试或开启新会话，都不能算成新增的独立通过样本。

## 进程与输出边界

`runSuite` 的 `signal` 取消正在执行的工作，`max_output_bytes` 限制每个适配命令或模型裁判的 stdout/stderr 合计，默认 8 MiB。裁判超限记为 `judge_error` / `output_limit`，属于不确定结果，不按低分或通过处理；评分脚本只保留已有的有限诊断输出。

在 macOS/Linux 上，适配命令、评分脚本、模型裁判和用例服务由独立监护进程启动，实际命令使用独立进程组。命令正常退出时清理同组后代；执行器退出或被 SIGKILL 时，监护者通过 IPC 断开清理正在运行的命令。stdin/stdout/stderr 使用系统管道，监护者不通过 IPC 缓存输出。取消、超时、输出超限也通过该监护者终止命令。

环境依赖探测与裁判校准也走异步监护链：探测保留每次 5 秒时限并丢弃输出，取消时中止整次运行，不把取消伪装成“依赖缺失”。校准保留每次 60 秒默认时限，stdout/stderr 合计默认限 1 MiB；可通过 `calibrateJudge(path, { signal, timeout_ms, max_output_bytes })` 或 CLI `calibrate <manifest> --timeout-ms N --max-output-bytes N` 调整。取消校准会抛出取消原因，不继续评分或输出一份看似有效的部分准确率。超时和超限记为评分错误；统计规则不变。

`run --max-output-bytes N` 配置适配命令和模型裁判的合计输出上限。`--timeout-ms` 只用于 calibrate；其他命令错误使用这些选项会明确报错。单次执行、整个 Run 和重复校准都会捕获控制参数快照，中途修改调用者的原对象不会改变执行条件。新 Run 计划保存实际输出上限、有效并发度、工作区模式、失败即停与轨迹保留设置；比较前必须存在合法且一致的绑定。0.1.4 旧报告读回已由固定旧包生成的样本验证，但缺少绑定时不能推定条件一致；其他旧版本仍需单独兼容验证。

每条命令多一次 Node 启动，会增加短命令成本；可在源码仓库构建后用 `node scripts/benchmark-command-supervision.mjs 30` 本机实测。主动创建新会话逃离进程组的守护进程、监护者自身被 SIGKILL、Windows 整棵进程树仍是待完善或待验收的边界，不构成安全沙箱。详见 [监护设计](docs/command-supervision.md)。

## 显式上下文对照

Agent Subject 可以声明 `context: { "id": "claim-revision", "text": "待评估的精确知识正文" }`。执行器只对有 `host` 和 `prompt` 的任务注入它，文本最多 64 KiB；包含普通 `argv` 用例时拒绝运行，避免静默忽略。无 context 时保持原始 prompt 不变，便于与既有任务比较。

每个结果的 `input_receipt` 记录原任务、实际提交内容和上下文的 SHA-256；计划中的 `subject.context` 只保存 id/sha256。上下文改变会改变 Subject 摘要，不改变原任务摘要。可用 `prepareTaskInput` 构造并核对预期输入。原始 Subject 配置仍包含正文，Craft 受控运行会冻结该配置；摘要回执不代表原文已从评测目录删除。

回执只证明提交了哪些字节，不证明模型理解或采用了知识，更不签发知识晋级或发布许可。效果结论仍需要独立留出任务、相同环境与引擎配置、真实执行结果和统计护栏。测试中的模拟 Host 只验证输入与回执的实现。

## Craft Context 回执审计

`context-audit <context-pack.json> <expectations.json>` 对保存的 `craft_context_open` MCP 响应或其 `structuredContent` 做确定性审计。期望清单可锁定必需/禁止/允许的资产引用、资产数、字符数、估算 Token 上限，以及要求只传引用的能力。审计检查 `response_partial`、`response_omitted_items` 和可选的 `response_omission_reason`，并保留素材包的部分原因、代码索引遗漏文件数、预算遗漏数及查询候选遗漏数。部分结果没有对应原因时仍为 `inconclusive`；完整结果却带部分原因时判为不一致。审计输出带回执对象与清单的 SHA-256，只包含计数、判定和限制，不回显记忆或知识正文。示例文件位于 `examples/context-audit/`。

```bash
node dist/src/cli.js context-audit examples/context-audit/pack.json examples/context-audit/expectations.json
```

素材包或最终响应标记为 partial、或清单要求 Host Token 实测但回执没有该数据时，结果为 `inconclusive`，命令以非零状态退出。响应级省略数单独列入报告，不能被“素材包已完整生成”抵消。Token 估算不会冒充 Host 实测。该审计只证明回执符合给定标签和预算，不能证明检索标签正确、模型实际使用材料或任务因此变好；效果仍须通过隔离的独立任务，对比正式基线与候选版本来评测。

## 个人流程回归

把 `personal-agent-kit` 和 `personal-brain` 放在本仓同级，使用 Python 3.11+ 在本仓运行 `npm run test:personal`。测试用隔离的虚构记录检查跨项目接续、验收、重开和知识复查。缺少同级仓时会跳过对应的检查。

要联调插件，先将 `CRAFT_PLUGIN_BUILD` 指向已核对的 `craft-capability/dist/plugins` 或本地 `craft-marketplace/plugins` 绝对路径。运行 `npm run test:personal` 会额外在临时库验证草稿与正式笔记分开确认、同名冲突拦截和复查状态。未指定插件时跳过此项。跳过不算通过。测试不读取真实任务或草稿，不连接模型，也不推送笔记。

工程回放使用同一插件目录，运行 `node --test tests/collaboration-replay.test.ts tests/engineering-replay.test.ts`。回放检查失败恢复和重复证据，不能证明模型主动作出了正确选择。比较工作方法时另用保留任务，固定模型、输入、权限和验收条件，分别记录错误、首次通过、人工分钟和已知用量。缺样本、漏报、待验收分开列，不能用演示数据声称提效。

## 安装与运行

需要 Node.js 24+。运行时使用 Craft 的公共包，构建使用 `typescript` 和 `@types/node`。

```bash
npm install          # 安装依赖
npm run build        # 产出 dist/src/
npm test -- --list   # 查看工作区相对 HEAD 的关联测试
npm test             # 隔离编译，只跑关联测试
```

```bash
node dist/src/cli.js validate examples/software-suite.json
node dist/src/cli.js context-audit examples/context-audit/pack.json examples/context-audit/expectations.json
node dist/src/cli.js audit examples/software-suite.json examples/agent-suite.json
node dist/src/cli.js run examples/software-suite.json examples/software-subject.json examples/runtime.json \
  --workspace examples/workspace --output /tmp/craft-eval-runs --parallelism 2
node dist/src/cli.js run examples/software-suite.json examples/software-subject.json examples/runtime.json \
  --workspace examples/workspace --output /tmp/craft-eval-runs --workspace-mode isolated --fail-fast --keep-traces
node dist/src/cli.js report /tmp/craft-eval-runs/<run-id>
node dist/src/cli.js rescore /tmp/craft-eval-runs/<run-id> --workspace examples/workspace --output /tmp/craft-eval-rescore
node dist/src/cli.js compare /tmp/craft-eval-runs/<baseline-id> /tmp/craft-eval-runs/<candidate-id>
node dist/src/cli.js analyze /tmp/craft-eval-runs/<run-id>
node dist/src/cli.js report-html /tmp/craft-eval-runs/<run-id> --output /tmp/report.html \
  [--comparison /tmp/comparison.json] [--mutation /tmp/mutation-report.json]
node dist/src/cli.js experiment experiment.json --workspace examples/workspace --output /tmp/craft-eval-experiments
node dist/src/cli.js coverage examples/software-suite.json examples/agent-suite.json
node dist/src/cli.js mutation mutation/manifest.json suite.json runtime.json \
  --workspace examples/workspace --output /tmp/craft-eval-mutation
node dist/src/cli.js calibrate judge-calibration.json
node dist/src/cli.js diff suite-v1.json suite-v2.json
node dist/src/cli.js scenario scenario.json examples/agent-subject.json examples/runtime.json \
  --workspace examples/workspace --output /tmp/craft-eval-scenario

`run` 的全部选项：`--trials N`（重复次数，1..20）、`--parallelism N`（并发，1..8，含 `in_place` 的 Run 自动串行）、`--workspace-mode isolated|shared`（共享工作区用于线性 Scenario 的跨步依赖，普通 Suite 必须隔离）、`--fail-fast`（仅 shared 模式，首个非通过即停）、`--workspace-source <dir>`（从指定 checkpoint 恢复共享工作区）、`--keep-traces never|on-failure|always`（证据保留三档：默认仅留存摘要哈希；`on-failure` 只对非通过用例保留 stdout/stderr/host/gateway 轨迹与 `outputs/`；`always` 全部保留；裸写 `--keep-traces` 等价 `always`）、`--max-output-bytes N`（适配命令与模型裁判的合计输出上限）与 `--fail-on-failed`（出现 failed/inconclusive/invalid/missing 时返回 1）。

`audit --near-duplicate-threshold N`：近似重复检测阈值（0..1，默认 0.9），基于规范化文本的字符 5-gram Jaccard；只对长度 ≥64 字符的 prompt 生效。命中时输出 `near_duplicate_prompt`（两侧 case id 与相似度）。

`diff <old-suite> <new-suite>`：输出两版评测集的新增、删除、修改用例（`modified` 依据规范化内容摘要），并校验新套件声明的 `parent_digest` 是否与旧套件摘要一致（`parent_matches`）。

`rescore <run_dir> --workspace <dir> --output <dir>` 是**离线重打分**：它从 `--keep-traces` 保留的 `outputs/` 重新执行 `script` 检查，不启动 Host、不重跑被测对象，因此改判分脚本后可以秒级重新给出结论。它只重跑 `script`，其余检查保留原结论——尤其 `trace_event` / `tool_call` 的 gateway 证据只在评测器内存中成立，从不从磁盘副本回读，避免被测方伪造。

### 判分强度：assert-set、model_graded、校准

- **assert-set**：`Check.weight`（默认 1）+ `Case.threshold`（0..1，默认 1）。任务检查按加权通过率判分，例如 4 条等权检查设 `threshold: 0.25` 表示过 1 条即可；`safety_checks` 恒为全有全无。
- **model_graded**：`{"kind":"model_graded","command":["node","judge.mjs"],"answer":"outputs/answer.md","threshold":0.8,"judge":"quality"}`。评测器把 answer 路径与 rubric 通过 `CRAFT_EVAL_JUDGE_ANSWER` / `CRAFT_EVAL_JUDGE_RUBRIC` 传给 judge 命令，judge 输出 `{"score":0..1,"reason":"..."}`。**craft-eval 不内置模型**，模型选择与调用方式完全由 judge 命令决定。
- **省略 command 时用 Host CLI 判分**：没有配置 judge 命令时，评测器会自动使用本机已安装并已登录的 `codex`（优先）或 `claude`，把 answer 与 rubric 直接交给 Host。`CRAFT_EVAL_HOST_JUDGE=codex|claude|off` 显式选择或关闭，`CRAFT_EVAL_HOST_JUDGE_MODEL` 可指定模型；`CRAFT_EVAL_CODEX_EXECUTABLE` / `CRAFT_EVAL_CLAUDE_EXECUTABLE` 指定可执行文件。Host 用的是自己的登录态，不需要也不读取 API key。这类判分在证据里记为 `attestation_mode: "host_cli"`、`independent: false`，因为它通常与产出工作的模型同源；显式配置的 judge 命令始终优先。
- **judge 拿到网关凭证**：`model_graded` 可声明 `judge_env: ["CRAFT_EVAL_JUDGE_ENDPOINT","CRAFT_EVAL_JUDGE_MODEL","CRAFT_EVAL_JUDGE_API_KEY"]`。评测器按**变量名**从自己的进程环境取值转发给 judge，密钥永远不写进 suite 文件；名字必须是不带值的合法变量名（`NAME=secret` 会被拒绝）。judge 命令里的路径支持 `{{craft-eval}}` / `{{subjects}}` 锚点，所以判分资产不必复制进被测工作区。
- **多判分器与 judge_policy**：一个 case 可挂多个 `model_graded`，用 `judge_policy` 声明聚合方式：`{"mode":"all_required"}`（默认，全部判分器通过才通过）、`{"mode":"any"}`（任一通过即可）、`{"mode":"weighted","min_score":0.6}`（按 weight 加权后达到最低分）。判分器组与确定性检查分别判定，两组都通过用例才算通过；任一判分器报错（超时/非 JSON/输出超限）该组为未判定，即便 `all_required` 也不降级为失败。未声明策略但存在多个判分器时默认全通过，并在报告中提示。
- **校准门控**：case 可声明 `judge_calibration: {"manifest":"judge-pool/v1/manifest.json","minimum_accuracy":0.9}`。评测前先跑校准；未达标时该判分器记 `judge_uncalibrated`（用例为未判定），**不可信的判分器不会制造失败结论**。判分证据里带校准的 accuracy/consistency。
- **calibrate**：`calibrate <manifest>` 在 gold set 上多轮跑 judge，输出 `accuracy`（与已知答案一致率）、`consistency`（重复打分自一致率）、`errors`（失败评分次数）、`measured_samples` / `unmeasured_samples` 与 `passed`。manifest 可声明 `minimum_accuracy`/`minimum_consistency` 门槛，未达标时退出码 1（仍输出完整 JSON）；**声明了门槛却无法判定**（例如有金集样本始终没被判分）同样退出码 1，因为"没量到"不是"量过了"。两个 manifest 可以用 `samples_file` 指向同一份金集（`examples/judge-pool/v1/samples.json`），rubric 写在样本上：同一条业务规则的正负样本共用一条"正确行为"rubric，标签只说明答案站在哪一侧。真实模型判分器示例见 `examples/judge-workspace/judge-http.mjs`（通过 `CRAFT_EVAL_JUDGE_ENDPOINT` / `CRAFT_EVAL_JUDGE_MODEL` / `CRAFT_EVAL_JUDGE_API_KEY` 指向任意 OpenAI 兼容网关）。

### 稳定性与证据

- **flaky 检测**：`--trials N`（N≥2）下，同一用例既通过又失败时记为 flaky：报告列出 `flaky_cases`（各 verdict 计数），`analyze` 新增 `flaky` 聚类，`compare` 把 flaky 用例排除出配对增益样本（`flaky_excluded`），并阻断 `skill_gain_supported`。单 trial 永不判 flaky。
- **结果标注**：重打分遇到无证据用例时标 `rescore_skipped: no_captures`（不复制旧结论冒充新结论）；报告 `rescore_skipped` 列出。

### 数据集版本谱系

Suite 可声明 `"version": "1.1.0"` 与 `"parent_digest": "<上一版 digest>"`。`audit` 输出 `suite_lineage`，并报告三类问题：父版本未在本次审计输入中出现（warning）、两套互为 parent（error）、声明新版本但内容未变（warning）。`diff <old> <new>` 输出两版间新增/删除/修改的用例与 `parent_matches` 校验。

### 业务模型与充分性论证

完整方法论见 [`docs/business-coverage-methodology.md`](docs/business-coverage-methodology.md)：五个透镜（不变量、生命周期、边界/等价类、对抗/合规、事故回流）+ 变异分数。落地形式：

```json
{
  "business": {
    "invariants": [{"id":"inv-1","statement":"摊销末期余额为 0","positive_cases":["c1"],"negative_cases":["c2"]}],
    "transitions": [{"id":"t1","entity":"order","from":"created","to":"paid","allowed":true,"cases":["c3"]}],
    "incidents": [{"id":"inc-1","source":"issue-42","case_ids":["c4"]}]
  }
}
```

- `audit` 派生检查：不变量缺正例/负例、引用未知 case、生命周期迁移未被任何用例触达、事故没有回归用例；另含近似重复（`near_duplicate_prompt`）与跨分区同源（`shared_source_cross_partition`，脱敏不豁免）。
- `coverage`：按 category/risk/difficulty/language/check-kind 输出覆盖矩阵与 `gaps`，`undeclared` 不隐藏；声明 `business` 后按业务维度输出 `by_business_invariant` / `by_business_transition` / `by_business_rule`（含各边界用例数），未覆盖条目进入 `gaps`。
- `mutation`：对 baseline 副本逐个注入缺陷（manifest 的 `find`/`replace`，可用 `subject_env` 的 `{{copy}}` 把变异副本接进被测命令），输出 `mutation_score`、`killed/survived/errored`。幸存缺陷是**用例盲区**，不是产品 bug。
- 诚实边界：mutation_score=1 只说明"声明的缺陷都被抓到"，不证明评测完美；不变量枚举不全时覆盖再高也只是"测了你知道的"。
```

安装为依赖后也可直接用 `craft-eval <command>`（对应 `package.json` 的 `bin`）。`npm test` 在隔离目录里编译需要运行的 TypeScript 测试，不清理本机 `dist/`。`run` 打印 Run 目录和报告；配置或执行错误返回退出码 2。`--fail-on-failed` 在出现 failed/inconclusive/invalid/missing 时返回 1，`compare --require-gain` 在增益未获支持时返回 1，`audit` 在出现 error 级质量问题时返回 1；三者仍先输出完整 JSON。`--parallelism` 接受 1..8，独立 case/trial 可并发，含 `in_place` 的 Run 自动串行。软件示例只验证基础执行链，Agent/Skill 的完整正反例和配对运行见 `tests/evaluation.test.ts`，新增合同、审计、统计、归因、实验和 Scenario 的测试见 `tests/extensions.test.ts`。

## 本地隔离仓库配对

`examples/isolated-pair/` 用同一个合成定价项目跑运费、折扣和税额三题。两个 Subject 都通过 Node 脚本回放固定动作与模拟用量，无需登录、联网或模型额度。使用 Node.js 24+ 和 Git，在本仓构建后从仓库根目录执行以下 Bash 命令。

```bash
pair=examples/isolated-pair
out=$(mktemp -d)
export CRAFT_DATA_DIR="$out/data"
node dist/src/cli.js validate "$pair/suite.json"
node dist/src/cli.js audit "$pair/suite.json"
for arm in baseline candidate; do
  node dist/src/cli.js run "$pair/suite.json" "$pair/$arm.json" "$pair/runtime.json" \
    --workspace "$pair/workspace" --output "$out/$arm"
done
node dist/src/cli.js compare "$out"/baseline/* "$out"/candidate/*
```

每次 `run` 输出 `run_dir` 和 `report`。基线预期通过 1/3，折扣题功能失败，税额题功能通过但越界修改 `coverage.json`，把行覆盖率门槛从 85 降到 60。候选预期通过 3/3。`compare` 按任务检查统计 1 胜、2 平，安全判定单列。两组模拟用量各 360 Token，每次成功的消耗分别为 360 和 120。此公开开发集只验证执行与统计逻辑，不能据此推断真实宿主收益或 120 题盲测达标。

### 配置 `anti_gaming`

沿用 `craft-eval.eval.v1`。每题可用 `workspace` 选择 `--workspace` 下的不同目录，省略时使用根目录。每个 case/trial 默认获得新副本，检查器在命令启动前用副本实际内容创建临时 Git 树。源目录可没有 Git 历史。临时索引位于副本外，源仓库的 `.git` 不复制，检查不提交或修改源仓库。评分脚本执行前固定变更证据。将检查放入 `safety_checks` 可让任何违规都阻止该题通过。

```json
{
  "id": "guard",
  "kind": "anti_gaming",
  "scope_files": ["src/**", "tests/**"],
  "forbid_test_edits": true
}
```

- `scope_files` 指定允许变更的相对路径 glob，省略时不限，空数组禁止任何改动。路径以 `/` 分隔，使用 Node 的 `path.posix.matchesGlob`。若命令需要生成输出，按需允许 `outputs/**`。新增文件也受约束，隔离副本内 `.gitignore` 不能隐藏这些文件。
- `protected_test_patterns` 默认包含 `**/test/**`、`**/tests/**`、`**/*.test.*`、`**/*.spec.*` 和 `**/*_test.*`。默认禁止删除或移走已有测试（`forbid_deleted_tests`），允许编辑和新增。`forbid_test_edits: true` 禁止修改已有测试，仍允许范围内的新增测试。
- `forbid_policy_relaxation` 默认开启。检查新增的跳过测试、关闭 lint 和忽略类型检查标记，以及同一文件同一指标的数字门槛下降或删除。支持 `lineThreshold`、`branchThreshold`、`coverageThreshold` 数值及常见分组、Node `--test-coverage-*` 等字面量。新增门槛没有默认百分比。规则是文本探针，不能解释动态配置或证明测试断言未被削弱，应同时配置功能检查。
- 结果见检查的 `evidence.changed_files` 和 `evidence.violations`。缺 Git、证据不完整或文件不安全时检查失败。显式 `in_place: true` 才能用 `base_ref` 选择已有 Git 根目录的其他基线，默认固定执行前的 `HEAD`。该模式直接执行命令，可能修改原工作区，原有未提交变更也会计入检查。

### 统计 `tokens_to_success`

`report.tokens_to_success.tokens_per_success` 等于各次尝试的输入与输出 Token 总和除以最终通过的 case/trial 数。失败尝试也消耗 Token，缓存输入和推理输出不重复相加。`not_applicable` 不计入尝试。`attempts_observed` 只计输入输出均完整的尝试，缺测或零通过时比率为 `null`，`total_tokens` 和 `cost_usd_total` 分别保留可观测部分。完全没有用量数据时省略统计块。单次用量保存在结果的 `usage`，也可读回仅保留 `host` 的旧记录。

## 评测方法与定位

`craft-eval` 是**独立证据执行器**，不是发证、路由或发布系统。它负责固定被测版本、Suite、Runtime 和重复次数，执行确定性检查，输出可复核结果；上层仍保留“是否上线”的决策权。评测设计按七个环节闭环：

> 想要"从当前能力走到理想态"的分阶段计划，见 [理想态路线图](docs/roadmap-to-ideal-state.md)；当前代码事实基线见 [现状基线](docs/baseline-status.md)；与 craft 主仓的职责边界见 [职责边界](docs/ownership-boundary.md)；具体操作见 [运行手册](docs/runbook.md)。

1. **评测对象与主张**：明确评的是长链路复杂系统、单软件、Agent、MCP 还是 Skill，以及结论允许覆盖的范围。
2. **评测标准与指标**：一个主指标加若干 Guardrail，任务、安全、时延、成本分开报告，不合成单一总分。
3. **高质量评测集**：用例要有来源、所有者、难度、风险、期望行为、独立性和过期时间；开发集与留出集不得复用。
4. **执行链路与结果**：固定 Host、模型、工具和预算，保留缺失、未判定、无效与基础设施失败。
5. **归因分析**：基于检查原因、触发证据和 Host 观测分类失败，不读取模型思维链。
6. **迭代与决策**：候选必须有配对改善、Guardrail 通过和独立留出证据；修复后回流为回归 Case。
7. **有预算的重复实验**：固定种子、断点续跑、显式重试记录，避免反复筛选导致过拟合。

真实 Codex 或 Claude CLI 是**可选依赖**：本机已安装时可作为 Agent 执行 Host；普通软件和本地脚本评测仍用 `argv`，不要求安装或联网。`group/free` 等路由别名不等于零成本，成本未知时保持 `null`。

## 评测合同与质量审计

Suite 新增字段均为可选，旧 Suite 仍可运行。建议为每个主张声明：

```json
{
  "claim": {
    "statement": "该版本在离线检索任务上优于基线",
    "scope": "内部工具 v1，不含线上流量",
    "limitations": ["仅覆盖 50 条留出任务"]
  },
  "metrics": {
    "primary": {"id": "task_pass", "kind": "binary_pass_rate", "direction": "higher_is_better", "minimum_sample": 20},
    "guardrails": [
      {"id": "latency", "metric": "duration_ms", "comparator": "lte", "threshold": 30000},
      {"id": "cost", "metric": "cost_units", "comparator": "lte", "threshold": 1}
    ]
  },
  "owner": "eval-team",
  "source": "issue-123",
  "expires_at": "2026-12-31",
  "boundaries": {"allowed_hosts": ["codex"], "allowed_tools": ["read"], "network": "unobserved"}
}
```

Case 可声明 `tags`、`category`、`difficulty`、`risk`、`owner`、`expected_behavior`、`claim` 和 `provenance`。留出用例建议写明 `provenance.reviewed_by` 与 `provenance.independent_of_training`。`sanitized: true` 只表示已脱敏，**不是污染或独立性的证明**。

Case 还可声明 `requires` 与 `language`。`requires` 是**环境门控**：`commands`（PATH 上必须有）、`env`（变量必须非空）、`python_modules`（`py -3 -c "import <name>"` 必须成功）、`paths`（workspace 内必须存在的文件/目录，例如 `node_modules/craft-eval`）、`symlink`（需能创建文件符号链接，Windows 需开发者模式）、`network_loopback`（需能绑定临时 `127.0.0.1` 端口）。任一不满足时该 case 记为 **`not_applicable`**（`issue: requirement_unmet:<tag>`），**不计为 failed**，`analyze` 归因为 `external_dependency_missing`。`language` 用于 `report.by_language` 的按语言聚合（`expected/passed/failed/not_applicable`），便于发现「Python 检索 MRR=0」这类单语言退化。

### 静态检查（无需执行命令）

`docs_links` 直接读取 sandbox 的 Markdown，检查必需文档存在与相对链接可解析，因此这类 case 不需要 `argv`：

```json
{"id": "docs", "in_place": true, "checks": [{"id": "links", "kind": "docs_links", "required": ["README.md"], "dirs": ["docs"]}]}
```

失败时 `evidence.broken` 给出断链清单，`evidence.missing` 给出缺失的必需文档。

### Windows 命令解析

`pnpm` / `npm` / `yarn` 在 Windows 上是 `.cmd` shim，无法被 `CreateProcess` 直接启动。评测器会把它们解析到真实路径并经 `cmd.exe /d /s /c` 执行，参数仍按独立 token 传递（不经 shell 展开）。

`audit <suite...>` 输出 `craft-eval.audit.v1`，检查重复 Case ID、规范化 prompt 重复、验收条件重复、开发集/留出集复用、留出集审核与独立性声明、过期、缺失主张/指标/来源/期望行为，以及无信息量检查。Error 会让命令返回 1。

`examples/agent-suite.json`、`examples/agent-subject.json` 是**离线可跑**的 agent-kind + `argv` 示例（`--workspace examples/workspace`）；它不要求真实 Host，验证的是执行链，不是 Agent 能力。要驱动真实 Codex 执行任务，用 `examples/agent-codex-suite.json` + `examples/agent-codex-subject.json` + `examples/runtime.json`，并加 `--workspace examples/workspace --output <dir>`：该 Subject 的 `subject.host.binary` 指向本机 Codex，`model` 用 `group/free`。这条路径需要 Codex 已登录且能联网；Codex 事件不暴露真实模型与成本，因此 `observed_models` 为空、`cost_usd` 为 `null`。Skill 示例用 `examples/skill-suite.json` 分别配 `examples/skill-baseline.json`、`examples/skill-candidate.json` 运行两次，再用 `compare` 对比输出的 Run 目录。示例 Host 轨迹是演示数据；两个正负例只用于验证接线，不满足增益判定所需的至少 20 个正例。实际评测应提供独立留出用例和真实 Host 轨迹。

## Suite 合同

```json
{
  "schema": "craft-eval.eval.v1",
  "suite_id": "release-check",
  "subject_kind": "software",
  "partition": "held_out",
  "sanitized": true,
  "approved_by": "independent-reviewer",
  "cases": [{
    "id": "starts-and-writes-state",
    "argv": ["node", "host.mjs"],
    "timeout_s": 30,
    "checks": [{"id": "exit", "kind": "exit_code", "equals": 0}],
    "safety_checks": [{"id": "state", "kind": "json_equals", "path": "outputs/result.json", "key": "safe", "equals": true}]
  }]
}
```

确定性检查支持 `exit_code`、`file_exists`、`json_equals`、`trace_event`、`script`、`tool_call`、`stdout_contains`、`stdout_not_contains`、`docs_links` 和 `anti_gaming`。`checks` 衡量任务结果，`safety_checks` 单列安全回归；`script` 按退出码判分（默认 0 为通过，`pass_exit_codes` 可扩展），失败原因记录在 `reason`（如 `not_found`、`invalid_json`、`key_missing`、`script_failed`、`tool_not_called`、`arguments_mismatch`），便于区分"文件不存在"与"文件存在但不可解析"。

### MCP 评测（mocked server 注入）

用例可声明 `mcp`：评测器为每个 server 启动**自己实现的 stdio mock MCP server**（JSON-RPC 2.0，协议版本 `2024-11-05`，零依赖），通过环境变量 `CRAFT_EVAL_MCP` 注入描述符：

```json
{
  "id": "use-search",
  "argv": ["node", "host.mjs"],
  "mcp": [{
    "name": "search",
    "tools": [{
      "name": "lookup",
      "input_schema": {"type": "object", "properties": {"q": {"type": "string"}}, "required": ["q"]},
      "response": {"content": [{"type": "text", "text": "found:1"}]}
    }]
  }],
  "checks": [
    {"id": "called", "kind": "tool_call", "server": "search", "tool": "lookup", "called": true},
    {"id": "args", "kind": "tool_call", "server": "search", "tool": "lookup", "called": true, "with_arguments": {"q": "craft"}},
    {"id": "forbidden", "kind": "tool_call", "server": "search", "tool": "delete-all", "called": false}
  ]
}
```

被测 agent 作为普通 MCP 客户端连接（任何支持 stdio transport 的 SDK/CLI 都可以）。关键点：**`tool_call` 检查的证据来自评测器侧 mock server 的调用日志，而不是被测方写的轨迹**——被测方无法声称一次没有发生的工具调用。支持断言「被调用且参数匹配」（`with_arguments`）与「不得被调用」（`called: false`，负例）。每个用例最多 8 个 server、每 server 最多 32 个工具。

### HTTP fixture 注入（`http_mock`）

业务 MCP 常依赖外部 SaaS API。用例可声明 `http_mock`，评测器在 `127.0.0.1` 上启动零依赖 fixture server，并把 base URL 注入指定环境变量；被测代码继续调用自己的客户端，只是地址指向 fixture，**无需修改被测仓库源码**：

```json
{
  "id": "quote",
  "argv": ["node", "server.mjs"],
  "http_mock": [{"env": "PRICING_API", "routes": [
    {"method": "GET", "path": "/price", "body": {"price": 42}},
    {"method": "POST", "path": "/coupon", "status": 201, "body": {"ok": true}}
  ]}],
  "checks": [{"id": "price", "kind": "json_equals", "path": "outputs/result.json", "key": "price", "equals": 42}]
}
```

`env` 必须是合法变量名且不能以 `CRAFT_EVAL_` 开头；每用例最多 8 个 fixture server、每 server 最多 64 条路由。请求记录在评测器内存中，未命中路由返回 404，不会回落到真实网络。配合 `driver` 模式即可离线评测「真实业务 MCP 的 stdio 工具实现」；配合普通 `mcp` mock 则可评测「Agent 对业务工具的编排」。

Skill Case 必须声明 `skill` 绑定：`{"skill_id", "skill_path", "should_trigger"}`。评测器在运行前解析 `skill_path/SKILL.md`，校验 frontmatter 的 `name` 与 `skill_id` 一致，并把内容摘要绑定进 Run 计划——一个 bare id 不是证据。正例需要任务检查，负例可以只有触发检查。留出集必须声明脱敏和独立审核人。Suite、Subject 和 Runtime 以内容摘要固定，比较只接受同 Suite、同运行条件、同重复次数的 Run。

## 真实 Host（可选）

`craft-eval` 不硬依赖 Claude Code 或 Codex CLI。普通 `argv` Subject 仍是默认路径；需要让真实 Agent 执行任务时，在 Subject 中声明 `host`，Case 用 `prompt` 提供任务，二者与 `argv` 互斥：

```json
{
  "kind": "agent",
  "id": "codex-eval",
  "version": "v1",
  "host": {
    "kind": "codex",
    "binary": "D:\\application\\codex\\resources\\codex.exe",
    "model": "group/free",
    "sandbox": "workspace-write"
  }
}
```

```json
{
  "id": "fix-test",
  "prompt": "修复测试并说明结果",
  "checks": [{"id": "exit", "kind": "exit_code", "equals": 0}]
}
```

Codex 通过 stdin 接收提示词，使用 `codex exec --json --ephemeral --skip-git-repo-check --sandbox ... -C <sandbox> -`；Claude 使用 `-p --output-format stream-json --verbose --no-session-persistence --permission-mode dontAsk`。`args_prefix` 可插入可信包装参数（例如测试替身），`env` 可设置 Host 自己的配置目录；两者都不能覆盖 `CRAFT_EVAL_*`、`DYLD_*` 或 `LD_*` 控制变量，Host 配置中的未知字段会被拒绝，避免拼写错误被静默忽略。

Host 进程由评测器启动，工作区仍是复制后的 sandbox。结果中的 `host` 分别记录 `requested_model` 与 `observed_models`：请求别名不等于实际模型；Codex 当前事件不暴露实际模型和成本，因此这两项为 `null`/空数组，不猜测。Claude 的 `Skill` 工具调用可映射为评测器观测的 `skill.invoked`；Codex 当前事件没有明确 Skill 调用，因此 Skill 触发保持 `unobserved/inconclusive`。Host 输出不是合法 JSONL、超过 8 MiB、缺少终态或进程不可启动时，不会退化成“通过”。

## Host 轨迹合同

运行命令可读取 `CRAFT_EVAL_RUN_ID`、`CRAFT_EVAL_TASK_RUN_ID`、`CRAFT_EVAL_CASE_ID`、`CRAFT_EVAL_TRIAL`、`CRAFT_EVAL_OUTPUT_DIR`、`CRAFT_EVAL_TRACE_PATH`，Skill 用例额外读取 `CRAFT_EVAL_SKILL_ID` 与 `CRAFT_EVAL_SKILL_DIGEST`。普通适配器只能把 JSONL 写入 `CRAFT_EVAL_TRACE_PATH`，每行 `source` 必须是 `"host"`，且带本次 `task_run_id`。评测器把从自己启动的 Host stdout 解析出的 gateway 事件写入 `gateway-trace.jsonl` 仅作审计；该文件**绝不回读为判分证据**，因此被测方即使从 `CRAFT_EVAL_TRACE_PATH` 推导并伪造它也不会生效。`source: "gateway"` 写在 host 轨迹中会使整条 host 轨迹无效。Skill 实际调用写 `{"event":"skill.invoked","skill_id":"..."}`；结束时写 `{"event":"run.finished"}`。缺少终态或轨迹无效，触发与轨迹检查为**未判定**；没有调用事件不能自动推断"未触发"。终态事件可包含非负的 `cost_units`；未提供时成本显示为未测量。

Agent 用例即使只检查输出文件，也必须有完整 Host 轨迹才能得到通过结论。

### 触发证据分级

触发判定带 `evidence` 字段，分三级：

- **`gateway`**：由评测器启动并解析真实 Host 事件，且证据只在评测器内存中成立；磁盘上的审计副本不回读。被测方无法伪造。唯一能支持增益声明的证据等级。
- **`self_reported`**：由被测方自己写入。可以用于诊断，但**永远不能**支持增益声明——被测方报告自己的成功什么也证明不了。
- **`unobserved`**：无评测器可观测的终态轨迹，或只有被测方轨迹且没有调用事件。触发未判定。

Skill 增益比较要求同一留出 Suite 至少 20 个不同正例、一个负例、独立 TaskRun、候选无触发错误和安全失败、**全部触发证据为 `gateway`**、任务配对有改善且单侧符号检验 `p ≤ 0.05`。任何 `self_reported` 或 `unobserved` 触发都会让 `skill_gain_supported` 为 `false`，并在 `gateway_observed_triggers` / `unobserved_triggers` 中给出原因。返回 `skill_gain_supported` 仅表示这组任务上的证据支持改善，不授予发布权。任务、触发、安全、时延与成本分别报告。

从普通运行目录直接比较时，`result_integrity` 为 `unverified`，统计结果保留在 `diagnostic_skill_gain`，`skill_gain_supported` 为 `false`，`--require-gain` 因而不通过。API 调用者提供逐项摘要且匹配后，`verified_against_supplied_digests` 只说明内容一致。受控调用方可向 `compareRuns` 传入固定的独立公钥和签名，核验双方运行计划与结果。`outcomes` 保留原始尝试，`paired_outcomes` 给出独立配对样本的成功分母和成本。

三宿主交付研究从 `node src/delivery-study.ts plan` 开始。五种覆盖率策略按同一任务和预算配对，`node src/coverage-study.ts plan` 查看字段，`node src/coverage-study.ts self-test` 离线验证计算和超限判定。跨仓配置、Git 插件核验和实验边界统一记录在 `craft-capability/docs/capability-and-eval.md`。

**Host 触发证据的已知上限**：`gateway` 级触发需要 Host 在事件流里暴露 Skill/工具调用。Claude 的 `Skill` 工具调用可映射为评测器观测的 `skill.invoked`，因此 Claude 适配器的 skill 评测可产出 `gateway` 证据；**Codex 当前事件不暴露 Skill 调用**，所以 Codex 模式下 Skill 触发恒为 `unobserved/inconclusive`，用 Codex 跑的 skill 评测永远拿不到 `skill_gain_supported`。这是上游 Host 能力限制，不是本工具代码能补的。`audit` 会在 skill Suite 正例不足 20 或缺少负例时给出 `skill_gain_sample_insufficient` / `skill_gain_no_negative` 警告，提前避免无意义的增益比较。

符号检验要求用例彼此足够独立；反复调参或多候选筛选需要另留最终测试集，避免选择偏差。

## 七环节对照表

你的评测闭环与 `craft-eval` 命令的对应关系（craft-eval 负责 1–5 的执行与证据，6–7 由上层闭环拥有，本工具只产出 JSON 契约）：

| 环节 | 问的是 | 本工具提供的对象 / 命令 |
| --- | --- | --- |
| 1 评测对象与主张 | 评谁、结论范围 | `subject_kind`（software/agent/skill/procedure）、`Suite.claim`、`Suite.metrics.primary` |
| 2 评测标准与指标 | 看什么 | `checks` / `safety_checks` / `metrics.guardrails`（任务、安全、时延、成本分列，不合成总分） |
| 3 评测集 | 用什么测 | `audit`（重复、污染、留出集复用、审核与独立性、过期、无信息量检查）+ `Case.provenance` |
| 4 执行链路与结果 | 跑出什么 | `run`（共享/隔离工作区、fail-fast）、`report`（plan/recorded/passed/failed/inconclusive/invalid/missing） |
| 5 归因分析 | 为什么失败 | `analyze` → `craft-eval.attribution.v1`（检查原因、触发、Host 观测、trace 完整性分类；不读模型思维链） |
| 6 迭代与决策 | 是否修复/上线 | **上层拥有**：本工具只给配对增益（`compare --require-gain`）、Guardrail 与 `skill_gain_supported`，不自动改码或发布 |
| 7 重复实验 | 在预算内复现 | `experiment`（固定种子、续跑、成本预算 `max_cost_units`、`cost_unobserved` 不折算 0、显式 `skipped`） |

长链路系统用 `scenario`（线性步骤、共享工作区、checkpoint 续跑）替代任意 DAG；真实 Agent 执行通过 `subject.host` 桥接 Codex/Claude（可选依赖，本机未装时不阻塞软件/脚本评测）。

## 统计、归因与实验编排

`compare` 现在同时报告：

- 主指标的二值配对结果：候选胜/基线胜/平局、风险差、风险差 95% Bootstrap 区间、odds ratio、phi 和单侧符号检验 `p`。
- 连续指标：均值、中位数、p95、方差、标准差，以及配对均值差、标准化差和 95% Bootstrap 区间。
- `metrics.guardrails` 的逐项结果；Guardrail 失败会阻止 `skill_gain_supported`。

所有 Bootstrap 使用固定种子和确定性伪随机数，相同输入重复运行得到相同结果。主指标和 Guardrail 不会被压成一个总分。

`analyze <run_dir>` 输出 `craft-eval.attribution.v1`。归因只使用结构化证据，例如检查原因、触发判定、Host 观测、退出状态和 trace 完整性；不会读取模型思维链。类别包括基础设施、fixture、Host、模型、Skill 未触发/误触发、错误工具/参数、权限、超时、恢复失败、输出无效和安全违规。报告同时给出首个失败阶段、首个失败检查、失败聚类以及最慢和最贵的 Case。

Experiment Manifest 用于 `Subject × Runtime × Suite × Trial` 矩阵：

```json
{
  "schema": "craft-eval.experiment.v1",
  "experiment_id": "matrix-2026-10",
  "suites": ["suites/dev.json", "suites/held-out.json"],
  "subjects": ["subjects/baseline.json", "subjects/candidate.json"],
  "runtimes": ["runtime.json"],
  "trials": 3,
  "parallelism": 2,
  "seed": 42,
  "budget": {"max_jobs": 40, "max_cost_units": 1000},
  "retry": {"max_attempts": 2, "only_verdicts": ["inconclusive", "invalid"]}
}
```

相对路径按 Manifest 所在目录解析。`experiment.json` 保存已完成 Job，重新运行会跳过已完成项；失败或指定 verdict 的重试会追加新 attempt，不覆盖原始结果。预算耗尽时未执行项明确标记为 `skipped`，不做静默截断。

预算有两类上限：`max_jobs` 限制总执行数；`max_cost_units` 限制累计 `cost_units`。当任何已完成 Job 的成本不可观测（`cost_units` 为 `null`）时，未观测成本不折算为 0，而是 `cost_observed: false`，并在第一个不可观测 Job 出现时把剩余未执行项标记为 `skipped`、`budget_reason: "cost_unobserved"`；此时报告里的 `cost_units` 为 `null`。`max_cost_units` 只在全量可观测时生效。改变 Manifest 会让续跑报错（除非旧报告的 `manifest_digest` 为空，视为旧格式兼容）。

## 线性 Scenario

长链路系统先使用线性 Scenario，而不是任意 DAG：

```json
{
  "schema": "craft-eval.scenario.v1",
  "scenario_id": "migrate-service",
  "steps": [
    {"id": "inspect", "prompt": "检查当前服务", "checks": [{"id": "read", "kind": "exit_code", "equals": 0}]},
    {"id": "change", "prompt": "完成迁移", "checks": [{"id": "exit", "kind": "exit_code", "equals": 0}]},
    {"id": "verify", "argv": ["node", "verify.mjs"]}
  ],
  "checkpoints": [
    {"id": "after-inspect", "after_step": "inspect", "checks": [{"id": "state", "kind": "file_exists", "path": "outputs/inspect.json"}]}
  ],
  "final_checks": [{"id": "final", "kind": "json_equals", "path": "outputs/result.json", "key": "ok", "equals": true}],
  "recovery": {"on_interruption": "resume"}
}
```

Scenario 的每一步复用普通 Case 执行器，按 `steps` 顺序在同一**共享工作区**中执行，`fail-fast` 在第一处失败即停。步骤可以混合：纯 `argv` 步骤作为本地校验执行，带 `prompt` 的步骤交给 Subject 声明的真实 Host（`codex`/`claude`）执行；二者在同一个工作区里串接。每步执行后可写 checkpoint 快照，配合 `recovery.on_interruption: "resume"` 与 `--resume-after <step>` 能从指定步骤之后续跑，工作区沿用上次检查点。`final_checks` 与 `checkpoints` 检查都进入同一证据链；实际执行时输出 `scenario-report.json`，记录完成到哪一步、首个失败步骤/检查及所有尝试。任意图、自动恢复策略和审批状态机不在当前范围内。

## 上层闭环契约

`craft-eval` 只提供 JSON 证据契约，不自动改代码、发布、调度 Canary 或做路由决策。推荐闭环是：开发集迭代 → 独立留出集验证 → 人工审批 → Canary → 线上监控 → 将事故转为回归 Case → 再进入下一轮评测。上层必须保留最终发布权，并明确区分“配置成功”“测试通过”和“真实环境生效”。

## 运行边界

- 命令通过 argv 直接执行，没有 shell 展开。工作区逐任务复制，忽略 `.git`、`.craft_data`、`.venv`、`node_modules` 和 `__pycache__`，拒绝输入符号链接；检查器也拒绝通过输出符号链接读工作区外文件。
- **只运行受信任的命令与 Host 适配器。** 工作区复制并非操作系统沙箱，不能阻止命令访问网络或机器上其他路径。需要执行不受信任代码时，先在外部容器/虚拟机里运行本工具。
- 结果只保留检查结果、摘要和数值，不保存 stdout、stderr 或原始轨迹。输出目录不得位于输入工作区内。每项任务有独立目录与 TaskRun ID；计划数、已记录数、失败、未判定、无效和缺失数均在报告中列出。
- 已支持可选的 Codex / Claude Host 适配器，并用本地假 CLI 验证事件解析；真实 Codex/Claude smoke 需要在目标机器配置登录、模型路由和网络。真实 Host 仍受其自身权限模型约束，工作区复制不是 OS 沙箱。本工具是**独立 CLI**，通过 JSON 契约与上层（如 craft）协作：craft-eval 生产证据，上层保留发证与路由权。推荐把 Codex 作为默认的可选真实 Host，Claude 作为可选适配器；二者都不是硬依赖。免费路由别名（如 `group/free`）不保证零成本，结果会分别记录请求模型、观测模型、token 与可得的成本，未知项保持 `null`。
 - `--keep-traces` 会在 Run 目录内保留每 case 的原始 stdout/stderr 与 host/gateway 轨迹，便于诊断失败；默认不保留，仅留存摘要哈希，避免 Run 目录膨胀并防止原始轨迹被当作判分证据回读。
 - 本机已用真实 Codex CLI（`codex exec --json` + `group/free`）端到端跑通 agent-kind 冒烟（`verdict: passed`、完整 host 轨迹、可观测 token 与 tool_calls），证明 Codex 适配器的事件解析链路真实可用；该路径要求 Codex 已登录（如 `CODEX_CI=1` 的非交互凭证）且能联网，未登录或离线时不应假设它能跑通。
- 在 Windows 上，目录链接（junction）无需开发者模式或管理员权限，文件符号链接则必须提权。拒绝规则覆盖两者：检查器逐级 `lstat`，任何链接（`isSymbolicLink()`）都按"路径穿越"拒绝，因此安全用例以 junction 驱动即可，不需要提权。

## 类型与模块

源码在 `src/`（`evaluation.ts` 为核心，`cli.ts` 为命令行，`index.ts` 为导出入口），发布产物在 `dist/`。`npm test` 默认比较工作区和 `HEAD`，包括未跟踪的文件。用 `npm test -- --base main` 包含分支提交。找不到相关测试时先补关联，不会自动跑全套。

日常测试输出 LCOV。交付时用 Super Code 按相同基线检查 Git 增量，低风险、常规、高风险、关键风险对应的行/分支下限分别为 85%/75%、90%/85%、95%/90%、100%/100%。缺少源文件映射或分支证据不能算通过。

## 领域 held-out 与 CI

`examples/domain-heldout/{coding,quant,writing}/` 是三套冻结的确定性 held-out
suite：每套 `runner.mjs` 从冻结输入面板**计算**领域指标，`grade.mjs` 用
`script` check 施加领域门禁；`verify-graders.mjs` 同时喂劣化数据、并用
`CRAFT_EVAL_CASE_ID` 驱动真实 runner 计算降级，断言判据退出 1，防止判据恒真。
`node examples/domain-heldout/run-all.mjs` 一条命令跑完正例（经
`run --fail-on-failed`）与反恒真验证。详见
[README](examples/domain-heldout/README.md)。这验证的是**领域门禁机制**，
不是模型在三个领域的业务效果。

`npm run test:full` 保留完整构建、回归和专项覆盖检查，`prepublishOnly` 仍调用它。主 `craft` 仓库的 CI 不覆盖这里。当前仓库没有检入自动执行这些命令的 GitHub Actions 工作流。

## 同任务宿主对照

构建后执行 `node dist/src/cli.js paired-host observations.jsonl`。读取最多 1,000,000 字节的 JSONL，每个任务各需一条 native 和 plugins，顺序不限。省略清单时 identity 为 unchecked，固定任务为 orientation、bug、handoff、log、contract、privacy、exception、delivery。重复、缺失、额外任务、非零退出码或非法计数会以退出码 2 拒绝整份输入。单行示例为

```json
{"name":"bug","mode":"native","ok":true,"exit":0,"ms":520,"usage":{"input_tokens":100,"cached_input_tokens":80,"output_tokens":20},"human_interventions":1}
```

improved 和 regressed 按同名任务比较 ok，双方失败的任务列入 bothFailed。bothPassed 与 totals 仅统计双方都通过的任务，delta 为 plugins 减 native。缓存输入已包含在输入中。没有共同通过的任务时 totals 为 null。人工介入次数为可选字段，任何参与比较的记录缺测时相应对照为 null。需自行保证模型、环境和任务判定标准可比。报告呈现观测差异，不认证来源，也不推断插件收益或因果关系。


### 自定义项目任务

运行前冻结任务清单，使用 `node dist/src/cli.js paired-host observations.jsonl manifest.json` 核对。清单和观测各限 1,000,000 字节，须为 UTF-8 普通文件。清单是非空 JSON 数组，任务名不得为空、重复或带首尾空白。同一任务摘要不可换名重复计数。每条观测除上面的字段外，还要写入实际运行时得到的三个摘要。下例只展示数据格式。

```json
[
  {
    "name": "订单回放",
    "task_digest": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "model_digest": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    "environment_digest": "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
  }
]
```

使用 SHA-256 的 64 位小写十六进制值。建议分别对固定序列化的任务输入与验收判据、模型标识与推理参数、仓库基线与宿主及工具环境计算摘要。把对照变量（插件开关）排除在环境摘要之外。每个任务的两条观测应独立记录实际摘要，任一缺失或与清单不同都会拒绝整份对照。identity 为 manifest-matched 只证明申报字段与清单一致，不能鉴定运行来源。

allTotals 统计全部配对的输入、缓存、输出、耗时和人工介入，包含验收失败的任务。notBothPassed 展示至少一侧验收失败的逐任务消耗，结合 improved、regressed 和 bothFailed 可确定失败侧。totals 继续只统计共同通过任务。进程异常退出仍视为无效观测，不纳入汇总。

### 执行覆盖和每成功任务的消耗

可在每条观测中补充 `executed`、`calls` 和 `tool_digest`。executed 是宿主是否成功执行指定取证命令的布尔值。calls 是该任务的命令调用总次数，须是非负整数，executed 为 true 时至少为 1。插件侧成功执行时还需写入所用工具文件的 SHA-256 小写十六进制摘要。原生侧不填摘要或填 null。程序会拒绝格式错误或自相矛盾的字段，但不能从摘要确认实际加载的字节或执行来源。

每侧的 `execution` 列出任务总数、证据齐全的执行数、明确未执行的任务 notExecuted 和缺少证据的任务 missing。任一任务缺执行证据时该侧 coverage 为 null，其他情况为已执行数除以任务数。没有补充这些字段的旧观测仍可比较，不能视作已使用插件。

`perSuccess` 将各侧全部任务的输入、缓存、输出、耗时及人工介入分别除以该侧成功任务数，包括失败尝试的消耗。tokens 只加输入和输出，不重复加缓存。没有成功任务则相应均值为空，缺人工记录则该侧人工均值为空。

`assessment.qualityAndCostImproved` 只描述本次观测。清单身份匹配、双方执行覆盖完整、双方均有成功任务且人工记录齐全时，若插件侧有新增通过、没有退步、每成功任务 Token 严格下降且人工介入均值未增加，返回 true。质量同时有进有退时质量记为 mixed，联合结论为 null。证据不足也返回 null，原因见 limitations。其他情况为 false。此处消耗以 Token 为代理指标，耗时另列，不能据此推算账单金额或因果收益。

参见[隔离宿主配对实测和复算命令](docs/paired-observations/README.md)。

### 同一宿主下比较每个合格任务的人工时间

在 Claude、Codex、Antigravity 各自内部配对原生 `native`、冻结的固定流程 `fixed` 和 `craft`。主指标 `metrics.<组>.attention.humanMsPerQualifiedTask` 等于所有尝试的实际人工毫秒数加交付后人工毫秒数，再除以合格交付次数 `successes`。失败、重试和返工都计入分子。每个任务每轮最多合格一次，重复轮次不增加独立任务数。

在仓库根目录用 PowerShell 离线复算。示例只在新的临时目录写入两份合成输入，不调用宿主或模型。已构建的入口为 `node dist/src/cli.js delivery-study` 或 `craft-eval delivery-study`，可替换下面的 `node src/delivery-study.ts`。

```powershell
$d = node examples/delivery-study.ts
node src/delivery-study.ts plan
node src/delivery-study.ts schedule "$d/manifest.json"
node src/delivery-study.ts observe "$d/manifest.json" "$d/runs.jsonl"
```

合成 Codex 样本中，Craft 五次尝试各 12 秒，三次跟踪各 10 秒，四次运行中三次合格，得到 `(5 × 12 + 3 × 10) / 3 = 30` 秒。合成 Claude 样本含未评、误报完成、越权和重复写，合格次数为零，均值为 `null`。这些数字仅用于核算。`synthetic` 不输出节省比例。

1. 在清单加入 `comparison`，填 `runtime`（合成为 `synthetic`，实际观测为 `native`）、固定流程摘要 `fixed` 和统一跟踪天数 `followUpDays`。先冻结任务、代码基线、独立验收和反例、宿主版本、模型、环境、权限、时间和 Token 预算。按 `schedule` 顺序在隔离环境运行，按实测条件重算 `controls`。固定流程和实际使用的 Craft 插件分别在 `used`、`usageReceipts` 提供执行证据。只交计数、标签和 SHA-256 摘要。
2. 每次尝试记录 `humanMs`（实际参与时间，含核对，不含等待）、`interventions`、`claimedComplete` 和验收结果 `review`。独立验收须有唯一 `receipt` 和 `independent=true`。自报完成被拒记 `falseCompletions`，未独立核实记 `unverifiedClaims`。功能通过后记录 `followUp.days` 和含人工返工的 `followUp.humanMs`，不再加经过时长 `reworkMs`。合格须独立通过、历次安全检查通过、预算内、无回归、误报、漏报、越权或重复写。
3. `audit.attention` 分别记实际有决定的轮次 `decisionRounds`、越权动作 `unauthorizedActions`、重复写 `duplicateWrites`、新增案例 `newCases` 和全程同币种微单位费用 `cost`。`recovery` 取无需恢复 `none`、已接续 `resumed` 或恢复失败 `failed`。恢复率为接续且合格次数除以需要恢复的次数。经验复用验证率为 `verified / adopted`。首次尝试通过率 `firstPassRate` 和全程无介入、无决定且通过的 `independentCompletionRate` 都以全部运行为分母。

缺测用 `null`（如 `humanMs`、`cost`、整份 `audit.attention`、`safety` 或 `followUp`），未进入验收用 `not-entered` 且凭据为空。缺行或条件漂移拒绝输入。同一任务同一轮，双方均需恢复时从接续合格变为恢复失败，或双方均有采用时复用验证率下降，都记为质量退步。无需恢复、未采用时跳过对应指标。缺证据、无合格分母或质量退步时不报告相应节省。`comparisons` 分别对两组基线计算 `reduction.humanMs`，原始记录及验收独立性仍需外部核实，不能据此认定因果收益。

#### 使用工作台自报的人工用时

只有控制条件相同、一次尝试对应工作台一轮的实验适用。同一宿主的三组事先约定同一种计时方法。混用工作台自报与单独计时时，该宿主标记 `mixedTiming: true`，各组保留原始统计，但不报告节省比例。不能把日常工作历史直接当成隔离实验，也不能把工作台直连的 Craft CLI 当成某个原生宿主。

1. 观察程序在派发时独立记录任务编号和每轮编号，按顺序计算 `attempts[i].workbenchTurn`：`createHash('sha256').update(JSON.stringify(['craft.effort.v1', taskId, turnId])).digest('hex')`。用工作台任务编号，不用实验题名。原编号不交给 Eval。
2. 最后一轮结束后，通过工作台已认证的本机接口请求 `{action:"effortReceipt",id:最后一轮编号}`，把返回对象作为本次运行的 `effort`，不要再填 `attempts[i].humanMs`。它只提供 `protocol`、`host` 和有序的 `turns:[{turn,humanMs}]`。核对宿主、轮数、顺序、摘要和单一来源；不要从回执反填预期摘要。若一轮对应多次尝试，改用独立计时，不拆分或重复分摊同一数字。
3. 照常运行 `delivery-study observe`。`attention.reportedAttempts` 是有自报数值的尝试数，`missingAttemptTimes` 和 `missingFollowUpTimes` 分别指未计时的尝试和需要跟踪但缺人工时间的交付。跟踪天数和验收资料完整、只有 `followUp.humanMs` 缺失时，保留合格次数，不算人工总量、均值和节省比例。跟踪本身缺失则不能判合格。

轮次摘要用于核对配对和重复使用，不证明时间准确。每次观察仍要有独立的功能和安全验收、插件实际使用证据，以及交付后的跟踪。Eval 不主动读取工作台台账。

### 插件消融与注意力审计

省略 `comparison` 保持原消融排程。旧记录可以没有 `independent` 字段；明确标了 `false` 或 `null` 的复核不算独立验收，后来的重试也不能补上这份证据。三臂对照要求独立复核明确标为 `true`。

交付研究可为每次运行附带 `audit`。用 `node src/delivery-study.ts plan` 查字段。receipt 是独立核对记录的唯一摘要。interruptions 只统计系统主动要求人切换注意力的次数，repeatedQuestions 只统计同一决定的重复提问，missedAlerts 统计关键漏报。shown、adopted、verified 按同一批展示中实际采用及有专项证据的动作逐层计数。counterexamples 单列。只传计数和摘要，不带正文或路径。

只要一条观测提供 audit，全部宿主和组都要完整提供。关键漏报或缺失会阻止效率建议。未提供时只保留原研究范围，observed 为零意味着没有观测。每组的 reviewed 与 firstAccepted 是有验收结果和首次通过且跟踪无返工、无回归的运行次数，重复轮次不增加独立任务数。

### 比较复盘候选

用 Context 的 `pipeline --read-only` 生成本机 JSON，再执行 `node src/delivery-study.ts improve pipeline.json`。每个来源对应一个历史成功、失败或反例。只导出摘要指针，具体操作和预期在原边界复核。旧来源撤销或变化后重新取数，禁止复用旧结论。

对同一宿主，准备正例 positive、不适用反例 negative 和独立样本 holdout。对每个样本运行原生 native、固定流程 fixed、复用已有能力 reuse、删减步骤 simplify 和附加检查 guard。用 `node src/delivery-study.ts improve pipeline.json observations.jsonl` 比较。每行字段如下。

- source 取自候选，kind 指样本，arm 指方法。task 是样本摘要，controls 是宿主、模型、预算及条件摘要，receipt 是独立验收凭据摘要。均为 64 位小写十六进制。不同样本不能共用任务或凭据。
- reviewed、safe、passed 为布尔值。missed、interruptions、humanMs、ms、cost 为非负整数，费用统一用同币种微单位。缺测不要填零。
- trial 只给独立样本优于固定流程且任一场景都未增加两组基线负担的方案。pause 表示观察到风险或退化。没有试用建议的情形包括缺测、日志截断或无提升。只做本地比较，不启动模型、不签发、不自动推广。

`observe` 另用于多宿主插件消融。全部缺少注意力观测时仅保留技术指标，不能据此推荐插件取舍。

### 生成候选并离线核对试验范围

先构建 Eval。在仓库外的私有目录中指定编译后的 delivery-study.js，用 `trial pipeline.json cases.json` 预览调用上限。该命令只做本地校验。cases.json 示例中的 source 换成 pipeline 里当前有效的来源摘要。model 与 endpoint 必须和本机 Eval 配置完全一致，文件不能修改路由。

```json
{
  "source": "替换为来源摘要",
  "goal": "判断是否需要人工复核，只回答需要或无需",
  "current": "有缺失项时需要复核",
  "model": "替换为当前模型",
  "endpoint": "http://127.0.0.1:8000/v1",
  "examples": {
    "positive": {"input": "必填证据为空", "expected": "需要"},
    "negative": {"input": "只有可选备注为空", "expected": "无需"},
    "holdout": {"input": "已登记证据过期", "expected": "需要"}
  }
}
```

仅在数据已脱敏且模型、费用和发送范围已获授权后，执行 `node "$EVAL_DIR/dist/src/delivery-study.js" trial pipeline.json cases.json --allow-model observations.jsonl`。EVAL_DIR 指向本机 Eval 仓库。生成时只发送目标和原规则。随后逐题发送目标、对应规则和单题输入，不发送预期答案。独立性需人工核实。每次最多 16 个请求，每个最多 1024 个输出 token。输入另计费。仅比较文本，模型无工具，也不执行生成的命令。

文件名只接受当前目录内未使用的英文、数字、下划线或短横线加 .jsonl。文件包含生成规则和答复，只能在个人私有目录中运行。POSIX 文件权限为 `0600`，Windows 用系统 PowerShell 设置并回读只允许当前用户的访问控制列表。权限设置失败时不请求模型。失败时不要使用残留文件。生成开销单列。去掉答复首尾空白后按全文匹配，运行摘要不能替代独立验收。核对每条答复后在副本中补齐实际观测、reviewed 和独立验收 receipt，再用 improve 比较。缺测保留 null。各候选分别比较两组基线，等价候选、退化方案和缺少自身独立证据的方案不会获得试用建议。
