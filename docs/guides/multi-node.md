# 多节点

在提交任务的机器上，把常用的 SSH 别名加入 **Resources**。你可以只看各台服务器的负载，
也可以让 Orbit 自动选择执行节点，或把排队中的 Run 拖到特定服务器和 GPU 上。
提交端称为主节点，能接收任务的执行端称为 worker。调度与清理规则见 [design §8](../design.md#8-多节点)。

## 1. 接入 SSH 服务器

先查看 `orbit node add --help`。以下步骤适用于列出 `<host>` 和 `--observe-only` 的 CLI。
若显示 `<url>`，请先阅读[从旧版迁移](#从旧版迁移)，切勿把 SSH 别名当作服务地址。

以下示例假定主节点上**运行 Orbit daemon 的用户**已配置 SSH 别名 `gpu-lab`。
在该用户的 `~/.ssh/config` 配置地址、账号、端口、密钥或跳板机。Orbit 只接收别名或主机名。
先核实并信任远端主机密钥，再检查能否免交互登录。

```bash
ssh -T -o BatchMode=yes -o StrictHostKeyChecking=yes gpu-lab hostname
```

确认返回的是目标机器后，选择一种接入方式。**只看资源**时使用以下命令。它会复用 SSH 连接，
跳过 Docker 检查、worker 上传和启动。

```bash
orbit node add gpu-lab --observe-only
```

**允许调度**时，先确认远端账号的数据盘和存储配置，再执行以下命令。它也可以将只读节点切换为执行节点。
Orbit 会尝试在远端准备运行环境，一旦就绪，符合要求的排队任务就可能自动派到该机。

```bash
orbit node add gpu-lab
```

用 `orbit node ls` 和 `orbit resources` 核对状态。也可用 `orbit web --open` 打开工作台，
在 **Resources → Add SSH server** 填写别名。只读接入需在 **Add server** 前勾选 **Observe only**。
点击已登记服务器的名称，在详情页通过 **Enable execution** 或 **Switch to observe only** 切换模式，点击 **Confirm change** 生效。
有待同步的远端任务时，先等同步完成再切到只读模式。

| 页面状态 | 含义 |
| --- | --- |
| Online | 本机或可执行的 worker，具体任务还要通过资源与环境检查 |
| Observe only | 主动选择只读。可以查看 CPU、内存、主目录所在磁盘及 GPU，不参与调度 |
| Setup pending | 已请求启用执行，当前只能观测。Orbit 会重试准备执行环境，恢复后可以自动接收任务 |
| Offline | 连接或采样失败。页面如有上次报告，会标明时间，当前容量未知 |

SSH 探测需要 Linux 的 `/proc` 和常用系统工具。GPU 信息来自 `nvidia-smi`。
只读探测看不到远端 Orbit 的完整租约、队列和数据集登记。服务器在线数包含能正常上报的只读节点。

### 自动准备执行环境

- 远端账号需能直接运行 Docker。探测到 GPU 时，还要在 Docker 的运行时列表中看到 NVIDIA 运行时。
  SSH 服务需允许本地端口转发，远端账号需有空间写入缓存和运行目录。
- Orbit 将随包提供的 worker 按内容哈希缓存到远端 `~/.cache/orbit/worker/`。
  远端有 Node.js 24.18 及以上的 24.x 版本时直接使用。否则，主节点与远端同为 Linux 且同为
  x86-64 或同为 ARM64 时，Orbit 会尝试一并缓存本机的 Node 可执行文件。跨架构时需先在远端提供兼容的 Node。
  从源码开发时，先在仓库根目录运行 `pnpm build` 生成 worker。
- Orbit 在该账号下复用或启动 daemon，使用 SSH 隧道连接远端回环端口。无需开放集群入站端口或手动传递令牌。
  worker 保留自己的 Orbit 状态，任务结束或断开 SSH 后仍可能在运行。请给同一台服务器保留一个稳定的别名。
- 主节点上的 `orbit config` 只显示本机配置。远端的运行目录和代码缓存 `<data>/cache/bundles/`
  使用远端 daemon 的[数据目录](local-data.md)。若提示数据盘已变更，请在原 worker 恢复原挂载后再重试。
- 默认接入遇到执行环境不满足时，可先查看资源并按页面或 `orbit node ls` 的提示修复。Orbit 会重试准备执行环境。
  显式的 `--observe-only` 会一直保持只读。

### 从旧版迁移

升级前等远端任务完成、清理并同步记录。使用旧版的两端分别执行 `orbit daemon --stop`，保留原账号和
Orbit 数据目录，升级主节点。如果远端自行安装并运行 Orbit，也应升级至兼容版本再启动。
旧的 URL 登记会保留为离线记录，旧监听设置和令牌不能用于新连接。将原节点名配置为指向原机器的
SSH 别名，再运行 `orbit node add gpu-lab`，把示例别名换成原节点名。用 `orbit node ls` 确认状态。
当前集群协议为 4。主节点和 worker 需使用相同协议，协议不匹配时不会派发新任务。
升级后的首次派发会按新规则核对包内文件和目录权限、链接关系，可能需要重新上传代码包。
原有缓存和 Run 记录会保留，升级前请确认数据盘有足够空间。

## 2. 自动或手动放置

自动调度先尝试本机，再按名称依次检查在线 worker。提交时用 `--node gpu-lab` 可限定节点。
暂时忙碌时任务排队，`orbit ps` 和 Web 会显示原因。系统可用内存与扣除预留后的可调度内存可能不同。

想自己选卡时，提交时加 `--manual`。以下示例假设当前 Git 项目有 `train.py`，目标机器可以使用训练镜像，
任务需要两张 GPU。按项目实际情况替换镜像、命令和资源量。

```bash
orbit run --manual --image my-project:tag --gpus 2 --mem 32 -n training -- python train.py
```

手动等待的 Run 保持 `queued`，不拿租约，也不为自己保护队列容量。`orbit sweep` 同样支持
`--manual`，每个 Run 可单独分配。`--manual` 与 `--smoke` 不能一起用。

1. 在 **Resources** 的队列中拖动尚未派发的 Run，或点 **Assign** 后选择目标。
2. 放到服务器名称上让调度器选卡，放到具体 GPU 上则限定该卡。多卡任务需要在同一服务器上选满所需数量。
3. 查看预览。**Ready** 表示当前资源匹配，**Will wait** 表示可以确认并排队，**Blocked** 会说明不能分配的原因。
   点击 **Confirm assignment** 后才生效。**Cancel** 只放弃此次选择。
4. 按 **Esc** 或拖到空白处松手可取消选择。仍未派发时，可以选择 **Automatic** 恢复自动调度，或选 **Hold** 返回手动等待。已启动的任务不能通过拖放迁移。

服务器卡片分别显示可独占的 GPU 数量和每张卡的共享显存余量。申请独占 GPU 时，即使忙卡仍有可共享显存也需等待。
单卡预览逐张更新。刷新期间可看到上一次结果，确认时会重新检查。

CLI 也可以预览和确认。将 `RUN_ID` 换成提交返回的 ID。只指定服务器时可省略 `--gpu-ids`。
指定 GPU 时，从 `orbit resources --json` 的目标服务器报告中复制完整的 GPU UUID，按逗号分隔。

```bash
orbit place RUN_ID --node gpu-lab --gpu-ids GPU_UUID_1,GPU_UUID_2 --check
```

`--check` 只预览。确认预览中的节点、GPU 和排队情况符合预期后，去掉该选项再提交分配。

```bash
orbit place RUN_ID --node gpu-lab --gpu-ids GPU_UUID_1,GPU_UUID_2 &&
orbit show RUN_ID
```

`orbit place RUN_ID --auto` 和 `orbit place RUN_ID --manual` 分别对应
**Automatic** 和 **Hold**。重新分配始终保留提交时的节点、GPU 范围、卡型和显存等限制。

预览不预留资源。确认时会重新检查任务是否仍在本机队列，启动前还会检查队列保护、启动并发、
磁盘和租约。主节点会计入已派发但尚未出现在 worker 报告中的预留。worker 按本机最新测量决定能否启动，
所以远端任务可能显示 `starting` 和 `queued on …`。镜像拉取、构建等准备阶段会占用启动名额。
任务开始运行后，CPU、内存和 GPU 的预留仍然有效，直至确认清理。

## 3. 哪些任务可以远程执行

**普通 Run** 使用 Docker。项目代码快照按内容哈希传输，同一份快照可复用远端缓存。
process 后端、带服务或 checkpoint 的 Run、带 `-m` 宿主路径挂载的 Run、关闭快照的项目留在提交节点。
后续阶段通过 `after.copy` 从宿主复制文件时，Run 也留在提交节点。其他可远程执行的后续阶段会回传状态、失败原因和计时。
大数据集和权重应放在快照之外。在每个有数据的节点上，用该账号的 Orbit CLI 登记同名数据集，
路径可不同。先用 `orbit data ls` 检查已有登记，再按需执行以下命令。

```bash
orbit data add imagenet /data/imagenet
```

确认登记完成后，回到主节点的项目目录提交任务。

```bash
orbit run --image my-project:tag -d imagenet --gpus 1 -- python train.py
```

使用 `--auth` 需要执行端具备同名凭据配置和相应的
Agent 运行环境。`--pass-env` 读取执行端 daemon 的环境，放置预检不会验证变量是否存在。

**评测**只允许部分 solve Run 远程执行。创建 solve 时，主节点需已接入执行节点，任务使用预构建
Docker 镜像，由 Orbit 单独启动 verify，且没有共享批次或 checkpoint。能打包的输入限于该试验暂存目录
内的只读文件和经过固定校验的适配器脚本。依赖项目目录、外部数据挂载、可写挂载、服务、宿主网络、
Agent 凭据、传入环境变量或 Agent bundle 的 solve 留在主节点。由上游 runner 评分或与 solve 共用容器
的评测也留在主节点。

远端 solve 清理后，主节点取回并校验 `output/`，随后在本机验证和评分。只支持有大小和文件数限制的
普通目录与文件树。缺失、超限、含链接或摘要不匹配的结果不能作为有效评分输入，回收失败按基础设施
错误处理。重新评分和文件夹导出使用已回收的本地副本。导出时会复核摘要，跳过已改变的副本并说明原因。

## 4. 记录、断线与恢复

- `orbit logs RUN_ID`、`orbit show RUN_ID` 和 Web 使用主节点同步的状态、日志、事件和指标。
  普通 Run 的产物留在 worker，Web 的 **Artifacts** 经过主节点按需读取，worker 离线时暂不可读。
- `orbit wait RUN_ID` 等待执行与清理。`Records are still syncing` 表示记录还在回传，
  此时暂不能删除 Run，下载的日志也可能不完整。`orbit logs RUN_ID --follow` 会等到日志收齐。
  断线或主节点重启后会续传。worker 恢复时如果日志被替换，CLI 会提示并重印，Web 会清除旧行号选择。
  大量采样事件分批回传。主节点保存每批事件和进度，中断后从上次成功写入的位置继续。
  记录同步完成后，`orbit show` 的 `local mirror` 和 `orbit folders` 只统计主节点实际保留的文件。
- API 的 `recordSync` 为 `pending`、`complete` 或 `unknown`。记录同步和清理分别确认，
  等待日志传输不会延长已确认清理的资源预留。
- `orbit cancel RUN_ID` 会在 worker 不可达时保留取消请求，重连后再送达。**Cancellation requested**
  表示请求已保存。等待清理确认后，才可视为资源已经释放。
- 临时离线时先恢复原 SSH 连接，并保留原 worker 状态。`orbit node rm gpu-lab` 只移除登记，
  不会停止远端容器。已派发且未结束的任务可能变成 `lost`。清理未确认时保留活动预留，
  也不能删除记录。重新添加原节点后可继续同步和确认清理，既有的 `lost` 结果不会变为成功。
  如果原 worker 的状态永久丢失，Orbit 无法自动确认清理。

### 常见问题

| 现象 | 处理 |
| --- | --- |
| `offline` 或主机身份变更 | 用 daemon 账号核对 SSH 别名、跳板机、主机密钥和远端主机名，确认能免交互登录 |
| 只有资源报告，没有执行能力 | 查只读选项、Docker 权限、NVIDIA 运行时、缓存目录、Node 版本、SSH 端口转发和远端 daemon 日志 |
| 资源看似空闲但需等待 | 查看 `orbit show RUN_ID` 中的原因，检查队列保护、现有预留、环境准备并发和数据盘剩余空间 |
| `bundle exceeds 2048 MiB` | 缩小项目快照，把权重和数据集移出仓库并分别登记 |
