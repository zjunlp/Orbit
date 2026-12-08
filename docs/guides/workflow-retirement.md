# 从内置 RSI 工作流升级

Orbit 退役 Warm、Scenario、Curricula、Gate、Evolver 和 Transfer Matrix。其他现有能力保留，
包括配置历史、配置提交校验、任务集划分、资源调度、外部任务执行和通知。
后续统一 benchmark 评测 SDK 已替代 HarnessGrad 专用命令，迁移配置见 [RSI 接入指南](rsi-evaluation.md)。

## 升级行为

停止旧 daemon，再用新版启动同一 Orbit home。首次升级会将包含已提交 WAL 的一致数据库快照保存到
`<数据库文件>.backups/v<原版本>.sqlite`，并验证备份可读；备份失败会阻止升级。
旧迁移不改写，旧 Gate／Curricula 及课程证据表保留，正常后续启动不重复生成升级备份。

- 未结束的 Warm Run 发出取消；排队的 Warm 不再执行，运行中的容器由现有恢复、取消和清理流程结束。
- 历史 Scenario 活跃作业在恢复执行前取消，关联 Run 同样走原有生命周期。普通 Run／Job 不因此取消。
- 确认清理后才释放租约；Docker 或 worker 暂时不可达时保留清理状态和租约，沿用原有重试与对账机制。
- 历史 Warm 的 `spec.warm` 和 `warm` 元数据保留。步骤状态是旧版最后保存的记录；实际收尾以 Run 状态和事件为准。
- 单会话轨迹可继续查看或导出，但不代表整个多步骤 Warm Run 的 token 总量；该总量仍为未知。

升级后用 `orbit ps --all`、`orbit show <run>` 和 `orbit resources` 核对运行、清理和租约。
历史日志、产物、备注和结果仍从普通 Run／Job 入口查看。用户数据目录不会随退役删除。
如需回退，先停止新版 daemon，再从一致备份恢复；不能在 daemon 运行时覆盖数据库。

## 请求与入口

六项专属 CLI／API／Web 入口及 `orbit-evolve` skill 已移除；旧专属 API 返回 404。
Run 提交和预检明确拒绝 `warm`，旧 `warm` 列表过滤参数返回 400。旧候选／Scenario 评测草稿链接提示退役，
历史 Warm 配置可导出检查但不能原样重提。请求 ID 仍可查询已保存的记录，同 ID 不同输入仍然冲突。

旧 Scenario 登记和 Job 快照仍可读取；新登记、执行和重评分不支持内置 `scenario` adapter。
继续运行此类任务需由调用方提供普通外部 benchmark adapter。

Configurations、旧 `/methods` 地址兼容、`GET /methods`、配置来源表单和
`--parent`／`--note`／`--informed-by` 保留。`expectedRevisions`／`--expect-revision` 在创建作业前核对实际摘要，
漂移则拒绝。见 [配置历史](configuration-history.md)。`bench split` 的 evolve/gate/final 分区与冻结文件继续保留。
