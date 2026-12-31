'use client';
import { DiagnosticsExport } from './DiagnosticsExport';
import { AppUpdate, UpdateNotice, SidebarVersion } from './AppUpdate';
import { useAppUpdate } from '@/hooks/useAppUpdate';
import { isUpdateFrozen } from '@/lib/update-readiness';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { ArrowLeft, Film, FolderHeart, Image as ImageIcon, Settings, Sparkles, Scissors } from 'lucide-react';
import { ConnectionForm } from './ConnectionForm';
import { DefaultSettings } from './DefaultSettings';
import { WorkbenchSettings } from './WorkbenchSettings';
import { defaultModel, acceptModelSnapshot, videoRule, videoDefaults } from '@/lib/workbench-model-catalog';
import { TaskExecutionSettings } from './TaskExecutionSettings';
import { RecentVideoTaskSettings } from './RecentVideoTaskSettings';
import { EditorStartupSettings } from './EditorStartupSettings';
import { maxVideoReferenceAssets } from '@/lib/reference-policy';
import { DraftEditor, TOAPIS_VIDEO_MODES, VIDEO_MODES, type SubmitBlocker } from './DraftEditor';
import { WorkbenchAllTasks } from './WorkbenchAllTasks';
import { MediaTaskCard } from './MediaTaskCard';
import { GroupRecoveryBanner } from './GroupRecoveryBanner';
import { GroupMoveDialog } from './GroupMoveDialog';
import { GroupManager, GroupPicker } from './WorkbenchGroups';
import { useWorkbenchGroups } from '@/hooks/useWorkbenchGroups';
import { WorkbenchLibrary } from './WorkbenchLibrary';
import { WorkbenchEditor } from './WorkbenchEditor';
import { TaskDetails, TaskPreview, WorkbenchDialog } from './WorkbenchResults';
import { useWorkbenchDrafts } from '@/hooks/useWorkbenchDrafts';
import { useWorkbenchTasks } from '@/hooks/useWorkbenchTasks';
import { useRejectedModelRefresh } from '@/hooks/useRejectedModelRefresh';
import { draftSourceMismatch, reusableDraft, taskExecutionActive } from '@/lib/workbench-generation';
import type { AssetSummary } from '@/lib/workbench-task-client';
import {
  type ConnectionCheck,
  ConnectionModels,
  ConnectionSummary,
  PurposeDefaults,
  type ToapisAccountSnapshot,
  checkConnection,
  currentLocalDateKey,
  derivePurposeDefaults,
  getConnectionModels,
  getConnectionWorkspace,
  getToapisAccount,
  isPurposeSlotUsable,
} from '@/lib/connection-client';
import {
  ALL_DRAFT_MODES,
  connectionBanner,
  DEFAULT_GROUP_ID,
  Draft,
  DraftMode,
  getHistoryTask,
  getRecentVideoTaskLimit,
  getSetting,
  HistoryTask,
  localErrorMessage,
  localRead,
  OnboardingPreferences,
  putSetting,
  PRODUCT_FEATURES,
  Setting,
  SubmissionIntent,
  WorkbenchPage,
  WORKBENCH_PAGES,
  WorkspacePreferences,
} from '@/lib/workbench-client';

const PAGE_LABELS: Record<WorkbenchPage, string> = { image: '图片生成', video: '视频生成', editor: '视频剪辑', library: '作品库', settings: '设置' };
const PAGE_ICONS = { image: ImageIcon, video: Film, editor: Scissors, library: FolderHeart, settings: Settings };

export function WorkbenchShell() {
  const drafts = useWorkbenchDrafts();
  const loadDrafts = drafts.load, switchDraftGroup = drafts.switchGroup, ensureDraftMode = drafts.ensureMode;
  const groupState = useWorkbenchGroups();
  const [allTasks, setAllTasks] = useState(false), [regrouping,setRegrouping] = useState<HistoryTask | null>(null);
  const [managingGroups, setManagingGroups] = useState(false), [modeSwitching, setModeSwitching] = useState(false);
  const modeLock = useRef(false), importsInFlight = useRef(new Set<string>());
  const [draftImportBusy,setDraftImportBusy] = useState(false);
  const [ready, setReady] = useState(false), [bootError, setBootError] = useState('');
  const [page, setPage] = useState<WorkbenchPage>('image');
  const [locateUpdate, setLocateUpdate] = useState(false);
  const updatePanel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (page !== 'settings' || !locateUpdate) return;
    requestAnimationFrame(() => { updatePanel.current?.scrollIntoView?.({ block: 'start' }); updatePanel.current?.focus({ preventScroll: true }); });
    updatePanel.current?.focus({ preventScroll: true });
    setLocateUpdate(false);
  }, [page, locateUpdate]);
  const [mode, setMode] = useState<DraftMode>('image.text');
  const [videoMode, setVideoMode] = useState<DraftMode>('video.text');
  const [connections, setConnections] = useState<ConnectionSummary[]>([]);
  const [purposeDefaults, setPurposeDefaults] = useState<PurposeDefaults>(() => derivePurposeDefaults(null));
  const [modelsByConnection, setModelsByConnection] = useState<Record<string, ConnectionModels | null>>({});
  const [toapisAccountByConnection, setToapisAccountByConnection] = useState<Record<string, ToapisAccountSnapshot | null>>({});
  const [toapisAccountLoadingByConnection, setToapisAccountLoadingByConnection] = useState<Record<string, boolean>>({});
  const connectionsRef = useRef<ConnectionSummary[]>([]);
  const toapisAccountByConnectionRef = useRef<Record<string, ToapisAccountSnapshot | null>>({});
  useEffect(() => { connectionsRef.current = connections; }, [connections]);
  useEffect(() => { toapisAccountByConnectionRef.current = toapisAccountByConnection; }, [toapisAccountByConnection]);

  const loadToapisAccountFor = useCallback((conn: ConnectionSummary, refresh = false) => {
    if (conn.provider !== 'toapis' || !conn.hasCredential || conn.credentialState !== 'ready') return;
    setToapisAccountLoadingByConnection(prev => ({ ...prev, [conn.connectionId]: true }));
    void getToapisAccount(conn.connectionId, refresh)
      .then(snapshot => {
        if (snapshot.stale) return;
        const current = connectionsRef.current.find(c => c.connectionId === conn.connectionId);
        if (!current || current.connectionVersionId !== conn.connectionVersionId || snapshot.connectionVersionId !== current.connectionVersionId) {
          return;
        }
        setToapisAccountByConnection(prev => ({ ...prev, [conn.connectionId]: snapshot }));
      })
      .catch(() => {})
      .finally(() => {
        setToapisAccountLoadingByConnection(prev => ({ ...prev, [conn.connectionId]: false }));
      });
  }, []);

  const acceptModelsFor = useCallback((connectionId: string | undefined, value: ConnectionModels) => {
    setModelsByConnection(previous => {
      const target = (connectionId ? connectionsRef.current.find(c => c.connectionId === connectionId) : null) ||
        connectionsRef.current.find(c => c.connectionVersionId === value.connectionVersionId) ||
        connectionsRef.current[0] || null;
      if (!target) return previous;
      const accepted = acceptModelSnapshot(target, previous[target.connectionId] ?? null, value);
      if (accepted === previous[target.connectionId]) return previous;
      return { ...previous, [target.connectionId]: accepted };
    });
  }, []);

  const imageConnection = purposeDefaults.image.connectionId
    ? connections.find(c => c.connectionId === purposeDefaults.image.connectionId) || null
    : null;
  const videoConnection = purposeDefaults.video.connectionId
    ? connections.find(c => c.connectionId === purposeDefaults.video.connectionId) || null
    : null;
  const primaryConnection = imageConnection || videoConnection || connections[0] || null;
  const activeConnection = page === 'image' ? imageConnection : page === 'video' ? videoConnection : primaryConnection;
  const activeModels = activeConnection ? (modelsByConnection[activeConnection.connectionId] ?? null) : null;
  const activePreferredModel = page === 'image' ? purposeDefaults.image.model : page === 'video' ? purposeDefaults.video.model : null;
  const acceptActiveModels = useCallback((value: ConnectionModels) => {
    acceptModelsFor(activeConnection?.connectionId, value);
  }, [acceptModelsFor, activeConnection?.connectionId]);

  const [onboarding, setOnboarding] = useState<'connection' | 'defaults' | null>(null);
  const online = useSyncExternalStore(useCallback(listener => { window.addEventListener('online',listener); window.addEventListener('offline',listener); return () => {window.removeEventListener('online',listener);window.removeEventListener('offline',listener);}; },[]),()=>navigator.onLine,()=>true);
  const [notice, setNotice] = useState('');
  const [onboardingRevision, setOnboardingRevision] = useState(0);
  const [recentVideoTaskLimit, setRecentVideoTaskLimit] = useState(6);
  const tasks = useWorkbenchTasks(ready && !onboarding && page !== 'editor', page === 'image' ? 'image' : 'video', activeConnection, activeModels, acceptActiveModels, recentVideoTaskLimit, drafts.groupId, activePreferredModel);
  const [details,setDetails] = useState<HistoryTask | null>(null), [libraryRevision,setLibraryRevision] = useState(0), [picking,setPicking] = useState(false);
  const [transfer,setTransfer] = useState<{mode:DraftMode;patch:Partial<Draft>;description:string;targetConnection:ConnectionSummary|null} | null>(null);
  const [discardingIntent,setDiscardingIntent] = useState<SubmissionIntent | null>(null);
  const workspace = useRef<Setting<WorkspacePreferences> | null>(null);
  const wizard = useRef<Setting<OnboardingPreferences> | null>(null);
  const settingsQueue = useRef(Promise.resolve());
  const settingsSaveFailed = useRef(false);
  const updates = useAppUpdate(async () => { await drafts.flush(); await settingsQueue.current; if (settingsSaveFailed.current) throw Error('UPDATE_SAVE_FAILED'); }, ready);
  const returnPage = useRef<WorkbenchPage>('image');
  const booting = useRef(false);
  useRejectedModelRefresh(activeConnection, tasks.history?.items, acceptActiveModels);
  const groupCountsKey = tasks.history?.items.map(task => [task.localTaskId,task.revision,task.status,task.outputAssets?.length].join(':')).join(',');
  useEffect(() => { if (groupCountsKey) void groupState.refresh(); }, [groupCountsKey, groupState.refresh]);

  const isToapisVideo = videoConnection?.provider === 'toapis';
  const visibleVideoModes = isToapisVideo ? TOAPIS_VIDEO_MODES : VIDEO_MODES;
  const effectiveMode: DraftMode = page === 'video' && !visibleVideoModes.some(item => item.mode === mode)
    ? visibleVideoModes[0].mode
    : mode;

  useEffect(() => {
    if (!ready || !isToapisVideo) return;
    void ensureDraftMode('video.first_last_frame');
    void ensureDraftMode('video.multi_reference');
  }, [ready, isToapisVideo, ensureDraftMode]);

  const updateConnectionHealth = useCallback((updated: ConnectionSummary, expected?: ConnectionSummary) => {
    const current = connectionsRef.current.find(c => c.connectionId === updated.connectionId);
    if (!current) return;
    const refConn = expected || current;
    // Reject late check responses whose connection version or transport route no longer matches current state.
    if (
      current.connectionVersionId !== refConn.connectionVersionId ||
      updated.connectionVersionId !== current.connectionVersionId ||
      (current.routeRevision != null && (updated.routeRevision !== current.routeRevision || updated.route !== current.route))
    ) {
      return;
    }
    const nextList = connectionsRef.current.map(c => c.connectionId === updated.connectionId ? updated : c);
    connectionsRef.current = nextList;
    setConnections(nextList);
  }, []);

  const hydrateConnectionModels = useCallback(async (targets: ConnectionSummary[], reason: 'startup' | 'connection_changed' = 'startup') => {
    const unique = [...new Map(targets.map(c => [c.connectionId, c])).values()];
    await Promise.all(unique.map(async conn => {
      try {
        const cached = await getConnectionModels(conn.connectionId);
        acceptModelsFor(conn.connectionId, cached);
        if (conn.hasCredential) {
          void checkConnection(conn, reason === 'startup', reason).then((value: ConnectionCheck) => {
            if (value.stale) return;
            if (value.connection) updateConnectionHealth(value.connection, conn);
            if (value.models) acceptModelsFor(conn.connectionId, value as ConnectionModels);
          }).catch(() => {});
          if (conn.provider === 'toapis' && conn.credentialState === 'ready') {
            loadToapisAccountFor(conn, false);
          }
        }
      } catch { /* Non-fatal during hydration */ }
    }));
  }, [acceptModelsFor, updateConnectionHealth, loadToapisAccountFor]);

  const load = useCallback(async () => {
    if (booting.current) return; booting.current = true; setBootError('');
    try {
      const [connWorkspace, preferences, progress] = await Promise.all([getConnectionWorkspace(), getSetting<WorkspacePreferences>('workspace'), getSetting<OnboardingPreferences>('onboarding'), loadDrafts()]);
      let effectivePreferences = preferences;
      if (preferences.value?.activeGroupId) {
        try { await switchDraftGroup(preferences.value.activeGroupId); }
        catch (error) {
          if (!(error instanceof Error) || !['GROUP_NOT_FOUND','GROUP_DELETED'].includes(error.message)) throw error;
          effectivePreferences = await putSetting('workspace', { ...preferences.value, activeGroupId: DEFAULT_GROUP_ID }, preferences.revision);
          setNotice('原剧本分组已不存在，已恢复未分组；其他草稿与任务保留。');
        }
      }
      workspace.current = effectivePreferences;
      setRecentVideoTaskLimit(getRecentVideoTaskLimit(preferences.value?.recentVideoTaskLimit));
      wizard.current = progress;
      setOnboardingRevision(progress.revision);
      connectionsRef.current = connWorkspace.connections;
      setConnections(connWorkspace.connections);
      setPurposeDefaults(connWorkspace.purposeDefaults);

      if (connWorkspace.connections.length) {
        await hydrateConnectionModels(connWorkspace.connections, 'startup');
      } else {
        setModelsByConnection({});
      }

      const restored = preferences.value?.activeMode;
      const activeMode = restored && ALL_DRAFT_MODES.includes(restored) ? restored : 'image.text';
      if (activeMode === 'video.first_last_frame' || activeMode === 'video.multi_reference') {
        await ensureDraftMode(activeMode);
      }
      returnPage.current = preferences.value?.returnPage || (activeMode === 'image.text' ? 'image' : 'video');
      setMode(activeMode); if (activeMode !== 'image.text') setVideoMode(activeMode);
      const restoredPage = preferences.value?.activePage;
      setPage(restoredPage && WORKBENCH_PAGES.includes(restoredPage) ? restoredPage : activeMode === 'image.text' ? 'image' : 'video');
      const hasAnySaved = connWorkspace.connections.length > 0;
      setOnboarding(restoredPage === 'editor' || progress.value?.dismissed ? null : progress.value?.step === 'defaults' && hasAnySaved ? 'defaults' : !hasAnySaved || progress.value?.step === 'connection' ? 'connection' : null);
      setReady(true);
    } catch (e) { setBootError(localErrorMessage(e)); }
    finally { booting.current = false; }
  }, [loadDrafts, switchDraftGroup, ensureDraftMode, hydrateConnectionModels]);

  useEffect(() => {
    document.getElementById('app-boot-loader')?.remove(); document.documentElement.setAttribute('data-theme', 'dark');
    void Promise.resolve().then(load);
  }, [load]);

  function queueWorkspace(operation: () => Promise<Setting<WorkspacePreferences>>) {
    const request = settingsQueue.current.catch(() => {}).then(async () => {
      const current = await operation();
      workspace.current = current; setRecentVideoTaskLimit(getRecentVideoTaskLimit(current.value?.recentVideoTaskLimit));
      settingsSaveFailed.current = false;
      return current;
    });
    settingsQueue.current = request.then(() => {}, e => { settingsSaveFailed.current = true; setNotice(localErrorMessage(e)); });
    return request;
  }
  function saveWorkspace(patch: WorkspacePreferences) {
    return queueWorkspace(() => { const previous = workspace.current!; return putSetting('workspace', { ...previous.value, ...patch }, previous.revision); });
  }
  function remember(patch: WorkspacePreferences) {
    if (isUpdateFrozen()) return;
    void saveWorkspace(patch).catch(() => {});
  }
  async function saveRecentVideoLimit(limit: number) {
    const saved = await saveWorkspace({ recentVideoTaskLimit: limit });
    if (saved.value?.recentVideoTaskLimit !== limit) throw Error('INVALID_SETTING_VALUE');
  }
  async function reloadRecentVideoLimit() {
    const saved = await queueWorkspace(() => getSetting<WorkspacePreferences>('workspace'));
    return getRecentVideoTaskLimit(saved.value?.recentVideoTaskLimit);
  }
  async function progress(value: OnboardingPreferences) {
    const previous = wizard.current!;
    wizard.current = await putSetting('onboarding', value, previous.revision); setOnboardingRevision(wizard.current.revision);
  }
  async function navigate(target: WorkbenchPage): Promise<boolean> {
    if (isUpdateFrozen() || modeLock.current) return false;
    const editorTransition = target === 'editor' || page === 'editor';
    if (editorTransition) {
      if (modeLock.current || importsInFlight.current.size || drafts.switching) return false;
      modeLock.current = true; setModeSwitching(true);
      try {
        await drafts.flush();
        if (isUpdateFrozen()) return false;
      } catch (error) {
        setNotice('草稿未能保存，已保留当前页面与输入。' + localErrorMessage(error)); return false;
      } finally { modeLock.current = false; setModeSwitching(false); }
    }
    window.scrollTo(0, 0);
    if (target === 'settings' && page !== 'settings') returnPage.current = page;
    setNotice(''); setPage(target);
    if (target === 'settings' || target === 'video') {
      const todayKey = currentLocalDateKey();
      for (const conn of connectionsRef.current) {
        if (conn.provider !== 'toapis' || !conn.hasCredential || conn.credentialState !== 'ready') continue;
        const cached = toapisAccountByConnectionRef.current[conn.connectionId];
        if (!cached) continue;
        const cachedDateKey = cached.usageDateKey || cached.usageToday?.start?.slice(0, 10) || null;
        if (cached.usageRolledOver || (cachedDateKey && cachedDateKey !== todayKey)) {
          loadToapisAccountFor(conn, false);
        }
      }
    }
    if (target === 'image') { setMode('image.text'); remember({ activePage: target, activeMode: 'image.text' }); }
    else if (target === 'video') {
      const allowed = visibleVideoModes.map(item => item.mode);
      const nextMode = allowed.includes(videoMode) ? videoMode : allowed[0];
      if (nextMode === 'video.first_last_frame' || nextMode === 'video.multi_reference') {
        await ensureDraftMode(nextMode);
      }
      setMode(nextMode); setVideoMode(nextMode);
      remember({ activePage: target, activeMode: nextMode });
    }
    else remember({ activePage: target, ...(target === 'settings' ? {returnPage: returnPage.current as 'image' | 'video' | 'editor' | 'library'} : {}) });
    return true;
  }
  async function openLocalEditor() {
    if (await navigate('editor')) setOnboarding(null);
  }
  function openUpdates() { if (isUpdateFrozen()) return; setLocateUpdate(true); navigate('settings'); }
  async function changeMode(next: DraftMode) {
    if (modeLock.current || importsInFlight.current.size || drafts.switching) return;
    modeLock.current = true; setModeSwitching(true);
    try {
      await drafts.flush();
      if (next === 'video.first_last_frame' || next === 'video.multi_reference') {
        await ensureDraftMode(next);
      }
      setMode(next); setVideoMode(next); remember({ activeMode: next, activePage: 'video' });
    } catch (error) { setNotice('草稿未能保存，已保留当前模式与输入。' + localErrorMessage(error)); }
    finally { modeLock.current = false; setModeSwitching(false); }
  }
  async function changeGroup(next: string) { if (modeLock.current || importsInFlight.current.size) return; try { if (await drafts.switchGroup(next)) remember({activeGroupId:next}); } catch (error) { setNotice('切换剧本失败，已保留当前剧本与草稿。' + localErrorMessage(error)); } }
  function saveConnectionSummary(saved: ConnectionSummary) {
    const updatedList = connectionsRef.current.some(c => c.connectionId === saved.connectionId)
      ? connectionsRef.current.map(c => c.connectionId === saved.connectionId ? saved : c)
      : [...connectionsRef.current, saved];
    connectionsRef.current = updatedList;
    setConnections(updatedList);
    setModelsByConnection(previous => ({ ...previous, [saved.connectionId]: null }));
    setToapisAccountByConnection(previous => ({ ...previous, [saved.connectionId]: null }));
    void getConnectionWorkspace().then(ws => {
      const current = connectionsRef.current.find(c => c.connectionId === saved.connectionId);
      const fetched = ws.connections.find(c => c.connectionId === saved.connectionId);
      if (
        !current ||
        current.connectionVersionId !== saved.connectionVersionId ||
        (current.routeRevision != null && current.routeRevision !== saved.routeRevision)
      ) {
        return;
      }
      if (
        fetched &&
        (fetched.connectionVersionId !== saved.connectionVersionId ||
          (saved.routeRevision != null && fetched.routeRevision !== saved.routeRevision))
      ) {
        return;
      }
      setPurposeDefaults(prev => (ws.purposeDefaults.revision >= prev.revision ? ws.purposeDefaults : prev));
    }).catch(() => {});
    void getConnectionModels(saved.connectionId).then(value => acceptModelsFor(saved.connectionId, value)).catch(e => setNotice(localErrorMessage(e)));
    if (saved.hasCredential) {
      void checkConnection(saved, false, 'connection_changed').then((value: ConnectionCheck) => {
        if (value.stale) return;
        if (value.connection) updateConnectionHealth(value.connection, saved);
        if (value.models) acceptModelsFor(saved.connectionId, value as ConnectionModels);
      }).catch(() => {});
      if (saved.provider === 'toapis' && saved.credentialState === 'ready') {
        loadToapisAccountFor(saved, false);
      }
    }
  }
  function handlePurposeDefaultsSaved(nextDefaults: PurposeDefaults, nextConnections: ConnectionSummary[]) {
    const affectedIds = new Set<string>(
      [
        purposeDefaults.image.connectionId,
        purposeDefaults.video.connectionId,
        nextDefaults.image.connectionId,
        nextDefaults.video.connectionId,
      ].filter((id): id is string => Boolean(id)),
    );
    connectionsRef.current = nextConnections;
    setConnections(nextConnections);
    setPurposeDefaults(nextDefaults);
    const needed = [...affectedIds]
      .map(cid => nextConnections.find(c => c.connectionId === cid))
      .filter((c): c is ConnectionSummary => Boolean(c));
    void hydrateConnectionModels(needed, 'connection_changed');
  }
  function handleConnectionRemoved(removedId: string, nextDefaults: PurposeDefaults, nextConnections: ConnectionSummary[]) {
    connectionsRef.current = nextConnections;
    setConnections(nextConnections);
    setPurposeDefaults(nextDefaults);
    setModelsByConnection(previous => {
      const next = { ...previous };
      delete next[removedId];
      return next;
    });
    setToapisAccountByConnection(previous => {
      const next = { ...previous };
      delete next[removedId];
      return next;
    });
  }
  async function finish(image: string | null, video: string | null) {
    if (!primaryConnection) return;
    const result = await window.novaDesktop?.completeWorkbenchSetup({ connectionId: primaryConnection.connectionId, expectedVersionId: primaryConnection.connectionVersionId, defaultImageModel: image, defaultVideoModel: video, ...(onboarding ? { expectedOnboardingRevision: wizard.current!.revision } : {}) });
    if (!result?.ok || !result.connection) throw Error(result?.code);
    saveConnectionSummary(result.connection);
    const resultWithDefaults = result as { purposeDefaults?: PurposeDefaults };
    if (resultWithDefaults.purposeDefaults) setPurposeDefaults(resultWithDefaults.purposeDefaults);
    acceptModelsFor(result.connection.connectionId, await getConnectionModels(result.connection.connectionId));
    if (result.onboarding) { wizard.current = result.onboarding; setOnboardingRevision(result.onboarding.revision); }
    void groupState.refresh();
    if (onboarding) { setOnboarding(null); navigate('image'); } else setNotice('默认项已保存。已有草稿和任务未被修改。');
  }
  async function beforeDeleteGroup(groupId: string) {
    if(modeLock.current || importsInFlight.current.size || drafts.switching)throw Error('DRAFT_SWITCH_BUSY');
    const selected = drafts.groupId === groupId;
    if(selected && !await drafts.switchGroup(DEFAULT_GROUP_ID))throw Error('DRAFT_SWITCH_BUSY');
    if(selected || workspace.current?.value?.activeGroupId === groupId)await saveWorkspace({activeGroupId:DEFAULT_GROUP_ID});
  }
  function groupChanged(){void groupState.refresh();void tasks.refresh();setLibraryRevision(value=>value+1);}
  const connectionDescription = connectionBanner(activeConnection, online);
  async function transferToVideo(assets: AssetSummary[]) {
    try {
      const checked = await Promise.all(assets.map(async asset => (await localRead<{asset:AssetSummary}>('/api/nova/assets/'+asset.assetId)).asset));
      const activeVideoModels = videoConnection ? (modelsByConnection[videoConnection.connectionId] ?? null) : null;
      const activeVideoModel = defaultModel(videoConnection, activeVideoModels, 'video', purposeDefaults.video.model);
      const transferMode = isToapisVideo ? 'video.multi_reference' : 'video.dual_reference';
      const activeVideoRule = videoConnection && activeVideoModel ? videoRule(activeVideoModel, videoConnection, activeVideoModels) : null;
      const limit = maxVideoReferenceAssets(videoConnection?.provider, activeVideoRule, transferMode);
      if (checked.length < 1 || checked.length > limit || checked.some(asset => asset.availability !== 'available' || !['image/png','image/jpeg'].includes(asset.mimeType))) throw Error('ASSET_MISSING');
      const destination: DraftMode = checked.length >= 2 ? (isToapisVideo ? 'video.multi_reference' : 'video.dual_reference') : 'video.single_reference';
      const targetName = videoConnection ? `${videoConnection.displayName}（${videoConnection.provider === 'toapis' ? 'ToAPIs' : videoConnection.provider === 'opensosen' ? 'OpenSosen' : '自定义兼容'}）` : '尚未配置的视频服务';
      const uploadNote = videoConnection?.provider === 'toapis' ? ' 点击生成后原图将上传至 ToAPIs 生成第三方公网链接。' : '';
      setTransfer({
        mode: destination,
        patch: { inputAssets: checked },
        targetConnection: videoConnection,
        description: `按所选顺序将 ${checked.length} 张图片带入${destination === 'video.single_reference' ? '单图/首帧视频' : '图片参考视频'}草稿（目标服务：${targetName}）。${uploadNote}`,
      });
    } catch (error) { setNotice(localErrorMessage(error)); }
  }
  async function transferToImage(asset: AssetSummary) {
    try {
      const checked = (await localRead<{asset:AssetSummary}>('/api/nova/assets/'+asset.assetId)).asset;
      if (checked.kind !== 'image' || checked.availability !== 'available' || !['image/png','image/jpeg'].includes(checked.mimeType)) throw Error('ASSET_MISSING');
      const targetName = imageConnection ? `${imageConnection.displayName}（${imageConnection.provider === 'opensosen' ? 'OpenSosen' : imageConnection.provider}）` : '尚未配置的图片服务';
      setTransfer({
        mode: 'image.text',
        patch: { inputAssets: [checked] },
        targetConnection: imageConnection,
        description: `把此原始图片带入图片草稿作为编辑参考（目标服务：${targetName}），请填写或核对修改描述。`,
      });
    } catch (error) { setNotice(localErrorMessage(error)); }
  }
  async function reuse(task: HistoryTask) {
    try {
      const fresh = await getHistoryTask(task.localTaskId);
      const isImg = fresh.mode.startsWith('image') || fresh.mode.includes('to-image');
      const destination: DraftMode | null = isImg
        ? 'image.text'
        : fresh.mode === 'video.multi_reference'
          ? (isToapisVideo ? 'video.multi_reference' : 'video.dual_reference')
          : fresh.mode === 'video.first_last_frame'
            ? (isToapisVideo ? 'video.first_last_frame' : null)
            : ALL_DRAFT_MODES.includes(fresh.mode as DraftMode)
              ? fresh.mode as DraftMode
              : null;
      if (!destination) { setNotice('此旧记录的模式无法直接复用，请复制提示词后选择当前模式。'); return; }
      const targetConn = isImg ? imageConnection : videoConnection;
      const differentProvider = Boolean(targetConn && fresh.connectionVersionId && fresh.connectionVersionId !== targetConn.connectionVersionId);
      const targetName = targetConn ? `${targetConn.displayName}（${targetConn.provider === 'toapis' ? 'ToAPIs' : targetConn.provider === 'opensosen' ? 'OpenSosen' : '自定义兼容'}）` : '当前未配置服务';
      setTransfer({
        mode: destination,
        patch: reusableDraft(fresh),
        targetConnection: targetConn,
        description: `将作品当前名称、原始型号、提示词、参数和有序参考图复制到草稿（目标服务：${targetName}）。${differentProvider ? '注意：原任务来自其他连接版本或供应商，请核对型号、参数与素材归属；系统不会自动发送。' : '缺失参考图会保留提示，提交前重新核对能力。'}`,
      });
    } catch (error) { setNotice(localErrorMessage(error)); }
  }
  async function applyTransfer() {
    if (!transfer) return;
    const { mode: target, patch, targetConnection } = transfer;
    if (target === 'video.first_last_frame' || target === 'video.multi_reference') {
      await ensureDraftMode(target);
    }
    const targetModels = targetConnection ? (modelsByConnection[targetConnection.connectionId] ?? null) : null;
    const kind = target === 'image.text' ? 'image' : 'video';
    const prefModel = kind === 'image' ? purposeDefaults.image.model : purposeDefaults.video.model;
    drafts.update(
      target,
      { ...patch, ...(targetConnection ? { sourceConnectionId: targetConnection.connectionId } : {}) },
      defaultModel(targetConnection, targetModels, kind, prefModel),
    );
    setDetails(null); setTransfer(null); setPicking(false);
    if (target === 'image.text') navigate('image');
    else { setVideoMode(target); setMode(target); setPage('video'); remember({ activePage: 'video', activeMode: target }); }
    setNotice('已创建可编辑草稿，请核对后明确点击生成。未自动提交。');
  }
  function migrateActiveDraft() {
    if (!activeConnection || !activeDraft) return;
    const kind = effectiveMode === 'image.text' ? 'image' : 'video';
    const nextModel = defaultModel(activeConnection, activeModels, kind, activePreferredModel);
    const nextRule = kind === 'video' && nextModel ? videoRule(nextModel, activeConnection, activeModels, effectiveMode) : null;
    const nextParams = nextRule ? videoDefaults(nextModel, nextRule, activeModels, effectiveMode) : activeDraft.parameters;
    drafts.update(effectiveMode, {
      sourceConnectionId: activeConnection.connectionId,
      model: nextModel || activeDraft.model,
      parameters: nextParams,
    }, nextModel, drafts.groupId);
    setNotice(`已明确将此草稿迁移到当前服务（${activeConnection.displayName}），请核对型号、参数与素材后生成。`);
  }

  if (!ready) return <div className="nova-workbench wb-loading" aria-busy={!bootError}>{bootError ? <><h1>暂时无法读取本机工作台</h1><p role="alert">{bootError}</p><button type="button" onClick={() => void load()}>重新读取</button></> : <><Sparkles className="wb-loading-icon" /><p>正在读取本机草稿与设置…</p></>}</div>;
  if (onboarding) return <div className="nova-workbench wb-onboarding"><header className="wb-brand"><span><Sparkles size={21} /></span>影像工作台</header><div className="wb-welcome"><h1>欢迎使用<span>影像工作台</span></h1><p>连接你的生成服务，开始创作图片和视频</p><small>本地离线测试版 · 四种基础生成模式已实测，完整功能仍在验收。生成时会将提示词和所选图片发送到配置的服务。</small></div><div className="wb-onboarding-card"><button type="button" className="wb-link" disabled={modeSwitching} onClick={() => void openLocalEditor()}>先使用本地视频剪辑</button><ol className="wb-steps"><li aria-current={onboarding === 'connection' ? 'step' : undefined}><b>1</b>连接服务</li><li aria-current={onboarding === 'defaults' ? 'step' : undefined}><b>2</b>设置默认项</li></ol>{onboarding === 'connection' ? <ConnectionForm key="onboarding-connection" connection={primaryConnection} onboarding onboardingRevision={onboardingRevision} onSaved={saveConnectionSummary} onModels={value => acceptModelsFor(primaryConnection?.connectionId, value)} onContinue={async () => { wizard.current = await getSetting<OnboardingPreferences>('onboarding'); setOnboardingRevision(wizard.current.revision); setOnboarding('defaults'); }} onSaveLater={async () => { await progress({ dismissed: true, step: 'completed' }); setOnboarding(null); }} onSkip={async () => { await progress({ dismissed: true, step: 'completed' }); setOnboarding(null); }} /> : primaryConnection && <><DefaultSettings key={primaryConnection.connectionVersionId} connection={primaryConnection} models={modelsByConnection[primaryConnection.connectionId] ?? null} onModels={value => acceptModelsFor(primaryConnection.connectionId, value)} onboarding onComplete={finish} onBack={() => { void progress({ dismissed: false, step: 'connection' }).then(() => setOnboarding('connection')).catch(e => setNotice(localErrorMessage(e))); }} /><button type="button" className="wb-link" onClick={() => { void progress({ dismissed: true, step: 'completed' }).then(() => setOnboarding(null)).catch(e => setNotice(localErrorMessage(e))); }}>稍后设置，进入工作台</button></>}{notice && <p role="alert" className="wb-error">{notice}</p>}</div><footer className="wb-onboarding-footer">{connectionDescription}</footer></div>;

  const recentLimit = page === 'video' ? recentVideoTaskLimit : 6;
  const recentTasks = tasks.history?.items.slice(0,recentLimit) || [];
  const activeDraft = drafts.drafts[effectiveMode] || { mode: effectiveMode, groupId: drafts.groupId, workName: '', prompt: '', model: '', parameters: {}, inputAssets: [], revision: 0, updatedAt: null };
  const alreadySubmitted = tasks.alreadySubmitted(activeDraft);
  const submitBlockers: SubmitBlocker[] = [];
  const currentGroup = groupState.groups.find(group => group.groupId === drafts.groupId);
  if (currentGroup?.recoveryRequired) submitBlockers.push({code:'group-recovery',message:'当前剧本的文件整理需要恢复，请先点击重试恢复整理。'});
  if (currentGroup?.archived || (!currentGroup && drafts.groupId !== DEFAULT_GROUP_ID)) submitBlockers.push({code:'group-unavailable',message:currentGroup?.archived ? '当前剧本已归档，请选择可用剧本后生成。' : '当前剧本信息尚未读取，请重新读取分组或选择未分组。'});
  if (!tasks.reconciliationReady) submitBlockers.push({ code: 'reconciliation', message: '本地提交记录尚未核对完成，已暂停新建生成。', actionLabel: '核对提交记录', onAction: () => { void tasks.reconcile(); } });
  if (alreadySubmitted) submitBlockers.push({ code: 'already-submitted', message: '此草稿已提交。再次生成前，请先准备新任务。', actionLabel: '准备新任务', onAction: () => tasks.allowAnother(activeDraft) });
  if (tasks.intents.length > 0) submitBlockers.push({ code: 'unresolved-intent', message: '本地还有未解决的提交意图，请先核对，避免重复生成。', actionLabel: '核对本地任务', onAction: () => { void tasks.reconcile().then(tasks.refresh); } });
  if (updates.frozen) submitBlockers.push({ code: 'update-frozen', message: '应用正在准备更新或安装，暂不能新建生成。' });

  const verifiedConnectionsCount = connections.filter(c => c.hasCredential && c.credentialState === 'ready' && c.validationState === 'verified').length;
  const failedConnectionsCount = connections.filter(c => c.hasCredential && c.credentialState === 'ready' && !['verified', 'unverified'].includes(c.validationState)).length;
  const imageModelsCat = imageConnection ? (modelsByConnection[imageConnection.connectionId] ?? null) : null;
  const videoModelsCat = videoConnection ? (modelsByConnection[videoConnection.connectionId] ?? null) : null;
  const imageDefaultUsable = isPurposeSlotUsable(imageConnection, imageModelsCat, purposeDefaults.image.model, 'image');
  const videoDefaultUsable = isPurposeSlotUsable(videoConnection, videoModelsCat, purposeDefaults.video.model, 'video');
  const libraryVideoModel = defaultModel(videoConnection, videoModelsCat, 'video', purposeDefaults.video.model);
  const libraryVideoMode = isToapisVideo ? 'video.multi_reference' : 'video.dual_reference';
  const libraryVideoRule = videoConnection && libraryVideoModel ? videoRule(libraryVideoModel, videoConnection, videoModelsCat) : null;
  const libraryVideoMaxRefs = maxVideoReferenceAssets(videoConnection?.provider, libraryVideoRule, libraryVideoMode);
  const sidebarLines: string[] = [];
  if (imageConnection && (imageDefaultUsable || purposeDefaults.explicit)) {
    sidebarLines.push(imageDefaultUsable ? `图：${imageConnection.displayName}` : `图：${imageConnection.displayName}（不可用）`);
  }
  if (videoConnection && (videoDefaultUsable || purposeDefaults.explicit)) {
    sidebarLines.push(videoDefaultUsable ? `视：${videoConnection.displayName}` : `视：${videoConnection.displayName}（不可用）`);
  }
  if (sidebarLines.length === 0) {
    if (verifiedConnectionsCount > 0) sidebarLines.push(`已连接 ${verifiedConnectionsCount} 个 · 未设默认`);
    else if (failedConnectionsCount > 0) sidebarLines.push(`已保存 ${connections.length} 个 · 需检查`);
    else if (connections.length > 0) sidebarLines.push(`已保存 ${connections.length} 个 · 待验证`);
    else sidebarLines.push('尚未配置生成服务');
  }

  return <><div className="nova-workbench wb-shell" inert={updates.frozen}><aside className="wb-sidebar"><a className="wb-brand" href="#" onClick={event => { event.preventDefault(); navigate('image'); }}><span><Sparkles size={21} /></span><div>影像工作台<small>NOVA STUDIO</small></div></a><nav aria-label="主要导航">{WORKBENCH_PAGES.filter(target => PRODUCT_FEATURES[target]).map(target => { const Icon = PAGE_ICONS[target]; return <button key={target} type="button" aria-current={page === target ? 'page' : undefined} disabled={modeSwitching} onClick={() => navigate(target)}><Icon size={19} /><span>{PAGE_LABELS[target]}</span></button>; })}</nav><div className="wb-sidebar-bottom"><div className="wb-sidebar-storage"><span className="wb-local-indicator" />作品保存在本机<small className="wb-sidebar-service-summary">{sidebarLines.map((line, i) => <span key={i} className="wb-sidebar-service-line">{line}</span>)}</small></div><SidebarVersion state={updates.state} onOpen={openUpdates} /></div></aside><div className={page === 'editor' ? 'wb-main wb-main-editor' : 'wb-main'}>{page !== 'editor' && <><header className={'wb-page-header' + (page === 'settings' ? ' wb-page-header-compact' : '')}><div>{page !== 'settings' && <p>你的灵感，在这里成形</p>}<h1>{PAGE_LABELS[page]}</h1></div><div className="wb-page-header-right">{page === 'settings' && <button type="button" className="wb-link" onClick={() => navigate(returnPage.current === 'settings' ? 'image' : returnPage.current)}><ArrowLeft size={16} />返回创作</button>}<span className="wb-local-pill">本地离线测试版</span></div></header>{page !== 'settings' && <p className="wb-help" role="note">本地离线测试版 · 四种基础生成模式已实测，完整功能仍在验收</p>}{connectionDescription && page !== 'settings' && <div className="wb-connection-banner"><div><p>{connectionDescription}</p>{activeConnection?.lastCheckedAt && <small>最近检查：{new Date(activeConnection.lastCheckedAt).toLocaleString('zh-CN')}{activeConnection.lastSuccessAt && activeConnection.validationState !== 'verified' && ` · 上次成功：${new Date(activeConnection.lastSuccessAt).toLocaleString('zh-CN')}`}</small>}</div><button type="button" onClick={() => navigate('settings')}>配置连接</button></div>}</>}<UpdateNotice state={updates.state} onOpen={openUpdates} />{notice && <p role="status" className="wb-notice">{notice}</p>}{page !== 'editor' && tasks.notice && <p role="status" className="wb-notice">{tasks.notice}</p>}
    {page !== 'editor' && <><GroupRecoveryBanner recovery={groupState.recovery} groups={groupState.groups} onChanged={groupChanged}/>{tasks.reconciliationError && <p role="alert" className="wb-error">{tasks.reconciliationError}<button type="button" onClick={() => void tasks.reconcile()}>重新核对提交记录</button></p>}
    {tasks.intents.length > 0 && <div className="wb-notice"><h2>本地提交意图待核对</h2><p>回执不明时不会重发创建请求，重启也不会自动提交。先核对本地任务和供应商记录。</p>{tasks.intents.map(intent => <div key={intent.localRequestId}><p>{intent.attemptStartedAt ? '已进入发送步骤，本地回执尚未确认' : '仅保存了本地意图，尚未进入发送步骤'} · {intent.input.model} · {intent.localRequestId}</p><button type="button" onClick={() => { void tasks.reconcile().then(tasks.refresh); }}>核对本地任务</button><button type="button" onClick={() => setDiscardingIntent(intent)}>结束此意图的本地核对</button></div>)}</div>}
    </>}{page === 'editor' ? <WorkbenchEditor frozen={updates.frozen} /> : page === 'settings' ? <div className="wb-settings"><WorkbenchSettings connection={primaryConnection} models={primaryConnection ? (modelsByConnection[primaryConnection.connectionId] ?? null) : null} connections={connections} purposeDefaults={purposeDefaults} modelsByConnection={modelsByConnection} toapisAccountByConnection={toapisAccountByConnection} toapisAccountLoadingByConnection={toapisAccountLoadingByConnection} onRefreshToapisAccount={conn => loadToapisAccountFor(conn, true)} onSaved={saveConnectionSummary} onConnectionHealth={updateConnectionHealth} onModels={(loaded, connId) => acceptModelsFor(connId || primaryConnection?.connectionId, loaded)} onPurposeDefaultsSaved={handlePurposeDefaultsSaved} onConnectionRemoved={handleConnectionRemoved} locateAbout={locateUpdate} general={<><RecentVideoTaskSettings value={recentVideoTaskLimit} onSave={saveRecentVideoLimit} onReload={reloadRecentVideoLimit} /><TaskExecutionSettings /><EditorStartupSettings /></>} about={<><DiagnosticsExport /><div ref={updatePanel} tabIndex={-1} className="wb-update-anchor" aria-label="版本与应用更新"><AppUpdate state={updates.state} onInstall={updates.install} /></div></>} /></div>
    : page === 'library' ? <WorkbenchLibrary key={picking ? 'picking' : 'browse'} revision={libraryRevision} groups={groupState.groups} groupsReady={groupState.loaded} maxVideoReferences={libraryVideoMaxRefs} onManageGroups={() => setManagingGroups(true)} onRegroup={setRegrouping} onGroupsChanged={groupChanged} picking={picking} onDetails={setDetails} onVideo={assets => void transferToVideo(assets)} onImageReference={asset => void transferToImage(asset)} onImage={() => navigate('image')} />
    : <><div className="wb-mode-row">{page === 'video' ? <div role="tablist" aria-label="视频模式">{visibleVideoModes.map(item => <button type="button" key={item.mode} role="tab" aria-selected={effectiveMode === item.mode} disabled={drafts.switching || modeSwitching} onClick={() => void changeMode(item.mode)}>{item.title}</button>)}</div> : <p>从文字和参考图片开始创作</p>}<span>独立草稿 · 自动保存</span></div><GroupPicker groups={groupState.groups} groupId={drafts.groupId} mediaKind={page === 'image' ? 'image' : 'video'} disabled={drafts.switching || modeSwitching || draftImportBusy} onChange={next => void changeGroup(next)} onManage={() => setManagingGroups(true)}/>{groupState.error && <p className="wb-error">{groupState.error}<button type="button" onClick={() => void groupState.refresh()}>重新读取分组</button></p>}<div className="wb-workspace-grid"><div><fieldset className="wb-draft-fieldset" disabled={drafts.switching || modeSwitching}><DraftEditor key={drafts.groupId+effectiveMode} draft={activeDraft} connection={activeConnection} models={activeModels} preferredModel={activePreferredModel} toapisAccount={activeConnection?.provider === 'toapis' ? (toapisAccountByConnection[activeConnection.connectionId] ?? null) : null} saving={Boolean(drafts.saving[effectiveMode])} error={drafts.errors[effectiveMode]} onChange={patch => {
      const isBlankNewDraft = activeDraft.revision === 0 && !activeDraft.sourceConnectionId && !activeDraft.prompt.trim() && activeDraft.inputAssets.length === 0 && !(activeDraft.workName || '').trim();
      const bindSource = activeConnection && isBlankNewDraft && !draftSourceMismatch(activeDraft, activeConnection) ? { sourceConnectionId: activeConnection.connectionId } : {};
      drafts.update(effectiveMode, { ...bindSource, ...patch }, defaultModel(activeConnection, activeModels, effectiveMode === 'image.text' ? 'image' : 'video', activePreferredModel), drafts.groupId);
    }} onConfigure={() => navigate('settings')} onMigrateDraft={migrateActiveDraft} onRetry={() => void drafts.retry(effectiveMode)} onReload={() => { void drafts.reload(effectiveMode).catch(error => setNotice(localErrorMessage(error))); }} onModels={acceptActiveModels} onImportBusyChange={busy=>{const key=drafts.groupId+effectiveMode;if(busy)importsInFlight.current.add(key);else importsInFlight.current.delete(key);setDraftImportBusy(importsInFlight.current.size>0);}} onSubmit={() => { if (draftSourceMismatch(activeDraft, activeConnection)) { setNotice('草稿来源尚未确认迁移到当前服务，已阻止上传和生成。'); return; } void tasks.submit(activeDraft); }} submitting={tasks.submitting} submitDisabled={submitBlockers.length > 0} submitBlockers={submitBlockers} onChooseLibrary={() => {setPicking(true);navigate('library');}} /></fieldset>{alreadySubmitted && <div className="wb-notice"><p>此草稿已提交。再次创建会产生新的生成任务，可能再次计费。</p><button type="button" onClick={() => tasks.allowAnother(activeDraft)}>准备以相同草稿新建任务</button></div>}</div><TaskPreview key={tasks.selected?.localTaskId || page} task={tasks.selected} image={page === 'image'} now={tasks.now} onDetails={setDetails} onVideo={assets => void transferToVideo(assets)} onImageReference={asset => void transferToImage(asset)} /></div><section className="wb-panel wb-recents"><div className="wb-section-heading"><h2>{page === 'image' ? '最近图片结果与任务' : '最近视频任务'}</h2><button type="button" className="wb-link" onClick={() => setAllTasks(true)}>查看全部任务</button></div><p className="wb-help">当前显示：处理中 {recentTasks.filter(task=>taskExecutionActive(task)&&task.status!=='local_queued').length || 0} 项 · 等待处理 {recentTasks.filter(task=>taskExecutionActive(task)&&task.status==='local_queued').length || 0} 项。取消或超时后会为后续任务释放本地名额。</p>{tasks.error ? <p role="alert" className="wb-error">{tasks.error}</p> : !tasks.history ? <p>正在读取本机任务…</p> : !tasks.history.items.length ? <p className="wb-help">还没有生成任务</p> : <div className="wb-recent-list">{recentTasks.map(task => <MediaTaskCard key={task.localTaskId} task={task} now={tasks.now} onPreview={() => tasks.select(task)} onDetails={() => setDetails(task)} onChanged={() => void tasks.refresh()} onRegroup={()=>setRegrouping(task)} onRemoved={id=>{tasks.forget(id);setDetails(previous=>previous?.localTaskId===id?null:previous);}}/>)}</div>}</section></>}
    {allTasks && <WorkbenchAllTasks groupId={drafts.groupId} groups={groupState.groups} groupsReady={groupState.loaded} now={tasks.now} onClose={() => setAllTasks(false)} onDetails={setDetails} onRegroup={setRegrouping} onChanged={() => {void tasks.refresh();void groupState.refresh();setLibraryRevision(value=>value+1);}} onRemoved={tasks.forget}/>}
    {managingGroups && <GroupManager groups={groupState.groups} beforeDelete={beforeDeleteGroup} onClose={() => setManagingGroups(false)} onChanged={groupChanged}/>}
    {details && <TaskDetails key={details.localTaskId} task={details} fromLibrary={page==='library'} onRegroup={setRegrouping} onRemoved={id=>{tasks.forget(id);setDetails(null);}} now={tasks.now} onClose={() => setDetails(null)} onReuse={task => void reuse(task)} onVideo={assets => void transferToVideo(assets)} onImageReference={asset => void transferToImage(asset)} onChanged={() => {setLibraryRevision(value => value+1);void tasks.refresh();}} />}
    {regrouping && <GroupMoveDialog key={regrouping.localTaskId} task={regrouping} groups={groupState.groups} onClose={()=>setRegrouping(null)} onMoved={task=>{setDetails(previous=>previous?.localTaskId===task.localTaskId?task:previous);groupChanged();setNotice('分组已更新。实际位置：'+(task.outputLocation||'此任务暂无正式输出'));}}/>}
    {discardingIntent && <WorkbenchDialog title="结束本地意图核对" onClose={() => setDiscardingIntent(null)}><p>这只关闭此意图的本地核对提醒。已存在任务及其生成占位仍保留，远端可能继续生成或计费。重新新建相同内容可能产生重复费用。</p><div className="wb-actions"><button type="button" onClick={() => setDiscardingIntent(null)}>继续保留核对</button><button type="button" onClick={() => { void tasks.discard(discardingIntent).then(() => setDiscardingIntent(null)).catch(error => setNotice(localErrorMessage(error))); }}>确认结束本地核对</button></div></WorkbenchDialog>}
    {transfer && <WorkbenchDialog title="将内容带入草稿" onClose={() => setTransfer(null)}><p>{transfer.description}</p><p className="wb-warning">这会替换目标模式草稿中对应内容；原作品与任务记录保留。仅编辑草稿，不会自动生成。</p><div className="wb-actions"><button type="button" onClick={() => setTransfer(null)}>保留原草稿</button><button type="button" onClick={() => void applyTransfer()}>确认带入草稿</button></div></WorkbenchDialog>}
  </div></div>{updates.frozen && <div className="nova-workbench wb-update-overlay" role="status" aria-live="polite"><div className="wb-panel"><h2>{updates.state?.phase === 'installing' ? '正在启动安装程序…' : '正在保存并准备重启…'}</h2><p>请稍候，正在确认草稿与本机资料。远端任务可能仍在继续。</p></div></div>}</>;
}
