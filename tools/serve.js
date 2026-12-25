// Small web server for trying the app on this computer with the full map.
//   node tools/serve.js [PORT] [--open]        --open also opens it in the browser
// Python's http.server cannot send parts of a file, which the map needs.
const fs = require('fs');
const http = require('http');
const { spawn } = require('child_process');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.png': 'image/png', '.woff2': 'font/woff2',
};

function createServer() {
  return http.createServer((req, res) => {
    const file = path.join(ROOT, decodeURIComponent(req.url.split('?')[0]).replace(/\/$/, '/index.html'));
    const stat = file.startsWith(ROOT + path.sep) && fs.statSync(file, { throwIfNoEntry: false });
    if (!stat || !stat.isFile()) { res.writeHead(404); res.end(); return; }
    const headers = { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' };
    const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '');
    const start = range ? Number(range[1]) : 0;
    const end = range ? Math.min(Number(range[2]), stat.size - 1) : stat.size - 1;
    if (range) headers['content-range'] = `bytes ${start}-${end}/${stat.size}`;
    headers['content-length'] = end - start + 1;
    res.writeHead(range ? 206 : 200, headers);
    fs.createReadStream(file, { start, end }).pipe(res);
  });
}

if (require.main === module) {
  const port = Number(process.argv[2]) || 8010;
  const url = `http://localhost:${port}/`;
  const open = () => {
    if (process.argv.includes('--open')) spawn('cmd', ['/c', 'start', '', url], { stdio: 'ignore' });
  };
  const server = createServer();
  server.on('error', (err) => {
    if (err.code !== 'EADDRINUSE') throw err;
    console.log(`Port ${port} is in use, probably by an earlier window of this server.`);
    open();
  });
  // Only reachable from this computer
  server.listen(port, '127.0.0.1', () => {
    console.log(`Bottom Mapper is at ${url}   Close this window to stop it.`);
    open();
  });
}
module.exports = { createServer };
