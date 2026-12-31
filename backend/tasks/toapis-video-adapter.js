'use strict';
const { TOAPIS_URL } = require('../connections/capabilities');
const {
    TOAPIS_RULES,
    TOAPIS_H3_DRIVER,
    TOAPIS_MAGI_DRIVER,
    TOAPIS_MUSE_DRIVER,
    isToapisVideoDriver,
    allowedAspectRatios,
    validParameters,
    validPrompt,
    validReferences,
} = require('../connections/video-rules');
const { modelRejected } = require('../connections/model-catalog');
const { containsCredential } = require('../connections/redaction');
const { isQueryableUpstreamTaskId, encodeUpstreamTaskId } = require('../plugin-runtime/upstream-id');
const videoPolicy = require('./video-policy');
const { validateToapisImageBytes } = require('./image-constraints');

const ADAPTER_ID = TOAPIS_RULES.adapterId;
const ADAPTER_VERSION = TOAPIS_RULES.adapterVersion;
const SUBMIT_TIMEOUT_MS = 90000;
const UPLOAD_TIMEOUT_MS = 90000;
const POLL_TIMEOUT_MS = 20000;

function failure(code, fields = {}) {
    return Object.assign(new Error(code), { code, ...fields });
}

function credentialFree(value, key) {
    if (containsCredential(typeof value === 'string' ? value : JSON.stringify(value), key))
        throw failure('RESPONSE_CREDENTIAL_REDACTED', { credentialRedacted: true });
}

function h3RolesForMode(mode, uploadedUrls, maxMulti = 9) {
    if (mode === 'video.text') {
        if (uploadedUrls.length !== 0) throw failure('INPUT_INVALID');
        return [];
    }
    if (mode === 'video.single_reference') {
        if (uploadedUrls.length !== 1) throw failure('INPUT_INVALID');
        return [{ url: uploadedUrls[0], role: 'first_frame' }];
    }
    if (mode === 'video.first_last_frame') {
        if (uploadedUrls.length !== 2) throw failure('INPUT_INVALID');
        return [
            { url: uploadedUrls[0], role: 'first_frame' },
            { url: uploadedUrls[1], role: 'last_frame' },
        ];
    }
    if (mode === 'video.multi_reference') {
        if (uploadedUrls.length < 1 || uploadedUrls.length > maxMulti) throw failure('INPUT_INVALID');
        return uploadedUrls.map(url => ({ url, role: 'reference_image' }));
    }
    throw failure('INPUT_INVALID');
}

function validateUploadedUrl(value, apiKey) {
    if (typeof value !== 'string' || !value.trim() || value.length > 4096 || /[\s\p{Cc}]/u.test(value))
        throw failure('UPLOAD_URL_INVALID', { transmission: 'not_dispatched', phase: 'reference_upload' });
    let url;
    try { url = new URL(value); } catch {
        throw failure('UPLOAD_URL_INVALID', { transmission: 'not_dispatched', phase: 'reference_upload' });
    }
    if (url.protocol !== 'https:' || url.username || url.password || url.hash || containsCredential(url.href, apiKey))
        throw failure('UPLOAD_URL_INVALID', { transmission: 'not_dispatched', phase: 'reference_upload' });
    return url.href;
}

function sanitizeDecimalString(value) {
    if (typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value.trim()) && value.length <= 64) return value.trim();
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
    return null;
}

function sanitizeBilling(payload, apiKey) {
    if (!payload || typeof payload !== 'object') return null;
    const rawBilling = payload.billing;
    if (!rawBilling || typeof rawBilling !== 'object' || Array.isArray(rawBilling)) return null;
    const status = ['pending', 'settled', 'refunded'].includes(rawBilling.status) ? rawBilling.status : null;
    if (!status) return null;
    const credits = sanitizeDecimalString(rawBilling.credits);
    const costUsd = sanitizeDecimalString(rawBilling.cost_usd);
    const result = {
        status,
        ...(credits !== null ? { credits } : {}),
        ...(costUsd !== null ? { costUsd } : {}),
    };
    const rawUsage = payload.usage;
    if (rawUsage && typeof rawUsage === 'object' && !Array.isArray(rawUsage)) {
        const usage = {};
        if (['per_request', 'per_image', 'per_second', 'per_token'].includes(rawUsage.charge_type))
            usage.chargeType = rawUsage.charge_type;
        for (const [src, dst] of [['output_seconds', 'outputSeconds'], ['input_images', 'inputImages'], ['requests', 'requests'], ['results', 'results'], ['billed_tokens', 'billedTokens']]) {
            if (Number.isSafeInteger(rawUsage[src]) && rawUsage[src] >= 0) usage[dst] = rawUsage[src];
        }
        if (Object.keys(usage).length) result.usage = usage;
    }
    if (containsCredential(JSON.stringify(result), apiKey)) return null;
    return result;
}

function buildH3SubmitBody(snapshot, rule, resolution, uploadedUrls) {
    const maxMulti = rule.referenceLimits?.['video.multi_reference']?.max ?? 9;
    const imageWithRoles = h3RolesForMode(snapshot.mode, uploadedUrls, maxMulti);
    const body = {
        model: snapshot.model,
        prompt: snapshot.prompt,
        duration: snapshot.parameters.seconds,
        resolution,
    };
    if (allowedAspectRatios(rule, snapshot.mode).length > 0 && snapshot.parameters.aspectRatio) {
        body.aspect_ratio = snapshot.parameters.aspectRatio;
    }
    if (rule.seedSupported !== false && snapshot.parameters.seed !== undefined) {
        body.seed = snapshot.parameters.seed;
    }
    if (imageWithRoles.length > 0) {
        body.image_with_roles = imageWithRoles;
    }
    return body;
}

function buildMagiSubmitBody(snapshot, rule, resolution, uploadedUrls) {
    const modeMap = {
        'video.text': 'text_to_video',
        'video.single_reference': 'first_frame_image_to_video',
        'video.first_last_frame': 'first_frame_image_to_video',
        'video.multi_reference': 'reference_to_video',
    };
    const videoGenerationMode = modeMap[snapshot.mode];
    if (!videoGenerationMode) throw failure('INPUT_INVALID');
    const body = {
        model: snapshot.model,
        video_generation_mode: videoGenerationMode,
        prompt: snapshot.prompt,
        duration: snapshot.parameters.seconds,
        resolution,
    };
    if (allowedAspectRatios(rule, snapshot.mode).length > 0 && snapshot.parameters.aspectRatio) {
        body.aspect_ratio = snapshot.parameters.aspectRatio;
    }
    if (rule.seedSupported !== false && snapshot.parameters.seed !== undefined) {
        body.seed = snapshot.parameters.seed;
    }
    if (snapshot.mode === 'video.text') {
        if (uploadedUrls.length !== 0) throw failure('INPUT_INVALID');
    } else if (snapshot.mode === 'video.single_reference') {
        if (uploadedUrls.length !== 1) throw failure('INPUT_INVALID');
        body.image_urls = [uploadedUrls[0]];
    } else if (snapshot.mode === 'video.first_last_frame') {
        if (uploadedUrls.length !== 2) throw failure('INPUT_INVALID');
        body.image_urls = [uploadedUrls[0]];
        body.last_frame_url = uploadedUrls[1];
    } else if (snapshot.mode === 'video.multi_reference') {
        const maxMulti = rule.referenceLimits?.['video.multi_reference']?.max ?? 10;
        if (uploadedUrls.length < 1 || uploadedUrls.length > maxMulti) throw failure('INPUT_INVALID');
        body.image_urls = [...uploadedUrls];
    }
    return body;
}

function buildMuseSubmitBody(snapshot, rule, resolution, uploadedUrls) {
    // Normal generation modes omit video_mode (reserved for edit/extend).
    const body = {
        model: snapshot.model,
        prompt: snapshot.prompt,
        duration: snapshot.parameters.seconds,
        resolution,
    };
    if (allowedAspectRatios(rule, snapshot.mode).length > 0 && snapshot.parameters.aspectRatio) {
        body.aspect_ratio = snapshot.parameters.aspectRatio;
    }
    if (snapshot.mode === 'video.text') {
        if (uploadedUrls.length !== 0) throw failure('INPUT_INVALID');
    } else if (snapshot.mode === 'video.single_reference') {
        if (uploadedUrls.length !== 1) throw failure('INPUT_INVALID');
        body.first_frame_image = uploadedUrls[0];
    } else if (snapshot.mode === 'video.first_last_frame') {
        if (uploadedUrls.length !== 2) throw failure('INPUT_INVALID');
        body.first_frame_image = uploadedUrls[0];
        body.last_frame_image = uploadedUrls[1];
    } else if (snapshot.mode === 'video.multi_reference') {
        const maxMulti = rule.referenceLimits?.['video.multi_reference']?.max ?? 20;
        if (uploadedUrls.length < 1 || uploadedUrls.length > maxMulti) throw failure('INPUT_INVALID');
        body.image_urls = [...uploadedUrls];
    } else {
        throw failure('INPUT_INVALID');
    }
    return body;
}

const PROTOCOL_SUBMIT_BUILDERS = Object.freeze({
    [TOAPIS_H3_DRIVER]: buildH3SubmitBody,
    [TOAPIS_MAGI_DRIVER]: buildMagiSubmitBody,
    [TOAPIS_MUSE_DRIVER]: buildMuseSubmitBody,
});

function buildSubmitBody(snapshot, rule, uploadedUrls, clientBusinessId) {
    if (!rule || !isToapisVideoDriver(rule.profile)) throw failure('CAPABILITY_UNVERIFIED');
    if (!validParameters(rule, snapshot.parameters, snapshot.mode)) throw failure('INPUT_INVALID');
    if (!validReferences(rule, snapshot.mode, snapshot.inputAssets)) throw failure('INPUT_INVALID');
    const resolution = rule.wireResolution?.[snapshot.parameters.resolution];
    if (!resolution) throw failure('INPUT_INVALID');
    const builder = PROTOCOL_SUBMIT_BUILDERS[rule.profile];
    if (!builder) throw failure('CAPABILITY_UNVERIFIED');
    const body = builder(snapshot, rule, resolution, uploadedUrls);
    if (typeof clientBusinessId === 'string' && clientBusinessId.trim()) {
        body.client_business_id = clientBusinessId.trim();
    }
    return body;
}

function extractResultSources(payload, apiKey) {
    const items = payload?.result?.data;
    if (!Array.isArray(items) || !items.length || items.length > 32) return [];
    const sources = [];
    for (const item of items) {
        if (typeof item?.url !== 'string' || !item.url.trim()) continue;
        let url;
        try { url = new URL(item.url); } catch { throw failure('REMOTE_STATUS_UNKNOWN'); }
        if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.hash || containsCredential(url.href, apiKey))
            throw failure('REMOTE_STATUS_UNKNOWN');
        // Never forward ToAPIs API keys to result or CDN URLs.
        sources.push({ kind: 'url', url: url.href, authScope: 'none', mediaKind: 'video' });
    }
    return sources;
}

function readIdentityField(payload, field, expected, { required = false, errorCode, httpStatus, missingOutcome, invalidOutcome, mismatchOutcome }) {
    if (!Object.hasOwn(payload, field) || payload[field] === undefined) {
        if (required) throw failure(errorCode, { parseOutcome: missingOutcome, ...(httpStatus !== undefined ? { httpStatus } : {}) });
        return null;
    }
    if (typeof payload[field] !== 'string' || !payload[field].trim()) {
        throw failure(errorCode, { parseOutcome: invalidOutcome, ...(httpStatus !== undefined ? { httpStatus } : {}) });
    }
    const value = payload[field].trim();
    if (expected !== undefined && expected !== null && value !== expected) {
        throw failure(errorCode, { parseOutcome: mismatchOutcome, ...(httpStatus !== undefined ? { httpStatus } : {}) });
    }
    return value;
}

function createToapisVideoAdapter({ validateCapability, readAsset, fetchImpl = (...args) => fetch(...args), version = ADAPTER_VERSION }) {
    if (version !== ADAPTER_VERSION) throw failure('ADAPTER_UNAVAILABLE');

    function resolveRule(snapshot, auth) {
        if (auth.provider !== 'toapis' || auth.baseUrl !== TOAPIS_URL || auth.protocol !== 'openai')
            throw failure('CAPABILITY_UNVERIFIED');
        const capability = validateCapability(snapshot, auth);
        const rule = videoPolicy.frozenRule(capability);
        if (!rule || !isToapisVideoDriver(rule.profile) || !rule.submissionEnabled)
            throw failure('CAPABILITY_UNVERIFIED');
        if (!validPrompt(rule, snapshot.prompt) || !validParameters(rule, snapshot.parameters, snapshot.mode) || !validReferences(rule, snapshot.mode, snapshot.inputAssets))
            throw failure('INPUT_INVALID');
        return rule;
    }

    async function fetchJson(url, init, timeoutMs, auth) {
        const controller = new AbortController();
        const budget = Math.min(timeoutMs, Math.max(100, auth.remainingMs?.() ?? timeoutMs));
        const timer = setTimeout(() => controller.abort(), budget);
        const abort = () => controller.abort();
        auth.signal?.addEventListener('abort', abort, { once: true });
        if (auth.signal?.aborted) controller.abort();
        try {
            const response = await fetchImpl(url, { ...init, redirect: 'manual', signal: controller.signal });
            if (response.status >= 300 && response.status < 400) {
                await response.body?.cancel();
                return { response, redirectRejected: true, text: '', payload: null };
            }
            const text = await response.text();
            auth.checkpoint?.();
            let payload = null, parseError = false;
            try { payload = JSON.parse(text); } catch { parseError = true; }
            return { response, redirectRejected: false, text, payload, parseError };
        } finally {
            clearTimeout(timer);
            auth.signal?.removeEventListener('abort', abort);
        }
    }

    return {
        id: ADAPTER_ID,
        version: ADAPTER_VERSION,
        preflight(_task, snapshot, auth) {
            if (containsCredential(JSON.stringify(snapshot), auth.apiKey)) throw failure('INPUT_INVALID');
            resolveRule(snapshot, auth);
            for (const input of snapshot.inputAssets) {
                const { asset, bytes } = readAsset(input.assetId);
                if (asset.kind !== 'image') throw failure('IMAGE_CONSTRAINT_INVALID');
                validateToapisImageBytes(bytes, asset.mimeType);
            }
        },
        async uploadReferences(_task, snapshot, auth) {
            if (!snapshot.inputAssets.length) return [];
            let currentAuth = auth.refreshAuth ? auth.refreshAuth() : auth;
            resolveRule(snapshot, currentAuth);
            const uploadedUrls = [];
            for (let index = 0; index < snapshot.inputAssets.length; index++) {
                auth.checkpoint?.();
                // Re-verify the frozen connection version's credential before EVERY upload request.
                currentAuth = auth.refreshAuth ? auth.refreshAuth() : currentAuth;
                const input = snapshot.inputAssets[index];
                const { asset, bytes } = readAsset(input.assetId);
                validateToapisImageBytes(bytes, asset.mimeType);
                const ext = asset.mimeType === 'image/png' ? 'png' : 'jpg';
                const form = new FormData();
                form.append('file', new Blob([bytes], { type: asset.mimeType }), `reference-${index + 1}.${ext}`);
                form.append('purpose', 'generation');
                auth.diagnostic?.('request_started', { operation: 'upload', position: index });
                let result;
                try {
                    result = await fetchJson(currentAuth.baseUrl + '/uploads/images', {
                        method: 'POST',
                        headers: { Authorization: 'Bearer ' + currentAuth.apiKey, Accept: 'application/json' },
                        body: form,
                    }, UPLOAD_TIMEOUT_MS, auth);
                } catch (error) {
                    if (error.code === 'TASK_EXECUTION_ENDED') throw error;
                    throw failure('UPLOAD_FAILED', { transmission: 'not_dispatched', phase: 'reference_upload', cause: error });
                }
                if (result.redirectRejected)
                    throw failure('UPLOAD_URL_INVALID', { transmission: 'not_dispatched', phase: 'reference_upload', httpStatus: result.response.status });
                credentialFree(result.text, currentAuth.apiKey);
                if (!result.response.ok) {
                    if ([401, 403].includes(result.response.status))
                        throw failure('AUTH_REJECTED', { transmission: 'not_dispatched', phase: 'credential', httpStatus: result.response.status });
                    throw failure('UPLOAD_FAILED', { transmission: 'not_dispatched', phase: 'reference_upload', httpStatus: result.response.status });
                }
                if (result.parseError || !result.payload || result.payload.success === false)
                    throw failure('UPLOAD_FAILED', { transmission: 'not_dispatched', phase: 'reference_upload', httpStatus: result.response.status });
                credentialFree(result.payload, currentAuth.apiKey);
                const url = validateUploadedUrl(result.payload?.data?.url, currentAuth.apiKey);
                uploadedUrls.push(url);
            }
            return uploadedUrls;
        },
        async submit(task, snapshot, auth) {
            auth.checkpoint?.();
            const currentAuth = auth.refreshAuth ? auth.refreshAuth() : auth;
            const rule = resolveRule(snapshot, currentAuth);
            const uploadedUrls = Array.isArray(auth.uploadedReferences) ? auth.uploadedReferences : [];
            if (uploadedUrls.length !== snapshot.inputAssets.length)
                throw failure('INPUT_INVALID');
            const safeUrls = uploadedUrls.map(url => validateUploadedUrl(url, currentAuth.apiKey));
            const body = buildSubmitBody(snapshot, rule, safeUrls, task.client_business_id);
            const serialized = JSON.stringify(body);
            if (containsCredential(serialized, currentAuth.apiKey)) throw failure('INPUT_INVALID');
            auth.phase?.('submitting');
            auth.diagnostic?.('request_started', { operation: 'submit' });
            const result = await fetchJson(currentAuth.baseUrl + '/videos/generations', {
                method: 'POST',
                headers: {
                    Authorization: 'Bearer ' + currentAuth.apiKey,
                    'Content-Type': 'application/json',
                    Accept: 'application/json',
                },
                body: serialized,
            }, SUBMIT_TIMEOUT_MS, auth);
            if (result.redirectRejected)
                throw failure('SUBMISSION_UNKNOWN', { httpStatus: result.response.status, parseOutcome: 'redirect_rejected' });
            auth.phase?.('receiving');
            auth.diagnostic?.('response_headers', { httpStatus: result.response.status });
            auth.diagnostic?.('body_received', { byteLength: Buffer.byteLength(result.text) });
            auth.phase?.('parsing');
            if (result.parseError)
                throw failure('SUBMISSION_UNKNOWN', { parseOutcome: 'invalid_json', httpStatus: result.response.status, retryAfter: result.response.headers.get('retry-after') });
            const payload = result.payload;
            try {
                credentialFree(result.text, currentAuth.apiKey);
                credentialFree(payload, currentAuth.apiKey);
            } catch (error) {
                error.httpStatus = result.response.status;
                throw error;
            }
            // Reject any non-2xx response (e.g., 502 with an error/trace "id") BEFORE accepting any task ID.
            if (!result.response.ok) {
                throw failure('SUBMISSION_UNKNOWN', {
                    httpStatus: result.response.status,
                    retryAfter: result.response.headers.get('retry-after'),
                    transmission: 'response_received',
                    modelUnavailable: modelRejected(payload, result.response.status),
                    definiteRejection: result.response.status >= 400 && result.response.status < 500 &&
                        (Boolean(payload?.error || payload?.message || payload?.msg) || modelRejected(payload, result.response.status)),
                });
            }
            if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
                throw failure('SUBMISSION_UNKNOWN', { parseOutcome: 'invalid_payload', httpStatus: result.response.status });
            }
            const extracted = typeof payload.id === 'string' && payload.id.trim() ? payload.id.trim() : undefined;
            if (!extracted) throw failure('SUBMISSION_UNKNOWN', { parseOutcome: 'missing_task_id', httpStatus: result.response.status });
            if (!isQueryableUpstreamTaskId(extracted) || containsCredential(extracted, currentAuth.apiKey))
                throw failure('SUBMISSION_UNKNOWN', { parseOutcome: 'invalid_task_id', httpStatus: result.response.status });
            if (Object.hasOwn(payload, 'status') && payload.status !== undefined && (typeof payload.status !== 'string' || !payload.status.trim())) {
                throw failure('SUBMISSION_UNKNOWN', { parseOutcome: 'invalid_status', httpStatus: result.response.status });
            }
            // Verify any explicitly returned identity fields BEFORE onAccepted, writing ID/billing, or downloading immediate results.
            readIdentityField(payload, 'client_business_id', task.client_business_id, {
                required: false,
                errorCode: 'SUBMISSION_UNKNOWN',
                httpStatus: result.response.status,
                invalidOutcome: 'invalid_business_id',
                mismatchOutcome: 'business_id_mismatch',
            });
            readIdentityField(payload, 'model', snapshot.model, {
                required: false,
                errorCode: 'SUBMISSION_UNKNOWN',
                httpStatus: result.response.status,
                invalidOutcome: 'invalid_model',
                mismatchOutcome: 'model_mismatch',
            });
            const billing = sanitizeBilling(payload, currentAuth.apiKey);
            const immediateSources = payload.status === 'completed' ? extractResultSources(payload, currentAuth.apiKey) : [];
            if (payload.status === 'completed' && !immediateSources.length) {
                throw failure('SUBMISSION_UNKNOWN', { parseOutcome: 'missing_result_url', httpStatus: result.response.status });
            }
            auth.onAccepted?.(extracted);
            return {
                upstreamTaskId: extracted,
                ...(billing ? { billing } : {}),
                ...(immediateSources.length ? { resultSources: immediateSources } : {}),
            };
        },
        async poll(task, snapshot, auth, options = {}) {
            auth.checkpoint?.();
            resolveRule(snapshot, auth);
            const queryId = options.queryId || task.upstream_task_id;
            const encoded = encodeUpstreamTaskId(queryId);
            const started = performance.now();
            auth.diagnostic?.('request_started', { operation: 'poll' });
            const result = await fetchJson(auth.baseUrl + '/videos/generations/' + encoded, {
                method: 'GET',
                headers: { Authorization: 'Bearer ' + auth.apiKey, Accept: 'application/json' },
            }, POLL_TIMEOUT_MS, auth);
            if (result.redirectRejected)
                throw failure('REMOTE_STATUS_UNKNOWN', { httpStatus: result.response.status });
            auth.diagnostic?.('query_response', { operation: 'poll', httpStatus: result.response.status, durationMs: Math.round(performance.now() - started) });
            auth.diagnostic?.('query_body', { operation: 'poll', byteLength: Buffer.byteLength(result.text), durationMs: Math.round(performance.now() - started) });
            if (result.parseError)
                throw failure(result.response.ok ? 'REMOTE_STATUS_UNKNOWN' : 'POLL_TRANSIENT', { parseOutcome: 'invalid_json', httpStatus: result.response.status, retryAfter: result.response.headers.get('retry-after') });
            credentialFree(result.text, auth.apiKey);
            credentialFree(result.payload, auth.apiKey);
            if (!result.response.ok) {
                throw failure('POLL_TRANSIENT', { httpStatus: result.response.status, retryAfter: result.response.headers.get('retry-after') });
            }
            const payload = result.payload;
            if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
                throw failure('REMOTE_STATUS_UNKNOWN', { parseOutcome: 'invalid_payload' });
            }
            const rawStatus = typeof payload.status === 'string' ? payload.status : '';
            const remoteState = ({ queued: 'queued', in_progress: 'generating', completed: 'completed', failed: 'failed' })[rawStatus] || 'unknown';
            const progress = typeof payload.progress === 'number' && Number.isFinite(payload.progress) && payload.progress >= 0 && payload.progress <= 100 ? payload.progress : undefined;
            const billing = sanitizeBilling(payload, auth.apiKey);
            const isReconcile = Boolean(options.queryId);
            const upstreamTaskId = typeof payload.id === 'string' && isQueryableUpstreamTaskId(payload.id.trim()) ? payload.id.trim() : null;

            // Ordinary GET by upstream ID requires matching id; optional model & client_business_id if provided must be valid and matching.
            // Explicit business-ID reconcile requires all three (id, client_business_id, model) present, valid, and matching.
            if (!upstreamTaskId) {
                throw failure('REMOTE_STATUS_UNKNOWN', { parseOutcome: 'missing_task_id' });
            }
            if (!isReconcile && task.upstream_task_id && upstreamTaskId !== task.upstream_task_id) {
                throw failure('REMOTE_STATUS_UNKNOWN', { parseOutcome: 'task_id_mismatch' });
            }
            const clientBusinessId = readIdentityField(payload, 'client_business_id', task.client_business_id, {
                required: isReconcile,
                errorCode: 'REMOTE_STATUS_UNKNOWN',
                missingOutcome: 'missing_business_id',
                invalidOutcome: 'invalid_business_id',
                mismatchOutcome: 'business_id_mismatch',
            });
            const model = readIdentityField(payload, 'model', snapshot.model, {
                required: isReconcile,
                errorCode: 'REMOTE_STATUS_UNKNOWN',
                missingOutcome: 'missing_model',
                invalidOutcome: 'invalid_model',
                mismatchOutcome: 'model_mismatch',
            });

            const resultSources = remoteState === 'completed' ? extractResultSources(payload, auth.apiKey) : [];
            if (remoteState === 'completed' && !resultSources.length) {
                throw failure('REMOTE_STATUS_UNKNOWN', { parseOutcome: 'missing_result_url' });
            }
            return {
                remoteState,
                rawStatus,
                progress,
                ...(billing ? { billing } : {}),
                ...(resultSources.length ? { resultSources } : {}),
                upstreamTaskId,
                clientBusinessId,
                model,
            };
        },
    };
}

module.exports = {
    ADAPTER_ID,
    ADAPTER_VERSION,
    rolesForMode: h3RolesForMode,
    h3RolesForMode,
    validateUploadedUrl,
    sanitizeBilling,
    buildSubmitBody,
    extractResultSources,
    createToapisVideoAdapter,
};
