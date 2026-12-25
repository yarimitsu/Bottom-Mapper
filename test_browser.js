// End-to-end check in headless Chrome, driven over the DevTools protocol.
//   node test_browser.js SCREENSHOT_DIR [PACK.obpack]
// Three visitors at once, each with their own browser and web server:
//   a double-click on index.html; someone who saves the map and loses signal;
//   someone who loses signal without having saved it.
// Reads the map in map/. PACK is only needed to test opening a map file by hand.
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const { createServer } = require('./tools/serve');

if (process.argv.length < 3) {
  console.error('Usage: node test_browser.js SCREENSHOT_DIR [PACK.obpack]');
  process.exit(2);
}
const [shotDir, packFile] = process.argv.slice(2).map((p) => path.resolve(p));
const CHROME = process.env.CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe';

// 24.29 m on NOAA survey H13402, which is 79.7 ft and displays as 79
const ICY_STRAIT = [58.3748133922596, -135.830231940691];
const JUNEAU = [58.30, -134.75];
const FAIRWEATHER_M = 152;     // depth in the source grid at 58.2 N 138.4 W

let passed = 0, failed = 0;
function ok(name, condition, got) {
  if (condition) passed++; else failed++;
  console.log(condition ? 'PASS ' : 'FAIL ', name, condition ? '' : JSON.stringify(got));
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const external = [];       // requests to any other site
const browsers = [];

async function launch(url, profile, permissions = ['geolocation', 'durableStorage']) {
  const chrome = spawn(CHROME, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
    '--window-size=1280,800', '--no-first-run', 'about:blank']);
  browsers.push(chrome);
  const port = await new Promise((resolve, reject) => {
    let log = '';
    chrome.stderr.on('data', (d) => {
      log += d;
      const m = log.match(/127\.0\.0\.1:(\d+)\//);
      if (m) resolve(m[1]);
    });
    setTimeout(() => reject(new Error(`Chrome did not start: ${log}`)), 20000).unref();
  });
  const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
  const ws = new WebSocket(targets.find((t) => t.type === 'page').webSocketDebuggerUrl);
  await new Promise((r) => { ws.onopen = r; });

  let id = 0;
  const waiting = new Map(), errors = [];
  ws.onmessage = ({ data }) => {
    const { id: reply, error, result, method, params } = JSON.parse(data);
    if (reply) {
      const { resolve, reject } = waiting.get(reply);
      waiting.delete(reply);
      if (error) reject(new Error(error.message)); else resolve(result);
    } else if (method === 'Runtime.exceptionThrown') {
      errors.push(params.exceptionDetails.exception?.description || params.exceptionDetails.text);
    } else if (method === 'Network.requestWillBeSent') {
      const target = params.request.url;
      if (/^https?:/.test(target) && !target.startsWith(url)) external.push(target);
    }
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    waiting.set(++id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });

  const run = async (expression) => {
    const r = await send('Runtime.evaluate',
      { expression: `(async () => (${expression}))()`, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description);
    return r.result.value;
  };
  const until = async (expression, ms = 20000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (await run(expression).catch(() => false)) return true;
      await sleep(150);
    }
    return false;
  };
  const text = (selector) => run(`document.querySelector('${selector}').textContent`);
  const click = (selector) => run(`document.querySelector('${selector}').click()`);
  const isHidden = (selector) => run(`document.querySelector('${selector}').classList.contains('hidden')`);

  const pickFile = async (selector, file) => {
    const { root } = await send('DOM.getDocument');
    const { nodeId } = await send('DOM.querySelector', { nodeId: root.nodeId, selector });
    await send('DOM.setFileInputFiles', { nodeId, files: [file] });
  };

  // A receiver reports about once a second, so keep feeding the position
  let feed = null;
  const stopGps = () => clearInterval(feed);
  const startGps = async ([latitude, longitude], speed, heading) => {
    stopGps();
    const push = () => send('Emulation.setGeolocationOverride', { latitude, longitude, accuracy: 5, speed, heading })
      .catch(() => {});
    await push();
    feed = setInterval(push, 1000);
  };

  const screenshot = async (name) => {
    const { data } = await send('Page.captureScreenshot');
    fs.writeFileSync(path.join(shotDir, `${name}.png`), Buffer.from(data, 'base64'));
  };
  const close = async () => {
    stopGps();
    const exited = new Promise((r) => { chrome.on('exit', r); });
    await send('Browser.close').catch(() => {});
    await Promise.race([exited, sleep(5000)]);
    chrome.kill();
  };

  for (const domain of ['Runtime', 'Network', 'Page', 'DOM']) await send(`${domain}.enable`);
  if (permissions.length) await send('Browser.grantPermissions', { permissions });
  return { send, run, until, text, click, isHidden, pickFile, startGps, stopGps, screenshot, errors, close };
}

const pillText = `document.querySelector('#map-state').textContent`;

// Opened by double-click: a real map at once, and a map file can be opened by hand
async function testDoubleClick(b, profile) {
  ok('FILE: preview map shows by itself', await b.until(`state.mapKind === 'preview'`), await b.run(pillText));
  ok('FILE: says it is a preview', (await b.run(pillText)).startsWith('Small preview'));
  ok('FILE: does not ask for location by itself', await b.run(`state.watch === null`) && !await b.isHidden('#b-gps'));
  const d = await b.run(`LAYERS.depthAt(${ICY_STRAIT})`);
  ok('FILE: preview has depths', d && d.measured && Math.floor(d.depth * 3.28084) === 79, d);
  await sleep(2500);
  await b.screenshot('1_double_click');

  const wrong = path.join(profile, 'wrong.obpack');
  fs.writeFileSync(wrong, 'This is not a map file.');
  await b.pickFile('#pack-file', wrong);
  ok('FILE: wrong file is refused',
    await b.until(`document.querySelector('#alert').textContent.includes('not an Ocean Bight')`));
  if (!packFile) return;
  const cut = path.join(profile, 'cut.obpack');
  const part = Buffer.alloc(5e6);
  const f = fs.openSync(packFile);
  fs.readSync(f, part);
  fs.closeSync(f);
  fs.writeFileSync(cut, part);
  await b.pickFile('#pack-file', cut);
  ok('FILE: truncated file is refused', await b.until(`document.querySelector('#alert').textContent.includes('incomplete')`));
  await b.pickFile('#pack-file', packFile);
  ok('FILE: full map file opens', await b.until(`state.mapKind === 'file' && state.pack.count > 30000`), await b.text('#alert'));
}

async function testOnlineMap(b) {
  ok('online map shows by itself', await b.until(`state.mapKind === 'online'`), await b.run(pillText));
  ok('says the map is not saved', (await b.run(pillText)).startsWith('Online map'), await b.run(pillText));
  ok('app files are stored', await b.until(`state.appSaved`));
  ok('Help says NOT ready before the map is saved', (await b.text('#h-offline')).startsWith('No. The map'),
    await b.text('#h-offline'));
}

async function testSave(b) {
  // Piece 5 fails: the save stops with a message, and the next attempt carries on from there
  await b.run(`void (window.realFetch = window.fetch, window.pieces = 0, window.fetch = (u, o) => {
    if (String(u).endsWith('/05.bin')) return Promise.reject(new Error('Connection lost.'));
    return window.realFetch(u, o); })`);
  await b.click('#m-save');
  ok('interrupted save says so', await b.until(`document.querySelector('#alert').textContent === 'Map not saved. Connection lost.'`, 40000),
    await b.text('#alert'));
  ok('Help still says NOT ready', (await b.text('#h-offline')).startsWith('No'));
  await b.run(`void (window.fetch = (u, o) => { if (String(u).endsWith('.bin') && !o.headers) window.pieces += 1; return window.realFetch(u, o); })`);
  await b.click('#m-save');
  await b.until(`state.saving > 0.4`);
  await b.click('#b-options');
  await sleep(200);
  await b.screenshot('3_saving');
  ok('map saves', await b.until(`state.mapKind === 'saved'`, 90000), await b.text('#alert'));
  ok('second attempt skips the 5 pieces already saved', await b.run(`window.pieces`) === 25, await b.run(`window.pieces`));
  ok('Help says ready', (await b.text('#h-offline')).startsWith('Yes'), await b.text('#h-offline'));
  ok('no warning once saved', await b.isHidden('#map-state'));
  await b.run(`panel(null)`);
}

async function testReadout(b) {
  ok('position shown', await b.until(`document.querySelector('#r-pos').textContent.startsWith("58\u00b022.489")`),
    await b.text('#r-pos'));
  ok('speed', await b.text('#r-sog') === '7.8 kn', await b.text('#r-sog'));
  ok('course', await b.text('#r-cog') === '090\u00b0T', await b.text('#r-cog'));
  ok('measured depth in Icy Strait', await b.until(`document.querySelector('#r-kind').textContent === 'measured'
    && document.querySelector('#r-depth').textContent === '79 ft'`), await b.text('#readout'));
  await testPointer(b);
  await sleep(2500);
  await b.screenshot('2_icy_strait');
  await b.run(`void state.map.setView([58.3, -135.6], 10, { animate: false })`);
  await sleep(2500);
  await b.screenshot('2_overview');
}

async function testPointer(b) {
  const expected = (x, y) => b.run(`(async () => {
    const { lat, lng } = state.map.containerPointToLatLng([${x}, ${y}]);
    return NAV.fmtDepth((await LAYERS.depthAt(lat, lng)).depth, state.unit); })()`);
  const shows = (label, depth) => b.until(`document.querySelector('#r-where').textContent === '${label}'
    && document.querySelector('#r-depth').textContent === '${depth}'`);
  await b.run(`setFollow(false)`);
  const underMouse = await expected(700, 450), touched = await expected(420, 330);
  ok('the test points have different depths', new Set([underMouse, touched, '79 ft']).size === 3, [underMouse, touched]);
  await b.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 700, y: 450 });
  ok('depth at the cursor', await shows('Depth at cursor', underMouse), await b.text('#readout'));
  await b.screenshot('2_cursor');
  await b.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 700, y: 20 });
  ok('boat depth returns when the mouse leaves the map', await shows('Depth under boat', '79 ft'), await b.text('#readout'));
  await b.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 420, y: 330 }] });
  await b.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  ok('depth where touched', await shows('Depth where touched', touched), await b.text('#readout'));
  await b.run(`void state.map.panBy([150, 60], { animate: false })`);
  await sleep(300);
  ok('depth stays with the place touched when the map moves', await shows('Depth where touched', touched), await b.text('#readout'));
  await b.screenshot('2_touched');
  ok('boat depth returns after a touch', await b.until(`document.querySelector('#r-where').textContent === 'Depth under boat'`, 12000));
  await b.run(`setFollow(true)`);
}

// Dark pixels on the soundings layer: zero when no numbers are drawn
const inked = `[...document.querySelectorAll('.leaflet-soundings-pane canvas')].reduce((sum, c) => {
  const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
  for (let i = 3; i < d.length; i += 4) if (d[i] > 200 && d[i - 3] < 60) sum += 1;
  return sum; }, 0)`;

async function testPale(b) {
  await b.run(`(setFollow(false), void state.map.setView([58.372, -134.66], 14, { animate: false }))`);
  const brightness = `[...document.querySelectorAll('.leaflet-depth-pane canvas')].reduce((sum, c) => {
    const d = c.getContext('2d').getImageData(0, 0, 256, 256).data;
    for (let i = 0; i < d.length; i += 4) sum += d[i]; return sum; }, 0)`;
  await b.until(`${brightness} > 0`);
  await sleep(1500);
  const pale = await b.run(brightness);
  await b.click('#m-pale');
  await sleep(1500);
  await b.screenshot('2_not_pale');
  const full = await b.run(brightness);
  ok('estimated bottom gets full color', full > 0 && full < pale * 0.95, [pale, full]);
  await b.click('#m-pale');
  await sleep(1500);
  ok('and turns pale again', await b.run(brightness) === pale, [pale, await b.run(brightness)]);
  await b.run(`setFollow(true)`);
}

async function testSoundings(b) {
  await b.run(`(setFollow(false), void state.map.setView([58.372, -134.66], 16, { animate: false }))`);
  ok('soundings appear in Auke Bay', await b.until(`${inked} > 5000`), await b.run(inked));
  await sleep(1000);
  const feet = await b.run(inked);
  await b.screenshot('2_soundings');
  await b.click('#m-units [data-u="fm"]');
  await sleep(1000);
  const fathoms = await b.run(inked);
  ok('soundings change with the units', fathoms > 1000 && fathoms !== feet, [feet, fathoms]);
  await b.click('#m-units [data-u="ft"]');
  await b.click('#m-soundings');
  ok('soundings turn off', await b.run(inked) === 0);
  await b.click('#m-soundings');
  ok('soundings turn back on', await b.until(`${inked} > 5000`), await b.run(inked));
  await b.run(`void state.map.setView([58.372, -134.66], 13, { animate: false })`);
  await sleep(500);
  ok('no soundings when zoomed out', await b.run(inked) === 0, await b.run(inked));
  await b.until(`!!state.offshore`);
  const depth = await b.run(`LAYERS.depthAt(58.2, -138.4)`);
  ok('offshore depth on the Fairweather Ground', depth && Math.abs(depth.depth - FAIRWEATHER_M) < 2 && !depth.measured, depth);
  await b.run(`setFollow(true)`);
}

async function testSpots(b, profile) {
  await b.run(`setFollow(true)`);
  await b.click('#b-mark');
  await b.run(`void (document.querySelector('#e-name').value = 'Rock <A> & "B"')`);
  await b.click('#e-save');
  ok('spot saved', await b.until(`state.spots.length === 1 && state.spots[0].name === 'Rock <A> & "B"'`));

  await b.startGps(JUNEAU, 0.1, 200);
  await b.until(`state.fix.lat === ${JUNEAU[0]}`);
  await b.run(`goTo(state.spots[0])`);
  const range = await b.text('#g-info');
  ok('distance and bearing to spot', range === '34.3 nm  278\u00b0T', range);
  ok('no course when drifting', await b.text('#r-cog') === '-');
  ok('estimated depth off Juneau is labelled', await b.until(`document.querySelector('#r-kind').textContent ===
    'estimated' && document.querySelector('#r-depth').textContent === '196 ft'`), await b.text('#readout'));

  const backup = path.join(profile, 'backup.gpx');
  fs.writeFileSync(backup, (await b.run(`NAV.toGPX(state.spots)`)).replace('</gpx>',
    '<wpt lat="58.2" lon="-135.1"><name>Second</name></wpt><wpt lat="" lon="-135"><name>No position</name></wpt></gpx>'));
  await b.pickFile('#s-file', backup);
  await b.until(`state.spots.length === 2`);
  const message = await b.text('#alert');
  ok('GPX import skips duplicate and broken spots',
    message === 'Imported 1 spot; 1 already saved; 1 skipped, no position.', message);

  await b.run(`panel(null)`);
  await b.until(`state.map.distance(state.map.getCenter(), ${JSON.stringify(JUNEAU)}) < 50`);
  const expected = await b.run(`(({ lat, lng }) => [lat, lng])(state.map.containerPointToLatLng([500, 300]))`);
  await b.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 500, y: 300 }] });
  await sleep(900);
  const opened = !await b.isHidden('#p-edit');
  await b.run(`void (document.querySelector('#e-name').value = 'Typed')`);
  await b.run(`void state.map.fire('contextmenu', { latlng: L.latLng(58, -135) })`);
  await b.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  const pressed = await b.run(`[state.editing?.lat, state.editing?.lon]`);
  ok('press and hold adds a spot at that place',
    opened && expected.every((v, i) => Math.abs(v - pressed[i]) < 0.001), [opened, expected, pressed]);
  ok('a duplicate press does not erase typing', await b.run(`document.querySelector('#e-name').value`) === 'Typed');
}

async function testPanels(b) {
  for (const name of ['spots', 'options', 'help']) {
    await b.click(`#b-${name}`);
    await sleep(300);
    await b.screenshot(`3_panel_${name}`);
  }
  await b.run(`document.querySelector('#h-offline').scrollIntoView()`);
  await b.screenshot('3_panel_help_end');
  await b.run(`panel(null)`);
  for (const [name, width, height] of [['tablet_portrait', 800, 1280], ['phone', 412, 800],
    ['small_phone', 360, 740], ['phone_sideways', 800, 360]]) {
    await b.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: true });
    await sleep(1500);
    await b.screenshot(`4_${name}`);
    const overlap = await b.run(`document.querySelector('#map-state').getBoundingClientRect().top
      < document.querySelector('#readout').getBoundingClientRect().bottom`);
    ok(`map button is clear of the readout: ${name}`, !overlap);
    const wide = await b.run(`[...document.querySelectorAll('#buttons button, #goto, #readout > div, #readout .sub, #map-state')]
      .filter((e) => { const r = e.getBoundingClientRect(); return r.left < 0 || r.right > innerWidth + 1; }).length`);
    ok(`controls fit the screen: ${name}`, wide === 0, wide);
    const logo = await b.run(`document.querySelector('.brand img').getBoundingClientRect().width`);
    ok(`logo shows: ${name}`, logo >= 48, logo);
    const tall = await b.run(`document.querySelector('#readout').offsetHeight`);
    ok(`readout is no taller than 90 px: ${name}`, tall <= 90, tall);
  }
  await b.send('Emulation.clearDeviceMetricsOverride');
}

async function testLostGps(b) {
  b.stopGps();
  const deliver = (stamps) => b.run(`(async () => {
    const last = state.fix.stamp, now = Date.now();
    for (let i = 0; i < 12; i++) {
      onFix({ timestamp: ${stamps},
        coords: { latitude: 58.3, longitude: -134.75, accuracy: 5, speed: 0, heading: null } });
      await new Promise((r) => setTimeout(r, 1000));
    }
  })()`);
  await deliver('now - 60000 + i * 1000');
  ok('a tablet clock one minute off does not raise GPS LOST', await b.run(`!state.stale`));
  await deliver('last');
  ok('a repeated old fix raises GPS LOST', (await b.text('#alert')).startsWith('GPS LOST'), await b.text('#alert'));
  await b.click('#b-help');
  const layer = (selector) => b.run(`+getComputedStyle(document.querySelector('${selector}')).zIndex`);
  ok('the GPS warning does not cover Help', await layer('#alert') < await layer('#p-help'));
  await b.send('Emulation.setDeviceMetricsOverride', { width: 800, height: 1280, deviceScaleFactor: 1, mobile: true });
  await sleep(500);
  await b.screenshot('4_help_without_gps');
  await b.send('Emulation.clearDeviceMetricsOverride');
  await b.run(`panel(null)`);
  await b.click('#b-mark');
  await sleep(2500);
  const message = await b.text('#alert');
  ok('Mark spot is refused and says why', await b.isHidden('#p-edit') && message.startsWith('No current GPS'), message);
}

async function testOffline(b) {
  ok('OFFLINE: app and map open', await b.until(`state.mapKind === 'saved'`));
  ok('OFFLINE: spots are there', await b.until(`state.spots.length === 2`));
  ok('OFFLINE: depth reads', await b.until(`document.querySelector('#r-kind').textContent === 'measured'`));
  await b.run(`(setFollow(false), void state.map.setView([58.372, -134.66], 16, { animate: false }))`);
  ok('OFFLINE: soundings appear', await b.until(`${inked} > 5000`), await b.run(inked));
  await sleep(1000);
  await b.screenshot('5_offline');
}

async function visit(name, run) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'bm_chrome_'));
  const server = createServer();
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  const stopServer = () => { server.closeAllConnections(); return new Promise((r) => { server.close(r); }); };
  try {
    await run(`http://localhost:${server.address().port}/`, profile, stopServer);
  } catch (err) {
    failed++;
    console.error(`STOPPED: ${name}`, err);
  } finally {
    server.close();
    try {
      fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    } catch (err) {
      console.error(`Could not delete ${profile}: ${err.message}`);
    }
  }
}

async function doubleClick(_, profile) {
  const url = pathToFileURL(path.join(__dirname, 'index.html')).href;
  const b = await launch(url, profile, []);
  await b.send('Page.navigate', { url });
  await testDoubleClick(b, profile);
  ok('FILE: no page errors', b.errors.length === 0, b.errors);
  await b.close();
}

async function savesTheMap(url, profile, stopServer) {
  let b = await launch(url, profile);
  await b.startGps(ICY_STRAIT, 4, 90);
  await b.send('Page.navigate', { url });
  await testOnlineMap(b);
  await testReadout(b);
  await testPale(b);
  await testSoundings(b);
  await testSpots(b, profile);
  await testPanels(b);
  await testLostGps(b);
  await testSave(b);
  ok('no page errors', b.errors.length === 0, b.errors);
  await b.close();

  await stopServer();
  b = await launch(url, profile);
  await b.startGps(ICY_STRAIT, 4, 45);
  await b.send('Page.navigate', { url });
  await testOffline(b);
  ok('OFFLINE: no page errors', b.errors.length === 0, b.errors);
  await b.close();
}

async function neverSaves(url, profile, stopServer) {
  let b = await launch(url, profile, []);
  await b.send('Page.navigate', { url });
  await b.until(`state.appSaved && state.mapKind === 'online'`);
  await b.close();
  await stopServer();
  b = await launch(url, profile, []);
  await b.send('Page.navigate', { url });
  ok('UNSAVED: offline, says there is no map', await b.until(`${pillText}.startsWith('No map')`), await b.run(pillText));
  ok('UNSAVED: Help says NOT ready', (await b.text('#h-offline')).startsWith('No'), await b.text('#h-offline'));
  await b.screenshot('6_offline_unsaved');
  await b.close();
}

async function main() {
  fs.mkdirSync(shotDir, { recursive: true });
  await Promise.all([
    visit('double-click', doubleClick), visit('saves the map', savesTheMap), visit('never saves', neverSaves),
  ]);
  ok('no request to any other site', external.length === 0, external.slice(0, 5));
}

main().finally(() => {
  for (const chrome of browsers) chrome.kill();
  console.log(`${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
});
