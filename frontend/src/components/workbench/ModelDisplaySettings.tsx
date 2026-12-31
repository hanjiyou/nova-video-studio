'use client';
import { Fragment, useEffect, useRef, useState } from 'react';
import { BookOpen, Film, Image as ImageIcon, Info, RefreshCw, Search, X } from 'lucide-react';
import {
  checkConnection,
  currentLocalDateKey,
  getModelDisplay,
  getToapisModelDocs,
  sameConnectionTransport,
  saveConnection,
  saveModelDisplay,
  type ConnectionModels,
  type ConnectionSummary,
  type ModelDisplaySettings,
  type ToapisAccountSnapshot,
  type ToapisModelDocs,
  type TransportRoute,
} from '@/lib/connection-client';
import {
  classifiedModels,
  formatCreditsValue,
  modelSelectable,
  modelSubmissionEnabled,
  toapisPriceSummary,
} from '@/lib/workbench-model-catalog';
import { connectionMessage, localErrorMessage } from '@/lib/workbench-client';
import { useUpdateBlocker } from '@/hooks/useUpdateBlocker';
import { ModelCatalogSettings } from './DefaultSettings';

const empty: ModelDisplaySettings = { revision: 0, imageModels: [], videoModels: [], defaultImageModel: null, defaultVideoModel: null, pricingGroup: null };
const equal = (a: ModelDisplaySettings, b: ModelDisplaySettings) => JSON.stringify(a) === JSON.stringify(b);
const scopeOf = (connection: ConnectionSummary) => JSON.stringify([connection.connectionId, connection.connectionVersionId, connection.route, connection.routeRevision]);
export function ModelDisplaySettings({
  connection,
  models,
  onModels,
  onSaved,
  displayOnly = false,
  activeDefaults,
  explicitDefaults,
  onDirtyChange,
  onConnectionUpdated,
  toapisAccount,
  toapisAccountLoading = false,
  onRefreshToapisAccount,
}: {
  connection: ConnectionSummary;
  models: ConnectionModels | null;
  onModels: (models: ConnectionModels) => void;
  onSaved: (connection: ConnectionSummary) => void;
  displayOnly?: boolean;
  activeDefaults?: { image: string | null; video: string | null };
  explicitDefaults?: { image: string | null; video: string | null };
  onDirtyChange?: (dirty: boolean) => void;
  onConnectionUpdated?: (connection: ConnectionSummary) => void;
  toapisAccount?: ToapisAccountSnapshot | null;
  toapisAccountLoading?: boolean;
  onRefreshToapisAccount?: () => void;
}) {
  const catalog = models && sameConnectionTransport(connection, models) ? models : null;
  const [baseline, setBaseline] = useState(catalog?.displaySettings || empty), [draft, setDraft] = useState(catalog?.displaySettings || empty);
  const [busy, setBusy] = useState(false), [notice, setNotice] = useState(''), [conflict, setConflict] = useState(false);
  const [search, setSearch] = useState({ image: '', video: '' }), [manage, setManage] = useState(false);
  const [docsModal, setDocsModal] = useState<{ model: string; loading: boolean; docs: ToapisModelDocs | null; error: string } | null>(null);
  const [todayDateKey, setTodayDateKey] = useState(() => currentLocalDateKey());
  const docsRequestSeq = useRef(0);
  const scope = scopeOf(connection), currentScope = useRef(scope), identity = useRef({ id: connection.connectionId, version: connection.connectionVersionId }), ticket = useRef(0), mounted = useRef(true), busyRef=useRef(false);
  currentScope.current = scope;
  const dirty = !equal(draft, baseline), dirtyRef = useRef(dirty); dirtyRef.current = dirty;
  const latest = useRef(catalog); latest.current = catalog;
  const management = useRef<HTMLDivElement>(null);
  useUpdateBlocker(() => dirtyRef.current || busy);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; ticket.current++; }; }, []);
  useEffect(() => { onDirtyChange?.(dirty); }, [dirty, onDirtyChange]);
  useEffect(() => () => { onDirtyChange?.(false); }, [onDirtyChange]);
  useEffect(() => { ticket.current++; busyRef.current=false; setBusy(false); }, [scope]);
  useEffect(() => {
    if (identity.current.id !== connection.connectionId) {
      identity.current = { id:connection.connectionId,version:connection.connectionVersionId }; setBaseline(catalog?.displaySettings || empty); setDraft(catalog?.displaySettings || empty); setNotice(''); setConflict(false); setSearch({image:'',video:''}); return;
    }
    if (identity.current.version !== connection.connectionVersionId) {
      identity.current.version = connection.connectionVersionId;
      if (dirtyRef.current) { setConflict(true); setNotice('连接凭据版本已改变，当前修改已保留。请重新读取配置后核对，不能直接覆盖新连接配置。'); return; }
      setBaseline(catalog?.displaySettings || empty); setDraft(catalog?.displaySettings || empty); setNotice(''); setConflict(false);
    }
    if (!catalog?.displaySettings || catalog.displaySettings.revision < baseline.revision) return;
    if (!dirtyRef.current) {
      const changed = catalog.displaySettings.revision !== baseline.revision;
      setBaseline(catalog.displaySettings); setDraft(catalog.displaySettings); setConflict(false);
      if (changed) setNotice('');
    }
    else if (catalog.displaySettings.revision !== baseline.revision) { setConflict(true); setNotice('配置已在其他位置更新。当前修改已保留，请重新读取后核对。'); }
  }, [catalog?.displaySettings, connection.connectionId, connection.connectionVersionId, baseline.revision]);
  const valid = (sequence: number, captured: string) => mounted.current && sequence === ticket.current && currentScope.current === captured;
  function toggle(kind: 'image' | 'video', model: string, checked: boolean) {
    const isAbsent = catalog?.models.some(item => item.model === model && item.visibility === 'absent');
    if (!checked && displayOnly && ((activeDefaults?.[kind] === model && !isAbsent) || explicitDefaults?.[kind] === model)) return;
    if (checked) {
      const target = catalog?.models.find(item => item.model === model);
      if (!target || !modelSelectable(target)) return;
      if (connection.provider === 'toapis' && !modelSubmissionEnabled(target, kind)) return;
    }
    const list = kind === 'image' ? 'imageModels' : 'videoModels', key = kind === 'image' ? 'defaultImageModel' : 'defaultVideoModel';
    setDraft(value => ({ ...value, [list]: checked ? [...new Set([...value[list], model])] : value[list].filter(name => name !== model), ...(!checked && value[key] === model ? { [key]: null } : {}) })); setNotice('');
  }
  async function openModelDocs(modelName: string) {
    const seq = ++docsRequestSeq.current;
    const capturedScope = scope;
    setDocsModal({ model: modelName, loading: true, docs: null, error: '' });
    try {
      const res = await getToapisModelDocs(connection.connectionId, modelName);
      if (!mounted.current || seq !== docsRequestSeq.current || currentScope.current !== capturedScope) return;
      if (res.stale || !res.docs || res.connectionVersionId !== connection.connectionVersionId) {
        setDocsModal({ model: modelName, loading: false, docs: null, error: '连接版本已变更，请重新打开文档。' });
        return;
      }
      setDocsModal({ model: modelName, loading: false, docs: res.docs, error: '' });
    } catch (err) {
      if (!mounted.current || seq !== docsRequestSeq.current || currentScope.current !== capturedScope) return;
      setDocsModal({ model: modelName, loading: false, docs: null, error: localErrorMessage(err) });
    }
  }
  async function refresh() {
    if(busyRef.current)return; busyRef.current=true;
    const sequence = ++ticket.current, captured = scope; setBusy(true); setNotice('');
    try { const value = await checkConnection(connection, true, 'manual'); if (!valid(sequence, captured)) return;
      if (value.stale || !value.models || !sameConnectionTransport(connection, value as ConnectionModels)) throw Error('CONNECTION_VERSION_CONFLICT');
      const failed=Boolean(value.refreshError||value.connection?.validationState!=='verified');
      if (value.connection) (onConnectionUpdated ?? onSaved)(value.connection);
      const previous=latest.current;
      // A failed check may update health, but cannot replace a successful catalog
      // or its timestamp with an empty/partial response from the failed attempt.
      onModels(failed&&previous?{...value,models:previous.models,modelsFetchedAt:previous.modelsFetchedAt,capabilities:previous.capabilities,videoRules:previous.videoRules,videoRuleVersion:previous.videoRuleVersion} as ConnectionModels:value as ConnectionModels);
      setNotice(failed ? '刷新未成功，保留上次清单和本次选择。' : '模型列表已更新，已保留本次选择；新型号默认不勾选。');
    } catch (error) { if (valid(sequence, captured)) setNotice('刷新失败，保留上次清单和本次选择。' + localErrorMessage(error)); }
    finally { if (valid(sequence, captured)) {busyRef.current=false;setBusy(false);} }
  }
  async function changeRoute(route: TransportRoute) {
    if(busyRef.current)return; busyRef.current=true;
    const sequence = ++ticket.current, captured = scope; setBusy(true); setNotice('');
    try { const saved = await saveConnection({ connectionId: connection.connectionId, expectedVersionId: connection.connectionVersionId, expectedRouteRevision: connection.routeRevision ?? 1, route });
      if (!valid(sequence, captured)) return; onSaved(saved); setNotice('线路已保存。本次模型显示修改仍保留。');
    } catch (error) { if (valid(sequence, captured)) setNotice(localErrorMessage(error)); }
    finally { if (valid(sequence, captured)) {busyRef.current=false;setBusy(false);} }
  }
  async function save() {
    if (busyRef.current || !dirty || !catalog?.displaySettings) return;
    busyRef.current=true;
    const sequence = ++ticket.current, captured = scope;
    const sent: ModelDisplaySettings = displayOnly
      ? {
          ...draft,
          defaultImageModel: activeDefaults?.image && draft.imageModels.includes(activeDefaults.image)
            ? activeDefaults.image
            : (draft.defaultImageModel && draft.imageModels.includes(draft.defaultImageModel) ? draft.defaultImageModel : null),
          defaultVideoModel: activeDefaults?.video && draft.videoModels.includes(activeDefaults.video)
            ? activeDefaults.video
            : (draft.defaultVideoModel && draft.videoModels.includes(draft.defaultVideoModel) ? draft.defaultVideoModel : null),
        }
      : draft;
    setBusy(true); setNotice('');
    try { const value = await saveModelDisplay(connection, sent, displayOnly ? { displayOnly: true } : undefined); if (!valid(sequence, captured)) return;
      if (!sameConnectionTransport(connection, value) || !value.displaySettings || value.displaySettings.revision <= sent.revision) throw Error('CONNECTION_VERSION_CONFLICT');
      setBaseline(value.displaySettings); setDraft(value.displaySettings); setConflict(false); onModels(value); setNotice(displayOnly ? '显示设置已保存。' : '配置已保存。默认型号仅用于新草稿。');
    } catch (error) { if (valid(sequence, captured)) { setConflict(error instanceof Error && ['MODEL_DISPLAY_CONFLICT','CONNECTION_VERSION_CONFLICT','CONNECTION_ROUTE_CONFLICT'].includes(error.message)); setNotice('保存失败，本次选择已保留。' + localErrorMessage(error)); } }
    finally { if (valid(sequence, captured)) {busyRef.current=false;setBusy(false);} }
  }
  async function reload() {
    if(busyRef.current)return; busyRef.current=true;
    const sequence = ++ticket.current, captured = scope; setBusy(true);
    try { const value = await getModelDisplay(connection.connectionId); if (!valid(sequence, captured)) return; if (!sameConnectionTransport(connection,value) || !value.displaySettings) throw Error('CONNECTION_VERSION_CONFLICT');
      // Explicit reload discards edits and adopts the current connection baseline.
      setBaseline(value.displaySettings); setDraft(value.displaySettings); setConflict(false); onModels(value); setNotice('已重新读取保存的配置，请重新核对选择。');
    } catch (error) { if (valid(sequence,captured)) setNotice(localErrorMessage(error)); }
    finally { if (valid(sequence,captured)) {busyRef.current=false;setBusy(false);} }
  }
  function cancel() { const incoming = latest.current?.displaySettings; const saved = incoming && (conflict || incoming.revision >= baseline.revision) ? incoming : baseline; setBaseline(saved); setDraft(saved); setConflict(false); setNotice('已取消本次模型显示更改。'); }
  function openManagement() { setManage(true); requestAnimationFrame(() => { management.current?.scrollIntoView?.({ block: 'center', behavior: 'smooth' }); management.current?.focus(); }); }
  const invalidDefault = displayOnly ? false : (['image','video'] as const).some(kind => {
    const list=kind==='image'?'imageModels':'videoModels',key=kind==='image'?'defaultImageModel':'defaultVideoModel',names=draft[list],name=draft[key];
    const rows=classifiedModels(catalog,kind),item=rows.find(row=>row.model===name);
    const keptAbsent=Boolean(name&&name===baseline[key]&&baseline[list].includes(name)&&names.includes(name)&&item?.visibility==='absent');
    return names.length>0 && (!name || !names.includes(name) || !keptAbsent&&!(item?.visibility==='visible'&&modelSubmissionEnabled(item,kind)));
  });
  const connected = connection.hasCredential && connection.credentialState === 'ready' && connection.validationState === 'verified';
  const isToapis = connection.provider === 'toapis';
  useEffect(() => {
    if (!isToapis) return;
    const syncDateKey = () => {
      const next = currentLocalDateKey();
      setTodayDateKey(prev => (prev === next ? prev : next));
    };
    const now = new Date();
    const nextMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 0, 50);
    const delayMs = Math.max(1000, Math.min(nextMidnight.getTime() - now.getTime(), 24 * 60 * 60 * 1000 + 1000));
    const timer = window.setTimeout(syncDateKey, delayMs);
    const onVisibility = () => {
      if (document.visibilityState !== 'hidden') syncDateKey();
    };
    window.addEventListener('focus', syncDateKey);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('focus', syncDateKey);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [isToapis, todayDateKey]);
  const toapisImageEntries = isToapis ? classifiedModels(catalog, 'image') : [];
  const visibleKinds: ReadonlyArray<'image' | 'video'> = isToapis
    ? (toapisImageEntries.length > 0 ? ['video', 'image'] : ['video'])
    : ['image', 'video'];
  const showPricingGroup = !isToapis && (!displayOnly || (catalog?.pricingGroups?.length || 0) > 0);
  const hasVersionAccount = Boolean(
    toapisAccount &&
    !toapisAccount.stale &&
    toapisAccount.connectionVersionId === connection.connectionVersionId &&
    toapisAccount.balance !== null,
  );
  const creditsPerUsd = hasVersionAccount
    ? (toapisAccount!.balance!.creditsPerUsd ?? null)
    : (catalog?.toapisCreditsPerUsd ?? null);
  const refreshedTime = catalog?.modelsFetchedAt && Number.isFinite(Date.parse(catalog.modelsFetchedAt))
    ? <time dateTime={catalog.modelsFetchedAt}>{new Date(catalog.modelsFetchedAt).toLocaleString('zh-CN')}</time>
    : '尚未成功刷新';
  const keyCreditsLabel = !toapisAccount?.balance
    ? '未知'
    : toapisAccount.balance.key.unlimited === true
      ? '不限'
      : toapisAccount.balance.key.remainCredits !== null
        ? `${formatCreditsValue(toapisAccount.balance.key.remainCredits)} 积分`
        : '未知';
  const accountCreditsLabel = toapisAccount?.balance?.account.remainCredits != null
    ? `${formatCreditsValue(toapisAccount.balance.account.remainCredits)} 积分`
    : '未知';
  const liveTodayKey = currentLocalDateKey();
  const effectiveTodayKey = liveTodayKey === todayDateKey ? todayDateKey : liveTodayKey;
  const usageDateKey = toapisAccount?.usageDateKey || toapisAccount?.usageToday?.start?.slice(0, 10) || null;
  const usageIsToday = Boolean(
    toapisAccount?.usageToday &&
    !toapisAccount.usageRolledOver &&
    usageDateKey === effectiveTodayKey,
  );
  const todayUsageLabel = !usageIsToday || (toapisAccount!.usageToday!.credits === null && toapisAccount!.usageToday!.count === null)
    ? '未知'
    : `${toapisAccount!.usageToday!.credits !== null ? `${formatCreditsValue(toapisAccount!.usageToday!.credits)} 积分` : '积分未知'} · ${toapisAccount!.usageToday!.count !== null ? `${toapisAccount!.usageToday!.count} 次` : '次数未知'}`;
  const toapisZeroBalanceWarning = Boolean(
    toapisAccount?.balance && (
      (toapisAccount.balance.key.unlimited === false && toapisAccount.balance.key.remainCredits === 0) ||
      toapisAccount.balance.account.remainCredits === 0
    ),
  );

  return <div className="wb-model-settings">
    {displayOnly ? (
      <div className="wb-model-toolbar">
        <div className="wb-model-toolbar-left">
          <h2>模型显示</h2>
          <span className="wb-badge wb-badge-managing">管理：{connection.displayName}</span>
          {isToapis && !connected && catalog?.modelsFetchedAt && <span className="wb-badge wb-badge-warn">旧目录（需验证）</span>}
          {isToapis && connected && catalog?.catalogSource === 'mcp' && <span className="wb-badge wb-badge-active">MCP 动态目录</span>}
          {isToapis && connected && catalog?.catalogSource === 'http_fallback' && <span className="wb-badge wb-badge-warn">HTTP 回退目录</span>}
          <span className="wb-model-refreshed-inline">最近刷新：{refreshedTime}</span>
        </div>
        <div className="wb-model-toolbar-right">
          {connection.routeSupported && <label className="wb-route-compact">线路<select aria-label="当前访问线路" value={connection.route || 'cn'} disabled={busy} onChange={event => void changeRoute(event.target.value as TransportRoute)}><option value="cn">CN</option><option value="com">COM</option></select></label>}
          <button type="button" aria-label="刷新模型" aria-busy={busy} disabled={busy} onClick={() => void refresh()}><RefreshCw size={15} />{busy ? '正在刷新…' : '刷新模型'}</button>
        </div>
        <p className="wb-help wb-model-toolbar-note">
          {isToapis
            ? '仅展示当前 Key 实际返回的模型。已适配型号可勾选显示，暂未适配型号可查看参数文档；默认型号在顶部「默认供应商」设置。'
            : '勾选控制生成页可见型号，隐藏不影响历史任务与作品；默认型号请在顶部「默认供应商」设置。'}
        </p>
      </div>
    ) : <>
      <div className="wb-model-connection"><div className="wb-current-connection">当前连接：<strong>{connection.displayName}</strong><span className={connected ? 'wb-model-state ready' : 'wb-model-state'} title={connectionMessage(connection)}><i />{connected ? '已连接' : connectionMessage(connection)}</span></div>
        {connection.routeSupported && <label className="wb-route-compact">线路<select aria-label="当前访问线路" value={connection.route || 'cn'} disabled={busy} onChange={event => void changeRoute(event.target.value as TransportRoute)}><option value="cn">CN</option><option value="com">COM</option></select></label>}
        <button type="button" aria-label="刷新模型" aria-busy={busy} disabled={busy} onClick={() => void refresh()}><RefreshCw size={18} />{busy ? '正在处理…' : '刷新模型'}</button>
      </div>
      <div className="wb-model-intro"><div className="wb-model-intro-heading"><h2>模型显示</h2><button type="button" aria-label="刷新列表" aria-busy={busy} disabled={busy} onClick={()=>void refresh()}><RefreshCw size={17}/>{busy?'正在处理…':'刷新列表'}</button></div><p>勾选后显示在生成页，取消勾选仅隐藏入口，不影响历史任务和作品。</p><small>列表来自当前连接，刷新后保留选择，新模型默认不勾选。</small><p className="wb-model-refreshed">最近成功刷新：{refreshedTime}</p><small>“未列出”表示最近成功刷新时，此连接未返回该型号，不代表平台永久删除。</small></div>
    </>}
    {isToapis && (
      <div className="wb-toapis-account-bar" aria-label="ToAPIs 账户与今日消费">
        <div className="wb-toapis-metrics">
          <div className="wb-toapis-metric"><span>账户剩余</span><strong>{accountCreditsLabel}</strong></div>
          <div className="wb-toapis-metric"><span>Key 剩余</span><strong>{keyCreditsLabel}</strong></div>
          <div className="wb-toapis-metric"><span>今日消费</span><strong>{todayUsageLabel}</strong></div>
        </div>
        <div className="wb-toapis-account-actions">
          {toapisZeroBalanceWarning && <small className="wb-warning">额度为 0（提交可能失败）</small>}
          {(toapisAccount?.balanceError || toapisAccount?.usageError) && (
            <small className="wb-warning">
              {toapisAccount.balanceError === 'AUTH_REJECTED' ? '余额查询鉴权失败' : '余额/消费暂不可用'}
            </small>
          )}
          {onRefreshToapisAccount && (
            <button type="button" aria-label="刷新余额与消费" disabled={toapisAccountLoading || !connection.hasCredential} onClick={onRefreshToapisAccount}>
              <RefreshCw size={13} />{toapisAccountLoading ? '查询中…' : '刷新余额'}
            </button>
          )}
        </div>
      </div>
    )}
    {!catalog?.displaySettings && <p className="wb-warning" role="status">正在读取当前连接的模型显示配置…</p>}
    {catalog?.refreshError && <p className="wb-warning">最近刷新未成功，当前使用上次模型清单。</p>}
    <div className={'wb-model-columns' + (visibleKinds.length === 1 ? ' wb-model-columns-single' : '')}>{visibleKinds.map(kind => {
      const title = kind === 'image' ? '图片模型' : '视频模型', Icon = kind === 'image' ? ImageIcon : Film, list = kind === 'image' ? 'imageModels' : 'videoModels', key = kind === 'image' ? 'defaultImageModel' : 'defaultVideoModel';
      const orphaned = (catalog?.models || []).filter(item=>draft[list].includes(item.model) && !classifiedModels(catalog,kind).some(entry=>entry.model===item.model));
      const allEntries = classifiedModels(catalog, kind);
      const liveEntries = isToapis ? allEntries.filter(item => item.visibility !== 'absent') : allEntries;
      const historicalEntries = isToapis ? allEntries.filter(item => item.visibility === 'absent') : [];
      const readyCount = isToapis && !connected ? 0 : liveEntries.filter(item => modelSelectable(item) && modelSubmissionEnabled(item, kind)).length;
      const priority = (item: ConnectionModels['models'][number]) => item.visibility === 'absent' ? 2 : modelSelectable(item) && modelSubmissionEnabled(item, kind) ? 0 : 1;
      const entries = liveEntries.filter(item => item.model.toLocaleLowerCase().includes(search[kind].toLocaleLowerCase())).sort((a,b)=>priority(a)-priority(b));
      const emptyLiveMessage = search[kind]
        ? '没有匹配的模型'
        : isToapis && connection.validationState === 'auth_rejected'
          ? '当前 Key 鉴权被拒绝，无法获取模型列表。'
          : isToapis && !catalog?.modelsFetchedAt && catalog?.refreshError
            ? '模型目录查询失败，请检查网络后刷新。'
            : isToapis && catalog?.modelsFetchedAt
              ? `当前 Key 未返回${kind === 'image' ? '图片' : '视频'}模型（空列表）`
              : '当前连接暂无此类模型';
      const headerSummary = isToapis && kind === 'image'
        ? `发现 ${liveEntries.length} 个（暂未适配生成）`
        : isToapis && !connected && liveEntries.length > 0
          ? `可用 0 个 / 共 ${liveEntries.length} 个（旧目录只读）`
          : `可用 ${readyCount} 个 / 共 ${liveEntries.length} 个`;
      return <section className="wb-model-card" key={kind} aria-label={title}><header><h3><Icon size={20} />{title}{isToapis && kind === 'image' && <span className="wb-badge">仅展示</span>}</h3><span>{headerSummary}</span></header>
        <label className="wb-model-search"><Search size={17} /><input aria-label={'搜索' + title} placeholder="搜索模型" value={search[kind]} onChange={event => setSearch(value => ({ ...value, [kind]: event.target.value }))} /></label>
        <div className="wb-model-table"><div className={'wb-model-table-heading' + (displayOnly ? ' wb-model-table-display-only' : '')}><span>显示</span><span>模型</span><span>状态</span>{!displayOnly && <span>默认</span>}</div>
          {entries.map((item,index) => {
            const checked = draft[list].includes(item.model), active = displayOnly ? activeDefaults?.[kind] === item.model : draft[key] === item.model, absent = item.visibility === 'absent', ready = modelSelectable(item) && modelSubmissionEnabled(item, kind);
            const isExplicitDefault = Boolean(displayOnly && explicitDefaults?.[kind] === item.model);
            const protectedDefault = Boolean(displayOnly && ((active && checked && !absent) || (isExplicitDefault && checked)));
            const closed = item.submissionReasonByKind?.[kind] === 'disabled' || kind === 'video' && catalog?.videoRules?.[item.model]?.submissionEnabled === false;
            const state = absent
              ? '未列出'
              : item.visibility === 'unknown' && !item.custom
                ? '尚未核对'
                : !connected
                  ? '需验证'
                  : closed
                    ? '已关闭'
                    : ready
                      ? (kind === 'video' ? '可使用' : '可生成')
                      : (isToapis ? '暂未适配' : '未接入');
            const stateReadyDot = connected && ready && !absent && !closed;
            const priceSummary = isToapis ? toapisPriceSummary(item, creditsPerUsd, kind) : null;
            const canViewDocs = isToapis && !absent && (item.docsAvailable || catalog?.catalogSource === 'mcp');
            return <Fragment key={item.model}>{absent&&(index===0||entries[index-1].visibility!=='absent')&&<div className="wb-model-unlisted-heading">当前连接未列出</div>}<div className={'wb-model-row'+(displayOnly?' wb-model-row-display-only':'')+(absent?' wb-model-row-unavailable':'')}>
            <label className="wb-model-check"><input type="checkbox" aria-label={'在生成页显示 ' + item.model} checked={checked} disabled={busy || !catalog?.displaySettings || !modelSelectable(item) || protectedDefault || (isToapis && !ready && !checked)} title={protectedDefault ? '当前正作为默认型号使用，请先在上方默认供应商中更换或清空后再隐藏' : isToapis && !ready ? '该型号暂未适配生成，仅展示目录与参数信息' : absent ? '当前连接未列出，不可新增选择' : undefined} onChange={event => toggle(kind,item.model,event.target.checked)} /></label>
            <div className="wb-model-name-cell">
              <span className="wb-model-name" title={item.model}>{item.model}{displayOnly && active && <span className={'wb-default-badge wb-inline-default-badge'+(!ready || !connected ? ' wb-default-unavailable' : '')}>{!connected ? '已配置·需验证' : ready ? '默认使用中' : '原默认·不可用'}</span>}</span>
              {isToapis && (
                <div className="wb-model-submeta">
                  {priceSummary && <span className="wb-model-price-tag">{priceSummary.text}</span>}
                  {canViewDocs && (
                    <button type="button" className="wb-link wb-model-docs-btn" aria-label={'查看 ' + item.model + ' 参数文档'} onClick={() => void openModelDocs(item.model)}>
                      <BookOpen size={12} />参数文档
                    </button>
                  )}
                </div>
              )}
            </div>
            <span className={'wb-model-state' + (stateReadyDot ? ' ready' : '')} title={absent?'最近成功刷新时当前连接未返回此型号，不代表平台永久删除':undefined}><i />{state}{displayOnly && absent && checked && (isExplicitDefault ? <span className="wb-inline-hint">请先在上方更换或清空默认</span> : <button type="button" className="wb-link wb-inline-remove" disabled={busy} aria-label={'移除旧选择 '+item.model} onClick={()=>toggle(kind,item.model,false)}>移除旧选择</button>)}</span>
            {!displayOnly && <div className="wb-model-row-actions">{active&&<span className={'wb-default-badge'+(!ready?' wb-default-unavailable':'')}>{ready?'默认':'原默认·不可用'}</span>}{absent&&checked?<button type="button" className="wb-link" disabled={busy} aria-label={'移除旧选择 '+item.model} onClick={()=>toggle(kind,item.model,false)}>移除旧选择</button>:!active&&checked&&ready&&item.visibility==='visible'?<button type="button" className="wb-link" disabled={busy} aria-label={'将 '+item.model+' 设为默认'} onClick={()=>{setDraft(value=>({...value,[key]:item.model}));setNotice('');}}>设为默认</button>:null}</div>}
          </div></Fragment>; })}{!entries.length && <p className="wb-model-empty">{emptyLiveMessage}</p>}
        </div>
        {isToapis && historicalEntries.length > 0 && (
          <div className="wb-model-historical-box" aria-label="历史失效项">
            <div className="wb-model-unlisted-heading">历史失效项（当前 Key 未返回，不计入上方列表）</div>
            {historicalEntries.map(item => {
              const checked = draft[list].includes(item.model);
              const isExplicitDefault = Boolean(displayOnly && explicitDefaults?.[kind] === item.model);
              return (
                <div key={item.model} className="wb-model-historical-row">
                  <span className="wb-model-name">{item.model}</span>
                  <span className="wb-badge wb-badge-warn">{isExplicitDefault ? '原默认·未列出' : '旧选择·未列出'}</span>
                  {isExplicitDefault ? (
                    <span className="wb-inline-hint">请先在上方更换或清空默认</span>
                  ) : checked ? (
                    <button type="button" className="wb-link wb-inline-remove" disabled={busy} aria-label={'移除旧选择 ' + item.model} onClick={() => toggle(kind, item.model, false)}>移除旧选择</button>
                  ) : (
                    <span className="wb-help">已移除</span>
                  )}
                </div>
              );
            })}
          </div>
        )}
        {orphaned.map(item=><div key={item.model} className="wb-model-orphan"><span>原选择已不属于此分类：{item.model}</span><button type="button" className="wb-link" disabled={busy} aria-label={'从'+title+'移除旧选择 '+item.model} onClick={()=>toggle(kind,item.model,false)}>移除旧选择</button></div>)}
        {!displayOnly && <p className="wb-help">新默认型号必须是已勾选且当前可用的模型。未列出型号不可新选；旧选择可移除，历史任务和草稿保留。{draft[key] === null && '当前未设置默认型号。'}</p>}
      </section>;
    })}</div>
    {docsModal && (
      <div className="wb-dialog-backdrop" onClick={() => setDocsModal(null)}>
        <div className="wb-dialog wb-docs-dialog" role="dialog" aria-modal="true" aria-label={docsModal.model + ' 参数文档'} onClick={event => event.stopPropagation()}>
          <div className="wb-section-heading">
            <h3>{docsModal.model} 参数文档</h3>
            <button type="button" className="wb-link" aria-label="关闭参数文档" onClick={() => setDocsModal(null)}><X size={16} />关闭</button>
          </div>
          {docsModal.loading ? (
            <p className="wb-help">正在加载参数文档…</p>
          ) : docsModal.error ? (
            <p role="alert" className="wb-error">{docsModal.error}</p>
          ) : docsModal.docs ? (
            <div className="wb-docs-content">
              <div className="wb-docs-meta">
                {docsModal.docs.language && <span className="wb-badge">语言：{docsModal.docs.language}</span>}
                {docsModal.docs.stale && <span className="wb-badge wb-badge-warn">文档可能已过期</span>}
                {docsModal.docs.sourceUrl && <small className="wb-docs-source">来源：{docsModal.docs.sourceUrl}</small>}
              </div>
              {docsModal.docs.notice && <p className="wb-warning">{docsModal.docs.notice}</p>}
              <pre className="wb-docs-markdown">{docsModal.docs.markdown || '暂无文档正文'}</pre>
              {docsModal.docs.truncated && <p className="wb-help">文档内容较长，已按安全上限截断展示。</p>}
              <p className="wb-help">文档仅供参数参考（可能由同系列型号共用），不会改变本应用的实际协议或提交能力。</p>
            </div>
          ) : null}
        </div>
      </div>
    )}
        {showPricingGroup && <label className="wb-pricing-group">图片参考价分组<select aria-label="图片参考价分组" disabled={busy || !catalog?.displaySettings} value={draft.pricingGroup || ''} onChange={event => { setDraft(value => ({ ...value, pricingGroup:event.target.value || null })); setNotice(''); }}><option value="">请选择参考价分组</option>{(catalog?.pricingGroups || []).map(group => <option key={group} value={group}>{group}</option>)}</select><small>{draft.pricingGroup ? '仅用于参考估价，实际扣费以服务结算为准。' : '请选择参考价分组，旧的中质量选择不会自动替换。'}</small></label>}
    <div className="wb-model-management"><Info size={16} /><span>分类不正确或需手动添加型号？</span><button type="button" className="wb-link" onClick={openManagement}>模型管理</button></div>
    {manage && <div ref={management} tabIndex={-1} className="wb-model-classification"><ModelCatalogSettings connection={connection} models={catalog} onModels={onModels} expanded /></div>}
    {dirty && invalidDefault && <p className="wb-warning" role="status">请为已显示的图片和视频模型明确选择可用的默认型号，或取消该类全部勾选。</p>}
    {notice && <p role="status" className={conflict ? 'wb-warning' : 'wb-help'}>{notice}</p>}
    {conflict && <button type="button" disabled={busy} onClick={() => void reload()}>重新读取已保存配置</button>}
    <footer className="wb-model-footer"><span aria-live="polite">{displayOnly ? (dirty ? '有未保存的显示更改' : '') : (dirty ? '尚未保存' : '配置已保存')}</span><div><button type="button" disabled={busy || !dirty} onClick={cancel}>取消更改</button><button type="button" className="wb-primary" disabled={busy || !dirty || conflict || invalidDefault || !catalog?.displaySettings} onClick={() => void save()}>{busy ? '正在保存…' : (displayOnly ? '保存显示设置' : '保存配置')}</button></div></footer>
  </div>;
}
