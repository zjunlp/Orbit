# 查找历史评测

运行 `orbit web --open` 进入 **Evaluations**。首次使用可选 **Add a benchmark** 登记环境，登记后用 **New evaluation** 新建评测。
已有记录时，点击无效样本提示可直接查看对应 Trial，点击等待资源的提示可进入本机队列查看原因和占用者。
**Setup history** 打开[配置版本与评测趋势](configuration-history.md)。

搜索覆盖所有保留的评测记录，匹配评测名称、ID、benchmark 名称和配置名。
搜索不区分大小写，输入按普通文本匹配；`%` 和 `_` 没有通配含义。

每页最多显示 50 条。**Older evaluations** 继续查看更早记录，**Latest evaluations** 返回最新一页；
浏览器返回和复制页面链接也能恢复历史页。改搜索词或状态会回到该条件的第一页，已选的比较对象会保留。
刷新失败时保留本页并显示最后成功读取时间，可以原地重试。

状态中的 **Verifying** 对应非 running 且当前配置仍有尚无 evaluation 的 trial，
包括对已结束评测重新评分的情况。它与执行状态、清理状态和评测有效性是不同信息。

## 复核一次评测

点击评测行进入详情。标题旁的 **Current results** 显示当前结果，选择 **Report rN** 可锁定已保存的版本。
**Trials** 中按任务、判定和配置筛选，用 **List** 或 **Matrix** 打开样本。进入 Trial 后可连续查看同一组样本。
若无法从保留记录核对报告中的尝试和判定，页面会说明证据缺失。**Setup** 展示整个作业的设置与原始任务文件，**Timing** 汇总所有尝试的运行时间和资源用量。
**Reuse setup** 将配置带入新建流程。用 **Export** [导出轨迹或下载已选报告](trajectory-export.md)。

## 调整比较对象

勾选评测后打开 **Compare**，已选对象会单独列出，包括历史页中的记录。
每项都可移除；记录已删除或读取失败时也能按 ID 移除，再恢复剩余对象的比较。
**Choose evaluations** 返回列表继续选择，并保留已有选择；**Clear selection** 清空全部。
Web 单页最多比较 40 个不同评测，超额链接会提示调整，不会静默截取结果。

比较使用各作业的当前结果。选择 **Baseline** 和 **Compare with** 可查看设置差异与配对分差。
所有列共有的任务数与两列实际配对的任务数可能不同。没有配对时不计算分差。
跨基准配对要求相同的内容摘要。若同名指标的单位或优化方向不同，比较页保留各列的原始数值、单位和均值，说明原因并停用配对差和排名。
**Refresh comparison** 更新结果，失败时保留最后成功读取的数据和时间，并提供重试。
**Evaluation conditions** 展示提交时保存的条件；当前 daemon 将它们与比较结果一起返回。
连接旧 daemon 时会单独读取条件，失败可通过 **Retry evaluation conditions** 重试，已有比较结果仍可查看。

## CLI

```bash
orbit bench jobs --search libero --state done
orbit bench jobs --search libero --all --json
orbit bench jobs --limit 50 --page
```

默认读取最近 200 条匹配记录；`--limit` 设置单页条数，范围为 0–1000。
`--all` 遍历所有匹配页面，不能与 `--page` 或 `--limit 0` 一起使用。
普通 `--json` 保留数组格式；`--page` 输出包含 `jobs` 和 `next` 的 JSON 对象。
将非空 `next` 原样作为 `--before` 参数，可以继续读取：

```bash
orbit bench jobs --limit 50 --page --before '{"createdAt":"2026-12-01T00:00:00Z","id":"example-job"}'
```

实际使用时复制前一页返回的游标，并保留相同的 `--search` / `--state` 条件。
`next: null` 表示本次查询没有更早的匹配记录。

## API 与更新中的记录

`GET /api/v1/bench/jobs` 接受 `limit`、`search`、`state` 和 JSON 编码的 `before`，返回 `{ jobs, next }`。
类型客户端的 `benchJobsPage(filter)` 保留游标，`benchJobs(limit)` 继续返回一页数组。
状态可选 `running`、`verifying`、`done`、`cancelled`；省略则不过滤。

列表只需展示进度和成绩时，使用 `GET /api/v1/bench/jobs?view=summary` 或
`benchJobsPage(filter, "summary")`。摘要保留评测标识、时间、状态、文件夹、配置名、指标和统计，
省去完整样本计划、任务提示及执行配置。筛选和游标与完整页相同。
`orbit bench jobs` 的文本表格使用摘要，`--page` 和 `--json` 仍返回完整记录。

复用方法配置时，使用 `GET /api/v1/bench/jobs?view=methods` 或
`benchJobsPage(filter, "methods")`。每条记录只包含评测 ID、名称（如有）、基准名和完整的
`spec.methods`。方法可能包含自定义参数和登录档案名，分享前请检查。此视图沿用同一组筛选和游标。

分页按创建时间和 ID 定位，不依赖边界记录仍然存在。列表仍是实时查询，不是冻结快照；
查看期间评分和状态可能继续更新，新增的最新评测可从 **Latest evaluations** 查看。
新版本 Web 连接旧 daemon 时会说明只提供近期记录；CLI 的历史选项会明确要求更新或重启 daemon。
