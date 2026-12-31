'use client';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { ConnectionForm } from './ConnectionForm';
import { ModelDisplaySettings } from './ModelDisplaySettings';
import { OutputDirectorySettings } from './DefaultSettings';
import { PurposeDefaultSettings } from './PurposeDefaultSettings';
import {
  derivePurposeDefaults,
  getConnectionModels,
  isPurposeSlotUsable,
  removeConnection,
  type ConnectionModels,
  type ConnectionSummary,
  type PurposeDefaults,
  type ToapisAccountSnapshot,
} from '@/lib/connection-client';
import { connectionMessage, localErrorMessage } from '@/lib/workbench-client';

const tabs = [['general', '通用'], ['connection', '连接与模型'], ['storage', '存储'], ['about', '关于']] as const;

function providerLabel(provider: string) {
  if (provider === 'toapis') return 'ToAPIs';
  if (provider === 'opensosen') return 'OpenSosen';
  return '自定义兼容';
}

function connectionHealth(item: ConnectionSummary): { label: string; ok: boolean } {
  if (!item.hasCredential || item.credentialState !== 'ready') return { label: '缺少凭据', ok: false };
  if (item.validationState === 'verified') return { label: '已验证', ok: true };
  if (item.validationState === 'unverified') return { label: '待验证', ok: false };
  return { label: connectionMessage(item), ok: false };
}

interface Props {
  connection: ConnectionSummary | null;
  models: ConnectionModels | null;
  connections?: ConnectionSummary[];
  purposeDefaults?: PurposeDefaults;
  modelsByConnection?: Record<string, ConnectionModels | null>;
  toapisAccountByConnection?: Record<string, ToapisAccountSnapshot | null>;
  toapisAccountLoadingByConnection?: Record<string, boolean>;
  onRefreshToapisAccount?: (connection: ConnectionSummary) => void;
  onSaved: (connection: ConnectionSummary) => void;
  onConnectionHealth?: (connection: ConnectionSummary) => void;
  onModels: (models: ConnectionModels, connectionId?: string) => void;
  onPurposeDefaultsSaved?: (defaults: PurposeDefaults, connections: ConnectionSummary[]) => void;
  onConnectionRemoved?: (connectionId: string, defaults: PurposeDefaults, connections: ConnectionSummary[]) => void;
  general: ReactNode;
  about: ReactNode;
  locateAbout?: boolean;
}

export function WorkbenchSettings({
  connection,
  models,
  connections: connectionsProp,
  purposeDefaults: defaultsProp,
  modelsByConnection: modelsMapProp,
  toapisAccountByConnection,
  toapisAccountLoadingByConnection,
  onRefreshToapisAccount,
  onSaved,
  onConnectionHealth,
  onModels,
  onPurposeDefaultsSaved,
  onConnectionRemoved,
  general,
  about,
  locateAbout = false,
}: Props) {
  const [tab, setTab] = useState<string>('connection');
  useEffect(() => { if (locateAbout) setTab('about'); }, [locateAbout]);

  const connections = useMemo(() => connectionsProp ?? (connection ? [connection] : []), [connectionsProp, connection]);
  const purposeDefaults = defaultsProp ?? derivePurposeDefaults(connection);
  const multiEnabled = Boolean(connectionsProp || onPurposeDefaultsSaved || onConnectionRemoved);

  const [selectedId, setSelectedId] = useState<string>(connection?.connectionId || connections[0]?.connectionId || '');
  const [addingNew, setAddingNew] = useState(false);
  const [displayDirty, setDisplayDirty] = useState(false);
  const [pendingSwitch, setPendingSwitch] = useState<{ type: 'select'; id: string } | { type: 'add' } | null>(null);
  const [removing, setRemoving] = useState<ConnectionSummary | null>(null);
  const [removeBusy, setRemoveBusy] = useState(false);
  const [removeError, setRemoveError] = useState('');
  const [removeNotice, setRemoveNotice] = useState('');

  const effectiveSelectedId = selectedId && connections.some(c => c.connectionId === selectedId)
    ? selectedId
    : (connection?.connectionId || connections[0]?.connectionId || '');
  const activeConn = connections.find(c => c.connectionId === effectiveSelectedId) || connection || connections[0] || null;
  const activeModels = activeConn
    ? (modelsMapProp && Object.hasOwn(modelsMapProp, activeConn.connectionId) ? modelsMapProp[activeConn.connectionId] : activeConn.connectionId === connection?.connectionId ? models : null)
    : models;

  function requestSelectConnection(nextId: string) {
    if (!addingNew && activeConn?.connectionId === nextId) return;
    if (!addingNew && displayDirty) {
      setPendingSwitch({ type: 'select', id: nextId });
      return;
    }
    setPendingSwitch(null);
    setAddingNew(false);
    setSelectedId(nextId);
  }

  function requestAddConnection() {
    if (addingNew) return;
    if (displayDirty) {
      setPendingSwitch({ type: 'add' });
      return;
    }
    setPendingSwitch(null);
    setAddingNew(true);
    setRemoveNotice('');
    setRemoveError('');
  }

  function confirmDiscardAndSwitch() {
    if (!pendingSwitch) return;
    const target = pendingSwitch;
    setPendingSwitch(null);
    setDisplayDirty(false);
    if (target.type === 'add') {
      setAddingNew(true);
      setRemoveNotice('');
      setRemoveError('');
    } else {
      setAddingNew(false);
      setSelectedId(target.id);
    }
  }

  useEffect(() => {
    if (!activeConn || activeModels) return;
    void getConnectionModels(activeConn.connectionId).then(value => onModels(value, activeConn.connectionId)).catch(() => {});
  }, [activeConn, activeModels, onModels]);

  async function confirmRemove(target: ConnectionSummary) {
    setRemoveBusy(true);
    setRemoveError('');
    setRemoveNotice('');
    try {
      const result = await removeConnection({
        connectionId: target.connectionId,
        expectedVersionId: target.connectionVersionId,
        allowActiveTasks: (target.activeTaskCount || 0) > 0,
      });
      setRemoving(null);
      setRemoveNotice(`已从列表移除连接「${target.displayName}」。历史任务与本机作品已保留。`);
      onConnectionRemoved?.(target.connectionId, result.purposeDefaults, result.connections);
    } catch (e) {
      setRemoveError(localErrorMessage(e));
    } finally {
      setRemoveBusy(false);
    }
  }

  return <section className="wb-settings-surface">
    <nav className="wb-settings-tabs" role="tablist" aria-label="设置分类">
      {tabs.map(([key, label]) => (
        <button key={key} type="button" role="tab" id={'settings-tab-' + key} aria-controls={'settings-panel-' + key} aria-selected={tab === key} onClick={() => setTab(key)}>{label}</button>
      ))}
    </nav>
    {tabs.map(([key]) => (
      <div key={key} id={'settings-panel-' + key} role="tabpanel" aria-labelledby={'settings-tab-' + key} hidden={tab !== key} className="wb-settings-tabpanel">
        {key === 'general' ? general : key === 'connection' ? <>
          {multiEnabled && connections.length > 0 && onPurposeDefaultsSaved && (
            <PurposeDefaultSettings
              connections={connections}
              purposeDefaults={purposeDefaults}
              modelsByConnection={modelsMapProp || (connection && models ? { [connection.connectionId]: models } : {})}
              onModelsLoaded={(connId, loaded) => onModels(loaded, connId)}
              onDefaultsSaved={onPurposeDefaultsSaved}
              onManageConnection={connId => requestSelectConnection(connId)}
            />
          )}
          {multiEnabled && (
            <section className="wb-panel wb-connection-list" aria-label="已保存连接列表">
              <div className="wb-section-heading wb-compact-heading">
                <div>
                  <h2>API 连接（{connections.length}）</h2>
                  <span className="wb-help wb-inline-help">点击「管理与编辑」切换下方模型显示与凭据表单；默认用途在上方保存。</span>
                </div>
                <button type="button" onClick={requestAddConnection}><Plus size={15} />添加连接</button>
              </div>
              {pendingSwitch && (
                <div role="alertdialog" aria-label="未保存的模型显示更改" className="wb-danger-zone wb-switch-guard">
                  <p>当前连接「{activeConn?.displayName || ''}」有尚未保存的模型显示更改。切换后将放弃这些勾选修改，是否继续？</p>
                  <div className="wb-actions">
                    <button type="button" onClick={() => setPendingSwitch(null)}>留在当前</button>
                    <button type="button" onClick={confirmDiscardAndSwitch}>放弃修改并切换</button>
                  </div>
                </div>
              )}
              {removeNotice && <p role="status" className="wb-notice wb-compact-notice">{removeNotice}</p>}
              {removeError && <p role="alert" className="wb-error wb-compact-notice">{removeError}</p>}
              {connections.length === 0 ? (
                <p className="wb-help">尚未保存任何连接，请在下方添加 OpenSosen 或 ToAPIs 连接。</p>
              ) : (
                <div className="wb-connection-items">
                  {connections.map(item => {
                    const selected = activeConn?.connectionId === item.connectionId && !addingNew;
                    const itemCatalog = modelsMapProp && Object.hasOwn(modelsMapProp, item.connectionId)
                      ? modelsMapProp[item.connectionId]
                      : (item.connectionId === connection?.connectionId ? models : null);
                    const imgMatches = purposeDefaults.image.connectionId === item.connectionId;
                    const vidMatches = purposeDefaults.video.connectionId === item.connectionId;
                    const imgUsable = imgMatches && isPurposeSlotUsable(item, itemCatalog, purposeDefaults.image.model, 'image');
                    const vidUsable = vidMatches && isPurposeSlotUsable(item, itemCatalog, purposeDefaults.video.model, 'video');
                    const imgConfiguredUnavailable = imgMatches && purposeDefaults.explicit && !imgUsable;
                    const vidConfiguredUnavailable = vidMatches && purposeDefaults.explicit && !vidUsable;
                    const health = connectionHealth(item);
                    return (
                      <div key={item.connectionId} className={'wb-connection-row' + (selected ? ' wb-connection-row-active' : '')}>
                        <div className="wb-connection-row-meta">
                          <strong>{item.displayName}</strong>
                          <span className="wb-badge">{providerLabel(item.provider)}</span>
                          {imgUsable && <span className="wb-badge wb-badge-purpose">生效中·默认图片</span>}
                          {imgConfiguredUnavailable && <span className="wb-badge wb-badge-warn">默认图片·不可用</span>}
                          {vidUsable && <span className="wb-badge wb-badge-purpose">生效中·默认视频</span>}
                          {vidConfiguredUnavailable && <span className="wb-badge wb-badge-warn">默认视频·不可用</span>}
                          {selected && <span className="wb-badge wb-badge-managing">当前管理</span>}
                          <span className={'wb-model-state' + (health.ok ? ' ready' : '')}><i />{health.label}</span>
                          <small className="wb-connection-url">{item.baseUrl}{item.routeSupported && item.route ? ` (${item.route.toUpperCase()})` : ''}</small>
                        </div>
                        <div className="wb-connection-row-actions">
                          <button type="button" aria-pressed={selected} onClick={() => requestSelectConnection(item.connectionId)}>管理与编辑</button>
                          <button type="button" className="wb-link" aria-label={'移除连接 ' + item.displayName} onClick={() => { setRemoving(item); setRemoveError(''); }}><Trash2 size={14} />移除</button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
              {removing && (
                <div role="alertdialog" aria-label="移除连接确认" className="wb-danger-zone">
                  <p>确认从连接列表移除「{removing.displayName}」？</p>
                  {purposeDefaults.image.connectionId === removing.connectionId && <p className="wb-warning">该连接当前是默认图片连接，移除后默认图片连接将清空（不会自动回落到其他连接）。</p>}
                  {purposeDefaults.video.connectionId === removing.connectionId && <p className="wb-warning">该连接当前是默认视频连接，移除后默认视频连接将清空（不会自动回落到其他连接）。</p>}
                  {(removing.activeTaskCount || 0) > 0 && <p className="wb-warning">该连接当前有 {removing.activeTaskCount} 个进行中的任务；移除后不会删除历史连接版本，但无法再用于新任务。</p>}
                  <p className="wb-help">所有历史任务记录、连接版本和本机作品均会保留，不会物理级联删除。</p>
                  <div className="wb-actions">
                    <button type="button" disabled={removeBusy} onClick={() => setRemoving(null)}>保留连接</button>
                    <button type="button" disabled={removeBusy} onClick={() => void confirmRemove(removing)}>{removeBusy ? '正在移除…' : '确认移除连接'}</button>
                  </div>
                </div>
              )}
            </section>
          )}
          {addingNew ? (
            <section className="wb-panel" aria-label="添加新连接">
              <h3>添加新连接</h3>
              <ConnectionForm
                key="add-new-connection"
                connection={null}
                onSaved={saved => {
                  setAddingNew(false);
                  setSelectedId(saved.connectionId);
                  onSaved(saved);
                }}
                onModels={loaded => onModels(loaded, selectedId || undefined)}
                onCancel={() => setAddingNew(false)}
              />
            </section>
          ) : <>
            {activeConn && (
              <ModelDisplaySettings
                key={activeConn.connectionId}
                connection={activeConn}
                models={activeModels}
                displayOnly={multiEnabled}
                activeDefaults={multiEnabled ? {
                  image: purposeDefaults.image.connectionId === activeConn.connectionId && (purposeDefaults.explicit || isPurposeSlotUsable(activeConn, activeModels, purposeDefaults.image.model, 'image')) ? purposeDefaults.image.model : null,
                  video: purposeDefaults.video.connectionId === activeConn.connectionId && (purposeDefaults.explicit || isPurposeSlotUsable(activeConn, activeModels, purposeDefaults.video.model, 'video')) ? purposeDefaults.video.model : null,
                } : undefined}
                explicitDefaults={multiEnabled && purposeDefaults.explicit ? {
                  image: purposeDefaults.image.connectionId === activeConn.connectionId ? purposeDefaults.image.model : null,
                  video: purposeDefaults.video.connectionId === activeConn.connectionId ? purposeDefaults.video.model : null,
                } : undefined}
                onDirtyChange={setDisplayDirty}
                onConnectionUpdated={onConnectionHealth || onSaved}
                toapisAccount={toapisAccountByConnection?.[activeConn.connectionId] ?? null}
                toapisAccountLoading={Boolean(toapisAccountLoadingByConnection?.[activeConn.connectionId])}
                onRefreshToapisAccount={activeConn.provider === 'toapis' && onRefreshToapisAccount ? () => onRefreshToapisAccount(activeConn) : undefined}
                onModels={loaded => onModels(loaded, activeConn.connectionId)}
                onSaved={onSaved}
              />
            )}
            <details className="wb-connection-editor" open={(!activeConn || !activeConn.hasCredential || activeConn.validationState !== 'verified') || undefined}>
              <summary>{activeConn ? `编辑连接凭据与地址（${activeConn.displayName}）` : '配置生成服务'}</summary>
              <ConnectionForm
                key={activeConn?.connectionId || 'new'}
                connection={activeConn}
                onSaved={saved => { setSelectedId(saved.connectionId); onSaved(saved); }}
                onModels={loaded => onModels(loaded, activeConn?.connectionId)}
              />
            </details>
          </>}
        </> : key === 'storage' ? <OutputDirectorySettings /> : about}
      </div>
    ))}
  </section>;
}
