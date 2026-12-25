// app.js - Bottom Mapper: boat position on a chart with real bottom relief, and
// saved spots. Positions and spots never leave the device; the only network
// requests are for the app's own files and the map.

const $ = (s) => document.querySelector(s);
const STALE_MS = 10000;      // no new fix for this long counts as GPS lost
const TOUCH_MS = 10000;      // how long the readout keeps the depth of a place that was touched
const MIN_COURSE_MS = 0.6;   // m/s; below about 1.2 kn GPS course is noise
const FT_PER_M = 3.28084;
const KN_PER_MS = 1.943844;

const state = {
  map: null,
  pack: null,
  mapKind: null,             // see usePack()
  mapFailed: false,          // the online map stopped answering
  newer: null,               // a newer map on the website
  saving: null,              // 0 to 1 while the map is being saved
  appSaved: false,           // the app's own files are stored for offline use
  fix: null,                 // latest GPS fix
  course: null,              // last reliable course, degrees true
  follow: true,
  stale: false,
  gpsError: '',
  watch: null,
  messageUntil: 0,           // a message is on screen until this time
  spots: [],
  target: null,              // spot being navigated to
  editing: null,
  mouse: null,               // screen position of a mouse over the map
  touched: null,             // place last touched
  depthRequest: null,
  unit: 'ft',
};

function setting(k, def) {
  try { return localStorage.getItem('bm_' + k) ?? def; } catch (_) { return def; }
}

function saveSetting(k, v) {
  try { localStorage.setItem('bm_' + k, v); } catch (_) { /* storage blocked */ }
}

// ---------- spots database ----------

const db = {
  h: null,
  open() {
    return new Promise((res, rej) => {
      const r = indexedDB.open('bottom_mapper', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('spots', { keyPath: 'id' });
      r.onsuccess = () => { db.h = r.result; res(); };
      r.onerror = () => rej(r.error);
    });
  },
  run(mode, fn) {
    return new Promise((res, rej) => {
      const t = db.h.transaction('spots', mode), q = fn(t.objectStore('spots'));
      // Resolve on transaction completion, not request success: only then is it on disk
      t.oncomplete = () => res(q && q.result);
      t.onerror = t.onabort = () => rej(t.error);
    });
  },
};
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`);

// ---------- messages ----------

// GPS warnings stay up until fixed, so they go behind an open panel. Messages are
// brief and go in front of it.
function showAlert(msg, isError, inFront) {
  const a = $('#alert');
  a.textContent = msg;
  a.classList.toggle('info', !isError);
  a.classList.toggle('front', inFront);
  a.classList.remove('hidden');
}

// A message holds the banner for its full time; checkStale() then clears it or
// replaces it with a GPS warning.
function say(msg, isError = false, ms = 4000) {
  state.messageUntil = Date.now() + ms;
  showAlert(msg, isError, true);
}

const count = (n, noun) => `${n} ${noun}${n === 1 ? '' : 's'}`;

// ---------- map ----------

function svgIcon(className, w, h, anchor, viewBox, shapes) {
  return L.divIcon({
    className,
    iconSize: [w, h],
    iconAnchor: anchor,
    html: `<svg width="${w}" height="${h}" viewBox="${viewBox}">${shapes}</svg>`,
  });
}

const boatIcon = svgIcon('boat', 44, 44, [22, 22], '-22 -22 44 44',
  '<path d="M0-19 12 16 0 9-12 16Z" fill="#d4145a" stroke="#fff" stroke-width="3" stroke-linejoin="round"/>');
const dotIcon = svgIcon('boat', 30, 30, [15, 15], '-15 -15 30 30',
  '<path d="M0-10A10 10 0 1 1-.01-10Z" fill="#d4145a" stroke="#fff" stroke-width="3"/>');
const spotIcon = svgIcon('', 28, 36, [14, 35], '0 0 28 36',
  '<path d="M14 35C6 23 2 18 2 13a12 12 0 0 1 24 0c0 5-4 10-12 22Z" fill="#ffd23f" stroke="#0b2a3a" stroke-width="2.5"/>' +
  '<circle cx="14" cy="13" r="4" fill="#0b2a3a"/>');

const crossIcon = svgIcon('', 40, 40, [20, 20], '-20 -20 40 40',
  '<path d="M-18 0H-5M5 0H18M0-18V-5M0 5V18" stroke="#fff" stroke-width="6"/>' +
  '<path d="M-17 0H-6M6 0H17M0-17V-6M0 6V17" stroke="#0d2c40" stroke-width="3"/>');

function initMap() {
  // tapHold: Leaflet detects press-and-hold itself, since not every browser reports it
  const m = L.map('map', { minZoom: 8, maxZoom: 18, zoomControl: false, attributionControl: false, tapHold: true });
  state.map = m;
  L.control.zoom({ position: 'topleft' }).addTo(m);
  L.control.scale({ position: 'bottomleft', metric: false, imperial: true }).addTo(m);
  m.createPane('offshore').style.zIndex = 190;
  m.createPane('depth').style.zIndex = 200;
  m.createPane('chart').style.zIndex = 250;
  m.createPane('soundings').style.zIndex = 300;
  state.soundings = LAYERS.soundings({ pane: 'soundings', minZoom: 14, maxZoom: 18, unit: state.unit });
  showSoundings(setting('soundings', 'on') === 'on');
  let v;
  try { v = JSON.parse(setting('view', 'null')); } catch (_) { v = null; }
  if (v) m.setView([v[0], v[1]], v[2]);
  else if (location.protocol === 'file:') m.setView([58.375, -135.83], 13);      // where the preview has detail
  else m.setView([58.3, -135.3], 9);
  m.on('moveend', () => {
    const c = m.getCenter();
    saveSetting('view', JSON.stringify([c.lat, c.lng, m.getZoom()]));
  });
  // Dragging the map means looking around, so stop recentering on the boat
  m.on('dragstart', () => setFollow(false));
  // The browser may report the same press as well, so ignore it once the editor is open
  m.on('contextmenu', (e) => {
    if ($('#p-edit').classList.contains('hidden')) editSpot({ lat: e.latlng.lat, lon: e.latlng.lng });
  });
  state.accuracy = L.circle([0, 0], { radius: 1, color: '#d4145a', weight: 1.5, fillOpacity: 0.08, interactive: false });
  state.boat = L.marker([0, 0], { icon: dotIcon, interactive: false, zIndexOffset: 1000 });
  state.line = L.polyline([], { color: '#d4145a', weight: 3, dashArray: '8 8', interactive: false }).addTo(m);
  state.spotLayer = L.layerGroup().addTo(m);
  watchPointer(m);
}

function showPale(on) {
  $('#m-pale').setAttribute('aria-pressed', on);
  LAYERS.setPale(on);
  for (const layer of [state.depthLayer, state.offshore]) if (layer) layer.redraw();
}

function showSoundings(on) {
  $('#m-soundings').setAttribute('aria-pressed', on);
  if (on) state.soundings.addTo(state.map); else state.soundings.remove();
}

// ---------- which map is showing ----------

// kind: 'saved' on this device, 'online' from the website, 'file' opened by hand for
// this visit only, 'preview' the small built-in map, or null for none
function usePack(p, kind) {
  state.pack = p;
  state.mapKind = kind;
  state.mapFailed = false;
  LAYERS.setPack(p);
  if (state.depthLayer) { state.depthLayer.remove(); state.chartLayer.remove(); }
  const o = { minZoom: 8, maxZoom: 18, maxNativeZoom: 15, keepBuffer: 3 };
  state.depthLayer = LAYERS.depth({ ...o, pane: 'depth', opacity: setting('depth', 100) / 100 }).addTo(state.map);
  state.chartLayer = LAYERS.chart({ ...o, pane: 'chart', opacity: setting('chart', 100) / 100 }).addTo(state.map);
  for (const layer of [state.depthLayer, state.chartLayer]) {
    layer.on('tileerror', () => { state.mapFailed = true; showMapState(); });
  }
  $('#m-info').textContent = `${p.header.title}. Built ${p.header.built}. ${p.header.credit}`;
  showMapState();
  showDepth();
}

const megabytes = (n) => `${Math.round(n / 1e6)} MB`;

// Anything short of a map saved on this device can fail with no signal, so the
// button under the readout says so until the map is saved.
function showMapState() {
  const pill = $('#map-state'), text = $('#m-state'), save = $('#m-save');
  const kind = state.mapKind;
  const bad = !kind || kind === 'preview' || state.mapFailed;
  let short = '', long = '';
  if (kind === 'saved') {
    long = 'Saved on this device. It works with no signal.';
    if (state.newer) { short = 'A newer map is available'; long += ` A newer map, built ${state.newer.built}, is available.`; }
  } else if (kind === 'online') {
    short = state.mapFailed ? 'No signal, and the map is not saved' : 'Online map. Save it for use with no signal';
    long = 'Showing the online map. It will not work with no signal until you save it.';
  } else if (kind === 'file') {
    short = 'Map open for this visit only';
    long = 'This map was opened from a file and could not be saved. It will be gone when the page closes.';
  } else if (kind === 'preview') {
    short = 'Small preview: the bottom shows only near Gustavus';
    long = 'This is a small preview, because the page was opened from a file. For the full map on this computer, '
      + 'double-click open_full_map.cmd in the same folder, or use the website.';
  } else {
    short = 'No map. Connect to the internet and save it';
    long = 'No map is saved on this device. Connect to the internet, reopen the app and save the map.';
  }
  if (state.saving !== null) {
    short = `Saving map: ${Math.round(state.saving * 100)}%`;
    long = 'Saving the map. Keep the app open. If it is interrupted, tap Save again and it continues.';
  }
  pill.textContent = short;
  pill.classList.toggle('hidden', !short);
  pill.classList.toggle('bad', bad && state.saving === null);
  text.textContent = long;
  const offer = kind === 'online' ? state.pack.site : state.newer;
  save.classList.toggle('hidden', !offer || state.saving !== null);
  if (offer) save.textContent = `${kind === 'online' ? 'Save map' : 'Update saved map'} (${megabytes(offer.bytes)})`;
  $('#m-progress').classList.toggle('hidden', state.saving === null);
  $('#m-progress div').style.width = `${(state.saving || 0) * 100}%`;
  showReady();
}

async function saveMap(pack) {
  if (state.saving !== null) return;
  state.saving = 0;
  showMapState();
  try {
    const saved = await PACK.save(pack, (f) => { state.saving = f; showMapState(); });
    state.saving = null;
    state.newer = null;
    usePack(saved, 'saved');
    say('Map saved. It now works with no signal.');
  } finally {
    state.saving = null;
    showMapState();
  }
}

async function saveOnlineMap() {
  try {
    await saveMap(state.mapKind === 'online' ? state.pack : await PACK.openSite());
  } catch (err) {
    say(`Map not saved. ${err.message}`, true, 8000);
  }
}

async function openMapFile(file) {
  if (!file) return;
  let pack;
  try {
    pack = await PACK.openFile(file);
  } catch (err) {
    say(`Map not opened. ${err.message}`, true, 8000);
    return;
  }
  try {
    await saveMap(pack);
  } catch (err) {
    // Show it anyway. A page opened by double-click has no private storage to save it in.
    console.error(err);
    usePack(pack, 'file');
    if (location.protocol === 'file:') say('Map opened for this visit only.');
    else say(`Map opened for this visit only. ${err.message}`, true, 8000);
  }
}

async function openMap() {
  try {
    const saved = await PACK.openSaved();
    if (saved) {
      usePack(saved, 'saved');
      const site = await PACK.siteIndex().catch(() => null);    // null when there is no signal
      if (site && site.built > saved.header.built) state.newer = site;
      showMapState();
      return;
    }
  } catch (err) {
    console.error(err);
    say(`The saved map could not be opened. ${err.message} Save it again.`, true, 10000);
  }
  try {
    if (location.protocol === 'file:') usePack(await PACK.openPreview(), 'preview');
    else usePack(await PACK.openSite(), 'online');
  } catch (err) {
    console.error(err);
    showMapState();
  }
}

// The app works without this layer, so a failure is only logged
async function openOffshore() {
  try {
    LAYERS.setOffshore(await PACK.openOffshore());
    state.offshore = LAYERS.depth({ minZoom: 8, maxZoom: 18, maxNativeZoom: 15, pane: 'offshore', offshore: true,
      opacity: setting('depth', 100) / 100 }).addTo(state.map);
    showDepth();
  } catch (err) {
    console.error(err);
  }
}

function setFollow(on) {
  state.follow = on;
  if (on && state.watch === null) startGPS();
  $('#b-follow').setAttribute('aria-pressed', on);
  if (on && state.fix) state.map.setView([state.fix.lat, state.fix.lon], Math.max(state.map.getZoom(), 13));
}

// ---------- GPS ----------

function startGPS() {
  if (!navigator.geolocation) {
    state.gpsError = 'This device has no location service.';
    checkStale();
    return;
  }
  if (state.watch !== null) navigator.geolocation.clearWatch(state.watch);
  $('#r-pos').textContent = 'Waiting for GPS';
  $('#b-gps').classList.add('hidden');
  $('#b-follow').setAttribute('aria-pressed', state.follow);
  state.watch = navigator.geolocation.watchPosition(onFix, (e) => {
    state.gpsError = e.code === e.PERMISSION_DENIED ? 'Location is not allowed for this app. See Help.' : '';
    checkStale();
  }, { enableHighAccuracy: true, maximumAge: 1000, timeout: 20000 });
}

// The installed app starts GPS by itself. In a browser tab, wait to be asked: a visitor
// to the website should not meet a location prompt before seeing the map.
async function startGPSIfAllowed() {
  let allowed = matchMedia('(display-mode: fullscreen), (display-mode: standalone)').matches;
  if (!allowed && navigator.permissions) {
    allowed = await navigator.permissions.query({ name: 'geolocation' }).then((p) => p.state === 'granted', () => false);
  }
  if (allowed) startGPS();
}

function inMappedArea(lat, lon) {
  if (!state.pack) return true;
  const [south, west, north, east] = state.pack.header.bbox_swne;
  return lat > south && lat < north && lon > west && lon < east;
}

async function onFix(p) {
  const c = p.coords;
  const first = !state.fix;
  // Age counts from when a new fix arrives, not from the fix's own timestamp: a
  // tablet clock that has drifted would otherwise report every fix as stale. A
  // repeated timestamp is the same fix delivered again, so it is not new.
  const at = state.fix && p.timestamp === state.fix.stamp ? state.fix.at : Date.now();
  state.fix = { lat: c.latitude, lon: c.longitude, acc: c.accuracy, sog: c.speed, stamp: p.timestamp, at };
  state.gpsError = '';
  const moving = c.speed !== null && c.speed >= MIN_COURSE_MS;
  if (moving && c.heading !== null && !Number.isNaN(c.heading)) state.course = c.heading;
  const ll = [c.latitude, c.longitude];
  if (first) { state.accuracy.addTo(state.map); state.boat.addTo(state.map); }
  state.accuracy.setLatLng(ll).setRadius(c.accuracy);
  state.boat.setLatLng(ll);
  state.boat.setIcon(state.course === null ? dotIcon : boatIcon);
  const svg = state.boat.getElement().querySelector('svg');
  if (state.course !== null) svg.style.transform = `rotate(${state.course}deg)`;
  if (first && !inMappedArea(c.latitude, c.longitude)) {
    setFollow(false);
    say('You are outside the mapped area. Tap Follow to go to your position anyway.', false, 8000);
  }
  if (state.follow && first) setFollow(true);
  else if (state.follow) state.map.panTo(ll, { animate: false });

  $('#r-sog').textContent = c.speed === null ? '-' : `${(c.speed * KN_PER_MS).toFixed(1)} kn`;
  $('#r-cog').textContent = moving && state.course !== null ? NAV.fmtBearing(state.course) : '-';
  $('#r-pos').textContent = NAV.fmtLatLon(c.latitude, c.longitude);
  $('#r-acc').textContent = `\u00b1${Math.round(c.accuracy * FT_PER_M)} ft`;
  checkStale();
  updateGoto();
  await showDepth();
}

// Depth under the mouse, or where the map was last touched, or else under the boat
async function showDepth() {
  const request = state.depthRequest = {};
  let place = state.fix, label = 'Depth under boat';
  if (state.mouse) {
    const { lat, lng } = state.map.containerPointToLatLng(state.mouse);
    place = { lat, lon: lng };
    label = 'Depth at cursor';
  } else if (state.touched) {
    place = state.touched;
    label = 'Depth where touched';
  }
  $('#r-where').textContent = label;
  $('#r-depth-cell').classList.toggle('of-boat', place === state.fix);
  const d = place && state.pack ? await LAYERS.depthAt(place.lat, place.lon).catch(() => null) : null;
  if (request !== state.depthRequest) return;  // the boat or mouse moved while the tile was loading
  $('#r-depth').textContent = d ? NAV.fmtDepth(d.depth, state.unit) : (place && state.pack ? 'no data' : '-');
  $('#r-kind').textContent = d ? (d.measured ? 'measured' : 'estimated') : '';
}

// A mouse shows the depth under it until it leaves the map. A finger hides the place it
// touches, so that place gets a crosshair and stays in the readout for a while.
function watchPointer(m) {
  const box = m.getContainer();
  const cross = L.marker([0, 0], { icon: crossIcon, interactive: false });
  let waiting = false, timer;
  const update = () => {                       // at most once per screen refresh
    if (waiting) return;
    waiting = true;
    requestAnimationFrame(() => { waiting = false; showDepth(); });
  };
  const point = (e) => {
    const r = box.getBoundingClientRect();
    return L.point(e.clientX - r.left, e.clientY - r.top);
  };
  const forgetTouch = () => { state.touched = null; cross.remove(); update(); };
  const mouseMoved = (e) => {
    if (e.pointerType !== 'mouse') return;
    state.mouse = e.target.closest('.leaflet-control') ? null : point(e);
    update();
  };
  box.addEventListener('pointermove', mouseMoved);
  box.addEventListener('pointerleave', (e) => {
    if (e.pointerType === 'mouse') { state.mouse = null; update(); }
  });
  box.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' || !e.isPrimary || e.target.closest('.leaflet-control')) return;
    const { lat, lng } = m.containerPointToLatLng(point(e));
    state.mouse = null;
    state.touched = { lat, lon: lng };
    cross.setLatLng([lat, lng]).addTo(m);
    clearTimeout(timer);
    timer = setTimeout(forgetTouch, TOUCH_MS);
    update();
  });
  m.on('move', () => { if (state.mouse) update(); });
}

// On the map, a position that has stopped updating looks the same as a boat that
// has stopped moving, so a lost signal has to be announced.
function checkStale() {
  const age = state.fix ? Date.now() - state.fix.at : Infinity;
  state.stale = age > STALE_MS;
  document.body.classList.toggle('stale', state.stale);
  if (Date.now() < state.messageUntil) return;
  if (state.gpsError) showAlert(state.gpsError, true, false);
  else if (state.fix && state.stale) showAlert(`GPS LOST. Position is ${Math.round(age / 1000)} seconds old.`, true, false);
  else $('#alert').classList.add('hidden');
}

async function keepAwake() {
  if (!('wakeLock' in navigator) || document.visibilityState !== 'visible') return;
  try { await navigator.wakeLock.request('screen'); } catch (_) { /* Android refuses when the battery is low */ }
}

// ---------- spots ----------

async function refreshSpots() {
  state.spots = await db.run('readonly', (s) => s.getAll());
  state.spotLayer.clearLayers();
  for (const s of state.spots) {
    L.marker([s.lat, s.lon], { icon: spotIcon }).on('click', () => editSpot(s))
      .bindTooltip(NAV.esc(s.name), { permanent: true, direction: 'right', offset: [12, -20], className: 'spot-label' })
      .addTo(state.spotLayer);
  }
  if (state.target) state.target = state.spots.find((s) => s.id === state.target.id) || null;
  renderSpots();
  updateGoto();
}

function fmtRange(from, to) {
  const d = NAV.distanceM(from.lat, from.lon, to.lat, to.lon);
  return `${NAV.fmtDistance(d)}  ${NAV.fmtBearing(NAV.bearing(from.lat, from.lon, to.lat, to.lon))}`;
}

function renderSpots() {
  const box = $('#spot-list'), f = state.fix;
  const rows = state.spots.map((s) => ({ s, d: f ? NAV.distanceM(f.lat, f.lon, s.lat, s.lon) : null }));
  rows.sort((a, b) => (f ? a.d - b.d : a.s.name.localeCompare(b.s.name)));
  box.textContent = rows.length ? '' : 'No spots yet.';
  for (const { s } of rows) {
    const range = document.createElement('span');
    range.className = 'lab';
    range.textContent = f ? fmtRange(f, s) : NAV.fmtLatLon(s.lat, s.lon);
    const open = document.createElement('button');
    open.className = 'open';
    open.append(s.name, range);
    open.onclick = () => {
      setFollow(false);
      state.map.setView([s.lat, s.lon], Math.max(state.map.getZoom(), 14));
      editSpot(s);
    };
    const go = document.createElement('button');
    go.textContent = 'Go to';
    go.onclick = () => goTo(s);
    const row = document.createElement('div');
    row.className = 'spot';
    row.append(open, go);
    box.append(row);
  }
}

function panel(id) {
  for (const p of document.querySelectorAll('.panel')) p.classList.toggle('hidden', p.id !== id);
}

async function editSpot(s) {
  state.editing = s;
  $('#e-title').textContent = s.id ? 'Spot' : 'New spot';
  $('#e-name').value = s.name || '';
  $('#e-name').placeholder = `Spot ${state.spots.length + 1}`;
  $('#e-notes').value = s.notes || '';
  $('#e-delete').classList.toggle('hidden', !s.id);
  $('#e-delete').textContent = 'Delete';
  $('#e-goto').classList.toggle('hidden', !s.id);
  $('#e-where').textContent = NAV.fmtLatLon(s.lat, s.lon);
  panel('p-edit');
  const d = await LAYERS.depthAt(s.lat, s.lon).catch(() => null);
  if (state.editing !== s || !d) return;
  $('#e-where').textContent += `, ${NAV.fmtDepth(d.depth, state.unit)} (${d.measured ? 'measured' : 'estimated'})`;
}

async function saveSpot() {
  const s = state.editing;
  const rec = {
    id: s.id || uid(),
    lat: s.lat,
    lon: s.lon,
    created: s.created || Date.now(),
    name: $('#e-name').value.trim() || s.name || $('#e-name').placeholder,
    notes: $('#e-notes').value.trim(),
  };
  try {
    await db.run('readwrite', (t) => t.put(rec));
  } catch (err) {
    say(`Spot NOT saved: ${err.message}`, true, 8000);
    return;
  }
  panel(null);
  await refreshSpots();
  say(`Saved ${rec.name}.`);
}

async function deleteSpot() {
  const b = $('#e-delete');
  if (b.textContent === 'Delete') { b.textContent = 'Tap again to delete'; return; }
  try {
    await db.run('readwrite', (t) => t.delete(state.editing.id));
  } catch (err) {
    say(`Spot NOT deleted: ${err.message}`, true, 8000);
    return;
  }
  panel(null);
  await refreshSpots();
}

function goTo(s) { state.target = s; panel(null); updateGoto(); }

function updateGoto() {
  const t = state.target, f = state.fix;
  $('#goto').classList.toggle('hidden', !t);
  state.line.setLatLngs(t && f ? [[f.lat, f.lon], [t.lat, t.lon]] : []);
  if (!t) return;
  $('#g-name').textContent = t.name;
  $('#g-info').textContent = f ? fmtRange(f, t) : 'Waiting for GPS';
}

function exportSpots() {
  if (!state.spots.length) { say('No spots to export yet.'); return; }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([NAV.toGPX(state.spots)], { type: 'application/gpx+xml' }));
  a.download = `bottom_mapper_spots_${new Date().toISOString().slice(0, 10)}.gpx`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  say(`Exported ${count(state.spots.length, 'spot')} to Downloads.`);
}

async function importSpots(file) {
  if (!file) return;
  try {
    const doc = new DOMParser().parseFromString(await file.text(), 'application/xml');
    const { spots, skipped } = NAV.fromGPX(doc);
    // Same name within 5 m is the same spot, so importing a backup twice adds nothing
    const same = (a, b) => a.name === b.name && NAV.distanceM(a.lat, a.lon, b.lat, b.lon) < 5;
    const fresh = spots.filter((n) => !state.spots.some((s) => same(s, n)));
    await db.run('readwrite', (t) => { for (const s of fresh) t.put({ ...s, id: uid() }); });
    await refreshSpots();
    const notes = [`Imported ${count(fresh.length, 'spot')}`];
    if (spots.length > fresh.length) notes.push(`${spots.length - fresh.length} already saved`);
    if (skipped) notes.push(`${skipped} skipped, no position`);
    say(`${notes.join('; ')}.`, false, 6000);
  } catch (err) {
    say(`Import failed: ${err.message}`, true, 8000);
  }
}

// ---------- startup ----------

function wire() {
  $('#b-follow').onclick = () => setFollow(state.watch === null || !state.follow);
  $('#b-mark').onclick = () => {
    if (state.watch === null) startGPS();
    if (!state.fix || state.stale) {
      say('No current GPS position. Press and hold the map to mark a spot instead.', true, 6000);
      return;
    }
    editSpot({ lat: state.fix.lat, lon: state.fix.lon });      // the position at the tap, not at Save
  };
  $('#b-spots').onclick = () => { renderSpots(); panel('p-spots'); };
  $('#b-options').onclick = () => panel('p-options');
  $('#b-help').onclick = () => panel('p-help');
  for (const b of document.querySelectorAll('.close')) b.onclick = () => panel(null);
  $('#e-save').onclick = saveSpot;
  $('#e-delete').onclick = deleteSpot;
  $('#e-goto').onclick = () => goTo(state.editing);
  $('#g-stop').onclick = () => { state.target = null; updateGoto(); };
  $('#s-export').onclick = exportSpots;
  $('#s-import').onclick = () => $('#s-file').click();
  $('#s-file').onchange = (e) => { importSpots(e.target.files[0]); e.target.value = ''; };
  $('#b-gps').onclick = () => setFollow(true);
  $('#map-state').onclick = () => panel('p-options');
  $('#m-save').onclick = saveOnlineMap;
  $('#m-load').onclick = () => $('#pack-file').click();
  $('#pack-file').onchange = (e) => { openMapFile(e.target.files[0]); e.target.value = ''; };
  addEventListener('online', () => {
    if (!state.pack) openMap();
    else if (state.mapFailed) usePack(state.pack, state.mapKind);      // draw the missing tiles
  });
  for (const k of ['depth', 'chart']) {
    const r = $(`#m-${k}`);
    r.value = setting(k, 100);
    r.oninput = () => {
      saveSetting(k, r.value);
      if (state.pack) state[`${k}Layer`].setOpacity(r.value / 100);
      if (k === 'depth' && state.offshore) state.offshore.setOpacity(r.value / 100);
    };
  }
  $('#m-pale').onclick = () => {
    const on = $('#m-pale').getAttribute('aria-pressed') !== 'true';
    saveSetting('pale', on ? 'on' : 'off');
    showPale(on);
  };
  showPale(setting('pale', 'on') === 'on');
  $('#m-soundings').onclick = () => {
    const on = !state.map.hasLayer(state.soundings);
    saveSetting('soundings', on ? 'on' : 'off');
    showSoundings(on);
  };
  const units = document.querySelectorAll('#m-units button');
  const setUnit = (u) => {
    state.unit = u;
    saveSetting('unit', u);
    if (state.soundings) {
      state.soundings.options.unit = u;
      state.soundings.redraw();
    }
    for (const b of units) b.setAttribute('aria-pressed', b.dataset.u === u);
    $('#ramp').replaceChildren(...LAYERS.RAMP.slice(1, 10).map(([d, r, g, b]) => {
      const e = document.createElement('div'), i = document.createElement('i');
      i.style.background = `rgb(${r},${g},${b})`;
      e.append(i, String(Math.round(NAV.fromMeters(d, u))));
      return e;
    }));
    showDepth();
  };
  for (const b of units) b.onclick = () => setUnit(b.dataset.u);
  setUnit(setting('unit', 'ft'));
  // The readout wraps to two lines on a narrow screen, and the controls below it move down
  new ResizeObserver(() => {
    document.documentElement.style.setProperty('--readout', `${$('#readout').offsetHeight}px`);
  }).observe($('#readout'));
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    keepAwake();
    if (state.watch !== null) startGPS();      // Android can quietly drop the watch while the screen is off
    checkStale();
  });
}

// Both halves are needed with no signal: the app's own files and the map.
function showReady() {
  const app = state.appSaved, map = state.mapKind === 'saved';
  let text = 'Yes. The app and the map are saved on this device.';
  if (location.protocol === 'file:') text = 'No. This page was opened from a file. Use the website to install the app.';
  else if (!app) text = 'No. The app itself is not saved yet. Open it on wifi and wait a minute.';
  else if (!map) text = 'No. The map is not saved. Tap Options, then Save map.';
  $('#h-offline').textContent = text;
}

async function saveApp() {
  if (!('serviceWorker' in navigator) || location.protocol === 'file:') return;
  try {
    await navigator.serviceWorker.register('sw.js');
    await navigator.serviceWorker.ready;       // only once every app file is stored
    state.appSaved = true;
  } catch (err) {
    console.error(err);
  }
  showReady();
}

async function init() {
  wire();                // first, so a later failure cannot leave dead buttons
  initMap();
  showMapState();
  setInterval(checkStale, 1000);
  startGPSIfAllowed();
  keepAwake();
  saveApp();
  openMap();
  openOffshore();
  try {
    await db.open();
    await refreshSpots();
  } catch (err) {
    say(`Spots could not be opened: ${err.message}`, true, 10000);
  }
}

init();
