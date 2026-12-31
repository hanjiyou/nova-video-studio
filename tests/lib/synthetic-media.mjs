import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PNG } from 'pngjs';
import { REPO_ROOT } from './paths.mjs';

const VALID_MP4_FIXTURE = path.join(REPO_ROOT, 'backend', 'test', 'fixtures', 'b2', 'valid-video.mp4');

export function createSyntheticPngBuffer({ width = 512, height = 512, rgb = [40, 120, 220], seedByte = 0 } = {}) {
  const png = new PNG({ width, height, colorType: 2 });
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (width * y + x) << 2;
      png.data[idx] = (rgb[0] + ((x + seedByte) & 7)) & 255;
      png.data[idx + 1] = (rgb[1] + ((y + seedByte) & 7)) & 255;
      png.data[idx + 2] = rgb[2] & 255;
      png.data[idx + 3] = 255;
    }
  }
  return PNG.sync.write(png, { colorType: 2 });
}

export function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

export function writeSyntheticPng(directory, filename, options = {}) {
  fs.mkdirSync(directory, { recursive: true });
  const bytes = createSyntheticPngBuffer(options);
  const filePath = path.join(directory, filename);
  fs.writeFileSync(filePath, bytes);
  return {
    filePath,
    filename,
    bytes,
    byteLength: bytes.length,
    sha256: sha256Hex(bytes),
    width: options.width ?? 512,
    height: options.height ?? 512,
  };
}

export function createSyntheticPngSet(directory, count, { width = 512, height = 512, prefix = 'ref' } = {}) {
  const list = [];
  for (let i = 0; i < count; i++) {
    const rgb = [(25 + i * 21) % 255, (70 + i * 17) % 255, (210 - i * 15 + 255) % 255];
    list.push(writeSyntheticPng(directory, `${prefix}-${String(i + 1).padStart(2, '0')}.png`, {
      width,
      height,
      rgb,
      seedByte: i * 11 + 3,
    }));
  }
  return list;
}

export function readSyntheticMp4Fixture() {
  return fs.readFileSync(VALID_MP4_FIXTURE);
}
