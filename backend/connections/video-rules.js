'use strict';
// Browser-safe rule resolution shared by the UI and the local task service.
// Registered driver identities describe implemented protocols, not model brands.
const RULES = require('./model-rules.json');
const TOAPIS_RULES = require('./toapis-h3-rules.json');
const LEGACY = require('./video-rules-legacy.json');
const { MAX_REFERENCE_ASSETS, MAX_VIDEO_REFERENCE_ASSETS, MAX_TOAPIS_VIDEO_REFERENCE_ASSETS } = require('../storage/application-limits');
const MODES = Object.freeze(['video.text','video.single_reference','video.dual_reference','video.first_last_frame','video.multi_reference']);
const OPENSOSEN_MODES = Object.freeze(['video.text','video.single_reference','video.dual_reference','video.multi_reference']);
const DRIVER = 'openai-video-multipart-v1';
const JSON_REFERENCE_DRIVER = 'openai-video-json-reference-images-v1';
const JSON_IMAGE_DRIVER = 'openai-video-json-image-string-v1';
const JSON_IMAGE_SIZE_DRIVER = 'openai-video-json-image-string-size-v1';
const TOAPIS_H3_DRIVER = 'toapis-video-h3-v1';
const TOAPIS_MAGI_DRIVER = 'toapis-video-magi-v1';
const TOAPIS_MUSE_DRIVER = 'toapis-video-muse-v1';
const TOAPIS_VIDEO_DRIVERS = Object.freeze([TOAPIS_H3_DRIVER, TOAPIS_MAGI_DRIVER, TOAPIS_MUSE_DRIVER]);
const DRIVERS = [DRIVER,JSON_REFERENCE_DRIVER,JSON_IMAGE_DRIVER,JSON_IMAGE_SIZE_DRIVER,...TOAPIS_VIDEO_DRIVERS];
const isToapisVideoDriver = profile => TOAPIS_VIDEO_DRIVERS.includes(profile);
const isToapisVideoRule = rule => Boolean(rule && isToapisVideoDriver(rule.profile));
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/;
const H3_SEED_MAX = 2147483647;
const own = (value, key) => Boolean(value && Object.hasOwn(value, key));
const validSize = size => typeof size === 'string' && /^[1-9][0-9]*x[1-9][0-9]*$/.test(size) && size.split('x').every(n=>Number.isSafeInteger(Number(n))&&Number(n)>0);
function validToapisPricing(pricing, resolutions) {
  if (pricing == null) return true;
  if (typeof pricing !== 'object' || Array.isArray(pricing)) return false;
  if (pricing.currency !== 'CNY') return false;
  if (!Number.isSafeInteger(pricing.freeReferenceImages) || pricing.freeReferenceImages < 0) return false;
  if (!Number.isSafeInteger(pricing.extraImageMilliYuan) || pricing.extraImageMilliYuan < 0) return false;
  const rates = pricing.milliYuanPerSecondByResolution;
  if (!rates || typeof rates !== 'object' || Array.isArray(rates)) return false;
  return resolutions.every(res => !own(rates, res) || (Number.isSafeInteger(rates[res]) && rates[res] >= 0));
}
function validBaseRule(rule) {
  if (!rule || !DRIVERS.includes(rule.profile) || !Array.isArray(rule.modes) || !rule.modes.length || new Set(rule.modes).size !== rule.modes.length || !rule.modes.every(mode => MODES.includes(mode))) return false;
  if (isToapisVideoDriver(rule.profile)) {
    const allowedModes = ['video.text', 'video.single_reference', 'video.first_last_frame', 'video.multi_reference'];
    if (!rule.modes.every(mode => allowedModes.includes(mode))) return false;
    if (!Number.isSafeInteger(rule.minSeconds) || rule.minSeconds <= 0 || !Number.isSafeInteger(rule.maxSeconds) || rule.maxSeconds < rule.minSeconds) return false;
    if (!Number.isSafeInteger(rule.defaultSeconds) || rule.defaultSeconds < rule.minSeconds || rule.defaultSeconds > rule.maxSeconds) return false;
    if (!Array.isArray(rule.resolutions) || !rule.resolutions.length || !rule.resolutions.includes(rule.defaultResolution)) return false;
    if (own(rule, 'resolutionsByMode') && rule.resolutionsByMode != null) {
      if (typeof rule.resolutionsByMode !== 'object' || Array.isArray(rule.resolutionsByMode)) return false;
      for (const [m, list] of Object.entries(rule.resolutionsByMode)) {
        if (!allowedModes.includes(m) || !Array.isArray(list) || !list.length || !list.every(res => rule.resolutions.includes(res))) return false;
      }
    }
    if (!Array.isArray(rule.aspectRatios) || !rule.aspectRatios.length || !rule.aspectRatios.includes(rule.defaultTextAspectRatio)) return false;
    if (own(rule, 'aspectRatiosByMode') && rule.aspectRatiosByMode != null) {
      if (typeof rule.aspectRatiosByMode !== 'object' || Array.isArray(rule.aspectRatiosByMode)) return false;
      for (const [m, list] of Object.entries(rule.aspectRatiosByMode)) {
        if (!allowedModes.includes(m) || !Array.isArray(list) || !list.every(r => typeof r === 'string' && r.length > 0)) return false;
      }
    }
    if (own(rule, 'defaultAspectRatioByMode') && rule.defaultAspectRatioByMode != null) {
      if (typeof rule.defaultAspectRatioByMode !== 'object' || Array.isArray(rule.defaultAspectRatioByMode)) return false;
      for (const [m, ratio] of Object.entries(rule.defaultAspectRatioByMode)) {
        const modeRatios = allowedAspectRatios(rule, m);
        if (!allowedModes.includes(m) || typeof ratio !== 'string' || (modeRatios.length > 0 && !modeRatios.includes(ratio))) return false;
      }
    }
    if (typeof rule.multiReferenceAdaptive !== 'boolean') return false;
    const multiRatios = allowedAspectRatios(rule, 'video.multi_reference');
    const validMultiDefault = rule.multiReferenceAdaptive
      ? (rule.defaultMultiAspectRatio === 'adaptive' || rule.aspectRatios.includes(rule.defaultMultiAspectRatio))
      : (multiRatios.includes(rule.defaultMultiAspectRatio) || rule.aspectRatios.includes(rule.defaultMultiAspectRatio));
    if (!validMultiDefault) return false;
    if (!rule.wireResolution || typeof rule.wireResolution !== 'object' || !rule.resolutions.every(res => typeof rule.wireResolution[res] === 'string' && rule.wireResolution[res].length > 0)) return false;
    if (!validToapisPricing(rule.pricing, rule.resolutions)) return false;
    if (typeof rule.submissionEnabled !== 'boolean') return false;
    if (own(rule, 'seedSupported') && typeof rule.seedSupported !== 'boolean') return false;
    if (own(rule, 'promptMaxLength') && rule.promptMaxLength !== null && (!Number.isSafeInteger(rule.promptMaxLength) || rule.promptMaxLength <= 0)) return false;
    if (own(rule, 'promptTrimBeforeCount') && typeof rule.promptTrimBeforeCount !== 'boolean') return false;
    const maxCap = rule.profile === TOAPIS_H3_DRIVER ? MAX_TOAPIS_VIDEO_REFERENCE_ASSETS : MAX_REFERENCE_ASSETS;
    return rule.modes.every(mode => {
      const limit = rule.referenceLimits?.[mode];
      return Boolean(limit && Number.isInteger(limit.min) && Number.isInteger(limit.max) && limit.min >= 0 && limit.max >= limit.min && limit.max <= maxCap &&
        (mode === 'video.text' ? limit.min === 0 && limit.max === 0 : mode === 'video.single_reference' ? limit.min === 1 && limit.max === 1 : mode === 'video.first_last_frame' ? limit.min === 2 && limit.max === 2 : limit.min >= 1));
    });
  }
  return Boolean(rule.modes.every(mode=>OPENSOSEN_MODES.includes(mode)) &&
    (rule.profile!==JSON_REFERENCE_DRIVER || rule.modes.length===1 && rule.modes[0]==='video.single_reference' && rule.sendSize===false &&
      rule.referenceAspectRatio==='16:9' && rule.referenceResolution==='720p') &&
    (rule.profile!==JSON_IMAGE_DRIVER || rule.modes.length===1 && rule.modes[0]==='video.single_reference' && rule.sendSize===false &&
      !own(rule,'referenceAspectRatio') && !own(rule,'referenceResolution') && !own(rule,'referenceSize')) &&
    (rule.profile!==JSON_IMAGE_SIZE_DRIVER || rule.modes.length===1 && rule.modes[0]==='video.single_reference' && rule.sendSize===false &&
      rule.referenceSize==='1280x720' && !own(rule,'referenceAspectRatio') && !own(rule,'referenceResolution')) &&
    Number.isSafeInteger(rule.minSeconds) && rule.minSeconds>0 && (rule.maxSeconds===null || Number.isSafeInteger(rule.maxSeconds) && rule.maxSeconds>=rule.minSeconds) && Number.isSafeInteger(rule.defaultSeconds) && rule.defaultSeconds>=rule.minSeconds && (rule.maxSeconds===null || rule.defaultSeconds<=rule.maxSeconds) &&
    typeof rule.sendSize==='boolean' && (rule.sizeOptional===undefined || typeof rule.sizeOptional==='boolean') && Array.isArray(rule.sizes) && rule.sizes.every(validSize) && (rule.sendSize ? validSize(rule.defaultSize) || rule.sizeOptional===true && rule.defaultSize===null : rule.defaultSize===null && rule.sizes.length===0 && !rule.sizeOptional) &&
    (rule.centsPerSecond===null || Number.isSafeInteger(rule.centsPerSecond)&&rule.centsPerSecond>=0) && typeof rule.submissionEnabled==='boolean' &&
    rule.modes.every(mode=>{const limit=rule.referenceLimits?.[mode];return limit&&Number.isInteger(limit.min)&&Number.isInteger(limit.max)&&limit.min>=0&&limit.max>=limit.min&&limit.max<=MAX_VIDEO_REFERENCE_ASSETS&&
      (mode==='video.text'?limit.min===0&&limit.max===0:mode==='video.single_reference'?limit.min===1&&limit.max===1:mode==='video.dual_reference'?limit.min===2&&limit.max===2:limit.min>=3); }));
}
function validRule(rule) {
  if(!validBaseRule(rule))return false;
  if(!own(rule,'modeProfiles'))return true;
  const overrides=rule.modeProfiles;
  return Boolean(overrides && typeof overrides==='object' && !Array.isArray(overrides) &&
    Object.keys(overrides).every(mode=>rule.modes.includes(mode) && !own(overrides[mode],'modeProfiles') &&
      validBaseRule(overrides[mode]) && overrides[mode].modes.length===1 && overrides[mode].modes[0]===mode));
}
// Frozen mode overrides contain complete rules, so recovery never re-resolves a
// historical profile using today's configuration. Old rules need no migration.
function ruleForMode(rule, mode) {
  return validRule(rule) && rule.modes.includes(mode) ? (own(rule.modeProfiles,mode)?rule.modeProfiles[mode]:rule) : null;
}
function toapisVideoRule(model, scope, configuration = TOAPIS_RULES) {
  const base = scope?.baseUrl || scope?.base_url;
  if (scope && (scope.provider !== configuration.provider || base !== configuration.baseUrl || (scope.protocol !== undefined && scope.protocol !== 'openai'))) return null;
  if (typeof model !== 'string' || !MODEL_ID.test(model) || own(Object.prototype, model) || !own(configuration.models, model)) return null;
  const source = configuration.models[model];
  if (!source || typeof source !== 'object' || Array.isArray(source)) return null;
  const profileId = source.profile || configuration.profile;
  const profile = own(configuration.profiles, profileId) ? configuration.profiles[profileId] : null;
  if (!profile || !isToapisVideoDriver(profile.driver) || profile.driver !== profileId) return null;
  const rule = {
    ...profile,
    ...source,
    profile: profileId,
    aspectRatios: [...(source.aspectRatios || configuration.aspectRatios || [])],
    pricingVersion: source.pricing ? configuration.pricingVersion : undefined,
    pricingSnapshotDate: source.pricing ? configuration.pricingSnapshotDate : undefined,
    referenceLimits: { ...profile.referenceLimits, ...source.referenceLimits },
  };
  return validRule(rule) ? rule : null;
}
function videoRule(model, scope, configuration) {
  if (!configuration && scope?.provider === TOAPIS_RULES.provider) return toapisVideoRule(model, scope, TOAPIS_RULES);
  if (!configuration) configuration = RULES;
  if (configuration.provider === TOAPIS_RULES.provider) return toapisVideoRule(model, scope, configuration);
  const base=scope?.baseUrl||scope?.base_url;
  const supportedBase=base===configuration.baseUrl || configuration.provider==='opensosen' && configuration.baseUrl==='https://newapi.opensosen.com/v1' && base==='https://newapi.opensosen.cn/v1';
  if (scope && (scope.provider!==configuration.provider || !supportedBase || scope.protocol!==undefined&&scope.protocol!=='openai')) return null;
  if (typeof model!=='string' || !MODEL_ID.test(model) || own(Object.prototype,model)) return null;
  // Rule resolution does not classify a model or authorize a submission. The
  // connection catalog grants independent capabilities only to video entries.
  const explicit=own(configuration.models,model), source=explicit?configuration.models[model]:configuration.videoDefaults;
  if (!source || typeof source!=='object' || Array.isArray(source)) return null;
  const entry=explicit?{...configuration.videoDefaults,...source,...(own(source,'sendSize')&&!own(source,'sizeOptional')?{sizeOptional:false}:{})}:source;
  // An explicit protocol is an intentional override of the connection default.
  if(explicit&&own(source,'profile')&&!own(source,'modeProfiles'))delete entry.modeProfiles;
  const profile=own(configuration.profiles,entry.profile)?configuration.profiles[entry.profile]:null;
  if (!profile || !DRIVERS.includes(profile.driver) || profile.driver!==entry.profile) return null;
  // A deliberately selected reference protocol has its own frozen wire geometry;
  // inherit duration/pricing defaults, but not multipart's optional size settings.
  const resolved=[JSON_REFERENCE_DRIVER,JSON_IMAGE_DRIVER,JSON_IMAGE_SIZE_DRIVER].includes(entry.profile)?{...entry,sendSize:false,sizeOptional:false,sizes:[],defaultSize:null,
    ...(entry.profile===JSON_REFERENCE_DRIVER?{referenceAspectRatio:profile.referenceAspectRatio,referenceResolution:profile.referenceResolution}:{}),...source}:entry;
  const rule={...profile,...resolved,profile:entry.profile,referenceLimits:{...profile.referenceLimits,...resolved.referenceLimits}};
  if(own(rule,'modeProfiles')){
    const mapping=rule.modeProfiles;
    if(!mapping||typeof mapping!=='object'||Array.isArray(mapping))return null;
    const {modeProfiles,...baseRule}=rule;
    rule.modeProfiles={};
    for(const [mode,id]of Object.entries(mapping)){
      if(!rule.modes.includes(mode)||typeof id!=='string'||!own(configuration.profiles,id))return null;
      const override=configuration.profiles[id];
      if(!override||!DRIVERS.includes(override.driver)||override.driver!==id)return null;
      rule.modeProfiles[mode]={...baseRule,...override,profile:id,referenceLimits:{...override.referenceLimits}};
    }
  }
  return validRule(rule)?rule:null;
}
function legacyRule(model, parameters) {
  if (!own(LEGACY.models,model)) return null;
  const profile=LEGACY.profileDefaults;
  const rule={...profile,...parameters,profile:DRIVER,referenceLimits:profile.referenceLimits};
  return validRule(rule)?rule:null;
}
function validSeed(seed) {
  return Number.isSafeInteger(seed) && seed >= 0 && seed <= H3_SEED_MAX;
}
function promptLengthForRule(rule, prompt) {
  if (typeof prompt !== 'string') return 0;
  const text = rule?.promptTrimBeforeCount ? prompt.trim() : prompt;
  return [...text].length;
}
function validPrompt(rule, prompt) {
  if (typeof prompt !== 'string' || !prompt.trim()) return false;
  if (!Number.isSafeInteger(rule?.promptMaxLength) || rule.promptMaxLength <= 0) return true;
  return promptLengthForRule(rule, prompt) <= rule.promptMaxLength;
}
function allowedResolutions(rule, mode) {
  if (!rule || !isToapisVideoDriver(rule.profile)) return [];
  if (mode && own(rule.resolutionsByMode, mode) && Array.isArray(rule.resolutionsByMode[mode])) {
    return [...rule.resolutionsByMode[mode]];
  }
  return Array.isArray(rule.resolutions) ? [...rule.resolutions] : [];
}
function defaultResolutionForMode(rule, mode) {
  const resolutions = allowedResolutions(rule, mode);
  if (!resolutions.length) return '';
  if (typeof rule.defaultResolution === 'string' && resolutions.includes(rule.defaultResolution)) {
    return rule.defaultResolution;
  }
  return resolutions[0];
}
function allowedAspectRatios(rule, mode) {
  if (!rule || !isToapisVideoDriver(rule.profile)) return [];
  if (own(rule, 'aspectRatiosByMode') && rule.aspectRatiosByMode && typeof rule.aspectRatiosByMode === 'object') {
    const list = own(rule.aspectRatiosByMode, mode) ? rule.aspectRatiosByMode[mode] : [];
    return Array.isArray(list) ? [...list] : [];
  }
  if (rule.profile === TOAPIS_H3_DRIVER) {
    if (mode === 'video.text') return [...rule.aspectRatios];
    if (mode === 'video.multi_reference') return rule.multiReferenceAdaptive ? ['adaptive', ...rule.aspectRatios] : [...rule.aspectRatios];
    return [];
  }
  return [];
}
function defaultAspectRatioForMode(rule, mode) {
  const ratios = allowedAspectRatios(rule, mode);
  if (!ratios.length) return undefined;
  if (own(rule.defaultAspectRatioByMode, mode) && ratios.includes(rule.defaultAspectRatioByMode[mode])) {
    return rule.defaultAspectRatioByMode[mode];
  }
  if (mode === 'video.text' && rule.defaultTextAspectRatio && ratios.includes(rule.defaultTextAspectRatio)) {
    return rule.defaultTextAspectRatio;
  }
  if (mode === 'video.multi_reference') {
    const preferred = rule.defaultMultiAspectRatio || (rule.multiReferenceAdaptive ? 'adaptive' : '16:9');
    if (ratios.includes(preferred)) return preferred;
  }
  return ratios[0];
}
function validParameters(rule, parameters, mode) {
  if(rule&&!validRule(rule)&&own(RULES.profiles,rule.profile)){const profile=RULES.profiles[rule.profile];rule={...profile,...rule,referenceLimits:{...profile.referenceLimits,...rule.referenceLimits}};}
  if(mode)rule=ruleForMode(rule,mode);
  if (!validRule(rule) || !parameters || typeof parameters !== 'object' || Array.isArray(parameters)) return false;
  if (!validSeconds(rule, parameters.seconds)) return false;
  if (isToapisVideoDriver(rule.profile)) {
    const seedAllowed = rule.seedSupported !== false;
    const ratios = allowedAspectRatios(rule, mode);
    const needsRatio = ratios.length > 0;
    const allowedKeys = ['seconds', 'resolution', ...(seedAllowed ? ['seed'] : []), ...(needsRatio ? ['aspectRatio'] : [])];
    if (Object.keys(parameters).some(key => !allowedKeys.includes(key))) return false;
    const resolutions = allowedResolutions(rule, mode);
    if (typeof parameters.resolution !== 'string' || !resolutions.includes(parameters.resolution)) return false;
    if (needsRatio) {
      if (typeof parameters.aspectRatio !== 'string' || !ratios.includes(parameters.aspectRatio)) return false;
    } else if (own(parameters, 'aspectRatio')) {
      return false;
    }
    if (own(parameters, 'seed')) {
      if (!seedAllowed || !validSeed(parameters.seed)) return false;
    }
    return true;
  }
  return Boolean(Object.keys(parameters).every(key=>(rule.sendSize?['seconds','size']:['seconds']).includes(key)) && (rule.sendSize?(rule.sizeOptional===true&&!own(parameters,'size') || validSize(parameters.size)):!own(parameters,'size')));
}
function validSeconds(rule, seconds) { return Boolean(rule && Number.isSafeInteger(seconds) && seconds>=rule.minSeconds && (rule.maxSeconds===null || seconds<=rule.maxSeconds)); }
function validReferences(rule, mode, assets) {
  rule=ruleForMode(rule,mode);
  const limit=rule?.modes?.includes(mode)?rule.referenceLimits?.[mode]:null;
  return Boolean(limit&&Array.isArray(assets)&&assets.length>=limit.min&&assets.length<=limit.max);
}
function formatMilliYuan(milliYuan) {
  if (!Number.isSafeInteger(milliYuan) || milliYuan < 0) return null;
  // Exact fixed-point half-up rounding to 2 decimal places only at display time.
  const cents = Math.floor((milliYuan + 5) / 10);
  return (cents / 100).toFixed(2);
}
function estimateVideoPrice(rule, parameters, imageCount = 0) {
  if (!rule || !parameters || !validSeconds(rule, parameters.seconds)) return null;
  if (isToapisVideoDriver(rule.profile)) {
    const pricing = rule.pricing;
    const resolution = parameters.resolution;
    if (!pricing || typeof resolution !== 'string' || !own(pricing.milliYuanPerSecondByResolution, resolution)) return null;
    const perSecondMilliYuan = pricing.milliYuanPerSecondByResolution[resolution];
    if (!Number.isSafeInteger(perSecondMilliYuan) || perSecondMilliYuan < 0) return null;
    if (!Number.isSafeInteger(imageCount) || imageCount < 0) return null;
    const extraImages = Math.max(0, imageCount - pricing.freeReferenceImages);
    const durationMilliYuan = parameters.seconds * perSecondMilliYuan;
    const extraImageTotalMilliYuan = extraImages * pricing.extraImageMilliYuan;
    const totalMilliYuan = durationMilliYuan + extraImageTotalMilliYuan;
    const display = formatMilliYuan(totalMilliYuan);
    if (display === null) return null;
    return {
      currency: pricing.currency,
      display,
      totalMilliYuan,
      perSecondMilliYuan,
      extraImages,
      extraImageMilliYuan: pricing.extraImageMilliYuan,
      extraImageTotalMilliYuan,
      pricingVersion: rule.pricingVersion || TOAPIS_RULES.pricingVersion,
      pricingSnapshotDate: rule.pricingSnapshotDate || TOAPIS_RULES.pricingSnapshotDate,
    };
  }
  if (rule.centsPerSecond !== null && Number.isSafeInteger(rule.centsPerSecond) && rule.centsPerSecond >= 0) {
    const totalMilliYuan = parameters.seconds * rule.centsPerSecond * 10;
    const display = formatMilliYuan(totalMilliYuan);
    if (display === null) return null;
    return {
      currency: 'CNY',
      display,
      totalMilliYuan,
      perSecondMilliYuan: rule.centsPerSecond * 10,
      extraImages: 0,
      extraImageMilliYuan: 0,
      extraImageTotalMilliYuan: 0,
      pricingVersion: RULES.version,
      pricingSnapshotDate: null,
    };
  }
  return null;
}
function videoRuleVersionForScope(scope) {
  return scope?.provider === TOAPIS_RULES.provider ? TOAPIS_RULES.version : RULES.version;
}
function videoRules(scope, models) {
  const list = models || (scope?.provider === TOAPIS_RULES.provider ? Object.keys(TOAPIS_RULES.models) : Object.keys(RULES.models));
  return Object.fromEntries([...new Set(list)].flatMap(model=>{const rule=videoRule(model,scope);return rule?[[model,rule]]:[];}));
}
module.exports={
  RULES,TOAPIS_RULES,LEGACY,MODES,OPENSOSEN_MODES,
  DRIVER,JSON_REFERENCE_DRIVER,JSON_IMAGE_DRIVER,JSON_IMAGE_SIZE_DRIVER,
  TOAPIS_H3_DRIVER,TOAPIS_MAGI_DRIVER,TOAPIS_MUSE_DRIVER,TOAPIS_VIDEO_DRIVERS,H3_SEED_MAX,
  isToapisVideoDriver,isToapisVideoRule,
  validRule,ruleForMode,videoRule,toapisVideoRule,legacyRule,validParameters,validSeconds,validSize,validSeed,promptLengthForRule,validPrompt,validReferences,
  allowedResolutions,defaultResolutionForMode,allowedAspectRatios,defaultAspectRatioForMode,
  formatMilliYuan,estimateVideoPrice,videoRuleVersionForScope,videoRules
};
