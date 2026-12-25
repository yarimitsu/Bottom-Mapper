// nav.js - pure functions: distances, bearings, depth decoding, GPX. No DOM, no
// map, so everything here can be tested with node (see test_nav.js).

const NAV = (() => {
  const RAD = Math.PI / 180;
  const EARTH_M = 6371008.8;
  const M_PER_NM = 1852;

  function distanceM(lat1, lon1, lat2, lon2) {
    const dLat = (lat2 - lat1) * RAD, dLon = (lon2 - lon1) * RAD;
    const h = Math.sin(dLat / 2) ** 2 +
      Math.cos(lat1 * RAD) * Math.cos(lat2 * RAD) * Math.sin(dLon / 2) ** 2;
    return 2 * EARTH_M * Math.asin(Math.min(1, Math.sqrt(h)));
  }

  // Initial true bearing, 0-360. True, not magnetic: variation near Juneau is
  // large enough to matter, so every bearing on screen is labelled T.
  function bearing(lat1, lon1, lat2, lon2) {
    const dLon = (lon2 - lon1) * RAD;
    const y = Math.sin(dLon) * Math.cos(lat2 * RAD);
    const x = Math.cos(lat1 * RAD) * Math.sin(lat2 * RAD) -
      Math.sin(lat1 * RAD) * Math.cos(lat2 * RAD) * Math.cos(dLon);
    return (Math.atan2(y, x) / RAD + 360) % 360;
  }

  function fmtDistance(m) {
    if (!Number.isFinite(m)) return '-';
    if (m < 300) return `${Math.round(m * 3.28084)} ft`;
    const nm = m / M_PER_NM;
    return `${nm < 10 ? nm.toFixed(2) : nm.toFixed(1)} nm`;
  }

  function fmtBearing(b) {
    return `${String(Math.round(b) % 360).padStart(3, '0')}\u00b0T`;
  }

  function fmtLatLon(lat, lon) {
    const one = (v, pos, neg, w) => {
      const a = Math.abs(v);
      let d = Math.floor(a), m = ((a - d) * 60).toFixed(3);
      if (m === '60.000') { d += 1; m = '0.000'; }
      return `${String(d).padStart(w, '0')}\u00b0${m.padStart(6, '0')}'${v < 0 ? neg : pos}`;
    };
    return `${one(lat, 'N', 'S', 2)} ${one(lon, 'E', 'W', 3)}`;
  }

  // Depth tiles store numbers in the color channels. Must match encode() in
  // tools/build_depth.py. Returns meters below MLLW, or null for no data.
  const UNIT = 0.02, ZERO = 50;
  function decodeDepth(r, g, b) {
    if (b < 50) return null;
    return { depth: (r * 256 + g) * UNIT - ZERO, measured: b >= 150 };
  }

  function fromMeters(m, unit) {
    if (unit === 'fm') return m / 1.8288;
    return unit === 'm' ? m : m * 3.28084;
  }

  // Always rounded toward shallow, the safe direction.
  function fmtDepth(m, unit) {
    const v = fromMeters(m, unit);
    if (v < 0) return `dries ${Math.ceil(-v)} ${unit}`;
    if (unit === 'ft' || v >= 100) return `${Math.floor(v)} ${unit}`;
    return `${(Math.floor(v * 10) / 10).toFixed(1)} ${unit}`;
  }

  // Web Mercator pixel position of a point at zoom z, in tile units.
  function tileAt(lat, lon, z) {
    const n = 2 ** z;
    const fx = (lon + 180) / 360 * n;
    const fy = (1 - Math.asinh(Math.tan(lat * RAD)) / Math.PI) / 2 * n;
    const x = Math.floor(fx), y = Math.floor(fy);
    return { x, y, px: Math.floor((fx - x) * 256), py: Math.floor((fy - y) * 256) };
  }

  const esc = (s) => String(s).replace(/[<>&"']/g,
    (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]));

  function toGPX(spots) {
    const wpts = spots.map((s) =>
      `  <wpt lat="${s.lat.toFixed(7)}" lon="${s.lon.toFixed(7)}">\n` +
      `    <time>${new Date(s.created).toISOString()}</time>\n` +
      `    <name>${esc(s.name)}</name>\n` +
      (s.notes ? `    <desc>${esc(s.notes)}</desc>\n` : '') + '  </wpt>').join('\n');
    return '<?xml version="1.0" encoding="UTF-8"?>\n' +
      '<gpx version="1.1" creator="Ocean Bight Bottom Mapper" xmlns="http://www.topografix.com/GPX/1/1">\n' +
      wpts + '\n</gpx>\n';
  }

  // Takes a parsed XML document (DOMParser in the app). Waypoints without a
  // usable position are counted, not silently dropped.
  function fromGPX(doc) {
    if (doc.getElementsByTagName('parsererror').length) throw new Error('not a valid GPX file');
    const spots = [];
    let skipped = 0;
    for (const w of Array.from(doc.getElementsByTagName('wpt'))) {
      const a = w.getAttribute('lat'), o = w.getAttribute('lon');
      const lat = Number(a), lon = Number(o);
      if (!a || !o || !(Math.abs(lat) <= 90) || !(Math.abs(lon) <= 180)) { skipped += 1; continue; }
      const text = (t) => { const e = w.getElementsByTagName(t)[0]; return e ? e.textContent.trim() : ''; };
      const time = Date.parse(text('time'));
      spots.push({ lat, lon, name: text('name') || 'Imported', notes: text('desc') || text('cmt'),
        created: Number.isFinite(time) ? time : Date.now() });
    }
    return { spots, skipped };
  }

  return {
    distanceM, bearing, fmtDistance, fmtBearing, fmtLatLon, decodeDepth, fromMeters, fmtDepth, tileAt,
    toGPX, fromGPX, esc,
  };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = { NAV };
