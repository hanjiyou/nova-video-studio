'use client';
import { useEffect, useId, useRef, useState, type ClipboardEvent } from 'react';
import { ArrowDown, ArrowLeftRight, ArrowUp, ImagePlus, Info, Sparkles, X } from 'lucide-react';
import {
  modelOptions,
  modelHidden,
  videoRule,
  videoDefaults,
  validVideoParameters,
  videoDurationHint,
  videoPrice,
  videoPriceDetail,
  isToapisVideoRule,
  isToapisH3Rule,
  videoAllowedResolutions,
  videoAllowedAspectRatios,
  H3_SEED_MAX,
  TOAPIS_MAGI_DRIVER,
  TOAPIS_MUSE_DRIVER,
  videoPromptLength,
  toapisDynamicPrice,
  formatCreditsValue,
} from '@/lib/workbench-model-catalog';
import type { ConnectionModels, ConnectionSummary, ToapisAccountSnapshot } from '@/lib/connection-client';
import type { AssetSummary } from '@/lib/workbench-task-client';
import { Draft, DraftMode, importReference, localErrorMessage } from '@/lib/workbench-client';
import { draftSourceMismatch, generationPlan, generationEvidenceVerified } from '@/lib/workbench-generation';
import { MAX_VIDEO_REFERENCE_ASSETS, maxVideoReferenceAssets } from '@/lib/reference-policy';
import { IMAGE_QUALITY_LABELS } from '@/lib/image-policy';
import { ImagePrice } from './ImagePrice';
import { MAX_WORK_NAME_CHARACTERS, workNameLength, workNameError } from '@/lib/workbench-names';
import { VideoDurationControl } from './VideoDurationControl';
import { useWorkbenchPanelHeight } from '@/hooks/useWorkbenchPanelHeight';
import { useUpdateBlocker } from '@/hooks/useUpdateBlocker';

function videoRatio(size: string) { const [width,height] = size.split('x').map(Number); if (!width || !height) return ''; let a = width, b = height; while (b) [a,b] = [b,a % b]; return `${width/a}:${height/a}`; }
export interface SubmitBlocker { code: string; message: string; actionLabel?: string; onAction?: () => void }
export function DraftEditor({
  draft,
  connection,
  models,
  preferredModel,
  toapisAccount,
  saving,
  error,
  onChange,
  onConfigure,
  onRetry,
  onReload,
  onSubmit,
  submitting = false,
  submitDisabled = false,
  submitBlockers,
  onChooseLibrary,
  onModels,
  onImportBusyChange,
  onMigrateDraft,
}: {
  draft: Draft;
  connection: ConnectionSummary | null;
  models: ConnectionModels | null;
  preferredModel?: string | null;
  toapisAccount?: ToapisAccountSnapshot | null;
  saving: boolean;
  error?: unknown;
  onChange: (patch: Partial<Draft>) => void;
  onConfigure: () => void;
  onRetry: () => void;
  onReload: () => void;
  onSubmit?: () => void;
  submitting?: boolean;
  submitDisabled?: boolean;
  submitBlockers?: SubmitBlocker[];
  onChooseLibrary?: () => void;
  onModels?: (value: ConnectionModels) => void;
  onImportBusyChange?: (busy: boolean) => void;
  onMigrateDraft?: () => void;
}) {
  const [parameterNotice,setParameterNotice]=useState('');
  const [importing, setImporting] = useState(false), [importError, setImportError] = useState('');
  const [slowSaving, setSlowSaving] = useState(false);
  useEffect(() => {
    if (!saving) { setSlowSaving(false); return; }
    const timer = window.setTimeout(() => setSlowSaving(true), 800);
    return () => window.clearTimeout(timer);
  }, [saving]);
  const input = useRef<HTMLInputElement | null>(null), durationInput = useRef<HTMLInputElement | null>(null);
  const promptInput = useRef<HTMLTextAreaElement | null>(null), modelInput = useRef<HTMLSelectElement | null>(null);
  const referencesPanel = useRef<HTMLDivElement | null>(null), parametersPanel = useRef<HTMLDivElement | null>(null), saveError = useRef<HTMLDivElement | null>(null);
  const reasonsId = useId();
  const panel = useWorkbenchPanelHeight();
  const importBusy = useRef(false);
  useUpdateBlocker(() => importBusy.current);
  const plan = generationPlan(draft, connection, models, preferredModel), selectedModel = plan.model, capability = plan.capability;
  const image = draft.mode === 'image.text';
  const isToapisVideo = isToapisVideoRule(plan.rule);
  const isH3 = isToapisH3Rule(plan.rule);
  const firstLastDraft = draft.mode === 'video.first_last_frame';
  const multiDraft = draft.mode === 'video.dual_reference' || draft.mode === 'video.multi_reference';
  const importMode = draft.mode === 'video.dual_reference' ? 'video.dual_reference' : plan.mode;
  const providerMaxRefs = maxVideoReferenceAssets(connection?.provider, plan.rule, importMode);
  const configuredCount = plan.rule
    ? (draft.mode === 'video.dual_reference'
      ? Math.max(
          plan.rule.referenceLimits['video.dual_reference']?.max || 0,
          !plan.rule.modes || plan.rule.modes.includes('video.multi_reference') ? (plan.rule.referenceLimits['video.multi_reference']?.max || 0) : 0,
        )
      : plan.rule.referenceLimits[draft.mode]?.max || 0)
    : null;
  const count = draft.mode === 'video.text'
    ? 0
    : image
      ? 1
      : firstLastDraft
        ? 2
        : Math.min(providerMaxRefs, configuredCount ?? (multiDraft ? providerMaxRefs : 1));
  const refs = useRef(draft.inputAssets); useEffect(() => { refs.current = draft.inputAssets; }, [draft.inputAssets]);
  const referenceMode = image || draft.mode !== 'video.text' || draft.inputAssets.length > 0;
  const hiddenModel = modelHidden(models,image?'image':'video',selectedModel,connection);
  const options = modelOptions(models,image?'image':'video',selectedModel,connection);
  const visibility = models?.models.find(item => item.model === selectedModel)?.visibility;
  const providerMismatch = draftSourceMismatch(draft, connection);
  const capabilityText = plan.videoConfiguration
    ? (visibility === 'absent'
      ? '当前连接未列出此型号；草稿参数已保留，请刷新列表或明确选择其他型号。'
      : plan.rule?.submissionEnabled
        ? (isToapisVideo ? 'ToAPIs 异步视频生成；参数按所选协议与型号规则校验，未实测不代表已真实验收。' : '按当前连接的视频接口提交；所选型号的模式与参数支持情况以服务返回为准，未实测不代表已验证。')
        : '此模型当前未开放生成。')
    : plan.unverifiedImage ? '图片规格与参考图编辑尚未在当前中转实测。点击生成可能失败或计费。'
    : plan.unverifiedMulti ? '三张及以上有序参考尚未真实实测，供应商数量上限未知；点击生成会按当前顺序提交，可能失败或计费。'
    : !connection ? '连接后选择模型。预设名称仅供参考，尚未核对账户权限。'
    : visibility === 'absent' ? '该完整型号不在当前模型列表中，未自动换成其他型号。'
    : capability?.evidenceLevel === 'application_verified' && generationEvidenceVerified(capability) ? '当前服务、完整型号和此模式已通过本应用真实生成与本地媒体验证。'
    : capability?.evidenceLevel === 'historically_verified' ? '当前服务、完整型号和模式有历史协议证据；此版本尚无本应用实测登记。'
    : '此模型尚未接入生成，请选择已支持的模型。';

  async function imports(files?: FileList | File[]) {
    if (importBusy.current) return;
    importBusy.current = true; onImportBusyChange?.(true);
    setImporting(true); setImportError('');
    try {
      let assets: AssetSummary[];
      if (files) {
        const selected = Array.from(files);
        if (!selected.length) return;
        if (selected.some(file => !['image/png', 'image/jpeg'].includes(file.type))) throw Error('ASSET_TYPE_INVALID');
        if (selected.length + refs.current.length > count) { setImportError(`此草稿最多使用 ${count} 张参考图；未导入或移除任何图片。`); return; }
        assets = []; for (const file of selected) assets.push(await importReference(file));
      } else {
        const result = await window.novaDesktop?.importReferenceAssets();
        if (!result?.ok) throw Error(result?.code);
        if (result.cancelled) return;
        assets = (result.assets || []) as AssetSummary[];
      }
      if (assets.length + refs.current.length > count) { setImportError(`选图超过此草稿的 ${count} 张范围。原图已复制到受管素材目录，本次没有替换草稿引用。`); return; }
      const next = [...refs.current, ...assets];
      refs.current = next;
      onChange({ inputAssets: next });
    } catch (e) { setImportError(localErrorMessage(e)); }
    finally { importBusy.current = false; onImportBusyChange?.(false); setImporting(false); if (input.current) input.current.value = ''; }
  }
  function focus(element: HTMLElement | null) { element?.scrollIntoView?.({ behavior: 'smooth', block: 'center' }); element?.focus(); }
  function chooseModel() { focus(modelInput.current); try { modelInput.current?.showPicker?.(); } catch { /* Focus remains available on hosts without programmatic native picker support. */ } }
  function chooseReferences() {
    if (importBusy.current) return;
    if (window.novaDesktop?.importReferenceAssets) void imports();
    else input.current?.click();
  }
  function pasteReferences(event: ClipboardEvent<HTMLElement>) {
    if (!referenceMode || count === 0 || event.defaultPrevented || panel.current?.closest('fieldset:disabled')) return;
    const files = Array.from(event.clipboardData.files || []);
    const candidates = files.length ? files : Array.from(event.clipboardData.items || [])
      .filter(item => item.kind === 'file').map(item => item.getAsFile()).filter((file): file is File => file !== null);
    const images = candidates.filter(file => file.type.startsWith('image/'));
    if (!images.length) return;
    event.preventDefault();
    event.stopPropagation();
    void imports(images);
  }
  const waiting = importing || submitting;
  const blockers: SubmitBlocker[] = plan.issues.map(issue => {
    const action = issue.action === 'configure' ? { actionLabel: '配置连接', onAction: onConfigure } :
      issue.action === 'migrate-draft' && onMigrateDraft ? { actionLabel: '确认迁移到当前服务', onAction: onMigrateDraft } :
      issue.action === 'model' ? { actionLabel: '检查型号', onAction: chooseModel } :
      issue.action === 'prompt' ? { actionLabel: '去填写', onAction: () => focus(promptInput.current) } :
      issue.action === 'add-references' ? { actionLabel: draft.inputAssets.length ? '继续添加' : '添加参考图', onAction: chooseReferences } :
      issue.action === 'review-references' ? { actionLabel: '查看参考图', onAction: () => focus(referencesPanel.current) } :
      issue.action === 'duration' ? { actionLabel: '调整时长', onAction: () => focus(durationInput.current) } :
      issue.action === 'parameters' ? { actionLabel: '核对参数', onAction: () => focus(parametersPanel.current) } : {};
    return { code: issue.code, message: issue.message, ...action };
  });
  if (error) blockers.push({ code: 'save-error', message: '草稿尚未保存成功，请先处理保存问题。', actionLabel: '查看保存问题', onAction: () => focus(saveError.current) });
  if (importing) blockers.push({ code: 'importing', message: '正在导入参考图，完成后可生成。' });
  if (submitting) blockers.push({ code: 'submitting', message: '正在建立本地任务，请稍候。' });
  if (submitDisabled) blockers.push(...(submitBlockers?.length ? submitBlockers : [{ code: 'submit-disabled', message: '当前暂不能提交，请先核对本地任务状态。' }]));
  if (!onSubmit) blockers.push({ code: 'submit-unavailable', message: '生成入口尚未就绪，请稍后再试。' });
  const generationDisabled = saving || blockers.length > 0;
  const showGuidance = blockers.length > 0 && !(hiddenModel && blockers.length === 1);
  function move(index: number, direction: number) { const assets = [...draft.inputAssets]; [assets[index], assets[index + direction]] = [assets[index + direction], assets[index]]; onChange({ inputAssets: assets }); }
  function reorder(from: number, to: number) { if (!Number.isInteger(from) || from < 0 || from >= refs.current.length || from === to) return; const assets = [...refs.current]; assets.splice(to, 0, assets.splice(from, 1)[0]); onChange({ inputAssets: assets }); }
  function swapFirstLast() {
    if (draft.inputAssets.length !== 2) return;
    onChange({ inputAssets: [draft.inputAssets[1], draft.inputAssets[0]] });
  }
  const ratio = (size: string) => { const [w,h] = size.split('x').map(Number); return w === h ? 'square' : w > h ? 'landscape' : 'portrait'; };
  const setParameter = (key: string, value: string) => { const parameters = { ...draft.parameters }; if (value) parameters[key] = value; else delete parameters[key]; onChange({ parameters }); };

  const selectedModelItem = models?.models.find(item => item.model === selectedModel);
  const toapisVerified = connection?.provider !== 'toapis' || connection.validationState === 'verified';
  const hasVersionAccount = Boolean(
    toapisAccount &&
    !toapisAccount.stale &&
    connection &&
    toapisAccount.connectionVersionId === connection.connectionVersionId &&
    toapisAccount.balance !== null,
  );
  const effectiveCreditsPerUsd = hasVersionAccount
    ? (toapisAccount!.balance!.creditsPerUsd ?? null)
    : (models?.toapisCreditsPerUsd ?? null);
  const toapisDynamicQuote = isToapisVideo ? toapisDynamicPrice(selectedModelItem, plan.parameters, draft.inputAssets.length, effectiveCreditsPerUsd, 'video') : null;
  const videoPrices = selectedModelItem?.dynamicPricesByKind ? selectedModelItem.dynamicPricesByKind.video : selectedModelItem?.dynamicPrices;
  const hasStructuredPrices = Boolean(videoPrices && videoPrices.length > 0);
  const toapisStaticPriceDetail = isToapisVideo ? videoPriceDetail(plan.rule, plan.parameters, draft.inputAssets.length) : null;
  const legacyPrice = !isToapisVideo ? videoPrice(plan.rule, plan.parameters.seconds) : null;
  const toapisCreditsText = connection?.provider === 'toapis'
    ? (!toapisAccount?.balance
      ? (toapisAccount?.balanceError ? '可用积分：暂不可用' : '可用积分：未知')
      : toapisAccount.balance.key.unlimited === true
        ? `可用积分：Key 不限（账户 ${formatCreditsValue(toapisAccount.balance.account.remainCredits)}）`
        : toapisAccount.balance.key.remainCredits !== null
          ? `可用积分：Key ${formatCreditsValue(toapisAccount.balance.key.remainCredits)} · 账户 ${formatCreditsValue(toapisAccount.balance.account.remainCredits)}`
          : `可用积分：账户 ${formatCreditsValue(toapisAccount.balance.account.remainCredits)}`)
    : null;
  let toapisBalanceWarning = '';
  if (connection?.provider === 'toapis' && toapisVerified && toapisAccount?.balance) {
    const bal = toapisAccount.balance;
    if (bal.key.unlimited === false && bal.key.remainCredits === 0) {
      toapisBalanceWarning = '当前 Key 剩余积分为 0，提交可能因额度不足失败；仍可由你决定是否继续。';
    } else if (bal.account.remainCredits === 0) {
      toapisBalanceWarning = '当前账户剩余积分为 0，提交可能因额度不足失败；仍可由你决定是否继续。';
    } else if (toapisDynamicQuote?.available) {
      const available = bal.key.unlimited === true
        ? bal.account.remainCredits
        : (bal.key.remainCredits ?? bal.account.remainCredits);
      const estimated = Number(toapisDynamicQuote.creditsDisplay);
      if (typeof available === 'number' && Number.isFinite(estimated) && available < estimated) {
        toapisBalanceWarning = `当前可用积分（${formatCreditsValue(available)}）低于本次预计消耗（${toapisDynamicQuote.creditsDisplay} 积分），提交可能失败；仍可由你决定是否继续。`;
      }
    }
  }
  const toapisResolutionOptions = isToapisVideo ? videoAllowedResolutions(plan.rule, plan.mode) : [];
  const toapisRatioOptions = isToapisVideo ? videoAllowedAspectRatios(plan.rule, plan.mode) : [];
  const toapisNeedsRatio = isToapisVideo && toapisRatioOptions.length > 0;
  const toapisResolutionValue = String(plan.parameters.resolution || '');
  const toapisResolutionInvalid = isToapisVideo && (!toapisResolutionValue || !toapisResolutionOptions.includes(toapisResolutionValue));
  const toapisRatioValue = String(plan.parameters.aspectRatio || '');
  const toapisRatioInvalid = toapisNeedsRatio && (!toapisRatioValue || !toapisRatioOptions.includes(toapisRatioValue));
  const toapisSeedSupported = isToapisVideo && plan.rule?.seedSupported !== false;
  const toapisSeedUnsupportedPresent = isToapisVideo && !toapisSeedSupported && Object.hasOwn(plan.parameters, 'seed');
  const toapisFallbackResolution = toapisResolutionOptions.includes(plan.rule?.defaultResolution || '')
    ? (plan.rule?.defaultResolution || toapisResolutionOptions[0] || '')
    : (toapisResolutionOptions[0] || '');
  const promptMaxLength = !image && typeof plan.rule?.promptMaxLength === 'number' && plan.rule.promptMaxLength > 0 ? plan.rule.promptMaxLength : null;
  const promptCount = !image && promptMaxLength ? videoPromptLength(plan.rule, draft.prompt) : draft.prompt.length;
  const promptOverLimit = Boolean(promptMaxLength && promptCount > promptMaxLength);

  return <section ref={panel} className="wb-panel wb-editor" aria-label={image ? '图片草稿' : '视频草稿'} onPaste={pasteReferences}>
    <div className="wb-section-heading"><h2>创作参数</h2><span id={reasonsId + '-save-status'} aria-label="草稿保存状态" aria-busy={saving} className={error ? 'wb-error' : 'wb-help'} aria-live="polite">{error ? '草稿未保存' : saving && slowSaving ? '正在保存草稿…' : '草稿自动保存'}</span></div>
    {connection && <p className="wb-service-source">当前{image ? '图片' : '视频'}服务：<strong>{connection.displayName}</strong>（{connection.provider === 'toapis' ? 'ToAPIs' : connection.provider === 'opensosen' ? 'OpenSosen' : '自定义兼容'}）</p>}
    {providerMismatch && <div className="wb-provider-banner" role="alert">
      <Info size={18} />
      <div>
        <strong>草稿来源与当前服务不一致</strong>
        <p>此草稿保存于原连接，系统不会将原提示词或参考图静默发送到当前服务（{connection?.displayName}）。可回设置切回原连接恢复，或明确确认迁移到当前服务。</p>
      </div>
      <div className="wb-actions">
        {onMigrateDraft && <button type="button" onClick={onMigrateDraft}>确认迁移到当前服务</button>}
        <button type="button" className="wb-link" onClick={onConfigure}>去设置切回原连接</button>
      </div>
    </div>}
    <label>生成模型<select ref={modelInput} value={hiddenModel || !options.includes(selectedModel) ? '' : selectedModel} onChange={event => {
      const model=event.target.value,rule=videoRule(model,connection,models,plan.mode); if(!model || !options.includes(model))return;
      if(!image && rule) {
        if (isToapisVideoRule(rule)) {
          // Preserve incompatible ToAPIs parameters (e.g. 2K -> Lite, 4s -> H3-Max, 720p -> MAGI-2 first-last, 21:9 -> MAGI-2.5 first-frame, seed -> H3-Max/Muse) so user adjusts explicitly.
          const current = { ...plan.parameters };
          const defaults = videoDefaults(model, rule, models, plan.mode);
          const nextParameters: Draft['parameters'] = {
            ...defaults,
            ...(current.seconds !== undefined ? { seconds: current.seconds as number } : {}),
            ...(current.resolution !== undefined ? { resolution: current.resolution as string } : {}),
            ...(current.aspectRatio !== undefined ? { aspectRatio: current.aspectRatio as string } : {}),
            ...(current.seed !== undefined ? { seed: current.seed as number } : {}),
          };
          const valid = validVideoParameters(rule, nextParameters, plan.mode);
          onChange({ model, parameters: nextParameters });
          setParameterNotice(valid ? '已切换型号并保留当前参数。' : '已切换型号；不兼容的参数已原样保留，请根据下方提示明确调整。');
          return;
        }
        const parameters={...plan.parameters},preserveSize=draft.mode==='video.single_reference'&&!rule.sendSize&&Object.hasOwn(parameters,'size'); if(!rule.sendSize)delete parameters.size;else if(!parameters.size&&!rule.sizeOptional)parameters.size=rule.defaultSize || rule.sizes[0];
        const valid=validVideoParameters(rule,parameters,plan.mode),nextParameters:Draft['parameters']=valid?parameters:videoDefaults(model,rule,models,plan.mode);if(preserveSize)nextParameters.size=plan.parameters.size;
        onChange({model,parameters:nextParameters});setParameterNotice(preserveSize?'已按所选型号更新参数规则，请明确移除旧尺寸参数。':valid?'已按所选型号更新参数规则。':'原参数不适用于此型号，已使用该型号默认参数。');
      } else onChange({model});
    }}>{(hiddenModel || !options.includes(selectedModel)) && <option value="" disabled hidden>{selectedModel ? selectedModel + (hiddenModel ? ' · 已隐藏' : ' · 当前未列出') : '请选择模型'}</option>}{options.map(name => {const item=models?.models.find(item=>item.model===name);return <option key={name} value={name}>{name}{item?.visibility==='absent'&&!item.custom?' · 当前未列出':item?.custom&&item.visibility!=='visible'?' · 手动添加':!connection?' · 待配置':''}</option>;})}</select></label>
    <div className="wb-work-name"><label><span className="wb-work-name-label">作品名称 <small className="wb-help">选填</small></span><input value={draft.workName || ''} aria-invalid={Boolean(workNameError(draft.workName || ''))} aria-describedby={reasonsId + '-name-help'} onChange={event => onChange({workName:event.target.value})} placeholder="例如：镜头03_瓶身推进_近景" /></label><div className="wb-work-name-hint"><p id={reasonsId + '-name-help'} className="wb-help">给这次创作起个好记的名字，方便查找。</p><span>{workNameLength(draft.workName || '')}/{MAX_WORK_NAME_CHARACTERS}</span></div>{workNameError(draft.workName || '') && <p role="alert" className="wb-error">{workNameError(draft.workName || '')}</p>}</div>
    {hiddenModel && <div className="wb-hidden-model" role="status"><Info size={19} /><div><strong>当前模型已隐藏</strong><p>请选择其他模型，提示词和参考图会保留。</p></div><button type="button" onClick={chooseModel}>选择模型</button></div>}
    {!hiddenModel && <p className={plan.unverifiedMulti || plan.unverifiedImage ? "wb-warning" : "wb-help"}>{capabilityText}</p>}
    {image && <><label>{image ? '画面描述' : '剧情描述'}<textarea ref={promptInput} rows={8} value={draft.prompt} onChange={event => onChange({ prompt: event.target.value })} placeholder={image ? '描述你想创作的画面、光线和氛围…' : '描述镜头、人物动作与对白…'} /></label><p className="wb-character-count">{draft.prompt.length} 字</p></>}
    {image && <div ref={parametersPanel} tabIndex={-1} className="wb-image-parameters"><div className="wb-specs" role="group" aria-label="画面比例">{[['landscape','横版'],['square','方形'],['portrait','竖版']].map(([value,label]) => <button type="button" key={value} aria-pressed={Boolean(draft.parameters.size && ratio(String(draft.parameters.size)) === value)} disabled={!plan.sizes.some(size => ratio(size) === value)} onClick={() => setParameter('size', plan.sizes.find(size => ratio(size) === value)!)}>{label}</button>)}</div><div className="wb-parameter-grid"><label>图片尺寸<select value={String(draft.parameters.size || '')} disabled={!plan.sizes.length} onChange={event => setParameter('size',event.target.value)}><option value="">服务自动</option>{[...new Set([...plan.sizes,...(draft.parameters.size ? [String(draft.parameters.size)] : [])])].map(size => <option key={size} value={size}>{size}{!plan.sizes.includes(size) ? ' · 待验证' : ''}</option>)}</select></label><label>图片质量<select value={String(draft.parameters.quality || '')} disabled={!plan.qualities.length} onChange={event => setParameter('quality',event.target.value)}><option value="">自动</option>{[...new Set([...plan.qualities,...(draft.parameters.quality ? [String(draft.parameters.quality)] : [])])].map(quality => <option key={quality} value={quality}>{IMAGE_QUALITY_LABELS[quality] || quality}</option>)}</select></label></div>{plan.sizes.length ? <p className="wb-help">横版 3:2 · 方形 1:1 · 竖版 2:3；自动由模型决定。</p> : <p className="wb-help">当前模型暂不提供尺寸和质量选项。</p>}</div>}
    {referenceMode && <div ref={referencesPanel} tabIndex={0} aria-label="参考图片区域" aria-describedby={reasonsId + '-references-help'} className="wb-references" onDragOver={event => { event.preventDefault(); }} onDrop={event => { event.preventDefault(); if (!importing && event.dataTransfer.files.length) void imports(event.dataTransfer.files); }}>
      <div className="wb-section-heading">
        <h3>{firstLastDraft ? '首尾帧图片（两槽）' : isToapisVideo && draft.mode === 'video.single_reference' ? '首帧图片（1 张）' : isToapisVideo && draft.mode === 'video.multi_reference' ? `参考图片（1–${count} 张）` : `参考图片${image ? '（可选）' : ''}`}</h3>
        <span>{draft.inputAssets.length} / {count}</span>
      </div>
      {firstLastDraft && draft.inputAssets.length === 2 && (
        <div className="wb-actions"><button type="button" onClick={swapFirstLast}><ArrowLeftRight size={14} />互换首尾帧</button></div>
      )}
      <div className="wb-reference-grid">
        {draft.inputAssets.map((asset, index) => (
          <div className="wb-reference" key={asset.assetId + '-' + index} draggable={multiDraft} onDragStart={event => { event.dataTransfer.setData('application/x-nova-reference-index', String(index)); event.dataTransfer.effectAllowed = 'move'; }} onDragOver={event => event.preventDefault()} onDrop={event => { const value = event.dataTransfer.getData('application/x-nova-reference-index'); if (value !== '') { event.preventDefault(); event.stopPropagation(); reorder(Number(value),index); } }}>
            {asset.availability === 'available' ? <img draggable={false} src={asset.previewUrl} alt={`${firstLastDraft ? (index === 0 ? '首帧' : '尾帧') : `参考图 ${index + 1}`}：${asset.displayName}`} /> : <span>文件缺失或损坏</span>}
            <span className="wb-reference-number">{firstLastDraft ? (index === 0 ? '首帧' : '尾帧') : isToapisVideo && draft.mode === 'video.single_reference' ? '首帧' : index + 1}</span>
            <button className="wb-remove" type="button" aria-label={`移除${firstLastDraft ? (index === 0 ? '首帧' : '尾帧') : `参考图 ${index + 1}`}`} onClick={() => onChange({ inputAssets: draft.inputAssets.filter((_, position) => position !== index) })}><X size={15} /></button>
            <p>{asset.displayName}</p>
            {multiDraft && <div className="wb-reference-order"><button type="button" aria-label={`参考图 ${index + 1} 前移`} disabled={index === 0} onClick={() => move(index, -1)}><ArrowUp size={14} /></button><button type="button" aria-label={`参考图 ${index + 1} 后移`} disabled={index === draft.inputAssets.length - 1} onClick={() => move(index, 1)}><ArrowDown size={14} /></button></div>}
          </div>
        ))}
        {draft.inputAssets.length < count && (
          <button type="button" className="wb-upload" disabled={importing} onClick={chooseReferences}>
            <ImagePlus size={24} />
            <span>{importing ? '正在复制素材…' : firstLastDraft ? (draft.inputAssets.length === 0 ? '导入首帧图' : '导入尾帧图') : '导入参考图'}</span>
            <small>PNG / JPEG · Ctrl+V 粘贴</small>
          </button>
        )}
      </div>
      <input ref={input} type="file" accept="image/png,image/jpeg" multiple={multiDraft || firstLastDraft} hidden onChange={event => { if (event.target.files) void imports(event.target.files); }} />
      {onChooseLibrary && <button type="button" className="wb-link" onClick={onChooseLibrary}>从作品库选图</button>}
      <p id={reasonsId + '-references-help'} className="wb-help">
        支持拖入图片，也可复制图片后在此区域或描述框内按 Ctrl+V 粘贴。导入即复制到本机素材目录。移除只改变草稿引用。
        {image && '添加图片后，描述你想修改的内容。'}
        {firstLastDraft && (plan.rule?.profile === TOAPIS_MAGI_DRIVER
          ? '第 1 张固定为首帧（image_urls[0]），第 2 张固定为尾帧（last_frame_url）；与多参考模式互斥。'
          : plan.rule?.profile === TOAPIS_MUSE_DRIVER
            ? '第 1 张固定为首帧（first_frame_image），第 2 张固定为尾帧（last_frame_image）；与多参考模式互斥。'
            : '第 1 张固定为首帧（first_frame），第 2 张固定为尾帧（last_frame）；与图片参考模式互斥。')}
        {isH3 && draft.mode === 'video.multi_reference' && '纯图片参考（1–9 张），所有图片均按 reference_image 提交，双图参考不会被推断为首尾帧。第 6 张起按配置加收单张图片参考费。'}
        {isToapisVideo && !isH3 && draft.mode === 'video.multi_reference' && `纯图片多参考（1–${count} 张），所有图片均按有序 image_urls 提交，不会被推断为首尾帧。${plan.rule?.supplierMaxReferences && plan.rule.supplierMaxReferences > count ? `（官方最多 ${plan.rule.supplierMaxReferences} 张，当前受本机单任务安全上限 ${count} 张约束。）` : ''}`}
        {draft.mode === 'video.dual_reference' && `多图按显示顺序参考，不代表首尾帧锁定。本应用一次最多添加 ${MAX_VIDEO_REFERENCE_ASSETS} 张，服务实际支持数量待确认。`}
      </p>
      {!image && (isToapisVideo || connection?.provider === 'toapis') && (
        <p className="wb-warning">第三方上传告知：点击生成后，所选 PNG/JPEG 原图将上传至 ToAPIs 并生成第三方公网可访问 URL 供本次视频生成使用（不裁剪压缩原图）。单张须不超过 30,000,000 字节、宽高 256–5760 px、宽高比 0.4–2.5。</p>
      )}
    </div>}
    {importError && <p className="wb-error" role="alert">{importError}</p>}
    {!image && <>
      <label>{image ? '画面描述' : '剧情描述'}<textarea ref={promptInput} rows={8} aria-invalid={promptOverLimit} value={draft.prompt} onChange={event => onChange({ prompt: event.target.value })} placeholder={image ? '描述你想创作的画面、光线和氛围…' : '描述镜头、人物动作与对白…'} /></label>
      <p className={'wb-character-count' + (promptOverLimit ? ' wb-error' : '')}>
        {promptMaxLength
          ? `${promptCount} / ${promptMaxLength} 字${plan.rule?.promptTrimBeforeCount ? '（去首尾空白）' : ''}`
          : `${draft.prompt.length} 字`}
      </p>
      {promptOverLimit && (
        <p role="alert" className="wb-error">
          提示词超出 {selectedModel} 上限（当前 {promptCount} / 最多 {promptMaxLength} 个字符{plan.rule?.promptTrimBeforeCount ? '，去首尾空白后计算' : ''}），请精简后生成。
        </p>
      )}
    </>}
    {!image && (plan.rule && plan.videoConfiguration ? <div ref={parametersPanel} tabIndex={-1} className="wb-video-parameters">
      <VideoDurationControl key={JSON.stringify([connection?.connectionId,connection?.connectionVersionId,connection?.provider,connection?.baseUrl,connection?.route,connection?.routeRevision,selectedModel])} connection={connection} model={selectedModel} rule={plan.rule} models={models} seconds={plan.parameters.seconds} inputRef={durationInput} onChange={seconds => onChange({parameters:{...plan.parameters,seconds}})} onModels={onModels} />
      <p className="wb-help">{videoDurationHint(plan.rule)}</p>
      {isToapisVideo ? <>
        <div className="wb-parameter-grid">
          <label>输出分辨率
            <select aria-label="输出分辨率" value={toapisResolutionValue} onChange={event => { setParameterNotice(''); onChange({ parameters: { ...plan.parameters, resolution: event.target.value } }); }}>
              {toapisResolutionInvalid && toapisResolutionValue && <option value={toapisResolutionValue}>{toapisResolutionValue} · 当前模式不支持</option>}
              {toapisResolutionOptions.map(res => <option key={res} value={res}>{res}</option>)}
            </select>
          </label>
          {toapisNeedsRatio && (
            <label>画幅比例
              <select aria-label="画幅比例" value={toapisRatioValue} onChange={event => { setParameterNotice(''); onChange({ parameters: { ...plan.parameters, aspectRatio: event.target.value } }); }}>
                {toapisRatioInvalid && toapisRatioValue && <option value={toapisRatioValue}>{toapisRatioValue === 'adaptive' ? '自适应 · 当前型号不支持' : `${toapisRatioValue} · 当前模式不支持`}</option>}
                {toapisRatioOptions.map(r => <option key={r} value={r}>{r === 'adaptive' ? '自适应（adaptive）' : r === 'auto' ? '自动按参考图（auto）' : r}</option>)}
              </select>
            </label>
          )}
          {toapisSeedSupported && (
            <label>随机种子（选填）
              <input
                aria-label="随机种子（选填）"
                type="number"
                min={0}
                max={H3_SEED_MAX}
                step={1}
                placeholder="留空随机"
                value={plan.parameters.seed === undefined ? '' : String(plan.parameters.seed)}
                onChange={event => {
                  const next = { ...plan.parameters };
                  if (event.target.value === '') delete next.seed;
                  else next.seed = Number(event.target.value);
                  onChange({ parameters: next });
                }}
              />
            </label>
          )}
        </div>
        {!toapisNeedsRatio && (
          <p className="wb-help">
            画幅跟随输入图片，不发送画幅比例参数。
            {Object.hasOwn(plan.parameters, 'aspectRatio') && (
              <button type="button" onClick={() => { const next = { ...plan.parameters }; delete next.aspectRatio; onChange({ parameters: next }); setParameterNotice('已移除旧草稿的画幅比例参数。'); }}>移除旧画幅参数</button>
            )}
          </p>
        )}
        {plan.rule.singleMultiRefFollowsInputAspect && draft.mode === 'video.multi_reference' && draft.inputAssets.length === 1 && (
          <p className="wb-help">提示：{selectedModel} 仅传 1 张参考图时按单图处理并沿用输入图宽高比（忽略指定画幅）；如需按指定画幅生成，请添加 2 张及以上参考图。</p>
        )}
        {toapisSeedUnsupportedPresent && (
          <p role="alert" className="wb-error">
            {selectedModel} 不支持随机种子参数，草稿保留了旧种子（{String(plan.parameters.seed)}），请明确移除后生成。
            <button type="button" onClick={() => { const next = { ...plan.parameters }; delete next.seed; onChange({ parameters: next }); setParameterNotice('已移除旧草稿的随机种子参数。'); }}>移除旧随机种子参数</button>
          </p>
        )}
        {toapisResolutionInvalid && (
          <p role="alert" className="wb-error">
            {plan.rule.resolutions?.includes(toapisResolutionValue)
              ? `当前模式不支持 ${toapisResolutionValue} 分辨率，请明确调整。`
              : `当前型号不支持 ${toapisResolutionValue || '当前'} 分辨率，请明确调整。`}
            <button type="button" onClick={() => { onChange({ parameters: { ...plan.parameters, resolution: toapisFallbackResolution } }); setParameterNotice(`已调整为 ${toapisFallbackResolution}。`); }}>调整为 {toapisFallbackResolution}</button>
          </p>
        )}
        {toapisRatioInvalid && (
          <p role="alert" className="wb-error">
            {toapisRatioValue === 'adaptive' && !plan.rule.multiReferenceAdaptive ? `${selectedModel} 多图参考必须指定具体比例，不支持自适应。` : `当前型号在当前模式不支持画幅比例 ${toapisRatioValue || '当前值'}，请明确调整。`}
            <button type="button" onClick={() => { const fallback = toapisRatioOptions[0] || '16:9'; onChange({ parameters: { ...plan.parameters, aspectRatio: fallback } }); setParameterNotice(`已调整为 ${fallback}。`); }}>调整为 {toapisRatioOptions[0] || '16:9'}</button>
          </p>
        )}
        <p className="wb-help">
          {toapisSeedSupported
            ? `默认 ${plan.rule.defaultSeconds} 秒、${toapisFallbackResolution}；随机种子仅作可选参数，不承诺固定输出像素或可复现画质。`
            : `默认 ${plan.rule.defaultSeconds} 秒、${toapisFallbackResolution}；当前型号不支持随机种子。`}
        </p>
      </> : plan.rule.sendSize ? <><label>画面尺寸<select aria-label="视频画面尺寸" value={plan.rule.sizeOptional&&!Object.hasOwn(plan.parameters,'size')?'':plan.rule.sizes.includes(String(plan.parameters.size))?String(plan.parameters.size):'custom'} onChange={event=>{const parameters={...plan.parameters};if(event.target.value==='')delete parameters.size;else parameters.size=event.target.value==='custom'?'x':event.target.value;onChange({parameters});}}>{plan.rule.sizeOptional&&<option value="">由服务决定</option>}{plan.rule.sizes.map(size=><option key={size} value={size}>{size.replace('x',' × ')}</option>)}<option value="custom">自定义宽高</option></select></label>{Object.hasOwn(plan.parameters,'size')&&!plan.rule.sizes.includes(String(plan.parameters.size))&&<div className="wb-parameter-grid">{['宽度','高度'].map((label,index)=><label key={label}>{label}<input type="number" min="1" step="1" value={String(plan.parameters.size||'x').split('x')[index]||''} onChange={event=>{const dimensions=String(plan.parameters.size||'x').split('x');dimensions[index]=event.target.value;onChange({parameters:{...plan.parameters,size:dimensions.join('x')}});}} /></label>)}</div>}<p className="wb-help">{plan.rule.sizeOptional?'选择“由服务决定”时不发送尺寸；其他尺寸为请求候选，实际支持以服务为准。':'候选尺寸，服务支持范围仍待验证。'}</p></>:<p className="wb-help">{plan.rule.referenceSize?`请求尺寸 ${plan.rule.referenceSize.replace('x',' × ')}，实际尺寸和横竖方向由服务决定。`:'尺寸由服务决定，不传尺寸参数。'}{Object.hasOwn(plan.parameters,'size')&&<button type="button" onClick={()=>{const parameters={...plan.parameters};delete parameters.size;onChange({parameters});setParameterNotice('已移除旧草稿的尺寸参数。');}}>移除旧尺寸参数</button>}</p>}
      {!isToapisVideo && !validVideoParameters(plan.rule,plan.parameters,plan.mode)&&<p role="alert" className="wb-error">{!plan.rule.sendSize&&Object.hasOwn(plan.parameters,'size')?'请明确移除旧尺寸参数后生成。':`请输入有效的整数秒数${plan.rule.sendSize?'和正整数宽高':''}。`}</p>}
      {parameterNotice&&<p role="status" className="wb-help">{parameterNotice}</p>}
    </div>:<div ref={parametersPanel} tabIndex={-1} className="wb-specs" aria-label="视频规格">{plan.unverifiedMulti ? <><span>6 秒 · 尝试参数</span><span>1280 × 720 · 请求参数</span><small>3张及以上尚未实测，能否生成以服务返回结果为准。</small></> : generationEvidenceVerified(capability) && typeof capability?.parameters.seconds === 'number' ? <><span>{capability.parameters.seconds} 秒 · 固定</span>{typeof capability.parameters.size === 'string' ? <><span>{videoRatio(capability.parameters.size)}</span><span>{capability.parameters.size.replace('x',' × ')}</span><small>当前能力记录的固定规格</small></> : <><span>分辨率由服务决定</span><small>不传尺寸参数</small>{Object.hasOwn(draft.parameters,'size') && <button type="button" onClick={() => { const parameters = { ...draft.parameters }; delete parameters.size; onChange({ parameters }); }}>使用服务默认分辨率</button>}</>}</> : <small>此组合的规格尚未验证</small>}</div>)}
    {Boolean(error) && <div ref={saveError} tabIndex={-1} role="alert" className="wb-error">{localErrorMessage(error)}<button type="button" onClick={onRetry}>重试保存</button><button type="button" onClick={onReload}>重新读取本机草稿（放弃未保存修改）</button></div>}
    {image ? <ImagePrice connection={connection} model={selectedModel} models={models} /> : (
      <div className="wb-generation-price" aria-live="polite">
        <div className="wb-generation-price-head">
          <span>{isToapisVideo ? '本次预计消耗' : '本次预计费用'}</span>
          {toapisCreditsText && <span className="wb-toapis-credits-pill">{toapisCreditsText}</span>}
        </div>
        <strong>
          {isToapisVideo
            ? (!toapisVerified
              ? '暂不可用（需重新验证）'
              : toapisDynamicQuote?.available
                ? `${toapisDynamicQuote.creditsDisplay} 积分 · 约 ¥${toapisDynamicQuote.cnyRefDisplay}`
                : hasStructuredPrices
                  ? '暂无法估算'
                  : (toapisStaticPriceDetail ? '¥' + toapisStaticPriceDetail.display : '暂无法估算'))
            : (legacyPrice !== null ? '¥' + legacyPrice : plan.rule && plan.rule.centsPerSecond !== null ? '请输入有效时长' : '暂无法估算')}
        </strong>
        {isToapisVideo && toapisVerified && toapisDynamicQuote?.available && (
          <small>
            {toapisDynamicQuote.seconds} 秒 × {toapisDynamicQuote.perSecondCreditsDisplay} 积分/秒
            {toapisDynamicQuote.extraImages > 0 && toapisDynamicQuote.extraImageCreditsDisplay && ` + ${toapisDynamicQuote.extraImages} 张超额参考图 × ${toapisDynamicQuote.extraImageCreditsDisplay} 积分/张`}
          </small>
        )}
        {isToapisVideo && toapisVerified && !toapisDynamicQuote?.available && !hasStructuredPrices && toapisStaticPriceDetail && (
          <small>
            {String(plan.parameters.seconds)} 秒 × ¥{(toapisStaticPriceDetail.perSecondMilliYuan / 1000).toFixed(2)}/秒
            {toapisStaticPriceDetail.extraImages > 0 && ` + ${toapisStaticPriceDetail.extraImages} 张超额参考图 × ¥${(toapisStaticPriceDetail.extraImageMilliYuan / 1000).toFixed(3).replace(/0$/, '')}/张`}
          </small>
        )}
        {!isToapisVideo && plan.rule && typeof plan.rule.centsPerSecond === 'number' && legacyPrice !== null && (
          <small>{String(plan.parameters.seconds)} 秒 × ¥{(plan.rule.centsPerSecond / 100).toFixed(2)}/秒</small>
        )}
        <small>
          {isToapisVideo
            ? (!toapisVerified
              ? '当前 ToAPIs 连接未通过最近验证，上次缓存的目录与价格已失效（仅只读展示）；请先重新验证连接。'
              : toapisDynamicQuote?.available
                ? `按 ToAPIs 实时结构化价格与国内充值参考（¥0.035/积分，账户汇率 ${toapisDynamicQuote.creditsPerUsd} 积分/USD）估算，仅供参考；实际扣费以任务结算为准。`
                : hasStructuredPrices
                  ? (toapisDynamicQuote?.reason === 'missing_credits_rate'
                    ? '尚未获取到账户积分汇率，暂不按猜测汇率折算积分；请刷新余额后重试。'
                    : toapisDynamicQuote?.reason === 'missing_currency' || toapisDynamicQuote?.reason === 'unsupported_currency'
                      ? '当前型号价格币种缺失或暂不支持折算，暂不猜价；实际扣费以任务结算为准。'
                      : '当前型号存在复杂计费条件、附加收费项、缺价或分组歧义，暂不猜价；实际扣费以任务结算为准。')
                  : toapisStaticPriceDetail
                    ? `来源：本地参考快照（${plan.rule?.pricingSnapshotDate || '2026-12-29'}），未获取实时积分单价；实际扣费以任务结算为准。`
                    : '未获取到该型号的可用价格，暂不猜价；实际扣费以任务结算为准。')
            : '按配置单价估算，实际扣费以中转结算为准。'}
        </small>
        {toapisBalanceWarning && <p className="wb-warning" role="status">{toapisBalanceWarning}</p>}
      </div>
    )}
    <div className="wb-editor-footer">
      {showGuidance ? <div id={reasonsId} className="wb-generation-guidance" aria-live="polite" aria-label="生成条件"><div className="wb-guidance-title"><Info size={16} aria-hidden="true" /><span>{waiting ? '正在处理，请稍候' : '生成前还需完成'}</span></div><ul>{blockers.filter(item => item.code !== 'model-hidden').map((item, index) => <li key={item.code + '-' + index}><span>{item.message}</span>{!waiting && item.onAction && <button type="button" className="wb-guidance-action" onClick={item.onAction}>{item.actionLabel}</button>}</li>)}</ul></div> : hiddenModel ? <p className="wb-help">选择可用模型后即可生成</p> : <p className="wb-help">草稿自动保存，保存完成后可生成。点击后加入本地队列；派发会调用配置的生成服务，可能产生费用。</p>}
      {!connection?.hasCredential ? <button type="button" className="wb-primary" onClick={onConfigure}><Sparkles size={17} />配置连接后生成</button> : <button type="button" className="wb-primary" aria-describedby={[reasonsId + '-save-status', ...(showGuidance ? [reasonsId] : [])].join(' ')} disabled={generationDisabled} onClick={() => { if (!generationDisabled) onSubmit?.(); }}><Sparkles size={17} />{submitting ? '正在建立本地任务…' : image ? '生成图片' : '生成视频'}</button>}
    </div>
  </section>;
}
export const VIDEO_MODES: Array<{ mode: DraftMode; title: string }> = [
  { mode: 'video.text', title: '文生视频' },
  { mode: 'video.single_reference', title: '单图生视频' },
  { mode: 'video.dual_reference', title: '多图参考' },
];
export const TOAPIS_VIDEO_MODES: Array<{ mode: DraftMode; title: string }> = [
  { mode: 'video.text', title: '文生视频' },
  { mode: 'video.single_reference', title: '单首帧' },
  { mode: 'video.first_last_frame', title: '首尾帧' },
  { mode: 'video.multi_reference', title: '图片参考' },
];
