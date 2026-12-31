import rules from '../../../backend/connections/model-rules.json';
import toapisRules from '../../../backend/connections/toapis-h3-rules.json';
import { classify } from '../../../backend/connections/model-catalog';
import {
  TOAPIS_H3_DRIVER,
  TOAPIS_MAGI_DRIVER,
  TOAPIS_MUSE_DRIVER,
  TOAPIS_VIDEO_DRIVERS,
  H3_SEED_MAX,
  isToapisVideoDriver,
  videoRule as resolveVideoRule,
  ruleForMode,
  validParameters,
  validReferences,
  validSeed,
  promptLengthForRule,
  validPrompt,
  allowedResolutions,
  defaultResolutionForMode,
  allowedAspectRatios,
  defaultAspectRatioForMode,
  estimateVideoPrice,
  videoRuleVersionForScope,
} from '../../../backend/connections/video-rules';
import {
  CNY_PER_CREDIT_REF,
  DEFAULT_CREDITS_PER_USD,
  estimateToapisDynamicPrice,
  summarizeToapisPrices,
} from '../../../backend/connections/toapis-pricing';
import { sameConnectionTransport, type ConnectionModels, type ConnectionSummary, type CapabilitySummary } from './connection-client';
import type { AssetSummary } from './workbench-task-client';

export interface ToapisPricingConfig {
  currency: 'CNY';
  milliYuanPerSecondByResolution: Record<string, number>;
  freeReferenceImages: number;
  extraImageMilliYuan: number;
}
export type VideoRule = {
  profile: string;
  modes: string[];
  referenceLimits: Record<string, { min: number; max: number }>;
  minSeconds: number;
  maxSeconds: number | null;
  defaultSeconds: number;
  sendSize: boolean;
  sizeOptional?: boolean;
  sizes: string[];
  defaultSize: string | null;
  referenceSize?: string;
  centsPerSecond: number | null;
  submissionEnabled: boolean;
  modeProfiles?: Record<string, VideoRule>;
  resolutions?: string[];
  resolutionsByMode?: Record<string, string[]>;
  defaultResolution?: string;
  wireResolution?: Record<string, string>;
  aspectRatios?: string[];
  aspectRatiosByMode?: Record<string, string[]>;
  defaultAspectRatioByMode?: Record<string, string>;
  multiReferenceAdaptive?: boolean;
  defaultMultiAspectRatio?: string;
  defaultTextAspectRatio?: string;
  singleMultiRefFollowsInputAspect?: boolean;
  supplierMaxReferences?: number;
  promptMaxLength?: number | null;
  promptTrimBeforeCount?: boolean;
  seedSupported?: boolean;
  pricing?: ToapisPricingConfig | null;
  pricingVersion?: string;
  pricingSnapshotDate?: string;
};
export interface VideoPriceDetail {
  currency: string;
  display: string;
  totalMilliYuan: number;
  perSecondMilliYuan: number;
  extraImages: number;
  extraImageMilliYuan: number;
  extraImageTotalMilliYuan: number;
  pricingVersion: string;
  pricingSnapshotDate: string | null;
}

export const isToapisVideoRule = (rule: VideoRule | null | undefined): boolean => Boolean(rule && isToapisVideoDriver(rule.profile));
export const isToapisH3Rule = (rule: VideoRule | null | undefined): boolean => rule?.profile === TOAPIS_H3_DRIVER;
export const videoAllowedResolutions = (rule: VideoRule | null | undefined, mode?: string): string[] => allowedResolutions(rule, mode);
export const videoAllowedAspectRatios = (rule: VideoRule | null | undefined, mode: string): string[] => allowedAspectRatios(rule, mode);
export const h3AspectRatios = (rule: VideoRule | null | undefined, mode: string): string[] => allowedAspectRatios(rule, mode);
export const validH3Seed = (seed: unknown): seed is number => validSeed(seed);
export const videoPromptLength = (rule: VideoRule | null | undefined, prompt: string): number => promptLengthForRule(rule, prompt);
export const validVideoPrompt = (rule: VideoRule | null | undefined, prompt: string): boolean => validPrompt(rule, prompt);
export { TOAPIS_H3_DRIVER, TOAPIS_MAGI_DRIVER, TOAPIS_MUSE_DRIVER, TOAPIS_VIDEO_DRIVERS, H3_SEED_MAX, toapisRules, CNY_PER_CREDIT_REF, DEFAULT_CREDITS_PER_USD };

export type ToapisDynamicPriceResult =
  | {
      available: true;
      source: 'mcp_structured';
      currency: 'USD';
      creditsPerUsd: number;
      group: string;
      resolution: string;
      seconds: number;
      imageCount: number;
      freeInputImageCount: number | null;
      extraImages: number;
      creditsDisplay: string;
      perSecondCreditsDisplay: string;
      extraImageCreditsDisplay: string | null;
      cnyRefDisplay: string;
      cnyPerCreditRef: number;
    }
  | {
      available: false;
      reason: string;
    };

export function toapisDynamicPrice(
  modelItem: ConnectionModels['models'][number] | undefined | null,
  parameters: Record<string, unknown>,
  imageCount = 0,
  creditsPerUsd: number | null = null,
  kind: 'video' | 'image' = 'video',
): ToapisDynamicPriceResult {
  const prices = modelItem?.dynamicPricesByKind ? modelItem.dynamicPricesByKind[kind] : modelItem?.dynamicPrices;
  const currency = modelItem?.priceCurrencyByKind ? modelItem.priceCurrencyByKind[kind] : (modelItem?.priceCurrency ?? null);
  if (!prices || !prices.length) {
    return { available: false, reason: 'missing' };
  }
  return estimateToapisDynamicPrice({
    prices,
    currency,
    resolution: typeof parameters.resolution === 'string' ? parameters.resolution : '',
    seconds: typeof parameters.seconds === 'number' ? parameters.seconds : Number(parameters.seconds),
    imageCount,
    creditsPerUsd,
  }) as ToapisDynamicPriceResult;
}

export function toapisPriceSummary(
  modelItem: ConnectionModels['models'][number] | undefined | null,
  creditsPerUsd: number | null = null,
  kind: 'video' | 'image' = 'video',
): { available: boolean; text: string } {
  const prices = modelItem?.dynamicPricesByKind ? modelItem.dynamicPricesByKind[kind] : modelItem?.dynamicPrices;
  const currency = modelItem?.priceCurrencyByKind ? modelItem.priceCurrencyByKind[kind] : (modelItem?.priceCurrency ?? null);
  return summarizeToapisPrices(
    prices || [],
    currency,
    creditsPerUsd,
  ) as { available: boolean; text: string };
}

export function formatCreditsValue(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '未知';
  if (value === 0) return '0';
  const fixed = Number.isInteger(value) ? String(value) : value.toFixed(4).replace(/\.?0+$/, '');
  return fixed;
}

export function toapisImageConstraintError(asset: AssetSummary): string | null {
  const c = toapisRules.imageConstraints;
  if (!c.mimeTypes.includes(asset.mimeType)) return `参考图 ${asset.displayName} 仅支持 PNG 或 JPEG 原图。`;
  if (asset.byteLength > c.maxBytes) return `参考图 ${asset.displayName} 超过 30,000,000 字节上限，请更换较小原图。`;
  if (typeof asset.width === 'number' && typeof asset.height === 'number' && asset.width > 0 && asset.height > 0) {
    if (asset.width < c.minWidth || asset.width > c.maxWidth || asset.height < c.minHeight || asset.height > c.maxHeight)
      return `参考图 ${asset.displayName} 分辨率（${asset.width}×${asset.height}）超出 ${c.minWidth}–${c.maxWidth} 像素要求。`;
    if (asset.width * 10 < asset.height * 4 || asset.width * 2 > asset.height * 5)
      return `参考图 ${asset.displayName} 宽高比（${asset.width}×${asset.height}）超出 0.4–2.5 要求。`;
  }
  return null;
}

export function videoRule(model:string,connection:ConnectionSummary|null,models?:ConnectionModels|null,mode?:string):VideoRule|null {
  if(!connection)return null;
  let rule:VideoRule|null;
  if(models?.videoRules){if(!sameConnectionTransport(connection,models))return null;rule=Object.hasOwn(models.videoRules,model)?models.videoRules[model]:null;}
  else rule=resolveVideoRule(model,connection) as VideoRule|null;
  return mode?ruleForMode(rule,mode) as VideoRule|null:rule;
}
export function configuredVideo(capability:CapabilitySummary|undefined,version?:string,connection?:ConnectionSummary|null) {
  const expected = version || (connection ? videoRuleVersionForScope(connection) : rules.version);
  return capability?.evidenceVersion === expected && capability.evidenceLevel === 'unverified' && capability.configurationCurrent !== false;
}
export function validVideoSeconds(rule:VideoRule,seconds:unknown):seconds is number {return Number.isSafeInteger(seconds)&&Number(seconds)>=rule.minSeconds&&(rule.maxSeconds===null||Number(seconds)<=rule.maxSeconds);}
export function videoDurationHint(rule:VideoRule) {return rule.maxSeconds===null?'请输入正整数秒；服务最大时长尚未公布。':`直接输入 ${rule.minSeconds}～${rule.maxSeconds} 的整数秒。`;}
export function validVideoParameters(rule:VideoRule,p:Record<string,unknown>,mode?:string) {return validParameters(rule,p,mode);}
export const validVideoReferences=(rule:VideoRule,mode:string,assets:unknown[])=>validReferences(rule,mode,assets);
export function validVideoSize(size:unknown) {return typeof size==='string' && /^[1-9][0-9]*x[1-9][0-9]*$/.test(size) && size.split('x').every(n=>Number.isSafeInteger(Number(n))&&Number(n)>0);}
export function classifiedModels(models: ConnectionModels | null, kind: 'image' | 'video') {
  return (models?.models || []).filter(item => (item.categories || classify(item.model, item.endpointTypes).categories).includes(kind));
}
export function modelOptions(models: ConnectionModels | null, kind: 'image' | 'video', selected = '', connection?: ConnectionSummary | null) {
  if (connection && models && !sameConnectionTransport(connection,models)) return [];
  const allowed = models?.displaySettings?.[kind === 'image' ? 'imageModels' : 'videoModels'];
  const entries = classifiedModels(models, kind).filter(item => modelSelectable(item) && (!allowed || allowed.includes(item.model))).map(item => item.model);
  // Old hosts retain their historical placeholder; new hosts never expose hidden choices.
  const selectedEntry=models?.models.find(item=>item.model===selected);
  return [...new Set(allowed ? entries : [selectedEntry?.visibility==='absent'?'':selected, ...entries])].filter(Boolean);
}
export function modelHidden(models: ConnectionModels | null, kind: 'image' | 'video', model: string, connection?: ConnectionSummary | null) {
  if (connection && models && !sameConnectionTransport(connection,models)) return false;
  const settings = models?.displaySettings;
  return Boolean(model && settings && !settings[kind === 'image' ? 'imageModels' : 'videoModels'].includes(model));
}
export function defaultModel(connection: ConnectionSummary | null, models: ConnectionModels | null, kind: 'image' | 'video', preferredModel?: string | null) {
  const key = kind === 'image' ? 'defaultImageModel' : 'defaultVideoModel';
  if (connection && models && !sameConnectionTransport(connection,models)) return '';
  const model = preferredModel || (models?.displaySettings ? models.displaySettings[key] || '' : connection?.[key] || '');
  return models?.models.some(item=>item.model===model&&item.visibility==='absent')?'':model;
}
export function videoDefaults(model:string,rule:VideoRule,models:ConnectionModels|null,mode?:string): Record<string, string | number> {
  const stored = models?.modelSettings?.[model]?.defaultSeconds;
  const seconds = validVideoSeconds(rule, stored) ? stored : rule.defaultSeconds;
  if (isToapisVideoRule(rule)) {
    const resolution = defaultResolutionForMode(rule, mode) || rule.defaultResolution || rule.resolutions?.[0] || '768P';
    const aspectRatio = mode ? defaultAspectRatioForMode(rule, mode) : undefined;
    return { seconds, resolution, ...(aspectRatio ? { aspectRatio } : {}) };
  }
  const size = rule.defaultSize || (!rule.sizeOptional ? rule.sizes[0] : undefined);
  return { seconds, ...(rule.sendSize && size ? { size } : {}) };
}
export function videoPriceDetail(rule: VideoRule | null, parameters: Record<string, unknown>, imageCount = 0): VideoPriceDetail | null {
  return estimateVideoPrice(rule, parameters, imageCount) as VideoPriceDetail | null;
}
export function videoPrice(rule: VideoRule | null, secondsOrParams: unknown, imageCount = 0): string | null {
  if (!rule) return null;
  if (secondsOrParams && typeof secondsOrParams === 'object' && !Array.isArray(secondsOrParams)) {
    return videoPriceDetail(rule, secondsOrParams as Record<string, unknown>, imageCount)?.display ?? null;
  }
  return videoPriceDetail(rule, { seconds: secondsOrParams }, imageCount)?.display ?? null;
}

/** Explicitly absent models cannot be reselected, even if historically marked custom. */
export function modelSelectable(item:ConnectionModels['models'][number]) {return item.visibility==='visible'||item.visibility==='unknown'&&item.custom===true;}

export function modelSubmissionEnabled(item: ConnectionModels['models'][number], kind: 'image' | 'video') {
  return item.submissionEnabledByKind ? item.submissionEnabledByKind[kind] === true : item.submissionEnabled === true;
}
/** A delayed response cannot roll back an acknowledged display configuration. */
export function acceptModelSnapshot(connection: ConnectionSummary, current: ConnectionModels | null, incoming: ConnectionModels) {
  if (!sameConnectionTransport(connection,incoming)) return current;
  if (current && sameConnectionTransport(connection,current) && current.displaySettings && (!incoming.displaySettings || incoming.displaySettings.revision < current.displaySettings.revision)) return current;
  return incoming;
}
