// Makes a new PNG file from the pixels of another one. Whoever looks at a picture sees only its pixels, but the
// file can also hold text, data after its end, or colours under full transparency. None of that is taken over.
import { crc32, deflateSync, inflateSync } from 'node:zlib';

const SIGNATURE = Buffer.from('\x89PNG\r\n\x1a\n', 'latin1');
// 8 bits for each of red, green and blue, not interlaced. That is how Chromium writes a screenshot.
const RGB = Buffer.from([8, 2, 0, 0, 0]);
const LAST_FILTER = 4;

function chunk(type, body) {
  const data = Buffer.alloc(body.length + 12);
  data.writeUInt32BE(body.length, 0);
  data.write(type, 4, 'latin1');
  body.copy(data, 8);
  data.writeUInt32BE(crc32(data.subarray(4, -4)), data.length - 4);
  return data;
}

// The header and the packed pixels, or null when the file doesn't go from a header to an end.
function parts(data) {
  if (!data.subarray(0, SIGNATURE.length).equals(SIGNATURE)) return null;
  let header;
  const packed = [];
  for (let at = SIGNATURE.length; at + 12 <= data.length; ) {
    const end = at + 12 + data.readUInt32BE(at);
    if (end > data.length) return null;
    const type = data.toString('latin1', at + 4, at + 8);
    const body = data.subarray(at + 8, end - 4);
    if (!header) {
      if (type !== 'IHDR' || body.length !== 13) return null;
      header = body;
    } else if (type === 'IDAT') packed.push(body);
    else if (type === 'IEND') return { header, packed: Buffer.concat(packed) };
    at = end;
  }
  return null;
}

export const pngWidth = (data) => data.readUInt32BE(SIGNATURE.length + 8);

// Returns null for what is no whole RGB picture of one of these widths and at most this height.
export function rebuildPng(data, widths, maxHeight) {
  const found = parts(data);
  if (!found || !found.header.subarray(8).equals(RGB)) return null;
  const [width, height] = [found.header.readUInt32BE(0), found.header.readUInt32BE(4)];
  if (!widths.includes(width) || !height || height > maxHeight) return null;
  // Every row begins with a byte that names its filter.
  const row = 1 + width * 3;
  let unpacked;
  try {
    // With the limit a small file can't fill the memory.
    unpacked = inflateSync(found.packed, { maxOutputLength: row * height, info: true });
  } catch {
    return null;
  }
  const { buffer: pixels, engine } = unpacked;
  if (pixels.length !== row * height || engine.bytesWritten !== found.packed.length) return null;
  for (let at = 0; at < pixels.length; at += row) if (pixels[at] > LAST_FILTER) return null;
  return Buffer.concat([SIGNATURE, chunk('IHDR', found.header), chunk('IDAT', deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))]);
}
