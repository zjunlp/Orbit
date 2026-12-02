# 多节点

模型与规则见 [design §8](../design.md#8-多节点r4)。

前提：每台机器装好 Orbit、Docker（GPU 机器需 NVIDIA 容器运行时），`orbit doctor` 通过；
**主节点能连到 worker 的一个端口**（单向即可，不需要互相 SSH 或共享存储；推荐 Tailscale，或内网、SSH 隧道）。
集群协议是明文 HTTP，不要暴露到公网。

主节点与 worker 应运行同版 Orbit。当前集群协议为 2（接口路径仍为 `/cluster/v1`），
以保留 bundle 的完整可执行权限和安装时摘要校验。升级时同时更新并重启两端 daemon；
协议不一致时节点不会参与新任务调度。旧 bundle 缓存仍保留，新树哈希会重新上传一次。

## 1. 加入 worker

在 worker 上（例：Tailscale 地址 `100.64.0.12`）：

```bash
orbit node expose --listen 100.64.0.12:7718   # 记住设置，daemon 重启后自动恢复监听
orbit node token                              # 打印 cluster token（只给主节点用），复制它
```

worker 开着防火墙时，只对主节点放行该端口，例如 ufw：
`sudo ufw allow from <主节点 IP> to any port 7718 proto tcp`。在主节点上检查：
`curl -s -o /dev/null -w "%{http_code}\n" http://100.64.0.12:7718/cluster/v1/info` 返回 `401` 即网络已通
（超时多半是防火墙丢包）。

在主节点（Agent 所在机器）上：

```bash
orbit node add http://100.64.0.12:7718   # 提示输入 token：粘贴（不回显）后回车
orbit node ls           # online，显示 GPU 数、租约、排队
orbit resources         # 本机 + 每个 worker 的 GPU 与队列
```

token 不走命令行参数。脚本里可以用管道（`ssh gpu2 orbit node token | orbit node add <url> --token-stdin`）
或 `--token-env VAR`。`orbit node token --rotate` 使旧 token 失效，
之后需在主节点重新 `node add`。`orbit node expose --off` 停止监听。

## 2. 数据与凭据

数据集在各节点分别登记，名字相同、路径各自本地：

```bash
orbit data add imagenet /data/imagenet        # 在每台有这份数据的机器上执行
orbit run -d imagenet --gpus 1 -- python train.py      # 挂载到 /data/imagenet（只读）
orbit run -d weights:/models:rw -- ...                 # 指定目标与读写
```

需要 Agent 凭据（`--auth`）的 Run 只放到有同名 auth profile 且装有对应 CLI 的节点，排队原因会写明。
`passEnv` 的变量取自 worker daemon 的环境，放置时不检查，需自行保证各节点一致。

## 3. 放置规则

- 先本机，再按名字顺序的在线 worker；都放不下时排队，`orbit ps` / Web 显示每个节点的原因。
- `--node <name>` 钉住节点。process 后端、`-m` 宿主路径 mount、`--no-snapshot` 的项目只在提交节点运行。
- 代码快照按内容哈希上传一次，之后同样内容的 Run 不再上传。
- 远端 Run 的日志、指标、事件回传主节点（`orbit logs/show`、Web 照常可用）；产物留在 worker，
  Web Artifacts 与 `files/*` 经主节点代理读取，worker 离线时暂不可读。
- `orbit cancel` 转发到 worker；worker 暂时不可达时，取消会在其恢复后送达。

远程任务可以已经 `succeeded`、清理完成，但日志和指标仍在回传。`orbit show <id>` 与 Web 会显示
`Records are still syncing`；此时下载只含主节点已收到的日志，暂不能删除该 Run。保持原 worker 在线即可继续同步，
主节点重启会从已收集的文件长度续传；记录传输不会延长已经确认清理的资源预留。
`orbit logs <id> --follow` 等到日志收齐才退出；`orbit wait` 等待的是执行与清理，不保证镜像记录已经收齐。
API 的远程 `recordSync` 为 `pending` / `complete`，没有同步记录时为 `unknown`；旧 API 可不含此字段。
同步完成仅指 worker 可提供的日志和指标，产物仍在 worker，lost 的执行结果与证据局限不会改变。

worker 恢复时可能重新收集日志。Web 会提示日志已替换或缩短，显示当前版本，并清除旧行号选择；
搜索词保留并重新搜索。`orbit logs --follow` 会向 stderr 提示并重新打印当前日志，所以恢复前的部分内容
可能再次出现在终端。需要最终完整文件时，在同步完成后下载；不要把恢复后的重复输出当成任务执行了两次。
上述行为也适用于本地 Run 的日志替换与恢复。

## 4. 故障

| 现象 | 处理 |
| --- | --- |
| `node ls` 显示 offline | 查 worker daemon 是否在运行、`orbit node expose` 是否 listening、网络与端口 |
| 远端 Run 停在 starting，原因 `queued on <node>` | worker 本机资源不够，正在它自己的队列里 |
| `cluster protocol … expected …` 或 `upgrade Orbit on both` | 同时更新并重启主节点与 worker 的 Orbit daemon，再检查 `node ls` |
| worker 永久下线 | `orbit node rm <name>`；其上未结束的 Run 记为 `lost`，清理与资源释放仍需确认 |
| `bundle exceeds 2048 MiB` | 快照过大：把数据和权重移出仓库，改用 `orbit data` |

bundle 缓存（`~/.orbit/cache/bundles`）不会自动清理；确认没有运行中的 Run 后可以手动删除。

## 5. 同机仿真（开发用）

一台机器上用两个 daemon 模拟两节点，GPU 分开：

```bash
ORBIT_HOME=/tmp/w ORBIT_PORT=7741 ORBIT_NODE=w1 ORBIT_GPUS=2,3 orbit daemon &
ORBIT_HOME=/tmp/p ORBIT_PORT=7740 ORBIT_NODE=p0 ORBIT_GPUS=0,1 orbit daemon &
ORBIT_HOME=/tmp/w ORBIT_PORT=7741 orbit node expose --listen 127.0.0.1:7742
ORBIT_HOME=/tmp/w ORBIT_PORT=7741 orbit node token | ORBIT_HOME=/tmp/p ORBIT_PORT=7740 orbit node add http://127.0.0.1:7742 --token-stdin
```

仿真共用同一个 Docker 与文件系统，不能代替两台真实机器的验证（网络、时钟、不同路径、不同 Docker）。


### Resource reports during dispatch and cleanup

The primary keeps predicted leases for work a worker has not reported yet. These retain RAM not
yet observed in container use, and do not explain away the worker's CPU load merely by aging.
A remote Run that has ended but still holds an active lease during cleanup remains charged until
release is confirmed. Worker admission remains authoritative; old reports without RAM attribution
are treated conservatively. Resources distinguishes system-available RAM from schedulable capacity.


### Startup capacity

Resources and `orbit resources` show each updated node's current environment preparation count,
its concurrent-start limit and any waiting reason. Image pulls, builds and service readiness are
part of preparation; running commands no longer occupy a startup slot. CPU/RAM/GPU reservations
still apply separately.

The primary skips workers whose data disk is below 5 GB or whose reported startup limit is full,
and considers other eligible workers. Dispatches not in the last worker lease report also count
until the worker reports them or confirms they are running. Existing execution is not interrupted.
Old workers without startup counts still receive the disk check; their startup limit is explicitly
unknown and their local scheduler remains responsible for enforcing it.

`orbit run --check` uses the same protection rules. A resource fit is a snapshot, not a start-time
promise: queued work may go first, and the selected worker checks again before launching.


### Remote cleanup and cancellation

Removing a worker registration does not stop its containers. A confirmed Run that disappears from
its worker is also not evidence of cleanup. Orbit keeps `cleanup: failed` (unconfirmed) and its
active reservation; CLI/Web explain that execution may still be using resources. The record cannot
be deleted while cleanup is unconfirmed. An already recorded command failure retains its outcome.

Reconnect the original worker with `orbit node add`, preserving its Orbit state. Mirroring resumes
and releases the reservation only after cleanup is confirmed. A previously recorded `lost` outcome
stays lost; later cleanup does not turn it into a successful evaluation. Available logs and outputs
may be incomplete.

`orbit cancel <id>` and **Run → Cancel on worker** can retain a cancellation request for such a lost
Run. The request survives primary restart and is sent when the original worker is connected again.
The Web button shows **Cancellation requested** until confirmation; this is not a promise that an
offline container has already stopped. You can also inspect or cancel the Run directly on its worker.
If the worker's state has been permanently lost, cleanup remains unconfirmed; no automatic force
release or fresh execution is inferred. Older saved lost records are not retroactively rewritten.
