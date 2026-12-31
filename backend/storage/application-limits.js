'use strict';
// Packaged application resource policy, never a provider capability or a user-selected file.
const policy = require('./application-limits.json');
if (!Number.isInteger(policy.maxReferenceAssets) || policy.maxReferenceAssets < 3 || policy.maxReferenceAssets > 32) throw new Error('Invalid packaged reference limit (3..32).');
if (!Number.isInteger(policy.maxVideoReferenceAssets) || policy.maxVideoReferenceAssets < 3 || policy.maxVideoReferenceAssets > 7 || policy.maxVideoReferenceAssets > policy.maxReferenceAssets) throw new Error('Invalid packaged video reference limit (3..7).');
const providerLimits = policy.providerMaxVideoReferenceAssets && typeof policy.providerMaxVideoReferenceAssets === 'object' ? policy.providerMaxVideoReferenceAssets : {};
const toapisLimit = Number.isInteger(providerLimits.toapis) ? providerLimits.toapis : 9;
if (!Number.isInteger(toapisLimit) || toapisLimit < 1 || toapisLimit > policy.maxReferenceAssets) throw new Error('Invalid packaged ToAPIs video reference limit.');
function maxVideoReferenceAssets(provider, rule, mode = 'video.multi_reference') {
    const cap = provider === 'toapis' ? policy.maxReferenceAssets : policy.maxVideoReferenceAssets;
    if (mode === 'video.dual_reference' && rule?.referenceLimits) {
        const dualMax = rule.referenceLimits['video.dual_reference']?.max ?? 0;
        const multiMax = !rule.modes || rule.modes.includes('video.multi_reference')
            ? (rule.referenceLimits['video.multi_reference']?.max ?? 0)
            : 0;
        const combined = Math.max(dualMax, multiMax);
        if (combined > 0) return Math.min(combined, cap);
    }
    const ruleMax = rule?.referenceLimits?.[mode]?.max;
    if (Number.isInteger(ruleMax) && ruleMax >= 0) {
        return Math.min(ruleMax, cap);
    }
    if (provider === 'toapis') return toapisLimit;
    return policy.maxVideoReferenceAssets;
}
module.exports = {
    MAX_REFERENCE_ASSETS: policy.maxReferenceAssets,
    MAX_VIDEO_REFERENCE_ASSETS: policy.maxVideoReferenceAssets,
    MAX_TOAPIS_VIDEO_REFERENCE_ASSETS: toapisLimit,
    maxVideoReferenceAssets,
};
