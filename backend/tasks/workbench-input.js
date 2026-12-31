'use strict';
const { UUID, fail } = require('../storage/store');
const { containsCredential } = require('../connections/redaction');
const { ADAPTER_VERSION: VERSION } = require('./image-policy');
const { controlledImageValidation } = require('./controlled-image-validation');
const { controlledVideoTextValidation } = require('./controlled-video-text-validation');
const { generationEvidenceVerified, TOAPIS_URL } = require('../connections/capabilities');
const videoPolicy = require('./video-policy');
const { videoRule, validParameters } = require('../connections/model-catalog');
const { LEGACY, TOAPIS_RULES, validPrompt, validReferences } = require('../connections/video-rules');
const multiReference = require('./multi-reference-policy');
const imagePolicy = require('./image-policy');
const { MAX_REFERENCE_ASSETS, MAX_VIDEO_REFERENCE_ASSETS } = require('../storage/application-limits');
const { normalizeWorkName } = require('../storage/work-names');
const { validateToapisImageBytes } = require('./image-constraints');

const COUNTS = {
    'image.text': [0, 0],
    'image.reference': [1, 1],
    'video.text': [0, 0],
    'video.single_reference': [1, 1],
    'video.dual_reference': [2, 2],
    'video.first_last_frame': [2, 2],
    'video.multi_reference': [1, MAX_REFERENCE_ASSETS],
};

function invalid() { return fail('INPUT_INVALID', '模式、参数或有序素材引用无效。'); }

function snapshotFor(body, videoVersion, capability, auth) {
    const keys = ['localRequestId','connectionVersionId','capabilityVersionId','mode','model','prompt','parameters','inputAssets','outputDirectoryVersionId','outputRootRef','groupId','groupName','groupDirectoryVersionId','workName'];
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !keys.includes(key))) throw invalid();
    if (!Object.hasOwn(COUNTS, body.mode) || typeof body.prompt !== 'string' || !body.prompt.trim() || body.prompt.length > 65536 ||
        !body.parameters || typeof body.parameters !== 'object' || Array.isArray(body.parameters) || !Array.isArray(body.inputAssets)) throw invalid();
    for (const key of ['localRequestId','connectionVersionId','capabilityVersionId','outputDirectoryVersionId','outputRootRef','groupId','groupDirectoryVersionId']) {
        if ((['localRequestId','connectionVersionId','capabilityVersionId'].includes(key) || body[key] !== undefined) &&
            (typeof body[key] !== 'string' || !UUID.test(body[key]))) throw invalid();
    }
    const workName = body.workName === undefined ? undefined : normalizeWorkName(body.workName);
    if (body.groupName !== undefined && (typeof body.groupName !== 'string' || body.groupName.length > 48)) throw invalid();
    const [min, max] = COUNTS[body.mode];
    if (body.inputAssets.length < min || body.inputAssets.length > max) throw invalid();
    const inputAssets = body.inputAssets.map((item, position) => {
        if (!item || item.position !== position || item.role !== 'reference' || typeof item.assetId !== 'string' || !UUID.test(item.assetId) ||
            Object.keys(item).some(key => !['position','role','assetId'].includes(key))) throw invalid();
        return { assetId: item.assetId.toLowerCase(), position, role: 'reference' };
    });
    const image = body.mode.startsWith('image.');
    const isToapis = !image && (auth?.provider === 'toapis' || capability?.provider === 'toapis');
    if (!image && !isToapis && body.mode === 'video.first_last_frame') throw invalid();
    if (!image && !isToapis && body.mode === 'video.multi_reference' && (videoVersion !== '1.1.0' || body.inputAssets.length < 3 || body.inputAssets.length > MAX_VIDEO_REFERENCE_ASSETS)) throw invalid();
    // Parse an explicitly selected immutable rule before duplicate detection.
    // A new intent still passes the current-rule gate in createWorkbenchTask.
    const frozen = !image && capability?.model === body.model && capability.mode === body.mode ? videoPolicy.frozenRule(capability) : null;
    const scope = isToapis
        ? { provider: 'toapis', baseUrl: TOAPIS_URL, protocol: 'openai' }
        : { provider: videoPolicy.RULES.provider, baseUrl: videoPolicy.RULES.baseUrl };
    const rule = image ? null : frozen || videoRule(body.model, scope);
    if (image ? !imagePolicy.imageRule(body.model)?.modes.includes(body.mode) : !rule && (isToapis || !LEGACY.driverModels.includes(body.model))) throw invalid();
    if (image) {
        if (!imagePolicy.validParameters(body.parameters, body.model, body.mode)) throw invalid();
    } else if (validPrompt(rule, body.prompt) && validParameters(rule, body.parameters, body.mode) && validReferences(rule, body.mode, body.inputAssets)) {
        // The immutable capability version below distinguishes configured rules from legacy evidence.
    } else if (isToapis || !LEGACY.driverModels.includes(body.model)) {
        if (isToapis && rule && !validPrompt(rule, body.prompt)) {
            throw fail('INPUT_INVALID', `提示词超出 ${body.model} 上限（最多 ${rule.promptMaxLength} 个字符${rule.promptTrimBeforeCount ? '，去首尾空白后计算' : ''}），请精简后重试。`);
        }
        throw invalid();
    }
    else if (body.mode === 'video.text') {
        if (!controlledVideoTextValidation.allowsInput(body) && (body.parameters.seconds !== 6 || Object.keys(body.parameters).length !== 1)) throw invalid();
    } else if (Object.keys(body.parameters).some(key => !['seconds','size'].includes(key)) || body.parameters.seconds !== 6 || body.parameters.size !== '1280x720') throw invalid();
    const adapterId = image ? 'opensosen-flare-image' : isToapis ? TOAPIS_RULES.adapterId : 'plugin:opensosen-video';
    const adapterVersion = image ? VERSION : isToapis ? TOAPIS_RULES.adapterVersion : videoVersion;
    return {
        contractVersion: 1,
        localRequestId: body.localRequestId.toLowerCase(),
        connectionVersionId: body.connectionVersionId.toLowerCase(),
        capabilityVersionId: body.capabilityVersionId.toLowerCase(),
        mode: body.mode,
        model: body.model,
        prompt: body.prompt,
        ...(workName === undefined ? {} : { workName }),
        parameters: { ...body.parameters },
        inputAssets,
        adapterId,
        adapterVersion,
        ...(body.outputDirectoryVersionId ? { outputDirectoryVersionId: body.outputDirectoryVersionId.toLowerCase() } : {}),
        ...(body.outputRootRef ? { outputRootRef: body.outputRootRef.toLowerCase() } : {}),
        ...(body.groupId ? { groupId: body.groupId.toLowerCase() } : {}),
        ...(body.groupName !== undefined ? { groupName: body.groupName } : {}),
        ...(body.groupDirectoryVersionId ? { groupDirectoryVersionId: body.groupDirectoryVersionId.toLowerCase() } : {}),
    };
}

function validateCapability(db, snapshot, auth) {
    const capability = db.prepare('SELECT * FROM model_capabilities WHERE id=?').get(snapshot.capabilityVersionId);
    if (!capability || capability.provider !== auth.provider || capability.base_url !== auth.baseUrl ||
        capability.model !== snapshot.model || capability.mode !== snapshot.mode || capability.protocol !== auth.protocol)
        throw fail('CAPABILITY_UNVERIFIED', '该能力版本与任务连接、模型或模式不匹配。');
    if (videoPolicy.matches(capability, snapshot, auth)) {
        if (!videoPolicy.allows(capability, snapshot, auth))
            throw fail('CAPABILITY_UNVERIFIED', '此型号协议准备完成，仍待验证。');
        return capability;
    }
    const controlledText = controlledVideoTextValidation.allows(snapshot, auth, capability);
    const unverifiedMulti = multiReference.allowsUnverifiedSubmission(capability, snapshot, auth);
    const unverifiedImage = imagePolicy.allowsUnverifiedSubmission(capability, snapshot, auth);
    if (!generationEvidenceVerified(capability) && !controlledImageValidation.allows(snapshot, auth, capability) && !controlledText && !unverifiedMulti && !unverifiedImage)
        throw fail('CAPABILITY_UNVERIFIED', '当前组合尚未取得成功协议证据；保留需求，待受控验证。');
    const parameters = JSON.parse(capability.parameters_json);
    if (snapshot.mode.startsWith('image.') && !unverifiedImage && (snapshot.mode !== 'image.text' ||
        Object.keys(parameters).length || Object.keys(snapshot.parameters || {}).length || snapshot.inputAssets?.length)) throw invalid();
    if (snapshot.mode === 'video.text' && !controlledText && (parameters.encoding !== 'multipart' || parameters.referenceCount !== 0 ||
        parameters.seconds !== 6 || Object.keys(parameters).length !== 3 || snapshot.parameters.seconds !== 6 ||
        Object.keys(snapshot.parameters).length !== 1 || snapshot.inputAssets.length)) throw invalid();
    if (snapshot.mode === 'video.multi_reference' && (!unverifiedMulti || snapshot.parameters.seconds !== parameters.seconds || snapshot.parameters.size !== parameters.size)) throw invalid();
    if (snapshot.mode.startsWith('video.') && !['video.text','video.multi_reference'].includes(snapshot.mode) && !controlledText && (parameters.encoding !== 'multipart' || parameters.inputReferenceName !== 'input_reference' ||
        parameters.referenceCount !== snapshot.inputAssets.length || parameters.seconds !== snapshot.parameters.seconds || parameters.size !== snapshot.parameters.size)) throw invalid();
    return capability;
}

function validateInputs(snapshot, auth, store) {
    if (containsCredential(JSON.stringify(snapshot), auth.apiKey)) throw invalid();
    const isToapis = auth?.provider === 'toapis' || snapshot.adapterId === TOAPIS_RULES.adapterId;
    if (isToapis && !snapshot.mode.startsWith('image.')) {
        const currentRule = videoRule(snapshot.model, { provider: 'toapis', baseUrl: TOAPIS_URL, protocol: 'openai' });
        if (currentRule && !validPrompt(currentRule, snapshot.prompt)) {
            throw fail('INPUT_INVALID', `提示词超出 ${snapshot.model} 上限（最多 ${currentRule.promptMaxLength} 个字符${currentRule.promptTrimBeforeCount ? '，去首尾空白后计算' : ''}），请精简后重试。`);
        }
    }
    for (const input of snapshot.inputAssets) {
        const { asset, bytes } = store.readAsset(input.assetId);
        if (asset.kind !== 'image' || !['image/png', 'image/jpeg'].includes(asset.mimeType) || !bytes.length) throw invalid();
        if (isToapis) validateToapisImageBytes(bytes, asset.mimeType);
    }
}

module.exports = { snapshotFor, validateCapability, validateInputs };
