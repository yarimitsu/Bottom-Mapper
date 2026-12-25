// Run: node test_nav.js
const { NAV } = require('./nav.js');
let fail = 0, n = 0;
const ok = (name, c, got) => { n++; if (!c) { fail++; console.log('FAIL ', name, got ?? ''); } };
const near = (a, b, t) => Math.abs(a - b) <= t;

// One minute of latitude is a nautical mile (within the spherical model's 0.2%)
ok('1 min lat', near(NAV.distanceM(58, -135, 58 + 1 / 60, -135), 1852, 4), NAV.distanceM(58, -135, 58 + 1 / 60, -135));
ok('1 min lon at 60N is half', near(NAV.distanceM(60, -135, 60, -135 + 1 / 60), 926, 3));
ok('zero', NAV.distanceM(58, -135, 58, -135) === 0);
ok('north', near(NAV.bearing(58, -135, 59, -135), 0, 1e-9));
ok('south', near(NAV.bearing(58, -135, 57, -135), 180, 1e-9));
ok('west', near(NAV.bearing(58, -135, 58, -135.1), 270, 0.1));
ok('359.7 prints 000', NAV.fmtBearing(359.7) === '000\u00b0T', NAV.fmtBearing(359.7));
ok('latlon', NAV.fmtLatLon(58.5, -135.25) === "58\u00b030.000'N 135\u00b015.000'W", NAV.fmtLatLon(58.5, -135.25));
ok('latlon carry', NAV.fmtLatLon(58.99999999, -135) === "59\u00b000.000'N 135\u00b000.000'W", NAV.fmtLatLon(58.99999999, -135));
// depth: (depth + 50) / 0.02 = 7500 for 100 m = 29 * 256 + 76
ok('decode', near(NAV.decodeDepth(29, 76, 200).depth, 100, 1e-9) && NAV.decodeDepth(29, 76, 200).measured);
ok('fill flag', NAV.decodeDepth(29, 76, 100).measured === false);
ok('no data', NAV.decodeDepth(29, 76, 0) === null);
ok('rounds shallow ft', NAV.fmtDepth(3.04, 'ft') === '9 ft', NAV.fmtDepth(3.04, 'ft'));
ok('rounds shallow fm', NAV.fmtDepth(18.28, 'fm') === '9.9 fm', NAV.fmtDepth(18.28, 'fm'));
ok('drying rounds up', NAV.fmtDepth(-1, 'ft') === 'dries 4 ft', NAV.fmtDepth(-1, 'ft'));
const t = NAV.tileAt(58.36, -135.77, 10);           // same tile the Python builder computes
ok('tile', t.x === 125 && t.y === 306, t);
const g = NAV.toGPX([{ lat: 58.1, lon: -135.2, name: 'Rock & <Hole>', notes: '"big"', created: 0 }]);
ok('gpx escapes', g.includes('Rock &amp; &lt;Hole&gt;') && g.includes('lat="58.1000000"') && !g.includes('<Hole>'));
console.log(`${n - fail} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
