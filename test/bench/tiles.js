'use strict';
// Synthetic Deep Zoom images: the descriptor is computed from the requested size, and every tile is a PNG
// generated on the fly. Colour follows the level, with a checker over x/y and a one pixel border, so a tile
// drawn in the wrong place is visible at a glance. Tiles can be padded to a target size with a private
// ancillary chunk, which decoders skip, so the transfer size can be realistic without the decode cost.

const zlib = require('zlib');
const crypto = require('crypto');

const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) {
            c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        }
        table[n] = c >>> 0;
    }
    return table;
})();

function crc32(buffers) {
    let c = 0xffffffff;
    for (const buf of buffers) {
        for (let i = 0; i < buf.length; i++) {
            c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
        }
    }
    return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
    const typeBuf = Buffer.from(type, 'ascii');
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32([typeBuf, data]));
    return Buffer.concat([len, typeBuf, data, crc]);
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// A distinct hue per level, as RGB.
function levelColour(level, odd) {
    const hue = (level * 47) % 360;
    const s = 0.55;
    const l = odd ? 0.42 : 0.58;
    const k = n => (n + hue / 30) % 12;
    const a = s * Math.min(l, 1 - l);
    const f = n => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
    return [f(0), f(8), f(4)].map(v => Math.round(v * 255));
}

function encodePng(width, height, rgb, padBytes) {
    const border = [20, 20, 20];
    const rowLen = 1 + width * 3;
    const raw = Buffer.alloc(rowLen * height);
    for (let y = 0; y < height; y++) {
        const row = y * rowLen;
        raw[row] = 0; // filter: none
        for (let x = 0; x < width; x++) {
            const edge = x === 0 || y === 0 || x === width - 1 || y === height - 1;
            const c = edge ? border : rgb;
            const p = row + 1 + x * 3;
            raw[p] = c[0];
            raw[p + 1] = c[1];
            raw[p + 2] = c[2];
        }
    }
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8;  // bit depth
    ihdr[9] = 2;  // colour type: RGB
    ihdr[10] = 0; // compression
    ihdr[11] = 0; // filter
    ihdr[12] = 0; // interlace
    const parts = [PNG_SIGNATURE, chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw))];
    const base = parts.reduce((n, b) => n + b.length, 0) + 12;
    // Pad to the requested size: random bytes, so nothing on the way can compress them away.
    const pad = padBytes - base - 12;
    if (pad > 0) {
        parts.push(chunk('pdNg', crypto.randomBytes(pad)));
    }
    parts.push(chunk('IEND', Buffer.alloc(0)));
    return Buffer.concat(parts);
}

const pngCache = new Map();

function tilePng(width, height, level, odd, kb) {
    const key = width + 'x' + height + ':' + level + ':' + (odd ? 1 : 0) + ':' + kb;
    let png = pngCache.get(key);
    if (!png) {
        png = encodePng(width, height, levelColour(level, odd), Math.round(kb * 1024));
        if (pngCache.size > 2000) {
            pngCache.clear();
        }
        pngCache.set(key, png);
    }
    return png;
}

// Deep Zoom geometry. Level maxLevel is full resolution; every level below halves it, rounding up.
function geometry(width, height) {
    const maxLevel = Math.ceil(Math.log2(Math.max(width, height, 1)));
    return {
        maxLevel,
        levelSize(level) {
            const scale = Math.pow(2, maxLevel - level);
            return [Math.ceil(width / scale), Math.ceil(height / scale)];
        }
    };
}

function dziXml(width, height, tileSize, format) {
    return '<?xml version="1.0" encoding="UTF-8"?>\n' +
        '<Image xmlns="http://schemas.microsoft.com/deepzoom/2008" Format="' + format + '" Overlap="0" ' +
        'TileSize="' + tileSize + '"><Size Width="' + width + '" Height="' + height + '"/></Image>\n';
}

// The PNG for one tile, or null when the tile does not exist in this pyramid.
function tile(width, height, tileSize, level, x, y, kb) {
    const geo = geometry(width, height);
    if (level < 0 || level > geo.maxLevel) {
        return null;
    }
    const [lw, lh] = geo.levelSize(level);
    const tw = Math.min(tileSize, lw - x * tileSize);
    const th = Math.min(tileSize, lh - y * tileSize);
    if (tw <= 0 || th <= 0) {
        return null;
    }
    return tilePng(tw, th, level, (x + y) % 2 === 1, kb);
}

// How many tiles the whole pyramid has; used by the scenarios to describe themselves.
function tileCount(width, height, tileSize) {
    const geo = geometry(width, height);
    let total = 0;
    for (let level = 0; level <= geo.maxLevel; level++) {
        const [lw, lh] = geo.levelSize(level);
        total += Math.ceil(lw / tileSize) * Math.ceil(lh / tileSize);
    }
    return total;
}

module.exports = { dziXml, tile, tileCount, geometry, crc32 };
