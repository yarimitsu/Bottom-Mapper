// pack.js - reads the map, which is one file holding every chart and depth tile.
//
// Layout (written by tools/make_pack.py, little-endian):
//   8 bytes   'OBPACK01'
//   uint32    header length, then that many bytes of JSON
//   uint32    tile count, then 24 bytes per tile (six uint32):
//             layer * 256 + zoom (layer 0 chart, 1 depth), x, y, length, offset low, high
//   ...       tile images
//
// The same reader works on three sources, each { size, read(start, end) -> Blob }:
//   the website   pieces of the file, fetched a tile at a time
//   this device   the same pieces, saved in the browser's private storage (OPFS)
//   a file        chosen by hand, or the built-in preview

const PACK = (() => {
  const LAYERS = { chart: 0, depth: 1 };
  const REC = 24;
  const PIECE = 16e6;
  const SITE = 'map/';
  const key = (layer, z, x, y) => ((layer * 32 + z) * 65536 + x) * 65536 + y;
  const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

  // ---------- sources ----------

  const fromFile = (file) => ({ size: file.size, read: async (a, b) => file.slice(a, b) });

  // readPiece(i, a, b) gives bytes a to b of piece i. A tile can straddle two pieces.
  function fromPieces(size, pieceBytes, readPiece) {
    return {
      size,
      async read(start, end) {
        const parts = [];
        for (let at = start; at < end;) {
          const i = Math.floor(at / pieceBytes);
          const stop = Math.min(end, (i + 1) * pieceBytes);
          parts.push(readPiece(i, at - i * pieceBytes, stop - i * pieceBytes));
          at = stop;
        }
        return new Blob(await Promise.all(parts));
      },
    };
  }

  async function fetchBytes(url, a, b) {
    // no-store: Chrome makes requests for parts of one cached file wait for each other
    const r = await fetch(url, { headers: { Range: `bytes=${a}-${b - 1}` }, cache: 'no-store' });
    if (r.status !== 206) {
      if (r.body) r.body.cancel();     // a server that ignores Range would send the whole piece
      throw new Error(r.ok ? 'This web server cannot send parts of a file.' : `The map server answered ${r.status}.`);
    }
    const blob = await r.blob();
    if (blob.size !== b - a) throw new Error('The map server sent an incomplete answer.');
    return blob;
  }

  async function siteIndex() {
    const r = await fetch(`${SITE}index.json`, { cache: 'no-cache' });
    if (!r.ok) throw new Error(`The map server answered ${r.status}.`);
    return r.json();
  }

  const pieceUrl = (site, i) => `${SITE}${site.version}/${String(i).padStart(2, '0')}.bin`;

  // ---------- reader ----------

  async function open(source, { keep = 0 } = {}) {
    const head = new DataView(await (await source.read(0, Math.min(12, source.size))).arrayBuffer());
    let magic = '';
    for (let i = 0; i < 8 && i < head.byteLength; i++) magic += String.fromCharCode(head.getUint8(i));
    if (magic !== 'OBPACK01') throw new Error('This is not an Ocean Bight map file.');
    const at = 12 + head.getUint32(8, true);
    const header = JSON.parse(await (await source.read(12, at)).text());
    if (source.size !== header.total_bytes) {
      throw new Error(`The map file is incomplete (${source.size} of ${header.total_bytes} bytes). Copy it again.`);
    }
    const n = new DataView(await (await source.read(at, at + 4)).arrayBuffer()).getUint32(0, true);
    const idx = new DataView(await (await source.read(at + 4, at + 4 + n * REC)).arrayBuffer());
    const index = new Map();
    for (let i = 0; i < n; i++) {
      const o = i * REC, lz = idx.getUint32(o, true);
      index.set(key(lz >> 8, lz & 255, idx.getUint32(o + 4, true), idx.getUint32(o + 8, true)),
        [idx.getUint32(o + 16, true) + idx.getUint32(o + 20, true) * 4294967296, idx.getUint32(o + 12, true)]);
    }
    const recent = new Map();          // up to `keep` tiles, so panning back does not download again
    return {
      header,
      count: n,
      source,
      has: (layer, z, x, y) => index.has(key(LAYERS[layer], z, x, y)),
      async get(layer, z, x, y) {
        const k = key(LAYERS[layer], z, x, y);
        if (recent.has(k)) return recent.get(k);
        const [offset, length] = index.get(k);
        const blob = await source.read(offset, offset + length);
        if (keep) {
          recent.set(k, blob);
          if (recent.size > keep) recent.delete(recent.keys().next().value);
        }
        return blob;
      },
    };
  }

  async function openSite() {
    const site = await siteIndex();
    const source = fromPieces(site.bytes, site.piece_bytes, (i, a, b) => fetchBytes(pieceUrl(site, i), a, b));
    return Object.assign(await open(source, { keep: 1500 }), { site });
  }

  // ---------- saved copy ----------

  const DIR = 'map', SAVED = 'bm_map';

  async function mapsDir() {
    return (await navigator.storage.getDirectory()).getDirectoryHandle(DIR, { create: true });
  }

  async function openFolder(name, size, pieceBytes) {
    const dir = await (await mapsDir()).getDirectoryHandle(name);
    const files = [];
    for (let i = 0; i < Math.ceil(size / pieceBytes); i++) {
      files.push(await (await dir.getFileHandle(String(i))).getFile());
    }
    const found = files.reduce((sum, f) => sum + f.size, 0);
    if (found !== size) throw new Error('The saved map is incomplete.');
    return open(fromPieces(size, pieceBytes, async (i, a, b) => files[i].slice(a, b)));
  }

  async function openSaved() {
    const saved = JSON.parse(localStorage.getItem(SAVED));
    return saved && openFolder(saved.name, saved.size, saved.pieceBytes);
  }

  const hex = (buffer) => [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, '0')).join('');

  // One whole piece from the website, checked against its published SHA-256
  async function download(site, i) {
    for (let attempt = 1; ; attempt++) {
      try {
        const r = await fetch(pieceUrl(site, i), { cache: 'no-store' });
        if (!r.ok) throw new Error(`The map server answered ${r.status}.`);
        const bytes = await r.arrayBuffer();
        if (hex(await crypto.subtle.digest('SHA-256', bytes)) !== site.sha256[i]) throw new Error('Damaged in transfer.');
        return bytes;
      } catch (err) {
        if (attempt === 4) throw err;
        await sleep(attempt * 2000);
      }
    }
  }

  // Saves an open map to this device. Each piece is written whole or not at all, so a
  // save that is interrupted continues where it stopped. The previous map is removed
  // only after the new one has been opened from storage.
  async function save(pack, onProgress) {
    const { site, header, source } = pack;
    if (!('createWritable' in (window.FileSystemFileHandle?.prototype ?? {}))) {
      throw new Error('This browser is too old to save the map. Update it (on an iPhone, to iOS 26) and try again.');
    }
    const pieceBytes = site ? site.piece_bytes : PIECE;
    const name = site ? site.version : `file-${header.built}-${source.size}`;
    if (navigator.storage.persist) await navigator.storage.persist();
    const maps = await mapsDir();
    const dir = await maps.getDirectoryHandle(name, { create: true });
    const total = Math.ceil(source.size / pieceBytes);
    const sizeOf = (i) => Math.min(pieceBytes, source.size - i * pieceBytes);
    const todo = [];
    for (let i = 0; i < total; i++) {
      const have = await dir.getFileHandle(String(i)).then((h) => h.getFile()).catch(() => null);
      if (!have || have.size !== sizeOf(i)) todo.push(i);
    }
    const { quota, usage } = await navigator.storage.estimate();
    const needed = todo.reduce((sum, i) => sum + sizeOf(i), 0);
    if (quota - usage < needed * 1.02) {
      throw new Error(`Not enough free space: the map needs another ${Math.ceil(needed / 1e6)} MB.`);
    }
    onProgress((total - todo.length) / total);
    for (const [done, i] of todo.entries()) {
      const bytes = site ? await download(site, i) : await source.read(i * pieceBytes, i * pieceBytes + sizeOf(i));
      const w = await (await dir.getFileHandle(String(i), { create: true })).createWritable();
      await w.write(bytes);
      await w.close();
      onProgress((total - todo.length + done + 1) / total);
    }
    const saved = await openFolder(name, source.size, pieceBytes);
    localStorage.setItem(SAVED, JSON.stringify({ name, size: source.size, pieceBytes }));
    for await (const other of maps.keys()) {
      if (other !== name) await maps.removeEntry(other, { recursive: true }).catch(() => {});
    }
    return saved;
  }

  // ---------- small maps kept in scripts ----------

  // A page opened by double-click may not read other files, but it may run a script
  async function openScript(src, name) {
    await new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src;
      s.onload = resolve;
      s.onerror = () => reject(new Error(`${src} is missing.`));
      document.head.append(s);
    });
    const text = atob(window[name]);
    delete window[name];
    const bytes = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
    return open(fromFile(new Blob([bytes])));
  }

  return {
    openFile: (file) => open(fromFile(file)), openSite, openSaved, siteIndex, save,
    openPreview: () => openScript(`${SITE}preview.js`, 'PREVIEW_MAP'),
    openOffshore: () => openScript('data/offshore.js', 'OFFSHORE_MAP'),
  };
})();
