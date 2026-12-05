'use strict';
// Return only a fixed reason, never fields copied from an upstream error body.
const MAX_BYTES = 64 * 1024;
const MAX_NESTED_STRING_BYTES = 16 * 1024;
const MAX_DEPTH = 6;
const MAX_NODES = 32;
function submitRejectionReason(text) {
    if (typeof text !== 'string' || Buffer.byteLength(text) > MAX_BYTES) return null;
    let root;
    try { root = JSON.parse(text); } catch { return null; }
    let nodes = 0, parsedBytes = 0;
    function visit(value, depth) {
        if (depth > MAX_DEPTH || ++nodes > MAX_NODES) return null;
        if (typeof value === 'string') {
            const candidate = value.trim();
            if (!candidate.startsWith('{')) return null;
            const bytes = Buffer.byteLength(candidate);
            if (bytes > MAX_NESTED_STRING_BYTES || (parsedBytes += bytes) > MAX_BYTES) return null;
            try { return visit(JSON.parse(candidate), depth + 1); } catch { return null; }
        }
        if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
        if ((value.type === 'invalid_request_error' || value.code === 'invalid_request_error') &&
            typeof value.message === 'string' && /^request body must be a JSON object\.?$/i.test(value.message.trim())) return 'json_object_required';
        for (const key of ['error', 'message', 'msg']) {
            if (!Object.hasOwn(value, key)) continue;
            const reason = visit(value[key], depth + 1);
            if (reason) return reason;
        }
        return null;
    }
    return visit(root, 0);
}
module.exports = { submitRejectionReason };
