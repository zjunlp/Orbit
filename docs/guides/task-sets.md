# 划分并冻结评测任务集

先划分进化集、准入集和终测集，再使用冻结的任务文件提交作业：

```sh
orbit bench split <benchmark> --evolve 0.6 --gate 0.2 --final 0.2 --seed 42 --stratify suite --out /path/new-split
orbit bench run <benchmark> --tasks-file /path/new-split/evolve.txt -m <configuration>
orbit bench run <benchmark> --tasks-file /path/new-split/gate.txt -m <configuration>
```

比例是 0–1 之间的小数，三者之和必须为 1；种子是非负整数。只划分当前适配器列出的 supported 任务，
unsupported 数量记入清单。`--stratify suite` 使用任务的 `suite` 标签，没有标签时沿用 coverage 的任务 ID
前缀规则。省略该选项时，对全部支持任务统一划分。

算法用种子与任务 ID 的 SHA-256 排序，不依赖适配器列举顺序或平台随机数实现。先用最大余数法确定
三个集合的总任务数，再按 suite 分配配额并调整余数以满足这些总数；小套件不保证每个集合都有任务。
相同种子、支持任务及 suite、比例和 benchmark 元数据产生相同文件和清单。允许比例为零；小任务集也可能
取整出空集合，空文件不能用于提交作业。

`--out` 是 **daemon 主机上**的新目录，其父目录必须存在，目标目录必须不存在，且位于 Orbit home/data
之外。daemon 在私有临时目录写完后发布，不覆盖已有文件。新文件为 0600，目录为 0700。

```text
new-split/
  evolve.txt
  gate.txt
  final.txt
  split.json
```

`split.json` 记录算法版本、benchmark 登记名、身份与声明版本、可用 Git commit/dirty 标记、执行设置摘要、
种子、比例、分层方式、支持任务清单摘要，以及每个任务文件的 SHA-256、任务数和任务集摘要。
不记录输出目录或生成时刻，因此可以直接比较两次生成的内容。任务集摘要沿用配置视图的算法：去重排序后
计算规范 JSON 的 SHA-256 前 12 位；任务文件哈希使用完整 SHA-256，覆盖原始 UTF-8 字节和换行。
未声明的版本和非 Git 来源保留为 null；dirty 标记不等于冻结了完整源码、数据、镜像标签或模型权重。

## 用任务文件提交

`--tasks-file` 与 `-t/--task` 互斥。文件是 UTF-8，每行一个完整任务 ID；支持 BOM 和 CRLF，忽略空行、
去除行首尾空白，拒绝空选择和重复 ID，不把 `#` 当注释。任务文件限 8 MiB；清单限 1 MiB；读取只接受
普通文件并在分配内存前检查大小。样本计划仍需与所选任务一致，不能借任务文件选入计划外任务。

通过 API 同时提交 `tasksFile` 和非空 `tasks` 时，`tasks` 不能有重复 ID，且集合必须与文件一致。
文件决定最终任务顺序。预检和提交都执行这项检查。

CLI 在本机读取文件并把内容快照交给 daemon。旁边存在 `split.json` 时，必须使用它声明的文件名并匹配
原始文件哈希；daemon 再核对内容哈希、任务集摘要、任务数、benchmark 身份/版本/设置及当前支持任务清单，
并按清单的种子、比例与分层重新计算划分，核对三个集合的文件摘要。
改变文件、换行、选择或冻结清单后若不一致，作业和 trial 都不会创建。保留文件与其清单在同一目录，
不要通过修改旧清单改变数据切分；需要调整时生成一个新目录。

也可使用没有相邻清单的普通任务文件；它会记录文件哈希和所选任务摘要，但没有 split 来源绑定。
复制到另一台机器使用时，应保留清单；如果 benchmark 登记、路径或执行设置不同，需要在目标环境重新
生成切分并核对任务集，不把相同任务 ID 当作相同环境的证明。

每个新作业保存 `taskSet`，无论任务来自文件、`-t`、样本计划还是默认全部支持任务。文件提交还保存
`taskFile` 的哈希和可选冻结清单。通过文件提交的新作业还在既有 job 目录保留原始 UTF-8 内容，
不保存客户端路径，以便准确复制评测。用户的原始文件仍归用户管理，不新增
“任务集”登记、数据库实体或状态机。删除用户文件不会改变已提交作业的选择和来源记录。

通过任务文件提交的作业不能在归并时追加新任务；原任务矩阵内的重试归并仍可进行。普通作业追加任务时
更新任务集摘要。旧作业保持兼容，不在读取时重写；配置视图优先使用已保存的摘要，旧作业沿用原计算方式。

API 为 `POST /api/v1/benchmarks/:name/split`；`POST /api/v1/bench/jobs` 可带 `tasksFile` 内容快照及预期
`taskSet`。预期摘要不匹配时拒绝。typed client 与 Web 使用相同契约。split 请求可选 `includeContent: true`，
响应的 `taskFiles` 返回与输出一致的三个分区。`GET /api/v1/bench/jobs/:id/tasks-file` 读回已提交任务文件，
重新核验原始哈希和任务集；内容丢失或损坏时拒绝返回。

## 在 Web 中准备与复制

在 **New evaluation** 选择 benchmark 后，使用 **Task source**：

- **Generate a frozen split**：填写 daemon 主机上的新输出目录、三个分区比例与种子，点击 **Create frozen split**，然后选择 evolve、gate 或 final。空分区不可提交。
- **Import task file and manifest**：选择一个 `.txt` 以及可选的 `split.json`。导入保留原始字节与换行；只导入文本时有文件摘要，但没有冻结分区来源。
- **Manual task selection**：沿用手工选择；已绑定文件时需明确移除文件才能更改任务选择。

Review 显示分区用途、任务数和完整 SHA-256。原生样本计划与此任务文件入口互斥。
从文件评测复制时，Web 读取已保存原文和冻结记录。旧作业没有保存原文、文件损坏或丢失时，
必须重新导入原文件，或明确解除文件绑定；不会自动退回全部任务。显式复制任务子集时不继承原冻结分区，
切换 benchmark 也会撤销原绑定并提示重新选择。

已选择的任务文件在当前浏览器标签页恢复。浏览器存储不足或生成/导入被中断时，页面保留“必须恢复文件”的标记，
要求重新导入或显式移除绑定；不会在刷新后悄悄改选全部任务。导入的本地摘要校验要求 HTTPS 或 localhost。
