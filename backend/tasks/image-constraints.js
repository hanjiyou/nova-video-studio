'use strict';
const TOAPIS_RULES = require('../connections/toapis-h3-rules.json');
const CONSTRAINTS = TOAPIS_RULES.imageConstraints;
const PNG_MAGIC = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function constraintError(message) {
    return Object.assign(new Error(message), { code: 'IMAGE_CONSTRAINT_INVALID', statusCode: 400 });
}

function parsePngDimensions(bytes) {
    if (!Buffer.isBuffer(bytes) || bytes.length < 24 || !bytes.subarray(0, 8).equals(PNG_MAGIC)) return null;
    if (bytes.toString('ascii', 12, 16) !== 'IHDR') return null;
    const width = bytes.readUInt32BE(16);
    const height = bytes.readUInt32BE(20);
    return width > 0 && height > 0 ? { width, height } : null;
}

function parseJpegDimensions(bytes) {
    if (!Buffer.isBuffer(bytes) || bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
    let offset = 2;
    while (offset + 1 < bytes.length) {
        if (bytes[offset] !== 0xff) return null;
        while (offset < bytes.length && bytes[offset] === 0xff) offset++;
        if (offset >= bytes.length) return null;
        const marker = bytes[offset++];
        if (marker === 0xd9 || marker === 0xda) break; // EOI or SOS
        if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue; // Standalone markers
        if (offset + 1 >= bytes.length) return null;
        const length = bytes.readUInt16BE(offset);
        if (length < 2 || offset + length > bytes.length) return null;
        const isSof = (marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) ||
            (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf);
        if (isSof) {
            if (length < 7 || offset + 7 > bytes.length) return null;
            const height = bytes.readUInt16BE(offset + 3);
            const width = bytes.readUInt16BE(offset + 5);
            return width > 0 && height > 0 ? { width, height } : null;
        }
        offset += length;
    }
    return null;
}

function parseImageDimensions(bytes, mimeType) {
    if (mimeType === 'image/png') return parsePngDimensions(bytes);
    if (mimeType === 'image/jpeg') return parseJpegDimensions(bytes);
    return parsePngDimensions(bytes) || parseJpegDimensions(bytes);
}

function validateToapisImageBytes(bytes, mimeType) {
    if (!Buffer.isBuffer(bytes) || !bytes.length)
        throw constraintError('参考图片数据为空，无法上传。');
    if (!CONSTRAINTS.mimeTypes.includes(mimeType))
        throw constraintError('ToAPIs 参考图仅支持 PNG 或 JPEG 原图。');
    if (bytes.length > CONSTRAINTS.maxBytes)
        throw constraintError('单张参考图超过 30,000,000 字节上限，请更换较小原图。');
    const dims = parseImageDimensions(bytes, mimeType);
    if (!dims)
        throw constraintError('无法读取参考图有效尺寸或文件格式与扩展名不符。');
    if (dims.width < CONSTRAINTS.minWidth || dims.width > CONSTRAINTS.maxWidth ||
        dims.height < CONSTRAINTS.minHeight || dims.height > CONSTRAINTS.maxHeight)
        throw constraintError(`参考图宽高须在 ${CONSTRAINTS.minWidth}–${CONSTRAINTS.maxWidth} 像素之间（当前 ${dims.width}×${dims.height}）。`);
    // Exact integer check for 0.4 <= width / height <= 2.5
    if (dims.width * 10 < dims.height * 4 || dims.width * 2 > dims.height * 5)
        throw constraintError(`参考图宽高比须在 0.4–2.5 之间（当前 ${dims.width}×${dims.height}）。`);
    return { ...dims, byteLength: bytes.length, mimeType };
}

module.exports = { CONSTRAINTS, parsePngDimensions, parseJpegDimensions, parseImageDimensions, validateToapisImageBytes };
