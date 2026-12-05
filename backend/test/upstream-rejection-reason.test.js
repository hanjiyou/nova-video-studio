'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { submitRejectionReason } = require('../tasks/upstream-rejection-reason');
const invalid = { type: 'invalid_request_error', message: 'request body must be a JSON object' };
const classify = value => submitRejectionReason(JSON.stringify(value));
test('fixed JSON-object reason recognizes direct and bounded JSON-string error wrappers', () => {
    for (const value of [invalid, { error: invalid }, { error: { code: 'invalid_request_error', message: invalid.message } },
        { error: { type: 'fail_to_fetch_task', message: JSON.stringify({ error: invalid }) } },
        { message: JSON.stringify({ error: { message: JSON.stringify({ error: invalid }) } }) }])
        assert.equal(classify(value), 'json_object_required');
});
test('observed two-layer fail_to_fetch_task JSON strings match at the depth-six boundary', () => {
    const payload = { error: { code: 'fail_to_fetch_task', message: JSON.stringify({ code: 'fail_to_fetch_task',
        message: JSON.stringify({ error: { code: 'invalid_request_error', message: 'request body must be a JSON object', type: 'invalid_request_error' } }), data: null }) } };
    assert.equal(classify(payload), 'json_object_required');
});
test('non-JSON, arbitrary prose, unrelated fields and unmatched type/message cannot create a reason', () => {
    for (const text of ['', 'not JSON', '<html>request body must be a JSON object</html>', 'null', '[]']) assert.equal(submitRejectionReason(text), null);
    for (const value of [{ message: invalid.message }, { error: { type: 'invalid_request_error', message: 'another error' } },
        { error: { type: 'fail_to_fetch_task', message: invalid.message } }, { detail: invalid },
        { error: { type: invalid.type }, message: invalid.message }, { error: { ...invalid, message: invalid.message + ' PRIVATE' } }]) assert.equal(classify(value), null);
});
test('oversized responses, oversized nested JSON, excessive depth and node budget fail closed', () => {
    assert.equal(classify({ error: invalid, private: 'x'.repeat(64 * 1024) }), null);
    assert.equal(classify({ message: JSON.stringify({ error: invalid, private: 'x'.repeat(17 * 1024) }) }), null);
    let deep = invalid; for (let i = 0; i < 8; i++) deep = { error: deep }; assert.equal(classify(deep), null);
    const tree = depth => depth ? { error: tree(depth - 1), message: tree(depth - 1), msg: tree(depth - 1) } : 'ordinary';
    assert.equal(classify({ error: tree(3), message: JSON.stringify({ error: invalid }) }), null);
});
test('classifier returns only the fixed enum and never retains unrelated secret fields', () => {
    const privateFields = { key: 'sk-synthetic-private-marker', prompt: 'PRIVATE_PROMPT', url: 'https://private.invalid/?token=PRIVATE', base64: 'data:image/png;base64,UFJJVkFURQ==' };
    assert.equal(classify({ error: invalid, ...privateFields }), 'json_object_required');
    assert.equal(classify({ error: { type: 'fail_to_fetch_task', message: JSON.stringify({ error: invalid, ...privateFields }) } }), 'json_object_required');
});

const registry = require('../plugin-runtime/registry');
const { createPluginAdapter } = require('../tasks/plugin-adapter');
const video = registry.getPlugin('opensosen-video');
const key = 'synthetic-rejection-classification-key', assetId = randomUUID();
const bytes = fs.readFileSync(path.join(__dirname, 'fixtures/workbench-v1/reference-a.png'));
const auth = { provider: 'opensosen', protocol: 'openai', baseUrl: 'https://newapi.opensosen.com/v1', connectionVersionId: randomUUID(), apiKey: key };
const task = { request_json: JSON.stringify({ model: 'grok-imagine-video-1.5-6s', fields: { prompt: 'synthetic input' } }),
    input_snapshot_json: JSON.stringify({ model: 'grok-imagine-video-1.5-6s', mode: 'video.single_reference', connectionVersionId: auth.connectionVersionId,
        prompt: 'synthetic input', parameters: { seconds: 6, size: '1280x720' }, inputAssets: [{ assetId, position: 0, role: 'reference' }] }) };
const options = { readAsset: () => ({ bytes, asset: { kind: 'image', mimeType: 'image/png' } }), getAsset: () => ({ mimeType: 'image/png' }) };
function mock(t, body, status = 400) {
    const original = global.fetch, calls = [];
    global.fetch = async (_url, init) => { calls.push(init); return Response.json(body, { status }); };
    t.after(() => { global.fetch = original; }); return calls;
}
test('supported OpenSosen video rejection exposes only enum metadata after one POST', async t => {
    const calls = mock(t, { error: { type: 'fail_to_fetch_task', message: JSON.stringify({ error: invalid, private: 'PRIVATE_URL_OR_PROMPT' }) } });
    await assert.rejects(createPluginAdapter(video, options).submit(task, {}, auth), error => {
        assert.equal(error.upstreamReason, 'json_object_required'); assert.equal(error.definiteRejection, true);
        assert.equal(error.httpStatus, 400); assert.equal(error.message, 'SUBMISSION_UNKNOWN');
        assert.equal(JSON.stringify(error).includes('PRIVATE_URL_OR_PROMPT'), false); return true;
    });
    assert.equal(calls.length, 1); assert.equal(calls[0].method, 'POST');
});
test('valid accepted ID still wins over a matching non-2xx rejection, without another POST', async t => {
    const calls = mock(t, { id: 'accepted-original-id', error: invalid }); let accepted;
    const result = await createPluginAdapter(video, options).submit(task, {}, { ...auth, onAccepted: id => { accepted = id; } });
    assert.equal(result.upstreamTaskId, 'accepted-original-id'); assert.equal(accepted, 'accepted-original-id'); assert.equal(calls.length, 1);
});
test('polling, other plugins and unbound or image contexts do not acquire video-specific reasons', async t => {
    const calls = mock(t, { error: invalid });
    await assert.rejects(createPluginAdapter(video, options).poll({ ...task, upstream_task_id: 'original-id' }, {}, auth), error => error.upstreamReason === undefined);
    await assert.rejects(createPluginAdapter({ ...video, id: 'synthetic-other-video' }, options).submit(task, {}, auth), error => error.upstreamReason === undefined);
    const synthetic = { ...video, driver: { buildSubmit: context => ({ method: 'POST', url: context.baseUrl + '/videos', json: {} }), extractAcceptedId: () => undefined } };
    for (const change of [{ provider: 'openai-compatible' }, { protocol: 'other' }])
        await assert.rejects(createPluginAdapter(synthetic, options).submit(task, {}, { ...auth, ...change }), error => error.upstreamReason === undefined);
    const imageTask = { ...task, input_snapshot_json: JSON.stringify({ mode: 'image.reference', inputAssets: [] }) };
    await assert.rejects(createPluginAdapter(synthetic, options).submit(imageTask, {}, auth), error => error.upstreamReason === undefined);
    assert.equal(calls.length, 5);
});
test('credential echo continues to hide the whole error instead of adding a reason', async t => {
    mock(t, { error: invalid, private: key });
    await assert.rejects(createPluginAdapter(video, options).submit(task, {}, auth), error => error.credentialRedacted === true && error.upstreamReason === undefined);
});
