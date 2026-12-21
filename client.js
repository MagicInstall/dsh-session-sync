window.__ModuleLoader__.load({
  id: '@local/session-sync',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const NS = 'session.sync';
    const zh = {
      badge: '会话未同步完整',
      badgeShort: '未同步完整',
      branchBadge: '分支 {count}',
      branchBadgeHint: '同一会话的 {count} 条冲突分支，均可打开使用',
      hover: '未同步完整：本地 {local} 条，对端 {expected} 条',
      title: '该会话尚未同步完整',
      body: '本地已有 {local} 条事件，另一台机器还有 {missing} 条没有到达。继续使用可能让两台机器产生分叉，所以已暂时禁止打开此会话。',
      source: '来源设备：{source}',
      done: '同步已完成，可以打开了。',
      close: '关闭',
      open: '打开会话',
      retry: '重新检查',
      noToken: '同步状态接口尚未就绪，请刷新页面后重试。',
      error: '无法读取同步状态：{error}',
      workspaceIncluded: '参与跨终端同步',
      workspaceDisabled: '未启用跨终端同步',
      workspaceExcluded: '仅本机排除，不参与跨终端同步',
      workspaceClosed: '已关闭同步（创建者 {owner}）',
      workspaceClosing: '已关闭同步，等待参与设备封印（还有增量未回传）',
      workspaceClosingWait: '创建者正在关闭此工作区，等活动结束后自动继续',
      workspaceExcludedNote: '已排除',
      workspaceClosedNote: '待收尾',
      workspaceClosingNote: '关闭中',
      workspaceClosingWaitNote: '等待关闭',
      workspaceOwner: '创建者：{owner}',
      excludeWorkspace: '仅在本机排除同步',
      excludeWorkspaceRemove: '仅排除本机（移除本机副本）',
      includeWorkspace: '恢复本机同步',
      closeWorkspace: '关闭工作区同步（其他设备删除本地副本）',
      reopenWorkspace: '重新开启同步（先完整上传一次）',
      enableWorkspace: '启用同步（先完整上传一次）',
      workspaceDisabledHint: '这个工作区还没有启用跨终端同步',
      closedByOther: '只有创建者 {owner} 可以重新开启',
      closingByOther: '创建者 {owner} 正在关闭同步：等它收齐尚未送达的增量后，本机会移除副本',
      closingWaitByOther: '创建者 {owner} 正在关闭此工作区：当前活动结束后会自动继续',
      excludeDone: '已在本机排除「{title}」',
      excludeRemovedDone: '已在本机排除「{title}」并移除本机副本',
      excludeBlocked: '已在本机排除「{title}」，但本机副本未能移除：{reason}',
      includeDone: '已恢复「{title}」在本机的同步',
      closeDone: '已关闭「{title}」的同步；其他设备下次同步时会移除本地副本',
      closeStarted: '已开始关闭「{title}」的同步：等待其他设备回传并确认尚未送达的增量',
      reopenDone: '已重新开启「{title}」的同步，并先完整上传一次',
      closeConfirm: '关闭后，其他设备会删除本地该工作区及其下的会话（创建者本机保留）。继续？',
      forceClose: '强制封印（不等待参与者增量）',
      forceCloseConfirm: '强制封印会跳过还没回传增量的参与设备，它们未送达的增量会丢失。继续？',
      becomeCreator: '成为创建者（接管创建者身份）',
      becomeCreatorConfirm: '把「{title}」的创建者改为本机？原创建者仍可继续同步，但不再拥有创建者权限。',
      becomeCreatorDone: '本机已成为「{title}」的创建者',
      actionFailed: '同步设置失败：{error}',
      pluginActions: '操作',
      pluginSyncNow: '立即同步',
      pluginStatus: '查看同步状态…',
      pluginVerify: '核对对端计数…',
      pluginCopyDir: '复制共享目录路径',
      pluginBusy: '正在处理…',
      pluginSyncDone: '同步已完成',
      pluginSyncSkipped: '同步已关闭，本次未执行',
      pluginCopied: '已复制共享目录路径',
      pluginCopyFailed: '无法复制路径：{error}',
      pluginActionFailed: '操作失败：{error}',
      updateActionCheck: '检查更新',
      updateActionAvailable: '更新到 v{version}',
      updateActionRestart: '更新已安装，重启 DSH 后生效',
      updateBusy: '正在检查更新…',
      updateUpToDate: '已是最新版本 v{version}',
      updateInstalledReloaded: '已更新到 v{version} 并重新加载',
      updateInstalledRestart: '已安装 v{version}，重启 DSH 后生效',
      updateAvailableToast: '发现新版本 v{version}，点击“操作 → 检查更新”安装',
      updateFailed: '检查更新失败：{error}',
      updateStatusVersion: '插件版本',
      updateStatusAuto: '自动更新',
      updateStatusChecking: '正在检查…',
      updateStatusInstalling: '正在下载并安装…',
      updateStatusReloading: '正在重新加载…',
      updateStatusLatest: '已是最新版本（v{version}）',
      updateStatusAvailable: '有可用更新 v{latest}（当前 v{current}）',
      updateStatusRestart: '已安装 v{version}，重启 DSH 后生效',
      updateStatusDisabled: '已关闭（仍可手动检查）',
      updateStatusNever: '尚未检查更新',
      updateStatusLastCheck: '上次检查：{time}',
      updateStatusError: '上次检查失败：{error}',
      updateStatusCheckNow: '检查更新',
      statusTitle: '同步状态',
      verifyTitle: '核对结果',
      statusDevice: '本机设备',
      statusSyncDir: '共享目录',
      statusLastSync: '上次同步',
      statusNever: '本次启动后尚未同步',
      statusOutbox: '待发送',
      statusInbox: '待导入',
      statusCounts: '{sessions} 个会话 · {files} 个文件 · {bytes}',
      statusPartials: '未同步完的会话',
      statusConflicts: '冲突记录',
      statusPending: '待映射工作区',
      statusPeers: '对端设备',
      statusNoPeers: '还没有发现其他设备。',
      statusPeerLine: '{name} · 最近出现 {time}',
      statusHealthy: '同步正常',
      statusProblem: '存在错误',
      statusAttention: '需要处理',
      statusLastError: '最近错误',
      statusDeviceLine: '本机：{name}（{id}）',
      statusLastSyncLine: '上次同步：{time}',
      statusIncrementsDir: '增量目录',
      statusPeerVersionUnknown: '版本未知',
      statusPeerDormant: '休眠',
      statusPeerSuperseded: '旧身份（同机已更新）',
      statusPeerLastSeen: '最近出现 {time}',
      relativeJustNow: '刚刚',
      relativeMinutes: '{count} 分钟前',
      relativeHours: '{count} 小时前',
      relativeDay: '1 天前',
      relativeDays: '{count} 天前',
      relativeMonth: '1 个月前',
      relativeMonths: '{count} 个月前',
      relativeYear: '1 年前',
      relativeYears: '{count} 年前',
      statusCompatibilityPaused: '插件协议版本不兼容，已暂停同步',
      statusCompatibilityPeer: '{name} v{version} · 协议 v{protocol}（{state}）',
      statusCompatNewer: '协议比本机新',
      statusCompatOlder: '协议比本机旧',
      statusCompatUnknown: '协议未知',
      statusCompatHint: '请更新本机插件到兼容此协议的版本后继续。',
      statusIssueImportError: '导入错误：{error}',
      statusIssuePartials: '{count} 个会话未同步完整：补齐前无法打开',
      statusIssueConflicts: '{count} 个冲突记录：运行 /sync 查看详情',
      statusDisabledNote: '同步已关闭。下面的统计不会继续变化；在插件配置里把 enabled 设为 true 并重新加载插件后恢复。',
      statusIdleNote: '本次启动后还没有完成第一次同步；完成后这里会显示最新状态。',
      statusCompatLocal: '本机插件 v{version} · 协议 v{protocol}',
      statusPeerProtocol: '协议 v{protocol}',
      statusPeerIgnored: '旧协议，已忽略',
      statusPendingRoot: '缺少目录的工作区会自动创建在 {root}',
      statusPendingManual: '自动创建已关闭；请用 /sync map <key> <path> 指定本机目录。',
      statusCloudIcloud: '（iCloud）',
      statusCloudLocal: '（非 iCloud）',
      statusIncrementsOther: '（其他存储）',
      statusUnknown: '未知',
      statusLocalCounts: '本地 {sessions} 个会话 · {workspaces} 个工作区',
      updateStatusAutoLine: '自动更新：{summary}',
      statusUpdateSection: '更新',
      statusFoldersSection: '目录',
      statusNone: '无',
      statusDisabled: '同步已关闭',
      statusCopyPath: '复制路径',
      statusRefresh: '刷新',
      statusLoading: '正在读取…',
      verifyOk: '计数一致',
      verifyMismatch: '存在差异',
      verifyPeerLine: '{peer}：一致 {same}，计数不同 {different}，本机缺失 {missing}',
      verifyNoPeers: '没有可核对的对端目录；先让另一台机器完成一次同步。',
      verifyNone: '无可核对的对端',
      verifySampleMissing: '{sessionId}：本机缺失',
      verifySampleDifferent: '{sessionId}：本机 {local} / 对端 {peer}',
      pluginClipboardUnavailable: '浏览器拒绝了剪贴板写入',
      dockLabel: '同步',
      dockTitle: '跨终端同步',
      dockHealthy: '同步正常',
      dockPartials: '{count} 个会话未同步完整',
      dockError: '同步失败：{error}',
      dockUnavailable: '同步状态不可用：{error}',
      dockDisabled: '同步已关闭',
      dockLastSync: '上次同步：{time}',
      dockShortHealthy: '正常',
      dockShortPartials: '未同步完',
      dockShortError: '异常',
      dockShortDisabled: '已关闭',
      dockShortLoading: '读取中',
      dockShortNever: '尚未同步',
    };
    const en = {
      badge: 'Session is not fully synced',
      badgeShort: 'Not fully synced',
      branchBadge: 'Branches {count}',
      branchBadgeHint: '{count} conflict branches of the same thread — all usable',
      hover: 'Not fully synced: {local} local / {expected} on peer',
      title: 'This session is not fully synced',
      body: 'This machine has {local} events; {missing} more have not arrived from the other machine. Continuing could fork the two machines, so opening this session is temporarily blocked.',
      source: 'Source device: {source}',
      done: 'Sync completed — you can open it now.',
      close: 'Close',
      open: 'Open session',
      retry: 'Check again',
      noToken: 'The sync status endpoint is not ready; refresh the page.',
      error: 'Could not read sync status: {error}',
      workspaceIncluded: 'Included in cross-device sync',
      workspaceDisabled: 'Cross-device sync not enabled',
      workspaceExcluded: 'Excluded on this machine only',
      workspaceClosed: 'Sync closed by its creator ({owner})',
      workspaceClosing: 'Sync closed; waiting for participating devices to seal (increments outstanding)',
      workspaceClosingWait: 'The creator is closing this workspace; it will continue after activity ends',
      workspaceExcludedNote: 'Excluded',
      workspaceClosedNote: 'Wrapping up',
      workspaceClosingNote: 'Closing',
      workspaceClosingWaitNote: 'Waiting',
      workspaceOwner: 'Creator: {owner}',
      excludeWorkspace: 'Exclude on this machine only',
      excludeWorkspaceRemove: 'Exclude on this machine (remove local copy)',
      includeWorkspace: 'Resume on this machine',
      closeWorkspace: 'Close this workspace for everyone (peers delete copies)',
      reopenWorkspace: 'Reopen sync (full upload first)',
      enableWorkspace: 'Enable sync (full upload first)',
      workspaceDisabledHint: 'Cross-device sync is not enabled for this workspace yet',
      closedByOther: 'Only its creator {owner} can reopen it',
      closingByOther: 'Its creator {owner} is closing sync: pending increments are being collected first, then this machine drops its copy',
      closingWaitByOther: 'Its creator {owner} is closing this workspace; it will continue after current activity ends',
      excludeDone: 'Excluded "{title}" on this machine',
      excludeRemovedDone: 'Excluded "{title}" on this machine and removed the local copy',
      excludeBlocked: 'Excluded "{title}" on this machine, but its local copy could not be removed: {reason}',
      includeDone: 'Resumed "{title}" on this machine',
      closeDone: 'Closed "{title}" for every device; peers remove their copies on their next sync',
      closeStarted: 'Closing "{title}": waiting for peers to return and confirm their pending increments',
      reopenDone: 'Reopened "{title}" and uploaded the full history first',
      closeConfirm: 'Closing makes every other device delete its local copy of this workspace and its sessions (this machine keeps them). Continue?',
      forceClose: 'Force seal (do not wait for peer increments)',
      forceCloseConfirm: 'Force seal skips peers that have not returned their increments; those increments will be lost. Continue?',
      becomeCreator: 'Become the creator (take over this workspace)',
      becomeCreatorConfirm: 'Make this machine the creator of "{title}"? The previous creator can still sync but loses creator rights.',
      becomeCreatorDone: 'This machine is now the creator of "{title}"',
      actionFailed: 'Could not change sync settings: {error}',
      pluginActions: 'Actions',
      pluginSyncNow: 'Sync now',
      pluginStatus: 'View sync status…',
      pluginVerify: 'Compare counts with peers…',
      pluginCopyDir: 'Copy shared folder path',
      pluginBusy: 'Working…',
      pluginSyncDone: 'Sync completed',
      pluginSyncSkipped: 'Sync is off; nothing ran',
      pluginCopied: 'Copied the shared folder path',
      pluginCopyFailed: 'Could not copy the path: {error}',
      pluginActionFailed: 'Action failed: {error}',
      updateActionCheck: 'Check for updates',
      updateActionAvailable: 'Update to v{version}',
      updateActionRestart: 'Update installed — restart DSH to apply',
      updateBusy: 'Checking for updates…',
      updateUpToDate: 'You are on the latest version (v{version})',
      updateInstalledReloaded: 'Updated to v{version} and reloaded',
      updateInstalledRestart: 'Installed v{version} — restart DSH to apply',
      updateAvailableToast: 'Version {version} is available — use Actions → Check for updates to install',
      updateFailed: 'Update check failed: {error}',
      updateStatusVersion: 'Plugin version',
      updateStatusAuto: 'Automatic updates',
      updateStatusChecking: 'Checking…',
      updateStatusInstalling: 'Downloading and installing…',
      updateStatusReloading: 'Reloading…',
      updateStatusLatest: 'Up to date (v{version})',
      updateStatusAvailable: 'Update v{latest} available (current v{current})',
      updateStatusRestart: 'Installed v{version} — restart DSH to apply',
      updateStatusDisabled: 'Off (manual check still available)',
      updateStatusNever: 'Not checked yet',
      updateStatusLastCheck: 'Last checked: {time}',
      updateStatusError: 'Last check failed: {error}',
      updateStatusCheckNow: 'Check for updates',
      statusTitle: 'Sync status',
      verifyTitle: 'Compare result',
      statusDevice: 'This device',
      statusSyncDir: 'Shared folder',
      statusLastSync: 'Last sync',
      statusNever: 'Not synced since this launch',
      statusOutbox: 'Pending upload',
      statusInbox: 'Pending import',
      statusCounts: 'sessions: {sessions} · files: {files} · {bytes}',
      statusPartials: 'Sessions still incomplete',
      statusConflicts: 'Conflict records',
      statusPending: 'Workspaces awaiting a local path',
      statusPeers: 'Peer devices',
      statusNoPeers: 'No other device has been discovered yet.',
      statusPeerLine: '{name} · last seen {time}',
      statusHealthy: 'Syncing normally',
      statusProblem: 'Error',
      statusAttention: 'Needs attention',
      statusLastError: 'Last error',
      statusDeviceLine: 'This device: {name} ({id})',
      statusLastSyncLine: 'Last sync: {time}',
      statusIncrementsDir: 'Increments folder',
      statusPeerVersionUnknown: 'Version unknown',
      statusPeerDormant: 'Dormant',
      statusPeerSuperseded: 'Old identity (replaced on this machine)',
      statusPeerLastSeen: 'Last seen {time}',
      relativeJustNow: 'just now',
      relativeMinutes: '{count} min ago',
      relativeHours: '{count} hr ago',
      relativeDay: '1 day ago',
      relativeDays: '{count} days ago',
      relativeMonth: '1 month ago',
      relativeMonths: '{count} months ago',
      relativeYear: '1 year ago',
      relativeYears: '{count} years ago',
      statusCompatibilityPaused: 'Plugin protocol versions are incompatible — sync is paused',
      statusCompatibilityPeer: '{name} v{version} · protocol v{protocol} ({state})',
      statusCompatNewer: 'protocol newer than this device',
      statusCompatOlder: 'protocol older than this device',
      statusCompatUnknown: 'protocol unknown',
      statusCompatHint: 'Update this plugin to a version that supports the newer protocol, then continue.',
      statusIssueImportError: 'Import error: {error}',
      statusIssuePartials: 'Incomplete sessions: {count} — cannot open until the remaining events arrive',
      statusIssueConflicts: 'Conflict records: {count} — run /sync for details',
      statusDisabledNote: 'Sync is off. The counts below will not change; set enabled: true in the plugin config and reload the plugin to resume.',
      statusIdleNote: 'The first sync since this launch has not finished yet; this view will update when it does.',
      statusCompatLocal: 'This device: plugin v{version} · protocol v{protocol}',
      statusPeerProtocol: 'Protocol v{protocol}',
      statusPeerIgnored: 'Old protocol — ignored',
      statusPendingRoot: 'Workspaces missing a folder are auto-created under {root}',
      statusPendingManual: 'Auto-create is off; run /sync map <key> <path> to name a local folder.',
      statusCloudIcloud: ' (iCloud)',
      statusCloudLocal: ' (non-iCloud)',
      statusIncrementsOther: ' (other storage)',
      statusUnknown: 'unknown',
      statusLocalCounts: 'Local: {sessions} sessions · {workspaces} workspaces',
      updateStatusAutoLine: 'Automatic updates: {summary}',
      statusUpdateSection: 'Update',
      statusFoldersSection: 'Folders',
      statusNone: 'None',
      statusDisabled: 'Sync is off',
      statusCopyPath: 'Copy path',
      statusRefresh: 'Refresh',
      statusLoading: 'Loading…',
      verifyOk: 'Counts match',
      verifyMismatch: 'Differences found',
      verifyPeerLine: '{peer}: {same} matching, {different} different, {missing} missing locally',
      verifyNoPeers: 'No peer catalog to compare; let another machine finish a sync first.',
      verifyNone: 'No peer to compare',
      verifySampleMissing: '{sessionId}: missing locally',
      verifySampleDifferent: '{sessionId}: {local} here / {peer} on the peer',
      pluginClipboardUnavailable: 'The browser refused the clipboard write',
      dockLabel: 'Sync',
      dockTitle: 'Cross-device sync',
      dockHealthy: 'Syncing normally',
      dockPartials: '{count} sessions not fully synced',
      dockError: 'Sync failed: {error}',
      dockUnavailable: 'Sync status unavailable: {error}',
      dockDisabled: 'Sync is off',
      dockLastSync: 'Last sync: {time}',
      dockShortHealthy: 'OK',
      dockShortPartials: 'Incomplete',
      dockShortError: 'Error',
      dockShortDisabled: 'Off',
      dockShortLoading: 'Loading',
      dockShortNever: 'Not synced',
    };

    const store = {
      state: {
        partials: new Map(),
        workspaces: new Map(),
        branchGroups: new Map(),
        workspaceMenu: null,
        dialog: null,
        pluginError: null,
        pluginMenu: null,
        pluginDialog: null,
        pluginBusy: null,
        update: null,
        localeRevision: 0,
        health: { enabled: true, lastError: null, lastSyncAt: null },
        ready: false,
        error: null,
      },
      listeners: new Set(),
      set(patch) {
        this.state = { ...this.state, ...patch };
        for (const listener of [...this.listeners]) listener();
      },
      subscribe(listener) {
        this.listeners.add(listener);
        return () => { this.listeners.delete(listener) };
      },
    };
    const subscribe = listener => store.subscribe(listener);
    const getSnapshot = () => store.state;
    const useStore = () => React.useSyncExternalStore(subscribe, getSnapshot);

    function targetSessionId(target) {
      if (typeof target === 'string') return target;
      if (target && typeof target === 'object') {
        return target.sessionId ?? target.childSessionId ?? target.id;
      }
      return undefined;
    }

    function isPartial(sessionId) {
      return typeof sessionId === 'string' && store.state.partials.has(sessionId);
    }

    function WarningGlyph({ size = 14 }) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 16 16', fill: 'none',
        'aria-hidden': true, focusable: false,
      },
        h('path', {
          d: 'M8 2.2 14.2 13.2H1.8L8 2.2Z',
          stroke: 'currentColor', strokeWidth: 1.4, strokeLinejoin: 'round',
        }),
        h('path', { d: 'M8 6.1v3.1', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round' }),
        h('circle', { cx: 8, cy: 11.4, r: 0.85, fill: 'currentColor' }),
      );
    }

    function TrailingBadge({ sessionId }) {
      useStore();
      const partial = isPartial(sessionId);
      const branch = store.state.branchGroups.get(sessionId);
      if (!partial && branch === undefined) return null;
      const t = translate();
      const children = [];
      if (branch !== undefined) {
        children.push(h('span', {
          key: 'branch',
          title: t('branchBadgeHint', { count: branch.count }),
          'aria-label': t('branchBadgeHint', { count: branch.count }),
          style: {
            display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
            fontSize: 11, lineHeight: '16px', padding: '0 5px', borderRadius: 8,
            color: 'var(--dsw-alias-label-secondary, #555555)',
            background: 'var(--dsw-alias-bg-layer-2, rgba(0,0,0,.06))',
            flex: 'none',
          },
        }, t('branchBadge', { count: branch.count })));
      }
      if (partial) {
        children.push(h('span', {
          key: 'partial',
          title: t('badge'),
          'aria-label': t('badge'),
          style: {
            display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
            color: 'var(--dsw-alias-state-warn-primary, #d97706)',
            flex: 'none',
          },
        }, h(WarningGlyph, { size: 14 })));
      }
      return h('span', {
        style: { display: 'inline-flex', alignItems: 'center', gap: 4, marginInlineStart: 4, flex: 'none' },
      }, children);
    }

    function HoverBadge({ sessionId }) {
      useStore();
      const item = store.state.partials.get(sessionId);
      if (item === undefined) return null;
      const t = translate();
      return h('div', {
        style: {
          display: 'flex', alignItems: 'center', gap: 6,
          color: 'var(--dsw-alias-state-warn-primary, #d97706)',
          fontSize: 12, lineHeight: '16px', padding: '2px 0',
        },
      }, h(WarningGlyph, { size: 13 }), h('span', null, t('hover', {
        local: item.localSeq,
        expected: item.expectedSeq,
      })));
    }

    let translateFn = () => key => key;
    function translate() { return translateFn; }

    let syncEndpoint = null;
    let discoveringEndpoint = null;
    let contextMenuService = null;

    const ROW_ATTRIBUTE = 'data-session-sync-workspace';
    const BADGE_ATTRIBUTE = 'data-session-sync-badge';
    const HIDDEN_ATTRIBUTE = 'data-session-sync-hidden';
    const SYNC_GLYPHS = {
      // A plain hollow cloud: sync is not enabled for this workspace yet.
      disabled: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">'
        + '<path d="M4.4 12.1h7a2.9 2.9 0 0 0 .4-5.8A4.1 4.1 0 0 0 4 7.2a2.5 2.5 0 0 0 .4 4.9Z" '
        + 'stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/></svg>',
      // A cloud with a check: this workspace is part of the sync set.
      included: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">'
        + '<path d="M4.4 12.1h7a2.9 2.9 0 0 0 .4-5.8A4.1 4.1 0 0 0 4 7.2a2.5 2.5 0 0 0 .4 4.9Z" '
        + 'stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/>'
        + '<path d="m6.2 9.5 1.3 1.3 2.4-2.5" stroke="currentColor" stroke-width="1.4" '
        + 'stroke-linecap="round" stroke-linejoin="round"/></svg>',
      // The same cloud with a slash: this workspace is excluded.
      excluded: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">'
        + '<path d="M4.4 12.1h7a2.9 2.9 0 0 0 .4-5.8A4.1 4.1 0 0 0 4 7.2a2.5 2.5 0 0 0 .4 4.9Z" '
        + 'stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/>'
        + '<path d="m2.6 2.6 10.8 10.8" stroke="currentColor" stroke-width="1.4" '
        + 'stroke-linecap="round"/></svg>',
      // The creator stopped the set, but participants have not sealed yet:
      // the cloud carries three waiting dots instead of the closed minus.
      closing: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">'
        + '<path d="M4.4 12.1h7a2.9 2.9 0 0 0 .4-5.8A4.1 4.1 0 0 0 4 7.2a2.5 2.5 0 0 0 .4 4.9Z" '
        + 'stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/>'
        + '<circle cx="5.8" cy="8.9" r="0.8" fill="currentColor"/>'
        + '<circle cx="8" cy="8.9" r="0.8" fill="currentColor"/>'
        + '<circle cx="10.2" cy="8.9" r="0.8" fill="currentColor"/></svg>',
      // Still waiting for the participant's active turn/job to end before it
      // can seal. A pause mark distinguishes it from the three-dot closing state.
      closingWait: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">'
        + '<path d="M4.4 12.1h7a2.9 2.9 0 0 0 .4-5.8A4.1 4.1 0 0 0 4 7.2a2.5 2.5 0 0 0 .4 4.9Z" '
        + 'stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/>'
        + '<path d="M6.3 7.3v3.1M9.7 7.3v3.1" stroke="currentColor" stroke-width="1.5" '
        + 'stroke-linecap="round"/></svg>',
      closed: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">'
        + '<path d="M4.4 12.1h7a2.9 2.9 0 0 0 .4-5.8A4.1 4.1 0 0 0 4 7.2a2.5 2.5 0 0 0 .4 4.9Z" '
        + 'stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/>'
        + '<path d="M5.6 8.6h4.8" stroke="currentColor" stroke-width="1.4" '
        + 'stroke-linecap="round"/></svg>',
    };

    // The creator's cloud always carries a little crown above it. Every state
    // gets the same crown; the body is shifted down a little to make room.
    const OWNER_CROWN_GLYPH = '<path d="M4.4 4.5 4 1.9 6.2 3.1 8 0.9 9.8 3.1 12 1.9 11.6 4.5Z" fill="currentColor"/>';
    const SYNC_GLYPHS_OWNER = Object.fromEntries(
      Object.entries(SYNC_GLYPHS).map(([state, svg]) => {
        const match = /^<svg([^>]*)>([\s\S]*)<\/svg>$/u.exec(svg);
        return [state, match === null
          ? svg
          : `<svg${match[1]}>${OWNER_CROWN_GLYPH}<g transform="translate(0 1.6)">${match[2]}</g></svg>`];
      }),
    );

    function glyphForState(state, isOwner) {
      // "Not enabled" shows only the grey hollow cloud — no crown either.
      if (state === 'disabled') return SYNC_GLYPHS.disabled;
      return (isOwner === true ? SYNC_GLYPHS_OWNER[state] : undefined) ?? SYNC_GLYPHS[state];
    }

    function workspaceEntry(workspaceId) {
      return store.state.workspaces.get(workspaceId);
    }

    function workspaceState(workspaceId) {
      const entry = workspaceEntry(workspaceId);
      // An unknown workspace (before its first sync snapshot) and a
      // default-closed workspace that was never opened are both "not enabled".
      if (entry === undefined || entry?.notEnabled === true) return 'disabled';
      if (entry?.closed === true) return 'closed';
      if (entry?.excluded === true) return 'excluded';
      if (entry?.closing === true) {
        return entry?.closingWaiting === true && entry?.isOwner !== true ? 'closingWait' : 'closing';
      }
      return 'included';
    }

    function workspaceLabelKey(state) {
      if (state === 'disabled') return 'workspaceDisabled';
      if (state === 'closed') return 'workspaceClosed';
      if (state === 'closingWait') return 'workspaceClosingWait';
      if (state === 'closing') return 'workspaceClosing';
      if (state === 'excluded') return 'workspaceExcluded';
      return 'workspaceIncluded';
    }

    function workspaceOwnerName(workspaceId) {
      const entry = workspaceEntry(workspaceId);
      return entry?.ownerName ?? entry?.owner ?? '';
    }

    const NOTE_ATTRIBUTE = 'data-session-sync-note';
    // included has no note. The other states get a 3-4 character note; the
    // full explanation remains in the badge tooltip and menu.
    const STATE_NOTE_KEYS = {
      excluded: 'workspaceExcludedNote',
      closed: 'workspaceClosedNote',
      closing: 'workspaceClosingNote',
      closingWait: 'workspaceClosingWaitNote',
    };

    function applyStateNote(text, state, workspaceId) {
      let note = text.querySelector(`:scope > [${NOTE_ATTRIBUTE}]`);
      const key = STATE_NOTE_KEYS[state];
      if (key === undefined) {
        if (note !== null) note.remove();
        return;
      }
      if (note === null) {
        note = document.createElement('span');
        note.setAttribute(NOTE_ATTRIBUTE, '');
        note.style.cssText = 'flex:none;margin-inline-start:1px;font-size:11px;line-height:14px;'
          + 'color:' + (state === 'excluded' || state === 'closed'
            ? 'var(--dsw-alias-label-tertiary,#8a8a8a)'
            : 'var(--dsw-alias-state-warn-primary,#d97706)') + ';white-space:nowrap;';
        text.appendChild(note);
      }
      const t = translate();
      note.textContent = t(key);
      note.title = t(workspaceLabelKey(state), { owner: workspaceOwnerName(workspaceId) });
    }

    /**
     * The workspace browser has no seat beside its title, so the badge is
     * attached to the stable row marker. The layout switch only turns the
     * one-line title container into a row so the icon sits right after the name.
     */
    function applyWorkspaceBadge(row, workspaceId) {
      const state = workspaceState(workspaceId);
      const isOwner = workspaceEntry(workspaceId)?.isOwner === true;
      const ownerAttr = isOwner ? '1' : '0';
      const included = state === 'included';
      row.setAttribute(ROW_ATTRIBUTE, state);
      const text = Array.from(row.children).find(child => (
        child.tagName === 'SPAN' && child.querySelector(':scope > span') !== null
      ));
      if (text === undefined) return;
      if (text.dataset.sessionSyncLayout !== 'row') {
        text.dataset.sessionSyncLayout = 'row';
        text.style.flexDirection = 'row';
        text.style.alignItems = 'center';
        text.style.gap = '4px';
      }
      let badge = text.querySelector(`:scope > [${BADGE_ATTRIBUTE}]`);
      const label = translate()(workspaceLabelKey(state), { owner: workspaceOwnerName(workspaceId) });
      if (badge !== null
        && badge.getAttribute('data-session-sync-state') === state
        && badge.getAttribute('data-session-sync-owner') === ownerAttr) {
        if (badge.getAttribute('aria-label') !== label) {
          badge.setAttribute('aria-label', label);
          badge.title = label;
        }
        applyStateNote(text, state, workspaceId);
        return;
      }
      if (badge !== null) badge.remove();
      badge = document.createElement('button');
      badge.setAttribute('type', 'button');
      badge.setAttribute(BADGE_ATTRIBUTE, '');
      badge.setAttribute('data-session-sync-state', state);
      badge.setAttribute('data-session-sync-owner', ownerAttr);
      badge.setAttribute('tabindex', '0');
      badge.setAttribute('aria-haspopup', 'menu');
      badge.setAttribute('aria-label', label);
      badge.title = label;
      badge.style.cssText = [
        'flex:none',
        'display:inline-flex',
        'align-items:center',
        'justify-content:center',
        'width:14px',
        'height:14px',
        'border:0',
        'padding:0',
        'background:transparent',
        'cursor:pointer',
        'border-radius:4px',
        'font:inherit',
        `color:${state === 'included'
          ? 'var(--dsw-alias-state-success-primary, #16a34a)'
          : state === 'closing' || state === 'closingWait'
            ? 'var(--dsw-alias-state-warn-primary, #d97706)'
            : 'var(--dsw-alias-label-tertiary, #8a8a8a)'}`,
      ].join(';');
      badge.innerHTML = glyphForState(state, isOwner);
      badge.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        const caption = text.querySelector(':scope > span')?.textContent ?? '';
        openWorkspaceMenu(workspaceId, badge, caption);
      });
      badge.addEventListener('mousedown', (event) => event.stopPropagation());
      badge.addEventListener('pointerdown', (event) => event.stopPropagation());
      badge.addEventListener('dragstart', (event) => event.preventDefault());
      badge.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') event.stopPropagation();
      });
      badge.addEventListener('mouseenter', () => {
        badge.style.background = 'var(--dsw-alias-bg-layer-2, rgba(0,0,0,.06))';
      });
      badge.addEventListener('mouseleave', () => {
        badge.style.background = 'transparent';
      });
      text.appendChild(badge);
      applyStateNote(text, state, workspaceId);
    }

    function decorateWorkspaceRows() {
      for (const row of document.querySelectorAll('[data-row-key^="workspace:"]')) {
        const workspaceId = row.getAttribute('data-row-key').slice('workspace:'.length);
        if (workspaceId === '') continue;
        applyWorkspaceBadge(row, workspaceId);
      }
    }

    /**
     * A participant hides a workspace while its creator is closing sync. This
     * is only a UI hide (attribute + stylesheet) — no session data is touched,
     * and removing the closing state brings the rows right back.
     */
    function decorateClosingVisibility() {
      const hiddenWorkspaces = new Set();
      const hiddenSessions = new Set();
      for (const [workspaceId, item] of store.state.workspaces) {
        if (item?.hidden !== true) continue;
        hiddenWorkspaces.add(workspaceId);
        for (const sessionId of item?.hiddenSessionIds ?? []) hiddenSessions.add(sessionId);
      }
      const rows = document.querySelectorAll(
        '[data-row-key^="workspace:"], [data-row-key^="session:"], [' + HIDDEN_ATTRIBUTE + ']',
      );
      for (const row of rows) {
        const key = row.getAttribute('data-row-key') ?? '';
        let hide = false;
        if (key.startsWith('workspace:')) hide = hiddenWorkspaces.has(key.slice('workspace:'.length));
        else if (key.startsWith('session:')) hide = hiddenSessions.has(key.slice('session:'.length));
        if (hide) row.setAttribute(HIDDEN_ATTRIBUTE, 'closing');
        else if (row.getAttribute(HIDDEN_ATTRIBUTE) === 'closing') row.removeAttribute(HIDDEN_ATTRIBUTE);
      }
    }

    let decorateTimer = null;
    function scheduleDecorate() {
      if (decorateTimer !== null) return;
      decorateTimer = setTimeout(() => {
        decorateTimer = null;
        decorateWorkspaceRows();
        decorateClosingVisibility();
      }, 50);
    }

    function notifySync(text, success) {
      const menus = contextMenuService;
      if (menus !== null && typeof menus.notify === 'function') {
        try {
          menus.notify(text, success);
          return;
        } catch {
          // fall through to the console notice
        }
      }
      console.warn('[session-sync]', text);
    }

    function endpointFromBoot(boot) {
      if (boot === null || typeof boot !== 'object') return null;
      if (typeof boot.token !== 'string' || boot.token === '') return null;
      return {
        token: boot.token,
        route: typeof boot.route === 'string' && boot.route !== ''
          ? boot.route
          : '/plugins/session-sync/partials',
        action: typeof boot.action === 'string' && boot.action !== ''
          ? boot.action
          : '/plugins/session-sync/workspaces',
        ops: typeof boot.ops === 'string' && boot.ops !== ''
          ? boot.ops
          : '/plugins/session-sync/ops',
      };
    }

    /**
     * The Desktop shell renders its own static index and delivers Host data
     * through the boot payload, so the served page's metas are absent there.
     */
    function endpointFromGlobal() {
      return endpointFromBoot(globalThis.__DSH_SESSION_SYNC__);
    }

    function endpointFromDocument(doc = document) {
      if (doc === document) {
        const boot = endpointFromGlobal();
        if (boot !== null) return boot;
      }
      const content = name => doc.querySelector(`meta[name="${name}"]`)?.getAttribute('content') ?? undefined;
      const token = content('dsh-session-sync-token');
      if (token === undefined) return null;
      return {
        token,
        route: content('dsh-session-sync-route') ?? '/plugins/session-sync/partials',
        action: content('dsh-session-sync-action') ?? '/plugins/session-sync/workspaces',
        ops: content('dsh-session-sync-ops') ?? '/plugins/session-sync/ops',
      };
    }

    function endpointFromHtml(html) {
      const fromMeta = endpointFromDocument(new DOMParser().parseFromString(html, 'text/html'));
      if (fromMeta !== null) return fromMeta;
      const match = /<script>\s*globalThis\[\s*"__DSH_SESSION_SYNC__"\s*\]\s*=\s*(\{[\s\S]*?\})\s*<\/script>/.exec(html);
      if (match === null) return null;
      try {
        return endpointFromBoot(JSON.parse(match[1]));
      } catch {
        return null;
      }
    }

    /**
     * The endpoint is described by metas in the served index, but a page can
     * outlive them: it may have loaded before the plugin, or before a Host
     * reload minted a new token. Refetching the index lets an open page heal
     * itself instead of silently doing nothing.
     */
    async function discoverEndpoint(force = false) {
      if (!force && syncEndpoint !== null) return syncEndpoint;
      if (discoveringEndpoint !== null) return await discoveringEndpoint;
      discoveringEndpoint = (async () => {
        try {
          const response = await fetch('./', {
            method: 'GET',
            credentials: 'same-origin',
            cache: 'no-store',
          });
          if (!response.ok) return null;
          const endpoint = endpointFromHtml(await response.text());
          if (endpoint !== null) {
            syncEndpoint = endpoint;
            store.set({ error: null });
          }
          return endpoint;
        } catch {
          return null;
        } finally {
          discoveringEndpoint = null;
        }
      })();
      return await discoveringEndpoint;
    }

    const pendingWorkspaces = new Set();

    async function applyWorkspaceAction(workspaceId, action, title, extra) {
      if (pendingWorkspaces.has(workspaceId)) return;
      const t = translate();
      const forced = action === 'close' && extra?.force === true;
      if (action === 'close'
        && typeof window.confirm === 'function'
        && !window.confirm(t(forced ? 'forceCloseConfirm' : 'closeConfirm'))) return;
      if (action === 'become-creator'
        && typeof window.confirm === 'function'
        && !window.confirm(t('becomeCreatorConfirm', { title }))) return;
      pendingWorkspaces.add(workspaceId);
      try {
        let endpoint = await discoverEndpoint();
        if (endpoint === null) {
          notifySync(t('noToken'), false);
          return;
        }
        const post = target => fetch(target.action, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-session-sync-token': target.token,
          },
          body: JSON.stringify({ workspaceId, action, ...(extra ?? {}) }),
          cache: 'no-store',
        });
        let response = await post(endpoint);
        if (response.status === 403) {
          // The token this page holds is no longer the one the routes accept.
          endpoint = await discoverEndpoint(true);
          if (endpoint !== null) response = await post(endpoint);
        }
        const data = await response.json().catch(() => ({}));
        if (!response.ok || data?.ok === false) {
          throw new Error(data?.text ?? `HTTP ${response.status}`);
        }
        const workspaces = new Map();
        for (const item of data?.workspaces ?? []) {
          if (typeof item?.workspaceId === 'string') workspaces.set(item.workspaceId, item);
        }
        store.set({ workspaces });
        scheduleDecorate();
        const closeStarted = action === 'close' && data?.closing === true && data?.closed !== true;
        const doneKey = action === 'close'
          ? (closeStarted ? 'closeStarted' : 'closeDone')
          : action === 'reopen'
            ? 'reopenDone'
            : action === 'become-creator'
              ? 'becomeCreatorDone'
              : action === 'exclude'
                ? (data?.blocked
                  ? 'excludeBlocked'
                  : data?.removed === true ? 'excludeRemovedDone' : 'excludeDone')
                : 'includeDone';
        notifySync(t(doneKey, { title, reason: data?.blocked ?? '' }), true);
      } catch (error) {
        notifySync(t('actionFailed', { error: error?.message ?? String(error) }), false);
      } finally {
        pendingWorkspaces.delete(workspaceId);
      }
    }

    function formatBytes(value) {
      if (!Number.isFinite(value) || value < 0) return '—';
      if (value < 1024) return `${value} B`;
      const units = ['KB', 'MB', 'GB', 'TB'];
      let size = value / 1024;
      let unit = 0;
      while (size >= 1024 && unit < units.length - 1) {
        size /= 1024;
        unit += 1;
      }
      return `${size.toFixed(size >= 10 ? 0 : 1)} ${units[unit]}`;
    }

    function formatTime(value) {
      if (typeof value !== 'string' || value === '') return translate()('statusNever');
      const time = new Date(value);
      if (Number.isNaN(time.getTime())) return value;
      return time.toLocaleString();
    }

    function formatRelativeTime(value) {
      if (typeof value !== 'string' || value === '') return translate()('statusUnknown');
      const time = new Date(value);
      if (Number.isNaN(time.getTime())) return value;
      const t = translate();
      const elapsed = Math.max(0, Date.now() - time.getTime());
      const minutes = Math.floor(elapsed / 60_000);
      if (minutes < 1) return t('relativeJustNow');
      if (minutes < 60) return t('relativeMinutes', { count: minutes });
      const hours = Math.floor(minutes / 60);
      if (hours < 24) return t('relativeHours', { count: hours });
      const days = Math.floor(hours / 24);
      if (days < 30) return days === 1 ? t('relativeDay') : t('relativeDays', { count: days });
      const months = Math.floor(days / 30);
      if (months < 12) return months === 1 ? t('relativeMonth') : t('relativeMonths', { count: months });
      const years = Math.max(1, Math.floor(days / 365));
      return years === 1 ? t('relativeYear') : t('relativeYears', { count: years });
    }

    function updateTime(value) {
      if (typeof value !== 'string' || value === '') return '';
      const time = new Date(value);
      return Number.isNaN(time.getTime()) ? value : time.toLocaleString();
    }

    function updateSummaryText(update, t) {
      if (update === null || update === undefined) return t('updateStatusNever');
      let text;
      if (update.busy === 'checking') text = t('updateStatusChecking');
      else if (update.busy === 'downloading' || update.busy === 'installing') text = t('updateStatusInstalling');
      else if (update.busy === 'reloading') text = t('updateStatusReloading');
      else if (update.restartRequired) {
        text = t('updateStatusRestart', {
          version: update.installedVersion ?? update.latestVersion ?? '?',
        });
      } else if (update.updateAvailable) {
        text = t('updateStatusAvailable', {
          latest: update.latestVersion ?? '?',
          current: update.currentVersion ?? '?',
        });
      } else if (update.autoUpdate === false) {
        text = t('updateStatusDisabled');
      } else if (update.latestVersion) {
        text = t('updateStatusLatest', { version: update.currentVersion ?? '?' });
      } else {
        text = t('updateStatusNever');
      }
      const extra = [];
      if (update.lastError) extra.push(t('updateStatusError', { error: update.lastError }));
      if (update.lastCheckedAt) {
        extra.push(t('updateStatusLastCheck', { time: updateTime(update.lastCheckedAt) }));
      }
      return extra.length === 0 ? text : `${text} · ${extra.join(' · ')}`;
    }

    function updateActionText(update, busy, t) {
      if (busy === 'update') return t('updateBusy');
      if (update?.restartRequired) return t('updateActionRestart');
      if (update?.updateAvailable && update?.latestVersion) {
        return t('updateActionAvailable', { version: update.latestVersion });
      }
      return t('updateActionCheck');
    }

    async function postOps(action) {
      let endpoint = await discoverEndpoint();
      if (endpoint === null) throw new Error(translate()('noToken'));
      const post = target => fetch(target.ops, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-session-sync-token': target.token,
        },
        body: JSON.stringify({ action }),
        cache: 'no-store',
      });
      let response = await post(endpoint);
      if (response.status === 403) {
        // The page may predate a Host reload that minted a new token.
        endpoint = await discoverEndpoint(true);
        if (endpoint !== null) response = await post(endpoint);
      }
      const data = await response.json().catch(() => ({}));
      if (response.status === 403) throw new Error(translate()('noToken'));
      if (!response.ok) throw new Error(data?.text ?? `HTTP ${response.status}`);
      // verify reports its comparison result in `ok`: a mismatch is a
      // successful request with a negative finding, not a failed call.
      if (action !== 'verify' && data?.ok === false) {
        throw new Error(data?.text ?? `HTTP ${response.status}`);
      }
      return data;
    }

    async function copyText(text) {
      if (typeof navigator?.clipboard?.writeText === 'function') {
        await navigator.clipboard.writeText(text);
        return;
      }
      throw new Error(translate()('pluginClipboardUnavailable'));
    }

    /**
     * Whole-plugin operations run on the Host engine, the same methods the
     * `/sync` command and the agent tool use. The menu only presents results.
     */
    async function runPluginAction(action) {
      if (store.state.pluginBusy !== null) return;
      const t = translate();
      store.set({ pluginBusy: action, pluginError: null });
      try {
        if (action === 'status') {
          const data = await postOps('status');
          store.set({ pluginDialog: { kind: 'status', status: data.status } });
          return;
        }
        if (action === 'verify') {
          const data = await postOps('verify');
          store.set({ pluginDialog: { kind: 'verify', result: data } });
          return;
        }
        if (action === 'sync') {
          const data = await postOps('sync');
          store.set({ pluginDialog: { kind: 'status', status: data.status } });
          notifySync(t(data.skipped === 'disabled' ? 'pluginSyncSkipped' : 'pluginSyncDone'), data.skipped !== 'disabled');
          return;
        }
        if (action === 'update') {
          const data = await postOps('update');
          const nextUpdate = data.update ?? store.state.update;
          store.set({ update: nextUpdate });
          const version = data.toVersion ?? nextUpdate?.latestVersion ?? nextUpdate?.currentVersion ?? '';
          if (data.outcome === 'updated') {
            notifySync(t('updateInstalledReloaded', { version }), true);
          } else if (data.outcome === 'installed') {
            notifySync(t('updateInstalledRestart', { version }), true);
          } else if (data.outcome === 'up-to-date') {
            notifySync(t('updateUpToDate', {
              version: data.fromVersion ?? nextUpdate?.currentVersion ?? '',
            }), true);
          } else if (data.outcome === 'available') {
            notifySync(t('updateAvailableToast', { version }), true);
          } else {
            throw new Error(nextUpdate?.lastError ?? `HTTP ${data?.outcome ?? 'update'}`);
          }
          try {
            const refreshed = await postOps('status');
            const patch = { update: refreshed.status?.update ?? nextUpdate };
            if (store.state.pluginDialog?.kind === 'status') {
              patch.pluginDialog = { kind: 'status', status: refreshed.status };
            }
            store.set(patch);
          } catch {
            // The next partials poll fills the state (and an open dialog) in again.
          }
          void refresh();
          return;
        }
        if (action === 'copyDir') {
          const data = await postOps('status');
          const dir = data?.status?.syncDir;
          if (typeof dir !== 'string' || dir === '') throw new Error(t('statusNone'));
          await copyText(dir);
          notifySync(t('pluginCopied'), true);
          return;
        }
      } catch (error) {
        const message = error?.message ?? String(error);
        store.set({ pluginError: message });
        const key = action === 'copyDir'
          ? 'pluginCopyFailed'
          : action === 'update' ? 'updateFailed' : 'pluginActionFailed';
        notifySync(t(key, {
          error: message,
        }), false);
      } finally {
        store.set({ pluginBusy: null });
      }
    }

    let originalOpen = null;
    let uiWorkspace = null;

    function openDialog(sessionId, target, resume) {
      if (store.state.dialog?.sessionId === sessionId) return;
      store.set({
        dialog: { sessionId, target, resume: resume ?? null },
      });
    }

    function resumeDialog() {
      const dialog = store.state.dialog;
      if (dialog === null) return;
      const partial = store.state.partials.get(dialog.sessionId);
      if (partial !== undefined) return;
      store.set({ dialog: null });
      if (dialog.resume !== null) dialog.resume();
      else if (originalOpen !== null && uiWorkspace !== null) resultOpen(dialog.target);
    }

    function resultOpen(target) {
      try {
        originalOpen.call(uiWorkspace, target);
      } catch (error) {
        console.warn('[session-sync] reopen failed', error);
      }
    }

    function openPluginMenu(anchor, source, options = {}) {
      const rect = anchor?.getBoundingClientRect();
      if (rect === undefined) return;
      store.set({
        pluginMenu: {
          source,
          rail: options.rail === true,
          rect: { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom },
          trigger: anchor,
        },
      });
    }

    function openWorkspaceMenu(workspaceId, anchor, title) {
      const rect = anchor.getBoundingClientRect();
      store.set({
        workspaceMenu: {
          workspaceId,
          title: title || store.state.workspaces.get(workspaceId)?.title || workspaceId,
          rect: { left: rect.left, top: rect.top, bottom: rect.bottom },
        },
      });
    }

    /**
     * Small menu anchored to the cloud icon: the single per-workspace
     * operation surface. The host workspace right-click menu is not
     * extended by this plugin.
     */
    function WorkspaceSyncMenu() {
      const state = useStore();
      const t = translate();
      const menu = state.workspaceMenu;
      const menuRef = React.useRef(null);
      const close = React.useCallback(() => store.set({ workspaceMenu: null }), []);
      React.useEffect(() => {
        if (menu === null) return undefined;
        menuRef.current?.querySelector('[role="menuitem"]:not([disabled])')?.focus({ preventScroll: true });
        const onKey = (event) => { if (event.key === 'Escape') close(); };
        // Focusing the icon can scroll the sidebar once; attach the dismissal
        // listener after that settles so the menu does not vanish immediately.
        let scrollListener = setTimeout(() => {
          window.addEventListener('scroll', close, true);
          scrollListener = null;
        }, 150);
        window.addEventListener('resize', close);
        document.addEventListener('keydown', onKey);
        return () => {
          if (scrollListener !== null) clearTimeout(scrollListener);
          window.removeEventListener('scroll', close, true);
          window.removeEventListener('resize', close);
          document.removeEventListener('keydown', onKey);
        };
      }, [menu, close]);
      if (menu === null) return null;

      const entry = state.workspaces.get(menu.workspaceId);
      const syncState = workspaceState(menu.workspaceId);
      const disabled = syncState === 'disabled';
      const closed = syncState === 'closed';
      const closing = syncState === 'closing' || syncState === 'closingWait';
      const settling = closed || closing || disabled;
      const excluded = syncState === 'excluded';
      const isOwner = entry?.isOwner === true;
      const ownerName = entry?.ownerName ?? entry?.owner ?? '';
      const title = menu.title || entry?.title || menu.workspaceId;
      const width = 268;
      const left = Math.max(8, Math.min(menu.rect.left, window.innerWidth - width - 8));
      const estimatedHeight = settling ? (isOwner ? 180 : 190) : (isOwner ? 205 : 190);
      const top = menu.rect.bottom + 6 + estimatedHeight <= window.innerHeight
        ? menu.rect.bottom + 6
        : Math.max(8, menu.rect.top - estimatedHeight - 6);
      const itemStyle = {
        display: 'flex', alignItems: 'center', gap: 8,
        width: '100%', border: 0, background: 'transparent', cursor: 'pointer',
        minHeight: 34, padding: '6px 8px',
        borderRadius: 'var(--dsw-radius-md, 12px)', textAlign: 'left',
        color: 'var(--dsw-alias-label-primary, #111111)',
        fontFamily: 'inherit', fontSize: 13, lineHeight: '18px',
      };
      const hover = (event) => {
        event.currentTarget.style.background = 'var(--dsw-alias-interactive-bg-hover, rgba(0,0,0,.06))';
      };
      const leave = (event) => {
        event.currentTarget.style.background = 'transparent';
      };
      const act = (action, extra) => {
        close();
        void applyWorkspaceAction(menu.workspaceId, action, title, extra);
      };
      const statusColor = syncState === 'included'
        ? 'var(--dsw-alias-state-success-primary, #16a34a)'
        : syncState === 'closing' || syncState === 'closingWait'
          ? 'var(--dsw-alias-state-warn-primary, #d97706)'
          : 'var(--dsw-alias-label-tertiary, #8a8a8a)';
      const hintStyle = {
        padding: '7px 10px', fontSize: 12, lineHeight: '17px',
        color: 'var(--dsw-alias-label-tertiary, #8a8a8a)',
      };
      return h('div', {
        style: { position: 'fixed', inset: 0, zIndex: 2147483000, pointerEvents: 'auto' },
        onClick: close,
        onContextMenu: (event) => { event.preventDefault(); close(); },
      },
        h('div', {
          ref: menuRef,
          role: 'menu',
          'aria-label': title,
          tabIndex: -1,
          onClick: (event) => event.stopPropagation(),
          onKeyDown: (event) => {
            const items = [...event.currentTarget.querySelectorAll('[role="menuitem"]:not([disabled])')];
            if (items.length === 0) return;
            const at = items.indexOf(document.activeElement);
            if (event.key === 'ArrowDown') {
              event.preventDefault();
              items[(at + 1) % items.length].focus();
            } else if (event.key === 'ArrowUp') {
              event.preventDefault();
              items[(at - 1 + items.length) % items.length].focus();
            } else if (event.key === 'Home') {
              event.preventDefault();
              items[0].focus();
            } else if (event.key === 'End') {
              event.preventDefault();
              items[items.length - 1].focus();
            } else if (event.key === 'Tab') {
              // A menu is not a Tab stop; close it and let the trigger take
              // focus back before the next Tab moves on.
              event.preventDefault();
              close();
            }
          },
          style: {
            position: 'absolute', top, left, width,
            padding: 6,
            background: 'var(--dsw-alias-bg-layer-1, #ffffff)',
            color: 'var(--dsw-alias-label-primary, #111111)',
            border: '.5px solid var(--dsw-alias-border-l3, rgba(0,0,0,.12))',
            borderRadius: 'var(--dsw-radius-lg, 16px)',
            boxShadow: 'var(--dsw-shadow-lv3, 0 12px 32px rgba(0,0,0,.24))',
            display: 'flex', flexDirection: 'column', gap: 2,
            fontFamily: 'inherit', fontSize: 13, outline: 'none',
          },
        },
          h('div', {
            style: {
              padding: '6px 10px 4px', fontSize: 12,
              color: 'var(--dsw-alias-label-secondary, #555555)',
              whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
            },
          }, title),
          h('div', {
            style: {
              display: 'flex', alignItems: 'center', gap: 6, padding: '0 10px 4px',
              fontSize: 12, color: statusColor,
            },
          },
            h('span', {
              style: { display: 'inline-flex', width: 14, height: 14, flex: 'none' },
              dangerouslySetInnerHTML: { __html: glyphForState(syncState, isOwner) },
            }),
            t(workspaceLabelKey(syncState), { owner: ownerName || '—' }),
          ),
          ownerName !== ''
            && h('div', {
              style: { ...hintStyle, padding: '0 10px 6px' },
            }, t('workspaceOwner', { owner: ownerName })),
          h('div', {
            style: {
              height: 1, margin: '0 4px 4px',
              background: 'var(--dsw-alias-border-l1, rgba(0,0,0,.12))',
            },
          }),
          !settling && h('button', {
            type: 'button', role: 'menuitem',
            onClick: () => act(excluded ? 'include' : 'exclude'),
            onMouseEnter: hover, onMouseLeave: leave,
            style: itemStyle,
          }, t(excluded
            ? 'includeWorkspace'
            : isOwner ? 'excludeWorkspace' : 'excludeWorkspaceRemove')),
          !settling && isOwner && h('button', {
            type: 'button', role: 'menuitem',
            onClick: () => act('close'),
            onMouseEnter: hover, onMouseLeave: leave,
            style: { ...itemStyle, color: 'var(--dsw-alias-state-warn-primary, #d97706)' },
          }, t('closeWorkspace')),
          settling && isOwner && h('button', {
            type: 'button', role: 'menuitem',
            onClick: () => act('reopen'),
            onMouseEnter: hover, onMouseLeave: leave,
            style: itemStyle,
          }, t(disabled ? 'enableWorkspace' : 'reopenWorkspace')),
          closing && isOwner && h('button', {
            type: 'button', role: 'menuitem',
            onClick: () => act('close', { force: true }),
            onMouseEnter: hover, onMouseLeave: leave,
            style: { ...itemStyle, color: 'var(--dsw-alias-state-warn-primary, #d97706)' },
          }, t('forceClose')),
          settling && !isOwner && h('div', {
            style: hintStyle,
          }, t(disabled ? 'workspaceDisabledHint' : closed ? 'closedByOther' : syncState === 'closingWait' ? 'closingWaitByOther' : 'closingByOther', { owner: ownerName || '—' })),
          !isOwner && h('button', {
            type: 'button', role: 'menuitem',
            onClick: () => act('become-creator'),
            onMouseEnter: hover, onMouseLeave: leave,
            style: itemStyle,
          }, t('becomeCreator')),
          h('button', {
            type: 'button', role: 'menuitem',
            onClick: close, onMouseEnter: hover, onMouseLeave: leave,
            style: { ...itemStyle, color: 'var(--dsw-alias-label-secondary, #555555)' },
          }, t('close')),
        ),
      );
    }

    function SyncCloudGlyph({ size = 16 }) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 16 16', fill: 'none',
        'aria-hidden': true, focusable: false, style: { flex: 'none' },
      },
        h('path', {
          d: 'M4.4 12.1h7a2.9 2.9 0 0 0 .4-5.8A4.1 4.1 0 0 0 4 7.2a2.5 2.5 0 0 0 .4 4.9Z',
          stroke: 'currentColor', strokeWidth: 1.3, strokeLinejoin: 'round',
        }),
        h('path', {
          d: 'M6.4 10.2V8M5.5 8.9 6.4 8l.9.9',
          stroke: 'currentColor', strokeWidth: 1.2,
          strokeLinecap: 'round', strokeLinejoin: 'round',
        }),
        h('path', {
          d: 'M9.6 7.6v2.2M8.7 9.3l.9.9.9-.9',
          stroke: 'currentColor', strokeWidth: 1.2,
          strokeLinecap: 'round', strokeLinejoin: 'round',
        }),
      );
    }

    /**
     * The sync row below New Session, registered through the
     * `sidebar.session.action` HOC. The host renders this row above its scroll
     * region, so the sync row stays pinned while the panel list and the
     * workspaces scroll below it.
     */
    function SessionSyncDock({ wide, children }) {
      const state = useStore();
      const t = translate();
      const buttonRef = React.useRef(null);
      const busy = state.pluginBusy !== null;
      const open = state.pluginMenu?.source === 'session';
      const partialCount = state.partials.size;
      const problem = typeof state.health.lastError === 'string' && state.health.lastError !== '';
      const unavailable = state.error !== null;
      const disabled = state.health.enabled === false;
      const neverSynced = state.health.lastSyncAt === null;
      // Unfinished sessions outrank the never-synced state: a new device can
      // already see peer catalogs before its first pass completes.
      const tone = disabled
        ? 'off'
        : unavailable || problem
          ? 'error'
          : !state.ready ? 'idle'
            : partialCount > 0 ? 'warn' : neverSynced ? 'idle' : 'ok';
      const toneColor = {
        ok: 'var(--dsw-alias-state-success-primary, #16a34a)',
        warn: 'var(--dsw-alias-state-warn-primary, #d97706)',
        error: 'var(--dsw-alias-state-error-primary, #dc2626)',
        off: 'var(--dsw-alias-label-tertiary, #8a8a8a)',
        idle: 'var(--dsw-alias-label-tertiary, #8a8a8a)',
      }[tone];
      const pollError = state.error === 'no-token' ? t('noToken') : state.error;
      const statusText = disabled
        ? t('dockDisabled')
        : unavailable ? t('dockUnavailable', { error: pollError })
          : problem ? t('dockError', { error: state.health.lastError })
            : !state.ready ? t('statusLoading')
              : partialCount > 0 ? t('dockPartials', { count: partialCount })
                : neverSynced ? t('statusNever')
                  : t('dockHealthy');
      const shortText = disabled
        ? t('dockShortDisabled')
        : unavailable || problem ? t('dockShortError')
          : !state.ready ? t('dockShortLoading')
            : partialCount > 0 ? t('dockShortPartials')
              : neverSynced ? t('dockShortNever')
                : t('dockShortHealthy');
      const lastSync = state.health.lastSyncAt === null
        ? null
        : t('dockLastSync', { time: formatTime(state.health.lastSyncAt) });
      const accessible = `${t('dockTitle')} · ${busy ? t('pluginBusy') : statusText}`;
      const tooltip = [accessible, lastSync].filter(value => value !== null).join('\n');

      // Collapsing the sidebar moves the row; close a menu anchored there.
      const lastWide = React.useRef(wide);
      React.useEffect(() => {
        if (lastWide.current === wide) return;
        lastWide.current = wide;
        if (store.state.pluginMenu?.source === 'session') store.set({ pluginMenu: null });
      }, [wide]);
      React.useEffect(() => () => {
        if (store.state.pluginMenu?.source === 'session') store.set({ pluginMenu: null });
      }, []);

      const trigger = () => {
        if (busy) return;
        if (open) {
          store.set({ pluginMenu: null });
          return;
        }
        openPluginMenu(buttonRef.current, 'session', { rail: !wide });
      };
      const indicator = h('span', {
        'aria-hidden': true,
        style: {
          width: 8, height: 8, borderRadius: '50%', flex: 'none',
          background: toneColor,
          ...(wide ? {} : { position: 'absolute', top: 3, right: 3 }),
        },
      });
      const railBadge = !wide && tone === 'warn'
        ? h('span', {
          style: {
            position: 'absolute', top: -2, right: -2,
            minWidth: 14, height: 14, padding: '0 3px', boxSizing: 'border-box',
            borderRadius: 7,
            background: 'var(--dsw-alias-state-warn-primary, #d97706)',
            boxShadow: '0 0 0 2px var(--dsw-alias-bg-layer-1, #ffffff)',
            color: '#2b1d00', fontSize: 9, lineHeight: '14px',
            textAlign: 'center', fontVariantNumeric: 'tabular-nums',
          },
        }, String(partialCount))
        : null;
      const countBadge = wide && tone === 'warn'
        ? h('span', {
          style: {
            flex: 'none', minWidth: 18, height: 18,
            padding: '0 5px', boxSizing: 'border-box', borderRadius: 9,
            background: 'color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d97706) 14%, var(--dsw-alias-bg-layer-1, #ffffff))',
            border: '1px solid color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d97706) 45%, transparent)',
            color: 'var(--dsw-alias-label-primary, #111111)',
            fontSize: 11, lineHeight: '16px', textAlign: 'center',
            fontVariantNumeric: 'tabular-nums',
          },
        }, String(partialCount))
        : null;
      const shortLabel = wide
        ? h('span', {
          'aria-hidden': true,
          style: {
            flex: 'none', fontSize: 11, lineHeight: '16px', whiteSpace: 'nowrap',
            color: 'var(--dsw-alias-label-secondary, #555555)',
          },
        }, shortText)
        : null;
      const statusView = wide
        ? h('span', {
          style: {
            flex: 'none', marginLeft: 'auto',
            display: 'inline-flex', alignItems: 'center', gap: 5,
          },
        }, indicator, shortLabel, countBadge)
        : (railBadge ?? indicator);

      return h('div', {
        style: {
          display: 'flex', flexDirection: 'column',
          width: wide ? '100%' : 'auto',
          minWidth: 0,
          alignItems: wide ? 'stretch' : 'center',
          gap: wide ? 6 : 4,
        },
      },
        children,
        h('button', {
          ref: buttonRef,
          type: 'button',
          'aria-haspopup': 'menu',
          'aria-expanded': open,
          'aria-busy': busy,
          'aria-label': accessible,
          title: tooltip,
          disabled: busy,
          onClick: trigger,
          style: {
            position: 'relative', flex: 'none',
            boxSizing: 'border-box',
            display: 'inline-flex', alignItems: 'center',
            justifyContent: wide ? 'flex-start' : 'center',
            gap: 'var(--dsh-sidebar-label-gap, 8px)',
            width: wide ? '100%' : 36,
            height: wide ? 42 : 36,
            padding: wide
              ? '0 var(--dsh-sidebar-row-padding, 12px)'
              : 0,
            border: 0,
            borderRadius: 'var(--dsw-radius-md, 12px)',
            background: 'transparent',
            color: 'var(--dsw-alias-label-primary, #111111)',
            fontFamily: 'inherit', fontSize: 14,
            cursor: busy ? 'not-allowed' : 'pointer',
            opacity: busy ? 0.5 : 1,
          },
          onMouseEnter: (event) => {
            if (!busy) event.currentTarget.style.backgroundColor = 'var(--dsw-alias-interactive-bg-hover, rgba(0,0,0,.06))';
          },
          onMouseLeave: (event) => {
            event.currentTarget.style.backgroundColor = 'transparent';
          },
          onFocus: (event) => {
            event.currentTarget.style.backgroundColor = 'var(--dsw-alias-interactive-bg-hover, rgba(0,0,0,.06))';
          },
          onBlur: (event) => {
            event.currentTarget.style.backgroundColor = 'transparent';
          },
        },
          h(SyncCloudGlyph, { size: wide ? 16 : 18 }),
          wide && h('span', {
            style: {
              minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
            },
          }, t('dockLabel')),
          wide && h('svg', {
            width: 10, height: 10, viewBox: '0 0 16 16', fill: 'none',
            'aria-hidden': true, focusable: false,
            style: { flex: 'none', opacity: 0.5 },
          }, h('path', {
            d: 'm4 6 4 4 4-4',
            stroke: 'currentColor', strokeWidth: 1.5,
            strokeLinecap: 'round', strokeLinejoin: 'round',
          })),
          statusView,
        ),
      );
    }

    /**
     * The plugin page's own action menu. It belongs to the bundle's detail
     * page in the Plugins panel, so it is separate from the per-workspace
     * cloud menu and appears only for this bundle.
     */
    function PluginActions({ subject }) {
      useStore();
      const buttonRef = React.useRef(null);
      // Leaving the Plugins page unmounts this entry; its global overlay menu
      // must not outlive the page that owns it.
      React.useEffect(() => () => {
        if (store.state.pluginMenu !== null) store.set({ pluginMenu: null });
      }, []);
      if (subject?.kind !== 'bundle' || subject.pkg?.name !== '@local/session-sync') return null;
      const t = translate();
      const busy = store.state.pluginBusy !== null;
      const open = store.state.pluginMenu?.source === 'detail';
      const trigger = () => {
        if (open) {
          store.set({ pluginMenu: null });
          return;
        }
        openPluginMenu(buttonRef.current, 'detail');
      };
      return h('button', {
        ref: buttonRef,
        type: 'button',
        'aria-haspopup': 'menu',
        'aria-expanded': open,
        'aria-busy': busy,
        'aria-label': busy ? t('pluginBusy') : t('pluginActions'),
        title: busy ? t('pluginBusy') : t('pluginActions'),
        disabled: busy,
        onClick: trigger,
        style: {
          boxSizing: 'border-box',
          display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 5,
          height: 28, padding: '0 10px',
          border: 0,
          boxShadow: 'inset 0 0 0 .5px var(--dsw-alias-border-l3, rgba(0,0,0,.12))',
          borderRadius: 'var(--dsw-radius-sm, 8px)', background: 'transparent',
          cursor: busy ? 'not-allowed' : 'pointer',
          color: 'var(--dsw-alias-label-primary, #111111)',
          fontFamily: 'inherit', fontSize: 12, lineHeight: '18px',
          flex: 'none', opacity: busy ? 0.5 : 1,
        },
        onMouseEnter: (event) => {
          if (!busy) event.currentTarget.style.background = 'var(--dsw-alias-interactive-bg-hover, rgba(0,0,0,.06))';
        },
        onMouseLeave: (event) => {
          event.currentTarget.style.background = 'transparent';
        },
      },
        h('svg', {
          width: 13, height: 13, viewBox: '0 0 16 16', fill: 'none',
          'aria-hidden': true, focusable: false,
        },
          h('path', { d: 'M2.5 5h11M2.5 11h11', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round' }),
          h('circle', { cx: 6, cy: 5, r: 1.6, fill: 'var(--dsw-alias-bg-layer-1, #fff)', stroke: 'currentColor', strokeWidth: 1.3 }),
          h('circle', { cx: 10, cy: 11, r: 1.6, fill: 'var(--dsw-alias-bg-layer-1, #fff)', stroke: 'currentColor', strokeWidth: 1.3 }),
        ),
        h('span', null, busy ? t('pluginBusy') : t('pluginActions')),
        h('svg', {
          width: 10, height: 10, viewBox: '0 0 16 16', fill: 'none',
          'aria-hidden': true, focusable: false, style: { opacity: 0.6 },
        }, h('path', { d: 'm4 6 4 4 4-4', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' })),
      );
    }

    function PluginActionMenu() {
      const state = useStore();
      const t = translate();
      const menu = state.pluginMenu;
      const menuRef = React.useRef(null);
      const close = React.useCallback(() => store.set({ pluginMenu: null }), []);
      React.useEffect(() => {
        if (menu === null) return undefined;
        menuRef.current?.querySelector('[role="menuitem"]:not([disabled])')?.focus({ preventScroll: true });
        const onKey = (event) => { if (event.key === 'Escape') close(); };
        // The anchor is inside the scrolling Plugins page, so a scroll moves
        // it away; wait out the focus scroll before listening.
        let scrollTimer = setTimeout(() => {
          window.addEventListener('scroll', close, true);
          scrollTimer = null;
        }, 150);
        window.addEventListener('resize', close);
        document.addEventListener('keydown', onKey);
        return () => {
          if (scrollTimer !== null) clearTimeout(scrollTimer);
          window.removeEventListener('scroll', close, true);
          window.removeEventListener('resize', close);
          document.removeEventListener('keydown', onKey);
          // Return focus to the trigger that opened this menu.
          if (menu.trigger?.isConnected) menu.trigger.focus({ preventScroll: true });
        };
      }, [menu, close]);
      if (menu === null) return null;

      const busy = state.pluginBusy;
      const update = state.update;
      const width = 236;
      // In the collapsed rail the trigger is 36px wide, so opening beside it
      // keeps the menu clear of the icon column.
      const anchorLeft = menu.rail ? menu.rect.right + 8 : menu.rect.left;
      const left = Math.max(8, Math.min(anchorLeft, window.innerWidth - width - 8));
      // Five 34px rows, their gaps, the divider, and the panel padding.
      const estimatedHeight = 208;
      const top = menu.rect.bottom + 6 + estimatedHeight <= window.innerHeight
        ? menu.rect.bottom + 6
        : Math.max(8, menu.rect.top - estimatedHeight - 6);
      const itemStyle = {
        display: 'flex', alignItems: 'center', gap: 8,
        width: '100%', border: 0, background: 'transparent', cursor: 'pointer',
        minHeight: 34, padding: '6px 8px',
        borderRadius: 'var(--dsw-radius-md, 12px)', textAlign: 'left',
        color: 'var(--dsw-alias-label-primary, #111111)',
        fontFamily: 'inherit', fontSize: 13, lineHeight: '18px',
      };
      const hover = (event) => {
        event.currentTarget.style.background = 'var(--dsw-alias-interactive-bg-hover, rgba(0,0,0,.06))';
      };
      const leave = (event) => {
        event.currentTarget.style.background = 'transparent';
      };
      const act = (action) => {
        close();
        void runPluginAction(action);
      };
      const item = (action, label) => h('button', {
        type: 'button',
        role: 'menuitem',
        disabled: busy !== null,
        onClick: () => act(action),
        onMouseEnter: busy === null ? hover : undefined,
        onMouseLeave: busy === null ? leave : undefined,
        onFocus: busy === null ? hover : undefined,
        onBlur: leave,
        style: busy === null ? itemStyle : { ...itemStyle, opacity: 0.55, cursor: 'default' },
      }, label);
      return h('div', {
        style: { position: 'fixed', inset: 0, zIndex: 2147483000, pointerEvents: 'auto' },
        onClick: close,
        onContextMenu: (event) => { event.preventDefault(); close(); },
      },
        h('div', {
          ref: menuRef,
          role: 'menu',
          'aria-label': t('pluginActions'),
          tabIndex: -1,
          onClick: (event) => event.stopPropagation(),
          onKeyDown: (event) => {
            const items = [...event.currentTarget.querySelectorAll('[role="menuitem"]:not([disabled])')];
            if (items.length === 0) return;
            const at = items.indexOf(document.activeElement);
            if (event.key === 'ArrowDown') {
              event.preventDefault();
              items[(at + 1) % items.length].focus();
            } else if (event.key === 'ArrowUp') {
              event.preventDefault();
              items[(at - 1 + items.length) % items.length].focus();
            } else if (event.key === 'Home') {
              event.preventDefault();
              items[0].focus();
            } else if (event.key === 'End') {
              event.preventDefault();
              items[items.length - 1].focus();
            } else if (event.key === 'Tab') {
              // A menu is not a Tab stop; close it and let the trigger take
              // focus back before the next Tab moves on.
              event.preventDefault();
              close();
            }
          },
          style: {
            position: 'absolute', top, left, width,
            padding: 6,
            background: 'var(--dsw-alias-bg-layer-1, #ffffff)',
            color: 'var(--dsw-alias-label-primary, #111111)',
            border: '.5px solid var(--dsw-alias-border-l3, rgba(0,0,0,.12))',
            borderRadius: 'var(--dsw-radius-lg, 16px)',
            boxShadow: 'var(--dsw-shadow-lv3, 0 12px 32px rgba(0,0,0,.24))',
            display: 'flex', flexDirection: 'column', gap: 2,
            fontFamily: 'inherit', fontSize: 13, outline: 'none',
          },
        },
          item('sync', t('pluginSyncNow')),
          item('status', t('pluginStatus')),
          item('verify', t('pluginVerify')),
          item('update', updateActionText(update, busy, t)),
          h('div', {
            style: {
              height: 1, margin: '3px 4px',
              background: 'var(--dsw-alias-border-l2, rgba(0,0,0,.1))',
            },
          }),
          item('copyDir', t('pluginCopyDir')),
        ),
      );
    }

    function PluginStatusDialog() {
      const state = useStore();
      const t = translate();
      const dialog = state.pluginDialog;
      const open = dialog !== null;
      const dialogRef = React.useRef(null);
      const closeRef = React.useRef(null);
      const close = React.useCallback(() => store.set({ pluginDialog: null, pluginError: null }), []);
      React.useEffect(() => {
        if (!open) return undefined;
        const previousFocus = document.activeElement;
        const previousOverflow = document.body.style.overflow;
        document.body.style.overflow = 'hidden';
        closeRef.current?.focus();
        const onKey = (event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            close();
            return;
          }
          if (event.key !== 'Tab') return;
          const panel = dialogRef.current;
          if (panel === null) return;
          const items = [...panel.querySelectorAll(
            'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
          )];
          if (items.length === 0) {
            event.preventDefault();
            return;
          }
          const first = items[0];
          const last = items[items.length - 1];
          if (event.shiftKey && (document.activeElement === first || document.activeElement === panel)) {
            event.preventDefault();
            last.focus();
          } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault();
            first.focus();
          }
        };
        document.addEventListener('keydown', onKey, true);
        return () => {
          document.removeEventListener('keydown', onKey, true);
          document.body.style.overflow = previousOverflow;
          if (previousFocus instanceof HTMLElement && previousFocus.isConnected) {
            previousFocus.focus({ preventScroll: true });
          }
        };
      }, [open, close]);
      if (dialog === null) return null;

      const busy = state.pluginBusy;
      let title = t('statusTitle');
      let badge = null;
      let body = null;

      if (dialog.kind === 'status') {
        const status = dialog.status;
        const enabled = status?.enabled !== false;
        const problem = typeof status?.lastError === 'string' && status.lastError !== '';
        const outbox = status?.outbox ?? {};
        const inbox = status?.inbox ?? {};
        const peers = Array.isArray(status?.peers) ? status.peers : [];
        const pending = Array.isArray(status?.pendingWorkspaces) ? status.pendingWorkspaces : [];
        const partials = Array.isArray(status?.partialSessions) ? status.partialSessions : [];
        const conflicts = Number.isFinite(status?.conflicts) ? status.conflicts : 0;
        const compatibility = status?.compatibility ?? null;
        const incompatible = Array.isArray(compatibility?.peers) ? compatibility.peers : [];
        const update = status?.update ?? null;
        const compatibilityIssue = compatibility !== null && compatibility.ok === false;
        const importError = typeof status?.lastImportError === 'string' && status.lastImportError !== '';
        // A clean last error does not mean nothing needs attention: unresolved
        // conflicts, incomplete sessions, unmapped workspaces, a version
        // mismatch, or a failed import do too.
        const attention = conflicts > 0 || partials.length > 0 || pending.length > 0
          || compatibilityIssue || importError;
        // A first run that has not completed yet is not a healthy state.
        const idle = status?.lastSyncAt == null && !problem && !attention;
        const secondary = 'var(--dsw-alias-label-secondary, #555555)';
        title = t('statusTitle');
        const badgeColor = !enabled || problem || attention
          ? 'var(--dsw-alias-state-warn-primary, #d97706)'
          : idle
            ? 'var(--dsw-alias-label-tertiary, #8a8a8a)'
            : 'var(--dsw-alias-state-success-primary, #16a34a)';
        badge = h('span', {
          style:
            { display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, color: 'var(--dsw-alias-label-primary, #111111)' },
        },
          h('span', {
            'aria-hidden': true,
            style: { width: 7, height: 7, borderRadius: '50%', flex: 'none', background: badgeColor },
          }),
          !enabled
            ? t('statusDisabled')
            : problem ? t('statusProblem') : attention ? t('statusAttention')
              : idle ? t('statusNever') : t('statusHealthy'));
        const stateNotice = !enabled
          ? h('div', { style: { fontSize: 12, lineHeight: '18px', color: secondary } }, t('statusDisabledNote'))
          : idle
            ? h('div', { style: { fontSize: 12, lineHeight: '18px', color: secondary } }, t('statusIdleNote'))
            : null;

        const issues = [];
        if (compatibilityIssue) {
          issues.push(h('div', { key: 'compatibility', style: { display: 'flex', flexDirection: 'column', gap: 3 } },
            h('div', { style: { fontWeight: 600 } }, t('statusCompatibilityPaused')),
            h('div', { style: { fontSize: 12, color: secondary } }, t('statusCompatLocal', {
              version: compatibility.localVersion ?? status?.pluginVersion ?? '?',
              protocol: compatibility.localProtocolVersion ?? status?.protocolVersion ?? '?',
            })),
            incompatible.map((peer, index) => h('div', {
              key: peer.id ?? index,
              style: { fontSize: 12, color: secondary },
            }, t('statusCompatibilityPeer', {
              name: peer.name ?? peer.id ?? '—',
              version: peer.pluginVersion ?? '?',
              protocol: peer.protocolVersion ?? '?',
              state: peer.status === 'newer'
                ? t('statusCompatNewer')
                : peer.status === 'older' ? t('statusCompatOlder') : t('statusCompatUnknown'),
            }))),
            h('div', { style: { fontSize: 12, color: secondary } }, t('statusCompatHint')),
          ));
        } else if (problem) {
          issues.push(h('div', { key: 'error', style: { display: 'flex', flexDirection: 'column', gap: 2 } },
            h('div', { style: { fontWeight: 600 } }, t('statusLastError')),
            h('div', { style: { overflowWrap: 'anywhere' } }, status.lastError),
          ));
        }
        if (importError) {
          issues.push(h('div', { key: 'import' }, t('statusIssueImportError', { error: status.lastImportError })));
        }
        if (partials.length > 0) {
          issues.push(h('div', { key: 'partials' }, t('statusIssuePartials', { count: partials.length })));
        }
        if (conflicts > 0) {
          issues.push(h('div', { key: 'conflicts' }, t('statusIssueConflicts', { count: conflicts })));
        }
        if (pending.length > 0) {
          const pendingChildren = pending.map((workspace, index) => h('div', {
            key: workspace.key ?? index,
            style: { fontSize: 12, color: secondary },
          }, `${workspace.title ?? workspace.key ?? ''} → ${workspace.remotePath ?? ''}`));
          if (status?.createMissingWorkspaces === false) {
            pendingChildren.push(h('div', {
              key: 'pending-manual', style: { fontSize: 12, color: secondary },
            }, t('statusPendingManual')));
          } else if (typeof status?.workspaceRoot === 'string' && status.workspaceRoot !== '') {
            pendingChildren.push(h('div', {
              key: 'pending-root', style: { fontSize: 12, color: secondary },
            }, t('statusPendingRoot', { root: status.workspaceRoot })));
          }
          issues.push(h('div', { key: 'pending', style: { display: 'flex', flexDirection: 'column', gap: 2 } },
            h('div', { style: { fontWeight: 600 } }, t('statusPending')),
            pendingChildren,
          ));
        }
        const attentionSection = issues.length === 0 ? null : h('section', {
          style: {
            display: 'flex', flexDirection: 'column', gap: 6,
            minWidth: 0, overflowWrap: 'anywhere',
            padding: '10px 12px',
            borderRadius: 'var(--dsw-radius-md, 12px)',
            border: '1px solid color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d97706) 35%, transparent)',
            background: 'color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d97706) 6%, var(--dsw-alias-bg-layer-1, #ffffff))',
          },
        },
          h('h3', {
            style: { margin: 0, fontSize: 12, fontWeight: 600, color: 'var(--dsw-alias-label-primary, #111111)' },
          }, t('statusAttention')),
          issues,
        );

        const stat = (label, value) => h('div', {
          style: {
            minWidth: 0, padding: '8px 10px',
            border: '1px solid var(--dsw-alias-border-l1, rgba(0,0,0,.08))',
            borderRadius: 'var(--dsw-radius-md, 12px)',
            background: 'var(--dsw-alias-card-fill, rgba(0,0,0,.03))',
          },
        },
          h('div', { style: { fontSize: 11, lineHeight: '16px', color: secondary } }, label),
          h('div', { style: { fontSize: 13, lineHeight: '19px', overflowWrap: 'anywhere' } }, value));
        const stats = h('div', {
          style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 8 },
        },
          stat(t('statusOutbox'), t('statusCounts', {
            sessions: outbox.sessions ?? 0,
            files: outbox.files ?? 0,
            bytes: formatBytes(outbox.bytes ?? 0),
          })),
          stat(t('statusInbox'), t('statusCounts', {
            sessions: inbox.sessions ?? 0,
            files: inbox.files ?? 0,
            bytes: formatBytes(inbox.bytes ?? 0),
          })),
          stat(t('statusPartials'), String(partials.length)),
          stat(t('statusConflicts'), String(conflicts)),
        );

        const peerRows = peers.length === 0
          ? h('div', { style: { fontSize: 12, color: secondary } }, t('statusNoPeers'))
          : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
            peers.map((peer, index) => h('div', {
              key: peer.id ?? index,
              style: {
                display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap',
                fontSize: 13, lineHeight: '20px',
              },
            },
              h('span', { style: { fontWeight: 500 } }, peer.name ?? peer.id ?? '—'),
              h('span', {
                style: {
                  fontSize: 11, lineHeight: '16px', color: secondary,
                  border: '1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.1))',
                  borderRadius: 6, padding: '0 5px',
                },
              }, typeof peer.pluginVersion === 'string' && peer.pluginVersion !== ''
                ? `v${peer.pluginVersion}`
                : t('statusPeerVersionUnknown')),
              h('span', {
                style: {
                  fontSize: 11, lineHeight: '16px', color: secondary,
                  border: '1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.1))',
                  borderRadius: 6, padding: '0 5px',
                },
              }, t('statusPeerProtocol', { protocol: peer.protocolVersion ?? '?' })),
              peer.protocolVersion !== status?.protocolVersion
                ? h('span', { style: { fontSize: 11, color: secondary } }, t('statusPeerIgnored'))
                : null,
              peer.dormant === true
                ? h('span', { style: { fontSize: 11, color: secondary } }, t('statusPeerDormant'))
                : null,
              peer.superseded === true
                ? h('span', { style: { fontSize: 11, color: secondary } }, t('statusPeerSuperseded'))
                : null,
              h('span', {
                style: { marginLeft: 'auto', fontSize: 12, color: secondary },
                title: typeof peer.lastSeenAt === 'string' && peer.lastSeenAt !== ''
                  ? formatTime(peer.lastSeenAt) : undefined,
              },
                t('statusPeerLastSeen', {
                  time: typeof peer.lastSeenAt === 'string' && peer.lastSeenAt !== ''
                    ? formatRelativeTime(peer.lastSeenAt) : t('statusUnknown'),
                })),
            )));

        const section = (label, content) => h('section', {
          style: { display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 },
        },
          h('h3', {
            style: { margin: 0, fontSize: 12, fontWeight: 600, color: secondary },
          }, label),
          content);

        const updateSection = section(t('statusUpdateSection'), h('div', {
          style: { display: 'flex', flexDirection: 'column', gap: 3, fontSize: 12, lineHeight: '18px' },
        },
          h('div', null, `${t('updateStatusVersion')} v${status?.pluginVersion ?? update?.currentVersion ?? '—'}`),
          h('div', { style: { color: secondary } }, t('updateStatusAutoLine', { summary: updateSummaryText(update, t) })),
        ));

        const foldersSection = section(t('statusFoldersSection'), h('div', {
          style: { display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12, lineHeight: '18px' },
        },
          h('div', null,
            h('div', { style: { color: secondary } }, t('statusSyncDir')),
            h('div', { style: { overflowWrap: 'anywhere' } },
              `${status?.syncDir ?? '—'}${status?.cloud === true ? t('statusCloudIcloud') : t('statusCloudLocal')}`),
            h('button', {
              type: 'button',
              disabled: busy !== null,
              onClick: () => { void runPluginAction('copyDir'); },
              style: {
                marginTop: 2, border: 0, padding: 0, background: 'transparent',
                color: 'var(--dsw-alias-link, #2563eb)',
                cursor: busy === null ? 'pointer' : 'default',
                fontFamily: 'inherit', fontSize: 12, opacity: busy === null ? 1 : 0.5,
              },
            }, t('statusCopyPath')),
          ),
          h('div', null,
            h('div', { style: { color: secondary } }, t('statusIncrementsDir')),
            h('div', { style: { overflowWrap: 'anywhere' } },
              `${status?.incrementsDir ?? '—'}${status?.incrementsCloud === true ? t('statusCloudIcloud') : t('statusIncrementsOther')}`),
          ),
        ));

        const meta = h('div', {
          style: {
            display: 'flex', flexWrap: 'wrap', gap: '2px 12px',
            fontSize: 12, lineHeight: '18px', color: secondary,
          },
        },
          h('span', null, t('statusDeviceLine', {
            name: status?.deviceName ?? '—',
            id: status?.deviceId ?? '—',
          })),
          h('span', null, t('statusLastSyncLine', { time: formatTime(status?.lastSyncAt) })),
          h('span', null, t('statusLocalCounts', {
            sessions: status?.localSessions ?? 0,
            workspaces: status?.localWorkspaces ?? 0,
          })),
        );

        body = h('div', {
          style: {
            display: 'flex', flexDirection: 'column', gap: 14,
            minWidth: 0, overflowWrap: 'anywhere',
          },
        },
          meta,
          stateNotice,
          attentionSection,
          stats,
          section(t('statusPeers'), peerRows),
          updateSection,
          foldersSection,
        );
      } else if (dialog.kind === 'verify') {
        const result = dialog.result;
        const reports = Array.isArray(result?.reports) ? result.reports : [];
        const comparable = reports.length > 0;
        title = t('verifyTitle');
        badge = h('span', {
          style: {
            fontSize: 12,
            color: !comparable
              ? 'var(--dsw-alias-label-tertiary, #8a8a8a)'
              : result?.ok === true
                ? 'var(--dsw-alias-state-success-primary, #16a34a)'
                : 'var(--dsw-alias-state-warn-primary, #d97706)',
          },
        }, !comparable ? t('verifyNone') : result?.ok === true ? t('verifyOk') : t('verifyMismatch'));
        body = !comparable
          ? h('div', { style: { fontSize: 13, color: 'var(--dsw-alias-label-secondary, #555555)' } },
            t('verifyNoPeers'))
          : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
            reports.map((report, index) => h('div', {
              key: report.peer ?? index,
              style: {
                padding: '8px 10px',
                borderRadius: 'var(--dsw-radius-md, 12px)',
                background: 'var(--dsw-alias-card-fill, rgba(0,0,0,.04))',
                fontSize: 13, lineHeight: '19px',
              },
            },
              h('div', null, t('verifyPeerLine', {
                peer: report.peer ?? '—',
                same: report.same ?? 0,
                different: report.different ?? 0,
                missing: report.missing ?? 0,
              })),
              Array.isArray(report.samples) && report.samples.length > 0
                ? h('div', {
                  style: {
                    marginTop: 4, fontSize: 12,
                    color: 'var(--dsw-alias-label-secondary, #555555)',
                  },
                }, report.samples.slice(0, 5).map((sample) => {
                  // Older Hosts return a preformatted Chinese string here.
                  if (typeof sample === 'string') return h('div', { key: sample }, sample);
                  const text = sample.kind === 'missing'
                    ? t('verifySampleMissing', { sessionId: sample.sessionId })
                    : t('verifySampleDifferent', {
                      sessionId: sample.sessionId,
                      local: sample.local,
                      peer: sample.peer,
                    });
                  return h('div', { key: `${sample.kind}:${sample.sessionId}` }, text);
                }))
                : null,
            )));
      } else {
        return null;
      }

      return h('div', {
        style: {
          position: 'fixed', inset: 0, zIndex: 2147483000,
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          background: 'var(--dsw-alias-bg-mask-1, rgba(0, 0, 0, 0.35))', padding: 16,
          pointerEvents: 'auto',
        },
        onClick: (event) => { if (event.target === event.currentTarget) close(); },
      },
        h('div', {
          ref: dialogRef,
          role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'session-sync-status-title',
          style: {
            width: 'min(560px, calc(100vw - 32px))',
            maxHeight: 'min(640px, calc(100vh - 64px))',
            background: 'var(--dsw-alias-bg-layer-1, #ffffff)',
            color: 'var(--dsw-alias-label-primary, #111111)',
            border: '.5px solid var(--dsw-alias-border-l3, rgba(0,0,0,.12))',
            borderRadius: 'var(--dsw-radius-lg, 16px)',
            boxShadow: 'var(--dsw-shadow-lv3, 0 12px 40px rgba(0,0,0,.28))',
            padding: 20, display: 'flex', flexDirection: 'column', gap: 10,
            fontFamily: 'inherit', fontSize: 13, lineHeight: '20px',
          },
        },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' } },
            h('div', { id: 'session-sync-status-title', style: { fontWeight: 600, fontSize: 15 } }, title),
            badge,
          ),
          h('div', { style: { overflow: 'auto', minHeight: 0, paddingRight: 4 } }, body),
          state.pluginError !== null && h('div', {
            role: 'alert',
            style: {
              fontSize: 12, lineHeight: '18px',
              color: 'var(--dsw-alias-state-error-primary, #dc2626)',
            },
          }, t('pluginActionFailed', { error: state.pluginError })),
          h('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 4 } },
            dialog.kind === 'status' && h('button', {
              type: 'button',
              disabled: busy !== null,
              onClick: () => { void runPluginAction('update'); },
              style: {
                border: 0,
                boxShadow: 'inset 0 0 0 .5px var(--dsw-alias-border-l3, rgba(0,0,0,.12))',
                borderRadius: 'var(--dsw-radius-sm, 8px)',
                padding: '7px 14px', cursor: busy === null ? 'pointer' : 'default',
                background: 'transparent', color: 'var(--dsw-alias-label-primary, #111111)',
                fontFamily: 'inherit', fontSize: 13, opacity: busy === null ? 1 : 0.5,
              },
            }, busy === 'update' ? t('updateBusy') : t('updateStatusCheckNow')),
            h('button', {
              type: 'button',
              disabled: busy !== null,
              onClick: () => { void runPluginAction(dialog.kind === 'verify' ? 'verify' : 'status'); },
              style: {
                border: 0,
                boxShadow: 'inset 0 0 0 .5px var(--dsw-alias-border-l3, rgba(0,0,0,.12))',
                borderRadius: 'var(--dsw-radius-sm, 8px)',
                padding: '7px 14px', cursor: busy === null ? 'pointer' : 'default',
                background: 'transparent', color: 'var(--dsw-alias-label-secondary, #555555)',
                fontFamily: 'inherit', fontSize: 13, opacity: busy === null ? 1 : 0.5,
              },
            }, busy !== null ? t('statusLoading') : t('statusRefresh')),
            h('button', {
              type: 'button',
              ref: closeRef,
              onClick: close,
              style: {
                border: 0,
                boxShadow: 'inset 0 0 0 .5px var(--dsw-alias-border-l3, rgba(0,0,0,.12))',
                borderRadius: 'var(--dsw-radius-sm, 8px)',
                padding: '7px 14px', cursor: 'pointer',
                background: 'transparent', color: 'var(--dsw-alias-label-primary, #111111)',
                fontFamily: 'inherit', fontSize: 13,
              },
            }, t('close')),
          ),
        ),
      );
    }

    function SyncDialog() {
      const state = useStore();
      const t = translate();
      const dialog = state.dialog;
      const closeRef = React.useRef(null);
      React.useEffect(() => {
        if (dialog === null) return undefined;
        closeRef.current?.focus();
        const onKey = (event) => { if (event.key === 'Escape') store.set({ dialog: null }); };
        document.addEventListener('keydown', onKey);
        return () => document.removeEventListener('keydown', onKey);
      }, [dialog]);
      if (dialog === null) return null;

      const item = state.partials.get(dialog.sessionId);
      const complete = item === undefined;
      const missing = item === undefined ? 0 : Math.max(0, item.expectedSeq - item.localSeq);
      const bodyText = t('body', { local: item?.localSeq ?? 0, missing });
      return h('div', {
        style: {
          position: 'fixed', inset: 0, zIndex: 2147483000,
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          background: 'rgba(0, 0, 0, 0.35)', padding: 16,
          pointerEvents: 'auto',
        },
        onClick: (event) => { if (event.target === event.currentTarget) store.set({ dialog: null }); },
      },
        h('div', {
          role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'session-sync-dialog-title',
          style: {
            width: 'min(440px, calc(100vw - 32px))',
            background: 'var(--dsw-alias-bg-layer-1, #ffffff)',
            color: 'var(--dsw-alias-label-primary, #111111)',
            border: '1px solid var(--dsw-alias-border-l1, rgba(0,0,0,.12))',
            borderRadius: 12, boxShadow: '0 12px 40px rgba(0,0,0,.28)',
            padding: 20, display: 'flex', flexDirection: 'column', gap: 12,
            fontFamily: 'inherit', fontSize: 13, lineHeight: '20px',
          },
        },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
            h('span', { style: { color: complete ? 'var(--dsw-alias-state-success-primary, #16a34a)' : 'var(--dsw-alias-state-warn-primary, #d97706)', display: 'inline-flex' } },
              h(WarningGlyph, { size: 18 })),
            h('div', { id: 'session-sync-dialog-title', style: { fontWeight: 600, fontSize: 15 } },
              complete ? t('done') : t('title')),
          ),
          !complete && h('div', { style: { color: 'var(--dsw-alias-label-secondary, #555555)' } }, bodyText),
          !complete && item?.source && h('div', { style: { color: 'var(--dsw-alias-label-secondary, #555555)', fontSize: 12 } },
            t('source', { source: item.source })),
          complete && h('div', { style: { color: 'var(--dsw-alias-label-secondary, #555555)' } }, t('done')),
          h('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 4 } },
            complete && h('button', {
              type: 'button',
              onClick: () => resumeDialog(),
              style: {
                border: 'none', borderRadius: 8, padding: '7px 14px', cursor: 'pointer',
                background: 'var(--dsw-alias-brand-primary, #2563eb)', color: '#ffffff',
                fontFamily: 'inherit', fontSize: 13,
              },
            }, t('open')),
            h('button', {
              type: 'button',
              ref: closeRef,
              onClick: () => store.set({ dialog: null }),
              style: {
                border: '1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.2))',
                borderRadius: 8, padding: '7px 14px', cursor: 'pointer',
                background: 'transparent', color: 'var(--dsw-alias-label-primary, #111111)',
                fontFamily: 'inherit', fontSize: 13,
              },
            }, t('close')),
            !complete && h('button', {
              type: 'button',
              onClick: () => { void refresh(); },
              style: {
                border: '1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.2))',
                borderRadius: 8, padding: '7px 14px', cursor: 'pointer',
                background: 'transparent', color: 'var(--dsw-alias-label-secondary, #555555)',
                fontFamily: 'inherit', fontSize: 13,
              },
            }, t('retry')),
          ),
        ),
      );
    }

    let refresh = async () => {};

    function applyUi(ctx) {
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'session-sync: dictionaries');
      const t = ctx.locale.bind(NS);
      translateFn = t;
      const hideStyle = document.createElement('style');
      hideStyle.setAttribute('data-session-sync', 'closing-hide');
      hideStyle.textContent = '[data-session-sync-hidden="closing"]{display:none!important}';
      document.head.appendChild(hideStyle);
      ctx.effect(() => () => {
        hideStyle.remove();
        for (const row of document.querySelectorAll('[' + HIDDEN_ATTRIBUTE + ']')) {
          row.removeAttribute(HIDDEN_ATTRIBUTE);
        }
      }, 'session-sync: closing hide');
      try {
        ctx.effect(() => {
          if (typeof ctx.locale.subscribe !== 'function') return () => {};
          return ctx.locale.subscribe(() => {
            store.set({ localeRevision: store.state.localeRevision + 1 });
          });
        }, 'session-sync: locale revision');
      } catch (error) {
        console.warn('[session-sync] could not follow locale changes', error);
      }

      syncEndpoint = endpointFromDocument();
      const controller = new AbortController();
      let timer = null;
      refresh = async () => {
        try {
          let endpoint = await discoverEndpoint();
          if (endpoint === null) {
            store.set({ error: 'no-token', ready: false });
            return;
          }
          const get = target => fetch(target.route, {
            method: 'GET',
            headers: { 'x-session-sync-token': target.token },
            cache: 'no-store',
            signal: controller.signal,
          });
          let response = await get(endpoint);
          if (response.status === 403) {
            endpoint = await discoverEndpoint(true);
            if (endpoint !== null) response = await get(endpoint);
          }
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          const data = await response.json();
          const partials = new Map();
          for (const item of data?.partials ?? []) {
            if (typeof item?.sessionId === 'string') partials.set(item.sessionId, item);
          }
          const workspaces = new Map();
          for (const item of data?.workspaces ?? []) {
            if (typeof item?.workspaceId === 'string') workspaces.set(item.workspaceId, item);
          }
          const branchGroups = new Map();
          for (const group of data?.branchGroups ?? []) {
            if (!Array.isArray(group?.sessionIds) || group.sessionIds.length < 2) continue;
            for (const sessionId of group.sessionIds) {
              if (typeof sessionId === 'string') {
                branchGroups.set(sessionId, { threadId: group.threadId, count: group.sessionIds.length });
              }
            }
          }
          const health = {
            enabled: data?.enabled !== false,
            lastError: typeof data?.lastError === 'string' ? data.lastError : null,
            lastSyncAt: typeof data?.lastSyncAt === 'string' ? data.lastSyncAt : null,
          };
          store.set({
            partials, workspaces, branchGroups, health, ready: true, error: null,
            update: data?.update ?? null,
          });
          scheduleDecorate();
        } catch (error) {
          if (!controller.signal.aborted) {
            store.set({ error: error?.message ?? String(error) });
          }
        }
      };
      void refresh();
      timer = setInterval(() => { void refresh(); }, 5000);
      const onVisible = () => { if (document.visibilityState === 'visible') void refresh(); };
      document.addEventListener('visibilitychange', onVisible);
      ctx.effect(() => () => {
        controller.abort();
        if (timer !== null) clearInterval(timer);
        document.removeEventListener('visibilitychange', onVisible);
      }, 'session-sync: status poll');

      // The workspace row has no slot for an icon, so follow its stable row
      // marker and keep the badge in sync with rows React reuses or replaces.
      const observer = new MutationObserver((mutations) => {
        for (const mutation of mutations) {
          if (mutation.type === 'attributes') {
            scheduleDecorate();
            return;
          }
          for (const node of mutation.addedNodes) {
            if (node.nodeType !== 1) continue;
            if (node.matches?.('[data-row-key^="workspace:"], [data-row-key^="session:"]')
              || node.querySelector?.('[data-row-key^="workspace:"], [data-row-key^="session:"]') !== null
              || node.closest?.('[data-row-key^="workspace:"], [data-row-key^="session:"]') !== null) {
              scheduleDecorate();
              return;
            }
          }
        }
      });
      const observeBody = () => {
        if (document.body === null) return;
        observer.observe(document.body, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ['data-row-key'],
        });
      };
      if (document.body !== null) observeBody();
      else document.addEventListener('DOMContentLoaded', observeBody, { once: true });
      ctx.effect(() => () => {
        observer.disconnect();
        document.removeEventListener('DOMContentLoaded', observeBody);
        if (decorateTimer !== null) {
          clearTimeout(decorateTimer);
          decorateTimer = null;
        }
        for (const row of document.querySelectorAll(`[${ROW_ATTRIBUTE}]`)) {
          row.removeAttribute(ROW_ATTRIBUTE);
          for (const badge of row.querySelectorAll(`[${BADGE_ATTRIBUTE}]`)) badge.remove();
          for (const note of document.querySelectorAll(`[${NOTE_ATTRIBUTE}]`)) note.remove();
          for (const text of row.querySelectorAll('[data-session-sync-layout]')) {
            text.removeAttribute('data-session-sync-layout');
            text.style.removeProperty('flex-direction');
            text.style.removeProperty('align-items');
            text.style.removeProperty('gap');
          }
        }
      }, 'session-sync: workspace badges');
      scheduleDecorate();

      // Block the shared navigation entry point (sidebar rows, search results, shortcuts).
      try {
        uiWorkspace = ctx.get('uiWorkspace');
      } catch {
        uiWorkspace = undefined;
      }
      if (uiWorkspace !== undefined && typeof uiWorkspace.openSession === 'function') {
        originalOpen = uiWorkspace.openSession;
        const patched = function patchedOpenSession(target) {
          const sessionId = targetSessionId(target);
          if (isPartial(sessionId)) {
            openDialog(sessionId, target, () => resultOpen(target));
            return undefined;
          }
          return originalOpen.call(this, target);
        };
        try {
          uiWorkspace.openSession = patched;
          ctx.effect(() => () => {
            if (uiWorkspace.openSession === patched) uiWorkspace.openSession = originalOpen;
          }, 'session-sync: openSession guard');
        } catch (error) {
          console.warn('[session-sync] could not wrap openSession', error);
        }
      }

      // Row clicks and Enter/Space are captured before React's delegated handler,
      // so a click on a partial row shows the dialog instead of navigating.
      const rowId = (element) => {
        const row = element?.closest?.('[data-row-key^="session:"]');
        return row?.getAttribute('data-row-key')?.slice('session:'.length);
      };
      const onClick = (event) => {
        if (event.target?.closest?.('button, a, input, textarea, select, [role="button"], [role="menu"]')) return;
        const sessionId = rowId(event.target);
        if (sessionId === undefined || !isPartial(sessionId)) return;
        event.preventDefault();
        event.stopPropagation();
        openDialog(sessionId, sessionId, () => resultOpen(sessionId));
      };
      const onKeyDown = (event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        if (event.target !== event.target?.closest?.('[data-row-key^="session:"]')) return;
        const sessionId = rowId(event.target);
        if (sessionId === undefined || !isPartial(sessionId)) return;
        event.preventDefault();
        event.stopPropagation();
        openDialog(sessionId, sessionId, () => resultOpen(sessionId));
      };
      document.addEventListener('click', onClick, true);
      document.addEventListener('keydown', onKeyDown, true);
      ctx.effect(() => () => {
        document.removeEventListener('click', onClick, true);
        document.removeEventListener('keydown', onKeyDown, true);
      }, 'session-sync: row click guard');

      // Workspace operations stay on the cloud icon menu; the host workspace
      // right-click menu is intentionally not extended. The contextMenus
      // service is still used for its shared toast notifications.
      const attachNotifyService = (menus) => {
        if (menus !== undefined && menus !== null) contextMenuService = menus;
      };
      if (typeof ctx.inject === 'function') {
        ctx.inject(['contextMenus'], (menusCtx) => {
          let menus;
          try {
            menus = menusCtx.get('contextMenus') ?? menusCtx.contextMenus;
          } catch {
            menus = undefined;
          }
          attachNotifyService(menus);
        });
      } else {
        let menus;
        try {
          menus = ctx.get('contextMenus') ?? ctx.contextMenus;
        } catch {
          menus = undefined;
        }
        attachNotifyService(menus);
      }

      ctx.slots.inject('sidebar.session.row.trailing', () => ctx.slots.register({
        name: 'sidebar.session.row.trailing', id: 'session-sync-partial', order: 30,
      }, TrailingBadge));
      ctx.slots.inject('sidebar.session.row.hover', () => ctx.slots.register({
        name: 'sidebar.session.row.hover', id: 'session-sync-partial', order: 30,
      }, HoverBadge));
      ctx.slots.inject('shell.overlay', () => ctx.slots.register({
        name: 'shell.overlay', id: 'session-sync-workspace-menu', order: 90,
      }, WorkspaceSyncMenu));
      ctx.slots.inject('shell.overlay', () => ctx.slots.register({
        name: 'shell.overlay', id: 'session-sync-dialog', order: 100,
      }, SyncDialog));
      ctx.slots.inject('shell.overlay', () => ctx.slots.register({
        name: 'shell.overlay', id: 'session-sync-plugin-menu', order: 95,
      }, PluginActionMenu));
      ctx.slots.inject('shell.overlay', () => ctx.slots.register({
        name: 'shell.overlay', id: 'session-sync-plugin-status', order: 96,
      }, PluginStatusDialog));
      ctx.slots.inject('sidebar.session.action', () => ctx.slots.register({
        name: 'sidebar.session.action', id: 'session-sync-dock', order: 20,
      }, SessionSyncDock));
      // The Plugins page declares its detail-page action slot while it is
      // mounted; inject waits for that declaration instead of requiring the
      // plugin-manager client module in `dsh.client.inject`.
      ctx.slots.inject('plugins.detail.actions', () => ctx.slots.register({
        name: 'plugins.detail.actions', id: 'session-sync-actions', order: 40,
      }, PluginActions));
    }

    return {
      inject: ['slots', 'locale', 'uiWorkspace'],
      apply(ctx) {
        applyUi(ctx);
      },
    };
  },
});
