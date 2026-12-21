# 跨终端会话同步：设计与使用

## 目标

在两台（或多台）macOS 机器之间切换使用 DSH 时，让会话历史和工作区列表保持连贯，但**不移动项目文件**，也不长期占用云盘空间。

## 数据流

```text
机器 A                         共享文件夹                       机器 B
会话日志 ──增量事件──▶  out/A/<session>/<from>-<to>.zst  ◀──读取并导入── 会话日志
                              meta/devices/A.json
                              meta/workspaces/A.json  ◀──工作区路径映射──▶
                              meta/lifecycle/<key>.json ◀──创建者 open/closed──▶
                              meta/acks/A.json        ◀──已导入回执──
```

1. **导出**：A 读取本机会话日志中尚未导出的尾部事件，按批写入 `incrementsDir/A/`。即使还没有对端设备也会完整导出；只有所有已知设备确认后才删除。
2. **导入**：B 扫描其他设备的 `out/`，从连续的批次开始把事件追加到本机会话。新建会话时使用 B 本机的工作区路径作为 `cwd`。
3. **回执**：B 在 `meta/acks/B.json` 记录已导入到的位置。
4. **回收**：A 看到所有需要该工作区的设备都确认收到后，删除自己的增量文件（已发布排除该工作区的设备不计入等待，见“排除工作区”），共享文件夹回到 KB 级。

会话 ID 在导入时保持不变，因此子代理关系、引用和标题都能继续使用。

DSH 的冷会话列表从持久化的投影缓存读取标题，而不是每次打开日志。通过持久化接口导入的新会话没有缓存记录，因此列表原先会先显示「未命名」，直到打开一次才折叠出标题。现在导入成功后只向 `sessionProjectionCache` 写入一条 `title` 投影行（保留已有记录中的其它行），列表即可直接显示标题；进程启动后的首轮同步还会为缺少标题行的既有会话补齐一次。标题事件 `session/title` 是 DSH 单独追加的日志事件，不伴随回合结束的 `session/flush`，所以 `index.js` 另监听 `session/event` 中的 `session/title`，落盘后安排一次同步。反过来，`session/flush` 会先比较持久化事件数与导出游标：打开一个没有新事件的会话不再触发同步。

## 工作区映射

每个工作区有一个跨机器的稳定键（`ws_xxx`）。每台机器在 `meta/workspaces/<device>.json` 里记录该键对应的本地路径和本机 DSH 工作区记录 ID。远端会话导入时：

- 若该键已映射到本机目录且目录存在，会话以本机路径作为 `cwd` 创建，并挂到对应工作区；
- 若该键尚未映射，或映射的只是可重建的占位目录，插件在 `workspaceRoot`（默认 `~/Documents/deepseek-harness`）下按工作区标题创建目录，注册为本机工作区并标记 `provisional`，然后导入会话；
- 只有关闭 `createMissingWorkspaces` 或目录创建失败时，会话才保持待处理，`/sync` 会列出键和远端路径，用 `/sync map <key> <path>` 指定本机目录。

工作区键的绑定顺序：本机已有同路径工作区 → 直接绑定；默认配置（`defaultWorkspaceClosed: true`）下本机同名不同路径的工作区**不再**自动绑定，只有同路径才绑定；`defaultWorkspaceClosed: false` 时恢复“本机存在唯一同名工作区 → 绑定”的旧规则。远端路径在本机存在 → 自动注册并绑定；否则创建占位目录并绑定。

1.0.1 起，`claimLifecycle()` 在首次为一个新 key 建立 lifecycle 时默认发布 `state:'closed'`（`defaultWorkspaceClosed` 默认 true）：首次安装时本机已有工作区因此默认**未启用同步**（`openedAt: null`，客户端显示灰色空心云朵、无小字），不导出/导入其会话，也不靠同名去加入远端的开放工作区。`applyLifecycle` 记录 `record.notEnabled = state==='closed' && openedAt===null`，`workspaceSyncStates()` 暴露 `notEnabled`；`workspaceState()` 对 `notEnabled` 或尚未出现在 map 里的未知工作区返回 `disabled`。要用云朵菜单「启用同步（先完整上传一次）」或 `/sync reopen <key|路径>`（创建者）重新打开，首次打开会如常完整上传历史。`defaultWorkspaceClosed: false` 恢复旧行为（默认 `open` + 同名绑定），仅用于兼容旧配置/测试；若某个 key 已经被远端发布过，补领 lifecycle 时仍保持 `open`，不会被这次默认值关掉。

占位目录名取工作区标题，去掉 `/ \ : * ? " < > |` 和控制字符，最长 64 字符；重名时追加工作区键的短哈希。根目录下已存在的同名目录（包括用户自己的项目）一律不复用，避免把无关目录误绑成工作区。映射记录里的 `provisional` 只存在本机状态中，不会写进共享的 `meta/workspaces`。工作区存在期间如果占位目录被删除，下次导入会按记录的原路径重建，避免同一个键在多个目录之间漂移。

占位工作区指向的是一个空目录。真实项目目录就位后运行 `/sync relink <key> <真实路径>`：如果旧路径是空的占位目录，relink 会先自动删除它，再建立旧路径 → 新路径的符号链接并迁移会话；占位目录非空时拒绝自动删除。relink 完成后 `provisional` 标记消失。

导入时会把日志里的 `working-directory/change` 事件的 `data.cwd` 一并改写（前缀映射），避免会话恢复后工作在旧路径。

### 移动工作区

`/sync relink <key> <new-path>`：

1. 在旧路径建立指向新路径的符号链接；旧路径若已存在，必须是指向新路径的符号链接，或是一个空的占位目录（会被自动删除后重建链接）；
2. 在本机注册新路径的工作区；
3. 把旧工作区的会话挂到新工作区（DSH 用 realpath 校验，符号链接使旧 `cwd` 仍能解析到新目录）；
4. 删除旧工作区记录，更新本机映射。

已有会话的 header `cwd` 保持旧路径，但经符号链接解析后指向新目录，所以继续对话和打开文件都正常。

### 会话迁移到另一个工作区

会话被挂到别的工作区（或 DSH 改了它的 header `cwd`）后，本地 `state.json` 的 `export[sessionId].workspaceKey` 会过时。导出时逐会话比较 `keyForCwd(header.cwd)` 与缓存键：

- 一致：按增量继续导出；
- 不一致且新工作区参与同步：判定会话已换工作区，删掉本机为它导出的旧批次，`fromSeq` 归零，按新键完整重发，并更新缓存键。
- 不一致且新工作区**不参与同步**（未启用、已排除或已关闭）：删掉本机旧批次，并把该会话写入 `state.sessionRemovals`，随本机 `meta/catalog/<device>.json` 的 `removed` 发布。对端读到后停止导出并删除本机的陈旧副本；会话在当前机器上的本地副本保留。若会话后来回到同步工作区（或工作区重新启用），墓碑在完整重发成功后清除，对端会重新导入完整历史。旧版遗留的、位于从未启用工作区且已在 `excludedCatalog` 里的会话，也会在下一次导出时补记墓碑。

这样对端不会把它建在旧工作区。该判断只看 `cwd`，与事件数量无关，所以即使会话内容没变、本会因 `sizeBytes` 相同而跳过导出，也会触发重发。对端已导入的会话在目标工作区仍参与同步时不受影响：工作区键只决定新会话的创建位置，本机已有副本的 `cwd` 不变；只有会话移出共享范围时才通过墓碑撤回。

## 排除工作区

每台机器可以在本机状态里给工作区映射加 `excluded: true`，并把当前排除的工作区发布到 `meta/exclusions/<device>.json`。排除标记本身仍只写 `state.json`，不写共享的 `meta/workspaces/<device>.json`，因此各台机器可以排除不同的工作区；发布排除状态只是让对端知道“这台机器不会再来确认这些工作区的增量”，不影响其他机器之间的同步。

**角色差异**：创建者排除时只停止本机导入/导出，保留本机工作区和会话。参与者排除时按创建者关闭的路径直接清理本机副本：`setWorkspaceExcluded()` 调用 `purgeClosedWorkspace(..., {keepExcluded:true, keepRecord:true})`，删除本机会话、注销工作区（真实项目目录不删，空占位目录会删），把工作区记录保留为 `detached && excluded` 的隐藏 tombstone——它不出现在 `workspaceSyncStates()` 和侧栏，但继续发布排除状态，并让 `/sync include` 能按原来的键/路径/名称重新加入。正在使用的会话沿用关闭清理的延迟机制：`record.detachPending`，`reconcileWorkspaceLifecycles()` 每轮重试，结束后保留 tombstone。升级前已存在、但还没有清理的参与者 `excluded` 记录会在 reconcile 时自动迁移成同样的 tombstone 并删除本机副本。创建者排除后若恢复正常，仍按原来的 `resumed` 全量重发流程；参与者 include 时先 `reviveDetachedWorkspace()` 重新绑定/重建本地映射，再发布 `resumed` 并完整导入。`becomeCreator()` 也允许直接接管一个隐藏 tombstone（内部会先 revive），所以旧版“排除后成为创建者”的能力仍可用。这个 tombstone 不是永久的：如果创建者随后把共享同步关闭（`closed`），或者关闭后重新开启（lifecycle 的 `openedAt` 变了）而本机当时离线、没看到中间的 `closed`，`reconcileWorkspaceLifecycles()` 会删掉这个隐藏记录和对应的排除发布；创建者以后重新开启时本机按新参与者重新发现/完整导入。participant 排除时会把当时 lifecycle 的 `openedAt` 记在 `record.excludedOpenedAt`，用于发现“离线错过了关闭又重开”。如果工作区一直保持 `open` 且没有重新开启，tombstone 仍然保留，继续阻止自动领回并支持 `/sync include`；旧版本留下的 tombstone 没有 `excludedOpenedAt` 时，会在创建者仍 `open` 的某一轮补记当前 `openedAt` 作为基线。

- **导出**：`exportSessions()` 先用 `keyForCwd(header.cwd)` 求出工作区键；键被排除或 tombstone 时跳过该会话，并删除本机已排队的批次、清空 `state.export[sessionId]`。
- **导入**：新会话从首批的 `meta.workspaceKey` 判断；本机已有副本按 `header.cwd` 判断。被排除/已移除时不导入、也不写 ACK。
- **未同步完**：被排除工作区的会话不再因为 catalog 缺尾而阻止打开（它不会再收到尾部），`computePartialSessions()` 会把这些会话从警告列表里剔除。
- **catalog**：创建者本机排除时把该工作区已同步会话的最后 seq 记进 `state.excludedCatalog`（`purgeWorkspaceExports()` 和导出跳过分支都会记录），`writeCatalog()` 仍把它写进共享 catalog，让其他机器的截断副本显示“未同步完”。参与者排除并移除本机副本时与创建者关闭清理一样清掉对应 catalog 条目——它已经从这台设备消失，不再需要别人等它的确认。
- **清理**：创建者排除时 `purgeWorkspaceExports(key)` 删除本机 outbox 中该工作区所有会话的批次并清空导出进度；参与者排除时 `purgeClosedWorkspace()` 额外删除本机会话、注销工作区并清掉 ACK/归档等会话残留（`forgetPurgedSessionResiduals()`）。
- **回收**：`collectGarbage()` 逐批次求出工作区键（优先用 `state.export` 的缓存，其次会话 header，最后读批次 meta），对已发布该工作区排除的对端跳过 ACK 等待。其余设备确认后批次立即删除，不会因为某台机器永久排除而留在共享目录。
- **恢复**：恢复同步时 `setWorkspaceExcluded(key, false)` 在 `resumed` 里记录时间戳；其他机器在下一次导出时看到新的时间戳，会删除自己该工作区的旧批次并从 seq 0 完整重发，所以已被回收的内容仍能补回（依赖对端仍保留本地会话副本）。参与者 tombstone 先 revive 本地映射；本机原副本已经删除时，从其他设备重新导入完整历史。
- **发布**：`writeWorkspaceFile()` 不发布 tombstone（即使还有延迟清理的活会话），`writeExclusions()` 仍把它计入 `excluded`；`adoptRemoteWorkspaces()` 因 tombstone 存在不会把该 key 当新工作区自动领回。

`/sync exclude|include <工作区>`、工具 `session_sync` 的 `exclude`/`include` 动作，以及侧栏云朵菜单里的排除/恢复都调用 `engine.setWorkspaceExcluded()`。参数按“工作区键 → 本机工作区 id → 本机路径 → 唯一名称”的顺序解析（参与者的隐藏 tombstone 没有本机工作区 id，但可按键/路径/唯一名称解析）；排除/恢复后自动触发一次后台同步。工作区名称或路径不唯一时返回候选列表，不猜。

## 工作区创建者与关闭同步

一个工作区的同步集合由它的**创建者**（最先把它放进同步的那台机器）管理。创建者写入共享目录的 `meta/lifecycle/<safeSegment(key)>.json`，其他机器只读：

```json
{ "v": 1, "key": "ws_...", "owner": "dev_...", "ownerName": "A",
  "state": "open | closing | closed", "generation": 1,
  "openedAt": "...", "closingAt": null, "closedAt": null, "updatedAt": "..." }
```

- **认领**：`claimLifecycle()` 在键还没有被任何对端发布时直接认领（`wx` 创建，第一次写入者胜出）。如果键已经被对端发布（例如从 0.6.x 升级，双方早就在同步同一个键），用 `electOwner()` 选出一个创建者：比较各设备在 `meta/workspaces/<device>.json` 里发布的 DSH 工作区 `createdAt`，最早注册的机器胜出；都没有 `createdAt` 时按设备首次加入顺序（`meta/devices` 的 `joinedAt`）和设备 id 兜底。只有胜出者写 lifecycle，其他机器等待。**创建者身份绝不会自动转移**：租约过期、创建者设备被 `/sync forget` 删掉，都不会触发接管；只能由参与者显式“成为创建者”。
- **设备租约与休眠**：`deviceLeaseMs`（默认 7 天，`0` = 永不过期）；`touchDevice()` 每轮同步刷新 `lastSeenAt`，`isDeviceDormant()` 判定 `now - lastSeenAt > deviceLeaseMs`。休眠设备：① `collectGarbage()` 跳过它的 ACK 等待（`dormantPeers`），但**它是该工作区 lifecycle 的 owner 时绝不跳过**——创建者可以一直不在线，为它保留的批次永远不按租约回收；② `closingParticipantIds()` 跳过它，所以休眠参与者不挡住收尾（`closingDrained` 只要求未休眠参与者封印）；③ `computePartialSessions()` 不再用休眠者的旧 catalog 报“未同步完”，但创建者对自己拥有（`state.export[session].workspaceKey` 对应 lifecycle.owner）的会话 catalog 仍算数，不再对别的 owner 的工作区全局豁免；④ 每轮 `exportSessions` 一开始就把 `knownPeers` 里已休眠/消失的 peer 去掉（不能等整轮成功——否则本轮别的会话导出失败 + GC 已按休眠回收批次时，它会留在 `knownPeers`，回来后 `newPeers` 为空，forceFull 永远不触发）；导出成功时再写成 `activePeers`。它租约续上回来后落进 `newPeers` → `forceFull` 从 seq 0 重发全部会话（它被回收的批次因此补齐）。休眠不删除设备文件/workspace 映射/历史；也不会改变 owner。
- **机器身份与旧身份**：`touchDevice()` 写入 `machineId`（macOS 取 `IOPlatformUUID`，Linux 取 `/etc/machine-id`，再与 platform 一起哈希；可用配置 `machineId` 覆盖，测试用）。`deviceSet()` 把本机当前身份和所有 `meta/devices/*.json` 放在一起比较：同一 `machineId`（没有 `machineId` 的旧版记录退化为同 platform + 同名）出现更晚的 `joinedAt`，且旧记录的 `lastSeenAt` 不晚于新身份的 `joinedAt`，就判为 **superseded**。它表示同一台机器之前留下的身份，而不是一个还在运行的参与者。`syncPeers()` 会排除 superseded 记录，所以 `collectGarbage()`、`closingParticipantIds()`、`computePartialSessions()`、`verify()` 与 `compatibilityReport()` 都不再等它；`exportSessions` 开头的 `knownPeers` 清理也会把它移除，它之后若再次上线就会落进 `newPeers` + `gcRemoved` → `forceFull`，与休眠设备回归一致。`scanRemote()` 仍会读取旧身份目录里遗留的批次，避免历史数据因身份更替而丢失。设备文件、ACK、workspace 映射都不会被自动删除；状态弹窗把 superseded 显示为「旧身份（同机已更新）」，`/sync forget` 仍可手动清掉旧记录；按名字匹配到多个设备时 `forgetDevice()` 返回错误并列出设备 id，避免误删当前身份（要用 id 指定）。注意：**两条设备记录如果都在当前 `joinedAt` 之后刷新过 `lastSeenAt`，就视为可能同时在线的两个安装（例如同机并行 profile），仍都会进入 quorum**——修复只忽略确定已被新身份替代的旧记录。
- **显式成为创建者（不自动接管）**：`becomeCreator(ref)` 允许参与者显式接管一个仍可见的工作区，也允许接管参与者本地排除留下的隐藏 tombstone（会先 `reviveDetachedWorkspace()` 重新绑定本地映射）；被创建者关闭后已移除、且不是本地排除的 `detached` 记录仍然拒绝（云朵菜单“成为创建者（接管创建者身份）” → `POST /workspaces {action:'become-creator'}`；`session_sync.become_creator`；`/sync become <工作区>`）。它把 lifecycle 的 `owner` 改成 `this.me`、`ownerName` 改成本机名、`generation+1`，清掉本机的 `excluded`/`sealing`/`sealedGeneration`，state（open/closing/closed）保持不变；原创建者继续正常同步但失去创建者权限。closing 中接管后 generation 变了，其他参与者需要按新代际重新封印。`reconcileWorkspaceLifecycles` / `ensureLifecycle` / `closeWorkspace` / `reopenWorkspace` 不再用 `ownerDeviceGone` 之类的逻辑自动接管。
- **关闭先收尾（closing）**：`closeWorkspace()` 先 `settleRunningSync()` 等当前同步结束，只允许创建者执行。它先写 `state: "closing"`、`generation+1`、`closingAt`，本机停止导出（`exportSessions` 对 owner 跳过）但继续导入。对端读到 `closing` 后**不删除**本地副本：在自己的下一轮照常导出该工作区的增量，然后写 `meta/lifecycle-seals/<safe(key)>/<safe(device)>.json`（`{key, deviceId, generation, sealedAt, sessions: { sessionId: 已导出 seq }}`），并把 `record.sealedGeneration` 记为当前代际。封印不是冻结：之后每轮仍照常导出；如果又产生了新事件，导出 seq 会变高，下一轮重新写 seal 刷新到最新 seq（直到收到 closed 后清理）。
- **收尾判定**：每轮 `runSync` 的导出之后调用 `advanceClosingLifecycles(outbound)`。创建者从 `meta/workspaces/*.json` 找出仍发布该 key、且没有本机排除的对端作为参与者（`closingParticipantIds`），要求每个参与者都有当前 generation 的封印，且创建者本地该会话的事件数（`persistence.stat().eventCount`）不小于封印里的 seq，并且该会话不在本轮 `conflictSessions` 里（事件数相同但内容分叉的导入冲突必须算未收齐，`closingDrained`）。
- **提交确认（committing）**：`closingDrained` 通过后创建者不是直接写 closed，而是写 `state:"committing"`（同一 generation）。参与者读到 committing 后仍照常导出、刷新 seal，并写 `meta/lifecycle-acks/<safe(key)>/<safe(device)>.json`（`{key, deviceId, generation, acknowledgedAt, sessions}`，seq 与其最新 seal 相同）。创建者的 `committingAcked()` 要求每个参与者的 ack 存在、generation 相同、且 `canonicalJson(ack.sessions) === canonicalJson(seal.sessions)`（并重新满足 `closingDrained`），才调用 `finalizeClose()`：`purgeWorkspaceExports(key, {keepCatalog:false})` 清空待发送增量/游标、清 `excludedCatalog`、置 `excluded`、写 `state:"closed"`，再删掉 `meta/lifecycle-seals/<key>/` 与 `meta/lifecycle-acks/<key>/`。若某参与者又导出了更高 seq，seal 变了而 ack 对不上 → 创建者继续 import/等待。这保证了「A 离线时关闭、B 期间又有增量」时，A 重新上线先导入 B 的增量，再提交确认后才 closed；有参与者未封印/未确认时会停在 closing/committing。
- **quiesce 写屏障**：参与者 `reconcile` 在 closing/committing 时置 `record.sealing = true`。`advanceClosingLifecycles` 写 seal 前先 `workspaceHasActiveWork(key)`：对工作区每个会话调用 `ctx.waterfall('workspace/session-activity', { sessionId })`（DSH 的 turn/job/subagent/schedule 提供方），有活动就跳过本轮、不 seal。`index.js` 的 `agent/pre-step` 在 `isPartial` 检查前先查 `isSessionClosingHold(sessionId)`（`state.export[sessionId].workspaceKey` → `record.closing === true && record.owner !== this.me`）→ `{kind:'reject'}`。于是 seal 前该工作区没有活跃回合，新回合也进不来（hidden UI 只是额外一层）。
- **迟到写入 guard**：`writeSeal` 把当时的 sessions seq 快照存进 `record.sealedSessions`。非创建者 `reconcile` 看到 `closed` 时先调用 `isLateAfterClose(key, record, document)`：若 `sealedGeneration === generation` 且有工作区会话的 `localEventCount(id) > sealedSessions[id]`（漏网的新事件）→ **不 purge**，设 `record.lateGeneration = generation`、`record.closing = true`（继续隐藏）并 persist；之后每轮 `lateGeneration === generation` 时跳过清理。`runSync` 在 export 之后 `flushLateClosedWorkspaces()` 用 closed doc 的 generation 重新 `writeSeal` 并写 `meta/lifecycle-late/<key>/<device>.json`；`collectGarbage` 在有 `lateGeneration` 时跳过该工作区的批次（创建者已 excluded，不会 ACK，否则会被回收）。创建者 `reconcile` 在 closed 且 `hasLateClose` 时 `revertLateClose()`：写回 `state:'closing'`、`generation+1`、清 `excluded`/seal 状态、删 late 目录，同一轮 import 吃进迟到事件，然后重新走 closing→committing→closed。
- **关闭中参与者界面**：默认情况下 participant 的 `record.closing` 为 true 时 `workspaceSyncStates()` 返回 `hidden: true` 和 `hiddenSessionIds`（客户端隐藏工作区行和会话行）。若该工作区还有活动（`workspaceHasActiveWork(key)` 为 true），`advanceClosingLifecycles` 置 `record.closingWaiting = true` 并 `persistState`，`workspaceSyncStates()` 返回 `closingWaiting: true, hidden: false`；客户端 `workspaceState()` 返回新状态 `closingWait`，徽标是“云朵 + 暂停竖线”（`SYNC_GLYPHS.closingWait`，琥珀色），标题旁追加 4 字小字 `等待关闭`（`workspaceClosingWaitNote`，`data-session-sync-note`，tooltip 用 `workspaceClosingWait` 说明）。另外 `excluded` 加 3 字 `已排除`（`workspaceExcludedNote`，灰色）、`closed` 加 3 字 `待收尾`（`workspaceClosedNote`，灰色，与灰色减号云朵一致）、`closing` 加 3 字 `关闭中`（`workspaceClosingNote`，琥珀色）；`included` 不加小字，`disabled`（灰色空心云朵）也不加小字（映射表 `STATE_NOTE_KEYS`）。参与者排除后会直接移除本机工作区（tombstone 不出现在 `workspaceSyncStates()` 中），因此 `excluded` 状态只还会出现在创建者本机排除的工作区上。活动结束后 `closingWaiting` 被删、恢复 `hidden: true` 并开始 seal。菜单的 `closing` 判断把 `closingWait` 与 `closing` 一样对待（仍可“强制封印”），但提示换成 `closingWaitByOther`。活动判定来自 `ctx.waterfall('workspace/session-activity', {sessionId})`。
- **延迟清理（live 会话）**：`purgeClosedWorkspace` 遇到 `isLive(sessionId)`（或删除失败）时不强删，记入 `pendingIds`；`record.detached = true`、`record.detachPending = true`，并**保留** `sealedGeneration`/`sealedSessions`/`lateGeneration`、该会话的 `state.export` 游标与 `record.closing = true`（因此 `isSessionClosingHold` 仍挡住新的 pre-step，`isLateAfterClose` 仍能比对）。`keyForCwd()` 对 `detachPending === true` 的记录仍映射回原 workspace key，避免 cursor 变成 `path:`。pending 期间新增事件 → `isLateAfterClose` 照常触发 late：`isWorkspaceInactive()` 对 late 的 detached 记录返回 false，`exportSessions` 仍可导出。创建者 `revertLateClose` 后，参与者在 closing/committing 分支看到 `record.detached === true` 会 `reviveDetachedWorkspace()` 重新注册工作区并重新 `applyLifecycle` → `record.sealing = true`，可再次 seal。只有 `pending === 0` 时才删除这些快照/标志，并进一步删除整条 `state.workspaces[key]` 记录与相关元数据（见对端清理）。
- **0.23.0 陈旧 committing 保护**：`writeCommitAck` 设置 `record.committedGeneration = generation`。之后参与者在 committing 又导出了新 seq 时，`advanceClosingLifecycles` 发现 `exportedSeqsFor(key)` 与已确认的 `record.sealedSessions` 不一致 → **不再 writeSeal/重写 ack**，而是置 `record.lateGeneration = generation` 并 `writeLateClose`；`flushLateClosedWorkspaces` 同时接受 `closed` 和 `committing` 的 late；创建者在 committing 的 `advance` 开头看到 `hasLateClose` 就 `revertLateClose()` 退回新 generation；`committingAcked` 也先检查 late。这样 A 不会因为拿到旧 ack/旧 seal 就关闭而漏掉 B 的新导出。`lateGeneration === generation` 在 committing 分支不再被 reconcile 清掉（只有 closing 新 gen 才清）。
- **0.23.0 延迟清理的参与者仍算参与**：`writeWorkspaceFile` 对 `detachPending === true` 的记录仍发布 workspace 映射，`closingParticipantIds` 能看到它。这样 live 延迟清理中 B 报 late 后，A 回到 closing 的判定会继续等 B 的新 generation seal，不会立刻 committing/closed。
- **0.23.0 没有 seal 的本地数据也走 late**：`isLateAfterClose` 在 `record.sealedGeneration !== document.generation` 且本地有事件时返回 true（休眠错过关闭、刚恢复的设备），不再直接 purge；`record.excluded === true` 仍维持原来“本机排除则读 closed 后清理”的语义。显式 `--force` 关闭会在 lifecycle 写 `forced: true`，`isLateAfterClose` 对它跳过（force 是明确要丢未回传增量的逃生口）。
- **0.23.0 其它修正**：`becomeCreator` 清掉 `excluded` 时补写 `state.resumed[key]` 让对端重发完整历史；`closed` 状态拒绝 `becomeCreator`（不在没有 seal 轮次的情况下 generation+1 后 purge 原创建者）；`workspaceSyncStates` 的 `hidden` 在 `record.excluded === true` 时为 false（排除优先、不再永久隐藏）；`keyForCwd` 优先匹配非 detached 的 workspace，`detachPending` 只作回退；`isSessionClosingHold` 改为 async，未导出 cursor 的 session 会从 `sessionPersistence.stat().header.cwd` + `keyForCwd` 兜底；`sessionActivity` 的 waterfall 抛错时返回合成的活动项（fail closed），`closingWaiting` 的活动判断移到失败检查之前，避免导出失败时状态残留。
- **等待与强制**：`/sync close` 在 closing 状态重复调用只会报告还在等哪些设备；`/sync reopen` 在 closing 状态可取消关闭（同样走完整上传）。`closeWorkspace(ref, {force:true})`（`/sync close --force <工作区>`、`session_sync.close` 的 `force:true`、POST 的 `force:true`）跳过等待直接 `finalizeClose`，会丢掉未回传的增量。`/sync forget <设备>` 会使它不再出现在参与者里（但不会把创建者身份转给谁；要换创建者请显式 `becomeCreator`）。超过 `deviceLeaseMs` 未同步的参与者会先被当作休眠，不再阻挡收尾；创建者不会因租约被跳过。
- **对端清理**：每次同步在导入之前运行 `reconcileWorkspaceLifecycles()`。非创建者读到 `closed` 时调用 `purgeClosedWorkspace()`：
  1. 像迁移插件的彻底删除一样收集会话：工作区登记里的 `sessionIds`、本机 cwd 位于工作区路径下的会话（原始路径和 realpath 都比较）、`state.export` 中该键的会话、这些会话沿 `parentSession` 递归得到的委托子会话，以及上一轮留下的 `record.purgePendingIds`；逐个删除（优先用 `sessionPersistence.delete`，否则按 `stat().location.path` 删除会话目录并 emit `api-session/removed`），随后删除对应会话的投影缓存标题行；活动中的会话跳过，记入 `pendingIds` 并持久化到 `record.purgePendingIds`，留给下一轮；
  2. 删除本机 outbox、导出游标、`threads` 和 `excludedCatalog` 里的对应项；`forgetPurgedSessionResiduals()` 同时清 `acks` 里的 `${device}/${sessionId}` 键、`sessionOrigins`，发布一条更新的 `archiveRecords[id]={archived:false,at}` LWW 决定后调用 `workspaceRegistry.unarchiveSession()`，并调用 `unpinSession()` 清掉置顶；成功才清 `archiveSeen[id]`，失败则保留 `archiveSeen` 让下一轮 `syncArchiveState()` 按合并后的 false 记录重试。`pruneAckEntriesForMissingSessions()` 会清掉本地已不存在会话的孤儿 ACK（迁移 1.0.2 旧 detached 记录的关键）；`writeAcks()` / `writeArchiveFile()` 必须在删 workspace 记录和 `persistState()` 之前落盘；
  3. `workspaceRegistry.delete()` 注销侧栏工作区（失败时保留 `workspaceId` 并标记 `detachPending`，下一轮重试；此时 `refreshWorkspaces()` 对 `detachPending` 且 `workspaceId` 匹配的 detached 记录仍保持绑定，不会给同一路径另建一个新 key），空的自建占位目录 `rmdir`（真实项目目录不动）；随后重建工作区 registry 的 header 索引，并删除会话持久化根下因会话被删而变空的 `--cwd--` 项目目录；
  4. 工作区路径是文件系统根目录、路径存在但不是目录、或目录内还有其它已登记工作区时，本轮直接返回 `blocked` 并只记录 warning，不删任何内容，等条件解除后重试；
  5. `pending === 0` 且工作区登记确实注销后，**删除整条 `state.workspaces[key]` 记录**（不再保留 `detached` 的 path/title 记忆），并清 `state.resumed[key]` / `resumedSeen[key]`；`writeWorkspaceFile()` 不再发布它，`workspaceSyncStates()` 也不再返回它。`pending > 0`（有 live 会话没删）时暂时保留 detached/detachPending 记录以便下一轮重试；等 pending 归零再整条删除。旧的 detached 记录在被读到 `closed` 时也会走同样清理（若迟到的本地数据存在仍先走 late guard）。
- **重开**：`reopenWorkspace()` 只允许创建者，`closed`、`closing` 或 `committing` 状态都可以（后两者等于取消关闭）。清掉 `excluded` 后先 `resetWorkspaceExports()` 再调用 `exportSessions()`，从 seq 0 完整上传；从 `closing` 重开时会在 export 前把内存 `lifecycleIndex` 中该 key 临时视为 `open`（否则 `ownerClosing` 会跳过导出），失败则恢复原 index 与 `excluded`、保持原状态供重试。全部成功后写 `state: "open"`、`generation+1`、`closedAt: null`，并清掉 `record.sealing/sealedGeneration` 和 seals 目录。全部成功后还删掉 `meta/lifecycle-acks/<key>/`。因为 open 在完整上传之后才发布，对端不会看到半截历史。
- **对端恢复**：清理完成后对端已经没有该 key 的任何 `state.workspaces` 记录。创建者 reopen 后，对端像新机器一样：`refreshWorkspaces()` 的 `adoptRemoteWorkspaces()` 发现远端 `open` 的工作区并创建/绑定本地目录，然后从 seq 0 完整导入。**不再有本机原路径记忆**：远端 path 在本机不存在时会按新机器流程在 `workspaceRoot` 下建占位目录，需要 `/sync relink <key> <原目录>` 迁回；若本机同路径存在则直接绑定。`reviveDetachedWorkspace()` 现在只在 live 延迟清理尚未完成（`await` late revert 等）时用于把临时 `detached` 记录接回，不用于完成后。
- **导入/导出**：本机排除（`excluded`，包括参与者排除留下的 tombstone）或被创建者关闭后本地移除（`detached`）由 `isWorkspaceInactive()` 跳过；创建者处于 `closing` 或 `committing` 时 `exportSessions` 跳过但 `importSessions` 仍允许（收尾需要），对端在 `closing`/`committing` 期间持续导出、刷新封印并写 commit ack（不会因为已有封印就停止），创建者停止导出；`state: "closed"` 且非创建者由 `isWorkspaceClosed()` 跳过。
- **与仅本机排除的区别**：`exclude` 不写 lifecycle、不删对端副本；参与者 exclude 会删除本机副本并保留隐藏 tombstone，创建者 exclude 只停止本机导入/导出并保留本机副本；`close` 写 lifecycle、让对端删除副本、只有创建者能做。

### 跨设备会话的运行时上下文

- 每次 `importSession()` 成功导入（首次落地或新增事件）后，在本机 `state.sessionOrigins[sessionId]` 记一条 `{ deviceId, deviceName, at }`（不入共享目录）。这是只用于提示的轻量记录；会话被 purge 时由 `forgetPurgedSessionResiduals()` 一起删除。
- `index.js` 在 `systemPrompt` 服务就绪后注册 `systemPrompt.context({ name:'session-sync:cross-device', order: getContextOrder('WORKING_DIRECTORY')+1, required:true, interpolate:false, text: (assembly) => engine.sessionSyncContext(sessionId) })`。`sessionId` 取 `assembly.session.id`（或 `assembly.agent.session.id`）。没有本机 `sessionOrigins` 的会话返回空串，不贡献任何内容。
- 有来源时文本固定为：`Cross-device sync: this conversation was synced from "<source>" and is now on "<deviceName>". Absolute paths in earlier messages or tool output may belong to another machine and may not exist here. Treat the current working directory as authoritative and verify paths outside it before use.`
- 这是 DSH 的 runtime context，不新增可见聊天消息，不改写历史中的任何绝对路径；只按当前 agent 的单条记录生成 2–3 行，prompt 成本是 O(1)，不随工作区/会话数增长。该条目 `required:true`，即便限制了可选 runtime context 也会保留。

### 侧栏图标

当前 `@deepseek-ai/dsh-client-ui-workspace` 没有给工作区标题分配 slot（只有会话行的 leading/trailing/hover 三个 seat），`sidebar.workspaces` 又是 `single` 种类，不能叠加装饰。客户端因此监听侧栏里稳定的 `data-row-key="workspace:<workspaceId>"` 行，在标题容器内追加一个 14px 徽标：

- 未启用同步：灰色空心云朵（只有云朵轮廓，`SYNC_GLYPHS.disabled`；无小字、无皇冠），提示“未启用跨终端同步”。全新安装时未知/从未开启的本地工作区属于此状态；创建者点菜单显示「启用同步（先完整上传一次）」；
- 参与同步：绿色云朵 + 勾，提示“参与跨终端同步”；
- 已排除：灰色云朵 + 斜线，提示“已排除，不参与跨终端同步”，标题旁有灰色小字 `已排除`；
- 已关闭、但还在等参与设备封印：琥珀色云朵 + 三个点，提示“已关闭同步，等待参与设备封印（还有增量未回传）”（对应 `workspaceSyncStates()` 的 `closing: true`；真正 `closed` 后变回灰色云朵 + 减号，并加灰色小字 `待收尾`）。创建者的云朵菜单在这个状态下多一项“强制封印（不等待参与者增量）”，点击后确认（`forceCloseConfirm`）并 POST `{workspaceId, action: 'close', force: true}` → `closeWorkspace(ref, {force:true})` → 立即 `finalizeClose()`。
- **创建者的皇冠**：`isOwner` 的工作区，以上（除灰色空心未启用）状态图标上方都会多一个小皇冠（`SYNC_GLYPHS_OWNER`：在每个 `SYNC_GLYPHS` 内容前加 `OWNER_CROWN_GLYPH`，云端正文 `translate(0 1.6)` 下移留位；菜单状态行也用同一个 `glyphForState(state, isOwner)`）。徽标记录 `data-session-sync-owner`，`becomeCreator` 改变 `isOwner` 后会重建徽标、立刻出现/去掉皇冠。

同时把标题容器改成横向排列，让图标紧挨名称。行被 React 复用或重建时由 `MutationObserver`（只在新增节点属于工作区行时调度）补齐，避免在聊天流式渲染时频繁查询。状态来自 `GET /plugins/session-sync/partials` 的 `workspaces` 数组，每 5 秒刷新一次；切换动作通过 `POST /plugins/session-sync/workspaces` 发回 Host，两个路由都用进程内 token 校验。图标只出现在按工作区分组/工作区树的标题行；单列表视图没有标题行。菜单对创建者额外提供“关闭工作区同步（其他设备删除本地副本）”/“重新开启同步（先完整上传一次）”；关闭中还会提供“强制封印（不等待参与者增量）”。对非创建者在关闭/正在关闭状态下只显示对应说明；所有非创建者（仍在工作区里的参与者）的菜单里都有“成为创建者（接管创建者身份）”，确认后发 `POST {action:'become-creator'}` → `becomeCreator()`（不会自动发生）。

图标本身是一个 `<button>`：点击会在 `shell.overlay` 里打开一个锚定在图标旁的小菜单（`WorkspaceSyncMenu`），菜单里有当前状态和排除/恢复项。它是工作区级操作的唯一图形入口；宿主的工作区右键菜单不再由本插件扩展。点击、`pointerdown` 和 Enter/Space 都会阻止冒泡，避免触发行展开或拖拽。

### 插件页操作菜单

「插件」页的 bundle 详情页由 `@deepseek-ai/dsh-client-ui-plugin-manager` 提供，它声明了 `plugins.detail.actions` 槽位，把条目渲染在标题栏右侧、开关和卸载按钮之前。本插件在该槽位注册一个「操作」按钮，只对 `subject.kind === 'bundle' && subject.pkg.name === '@local/session-sync'` 渲染；其他 bundle 或 row 的详情页返回 `null`。

菜单本身和状态对话框都注册在 `shell.overlay`，用固定定位渲染，避免详情页滚动容器或 `overflow` 裁掉下拉内容。按钮点击时把 `getBoundingClientRect()` 存进内存 store，菜单据此选择向下或向上展开；滚动、窗口尺寸变化、Escape 和点击遮罩都会关闭。

操作菜单的动作都走 Host 的 `POST /plugins/session-sync/ops`，请求体是 `{ action: 'status' | 'sync' | 'verify' | 'update' }`：

- `status` 调 `engine.status()`，返回设备、目录、上次同步、待发送/待导入统计、未同步会话、冲突、待映射工作区、对端和最近错误；
- `sync` 调 `engine.sync('ui')`，返回 report 和同步后的 status；
- `verify` 调 `engine.verify()`，返回 `reports` 数组（`peer / same / different / missing / samples`，其中 `samples` 是 `{ kind: 'missing' | 'different', sessionId, local?, peer? }`，供 UI 按语言渲染）和同步后的 status。
- `update` 调 `updater.check({ install: true })`，返回 `outcome`（`updated | installed | up-to-date | available | error`）、`fromVersion`、`toVersion`、`error`，以及最新的 `update` 状态；发现新版本时会在请求里完成下载、校验和安装（`updated` 表示已经热重载，`installed` 表示等待重启）。

这条路由和 `/plugins/session-sync/partials`、`/workspaces` 一样用进程内 token 校验，只接受 POST，请求体上限 64 KiB。UI 不复制引擎逻辑，和 `/sync` 命令、`session_sync` 工具调用的是同一套方法；「复制共享目录路径」先取一次 status，再用 `navigator.clipboard.writeText` 写入剪贴板。

### 新会话按钮下方、滚动区之外

`sidebar.session.action` 是 `hoc` 槽位，包住 New Session 行里的 Tooltip + 按钮，owner props 只有 `{ wide }`，原内容以 `children` 传入。插件注册 `session-sync-dock`，返回一个纵向列：**原来的 New Session 内容在上，同步行在下**。这个 HOC 位于 `.newSessionRow` 里，而 `.newSessionRow` 是 `.scrollRegion` 之前的兄弟节点，所以同步行在滚动区之外，下面的面板列表（插件/更多）和工作区列表滚动时它保持不动。

- 展开时是 42px 的整行：云朵图标 + 「同步」+ 下拉箭头 + 右侧状态；折叠成 56px 图标栏时是 36px 图标按钮，状态点/数字叠在右上角。同步行用 `wide` 切换两种布局。
- 宿主只在当前 Peer 可以新建会话时渲染这一行（`canStartSession`）；没有新建会话权限时它和 New Session 一起消失。
- `sidebar.session.action` 是 HOC，别的插件也会包这一行。官方 `@deepseek-ai/dsh-deepseek-chat-import` 以默认 order 0 在外层追加一个 38px 导入按钮，本插件 order 20 在内层；两者同时启用时导入按钮会与本插件的列并排，列宽减去 38px（New Session 与同步行都变窄）。当前 profile 没有启用 chat-import；以后同时使用时可以接受这种并排，或调整 order 后重新检查。
- 状态来自和侧栏云朵图标同一个 5 秒轮询。`GET /partials` 同时返回 `enabled`、`lastError`、`lastSyncAt`，加上 `partials.size`，得到灰（尚未读到 / 本次启动后尚未同步 / 同步关闭）、绿（正常）、琥珀（有未同步完的会话，数字是会话数）、红（最近一次同步或轮询失败）四种状态；圆点右侧另有 11px 短标签（正常 / 未同步完 / 异常 / 已关闭 / 尚未同步 / 读取中，标记为 aria-hidden，完整状态仍由按钮 aria-label 承担），悬停再补上次同步时间，避免把整段状态塞进可访问名称。
- 点击打开的是和插件详情页同一个操作菜单。入口用 `openPluginMenu(anchor, 'session', { rail: !wide })` 把按钮矩形和触发元素写进内存 store，菜单仍在 `shell.overlay` 里固定定位；折叠/展开侧栏时会把已打开的菜单关掉。
- 侧栏入口没有复制引擎逻辑：菜单里的动作仍然走 `POST /plugins/session-sync/ops` 和 `/workspaces`。

### 同步状态弹窗

「查看同步状态…」打开的 `PluginStatusDialog` 在 `status` 分支里按用途分块，不再把所有字段平铺成 12 行。数据仍来自 `POST /plugins/session-sync/ops { action:'status' }`（`engine.status()`），没有新增 Host 路由。

- 顶部：状态徽标和一行 meta（本机设备名 / 设备 id、上次同步时间）。
- **需要处理**：只在出现问题时出现，无问题时整块省略。显示插件协议版本不兼容（`status.compatibility.peers` 的 name / pluginVersion / protocolVersion / status；`localProtocolVersion`）、`lastError`（compatibility 已给出信息时不再重复显示原文）、`lastImportError`、未同步完整会话数、冲突文件数、待映射工作区列表。协议较旧的 ignored 对端不进入“需要处理”，仅在对端设备行的“旧协议，已忽略”标记里显示。
- 统计卡片：待发送、待导入（`outbox` / `inbox` 的 sessions、files、bytes）、未同步完整会话数、冲突文件数。
- 对端设备：名字、插件版本（无则「版本未知」）、`dormant` 休眠标记、`superseded`「旧身份（同机已更新）」标记、最近出现时间；这些字段来自 `status.peers`，此前弹窗只显示名字和时间。最近出现时间用 `formatRelativeTime()` 显示相对时间（刚刚 / N 分钟前 / N 小时前 / N 天前 / N 个月前 / N 年前），`title` 里保留 `formatTime()` 的完整本地时间；`/sync` 文本状态里的“最后出现”使用同一套中文相对时间。
- 更新：`status.pluginVersion` / `status.update` 的 `updateSummaryText()`（自动更新状态、最近检查 / 失败原因）。
- 目录：`syncDir`（可复制）与 `incrementsDir`，带 iCloud 标记。
- 本机已排除并移除的工作区：`status.localExcludedWorkspaces` 由 `/sync` 文本状态列出（`/sync include <键>` 恢复）；状态弹窗暂不单独展示。
- 底部按钮：检查更新 / 刷新 / 关闭。

弹窗沿用原来的 `shell.overlay` 固定定位、焦点陷阱、Esc 关闭和 `pluginError` 内联错误；`dialog.kind === 'verify'` 的对照结果分支不变。

### 地址与令牌的传递（桌面应用）

桌面应用不通过 Host 的 `webServer` 渲染 index：它自己从 `dsh-web-frontend/dist` 读取静态 `index.html`，再用 IPC 把 Host 收集到的注入表交给页面（`dshDesktopBoot.ready()` → `applyIndexInjections`）。因此 `tapIndex` 这种只改服务端 HTML 的写法在桌面窗口里**永远到不了页面**，页面拿不到 token，云朵图标菜单能打开但“排除此工作区”会静默失败。

插件改为在 `webserver/index-inject` 事件里推入两条结构化注入行：

- `{ kind: 'global', name: '__DSH_SESSION_SYNC__', value: { token, route, action, ops } }`：浏览器页面和桌面启动载荷都会执行；
- `{ kind: 'html', placement: 'head', html: '<meta name="dsh-session-sync-*">' }`：服务端渲染的页面可以直接从 HTML 里重新发现地址（含 `dsh-session-sync-ops`）。

客户端先读 `globalThis.__DSH_SESSION_SYNC__`，再读 meta；两者都没有时重新请求当前 index 解析注入（服务端渲染的页面可自愈）。请求遇到 403（页面早于一次 Host 插件重载）也会强制重新发现一次并重试。token 用 `globalThis[Symbol.for('@local/session-sync/token')]` 在进程内共享，插件重载不会让它失效；只有 Host 进程重启才会换新 token，而桌面窗口也会随重启重建。

所有失败路径都会经宿主的通知服务给出可见提示（没有通知服务时退回 console），不再静默返回。

工作区右键菜单不再追加本插件的条目：工作区级的操作只放在云朵图标菜单里（`WorkspaceSyncMenu`），避免同一个动作在宿主菜单里重复出现。`contextMenus` 服务仍然保留，用它的 `notify()` 显示同步结果和失败提示；`package.json` 的 `dsh.client.inject` 仍列着 `@deepseek-ai/dsh-client-ui-context-menu` 只是为了这个服务的加载顺序。通知服务不可用时仍然退回 console。

### 新设备加入

`exportSessions()` 把不在 `state.knownPeers` 里的设备视为新对端。只要本机回收过增量（`state.gcRemoved > 0`），就删除自己的旧批次并把每个会话从 seq 0 重新导出（`forceFull`）；尚未回收的批次本来就在共享目录里，新设备可以直接导入。因此回收不会让后来加入的机器丢历史，代价是它加入时相关机器会做一轮全量重传，之后回到增量。

`knownPeers` 只在一轮导出完全没有失败时更新，所以失败的轮次会在下一次继续按全量重试。新设备是否出现取决于它写入的 `meta/devices/<id>.json` 是否已被其他机器看到，跨机文件同步有延迟时最多等一个同步周期。

新机器不需要手动点同步：Host 的 `apply()` 在加载时自动 `engine.init()` → 启动 watcher → `engine.sync('startup')`；其他机器通过 watcher 看到新设备记录后会自动重发一次完整历史，新机器再被 watcher 触发同步并导入。若某个工作区在远端只有工作区记录、没有任何会话，`adoptRemoteWorkspaces()` 也会在 `createMissingWorkspaces`（默认 true）下创建占位目录并注册工作区，所以它不依赖第一次会话导入才会出现在侧栏。

## 归档状态同步

DSH 的归档保存在 workspace 领域的全局集合 `workspaceRegistry.archivedSessionIds` 里（单个会话归档和“归档工作区”= `archiveAllSessions` 都写这个集合），不在会话日志里，所以单独同步：

- 共享目录 `meta/archive/<device>.json` = `{ v, deviceId, updatedAt, records: { sessionId: { archived: boolean, at: number } } }`。只有每台机器自己的文件。
- 每轮 `syncArchiveState()`（`importSessions` 之后调用，`init` 也会调用）：读本机 `workspaceRegistry.archivedSessionIds` 与上次记录的 `state.archiveSeen` 做差 → 本机新发生的归档/取消归档写成自己的 record（`at = Date.now()`）；然后合并所有设备的 records（按 `at`、再用 deviceId 决胜的 last-writer-wins），对与本地不同的会话调用 `workspaceRegistry.archiveSession(id)` / `unarchiveSession(id)`，成功后更新 `archiveSeen`，避免把远端决定回写成自己的新动作造成乒乓。
- 归档遇到本机正在使用的会话时 `archiveSession` 会拒绝（`WorkspaceActiveSessionError`）；捕获后不更新 `archiveSeen`，下一次同步重试，直到会话空闲归档成功。未知会话（尚未同步到本机）同样留待下次。
- `state.archiveSeen` 持久化在本地 `state.json`，重启不会把旧的归档状态当成新动作覆盖掉别端更新的取消归档决定。升级前已经归档的会话在第一次同步会被当作本机的初始决定发布，从而传播给其他端。
- DSH 的归档/取消归档会写 workspace domain，不会触发 `session/flush`；`index.js` 另监听 `domain/changed`（`domain === 'workspace' && table === '' && put` 且带 `archivedSessionIds`）→ `engine.scheduleFlushSync()`，让本机归档能较快进入同步（默认 15s 防抖；对端靠 watcher 立即触发，另有 24h 兜底）。
- 归档记录 `meta/archive/<device>.json` 写入 `pluginVersion` 并在 `readArchiveRecords()` 里用 `documentVersionIssue()` 跳过更新/非法版本文档（与其它 meta 一致）。本地决定的时间戳用 `domain/changed` 记下的 `archiveChangeAt`（用户动作发生时），不是同步时重打的 `Date.now()`；`/sync forget <device>` 会一并删除它的 archive 记录并走 `mutationCompatibilityBlock()`。
- 归档状态只表示 DSH 的归档集合；它不改变 lifecycle/创建者/lease，不触发 close 或删除。`archiveAllSessions` 就是对工作区当时每个未归档会话 id 各写一条决定。后来新导入的会话 id 不在已归档集合里，会正常显示；再点一次“归档所有会话”即可。

## 冲突

导入一批事件时，如果本机在同一区间已有不同的事件（说明两台机器都从同一个点继续了对话），插件会自动把两个分支都保留成普通会话，不需要用户选择：

- 先找两边第一处分歧 `p`，对 `events[0..p]` 计算跨设备一致的 branch key（`working-directory/change` 的 cwd 在哈希前置为占位符，因为那是同步层唯一按机器改写的字段）。key 较小的一支继续使用原 `sessionId`，另一支用原 `sessionId` 和该分支 key 派生确定的 fork sessionId（`session-…`）；每台机器独立算出同一个结果。
- 本机分支赢：远端分支完整克隆为 fork 会话，原会话不动。本机分支输：先把本地分支完整克隆到同一个 fork id，再删掉原会话并用胜出分支重建原 `sessionId`（保留原 header、`isSeeded`、`inheritedEventCount`），重新挂回原工作区并从 seq 0 重导出；旧分支的 outbox 和导出游标被清理。新 fork 在同一个工作区里可见并像普通会话一样继续同步。
- 只在远端所有 batch 都到齐、能拼出完整日志时才分叉（GC 只保留未 ACK 的尾批，因此用本地已确认的共同前缀补全分支）；否则沿用旧流程：写 `meta/conflicts/<source>-<session>-<time>.json`，`conflictSessions` 记入该会话，下一轮重试。自动分叉成功后清掉该 `sessionId` 的旧冲突提示文件；`lastReport.inbound.autoForked` 是本轮自动处理的会话数。
- 本机正在使用（live）的会话仍和普通导入一样跳过，不会在会话打开时被替换；等它不再 live 后的下一轮同步再自动分叉。
- 关闭中的工作区（`closing` / `committing`）不自动分叉：新 fork 不在已签发的 seal/session 集合里，仍走旧的“冲突阻挡收齐”逻辑。
- fork 会复制原 header 和整段事件（包括已有的 `session/title`），所以目前和原会话同名，不会自动加「冲突副本」后缀。
- 顺带修了 ACK 的边界：`verifiedSeq` 原来从 `currentSeq` 开始，本地领先远端时会提前 ACK 到自己的长度，对端随后 GC 掉揭示冲突的批次；现在只 ACK 本轮由该来源 batch 实际验证过的前缀，两台机器下一轮才能看到同一对分支并独立算出同一个分叉结果。

### thread 与分支标识（0.27.0）

- `state.threads` 是本地 `sessionId -> threadId` 映射；普通会话没有条目，以自己为 thread root。自动分叉的 fork 在 `resolveSessionConflict` 里继承原会话的 threadId，后续 fork 再分叉也继续继承同一 thread。
- 批次元数据带 `threadId`：一台设备从远端导入自动 fork 时，即使没有参与原冲突，也会在创建该会话后记录同样的 thread 归属。`branchGroups()` 读出同一 thread 的所有可见分支；`/partials` 返回 `branchGroups`，侧栏在属于多分支 thread 的会话行上显示「分支 N」徽标。
- 顺序接力不创建 fork：远端事件与本地是同一前缀且只是更长时，`importSession` 直接追加回到同一 `sessionId`。只有同一区间已有不同事件（真正的并发写）才进入上面的自动分叉。
- 线程只是同步层分组元数据，DSH 的 Session 仍然是线性日志：哈希选中的分支继续占原 `sessionId` 是会话记录的显示锚点；DSH 会话列表还不能把同一 thread 的多个分支折叠成树/分支视图，目前只通过「分支 N」徽标提示它们属于同一 thread。没有新增事件父子哈希或 DAG：分支间用事件数组前缀相等判断 fast-forward，跨端一致的 branchKey 只在分叉时计算。

## 已同步数据的回收

- 每台机器的 `meta/acks/<device>.json` 记录它已从其他设备导入到的位置；`meta/catalog/<device>.json` 记录它当前每个会话的事件计数，供 `/sync verify` 核对。
- 增量目录由 `incrementsDir` 配置，默认 `<syncDir>/out`，可以指向挂载的 NAS；元数据始终在 `syncDir`。
- 导出方仅在**所有其他已知设备**都确认后才删除自己的增量批次。
- 被移除的设备会阻塞回收，用 `/sync forget <device>` 清理它的设备与回执记录。

## 同步触发（watcher）

- `index.js` 在 `engine.init()` 成功后、`engine.sync('startup')` 之前启动 `lib/watcher.js` 的 watcher。这样启动扫描期间到达的变化会被接住；DSH 启动前 iCloud 已经落盘的变化由无条件执行的 startup 同步补齐（FSEvents 不回放 watcher 创建前的事件）。
- watcher 用 `fs.watch(syncDir, { recursive: true })`；默认 `incrementsDir` 在 `syncDir` 内，一次递归监听就覆盖两者。单独配置到外部的 `incrementsDir` 会再监听一个根。事件触发后按 `watchDebounceMs`（默认 1000ms）防抖并合并，然后跑普通的 `engine.sync('watch')`——watcher 只是提示，完整同步本身才是正确性来源。
- 过滤自己写入的事件：`out/<本机设备>/…` 和 `meta/{devices,workspaces,exclusions,archive,catalog,acks}/<本机设备>.json`、`meta/lifecycle-{seals,acks,late}/<key>/<本机设备>.json` 不触发；`meta/conflicts/` 是本地导入器写的提示记录，也忽略；共享的 `meta/lifecycle/<key>.json` 不过滤（本地状态转换时最多多跑一轮，且它不会每轮重写，不会形成循环）。`isOwnSharedPath()` 有独立单测。
- `engine.sync()` 现在会在已有一次 pass 运行时记录一个 `queuedSyncReason`，结束后再补跑一次（多次触发只保留最后一个原因）。这避免 watcher / flush / 操作后的 sync 调用撞上正在进行的 pass 时被 `sync()` 直接返回旧 Promise 而丢掉；对一天才兜底一次的场景尤其重要。返回值是包含补跑那一次的 Promise。
- 兜底：`autoSyncMs` 默认 24 小时；另有 30 秒的纯内存时钟检查，`Date.now()` 间隔超过两个 tick 就认为系统刚从睡眠恢复并调用 `engine.sync('resume')`（不访问 iCloud）。watcher 抛错或启动失败时会自动把兜底间隔缩到 5 分钟并记录日志。`watch: false` 可关闭 watcher（此时请自行设小 `autoSyncMs`）。
- 待验证：`test/watcher.mjs` 覆盖自己写入过滤、真实临时目录的递归监听、防抖与运行中触发补跑、`sync()` 排队、resume 检测；**尚未在两台真实 Mac 的 iCloud 目录上验证 iCloud File Provider 落盘时 FSEvents 的送达时间和漏报率**。

## 不包含

- 项目文件同步（用 Git/iCloud/Syncthing）。
- 附件（图片、上传文件）同步。
- 会话删除、重命名传播。
- 两台机器同时写同一会话时的自动合并。

## 配置

| 字段 | 默认 | 说明 |
|---|---|---|
| `syncDir` | iCloud `Harness/DshSync` | 共享文件夹；不存在时回退到 `~/DSH-Sync` |
| `incrementsDir` | `<syncDir>/out` | 增量批次目录，可指向 NAS |
| `workspaceRoot` | `~/Documents/deepseek-harness` | 自动创建的占位工作区根目录（DSH 默认工作区的父目录） |
| `createMissingWorkspaces` | `true` | 缺少项目目录时是否自动创建占位目录 |
| `defaultWorkspaceClosed` | `true` | 新工作区（含首次安装时已有工作区）默认关闭同步；`false` 恢复旧行为（默认开启并允许同名工作区自动绑定） |
| `deviceName` | macOS：`scutil --get ComputerName`（系统设置“关于本机”名称）；其他系统：用户名@主机名 | 显示用设备名；未在 config 指定时每次 prepare 取系统名并更新设备文件/lifecycle 的 ownerName |
| `autoSyncMs` | `86400000`（24 小时） | 兜底定时同步间隔；watcher 不可用时自动缩到 5 分钟 |
| `watch` | `true` | 是否监听共享目录的文件系统事件并立即同步 |
| `watchDebounceMs` | `1000` | watcher 事件触发同步前的防抖 |
| `flushDebounceMs` | `15000` | 会话 flush 后的防抖 |
| `deviceLeaseMs` | `604800000`（7 天） | 设备多久没同步算休眠（不等待其 ACK/封印，回来全量补齐）；`0` = 永不过期；创建者永远不因租约被跳过 |
| `gc` | `true` | 是否回收已确认的增量 |
| `autoUpdate` | `true` | 是否定时检查并安装插件新版本 |
| `updateCheckMs` | `86400000`（24 小时） | 自动检查间隔；`0` 关闭后台检查（仍可手动检查） |
| `updateUrl` | GitHub Releases 的 `releases/latest` | 更新源，返回 GitHub Release JSON；可指向镜像 |
| `enabled` | `true` | 关闭插件行为但保留入口 |

## 同步协议版本（protocolVersion）

`lib/engine.js` 顶层常量 `PROTOCOL_VERSION`（当前为 1）是共享数据格式/同步语义的协议版本；`pluginVersion`（`package.json` 的 `version`，由 `index.js` 传给 `SyncEngine`）只做升级提示和展示。二者分开：小修小补只升 `pluginVersion`，不会暂停同步。

- **设备握手**：`touchDevice()` 在 `meta/devices/<id>.json` 同时写 `pluginVersion`、`protocolVersion` 和 `machineId`；`remoteDevices()` 把它们读进 peer。`compatibilityReport()` 对每个未休眠且未 superseded 的活跃对端按 `protocolVersion` 比较，返回 `{ ok, localVersion, localProtocolVersion, protocolVersion, peers, ignored, updateHint }`。
  - peer 协议大于本机 → 放进阻塞列表 `peers`（`status:'newer'`），`ok:false`；本机暂停并提示更新（`lastError`）。
  - peer 协议小于本机或缺失（旧版设备记录）→ 放进 `ignored`（`status:'older'`），**不阻塞本机**；同协议的其他设备照常同步。
  - `updateHint` 是活跃对端里比自己新的最高 `pluginVersion`（与协议是否相同无关）；`versionGate()` 用它触发 `updater.check({ install:true, reason:'peer' })`，30 分钟冷却仍由 `peerUpdateHint` 控制，`autoUpdate:false` 时不调用。
- **方向性**：协议较旧的一方在自己的 DSH 上看到 `ok:false` 并暂停；协议较新的设备不会因为还有旧协议对端而报异常。`compatibilityMessage()` 按协议表述：“插件协议版本不兼容，已暂停同步…使用更新的协议”。`status()` 里有顶层 `protocolVersion`、`compatibility` 和每个 peer 的 `protocolVersion`；`/partials` 同样带顶层 `pluginVersion`/`protocolVersion` 和 `compatibility`。
- **版本门禁**：`versionGate()` 位于 `init()`/`runSync()` 的 `touchDevice()` 之后、其他共享数据操作之前。`compatibility.ok === false`（本机协议落后）时立即返回 `{ skipped:'protocol-version-mismatch' }`，不 import/export/ACK/GC；`mutationCompatibilityBlock()` 在 `setWorkspaceExcluded`、`closeWorkspace`、`reopenWorkspace`、`becomeCreator`、`mapWorkspace`、`relinkWorkspace` 复用同一结果，返回 `code:'protocol-version-mismatch'`。只读的 `verify/status` 不受限。`compatibility.ok === true` 时即使还有 `ignored` 旧协议对端也继续同步。
- **Quorum 隔离**：`syncPeers()` 返回 `protocolVersion === this.protocolVersion` 的设备。`exportSessions()`（`activePeers`/`knownPeers`/`newPeers`/`forceFull`）、`collectGarbage()`（等待 ACK）、`computePartialSessions()`（catalog 缺尾）、`verify()`、`closingParticipantIds()`（关闭封印/收尾参与人）都只使用同协议设备；`status()` 的 inbox 统计也用同协议设备。旧协议对端会像休眠设备一样从 `state.knownPeers` 移除，不参与 quorum；它升级到同一协议后会被当成新的对端，沿用在 `gcRemoved` 时强制全量重发的已有逻辑。`scanRemote()` 也只读取设备记录为同协议（以及 `safeSegment` 目录名）的 `out/<device>/`。
- **数据级预检**：`documentVersionIssue(document)` 只检查 `document.protocolVersion`（不再比较 `pluginVersion`）：缺字段 = 旧数据，允许读；整数且 `<=` 本机 = 允许；`>` 本机或不是合法非负整数 = 命中。`findNewerSharedDocuments()` 递归扫描 `meta/`（`devices/` 除外）的 `*.json`，命中后不进入数据操作、写 `lastError`（“共享目录已有更新协议…”）、尽量按文档里的 `pluginVersion` 触发 updater，并返回 `{ skipped:'newer-protocol-data' }`。`readBatch()` 抛 `NewerPluginDataError`（`dataVersion` 是协议版本，`pluginVersion` 是对端插件版本供更新提示），`importSessions()` 对它重新抛出，`runSync()` 捕获后返回 `{ skipped:'newer-protocol-data', error }`，不导出也不写 ACK；普通导入错误仍然只记 `lastImportError` 并跳过该会话。`remoteWorkspaces`/`remoteExclusions`/`readLifecycle`/`refreshLifecycleIndex`/`readSeal`/`closingParticipantIds`/`computePartialSessions`/`verify` 读到 `documentVersionIssue` 命中文档时跳过，`collectGarbage()` 把 ack 当空 ack，因此不会误删。
- **写入标记**：`touchDevice`、`writeWorkspaceFile`、`writeExclusions`、`writeLifecycle`、`writeSeal`、`writeCommitAck`/`writeLate`、`writeConflict`、`writeAcks`、`writeCatalog`、`writeArchive` 以及每次 `exportSessions()` 的 batch meta 都写 `pluginVersion: this.pluginVersion` 和 `protocolVersion: this.protocolVersion`。旧的 `v` 字段（FORMAT_VERSION / LIFECYCLE_VERSION）保留。缺 `protocolVersion` 的旧文档被视为旧协议数据（可读）；`pluginVersion` 更旧或更新但协议相同都可以同步，`pluginVersion` 不再决定兼容性。以后只有共享格式或同步语义发生不兼容变化时才把 `PROTOCOL_VERSION` 加 1；发布计划会移除旧版本 Release（不承诺与不识别 protocolVersion 的旧实现交互）。
- **休眠**：`compatibilityReport` 跳过 `isDeviceDormant()` 的 peer，沿用租约规则避免沉睡设备永久阻塞；它醒来刷新设备记录后若协议不同才进入上面的方向性判断。旧协议被忽略的设备不参与租约/quorum 等待。

## 自动更新

`lib/updater.js` 的 `UpdateManager` 负责插件自身文件的更新，不参与会话同步。`index.js` 在 `apply()` 中创建它（`packageDir` 是 `import.meta.url` 所在目录，状态目录用 `engine.stateDir`），挂到 `engine.updater`，在 `ctx.effect` 里 `dispose()`，并在初始化末尾 `updater.start()`。自动更新从 0.16.0 开始存在；更早版本需手动安装一次。0.16.1 修复了由 HMR 重载触发的更新检查的嵌套事务问题：这类检查的定时器继承了 hmr 的 AsyncLocalStorage 上下文，直接调用 `hmr.runExclusive()` 会被拒绝（`HMR transactions cannot be nested`）。现在 `reload()` 检测到 `hmr.executing.getStore()` 有值时会先用 `hmr.executing.exit()` 退出该上下文再排队，新事务会排在当前事务之后。

### 触发与状态

- `start()` 后 `rearm()` 按 `lastCheckedAt + updateCheckMs` 设下一次定时器；从未检查过时延迟 `min(updateCheckMs, 20 秒)`。定时器 `unref()`，`dispose()` 清掉；每轮 `check()` 结束都会 `rearm()`，手动检查也会顺延下一次自动检查。`autoUpdate === false` 或 `updateCheckMs <= 0` 不建定时器，但手动入口仍可用。
- 自动检查默认间隔已降为 24 小时（`DEFAULT_UPDATE_CHECK_MS`），因为活跃对端出现更高 `pluginVersion` 时会由 `engine.requestUpdateForVersion()` 立即触发；同一目标版本 30 分钟冷却。没有对端时仍靠这个低频兜底和手动入口发现新版本。
- 手动入口：`/sync update`（默认安装）、`/sync update check`（只检查）、`session_sync` 工具的 `action: 'update'`、`POST /plugins/session-sync/ops { action: 'update' }`、插件操作菜单的「检查更新」，以及同步状态对话框底部的「检查更新」按钮。「更新到 vX」/「已安装 vX，重启生效」等标签来自 `/partials` 的 `update` 状态。
- `check()` 用 `this.running` 共享同一趟检查：自动、命令、工具、路由同时触发不会并行下载或交换目录两次。
- 状态文件是 `<stateDir>/update.json`（默认 `~/.dsh/session-sync/update.json`，v1），字段包括 `lastCheckedAt`、`lastError`、`latestVersion/latestTag`、`releaseName/releaseUrl/publishedAt/notes`、`installedVersion/installedAt/updatedFrom`、`installedFiles`（上一版发布包清单，用于清掉新版本不再包含的发布文件）、`restartRequired`、`reloadError`、`lastReloadAt`。构造时加载：如果 `installedVersion === currentVersion`，说明当前运行的已经是新代码，清掉 `restartRequired`。状态只在 Host 侧，不进 `syncDir`。
- `/partials` 每次轮询都带 `update`；`engine.status()` 也包含它。所以 `/sync status` 会显示插件版本、最近更新状态、上次检查/失败原因；`update.lastError` 与同步的 `lastError` 分开，更新检查失败不会把同步状态标成失败。

### 检查、校验与安装

1. **检查**：`GET updateUrl`（30 秒超时，上限 1 MiB，带 `accept: application/vnd.github+json` 和 `user-agent: dsh-session-sync/<版本>`）。要求 HTTP 200、有效 JSON、`draft !== true`、`prerelease !== true`，`tag_name` 或 `name` 解析为 semver（允许前导 `v`）；`compareVersions()` 按 semver 比较，只有严格更新才安装。检查结果（含 `release.url`、notes 前 4000 字符）先持久化。
2. **下载**：优先找名为 `dsh-session-sync-<version>.zip` 的 asset，否则接受唯一的 zip asset；下载 URL 必须是 http(s)。`asset.size` 与下载字节数不一致会拒绝；`asset.digest` 是 `sha256:<hex>` 时校验 SHA-256。单次下载上限 32 MiB，解压总大小上限 48 MiB，条目上限 500 个。
3. **ZIP**：`readZipEntries()` 自己解析 EOCD 和中央目录（不支持 ZIP64、分卷、加密），逐条目检查本地文件头名称一致、大小、CRC32、压缩方式，`inflateRawSync` 时带上 `maxOutputLength`。`validateArchivePath()` 拒绝绝对路径、`..`/`.`/空段、反斜杠、隐藏段、`test/` 和 `node_modules/`；Unix 外部属性是 symlink 或其他非普通文件也拒绝；重复名称拒绝。`validateUpdatePackage()` 要求 `package.json` 的 name/version 与当前包、发布版本一致，`type: module`、有 `dsh.bundle.patch`、index.js 和 client.js 存在。
4. **安装**：`installEntries()` 把整个 `packageDir` 用 `fs.cp`（含 `verbatimSymlinks`/时间戳）复制到同级 `.<name>.update-<version>-<rand>`；按上一版 `installedFiles` 从暂存目录删掉新版不再带的旧发布文件；覆盖写入新条目（若目标是符号链接或目录先删）；核对暂存 `package.json`；再 `rename(packageDir, backup)` → `rename(staging, packageDir)`。中途抛错会把新目录挪回暂存、把 backup 挪回原位后继续抛错；成功才删 backup。因为整目录复制，`.git`、`test/` 等不属于发布包的文件会保留，本地开发目录也能自更新。安装完成后写 `installedVersion`、`installedAt`、`updatedFrom`、`installedFiles`、`restartRequired: true`。
5. **热重载**：`reload()` 取 `hmr` 服务并调用 `hmr.runExclusive(() => hmr.reconcileProfile())`（这是 DSH 的「文件已变，重新导入变了模块的本地链接包」路径）。结果有 `restartReason`、`pending` 非空，或 `warnings` 提到 session-sync/包名/packageDir 视为需要重启，写 `reloadError`，保持 `restartRequired: true`；调用抛错也保持，记录错误。成功则写 `restartRequired: false`、`lastReloadAt`。没有 `hmr` 服务时返回 `hmr-unavailable`，安装已成功但需要重启。`restartRequired && installedVersion === latestVersion` 时再次检查直接返回 `installed / alreadyInstalled`，不重复下载或覆盖。
6. **失败**：任何检查/下载/校验错误都由 `check()` 捕获，记入 `lastError` 与 `lastCheckedAt`，成功安装前不会触碰现有文件。旧安装目录只可能在目录交换窗口里被挪走；同次失败会恢复（见上）。如果进程在两次 rename 之间被杀，可能留下 `.<name>.backup-*`/`.<name>.update-*` 同级目录需要手动恢复；这是当前实现的已知边界。

### 客户端

- `store.state.update` 来自每 5 秒一次的 `/partials`。`updateSummaryText()` 渲染 `restartRequired`、`updateAvailable`、`autoUpdate: false`、最近错误和上次检查时间；`updateActionText()` 决定菜单项文案（「检查更新」/「更新到 vX」/「更新已安装，重启 DSH 后生效」）。
- `runPluginAction('update')` POST 后按 `outcome` 给通知：`updated` 已更新并重载、`installed` 已安装需重启、`up-to-date` 最新、`available` 有可用更新；成功后会再取一次 status 刷新已打开的状态对话框，并触发 `/partials` 刷新。失败时沿用 `pluginError` 和通知通道（`updateFailed`）。
- 状态对话框现在按「需要处理 / 统计 / 对端设备 / 更新 / 目录」分块；「插件版本」「自动更新」在「更新」块里，底部仍是「检查更新」按钮；通知和菜单文案中英文都有。

## 验证记录

- 在两台内存后端上跑通：双向增量、工作区路径映射、ACK 回收、冲突检测、符号链接式重指向（`test/harness.mjs`）。
- 占位工作区：未映射工作区在 `adoptRemoteWorkspaces()` 或会话导入时自动创建 `<workspaceRoot>/<标题>`（没有会话的空工作区也会出现），标题中的 `/` 等字符被清洗，`provisional` 标记在后续同步中保留；占位目录被删除后按原路径重建；`/sync relink` 自动移除空占位目录；`createMissingWorkspaces: false` 时回到待映射状态（`test/harness.mjs` 新增空工作区新机器加入断言）。
- 在本机真实 DSH 上验证：48 个会话、70 个批次、约 18.9MB 增量完整落在 iCloud 的 `out/`（逐会话检查 seq 从 0 连续到 catalog 计数）；伪装对端批次导入后，会话日志落在本机预期的 cwd 目录，556 个事件完整，`working-directory/change` 的路径被重写；测试会话已清理。
- 单设备无对端时也会完整导出；自定义 `incrementsDir` 的批次落在该目录（harness）。
- `/sync verify` 在 harness 中核对双方 catalog 通过（一致 2，不同 0，缺失 0）。
- 路由已注册：无 token 请求返回 403；客户端槽位 `session-sync-partial` 与 `session-sync-dialog` 已出现在实时页面中。图标的实际视觉、点击拦截和对话框未做浏览器自动化验证。
- 客户端会收到 `api-session/added` 通知，正在运行的页面无需重启即可看到导入的会话。
- 每个批次包含 `localEndSeq`（导出方该会话的完整末尾）。B 导入后 `localSeq < expectedSeq` 即标记为"未同步完"；`/sync` 会列出，catalog 提供跨重启的兜底比较。
- Host 注册 `/plugins/session-sync/partials`（每个进程 token 经 `webserver/index-inject` 的结构化 `global`/`html` 行注入，桌面应用的启动载荷同样收到），客户端每 5 秒轮询；`sidebar.session.row.trailing` 显示警告图标，`sidebar.session.row.hover` 显示计数，`shell.overlay` 负责对话框。
- 新会话按钮下方（滚动区外）的入口：客户端注册 `sidebar.session.action` HOC（`session-sync-dock`），把同步行排在 `children` 之后；`.newSessionRow` 位于 `.scrollRegion` 之前，所以不随下面的面板列表/工作区滚动。`GET /partials` 额外返回 `enabled`、`lastError`、`lastSyncAt` 供状态点使用，routes 测试覆盖这三个字段。实际侧栏布局、滚动行为和菜单锚定未做浏览器自动化验证。
- 禁止打开：客户端同时用行点击捕获和 `uiWorkspace.openSession` 包装；已打开的会话由 Host `agent/pre-step` 拒绝模型步骤。
- 单设备（无对端）也会把全部会话导出到 `incrementsDir`；双设备 ACK 后回收。`incrementsDir` 指向自定义目录时，批次文件落在该目录。
- `/sync verify` 会读取双方 catalog，报告计数不一致或本机缺失的会话。
- 工作区排除：harness 覆盖创建者排除（保留本机工作区和会话）、参与者排除（移除本机工作区、注销 workspace、删除会话、保留 tombstone 并发布排除）、导入跳过且不 ACK、恢复后从头补齐、include 重建映射并导入完整历史、按名称/路径/本机 id 解析；`/sync` 文本列出本机已排除并移除的工作区，`workspaceSyncStates()` 对 tombstone 不返回条目。
- 新设备加入：harness 覆盖 A、B 完成同步并回收 A 的批次后 C 才安装；A 因 `newPeers` + `gcRemoved` 从 seq 0 重发，C 完整导入 3 条事件；C 被记入 `knownPeers` 后下一轮导出恢复为 0 个会话。
- 归档状态同步：harness 覆盖 A 归档后写 `meta/archive/<A>.json`（`records['arch-1'].archived === true`）、B 下一轮同步调用 `archiveSession` 后 `archivedSessionIds` 含该会话；B 取消归档 → A 跟随；B 的会话仍在活动时 `archiveSession` 拒绝、下一轮空闲后重试成功；A 从同一 state 重建（`archiveSeen` 持久化）不会把旧的归档重新发布、覆盖 B 的取消归档。`index.js` 的 `domain/changed` 监听负责缩短本机归档的同步延迟。
- 0.23.0 回归：harness 新增（1）并发 sync 交错：B 在旧 committing 导出 seq2、A 中途用旧 ack/ seal 完成 closed → B 不再覆盖 sealedSessions，lateGeneration 保留 → A 看到 late 回到 closing gen+1 并 import seq2 → 再走 committing/ack/closed；（2）live 延迟清理的 B 在 A revert 后仍算参与者，A 停 closing 等 B 重新 seal；（3）A/B/C 中 B 休眠且本地有未导出事件 → A 立即 closed，B 回来时 `isLateAfterClose` 以 no-seal 判定 late → A 重建 generation 重收；（4）B 被 exclude 后 becomeCreator 补 resumed 全量重发（1.0.8 起基于本地排除 tombstone 也能接管）；（5）closed 状态 becomeCreator 被拒绝；（6）closing 中参与者 exclude 后本机工作区立即移除（1.0.8 起改为 tombstone，不再留下 hidden/excluded 行）；（7）无 export cursor 时 `isSessionClosingHold` 从 persistence cwd 仍能返回 true；（8）`keyForCwd` 在活跃 workspace 与 detachPending 同 path 时优先活跃 key。
- 0.22.0 closingWait + 延迟清理：harness 覆盖（1）参与者有活动时 `workspaceSyncStates()` 返回 `closing:true, closingWaiting:true, hidden:false, hiddenSessionIds:[]`，活动结束后返回 `closingWaiting:false, hidden:true`、`hiddenSessionIds` 含该会话；（2）`isLive` 的会话遇到 closed → `detached/detachPending=true`、seal 快照和 `isSessionClosingHold` 仍在 → 追加事件 sync 被 `isLateAfterClose` 捕获（lateGeneration=closed generation）→ 创建者退回 closing/committing gen+1 并 import → B 重新 attach+seal → 再次 closed 后 live 仍为 true 时二次 pending → 置 live=false 最终 purge。原有的 0.19–0.21 回归仍全部通过。
- 0.21.0 quiesce + 迟到写入 guard：harness 覆盖（1）B 的 ctx.waterfall 报 `workspace/session-activity` 有活动时 B 不写 seal（文件不存在），活动结束后才 seal；（2）A/B 走完三阶段 closed 后，B 再追加事件并同步——B 不 purge（`lateGeneration`=closed generation、仍保留 workspace 和 2 条事件），写 seal/late；A 下一轮自动把 lifecycle 从 closed 退回 closing（generation+1）并 import 到第 2 条，再走一轮 committing/ack 才重新 closed；最后 B 正常 purge。另有 0.19/0.20 的冲突、seal 刷新、reopen、knownPeers、归档门禁、committing ack、hidden 断言。
- 0.20.0 三阶段关闭 + 关闭中隐藏：harness 覆盖 A 收齐 seal 后先写 `committing`（不是 closed），B/C 同步后生成 `meta/lifecycle-acks/<key>/<B>.json`（generation、sessions['life-1']=2），A 收齐 ack 的下一轮才 `closed`；participant 的 `workspaceSyncStates()` 在 closing 返回 `hidden:true`、`hiddenSessionIds` 含该会话而 owner 的 hidden=false，重开/revive 后 hidden 回到 false。客户端隐藏行（`data-session-sync-hidden` + style）未做浏览器自动化验证。
- 0.19.0 修复的回归：harness 新增（1）双方在 closing 期间同一 seq 分叉 → conflict 文件存在、`conflictSessions` 含该会话、lifecycle 保持 closing（不再误判收齐）；（2）B seal 后再写事件 → 仍被导出、seal seq 从 1 刷新到 2，A 导入后关闭成功；（3）closing 中 reopen → 内存 index 临时 open 使 export 从 seq 0 写出批次、`state.export['rw-1'].seq=1`、B 不丢会话；（4）export failures>0 且 GC 回收后，`knownPeers` 已去掉休眠 B，B 回来 forceFull 补齐并纳入新会话；（5）forgetDevice 删除 meta/archive/<A>.json。归档文件带 pluginVersion 也在 harness 中断言。
- 设备租约与显式创建者接管：harness 覆盖参与者 B 租约过期后 A 回收自己批次并把 B 从 knownPeers 去掉、B 续期回来触发 `forceFull` 后补齐；创建者 A 租约过期时 B 的 outbox 不被回收、owner 不变；`forgetDevice(A)` 后 B.sync 仍不自动接管；`becomeCreator()` 显式改 owner 并 `generation+1`；休眠参与者不再挡 `closeWorkspace`（无参与者 → 直接 closed）。路由覆盖 `action:'become-creator'` 与 tool `become_creator`。
- 创建者与关闭同步：harness 覆盖 A 首次同步认领 lifecycle、B/C 不认领；B 关闭被拒绝；A 关闭进入 closing（本机保留工作区/会话，尚未清 outbox）；A「离线」期间 B 新增 1 条增量并在 closing 下导出、写 `meta/lifecycle-seals/<key>/<B>.json`（`{generation, sessions:{life-1:2}}`），B/C 的本地副本仍在；A 上线 sync 先导入 B 的增量，但 C 未封印时仍停在 closing；C 封印后 A 的下一轮才到 closed 且清空 outbox、删除 seals；之后 B/C 同步删除本地会话目录、注销工作区、清空 outbox、记录不再发布、状态显示为已移除；A 重开后 outbox 批次从 seq 0 且 `localEndSeq` 为完整计数（2）；B/C 随后按记忆路径重建工作区并完整导入；`generation` 递增（closing 2 → reopen 3）；closing 状态可 `reopen` 取消；`close(..., {force:true})` 跳过等待直接 closed 并让对端清理。路由测试覆盖 POST `action: close|reopen`、`closing` 状态（有 peer 映射时返回 `closing:true`）、`force:true` 强制封印、非法 action 400、初始 `owner/isOwner/closed/closing` 字段，以及 tool 的 close→closing→force→closed 路径；客户端关闭态徽标（琥珀色云朵+三点）与菜单「强制封印」项只做了语法检查，未做浏览器自动化验证；创建者云朵皇冠变体（四种状态）已用 qlmanage 渲染 SVG 预览确认。三端回收用例额外覆盖：排除状态发布、GC 跳过已排除对端、仍等待未排除对端确认、恢复后对端完整重发、被回收的历史重新补回，以及创建者排除后 catalog 仍保留最后 seq（离线副本显示“未同步完”、本机排除后解除阻塞）；参与者排除则移除本机工作区并保留隐藏 tombstone。
- 参与者清理与迁移插件对齐：harness 新增覆盖参与者关闭清理时删除工作区目录下的会话、沿 `parentSession` 找到不同 cwd 的委托子会话、删除投影缓存标题行、清归档/置顶、刷新 registry header 索引、清理空的会话持久化项目目录，以及 `workspaceRegistry.delete()` 失败时保留 detached 记录并在下一轮重试成功；同时覆盖目录内存在嵌套工作区时阻塞清理、不删除会话。真实项目目录仍不删除（与迁移插件的彻底删除不同，是同步插件的有意边界）。
- 参与者本地排除标记回收：harness 新增两组用例——参与者排除后看到创建者 `closed` 时删除隐藏 tombstone 和排除发布；参与者离线错过 `closed`、创建者已重新开启时，通过 `excludedOpenedAt` 发现重开、发布 `resumed` 并在下一次同步重新成为参与者、完整导入历史，且不残留排除项。工作区持续 `open` 时 tombstone 仍保留，`/sync include` 和 `becomeCreator` 原行为不变。
- 路由：`test/routes.mjs` 覆盖结构化注入行（global + meta）、重复 emit 去重、无 token 403、GET partials 返回工作区状态、POST 切换排除/恢复、405 与 400 分支，以及 `/sync exclude` 和 `session_sync.include` 的接线。
- 插件页操作菜单：`test/routes.mjs` 覆盖 `/plugins/session-sync/ops` 的 `status`/`sync`/`verify`、无 token 403、GET 405 和非法 action 400；客户端在 `plugins.detail.actions` 注册「操作」按钮，在 `shell.overlay` 注册菜单与状态对话框。`verify` 的返回新增 `reports` 数组，供 UI 按语言渲染。实际视觉、菜单开合和剪贴板写入未做浏览器自动化验证。
- 工作区右键菜单：已移除 `contextMenus.register({ target: 'workspace' })` 的排除/恢复/关闭/重开贡献；工作区级操作只保留云朵图标菜单和 `/sync`、`session_sync`。`contextMenus` 服务仍用于 `notify()` 通知。宿主右键菜单中不再出现本插件条目，未做浏览器自动化验证。
- 浏览器实测（headless Chrome，令牌通过 CDP 注入）：无 meta 的页面能重新发现地址并轮询成功；伪造过期 token 时先 403、重新发现后再 200；云朵菜单的排除/恢复会发 POST、更新徽标并显示通知。
- 桌面应用仍需重启一次才能拿到新的启动注入载荷；桌面窗口内的实际视觉未自动化验证。
- 尚未在第二台真实 Mac 上验证：首次配对、iCloud 跨机同步延迟、真实工作区重指向。
- 0.27.0 thread/分支标识：`state.threads`、批次 `threadId`、`branchGroups()`、`/partials.branchGroups` 和客户端会话行「分支 N」徽标。harness 断言自动 fork 的 `threadOf(forkId) === 'session-1'`、双端 `branchGroups()` 一致、三端同 thread 的三条分支都归到同一组；routes 断言 `/partials` 带数组型 `branchGroups`。同点分叉、顺序接力（无 fork）和随机调度收敛已在 `conflict-head-model-sim.mjs` 独立模型验证通过。**DSH 侧仍是线性 Session，没有 thread 折叠视图/事件哈希链**。
- 0.26.0 冲突自动分叉：`test/harness.mjs` 覆盖双端同一 seq 分叉后自动变成两个会话（原 `session-1` + 确定性 fork id）、双端独立算出同一分支内容与同一组会话 ID、胜者重复扫描不重复建 fork、fork 能继续追加并同步、原会话重挂工作区、状态不再计冲突记录，以及三端同点分叉经多轮同步收敛到同样的三个会话。冲突自动分叉只处理两边日志都完整的情况；`closing` 工作区仍保留旧的冲突阻挡收齐断言。全量 `npm test` 通过。
- 0.24.0 watcher：`test/watcher.mjs` 在本机临时目录中用真实 `fs.watch(..., { recursive: true })` 验证对端目录写入会触发、自己设备目录写入不会触发、dispose 后停止；覆盖 `isOwnSharedPath()` 的设备文件/冲突/共享 lifecycle 分类、watchRoots 去重、防抖与运行中触发只补跑一次、`engine.sync()` 在运行中排队一次（最后 reason 胜出）、resume 检测（间隔跳变才触发）。`node --check` 通过。**iCloud Drive 在两台真机上的事件送达时间、合并/漏报情况，以及 FSEvents 是否在启动/睡眠恢复后补发，尚未实测**；这正是仍需 24h 兜底和启动/恢复同步的原因。
- 自动更新：`test/updater.mjs` 离线覆盖 semver 比较、zip 路径穿越/隐藏目录/test 目录/符号链接/重复条目/损坏 zip 拒绝、包名和版本校验、正常安装并保留 `.git`/`test/`、连续升级时删除上一版多余文件、SHA-256 不符和 HTTP 403 时保持原安装并记录错误、无 HMR 时 `installed + alreadyInstalled` 不重复下载、重启后清除 `restartRequired`、HMR 抛错/警告时的状态，以及自动定时器触发和 dispose 停止。`test/routes.mjs` 覆盖 `/partials` 带 `update`、`POST /ops {action:'update'}` 对不可达更新源返回失败并写入 `update.lastError`。真实运行验证：用本地 HTTP 发布源（非 GitHub）在运行中的 DSH 上从 0.16.0 升级到 0.16.1 时，发现由 profile 重载事务内的定时器触发检查会得到 `HMR transactions cannot be nested`（安装成功但停在 restartRequired）；修复后再次以同样方式从 0.16.1 升级到 0.16.2，自动下载、校验、交换目录、`hmr.reconcileProfile()` 重载和状态（`restartRequired: false`、`lastReloadAt` 有值）全部在约 0.75 秒内完成。真实 GitHub 发布源已确认自动检查能读到 latest 元数据；发布后的完整替换流程使用同一 GitHub Release JSON/zip 格式，由本地发布源测试覆盖。
- protocolVersion 门禁：`test/version-gate.mjs` 覆盖同协议不同 pluginVersion 照常同步（旧侧只把更高 pluginVersion 当更新提示，触发一次 `updater.check({install:true,reason:'peer'})`，30 分钟冷却）、protocol 高低的方向性（新协议设备把旧协议对端放 ignored 继续同步，旧协议设备 `ok:false` 暂停并返回 `protocol-version-mismatch`）、升级协议后恢复、关闭自动更新不调用 updater、更新协议元数据预检和批次拒绝（不 ACK、不删除、整轮不导出）、缺失/旧协议/非法 protocol 识别、pluginVersion 不再决定数据兼容性。`test/harness.mjs` 的 partial 夹具和 `test/routes.mjs` 的 peer-1 device/catalog/workspace 夹具都带当前 `PROTOCOL_VERSION`；`status()` 新增 `protocolVersion`、`compatibility.localProtocolVersion`/`ignored`/`updateHint` 和 peer.protocolVersion，`/partials` 同样带 `protocolVersion`。`compatibility.ok` 只在有 protocol 比本机新的活跃对端时为 false；`syncPeers()` 过滤同协议设备供 export/GC/partial/close quorum 使用。
- 同步状态弹窗重排：`PluginStatusDialog` 的 status 分支按「需要处理 / 统计 / 对端设备 / 更新 / 目录」分块；无问题时「需要处理」整块省略，并新增显示 `compatibility`、`lastImportError`、对端 `pluginVersion`/`dormant` 与 `incrementsDir`。只做了 `node --check client.js` 和 `npm test`；实际视觉/交互未做浏览器自动化验证。
- 1.0.0 新机器空工作区（首个 1.0 发布版本，内容与 0.28.0 候选相同）：`test/harness.mjs` 新增断言——生产者只发布自己的工作区记录、没有会话，新机器 `init()`（`createMissingWorkspaces` 默认 true）会为它创建暂定占位目录并注册工作区，`pendingWorkspaces` 为空；这保证不点同步菜单也能在侧栏看到远端同步工作区。
- 1.0.5 跨设备会话上下文：导入记录 `state.sessionOrigins`（deviceId/deviceName/at），`index.js` 通过 `ctx.inject(['systemPrompt'])` 注册 `session-sync:cross-device` context；`test/system-context.mjs` 验证注册、order/interpolate/required、只在有来源的 session 返回文本、未知 session 返回空；harness 断言 B 导入 `life-1` 后有 origin 且 `sessionSyncContext` 文本包含来源 A/当前 B，purge 后 origin 清除。`npm test` 已包含该新测试文件。
- 1.0.4 审计修复：旧 detached 记录迁移时 `pruneAckEntriesForMissingSessions()` 清孤儿 ACK（否则 creator reopen 的 seq-0 重发会被旧 ACK 让 GC 回收，参与者不再有批次可导入）；`purgeClosedWorkspace` 在删除 workspace 记录前立即 `writeAcks()`/`writeArchiveFile()`；归档清理不再删 archiveRecords 而是写更新的 archived:false 记录，unarchive 失败保留 archiveSeen 由 `syncArchiveState` 下轮重试（否则远端旧的 archive:true 会在重新导入后把会话再归档）。harness 新增 legacy detached + stale ACK → reopen 仍能导入，以及 closed→purge→reopen 后 archivedSessionIds 保持 false 的回归。
- 1.0.3 清理完彻底删除参与者记录：`purgeClosedWorkspace` 在 `pending===0` 后删除 `state.workspaces[key]`（不再保留 detached）并清 `acks`/`archiveRecords`/`archiveSeen`/`resumed`；`pending>0` 仍保留临时记录并在 `detachPending` 下继续被 `closingParticipantIds` 计数。harness 更新：closed purge 后 `state.workspaces[key]` 为 undefined、`workspaceSyncStates()` 无该 key、ack 无该会话；owner reopen 后对端通过 `adoptRemoteWorkspaces` 重新发现并从 seq 0 导入（harness 同一文件系统下会采用 creator path，因此断言相应改为 lifeA），原路径记忆不再保留；被 force 关闭和普通关闭同样删除记录。
- 1.0.2 未启用同步图标与系统名：`workspaceSyncStates().notEnabled` 在默认关闭且 `openedAt:null` 时为 true；client `workspaceState` 对 `notEnabled` 和未知 workspace 返回 `disabled`，glyph 为灰色空心云朵且无皇冠、无小字；菜单所有者按钮改为“启用同步”。默认设备名改取 macOS ComputerName，已有 state 的旧 `wing@mac` 会被新系统名替换（显式 config deviceName 仍优先），并在 reconcile 中同步自己 lifecycle 的 ownerName。harness 默认关闭用例新增 `notEnabled` 断言（重开后 false）。
- 1.0.1 默认关闭工作区同步：`defaultWorkspaceClosed` 默认 true。`claimLifecycle()` 为全新 key 首次发布 `state:'closed'` lifecycle；首次安装的已有工作区显示「关闭工作区同步」，不导出/导入，重新开启后照常完整上传。默认安装不再按同名（只有同路径）自动绑定远端开放工作区。`test/harness.mjs` 新增“新装默认 closed + outbox 为 0 + reopen 后可同步”和“同名不同路径保持 closed”断言；已有用例显式设 `defaultWorkspaceClosed:false` 保持旧路径。
- 1.0.7 机器身份与旧设备记录：`touchDevice()` 写 `machineId`；`deviceSet()` / `supersededDeviceIds()` 识别同一台机器被更新身份替代的旧记录，`syncPeers()`、`compatibilityReport()`、`status()` 按此标注并排除；`/sync` 状态文本和弹窗显示「旧身份（同机已更新）」。`test/harness.mjs` 新增旧身份不阻塞 GC、重新活跃的同机记录仍留在 quorum 的断言；测试引擎按 `stateDir` 指定独立 `machineId` 以模拟多台机器（`test/version-gate.mjs` 同样按设备名指定）。`node --check client.js` 与 `npm test` 通过。
- 1.0.8 参与者本机排除移除工作区：`setWorkspaceExcluded()` 对非创建者调用 `purgeClosedWorkspace(..., {keepExcluded:true, keepRecord:true})`，删除本机会话、注销 registry 工作区、清掉该工作区的 outbox/ACK/归档残留，并保留 `detached && excluded` 的隐藏 tombstone；`reconcileWorkspaceLifecycles()` 跳过 tombstone（有 `detachPending` 时重试延迟清理），并把升级前遗留的参与者 `excluded` 记录迁移成 tombstone。`writeWorkspaceFile()` 不发布 tombstone，`writeExclusions()` 继续发布排除；`resolveWorkspaceRef()` 可按键/路径/名称解析 tombstone，`setWorkspaceExcluded(key,false)` 会 `reviveDetachedWorkspace()` 并走 `resumed` 全量重导；`becomeCreator()` 也可先 revive tombstone 再接管。`status()` 新增 `localExcludedWorkspaces` 并在 `/sync` 文本列出。客户端云朵菜单对参与者显示「仅排除本机（移除本机副本）」，响应带 `removed` 时通知不同；`test/harness.mjs` 更新/新增上述断言（旧版关闭中 exclude 可见、排除后保留本机副本的断言已改写），`node --check` 与 `npm test` 通过。
- 1.0.9 对端最近出现时间相对显示：客户端 `formatRelativeTime()` 按经过时间输出刚刚 / N 分钟前 / N 小时前 / N 天前 / N 个月前 / N 年前，peer 行把绝对时间放进 `title`；引擎 `statusText()` 的“最后出现”同步改为中文相对时间。`node --check client.js`、`node --check lib/engine.js` 与 `npm test` 通过。
- 1.0.10 会话标题与迁移撤回：导入新会话时向 `sessionProjectionCache` 写入 `title` 投影行（只补标题，保留既有投影）；首轮同步为缺少标题行的冷会话补一次；监听 `session/title` 事件并先刷盘再安排同步；`session/flush` 只在持久化事件数超过导出游标时触发，打开会话不再空转同步。会话迁移到未同步工作区时在 `state.sessionRemovals` 记墓碑并通过 `meta/catalog/<device>.json` 的 `removed` 发布，对端停止导出并删除陈旧副本；重新进入同步范围后清除墓碑并完整重发。`test/harness.mjs` 新增投影标题、flush 门控、迁移撤回与重新导入断言；`node --check` 与 `npm test` 通过。
- 1.0.11 参与者清理对齐迁移插件的彻底删除：`purgeClosedWorkspace()` 除了按 cwd/export 找会话，还会纳入工作区登记的 `sessionIds` 和沿 `parentSession` 递归的委托子会话；删除会话后清 `sessionProjectionCache` 标题行、`archiveRecords` 归档并调用 `unarchiveSession`/`unpinSession`，`workspaceRegistry.delete()` 失败时保留 detached 记录并在下一轮重试；随后刷新 registry header 索引并清理空的会话持久化项目目录。根目录、非目录或含嵌套工作区的路径本轮返回 `blocked` 并重试，不删除内容；真实项目目录仍不删除。`refreshWorkspaces()` 在 `workspaceRegistry.delete()` 失败后的重试窗口保留 `detachPending` 旧记录与同一 registry 工作区的绑定，避免同一路径被另建新 key；`test/harness.mjs` 新增投影缓存/置顶/归档、`parentSession` 子会话、registry 失败重试（并断言不留下新 key）、空项目目录和嵌套工作区阻塞用例；客户端增加 `excludeBlocked` 提示。`node --check` 与 `npm test` 通过。
- 1.0.12 参与者本地排除标记回收：participant 排除时记录当时 lifecycle 的 `excludedOpenedAt`；`reconcileWorkspaceLifecycles()` 看到创建者 `closed` 或 `openedAt` 发生变化（本机离线错过关闭、创建者已重新开启）时删除隐藏 tombstone 和排除发布；重开场景同时写 `resumed`，让创建者下一次同步从头重发完整历史，随后本机按新参与者重新发现并导入。工作区仍保持 `open` 且未重新开启时 tombstone 保留，`/sync include` 与 `becomeCreator` 行为不变。harness 新增看到 closed 与离线错过 closed 两组用例，并断言不再发布排除项。`test/harness.mjs`、`node --check` 与 `npm test` 通过。
- 1.1.0 次版本发布：合并 1.0.11 / 1.0.12 的参与者清理改进——移除参与者工作区时对齐迁移插件的本地清理（投影缓存、归档/置顶、`parentSession` 子会话、registry header 索引、空持久化目录、registry 删除失败重试），本地排除 tombstone 在创建者关闭或重开后回收并自动重新加入；真实项目目录仍不删除，归档 LWW 墓碑仍保留。版本号由 1.0.12 推进到 1.1.0，内容与 1.0.12 相同。
