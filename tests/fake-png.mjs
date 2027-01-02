import { crc32, deflateSync } from 'node:zlib';

export function pngChunk(type, body = Buffer.alloc(0)) {
  const data = Buffer.alloc(body.length + 12);
  data.writeUInt32BE(body.length, 0);
  data.write(type, 4, 'latin1');
  body.copy(data, 8);
  data.writeUInt32BE(crc32(data.subarray(4, -4)), data.length - 4);
  return data;
}

// A PNG file of this width, black unless "pixels" says otherwise: one byte for the filter and three for each pixel
// in every row. "extra" are chunks before the picture, and "tail" is what follows the end.
export function fakePng(width, { height = 8, color = 2, pixels = Buffer.alloc(height * (1 + width * 3)), body = deflateSync(pixels), extra = [], tail = '' } = {}) {
  const header = Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 8, color, 0, 0, 0]);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  return Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), pngChunk('IHDR', header), ...extra, pngChunk('IDAT', body), pngChunk('IEND'), Buffer.from(tail)]);
}
