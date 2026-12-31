'use strict';
// Browser-safe fixed-point pricing helper for ToAPIs MCP structured prices.
// Reference domestic recharge conversion: CNY 0.035 per credit (35 milli-yuan / credit).
const CNY_PER_CREDIT_MILLI = 35n;
const CNY_PER_CREDIT_REF = 0.035;
const DEFAULT_CREDITS_PER_USD = 200;
const NANO_SCALE = 1_000_000_000n;
const ALLOWED_PER_SECOND_CONDITIONS = new Set([
  'resolution',
  'duration',
  'input_image_count',
  'input_video_duration_seconds',
]);
const ALLOWED_PRICE_KEYS = new Set([
  'charge_type', 'chargeType',
  'unit',
  'price_basis', 'priceBasis',
  'group',
  'unit_price', 'unitPrice',
  'input_unit_price', 'inputUnitPrice',
  'input_image_unit_price', 'inputImageUnitPrice',
  'free_input_image_count', 'freeInputImageCount',
  'conditions',
  'unsupportedStructure',
  'unsupportedConditions',
  'polluted',
]);

function parseDecimalToNano(value) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) return null;
    value = value.toFixed(9).replace(/\.?0+$/, '') || '0';
  }
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!/^\d+(?:\.\d{1,9})?$/.test(trimmed)) return null;
  const [whole, frac = ''] = trimmed.split('.');
  const paddedFrac = (frac + '000000000').slice(0, 9);
  return BigInt(whole) * NANO_SCALE + BigInt(paddedFrac);
}

function formatNanoDecimal(nano, maxDecimals = 4) {
  if (typeof nano !== 'bigint' || nano < 0n) return null;
  const shift = BigInt(9 - maxDecimals);
  const divisor = 10n ** shift;
  const half = divisor / 2n;
  const rounded = (nano + half) / divisor;
  const unit = 10n ** BigInt(maxDecimals);
  const whole = rounded / unit;
  const frac = rounded % unit;
  if (frac === 0n) return whole.toString();
  const fracStr = frac.toString().padStart(maxDecimals, '0').replace(/0+$/, '');
  return `${whole.toString()}.${fracStr}`;
}

function formatPicoCnyToYuan(picoCny) {
  if (typeof picoCny !== 'bigint' || picoCny < 0n) return null;
  // 1 CNY = 10^12 pico-CNY; 1 cent (0.01 CNY) = 10^10 pico-CNY.
  const centUnit = 10_000_000_000n;
  const cents = (picoCny + centUnit / 2n) / centUnit;
  const yuan = cents / 100n;
  const rem = cents % 100n;
  return `${yuan.toString()}.${rem.toString().padStart(2, '0')}`;
}

function isExplicitZeroVideoDuration(conditions) {
  if (!conditions || typeof conditions !== 'object' || Array.isArray(conditions)) return false;
  if (!Object.hasOwn(conditions, 'input_video_duration_seconds')) return false;
  const v = conditions.input_video_duration_seconds;
  if (typeof v === 'number') return v === 0;
  if (typeof v === 'string') return /^0(?:\.0+)?$/.test(v.trim());
  return false;
}

function isAllowedNonZeroInputUnitPrice({ chargeType, unit, priceBasis, conditions, unsupportedConditions }) {
  return (
    chargeType === 'per_second' &&
    unit === 'second' &&
    priceBasis === 'output_seconds' &&
    unsupportedConditions !== true &&
    isExplicitZeroVideoDuration(conditions)
  );
}

function normalizePriceEntry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.polluted === true) {
    return {
      chargeType: null,
      unit: null,
      priceBasis: null,
      group: null,
      unitPrice: null,
      inputUnitPrice: null,
      inputImageUnitPrice: null,
      freeInputImageCount: null,
      conditions: null,
      unsupportedStructure: true,
      unsupportedConditions: true,
      polluted: true,
    };
  }
  // Detect unsupported top-level pricing modifiers and invalid typed fields BEFORE normalizing!
  let unsupportedStructure = raw.unsupportedStructure === true;
  for (const [k, v] of Object.entries(raw)) {
    if (!ALLOWED_PRICE_KEYS.has(k) && v !== undefined && v !== null) {
      unsupportedStructure = true;
    }
  }
  const parseStrictString = v => {
    if (v === undefined || v === null) return null;
    if (typeof v === 'string' && v.trim()) return v.trim();
    unsupportedStructure = true;
    return null;
  };
  const parseStrictDecimalStr = v => {
    if (v === undefined || v === null) return null;
    if (parseDecimalToNano(v) !== null) return typeof v === 'number' ? String(v) : v.trim();
    unsupportedStructure = true;
    return null;
  };
  const parseStrictNonNegInt = v => {
    if (v === undefined || v === null) return null;
    if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) return v;
    if (typeof v === 'string' && /^\d+$/.test(v.trim())) {
      const parsed = Number(v.trim());
      if (Number.isSafeInteger(parsed) && parsed >= 0) return parsed;
    }
    unsupportedStructure = true;
    return null;
  };
  const rawInputUnitPrice = raw.inputUnitPrice ?? raw.input_unit_price;

  let unsupportedConditions = raw.unsupportedConditions === true;
  let conditions = null;
  if (raw.conditions !== undefined && raw.conditions !== null) {
    if (typeof raw.conditions !== 'object' || Array.isArray(raw.conditions)) {
      unsupportedConditions = true;
    } else {
      conditions = {};
      for (const [k, v] of Object.entries(raw.conditions)) {
        if (v === undefined || v === null) continue;
        if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
          conditions[k] = v;
        } else {
          // Nested object/array condition (e.g. weekday: { sat: true }) MUST mark unsupported instead of being silently dropped!
          unsupportedConditions = true;
        }
      }
    }
  }

  const chargeType = parseStrictString(raw.chargeType ?? raw.charge_type);
  const unit = parseStrictString(raw.unit);
  const priceBasis = parseStrictString(raw.priceBasis ?? raw.price_basis);
  const group = parseStrictString(raw.group);
  const unitPrice = parseStrictDecimalStr(raw.unitPrice ?? raw.unit_price);
  const inputUnitPrice = parseStrictDecimalStr(rawInputUnitPrice);
  const inputImageUnitPrice = parseStrictDecimalStr(raw.inputImageUnitPrice ?? raw.input_image_unit_price);
  const freeInputImageCount = parseStrictNonNegInt(raw.freeInputImageCount ?? raw.free_input_image_count);

  if (inputUnitPrice !== null) {
    const parsedInput = parseDecimalToNano(inputUnitPrice);
    if (
      parsedInput === null ||
      (parsedInput !== 0n && !isAllowedNonZeroInputUnitPrice({ chargeType, unit, priceBasis, conditions, unsupportedConditions }))
    ) {
      unsupportedStructure = true;
    }
  }

  return {
    chargeType,
    unit,
    priceBasis,
    group,
    unitPrice,
    inputUnitPrice,
    inputImageUnitPrice,
    freeInputImageCount,
    conditions,
    ...(unsupportedStructure ? { unsupportedStructure: true } : {}),
    ...(unsupportedConditions ? { unsupportedConditions: true } : {}),
  };
}

/**
 * @param {{ prices?: unknown[], currency?: string | null, resolution?: string, seconds?: number, imageCount?: number, inputVideoDurationSeconds?: number, creditsPerUsd?: number | null }} [input]
 */
function estimateToapisDynamicPrice({
  prices = [],
  currency = null,
  resolution = '',
  seconds = 0,
  imageCount = 0,
  inputVideoDurationSeconds = 0,
  creditsPerUsd = null,
} = {}) {
  if (!Array.isArray(prices) || prices.length === 0) {
    return { available: false, reason: 'missing' };
  }
  if (typeof currency !== 'string' || !currency.trim()) {
    return { available: false, reason: 'missing_currency' };
  }
  if (currency.trim().toUpperCase() !== 'USD') {
    return { available: false, reason: 'unsupported_currency' };
  }
  if (creditsPerUsd === null || creditsPerUsd === undefined) {
    return { available: false, reason: 'missing_credits_rate' };
  }
  if (inputVideoDurationSeconds !== 0) {
    return { available: false, reason: 'unsupported_input_video' };
  }
  if (
    !Number.isSafeInteger(seconds) || seconds <= 0 ||
    !Number.isSafeInteger(imageCount) || imageCount < 0 ||
    typeof resolution !== 'string' || !resolution.trim() ||
    !Number.isSafeInteger(creditsPerUsd) || creditsPerUsd <= 0
  ) {
    return { available: false, reason: 'invalid_parameters' };
  }

  const normalized = prices.map(normalizePriceEntry).filter(Boolean);
  if (!normalized.length) return { available: false, reason: 'missing' };

  // Any polluted entry invalidates estimation for the whole model (never silently strip & price off another entry).
  if (normalized.some(e => e.polluted === true)) {
    return { available: false, reason: 'polluted_price' };
  }
  // Any model-wide unsupported pricing modifier (e.g. minimum_charge, time_ranges) blocks deterministic calculation.
  if (normalized.some(e => e.unsupportedStructure === true)) {
    return { available: false, reason: 'unsupported_charge_structure' };
  }

  const targetRes = resolution.trim().toUpperCase();
  const matches = [];
  let sawOtherChargeType = false;
  let sawComplexConditions = false;
  let conflictingComplexForTarget = false;

  for (const entry of normalized) {
    const condRes = typeof entry.conditions?.resolution === 'string' && entry.conditions.resolution.trim()
      ? entry.conditions.resolution.trim().toUpperCase()
      : null;
    const couldAffectTarget = condRes === null || condRes === targetRes;

    if (entry.chargeType !== 'per_second' || entry.unit !== 'second' || entry.priceBasis !== 'output_seconds') {
      sawOtherChargeType = true;
      if (couldAffectTarget) conflictingComplexForTarget = true;
      continue;
    }
    if (entry.unsupportedConditions === true || !entry.conditions || typeof entry.conditions !== 'object') {
      sawComplexConditions = true;
      if (couldAffectTarget) conflictingComplexForTarget = true;
      continue;
    }
    const keys = Object.keys(entry.conditions);
    if (keys.some(k => !ALLOWED_PER_SECOND_CONDITIONS.has(k))) {
      sawComplexConditions = true;
      if (couldAffectTarget) conflictingComplexForTarget = true;
      continue;
    }
    if (
      Object.hasOwn(entry.conditions, 'input_video_duration_seconds') &&
      !isExplicitZeroVideoDuration(entry.conditions)
    ) {
      sawComplexConditions = true;
      if (couldAffectTarget) conflictingComplexForTarget = true;
      continue;
    }
    if (
      entry.inputUnitPrice !== null &&
      parseDecimalToNano(entry.inputUnitPrice) !== 0n &&
      !isExplicitZeroVideoDuration(entry.conditions)
    ) {
      sawComplexConditions = true;
      if (couldAffectTarget) conflictingComplexForTarget = true;
      continue;
    }
    if (!condRes) {
      sawComplexConditions = true;
      conflictingComplexForTarget = true;
      continue;
    }
    if (condRes === targetRes) {
      matches.push(entry);
    }
  }

  // Never skip a complex/conflicting branch targeting the same resolution (or catch-all) and pick a simple one!
  if (conflictingComplexForTarget) {
    return { available: false, reason: 'complex_conditions' };
  }
  if (matches.length === 0) {
    return {
      available: false,
      reason: sawComplexConditions ? 'complex_conditions' : sawOtherChargeType ? 'unsupported_charge_type' : 'no_matching_resolution',
    };
  }
  if (matches.length > 1) {
    return { available: false, reason: 'ambiguous_group' };
  }

  const entry = matches[0];
  const unitPriceNano = parseDecimalToNano(entry.unitPrice);
  if (unitPriceNano === null) {
    return { available: false, reason: 'invalid_unit_price' };
  }

  const freeImages = entry.freeInputImageCount !== null
    ? entry.freeInputImageCount
    : (entry.inputImageUnitPrice !== null ? 0 : imageCount);
  const extraImages = Math.max(0, imageCount - freeImages);
  let extraImageUnitPriceNano = 0n;
  if (extraImages > 0) {
    extraImageUnitPriceNano = parseDecimalToNano(entry.inputImageUnitPrice);
    if (extraImageUnitPriceNano === null) {
      return { available: false, reason: 'missing_extra_image_price' };
    }
  }

  const scaleCredits = BigInt(creditsPerUsd);
  const perSecondNanoCredits = unitPriceNano * scaleCredits;
  const extraImageNanoCredits = extraImageUnitPriceNano * scaleCredits;
  const totalNanoCredits = perSecondNanoCredits * BigInt(seconds) + extraImageNanoCredits * BigInt(extraImages);
  const totalPicoCny = totalNanoCredits * CNY_PER_CREDIT_MILLI;

  return {
    available: true,
    source: 'mcp_structured',
    currency: 'USD',
    creditsPerUsd,
    group: entry.group || 'default',
    resolution: targetRes,
    seconds,
    imageCount,
    freeInputImageCount: entry.freeInputImageCount,
    extraImages,
    creditsDisplay: formatNanoDecimal(totalNanoCredits, 4),
    perSecondCreditsDisplay: formatNanoDecimal(perSecondNanoCredits, 4),
    extraImageCreditsDisplay: extraImages > 0 ? formatNanoDecimal(extraImageNanoCredits, 4) : null,
    cnyRefDisplay: formatPicoCnyToYuan(totalPicoCny),
    cnyPerCreditRef: CNY_PER_CREDIT_REF,
  };
}

/**
 * @param {unknown[]} prices
 * @param {string | null} [currency]
 * @param {number | null} [creditsPerUsd]
 */
function summarizeToapisPrices(prices, currency = null, creditsPerUsd = null) {
  if (!Array.isArray(prices) || prices.length === 0) {
    return { available: false, text: '价格未知' };
  }
  const normalized = prices.map(normalizePriceEntry).filter(Boolean);
  if (!normalized.length) return { available: false, text: '价格未知' };
  if (normalized.some(e => e.polluted === true)) {
    return { available: false, text: '价格异常（暂不估算）' };
  }
  if (typeof currency !== 'string' || !currency.trim()) {
    return { available: false, text: '币种未知（暂不估算）' };
  }
  if (normalized.some(e => e.unsupportedStructure === true || e.unsupportedConditions === true)) {
    return { available: false, text: '按条件计费（暂不估算）' };
  }
  const upperCurrency = currency.trim().toUpperCase();
  const hasVerifiedCreditsRate = upperCurrency === 'USD' && Number.isSafeInteger(creditsPerUsd) && creditsPerUsd > 0;
  const scaleCredits = hasVerifiedCreditsRate ? BigInt(creditsPerUsd) : null;

  // Case 1: per_second video pricing grouped by resolution
  const perSecondEntries = normalized.filter(e => e.chargeType === 'per_second' && e.unit === 'second' && e.priceBasis === 'output_seconds');
  if (perSecondEntries.length === normalized.length) {
    const byRes = new Map();
    for (const entry of perSecondEntries) {
      if (!entry.conditions || Object.keys(entry.conditions).some(k => !ALLOWED_PER_SECOND_CONDITIONS.has(k))) {
        return { available: false, text: '按条件计费（暂不估算）' };
      }
      if (Object.hasOwn(entry.conditions, 'input_video_duration_seconds') && !isExplicitZeroVideoDuration(entry.conditions)) {
        return { available: false, text: '按条件计费（暂不估算）' };
      }
      if (entry.inputUnitPrice !== null && parseDecimalToNano(entry.inputUnitPrice) !== 0n && !isExplicitZeroVideoDuration(entry.conditions)) {
        return { available: false, text: '按条件计费（暂不估算）' };
      }
      const res = typeof entry.conditions.resolution === 'string' ? entry.conditions.resolution.trim().toUpperCase() : '';
      if (!res) return { available: false, text: '按条件计费（暂不估算）' };
      if (byRes.has(res)) {
        return { available: false, text: '多分组价格（暂不估算）' };
      }
      const nano = parseDecimalToNano(entry.unitPrice);
      if (nano === null) return { available: false, text: '价格未知' };
      byRes.set(res, nano);
    }
    const parts = [];
    for (const [res, nano] of byRes.entries()) {
      if (scaleCredits !== null) {
        parts.push(`${res} ${formatNanoDecimal(nano * scaleCredits, 4)} 积分/秒`);
      } else {
        parts.push(`${res} ${formatNanoDecimal(nano, 6)} ${upperCurrency}/秒`);
      }
    }
    return { available: true, text: parts.join(' · ') };
  }

  // Case 2: strictly recognized simple charge_type + unit combinations only (never mislabel unknown unit like per_token as 次)
  if (normalized.length === 1) {
    const entry = normalized[0];
    const condKeys = entry.conditions ? Object.keys(entry.conditions) : [];
    const safeSimpleImageConds = condKeys.every(k => ['resolution', 'size', 'quality'].includes(k));
    if (!safeSimpleImageConds) {
      return { available: false, text: '按条件计费（暂不估算）' };
    }
    let unitLabel = null;
    if (['per_image', 'fixed', 'per_call'].includes(entry.chargeType || '') && entry.unit === 'image') {
      unitLabel = '张';
    } else if (['per_call', 'per_request', 'fixed'].includes(entry.chargeType || '') && ['call', 'request', 'generation', 'video', 'task'].includes(entry.unit || '')) {
      unitLabel = '次';
    } else if (entry.chargeType === 'per_second' && entry.unit === 'second' && entry.priceBasis === 'output_seconds') {
      unitLabel = '秒';
    }
    const nano = unitLabel ? parseDecimalToNano(entry.unitPrice) : null;
    if (unitLabel && nano !== null) {
      if (scaleCredits !== null) {
        return { available: true, text: `${formatNanoDecimal(nano * scaleCredits, 4)} 积分/${unitLabel}` };
      }
      return { available: true, text: `${formatNanoDecimal(nano, 6)} ${upperCurrency}/${unitLabel}` };
    }
  }

  return { available: false, text: '按条件计费（暂不估算）' };
}

module.exports = {
  CNY_PER_CREDIT_MILLI,
  CNY_PER_CREDIT_REF,
  DEFAULT_CREDITS_PER_USD,
  parseDecimalToNano,
  formatNanoDecimal,
  formatPicoCnyToYuan,
  normalizePriceEntry,
  estimateToapisDynamicPrice,
  summarizeToapisPrices,
};
