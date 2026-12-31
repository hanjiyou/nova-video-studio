import {
  videoRule,
  configuredVideo,
  validVideoParameters,
  validVideoReferences,
  validVideoSeconds,
  videoDurationHint,
  videoDefaults,
  modelHidden,
  defaultModel,
  isToapisVideoRule,
  videoAllowedResolutions,
  videoAllowedAspectRatios,
  validH3Seed,
  videoPromptLength,
  validVideoPrompt,
  toapisImageConstraintError,
} from './workbench-model-catalog';
import { sameConnectionTransport, type CapabilitySummary, type ConnectionModels, type ConnectionSummary } from './connection-client';
import type { Draft, HistoryTask } from './workbench-client';
import type { WorkbenchTaskInput } from './workbench-task-client';
import { MAX_VIDEO_REFERENCE_ASSETS, maxVideoReferenceAssets, unverifiedMultiSubmissionAllowed } from './reference-policy';
import { unverifiedImageCapability } from './image-policy';
import { workNameError } from './workbench-names';

export const generationEvidenceVerified = (capability?: CapabilitySummary) => capability?.evidenceLevel === 'historically_verified' || capability?.evidenceLevel === 'application_verified' && capability.evidence.applicationVerified === true && Array.isArray(capability.evidence.sourceIds) && capability.evidence.sourceIds.length > 0;
export const TASK_LABELS: Record<string, string> = { local_queued: '等待处理', submitting: '提交中', submission_unknown: '提交结果待核对', remote_queued: '远端排队', generating: '生成中', polling_paused: '查询已暂停', remote_completed: '等待下载', downloading: '下载中', download_failed: '下载失败', completed: '已保存到本机', failed: '失败', local_cancelled: '已取消本地等待', remote_cancelled: '远端已取消', timed_out: '超时失败' };
export const terminalTask = (status: string) => ['completed', 'failed', 'download_failed', 'local_cancelled', 'remote_cancelled', 'timed_out'].includes(status);

export interface GenerationIssue {
  code: string;
  message: string;
  action?: 'configure' | 'model' | 'prompt' | 'add-references' | 'review-references' | 'duration' | 'parameters' | 'migrate-draft';
}

export function draftSourceMismatch(draft: Draft, connection: ConnectionSummary | null): boolean {
  if (!connection) return false;
  const hasContent = Boolean(draft.prompt.trim() || draft.inputAssets.length > 0 || (draft.workName || '').trim());
  if (draft.sourceConnectionId) {
    if (draft.sourceConnectionId === connection.connectionId) return false;
    return hasContent || Boolean(draft.model);
  }
  // Persisted legacy draft (e.g. migrated from SQLite v14) with existing content but NULL sourceConnectionId
  // must require explicit migration confirmation before uploading or submitting.
  if (draft.sourceConnectionId === null && draft.revision > 0 && hasContent) {
    return true;
  }
  return false;
}

export function generationPlan(draft: Draft, connection: ConnectionSummary | null, models: ConnectionModels | null, preferredModel?: string | null) {
  if (models && connection && !sameConnectionTransport(connection, models)) models = null;
  const image = draft.mode === 'image.text';
  const model = draft.model || defaultModel(connection, models, image ? 'image' : 'video', preferredModel);
  const mode = (image && draft.inputAssets.length
    ? 'image.reference'
    : draft.mode === 'video.dual_reference' && draft.inputAssets.length > 2
      ? 'video.multi_reference'
      : draft.mode) as WorkbenchTaskInput['mode'];
  const matching = models && models.connectionVersionId === connection?.connectionVersionId
    ? models.capabilities.filter(item => item.model === model && item.mode === mode && item.baseUrl === connection?.baseUrl && item.provider === connection?.provider && item.protocol === connection?.protocol)
    : [];
  // A newer unverified scope never replaces the proven default in generic capability ranking.
  const imageControls = image ? matching.find(item => unverifiedImageCapability(item, connection)) : undefined;
  const wantsImageControls = image && (mode === 'image.reference' || Object.keys(draft.parameters).length > 0);
  const rawRule = !image ? videoRule(model, connection, models) : null;
  const rule = rawRule ? videoRule(model, connection, models, mode) : null;
  const videoConfiguration = rule ? matching.find(item => configuredVideo(item, models?.videoRuleVersion, connection)) : undefined;
  const configuredImage = imageControls?.evidence.configuredProtocol ? imageControls : undefined;
  const capability = videoConfiguration || configuredImage || (wantsImageControls ? imageControls : matching.filter(item => item.isCurrent !== false && (!image || Object.keys(item.parameters).length === 0)).sort((a, b) => Number(b.isCurrent === true) - Number(a.isCurrent === true))[0]);
  const unverifiedImage = Boolean((wantsImageControls || configuredImage) && imageControls);
  const unverifiedMulti = mode === 'video.multi_reference' && unverifiedMultiSubmissionAllowed(capability, connection);
  const sizes = imageControls ? imageControls.parameters.sizes as string[] : [];
  const qualities = imageControls ? imageControls.parameters.qualities as string[] : [];
  const parameters: Record<string, unknown> = image
    ? { ...draft.parameters }
    : Object.keys(draft.parameters).length
      ? { ...draft.parameters }
      : rule && videoConfiguration
        ? videoDefaults(model, rule, models, mode)
        : { ...(typeof capability?.parameters.seconds === 'number' ? { seconds: capability.parameters.seconds } : {}), ...(typeof capability?.parameters.size === 'string' ? { size: capability.parameters.size } : {}) };
  const isToapisVideo = isToapisVideoRule(rule);
  const maxVideoRefs = maxVideoReferenceAssets(connection?.provider, rule, mode);
  const issues: GenerationIssue[] = [];
  const add = (code: string, message: string, action?: GenerationIssue['action']) => issues.push({ code, message, ...(action ? { action } : {}) });
  const connectionReady = Boolean(connection?.hasCredential && connection.credentialState === 'ready');
  const isToapis = connection?.provider === 'toapis';
  if (!connectionReady) add('connection', '请先配置可用的连接凭据。', 'configure');
  if (connectionReady && isToapis && connection?.validationState !== 'verified') {
    add(
      'toapis-unverified',
      connection?.validationState === 'auth_rejected'
        ? '当前 ToAPIs 凭据鉴权失败，旧目录仅只读展示；请先在设置中更新并验证连接后再生成。'
        : '当前 ToAPIs 连接未通过最近验证，旧目录仅只读展示；请先在设置中重新验证后再生成。',
      'configure',
    );
  }
  if (draftSourceMismatch(draft, connection)) {
    add('provider-mismatch', `此草稿来自原连接，不会将原输入或素材静默发送到当前服务（${connection?.displayName || ''}）。请先确认迁移到当前服务，或在设置中切回原连接。`, 'migrate-draft');
  }
  if (modelHidden(models, image ? 'image' : 'video', model, connection)) add('model-hidden', '当前模型已隐藏，请选择其他模型，提示词和参考图会保留。', 'model');
  const listedModel = models?.models.find(item => item.model === model);
  if (connectionReady && (listedModel?.visibility === 'absent' || models?.modelsFetchedAt && !models.models.some(item => item.model === model && (item.visibility === 'visible' || item.visibility === 'unknown' && item.custom))))
    add('model-unavailable', '该完整型号不在当前模型列表中，请明确选择型号或刷新列表。', 'model');
  if (connectionReady && isToapis && listedModel && Array.isArray(listedModel.authorizedCategories) && !listedModel.authorizedCategories.includes(image ? 'image' : 'video'))
    add('model-unavailable', '该型号未在当前 ToAPIs 对应媒体目录中授权，禁止提交生成。', 'model');
  if (connectionReady && !model) add('model-required', '请在设置中显示可用型号，或选择一个生成模型。', 'configure');
  if (connectionReady && model && !generationEvidenceVerified(capability) && !unverifiedMulti && !unverifiedImage && !(videoConfiguration && rule?.submissionEnabled))
    add('capability', videoConfiguration && rule && !rule.submissionEnabled ? '此模型当前未开放生成。' : '此模型尚未接入生成，请选择已支持的模型。', 'model');
  if (!image && connectionReady && model && models?.videoRules && (!rawRule || rawRule.modes.includes(mode) && !rule)) add('video-configuration', '此型号尚未配置可用的视频协议，请先完成型号接入。', 'model');
  if (!image && rawRule && !rawRule.modes.includes(mode)) add('video-mode', '此型号不支持当前视频模式，请选择已配置支持的模式。', 'model');
  const count = draft.inputAssets.length;
  const expectedCount = draft.mode === 'video.text' ? 0 : draft.mode === 'video.dual_reference' || draft.mode === 'video.first_last_frame' ? 2 : 1;
  if (!image && rule && videoConfiguration && !validVideoReferences(rule, mode, draft.inputAssets)) {
    const limit = rule.referenceLimits[mode];
    if (limit && count > limit.max && (draft.mode === 'video.dual_reference' || draft.mode === 'video.multi_reference' || draft.mode === 'video.first_last_frame'))
      add('video-reference-limit', `此型号当前模式最多支持 ${limit.max} 张参考图，请明确移除多余图片。`, 'review-references');
    else if (limit && count < limit.min && count >= expectedCount)
      add('video-reference-minimum', mode === 'video.first_last_frame' ? `首尾帧模式需要恰好 2 张图片（首帧和尾帧），还需添加 ${2 - count} 张。` : `此型号当前模式至少需要 ${limit.min} 张参考图。`, 'add-references');
  }
  if (workNameError(draft.workName || '')) add('work-name', workNameError(draft.workName || ''));
  if (!draft.prompt.trim()) add('prompt', '请填写提示词。', 'prompt');
  else if (!image && rule && !validVideoPrompt(rule, draft.prompt)) {
    const countPrompt = videoPromptLength(rule, draft.prompt);
    add(
      'prompt-too-long',
      rule.promptTrimBeforeCount
        ? `提示词去首尾空白后超出 ${model} 上限（当前 ${countPrompt} / 最多 ${rule.promptMaxLength} 个字符），请精简后生成。`
        : `提示词超出 ${model} 上限（当前 ${countPrompt} / 最多 ${rule.promptMaxLength} 个字符），请精简后生成。`,
      'prompt',
    );
  }
  if (!image) {
    if (draft.mode === 'video.dual_reference') {
      if (count < 2)
        add('references-missing', '当前模式至少需要 2 张参考图，还需添加 ' + (2 - count) + ' 张（最多 ' + MAX_VIDEO_REFERENCE_ASSETS + ' 张）。', 'add-references');
      else if (count > MAX_VIDEO_REFERENCE_ASSETS)
        add('references-excess', '当前模式需要 2 张及以上参考图，应用最多 ' + MAX_VIDEO_REFERENCE_ASSETS + ' 张；请明确移除多余图片。', 'review-references');
    } else if (draft.mode === 'video.first_last_frame') {
      if (count < 2 && !issues.some(i => i.code === 'video-reference-minimum'))
        add('references-missing', '首尾帧模式需要恰好 2 张图片（首帧和尾帧），还需添加 ' + (2 - count) + ' 张。', 'add-references');
      else if (count > 2 && !issues.some(i => i.code === 'video-reference-limit'))
        add('references-excess', '首尾帧模式仅支持 2 张图片，请明确移除多余图片。', 'review-references');
    } else if (draft.mode === 'video.multi_reference') {
      const minRefs = rule?.referenceLimits?.['video.multi_reference']?.min ?? (isToapisVideo ? 1 : 3);
      const maxRefs = rule?.referenceLimits?.['video.multi_reference']?.max ?? maxVideoRefs;
      if (count < minRefs && !issues.some(i => i.code === 'video-reference-minimum'))
        add('references-missing', `当前模式至少需要 ${minRefs} 张参考图（最多 ${maxRefs} 张）。`, 'add-references');
      else if (count > maxRefs && !issues.some(i => i.code === 'video-reference-limit'))
        add('references-excess', `当前模式最多支持 ${maxRefs} 张参考图，请明确移除多余图片。`, 'review-references');
    } else {
      const expectedCount = draft.mode === 'video.text' ? 0 : 1;
      if (count !== expectedCount)
        add(count < expectedCount ? 'references-missing' : 'references-excess', '当前模式需要 ' + expectedCount + ' 张参考图。' + (count < expectedCount ? '还需添加 ' + (expectedCount - count) + ' 张。' : '请明确移除多余图片。'), count < expectedCount ? 'add-references' : 'review-references');
    }
  } else if (count > 1) {
    add('references-excess', '图片编辑每次使用 1 张参考图；已保留全部引用，请明确移除多余图片。', 'review-references');
  }
  if (draft.inputAssets.some(asset => asset.availability !== 'available'))
    add('references-unavailable', '参考图缺失或损坏，请移除后重新导入。', 'review-references');
  if (!image && (isToapisVideo || connection?.provider === 'toapis')) {
    for (const asset of draft.inputAssets) {
      if (asset.availability !== 'available') continue;
      const err = toapisImageConstraintError(asset);
      if (err) { add('toapis-image-constraint', err, 'review-references'); break; }
    }
  }
  if (image && imageControls && (Object.keys(parameters).some(key => !['size', 'quality'].includes(key)) || parameters.size !== undefined && !sizes.includes(String(parameters.size)) || parameters.quality !== undefined && !qualities.includes(String(parameters.quality))))
    add('image-parameters', '草稿保留了当前能力未确认的图片规格，请核对后明确调整。', 'parameters');
  // Without a matching capability, report that missing evidence rather than inventing parameter errors.
  if (!image && rule && videoConfiguration && !validVideoParameters(rule, parameters, mode)) {
    if (isToapisVideo) {
      const modeResolutions = videoAllowedResolutions(rule, mode);
      const modeRatios = videoAllowedAspectRatios(rule, mode);
      const seedSupported = rule.seedSupported !== false;
      if (!validVideoSeconds(rule, parameters.seconds)) {
        add('video-parameters', videoDurationHint(rule), 'duration');
      } else if (typeof parameters.resolution !== 'string' || !modeResolutions.includes(parameters.resolution)) {
        add('video-parameters', `当前型号在当前模式不支持分辨率 ${String(parameters.resolution || '未设置')}，请明确调整为 ${modeResolutions.join(' 或 ')}。`, 'parameters');
      } else if (modeRatios.length === 0 && Object.hasOwn(parameters, 'aspectRatio')) {
        add('video-parameters', '当前模式画幅跟随输入图片，草稿保留了旧画幅比例，请明确移除后生成。', 'parameters');
      } else if (modeRatios.length > 0 && !modeRatios.includes(String(parameters.aspectRatio || ''))) {
        add('video-parameters', parameters.aspectRatio === 'adaptive' && !rule.multiReferenceAdaptive
          ? `${model} 不支持自适应画幅，请明确选择具体比例。`
          : `当前型号在当前模式不支持画幅比例 ${String(parameters.aspectRatio || '未设置')}，请明确调整为 ${modeRatios.join(' / ')}。`, 'parameters');
      } else if (Object.hasOwn(parameters, 'seed') && !seedSupported) {
        add('video-parameters', `${model} 不支持随机种子，草稿保留了旧种子参数，请明确移除后生成。`, 'parameters');
      } else if (Object.hasOwn(parameters, 'seed') && !validH3Seed(parameters.seed)) {
        add('video-parameters', '随机种子必须为 0～2147483647 的整数，或留空。', 'parameters');
      } else {
        add('video-parameters', '草稿保留了当前型号不支持的参数，请核对并明确调整。', 'parameters');
      }
    } else {
      add('video-parameters', !rule.sendSize && Object.hasOwn(parameters, 'size') ? '草稿保留了旧尺寸参数，请明确移除后生成。' : videoDurationHint(rule) + (rule.sendSize ? '请核对画面尺寸。' : ''), !validVideoSeconds(rule, parameters.seconds) ? 'duration' : 'parameters');
    }
  }
  if (!image && capability && !videoConfiguration && (parameters.seconds !== capability.parameters.seconds || parameters.size !== capability.parameters.size || Object.keys(parameters).some(key => !(typeof capability.parameters.size === 'string' ? ['seconds', 'size'] : ['seconds']).includes(key))))
    add('historical-parameters', '历史规格与当前能力不一致，未自动修改，请核对草稿。', 'parameters');
  const blocked = issues[0]?.message || '';
  return { image, model, mode, capability, rule, videoConfiguration, unverifiedMulti, unverifiedImage, sizes, qualities, parameters: parameters as WorkbenchTaskInput['parameters'], issues, blocked };
}

export function reusableDraft(task: HistoryTask): Pick<Draft, 'workName' | 'model' | 'prompt' | 'parameters' | 'inputAssets'> {
  return { workName: task.workName || '', model: task.model, prompt: task.prompt, parameters: { ...task.parameters }, inputAssets: [...(task.inputAssets || [])] };
}
export const taskExecutionActive = (task: HistoryTask) => task.downloadAttempt?.active === true || (typeof task.localExecutionActive === 'boolean' ? task.localExecutionActive : !task.localOutcome && !terminalTask(task.status));
const PHASE_LABELS: Record<string,string> = {reference_upload:'上传参考图片',submitting:'提交与等待响应',receiving:'接收响应',parsing:'解析结果',remote_waiting:'远端等待',downloading:'下载结果',validating:'验证媒体',saving:'保存作品'};
export function taskStage(task: HistoryTask) {
  if(task.downloadAttempt?.active) return (task.lifecycleVersion===2&&task.downloadAttempt.attemptNumber===1?'':'下载重试 · ')+(!task.downloadAttempt.startedAt?'等待下载':PHASE_LABELS[task.phase || ''] || '下载中');
  if(!taskExecutionActive(task)) return TASK_LABELS[task.status] || '本地执行已结束';
  if(task.status==='local_queued') return task.requiresContinue?'等待明确继续':'等待处理';
  if(task.status==='submission_unknown') return '提交结果待核对（可能已计费，请手动核对）';
  if(task.status==='polling_paused') return '查询已暂停（仍计时）';
  if(task.phase==='remote_waiting') return task.remoteState==='generating'?'远端生成中':task.remoteState==='queued'?'远端排队':'远端等待';
  return PHASE_LABELS[task.phase || ''] || TASK_LABELS[task.status] || '处理中';
}
export function durationLabel(start: string | null | undefined, finish: string | null | undefined, now: number) {
  const from = start ? Date.parse(start) : NaN, to = finish ? Date.parse(finish) : now;
  if(!Number.isFinite(from) || !Number.isFinite(to) || to<from) return '未知';
  const seconds=Math.floor((to-from)/1000);return seconds<60?seconds+' 秒':Math.floor(seconds/60)+' 分 '+seconds%60+' 秒';
}
export function taskTiming(task: HistoryTask, now: number) {
  const ended=!taskExecutionActive(task) || Boolean(task.localOutcome);
  const finish=task.generationFinishedAt || task.localFinishedAt || (ended?task.completedAt:null);
  const queue=task.dispatchStartedAt?durationLabel(task.createdAt,task.dispatchStartedAt,now):task.timeoutSeconds!=null || task.status==='local_queued'?durationLabel(task.createdAt,finish,now):'未知';
  const execution=task.dispatchStartedAt?(!finish&&ended?'未知':durationLabel(task.dispatchStartedAt,finish,now)):task.upstreamTaskId || task.generationReserved?'旧记录未提供':'尚未派发';
  const retry=task.downloadAttempt;
  return {queue,execution,limit:task.timeoutSeconds!=null?task.timeoutSeconds+' 秒':'旧记录未提供',deadline:task.deadlineAt || null,download:retry?(retry.startedAt?durationLabel(retry.startedAt,retry.finishedAt,now):'等待下载'):null,downloadLimit:retry?retry.timeoutSeconds+' 秒':null};
}
export function elapsed(task: Pick<HistoryTask,'createdAt'|'completedAt'> & Partial<HistoryTask>, now: number) {
  const finish=task.localFinishedAt || task.completedAt;
  if((task.localOutcome || terminalTask(task.status || ''))&&!finish)return '未知';
  return durationLabel(task.createdAt,finish,now);
}
