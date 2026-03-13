const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const SIZE = 512;

const COLORS = {
  background: '#101010',
  orange: '#f97316',
  orangeDeep: '#c2410c',
  cream: '#fff4e8',
  white: '#ffffff',
  ink: '#1a1a1a',
};

const SHAPES = [
  { kind: 'roundedRect', x: 32, y: 32, width: 448, height: 448, radius: 120, fill: COLORS.background },
  { kind: 'ellipse', cx: 256, cy: 432, rx: 156, ry: 84, fill: COLORS.orangeDeep },
  { kind: 'circle', cx: 166, cy: 156, r: 56, fill: COLORS.orange },
  { kind: 'circle', cx: 346, cy: 156, r: 56, fill: COLORS.orange },
  { kind: 'ellipse', cx: 166, cy: 166, rx: 22, ry: 32, fill: COLORS.cream },
  { kind: 'ellipse', cx: 346, cy: 166, rx: 22, ry: 32, fill: COLORS.cream },
  { kind: 'ellipse', cx: 256, cy: 238, rx: 126, ry: 110, fill: COLORS.orange },
  { kind: 'circle', cx: 166, cy: 298, r: 78, fill: COLORS.orange },
  { kind: 'circle', cx: 346, cy: 298, r: 78, fill: COLORS.orange },
  { kind: 'ellipse', cx: 256, cy: 326, rx: 134, ry: 98, fill: COLORS.orange },
  { kind: 'circle', cx: 206, cy: 252, r: 34, fill: COLORS.ink },
  { kind: 'circle', cx: 306, cy: 252, r: 34, fill: COLORS.ink },
  { kind: 'circle', cx: 206, cy: 252, r: 28, fill: COLORS.white },
  { kind: 'circle', cx: 306, cy: 252, r: 28, fill: COLORS.white },
  { kind: 'circle', cx: 214, cy: 258, r: 10, fill: COLORS.ink },
  { kind: 'circle', cx: 298, cy: 258, r: 10, fill: COLORS.ink },
  { kind: 'circle', cx: 219, cy: 251, r: 4, fill: COLORS.white },
  { kind: 'circle', cx: 303, cy: 251, r: 4, fill: COLORS.white },
  { kind: 'ellipse', cx: 256, cy: 334, rx: 128, ry: 92, fill: COLORS.ink },
  { kind: 'ellipse', cx: 256, cy: 334, rx: 120, ry: 84, fill: COLORS.cream },
  { kind: 'ellipse', cx: 256, cy: 306, rx: 20, ry: 14, fill: COLORS.ink },
  { kind: 'circle', cx: 248, cy: 302, r: 4, fill: COLORS.cream, opacity: 0.45 },
  { kind: 'roundedRect', x: 252, y: 318, width: 8, height: 24, radius: 4, fill: COLORS.ink },
  { kind: 'roundedRect', x: 229, y: 342, width: 26, height: 40, radius: 8, fill: COLORS.ink },
  { kind: 'roundedRect', x: 257, y: 342, width: 26, height: 40, radius: 8, fill: COLORS.ink },
  { kind: 'roundedRect', x: 232, y: 342, width: 22, height: 36, radius: 6, fill: COLORS.white },
  { kind: 'roundedRect', x: 258, y: 342, width: 22, height: 36, radius: 6, fill: COLORS.white },
  { kind: 'roundedRect', x: 236, y: 378, width: 40, height: 8, radius: 4, fill: COLORS.ink },
  { kind: 'circle', cx: 193, cy: 338, r: 6, fill: COLORS.ink },
  { kind: 'circle', cx: 182, cy: 354, r: 5, fill: COLORS.ink },
  { kind: 'circle', cx: 319, cy: 338, r: 6, fill: COLORS.ink },
  { kind: 'circle', cx: 330, cy: 354, r: 5, fill: COLORS.ink },
];

function hexToRgb(hex) {
  const value = hex.replace('#', '');
  return [
    Number.parseInt(value.slice(0, 2), 16),
    Number.parseInt(value.slice(2, 4), 16),
    Number.parseInt(value.slice(4, 6), 16),
  ];
}

function blendChannel(dst, src, alpha) {
  return Math.round((src * alpha) + (dst * (1 - alpha)));
}

function insideRoundedRect(x, y, shape) {
  const cx = shape.x + (shape.width / 2);
  const cy = shape.y + (shape.height / 2);
  const qx = Math.abs(x - cx) - ((shape.width / 2) - shape.radius);
  const qy = Math.abs(y - cy) - ((shape.height / 2) - shape.radius);
  const dx = Math.max(qx, 0);
  const dy = Math.max(qy, 0);
  return (dx * dx) + (dy * dy) <= shape.radius * shape.radius && Math.max(qx, qy) <= shape.radius;
}

function contains(shape, x, y) {
  if (shape.kind === 'circle') {
    const dx = x - shape.cx;
    const dy = y - shape.cy;
    return (dx * dx) + (dy * dy) <= shape.r * shape.r;
  }

  if (shape.kind === 'ellipse') {
    const dx = (x - shape.cx) / shape.rx;
    const dy = (y - shape.cy) / shape.ry;
    return (dx * dx) + (dy * dy) <= 1;
  }

  if (shape.kind === 'roundedRect') {
    return insideRoundedRect(x, y, shape);
  }

  return false;
}

function rasterize(size, shapes) {
  const pixels = Buffer.alloc(size * size * 4);
  const subSamples = [0.25, 0.75];

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;

      for (const shape of shapes) {
        let hits = 0;
        for (const sy of subSamples) {
          for (const sx of subSamples) {
            if (contains(shape, x + sx, y + sy)) {
              hits += 1;
            }
          }
        }

        if (!hits) {
          continue;
        }

        const coverage = (hits / 4) * (shape.opacity ?? 1);
        const [sr, sg, sb] = hexToRgb(shape.fill);
        r = blendChannel(r, sr, coverage);
        g = blendChannel(g, sg, coverage);
        b = blendChannel(b, sb, coverage);
        a = 255;
      }

      const offset = (y * size + x) * 4;
      pixels[offset] = r;
      pixels[offset + 1] = g;
      pixels[offset + 2] = b;
      pixels[offset + 3] = a;
    }
  }

  return pixels;
}

function crcTable() {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let value = n;
    for (let k = 0; k < 8; k += 1) {
      value = (value & 1) ? (0xedb88320 ^ (value >>> 1)) : (value >>> 1);
    }
    table[n] = value >>> 0;
  }
  return table;
}

const CRC_TABLE = crcTable();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let index = 0; index < buffer.length; index += 1) {
    crc = CRC_TABLE[(crc ^ buffer[index]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuffer = Buffer.from(type, 'ascii');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);

  const chunk = Buffer.concat([typeBuffer, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(chunk), 0);
  return Buffer.concat([length, chunk, crc]);
}

function encodePng(size, pixels) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y += 1) {
    const rowOffset = y * (size * 4 + 1);
    raw[rowOffset] = 0;
    pixels.copy(raw, rowOffset + 1, y * size * 4, (y + 1) * size * 4);
  }

  const compressed = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function toSvgShape(shape) {
  const fill = shape.fill;
  const opacity = shape.opacity != null ? ` opacity="${shape.opacity}"` : '';

  if (shape.kind === 'circle') {
    return `<circle cx="${shape.cx}" cy="${shape.cy}" r="${shape.r}" fill="${fill}"${opacity} />`;
  }

  if (shape.kind === 'ellipse') {
    return `<ellipse cx="${shape.cx}" cy="${shape.cy}" rx="${shape.rx}" ry="${shape.ry}" fill="${fill}"${opacity} />`;
  }

  if (shape.kind === 'roundedRect') {
    return `<rect x="${shape.x}" y="${shape.y}" width="${shape.width}" height="${shape.height}" rx="${shape.radius}" fill="${fill}"${opacity} />`;
  }

  return '';
}

function writeAssets() {
  const repoRoot = path.resolve(__dirname, '..');
  const mediaDir = path.join(repoRoot, 'media');
  const pngPath = path.join(mediaDir, 'gopher.png');
  const svgPath = path.join(mediaDir, 'gopher.svg');

  const pixels = rasterize(SIZE, SHAPES);
  const png = encodePng(SIZE, pixels);
  const svg = [
    `<svg width="${SIZE}" height="${SIZE}" viewBox="0 0 ${SIZE} ${SIZE}" fill="none" xmlns="http://www.w3.org/2000/svg">`,
    ...SHAPES.map(toSvgShape),
    '</svg>',
    '',
  ].join('\n');

  fs.mkdirSync(mediaDir, { recursive: true });
  fs.writeFileSync(pngPath, png);
  fs.writeFileSync(svgPath, svg, 'utf8');
}

writeAssets();
