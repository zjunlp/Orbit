# 查找历史评测

Web 的 **Evaluations** 搜索所有保留的评测记录，匹配评测名称、ID、benchmark 名称和配置名。
搜索不区分大小写，输入按普通文本匹配；`%` 和 `_` 没有通配含义。

每页最多显示 50 条。**Older evaluations** 继续查看更早记录，**Latest evaluations** 返回最新一页；
浏览器返回和复制页面链接也能恢复历史页。改搜索词或状态会回到该条件的第一页，已选的比较对象会保留。
刷新失败时保留本页并显示最后成功读取时间，可以原地重试。

状态中的 **Verification in progress** 对应非 running 且当前配置仍有尚无 evaluation 的 trial，
包括对已结束评测重新评分的情况。它与执行状态、清理状态和评测有效性是不同信息。

## 调整比较对象

勾选评测后打开 **Compare**，已选对象会单独列出，包括历史页中的记录。
每项都可移除；记录已删除或读取失败时也能按 ID 移除，再恢复剩余对象的比较。
**Choose evaluations** 返回列表继续选择，并保留已有选择；**Clear selection** 清空全部。
Web 单页最多比较 40 个不同评测，超额链接会提示调整，不会静默截取结果。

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

默认比较所选评测中的全部配置。要限定比较范围，按评测顺序各传一个 `--method`，同名配置也要重复传入。

```bash
orbit bench compare JOB_A JOB_B --method baseline --method candidate
```

## API 与更新中的记录

`GET /api/v1/bench/compare?jobs=JOB_A,JOB_B&method=baseline&method=candidate` 按相同顺序选择配置。
省略所有 `method` 时返回全部配置。指定时，配置数量必须与评测数量一致，每个配置必须属于对应的评测。

`GET /api/v1/bench/jobs` 接受 `limit`、`search`、`state` 和 JSON 编码的 `before`，返回 `{ jobs, next }`。
类型客户端的 `benchJobsPage(filter)` 保留游标，`benchJobs(limit)` 继续返回一页数组。
状态可选 `running`、`verifying`、`done`、`cancelled`；省略则不过滤。

分页按创建时间和 ID 定位，不依赖边界记录仍然存在。列表仍是实时查询，不是冻结快照；
查看期间评分和状态可能继续更新，新增的最新评测可从 **Latest evaluations** 查看。
新版本 Web 连接旧 daemon 时会说明只提供近期记录；CLI 的历史选项会明确要求更新或重启 daemon。
