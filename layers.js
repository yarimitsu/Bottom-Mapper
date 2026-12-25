// layers.js - the map layers. Chart and depth are drawn from the pack, soundings from
// data/soundings.js.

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
  let offshore = null;                 // coarse map drawn underneath, where the main one has nothing

  let pale = true;                     // draw estimated bottom paler than measured

  function setPack(p) { pack = p; cache.clear(); }
  function setOffshore(p) { offshore = p; }
  function setPale(on) { pale = on; }

  function depthTile(p, z, x, y) {
    const k = `${p === offshore ? 'offshore' : 'main'}/${z}/${x}/${y}`;
    const hit = cache.get(k);
    if (hit) {                         // move to the end, so the oldest is dropped first
      cache.delete(k);
      cache.set(k, hit);
      return hit;
    }
    const v = (async () => {
      const blob = await p.get('depth', z, x, y);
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
  function ancestor(p, layer, z, x, y) {
    for (let up = 0; z - up >= 8 && up <= 7; up++) {
      if (p.has(layer, z - up, x >> up, y >> up)) return { z: z - up, x: x >> up, y: y >> up, up };
    }
    return null;
  }

  // Relief everywhere, but estimated bottom is paler unless that is turned off: its broad shape comes from old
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
        if (pale && kind < 150) {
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
      const p = this.options.offshore ? offshore : pack;
      const a = p && ancestor(p, this.options.packLayer, coords.z, coords.x, coords.y);
      const paint = a ? this.paint(c.getContext('2d'), p, a, coords) : Promise.resolve();
      paint.then(() => done(null, c), (err) => {
        console.error(err);
        done(err, c);
      });
      return c;
    },
  });

  const Chart = PackLayer.extend({
    async paint(ctx, p, a, coords) {
      const bmp = await createImageBitmap(await p.get('chart', a.z, a.x, a.y));
      drawCropped(ctx, bmp, a, coords, 256);
      bmp.close();
    },
  });

  const Depth = PackLayer.extend({
    async paint(ctx, p, a, coords) {
      const data = await depthTile(p, a.z, a.x, a.y);
      const img = new ImageData(256, 256);
      shade(data, img.data, a.z, a.y);
      if (!a.up) { ctx.putImageData(img, 0, 0); return; }
      const t = document.createElement('canvas');
      t.width = t.height = 256;
      t.getContext('2d').putImageData(img, 0, 0);
      drawCropped(ctx, t, a, coords, 256);
    },
  });

  // ---------- soundings ----------

  // Layout is described in tools/build_soundings.py. Within a tile the soundings are in
  // the order they appear when zooming in, so each zoom draws the first so many.
  let soundings = null;

  function loadSoundings() {
    soundings ??= (async () => {
      await new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = 'data/soundings.js';
        s.onload = resolve;
        s.onerror = () => reject(new Error('The soundings could not be loaded.'));
        document.head.append(s);
      });
      const text = atob(window.SOUNDINGS);
      delete window.SOUNDINGS;
      const bytes = new Uint8Array(text.length);
      for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
      const view = new DataView(bytes.buffer), tiles = new Map();
      for (let n = view.getUint32(0, true), at = 4; n > 0; n--) {
        const totals = [0, 1, 2, 3, 4].map((i) => view.getUint16(at + 4 + i * 2, true));
        tiles.set(`${view.getUint16(at, true)}/${view.getUint16(at + 2, true)}`, { at: at + 14, totals });
        at += 14 + totals[4] * 4;
      }
      await document.fonts.load(SOUNDING_FONT);
      return { view, tiles };
    })();
    soundings.catch(() => { soundings = null; });      // try again with the next tile
    return soundings;
  }

  const SOUNDING_FONT = '600 12px Inter';

  const Soundings = L.GridLayer.extend({
    createTile(coords, done) {
      const c = document.createElement('canvas');
      const sharp = Math.min(window.devicePixelRatio || 1, 3);
      c.width = c.height = 256 * sharp;
      loadSoundings().then(({ view, tiles }) => {
        const g = c.getContext('2d');
        g.scale(sharp, sharp);
        g.font = SOUNDING_FONT;
        g.textAlign = 'center';
        g.textBaseline = 'middle';
        g.lineJoin = 'round';
        g.lineWidth = 3;
        g.strokeStyle = 'rgba(255, 255, 255, .85)';
        g.fillStyle = '#0d2c40';
        const { x, y, z } = coords;
        const k = 2 ** (z - 15);                       // screen pixels per stored pixel
        const EDGE = 20;                               // a number can reach in from the next tile
        const range = (t) => [Math.floor((t * 256 - EDGE) / k / 256), Math.floor((t * 256 + 256 + EDGE) / k / 256)];
        const [x0, x1] = range(x), [y0, y1] = range(y);
        for (let tx = x0; tx <= x1; tx++) {
          for (let ty = y0; ty <= y1; ty++) {
            const t = tiles.get(`${tx}/${ty}`);
            if (!t) continue;
            for (let i = 0; i < t.totals[z - 14]; i++) {
              const o = t.at + i * 4;
              const px = (tx * 256 + view.getUint8(o) + 0.5) * k - x * 256;
              const py = (ty * 256 + view.getUint8(o + 1) + 0.5) * k - y * 256;
              if (px < -EDGE || px > 256 + EDGE || py < -EDGE || py > 256 + EDGE) continue;
              const number = NAV.fmtDepth(view.getUint16(o + 2, true) / 10, this.options.unit).split(' ')[0];
              g.strokeText(number, px, py);
              g.fillText(number, px, py);
            }
          }
        }
        done(null, c);
      }).catch((err) => {
        console.error(err);
        done(err, c);
      });
      return c;
    },
  });

  // Depth at a point, from the most detailed tile that has it. In the main map, zoom 13
  // and out are averages over wide areas, so they are never used for a number. Zoom 10
  // is the full detail of the offshore map.
  async function depthAt(lat, lon) {
    for (const [p, z] of [[pack, 15], [pack, 14], [offshore, 10]]) {
      const t = NAV.tileAt(lat, lon, z);
      if (!p || !p.has('depth', z, t.x, t.y)) continue;
      const data = await depthTile(p, z, t.x, t.y);
      const o = ((t.py + 1) * SIZE + t.px + 1) * 4;
      const d = NAV.decodeDepth(data[o], data[o + 1], data[o + 2]);
      if (d) return d;
    }
    return null;
  }

  return { setPack, setOffshore, setPale, depthAt, RAMP,
    chart: (o) => new Chart({ packLayer: 'chart', ...o }),
    depth: (o) => new Depth({ packLayer: 'depth', ...o }),
    soundings: (o) => new Soundings(o) };
})();
