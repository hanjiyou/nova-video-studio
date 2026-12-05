'use strict';
const { UUID } = require('../storage/store');
const videoPolicy = require('../tasks/video-policy');
const { JSON_REFERENCE_DRIVER, JSON_IMAGE_DRIVER, JSON_IMAGE_SIZE_DRIVER, ruleForMode, validParameters } = require('../connections/video-rules');
const routing = require('../connections/route-policy');
function invalid() { return Object.assign(new Error('受管请求描述无效。'), { code: 'INPUT_INVALID' }); }
function exact(value, keys) {
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key))) throw invalid();
}
/** Only the host resolves asset IDs. Drivers never supply paths or multipart boundaries. */
function buildRequestInit(request, context, readAsset) {
    const effectiveRule=ruleForMode(videoPolicy.contextRule(context),context.mode);
    if (String(request.method||'POST').toUpperCase()==='POST' && [JSON_REFERENCE_DRIVER,JSON_IMAGE_DRIVER,JSON_IMAGE_SIZE_DRIVER].includes(effectiveRule?.profile) &&
        request.encoding!==effectiveRule.profile) throw invalid();
    const headers = { ...(request.headers || {}) };
    if (request.auth !== undefined) {
        exact(request.auth, ['connectionVersionId']);
        if (!context.connectionVersionId || request.auth.connectionVersionId !== context.connectionVersionId ||
            Object.keys(headers).some(key => key.toLowerCase() === 'authorization')) throw invalid();
        headers.Authorization = 'Bearer ' + context.apiKey;
    }
    const init = { method: request.method || 'POST', headers, redirect: 'manual' };
    if (request.encoding === 'multipart') {
        if (request.body !== undefined || request.json !== undefined || typeof readAsset !== 'function' ||
            !Array.isArray(request.parts) || !request.parts.length || request.parts.length > 64 ||
            Object.keys(headers).some(key => key.toLowerCase() === 'content-type')) throw invalid();
        const form = new FormData();
        for (const part of request.parts) {
            if (part.kind === 'field') {
                exact(part, ['kind', 'name', 'value']);
                if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(part.name) || typeof part.value !== 'string') throw invalid();
                form.append(part.name, part.value);
            } else if (part.kind === 'file') {
                exact(part, ['kind', 'name', 'assetId', 'fileName', 'mimeType']);
                if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(part.name) || !UUID.test(part.assetId) ||
                    typeof part.fileName !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(part.fileName) ||
                    !['image/png', 'image/jpeg'].includes(part.mimeType)) throw invalid();
                if (!context.inputAssets?.some(input => input.assetId === part.assetId)) throw invalid();
                const { bytes, asset } = readAsset(part.assetId);
                if (!Buffer.isBuffer(bytes) || !bytes.length || asset.kind !== 'image' || asset.mimeType !== part.mimeType) throw invalid();
                const signature = part.mimeType === 'image/png' ? bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) : bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
                if (!signature) throw invalid();
                form.append(part.name, new Blob([bytes], { type: part.mimeType }), part.fileName);
            } else throw invalid();
        }
        init.body = form;
    } else if ([JSON_REFERENCE_DRIVER,JSON_IMAGE_DRIVER,JSON_IMAGE_SIZE_DRIVER].includes(request.encoding)) {
        const imageString=[JSON_IMAGE_DRIVER,JSON_IMAGE_SIZE_DRIVER].includes(request.encoding),fixedSize=request.encoding===JSON_IMAGE_SIZE_DRIVER;
        exact(request, ['method','url','encoding','json','references','auth','headers']);
        exact(request.json, imageString?['model','prompt','duration',...(fixedSize?['size']:[])]:['model','prompt','duration','aspect_ratio','resolution']);
        const rule=effectiveRule,body=request.json,inputs=context.inputAssets;
        if (request.method!=='POST' || typeof readAsset!=='function' || !request.auth ||
            !routing.isBuiltin(context) || context.protocol!=='openai' || request.url!==context.baseUrl+'/videos' ||
            rule?.profile!==request.encoding || !validParameters(rule,context.parameters,context.mode) ||
            context.mode!=='video.single_reference' || !Array.isArray(inputs) || inputs.length!==1 ||
            inputs[0].position!==0 || inputs[0].role!=='reference' || !Array.isArray(request.references) || request.references.length!==1 ||
            Object.keys(headers).some(key=>key.toLowerCase()==='content-type') ||
            typeof body.model!=='string' || body.model!==context.model || typeof body.prompt!=='string' || body.prompt!==context.fields?.prompt ||
            !Number.isSafeInteger(body.duration) || body.duration!==context.parameters.seconds ||
            (fixedSize&&body.size!==rule.referenceSize) ||
            (!imageString&&(body.aspect_ratio!==rule.referenceAspectRatio || body.resolution!==rule.referenceResolution))) throw invalid();
        const references=request.references.map((reference,index)=>{
            exact(reference,['assetId','mimeType']);
            if(!UUID.test(reference.assetId) || reference.assetId!==inputs[index].assetId || reference.mimeType!==inputs[index].mimeType ||
                !['image/png','image/jpeg'].includes(reference.mimeType))throw invalid();
            const {bytes,asset}=readAsset(reference.assetId);
            if(!Buffer.isBuffer(bytes)||!bytes.length||asset.assetId!==reference.assetId||asset.kind!=='image'||asset.mimeType!==reference.mimeType)throw invalid();
            const signature=reference.mimeType==='image/png'?bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])):bytes[0]===255&&bytes[1]===216&&bytes[2]===255;
            if(!signature)throw invalid();
            return {url:'data:'+reference.mimeType+';base64,'+bytes.toString('base64')};
        });
        init.headers['Content-Type']='application/json';
        init.body=JSON.stringify(imageString?{...body,image:references[0].url}:{...body,reference_images:references});
    } else {
        if (request.parts !== undefined || (request.encoding !== undefined && request.encoding !== 'json')) throw invalid();
        const body = request.json === undefined ? request.body : request.json;
        if (body !== undefined) {
            init.body = typeof body === 'string' ? body : JSON.stringify(body);
            if (!Object.keys(headers).some(key => key.toLowerCase() === 'content-type')) headers['Content-Type'] = 'application/json';
        }
    }
    return init;
}
module.exports = { buildRequestInit };
