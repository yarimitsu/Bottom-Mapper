// layers.js - the two map layers, both drawn from the pack.

const LAYERS = (() => {
  // Meters below MLLW -> color. Warm colors mark shallow water.
  const RAMP = [
    [-6, 214, 190, 140], [0, 235, 150, 90], [3, 247, 200, 100], [9, 240, 232, 130], [18, 170, 220, 140],
    [37, 100, 200, 165], [73, 75, 170, 205], [130, 70, 125, 200], [220, 75, 85, 175], [400, 60, 50, 130], [900, 35, 25, 80],
  ];
  // Lookup table at 0.5 m steps so a tile is one array read per pixel
  const LUT = new Uint8Array(3 * 1900);
  for (let i = 0; i < 1900; i++) {
    const d = i / 2 - 6;
    let k = 1;
    while (k < RAMP.length - 1 && RAMP[k][0] < d) k++;
    const a = RAMP[k - 1], b = RAMP[k], t = Math.max(0, Math.min(1, (d - a[0]) / (b[0] - a[0])));
    for (let c = 0; c < 3; c++) LUT[i * 3 + c] = a[c + 1] + (b[c + 1] - a[c + 1]) * t;
  }

  const SIZE = 258;                    // 256 px tile plus a 1 px border
  const cache = new Map();             // decoded depth tiles, most recent last
  let pack = null;

  function setPack(p) { pack = p; cache.clear(); }

  function depthTile(z, x, y) {
    const k = `${z}/${x}/${y}`;
    const hit = cache.get(k);
    if (hit) {                         // move to the end, so the oldest is dropped first
      cache.delete(k);
      cache.set(k, hit);
      return hit;
    }
    const v = (async () => {
      const blob = await pack.get('depth', z, x, y);
      // Color management would alter the numbers stored in the pixels
      const bmp = await createImageBitmap(blob, { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
      const c = document.createElement('canvas');
      c.width = c.height = SIZE;
      const g = c.getContext('2d', { willReadFrequently: true });
      g.drawImage(bmp, 0, 0);
      bmp.close();
      return g.getImageData(0, 0, SIZE, SIZE).data;
    })();
    cache.set(k, v);
    v.catch(() => cache.delete(k));    // a failed read is retried, not remembered
    if (cache.size > 80) cache.delete(cache.keys().next().value);
    return v;
  }

  // The most detailed tile, at zoom z or further out, that covers this tile.
  function ancestor(layer, z, x, y) {
    for (let up = 0; z - up >= 8 && up <= 7; up++) {
      if (pack.has(layer, z - up, x >> up, y >> up)) return { z: z - up, x: x >> up, y: y >> up, up };
    }
    return null;
  }

  // Relief everywhere, but estimated bottom is paler: its broad shape comes from old
  // soundings, and the detail between them was never measured.
  function shade(data, out, z, y) {
    const lat = Math.atan(Math.sinh(Math.PI * (1 - 2 * (y + 0.5) / 2 ** z)));
    const px = 156543.034 * Math.cos(lat) / 2 ** z;
    const exag = z >= 14 ? 2 : 3;
    const f = exag / (2 * px);
    const D = (o) => (data[o] * 256 + data[o + 1]) * 0.02 - 50;
    for (let j = 0; j < 256; j++) {
      for (let i = 0; i < 256; i++) {
        const o = ((j + 1) * SIZE + i + 1) * 4, q = (j * 256 + i) * 4, flag = data[o + 2];
        if (flag < 50) { out[q + 3] = 0; continue; }
        const d = D(o);
        const li = Math.max(0, Math.min(1899, Math.round((d + 6) * 2))) * 3;
        let r = LUT[li], g = LUT[li + 1], b = LUT[li + 2];
        // The lowest flag among the pixel and its neighbors, so one measured sounding
        // in the middle of estimated bottom does not stand out
        const kind = Math.min(flag, data[o + 6], data[o - 2], data[o + SIZE * 4 + 2], data[o - SIZE * 4 + 2]);
        if (kind >= 50) {
          const dx = -(D(o + 4) - D(o - 4)) * f;                 // height rises as depth falls
          const dy = (D(o + SIZE * 4) - D(o - SIZE * 4)) * f;
          // Light from the northwest, 45 degrees up
          const s = (0.7071 + 0.5 * dx - 0.5 * dy) / Math.sqrt(1 + dx * dx + dy * dy);
          const m = 0.35 + 0.92 * Math.max(0, s);
          r *= m; g *= m; b *= m;
        }
        if (kind < 150) {
          r = r * 0.55 + 115; g = g * 0.55 + 115; b = b * 0.55 + 115;
        }
        out[q] = r; out[q + 1] = g; out[q + 2] = b; out[q + 3] = 255;
      }
    }
  }

  function drawCropped(ctx, src, a, coords, size) {
    const n = 2 ** a.up, w = 256 / n;
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(src, (coords.x - a.x * n) * w, (coords.y - a.y * n) * w, w, w, 0, 0, size, size);
  }

  const PackLayer = L.GridLayer.extend({
    createTile(coords, done) {
      const c = document.createElement('canvas');
      c.width = c.height = 256;
      const a = pack && ancestor(this.options.packLayer, coords.z, coords.x, coords.y);
      const paint = a ? this.paint(c.getContext('2d'), a, coords) : Promise.resolve();
      paint.then(() => done(null, c), (err) => {
        console.error(err);
        done(err, c);
      });
      return c;
    },
  });

  const Chart = PackLayer.extend({
    async paint(ctx, a, coords) {
      const bmp = await createImageBitmap(await pack.get('chart', a.z, a.x, a.y));
      drawCropped(ctx, bmp, a, coords, 256);
      bmp.close();
    },
  });

  const Depth = PackLayer.extend({
    async paint(ctx, a, coords) {
      const data = await depthTile(a.z, a.x, a.y);
      const img = new ImageData(256, 256);
      shade(data, img.data, a.z, a.y);
      if (!a.up) { ctx.putImageData(img, 0, 0); return; }
      const t = document.createElement('canvas');
      t.width = t.height = 256;
      t.getContext('2d').putImageData(img, 0, 0);
      drawCropped(ctx, t, a, coords, 256);
    },
  });

  // Depth at a point, from the most detailed tile that has it. Zoom 13 and out
  // are averages over wide areas, so they are never used for a number.
  async function depthAt(lat, lon) {
    if (!pack) return null;
    for (const z of [15, 14]) {
      const t = NAV.tileAt(lat, lon, z);
      if (!pack.has('depth', z, t.x, t.y)) continue;
      const data = await depthTile(z, t.x, t.y);
      const o = ((t.py + 1) * SIZE + t.px + 1) * 4;
      return NAV.decodeDepth(data[o], data[o + 1], data[o + 2]);
    }
    return null;
  }

  return { setPack, depthAt, RAMP,
    chart: (o) => new Chart({ packLayer: 'chart', ...o }),
    depth: (o) => new Depth({ packLayer: 'depth', ...o }) };
})();
