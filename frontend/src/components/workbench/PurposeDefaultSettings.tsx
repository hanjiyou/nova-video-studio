'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import {
  getConnectionModels,
  getConnectionWorkspace,
  isPurposeSlotUsable,
  sameConnectionTransport,
  savePurposeDefaults,
  type ConnectionModels,
  type ConnectionSummary,
  type PurposeDefaults,
} from '@/lib/connection-client';
import { classifiedModels, modelSubmissionEnabled } from '@/lib/workbench-model-catalog';
import { localErrorMessage } from '@/lib/workbench-client';
import { useUpdateBlocker } from '@/hooks/useUpdateBlocker';

interface Props {
  connections: ConnectionSummary[];
  purposeDefaults: PurposeDefaults;
  modelsByConnection: Record<string, ConnectionModels | null>;
  onModelsLoaded: (connectionId: string, models: ConnectionModels) => void;
  onDefaultsSaved: (defaults: PurposeDefaults, connections: ConnectionSummary[]) => void;
  onManageConnection?: (connectionId: string) => void;
}

interface SlotEdit {
  connectionId?: string;
  model?: string;
}

interface SelectableModelOption {
  model: string;
  hiddenInDisplay: boolean;
}

function providerTag(provider: string) {
  if (provider === 'toapis') return 'ToAPIs';
  if (provider === 'opensosen') return 'OpenSosen';
  return '自定义兼容';
}

function selectableModelsFor(
  conn: ConnectionSummary | null,
  catalog: ConnectionModels | null,
  kind: 'image' | 'video',
): SelectableModelOption[] {
  if (!conn || !catalog || !sameConnectionTransport(conn, catalog)) return [];
  const display = catalog.displaySettings;
  const listKey = kind === 'image' ? 'imageModels' : 'videoModels';
  return classifiedModels(catalog, kind)
    .filter(item => item.visibility === 'visible' && modelSubmissionEnabled(item, kind))
    .map(item => ({
      model: item.model,
      hiddenInDisplay: Boolean(display && display.revision > 0 && !display[listKey].includes(item.model)),
    }));
}

export function PurposeDefaultSettings({
  connections,
  purposeDefaults,
  modelsByConnection,
  onModelsLoaded,
  onDefaultsSaved,
  onManageConnection,
}: Props) {
  const [edits, setEdits] = useState<{ image: SlotEdit; video: SlotEdit }>({ image: {}, video: {} });
  const [cancelledAuto, setCancelledAuto] = useState(false);
  const [syncedRevisionKey, setSyncedRevisionKey] = useState(() =>
    JSON.stringify([purposeDefaults.revision, purposeDefaults.explicit]),
  );
  const [loadErrorByConn, setLoadErrorByConn] = useState<Record<string, string>>({});
  const inFlightCatalogs = useRef(new Set<string>());
  const [busy, setBusy] = useState(false);
  const [noticeState, setNoticeState] = useState<{ text: string; rev: number; kind: 'saved' | 'other' } | null>(null);
  const [error, setError] = useState('');
  const [conflict, setConflict] = useState(false);

  const revisionKey = JSON.stringify([purposeDefaults.revision, purposeDefaults.explicit]);
  const hasManualEdits =
    edits.image.connectionId !== undefined ||
    edits.image.model !== undefined ||
    edits.video.connectionId !== undefined ||
    edits.video.model !== undefined;

  if (revisionKey !== syncedRevisionKey) {
    setSyncedRevisionKey(revisionKey);
    if (!hasManualEdits) {
      setCancelledAuto(false);
    }
  }

  const applicableByKind = {
    image: connections.filter(c => c.supportsImage !== false && c.provider !== 'toapis'),
    video: connections.filter(c => c.supportsVideo !== false),
  };

  function resolveSlot(kind: 'image' | 'video') {
    const applicable = applicableByKind[kind];
    const verifiedApplicable = applicable.filter(
      c => c.hasCredential && c.credentialState === 'ready' && c.validationState === 'verified',
    );
    const edit = edits[kind];
    const savedSlot = purposeDefaults[kind];
    const savedConn = savedSlot.connectionId ? connections.find(c => c.connectionId === savedSlot.connectionId) || null : null;
    const savedConnApplicable = Boolean(savedConn && applicable.some(c => c.connectionId === savedConn.connectionId));

    let connId = '';
    let connPreselected = false;
    if (edit.connectionId !== undefined) {
      connId = edit.connectionId;
    } else if (savedSlot.connectionId && (savedConnApplicable || purposeDefaults.explicit)) {
      // Preserve explicit saved connection identity even if its preset changed to no longer support this purpose.
      connId = savedSlot.connectionId;
    } else if (!purposeDefaults.explicit && !cancelledAuto && verifiedApplicable.length === 1) {
      connId = verifiedApplicable[0].connectionId;
      connPreselected = true;
    }

    const applicableConn = connId ? applicable.find(c => c.connectionId === connId) || null : null;
    const conn = applicableConn || (connId && connId === savedSlot.connectionId ? savedConn : null);
    const unsupportedPurpose = Boolean(connId && !applicableConn);
    const rawCatalog = conn && !unsupportedPurpose ? modelsByConnection[conn.connectionId] ?? null : null;
    const catalog = conn && !unsupportedPurpose && rawCatalog && sameConnectionTransport(conn, rawCatalog) ? rawCatalog : null;
    const loadError = conn && !unsupportedPurpose && !catalog ? loadErrorByConn[conn.connectionId] || '' : '';
    const loading = Boolean(conn && !unsupportedPurpose && !catalog && !loadError);
    const options = unsupportedPurpose ? [] : selectableModelsFor(conn, catalog, kind);

    const credentialMissing = Boolean(conn && !unsupportedPurpose && (!conn.hasCredential || conn.credentialState !== 'ready'));
    const unverified = Boolean(conn && !unsupportedPurpose && !credentialMissing && conn.validationState !== 'verified');
    const readyForModels = Boolean(conn && !unsupportedPurpose && !credentialMissing && !unverified && catalog);

    let model = '';
    let modelPreselected = false;
    if (unsupportedPurpose) {
      model = connId === savedSlot.connectionId ? (savedSlot.model || '') : '';
    } else if (conn) {
      if (edit.model !== undefined) {
        model = edit.model;
      } else if (edit.connectionId !== undefined) {
        if (readyForModels) {
          if (options.length === 1) {
            model = options[0].model;
            modelPreselected = true;
          } else if (options.length > 1) {
            const defKey = kind === 'image' ? 'defaultImageModel' : 'defaultVideoModel';
            const savedDef = catalog?.displaySettings?.[defKey] || '';
            const preferred =
              options.find(o => o.model === savedDef && !o.hiddenInDisplay) ||
              options.find(o => !o.hiddenInDisplay) ||
              options[0];
            model = preferred?.model || '';
            modelPreselected = Boolean(model);
          }
        }
      } else {
        const baseModel = savedSlot.connectionId === conn.connectionId ? (savedSlot.model || '') : '';
        if (purposeDefaults.explicit && baseModel) {
          // NEVER silently replace an explicit saved default when it becomes absent/unavailable.
          model = baseModel;
        } else if (baseModel && (!readyForModels || options.some(o => o.model === baseModel))) {
          model = baseModel;
        } else if (!purposeDefaults.explicit && !cancelledAuto && readyForModels && options.length === 1) {
          model = options[0].model;
          modelPreselected = true;
        } else if (baseModel) {
          model = baseModel;
        }
      }
    }

    const selectedOption = unsupportedPurpose ? null : options.find(o => o.model === model) || null;
    const hiddenInDisplay = Boolean(!unsupportedPurpose && selectedOption?.hiddenInDisplay);
    const unavailableSavedModel = Boolean(conn && !unsupportedPurpose && readyForModels && model && !selectedOption);
    const matchesSaved = connId === (savedSlot.connectionId || '') && model === (savedSlot.model || '');
    const slotUsable = !unsupportedPurpose && isPurposeSlotUsable(conn, catalog, model, kind);
    const valid = !connId || (!unsupportedPurpose && readyForModels && Boolean(selectedOption));

    return {
      kind,
      applicable,
      connId,
      conn,
      unsupportedPurpose,
      catalog,
      loading,
      loadError,
      options,
      credentialMissing,
      unverified,
      readyForModels,
      model,
      connPreselected,
      modelPreselected,
      selectedOption,
      hiddenInDisplay,
      unavailableSavedModel,
      matchesSaved,
      slotUsable,
      valid,
    };
  }

  const imageSlot = resolveSlot('image');
  const videoSlot = resolveSlot('video');

  const dirty = !imageSlot.matchesSaved || !videoSlot.matchesSaved;
  const hasPendingPreselect =
    (!purposeDefaults.explicit && Boolean(imageSlot.connId || videoSlot.connId)) ||
    imageSlot.connPreselected ||
    imageSlot.modelPreselected ||
    videoSlot.connPreselected ||
    videoSlot.modelPreselected ||
    imageSlot.hiddenInDisplay ||
    videoSlot.hiddenInDisplay;
  const canSave = !busy && (dirty || hasPendingPreselect) && imageSlot.valid && videoSlot.valid;
  const canCancel = !busy && (dirty || hasManualEdits || imageSlot.connPreselected || imageSlot.modelPreselected || videoSlot.connPreselected || videoSlot.modelPreselected);
  const slotBlocker = (slot: ReturnType<typeof resolveSlot>, label: string) => {
    if (slot.valid) return '';
    if (slot.unsupportedPurpose) return `${label}原默认连接当前不支持${label}生成`;
    if (slot.unavailableSavedModel) return `${label}默认「${slot.model}」当前不可用`;
    if (slot.unverified || slot.credentialMissing) return `默认${label}连接未通过验证`;
    return '';
  };
  const saveBlockerText = (dirty || hasPendingPreselect) && !canSave && !busy && (!imageSlot.valid || !videoSlot.valid)
    ? [slotBlocker(imageSlot, '图片'), slotBlocker(videoSlot, '视频')].filter(Boolean).join('；')
    : '';

  useUpdateBlocker(() => dirty || busy);

  const retryCatalogFor = useCallback((connId: string) => {
    setLoadErrorByConn(prev => {
      if (!prev[connId]) return prev;
      const next = { ...prev };
      delete next[connId];
      return next;
    });
    if (inFlightCatalogs.current.has(connId)) return;
    inFlightCatalogs.current.add(connId);
    void getConnectionModels(connId)
      .then(value => {
        onModelsLoaded(connId, value);
      })
      .catch(err => {
        setLoadErrorByConn(prev => ({ ...prev, [connId]: localErrorMessage(err) }));
      })
      .finally(() => {
        inFlightCatalogs.current.delete(connId);
      });
  }, [onModelsLoaded]);

  const fetchImageConnId = imageSlot.unsupportedPurpose ? '' : imageSlot.connId;
  const fetchVideoConnId = videoSlot.unsupportedPurpose ? '' : videoSlot.connId;

  useEffect(() => {
    for (const connId of [fetchImageConnId, fetchVideoConnId]) {
      if (!connId) continue;
      const conn = connections.find(c => c.connectionId === connId);
      if (!conn || !conn.hasCredential || conn.credentialState !== 'ready' || conn.validationState !== 'verified') continue;
      const existing = modelsByConnection[connId];
      if (existing && sameConnectionTransport(conn, existing)) continue;
      if (loadErrorByConn[connId] || inFlightCatalogs.current.has(connId)) continue;
      inFlightCatalogs.current.add(connId);
      void getConnectionModels(connId)
        .then(value => {
          onModelsLoaded(connId, value);
        })
        .catch(err => {
          setLoadErrorByConn(prev => ({ ...prev, [connId]: localErrorMessage(err) }));
        })
        .finally(() => {
          inFlightCatalogs.current.delete(connId);
        });
    }
  }, [fetchImageConnId, fetchVideoConnId, connections, modelsByConnection, loadErrorByConn, onModelsLoaded]);

  function onSelectConnection(kind: 'image' | 'video', nextConnId: string) {
    setError('');
    setNoticeState(null);
    setConflict(false);
    setCancelledAuto(false);
    setEdits(prev => ({
      ...prev,
      [kind]: { connectionId: nextConnId, model: nextConnId ? undefined : '' },
    }));
  }

  function onSelectModel(kind: 'image' | 'video', nextModel: string) {
    setError('');
    setNoticeState(null);
    setConflict(false);
    setCancelledAuto(false);
    setEdits(prev => ({
      ...prev,
      [kind]: { ...prev[kind], model: nextModel },
    }));
  }

  function onCancel() {
    setEdits({ image: {}, video: {} });
    setCancelledAuto(true);
    setError('');
    setConflict(false);
    setNoticeState({ text: '已恢复已保存的默认设置。', rev: purposeDefaults.revision, kind: 'other' });
  }

  async function save() {
    if (!canSave) return;
    // Defense-in-depth payload guard: never silently clear an explicit saved default without explicit user clear ('').
    for (const slot of [imageSlot, videoSlot]) {
      if (!slot.valid || slot.unsupportedPurpose) return;
      if (purposeDefaults.explicit && purposeDefaults[slot.kind].connectionId && !slot.connId && edits[slot.kind].connectionId !== '') {
        return;
      }
    }
    setBusy(true);
    setError('');
    setNoticeState(null);
    setConflict(false);
    try {
      const enabledHiddenNames = [
        imageSlot.hiddenInDisplay ? imageSlot.model : null,
        videoSlot.hiddenInDisplay ? videoSlot.model : null,
      ].filter((name): name is string => Boolean(name));

      const result = await savePurposeDefaults({
        expectedRevision: purposeDefaults.revision,
        imageConnectionId: imageSlot.connId || null,
        imageModel: imageSlot.connId ? (imageSlot.model || null) : null,
        videoConnectionId: videoSlot.connId || null,
        videoModel: videoSlot.connId ? (videoSlot.model || null) : null,
        ...(imageSlot.conn ? { expectedImageVersionId: imageSlot.conn.connectionVersionId } : {}),
        ...(videoSlot.conn ? { expectedVideoVersionId: videoSlot.conn.connectionVersionId } : {}),
        ...(imageSlot.catalog?.displaySettings ? { expectedImageDisplayRevision: imageSlot.catalog.displaySettings.revision } : {}),
        ...(videoSlot.catalog?.displaySettings ? { expectedVideoDisplayRevision: videoSlot.catalog.displaySettings.revision } : {}),
        ...(imageSlot.hiddenInDisplay ? { enableHiddenImageModel: true } : {}),
        ...(videoSlot.hiddenInDisplay ? { enableHiddenVideoModel: true } : {}),
      });
      setEdits({ image: {}, video: {} });
      setCancelledAuto(false);
      onDefaultsSaved(result.purposeDefaults, result.connections);
      setNoticeState({
        rev: result.purposeDefaults.revision,
        kind: 'saved',
        text: enabledHiddenNames.length
          ? `默认设置已保存，并同步显示：${enabledHiddenNames.join('、')}。`
          : '默认设置已保存。',
      });
    } catch (e) {
      const code = e instanceof Error ? e.message : '';
      if (['PURPOSE_DEFAULTS_CONFLICT', 'CONNECTION_VERSION_CONFLICT', 'MODEL_DISPLAY_CONFLICT'].includes(code)) {
        setConflict(true);
      }
      setError(localErrorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function reload() {
    setBusy(true);
    setError('');
    try {
      const workspace = await getConnectionWorkspace();
      setEdits({ image: {}, video: {} });
      setCancelledAuto(false);
      setConflict(false);
      onDefaultsSaved(workspace.purposeDefaults, workspace.connections);
      for (const cid of new Set([
        workspace.purposeDefaults.image.connectionId,
        workspace.purposeDefaults.video.connectionId,
        imageSlot.connId || null,
        videoSlot.connId || null,
      ])) {
        if (cid && workspace.connections.some(c => c.connectionId === cid)) {
          retryCatalogFor(cid);
        }
      }
      setNoticeState({ rev: workspace.purposeDefaults.revision, kind: 'other', text: '已重新读取最新默认设置。' });
    } catch (e) {
      setError(localErrorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  function renderSlot(slot: ReturnType<typeof resolveSlot>, title: string, connLabel: string, modelLabel: string) {
    const kindLabel = slot.kind === 'image' ? '图片' : '视频';
    let placeholder = '请选择默认型号';
    if (!slot.connId) placeholder = slot.kind === 'image' ? '未选择图片连接' : '未选择视频连接';
    else if (slot.unsupportedPurpose) placeholder = `原连接不支持${kindLabel}`;
    else if (slot.credentialMissing) placeholder = '请先在下方填写 API Key';
    else if (slot.unverified) placeholder = '请先在下方测试并验证连接';
    else if (slot.loading) placeholder = '正在加载可用模型…';
    else if (slot.loadError) placeholder = '模型列表加载失败';
    else if (slot.options.length === 0) placeholder = '该连接暂无可用型号';

    let hintText = '';
    let hintClass = 'wb-help wb-slot-hint';
    if (slot.connId) {
      if (slot.unsupportedPurpose) {
        hintText = `原默认连接${slot.conn ? `「${slot.conn.displayName}」` : ''}不支持${kindLabel}，请换选支持的连接或主动清空。`;
        hintClass = 'wb-warning wb-slot-hint';
      } else if (slot.credentialMissing) {
        hintText = '所选连接缺少可用凭据，请先在下方编辑并保存 Key。';
        hintClass = 'wb-warning wb-slot-hint';
      } else if (slot.unverified) {
        hintText = slot.conn?.validationState === 'auth_rejected'
          ? '所选连接凭据验证失败（已拒绝），请先在下方重新验证或清空此默认。'
          : '所选连接尚未验证通过，请先在下方检测连接或清空此默认。';
        hintClass = 'wb-warning wb-slot-hint';
      } else if (slot.loadError) {
        hintText = `模型目录读取失败：${slot.loadError}`;
        hintClass = 'wb-error wb-slot-hint';
      } else if (slot.unavailableSavedModel) {
        hintText = `原默认「${slot.model}」已未列出或不可用，请先主动更换型号或清空后再保存。`;
        hintClass = 'wb-warning wb-slot-hint';
      } else if (slot.readyForModels && slot.options.length === 0) {
        hintText = `当前连接暂无已接入且可用的${kindLabel}型号。`;
        hintClass = 'wb-warning wb-slot-hint';
      } else if (slot.hiddenInDisplay && slot.model) {
        hintText = `保存后同步显示「${slot.model}」`;
        hintClass = 'wb-slot-hint wb-slot-hint-accent';
      } else if ((slot.connPreselected || slot.modelPreselected) && slot.model) {
        hintText = `已预选「${slot.model}」，点击保存后生效。`;
        hintClass = 'wb-slot-hint wb-slot-hint-accent';
      }
    }

    return (
      <div className="wb-purpose-card">
        <div className="wb-purpose-card-head">
          <h3>{title}</h3>
          {slot.conn && !slot.unsupportedPurpose && (slot.connPreselected || slot.modelPreselected) && (
            <span className="wb-badge wb-badge-pending">已预选·待保存</span>
          )}
          {slot.connId && !slot.connPreselected && !slot.modelPreselected && slot.matchesSaved && purposeDefaults.explicit && (
            slot.slotUsable
              ? <span className="wb-badge wb-badge-active">生效中</span>
              : <span className="wb-badge wb-badge-warn">
                  {slot.unsupportedPurpose ? '原连接不支持' : slot.credentialMissing || slot.unverified ? '已配置·需验证' : '原默认·不可用'}
                </span>
          )}
        </div>
        <div className="wb-purpose-fields">
          <label>
            {connLabel}
            <select
              aria-label={connLabel}
              disabled={busy}
              value={slot.connId}
              onChange={event => onSelectConnection(slot.kind, event.target.value)}
            >
              <option value="">暂不配置（清空）</option>
              {slot.unsupportedPurpose && slot.connId && (
                <option value={slot.connId}>
                  {slot.conn ? `${slot.conn.displayName}（${providerTag(slot.conn.provider)} · 不支持${kindLabel}）` : `原默认连接 · 不支持${kindLabel}`}
                </option>
              )}
              {slot.applicable.map(conn => (
                <option key={conn.connectionId} value={conn.connectionId}>
                  {conn.displayName}（{providerTag(conn.provider)}）
                </option>
              ))}
            </select>
          </label>
          <label>
            {modelLabel}
            <select
              aria-label={modelLabel}
              disabled={busy || !slot.connId || slot.unsupportedPurpose || !slot.readyForModels || (slot.options.length === 0 && !slot.unavailableSavedModel)}
              value={slot.model}
              onChange={event => onSelectModel(slot.kind, event.target.value)}
            >
              <option value="">{placeholder}</option>
              {slot.model && !slot.options.some(o => o.model === slot.model) && (
                <option value={slot.model}>
                  {slot.unsupportedPurpose ? `${slot.model} · 原连接不支持${kindLabel}` : `${slot.model} · 当前未列出`}
                </option>
              )}
              {slot.options.map(item => (
                <option key={item.model} value={item.model}>
                  {item.hiddenInDisplay ? `${item.model}（已隐藏）` : item.model}
                </option>
              ))}
            </select>
          </label>
        </div>
        {hintText && (
          <div className={hintClass}>
            <span>{hintText}</span>
            {slot.loadError && slot.conn && (
              <button type="button" className="wb-link" disabled={busy} onClick={() => retryCatalogFor(slot.conn!.connectionId)}>
                <RefreshCw size={13} />重试加载
              </button>
            )}
            {(slot.unsupportedPurpose || slot.credentialMissing || slot.unverified) && slot.conn && onManageConnection && (
              <button type="button" className="wb-link" disabled={busy} onClick={() => onManageConnection(slot.conn!.connectionId)}>
                定位该连接
              </button>
            )}
          </div>
        )}
      </div>
    );
  }

  const hasAnyExplicitConfigured = purposeDefaults.explicit && Boolean(purposeDefaults.image.connectionId || purposeDefaults.video.connectionId);
  const allConfiguredUsable = (!purposeDefaults.image.connectionId || imageSlot.slotUsable) && (!purposeDefaults.video.connectionId || videoSlot.slotUsable);
  const anyConfiguredBroken =
    (Boolean(purposeDefaults.image.connectionId) && (!imageSlot.conn || imageSlot.unsupportedPurpose || imageSlot.credentialMissing || imageSlot.unverified || imageSlot.unavailableSavedModel)) ||
    (Boolean(purposeDefaults.video.connectionId) && (!videoSlot.conn || videoSlot.unsupportedPurpose || videoSlot.credentialMissing || videoSlot.unverified || videoSlot.unavailableSavedModel));
  if (noticeState && noticeState.kind === 'saved' && (noticeState.rev !== purposeDefaults.revision || anyConfiguredBroken || dirty)) {
    setNoticeState(null);
  }
  const notice = noticeState && noticeState.rev === purposeDefaults.revision && (noticeState.kind !== 'saved' || (!anyConfiguredBroken && !dirty))
    ? noticeState.text
    : '';
  const statusText = dirty
    ? '尚未保存'
    : hasPendingPreselect
      ? '待确认保存'
      : hasAnyExplicitConfigured
        ? (allConfiguredUsable ? '已生效' : '部分不可用')
        : '未设置';
  const statusPillClass =
    dirty || hasPendingPreselect
      ? 'wb-status-pill wb-status-pill-pending'
      : hasAnyExplicitConfigured
        ? (allConfiguredUsable ? 'wb-status-pill wb-status-pill-ok' : 'wb-status-pill wb-status-pill-warn')
        : 'wb-status-pill';

  return (
    <section className="wb-panel wb-purpose-defaults" aria-label="默认图片与视频供应商">
      <div className="wb-section-heading wb-compact-heading">
        <div>
          <h2>默认供应商</h2>
          <span className="wb-help wb-inline-help">按图片、视频分别指定默认连接与型号，一次保存生效；支持只配置其中一项。</span>
        </div>
        <span className={statusPillClass}>
          {statusText}
        </span>
      </div>
      <div className="wb-purpose-grid">
        {renderSlot(imageSlot, '图片生成', '默认图片连接', '默认图片型号')}
        {renderSlot(videoSlot, '视频生成', '默认视频连接', '默认视频型号')}
      </div>
      {saveBlockerText && <p role="alert" className="wb-warning wb-compact-notice">无法保存：{saveBlockerText}。请主动更换、重新验证或清空该项后再保存，系统不会自动替换。</p>}
      {notice && <p role="status" className="wb-notice wb-compact-notice">{notice}</p>}
      {error && <p role="alert" className="wb-error wb-compact-notice">{error}</p>}
      <div className="wb-actions wb-purpose-actions">
        {conflict && <button type="button" disabled={busy} onClick={() => void reload()}>重新读取默认设置</button>}
        <button type="button" disabled={!canCancel} onClick={onCancel}>取消修改</button>
        <button type="button" className="wb-primary" disabled={!canSave} onClick={() => void save()}>
          {busy ? '正在保存…' : '保存默认设置'}
        </button>
      </div>
    </section>
  );
}
