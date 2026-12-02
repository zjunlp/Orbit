# 构建新的练习场景

Web **Evolution → Scenarios** 和 `orbit bench scenario` 使用同一套声明式场景协议。
Agent 可以根据练习中的能力缺口生成任务说明、输入文件和期望输出，再交给 Orbit 创建、登记与校准。
当前支持需要终端和文件处理能力的场景；新网站、交互服务和模拟器仍使用普通 benchmark adapter 接入。

## 从模板开始

Web 提供过滤记录、先处理重复更新再过滤、更新处理后分组汇总三种练习。
任务数、每题记录数和生成种子可配置。相同配置生成相同任务，换种子生成另一组输入。
浏览器存储可用时，表单保存在当前标签页的 sessionStorage 中，刷新或切换 Evolution 标签可恢复草稿。
在新标签页可通过 **Continue an existing scenario** 选择已有登记，复核冻结定义并恢复当前版本的最新校准结果。历史作业数量不会截断此查询；
较新的运行中、失败或取消校准会如实展示，不退回旧的通过记录。旧浏览器会话在查询完成前不会显示缓存的通过状态。
通过 **Refresh calibration** 查看 CLI 或其他页面后来发起的校准。
Web 校准绑定当前已确认的版本摘要；同名登记后来被替换为其他版本时，开始检查会拒绝，要求重新打开该场景。
校准结果也按作业保存的版本核对，不会把另一个版本的通过状态显示在当前版本下。

1. 填写练习类型、规模、镜像、benchmark 名称和新目录，点击 **Preview tasks**。
2. 检查任务说明、输入文件和输出检查，点击 **Create frozen scenario**。
3. 点击 **Register benchmark**，然后 **Run calibration**。
4. 检查完成后，通过 **Configure evaluation** 选择 Agent、认证与指令包。

预览按每页五题展示完整任务集，可按任务 ID、标题或指令搜索。展开任务后，可分别检查输入文件和参考输出；
参考属于场景编写与独立评分材料，不应传入 solve 或进化编辑器。

点击 **Edit this definition** 可将完整预览转入 **Import Agent definition** 的 JSON 编辑框，保留任务、来源、
benchmark 名称及保存目录，无须先复制粘贴。原预览随之撤销；编辑后必须重新 **Preview tasks**，再创建冻结版本。
浏览器存储可用时，编辑草稿仍能刷新恢复；此操作本身不会创建包、登记或运行作业。

预览、创建与登记完成后会显示结果提示。键盘触发操作时，若等待期间未滚动或切换焦点、流程，焦点会移到对应结果标题，便于继续检查。

**Configure evaluation** 会把当前场景名称和冻结版本带入评测页面。页面固定该环境，核对登记与可信场景
adapter 的版本；同名登记已换成其他内容、缺少版本信息或无法读取时，不会继续提交。
提交前还会核对页面读取的运行配置摘要，避免在确认后又切换登记或资源设置。若确实要改用另一版本或环境，
通过 **Open ordinary setup** 明确退出该约束。候选 bundle 和任务草稿按场景版本隔离；刷新检查不会替换目标版本。
响应中断后的恢复仍发送原请求与原摘要，不从后来页面重建。打开评测页面本身不会启动作业。

创建需要 daemon 机器上已有一个包含 Python 3 的 Docker 镜像，默认 `python:3.12-slim`。
Orbit 读取本地镜像 ID 并固定它；创建不会下载镜像或启动容器。镜像不可用时显示原因，已有表单和预览保留。
新目录的父目录必须存在，目录不能已存在、位于 Orbit home/data 内或经过符号链接。
场景源包应保存在源码仓库外的用户目录。

CLI 等价流程：

```sh
orbit bench scenario preview --difficulty aggregate --tasks 6 --rows 30 --seed 7 --json
orbit bench scenario create ledger-practice /data/my-practice/ledger-v1 \
  --difficulty aggregate --tasks 6 --rows 30 --seed 7
orbit bench add-file /data/my-practice/ledger-v1/benchmark.json --create-only
orbit bench scenario calibrate ledger-practice --sample 3
orbit bench scenario latest ledger-practice --json
orbit bench scenario status JOB --json
orbit bench show JOB
```

创建只写出场景包，不登记、不启动作业。登记只验证任务枚举和配置，不能替代校准。
登记期间切页，响应返回后当前页面会刷新登记状态；新草稿不会被旧响应覆盖。
同名但目录或摘要不同的登记仍显示冲突，不能当作当前场景已登记。

## 场景身份与冻结任务划分

场景的 benchmark ID 由冻结内容摘要生成，完整摘要是版本号。相同场景包即使使用不同登记名称，
仍归为同一个 benchmark；不同定义不会因为名称大小写或长名称前缀相同而混在一起。
**Benchmarks → Local setups** 展示场景标题、登记名称、冻结版本和软件/文件处理分类；别名仍保留各自的登记配置。
顺序比较应选择不同的场景定义，不能用同一包的两个别名充当两个训练环境。

冻结的 evolve / gate / final 划分会记录该身份和版本，进化门使用这些信息验证无 Git 仓库的场景来源。
升级前创建的某些划分只有按目录推断的身份、没有版本；它们与修复后的元数据不兼容。
如果提交时提示 **benchmark identity, version or settings differ from the frozen split**，请用
`orbit bench split` 生成新目录中的划分，再生成新比较需要的基线评测与 gate 策略。
不要编辑旧 manifest 来绕过核对。旧作业、报告和比较记录保留原始证据；新身份本身不证明校准通过或能力提升。

## 找回已有目录中的场景包

如果创建响应中断，先检查原目录；重复创建不会覆盖它。在 Web 展开 **Check existing directory**，
填写 **Existing scenario directory** 后点击 **Inspect directory**。检查结果展示实际名称、目录、版本和任务概况；
点击 **Use this package** 才会采用该包，再通过原有 **Register benchmark** 和 **Run calibration** 继续。
采用的编辑来源是检查到的实际定义，不是先前模板；检查本身不会替换当前草稿。修改目录或草稿会撤销旧检查结果，
切页后的迟到结果也不会接管新页面。浏览器没有保存创建回执时，同样可以从已知目录重新检查。

也可以在 CLI 检查另一个尚未登记的场景包：

```sh
orbit bench scenario inspect /data/my-practice/ledger-v1 --json
```

检查返回目录中实际包的名称、冻结摘要、镜像和任务预览。它只读固定的定义、任务和可信评分器文件，
不启动 Docker、不执行包内程序、不修改文件或登记。镜像当前是否可用留到后续运行检查。
返回成功表示当前包通过一致性检查，不证明它来自某次创建请求，也不证明已校准。

确认实际名称和版本后，继续显式登记与校准：

```sh
orbit bench add-file /data/my-practice/ledger-v1/benchmark.json --create-only
orbit bench scenario calibrate ledger-practice --expected-digest SCENARIO_DIGEST
```

定义所指目录、文件内容或冻结摘要不一致时会拒绝检查；不通过修改旧包来绕过。相同名称已指向其他包时，
登记仍会冲突。检查结果中的完整预览包含私有参考输出，供场景编写使用，不应传入 solve 或进化编辑器。

## 让 Agent 编写新场景

`preview --json` 返回的 `draft` 是可编辑的场景定义。也可以从下面的最小结构开始：

```json
{
  "version": 1,
  "title": "Reconcile record updates",
  "description": "Practice resolving updates before filtering.",
  "image": "python:3.12-slim",
  "tasks": [
    {
      "id": "latest-update",
      "title": "Apply the latest update",
      "instruction": "Read /scenario/input/records.json. Keep the greatest revision for each id, then retain active records. Write their ids as a sorted JSON array to $ORBIT_OUTPUT/result.json.",
      "inputs": [
        {
          "path": "records.json",
          "content": "[{\"id\":\"a\",\"revision\":1,\"active\":true},{\"id\":\"a\",\"revision\":2,\"active\":false}]"
        }
      ],
      "expected": [
        { "path": "result.json", "format": "json", "content": "[]" }
      ]
    }
  ],
  "provenance": {
    "kind": "authored",
    "note": "Derived from a failure to reconcile updates before filtering.",
    "sources": ["evolve-only analysis reference"]
  }
}
```

```sh
orbit bench scenario preview /data/my-practice/draft.json --json
orbit bench scenario create update-practice /data/my-practice/update-v1 \
  --file /data/my-practice/draft.json
```

`preview FILE` 和 `create --file FILE` 都接受完整预览 JSON 或其中的 `draft`。
Web 的 **Import Agent definition** 接受相同 JSON。源输入发生变化会撤销旧预览和当前显示的创建/校准链；
旧作业及其证据仍保留在 Evaluations 中，不会被删除或归给新的版本。

定义只能声明数据，不能注入宿主命令、可执行 adapter、挂载路径或评分程序。
任务 ID 必须唯一；文件名只能是安全相对路径，不能重叠或包含父目录。
每个场景最多 100 题，每题最多 32 个输入、16 个输出检查，文本字段有界，整个定义按 UTF-8 限制在 4 MiB 内。
模板生成最多 50 题，每题最多 200 条记录。

## 从已有场景创建新版本

打开已登记场景，点击 **Create new version**。Web 取回并验证冻结定义，复制到可编辑草稿，
保留来源并写入父版本摘要，建议未使用的新名称和目录。修改任务后重新预览、创建、登记和校准；
原场景及其评测保留。文件导入也接受完整预览 JSON。

```sh
orbit bench scenario draft ledger-practice > /data/my-practice/ledger-v2-draft.json
orbit bench scenario preview /data/my-practice/ledger-v2-draft.json --json
```

取回的定义包含私有参考输出，适合场景编写，不应作为 solve 或进化编辑器的输入。
API 在返回前校验冻结内容与可信运行时；已有源包损坏或漂移时拒绝复制。

## 冻结、隔离与评分

源包包含 `scenario.json`、可信 `runtime.py`、`benchmark.json` 和说明文件。
版本摘要包含规范化任务、输入、参考输出、来源说明、固定镜像和可信评分器摘要。
修改任何一项后，原登记拒绝继续执行；需要创建新目录并使用新名称登记。
升级 Orbit 后若可信评分器发生变化，也需显式创建新的场景版本。

CLI Agent 的 solve 只挂载 `/scenario/input`，收到任务说明和所需输出文件名。
Agent 在 `$ORBIT_OUTPUT` 写答案。verify 是独立、离线的普通 Run，只有它和显式校准对照能读取私有参考。
不要把场景源包挂载进 solve 或 RSI 编辑器。

`text` 比较完整 UTF-8 文本，包括空白；`json` 比较解析后的 JSON，忽略对象键顺序和格式空白，
数字按值比较（例如 1 与 1.0 相等），保留数组顺序及数字/布尔等类型区别。
每题所有输出检查通过才得 1，否则得有效 0。
缺失、非普通文件、符号链接、非法 UTF-8/JSON 和超过 2 MiB 的单个输出都不能通过。
评分器或环境故障保留为 invalid，不计作 Agent 的零分。

## 校准及使用边界

场景校准使用已有 Job、Trial、Run、租约和重评流程，不新增运行状态机。
Web 在发起校准前保存请求编号。响应丢失后可以查询原请求，并用同一版本与抽样数重试；刷新页面只查询，
不会自动再启动一套校准。请求正文未能保存在浏览器时，当前页仍可重试，刷新后只保留查询。
已确认的作业后来被删除或归并移除时，不会自动重提。明确要重新校准才创建新请求。

CLI 可先生成并保存 UUID（例如 `node -p 'crypto.randomUUID()'`），使用创建结果中的版本摘要：

```sh
orbit bench scenario calibrate ledger-practice --sample 3 \
  --expected-digest SCENARIO_DIGEST --request-id REQUEST_UUID
orbit bench submission REQUEST_UUID --json
```

同一编号重试必须保持 benchmark、sample 和摘要不变；不同内容会冲突。带 `--request-id` 必须同时传
`--expected-digest`。已有请求在 daemon 重启或同名登记变化后仍返回原作业，不再次运行；首次请求版本不符则拒绝。
该保证持续到作业被删除或归并移除。没有请求编号的 CLI 调用仍每次新建作业。

默认抽取前三题，每题运行 empty、wrong、oracle 三种对照，各重复两次，再从保存输出重评。
`--sample` 可选择 1–10 题，始终不超过场景实际题数。Web 可查看逐项结果，并跳转到真实作业证据。

- empty 不产出答案，应得有效 0。
- wrong 在参考输出后附加错误内容，应得有效 0。
- oracle 回放声明的参考输出，应得 1。
- 每格原始评分与独立重评都必须完成并得到有效预期分数；缺失、跳过或拒绝重评不能通过。
- 所有 solve、原始 verify 与重评 verify 的实际 Run 都须成功、完成清理并释放租约。清理重试读取当前状态，不改历史评分快照。
- 错误输出得到正分时，场景校准不能通过。

oracle 是参考输出回放，证明评分接线能识别该参考，不证明指令本身可解或参考答案正确。
使用 Agent 自编任务前，仍需检查说明、参考和能力目标是否一致。
本机开发验证覆盖了真实 Docker 创建、登记、三类对照、重复、独立 verify、rescore 和租约清理；
它不构成任意自编任务的质量证明。

新场景用于练习。生成器和编辑器只读取允许的 evolve 证据，来源写入 `provenance`，不得从 gate/guard/final
内容派生所谓新题。学习效果在独立冻结 benchmark 上检验；生成练习得分提高本身不证明可迁移提升。
