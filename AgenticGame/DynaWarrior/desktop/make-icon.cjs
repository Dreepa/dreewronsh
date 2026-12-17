'use strict';
// Generates the PLACEHOLDER app icon: a cyan diamond on a dark background.
// Output: desktop/icon.png (256x256) and desktop/icon.ico (PNG-in-ICO, 256x256).
// No dependencies. Run with: node desktop/make-icon.cjs
// Replace both files with real artwork before shipping.

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const SIZE = 256;
const SS = 4; // supersampling per axis for anti-aliasing

const BG = [2, 4, 10];
const CYAN = [0, 229, 255];
const CYAN_DARK = [0, 96, 128];

function mix(a, b, t) {
  return a.map((v, i) => v + (b[i] - v) * t);
}

// Colour of one sample point; coordinates in pixels.
function sample(x, y) {
  const c = SIZE / 2;
  const dx = Math.abs(x - c);
  const dy = Math.abs(y - c);
  const d = dx / 92 + dy / 112; // diamond "radius", 1 = outer edge
  let col = mix(BG, [6, 14, 30], Math.max(0, 1 - Math.hypot(x - c, y - c) / 180));
  if (d <= 1) {
    if (d > 0.84) col = CYAN; // outline
    else if (d < 0.6) col = mix(CYAN_DARK, CYAN, 0.25 + 0.75 * (1 - (y / SIZE))); // inner facet
    else col = [4, 20, 34]; // gap between outline and core
  }
  return col;
}

function renderRGBA() {
  const buf = Buffer.alloc(SIZE * SIZE * 4);
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      const acc = [0, 0, 0];
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const col = sample(x + (sx + 0.5) / SS, y + (sy + 0.5) / SS);
          acc[0] += col[0];
          acc[1] += col[1];
          acc[2] += col[2];
        }
      }
      const i = (y * SIZE + x) * 4;
      buf[i] = Math.round(acc[0] / (SS * SS));
      buf[i + 1] = Math.round(acc[1] / (SS * SS));
      buf[i + 2] = Math.round(acc[2] / (SS * SS));
      buf[i + 3] = 255;
    }
  }
  return buf;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

function encodePng(rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(SIZE, 0);
  ihdr.writeUInt32BE(SIZE, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const stride = SIZE * 4;
  const raw = Buffer.alloc((stride + 1) * SIZE);
  for (let y = 0; y < SIZE; y++) {
    raw[y * (stride + 1)] = 0; // filter: none
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function encodeIco(png) {
  const header = Buffer.alloc(6 + 16);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(1, 4); // image count
  header[6] = 0; // width 256
  header[7] = 0; // height 256
  header[8] = 0; // palette
  header[9] = 0; // reserved
  header.writeUInt16LE(1, 10); // planes
  header.writeUInt16LE(32, 12); // bpp
  header.writeUInt32LE(png.length, 14);
  header.writeUInt32LE(header.length, 18);
  return Buffer.concat([header, png]);
}

const png = encodePng(renderRGBA());
fs.writeFileSync(path.join(__dirname, 'icon.png'), png);
fs.writeFileSync(path.join(__dirname, 'icon.ico'), encodeIco(png));
console.log(`placeholder icon written: icon.png (${png.length} bytes), icon.ico`);
