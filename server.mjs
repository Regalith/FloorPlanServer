// FloorPlanServer: hands the floor plan to the Madison phone app, and serves the editor that draws it.
//
//   npm start      serve the built editor and the plan       (npm run build first)
//   npm run dev    the same, with the editor live-reloading as its source changes
//
// One port for everything, so the address the phone needs is the address the editor is on.
//
//   GET  /api/plan   the plan, as saved                 the phone and the editor
//   PUT  /api/plan   save a plan; returns it numbered    the editor
//   GET  /api/info   addresses the phone can reach this on
//
// No authentication: anyone on the same network can read and replace the plan. Fine at home; do not
// run it on a network you do not trust.

import { createReadStream, promises as fs } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
// FLOORPLAN_DATA keeps plans somewhere else -- a synced folder, or a scratch one for testing.
const DATA_DIR = path.resolve(process.env.FLOORPLAN_DATA || path.join(ROOT, 'data'));
const PLAN_FILE = path.join(DATA_DIR, 'plan.json');
const HISTORY_DIR = path.join(DATA_DIR, 'history');
const DIST_DIR = path.join(ROOT, 'dist');

// Keep in step with UFloorPlanSource::DefaultPort in the app, which assumes this when no port is typed.
const PORT = Number(process.env.PORT) || 5178;
const DEV = process.argv.includes('--dev');

const FORMAT = 'madison-floorplan';
const MAX_BODY_BYTES = 5 * 1024 * 1024;
const HISTORY_KEEP = 50;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.map': 'application/json; charset=utf-8',
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** IPv4 addresses a phone on the same network could reach, home networks first. */
function lanAddresses() {
  const found = [];
  for (const [name, entries] of Object.entries(os.networkInterfaces())) {
    for (const entry of entries ?? []) {
      const ipv4 = entry.family === 'IPv4' || entry.family === 4;
      if (ipv4 && !entry.internal) found.push({ name, address: entry.address });
    }
  }
  // Virtual adapters -- WSL, Hyper-V, VPNs -- tend to sit on 172.x and are no use to a phone.
  const rank = (ip) => (ip.startsWith('192.168.') ? 0 : ip.startsWith('10.') ? 1 : 2);
  return found.sort((a, b) => rank(a.address) - rank(b.address));
}

function sendJson(res, status, body, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    // The phone and the editor must always see the plan as it is now, never a cached copy.
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'That plan is too large.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function readPlanText() {
  try {
    return await fs.readFile(PLAN_FILE, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

const isPoint = (p) => Array.isArray(p) && p.length >= 2 && Number.isFinite(p[0]) && Number.isFinite(p[1]);

/** Just enough checking that a bad save cannot leave the phone with something it will refuse. */
function problemWith(doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return 'A plan must be a JSON object.';
  if (doc.format !== FORMAT) return `"format" must be "${FORMAT}".`;
  if (!Array.isArray(doc.walls)) return '"walls" must be a list.';
  if (doc.rooms !== undefined && !Array.isArray(doc.rooms)) return '"rooms" must be a list.';
  for (const [index, wall] of doc.walls.entries()) {
    if (!isPoint(wall?.start) || !isPoint(wall?.end)) return `Wall ${index + 1} needs "start" and "end" as [x, y].`;
  }
  return null;
}

async function pruneHistory() {
  const files = (await fs.readdir(HISTORY_DIR)).filter((name) => name.endsWith('.json')).sort();
  for (const name of files.slice(0, Math.max(0, files.length - HISTORY_KEEP))) {
    await fs.unlink(path.join(HISTORY_DIR, name));
  }
}

async function savePlan(text) {
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new HttpError(400, 'That is not valid JSON.');
  }
  const problem = problemWith(doc);
  if (problem) throw new HttpError(400, problem);

  await fs.mkdir(HISTORY_DIR, { recursive: true });

  let previousRevision = 0;
  const previous = await readPlanText();
  if (previous !== null) {
    try {
      previousRevision = Number(JSON.parse(previous).revision) || 0;
    } catch {
      // A hand-mangled file: still worth keeping a copy of, below.
    }
    // Every save keeps the one before. One click in the editor replaces the whole plan, so there should
    // always be a way back.
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    await fs.writeFile(path.join(HISTORY_DIR, `plan-${stamp}-rev${previousRevision}.json`), previous);
    await pruneHistory();
  }

  doc.revision = previousRevision + 1;
  doc.updatedAt = new Date().toISOString();
  const out = `${JSON.stringify(doc, null, 2)}\n`;

  // Write, then rename over the old file: a phone fetching mid-save gets the old plan or the new one,
  // never half of one.
  const temp = `${PLAN_FILE}.tmp`;
  await fs.writeFile(temp, out);
  await fs.rename(temp, PLAN_FILE);
  return { text: out, revision: doc.revision };
}

async function serveStatic(res, pathname) {
  let relative;
  try {
    relative = decodeURIComponent(pathname);
  } catch {
    throw new HttpError(400, 'Bad path.');
  }
  if (relative === '/' || relative === '') relative = '/index.html';

  const file = path.normalize(path.join(DIST_DIR, relative));
  if (file !== DIST_DIR && !file.startsWith(DIST_DIR + path.sep)) throw new HttpError(403, 'Forbidden.');

  const stream = (target) => {
    res.writeHead(200, { 'Content-Type': MIME[path.extname(target).toLowerCase()] ?? 'application/octet-stream' });
    createReadStream(target).pipe(res);
  };

  try {
    if ((await fs.stat(file)).isFile()) return stream(file);
  } catch {
    // Not a file: fall through to the app, which is a single page.
  }

  const index = path.join(DIST_DIR, 'index.html');
  try {
    await fs.access(index);
  } catch {
    res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('The editor has not been built yet. Run "npm run build", or use "npm run dev".\n');
    return;
  }
  stream(index);
}

const server = http.createServer();

// Vite is only loaded for development; npm start needs nothing beyond Node itself.
const vite = DEV
  ? await (await import('vite')).createServer({
      configFile: path.join(ROOT, 'vite.config.ts'),
      server: { middlewareMode: true, hmr: { server } },
      appType: 'spa',
    })
  : null;

server.on('request', async (req, res) => {
  const from = req.socket.remoteAddress?.replace(/^::ffff:/, '') ?? '?';
  try {
    const url = new URL(req.url ?? '/', 'http://localhost');

    if (url.pathname === '/api/plan') {
      if (req.method === 'GET' || req.method === 'HEAD') {
        const text = await readPlanText();
        console.log(`${new Date().toLocaleTimeString()}  plan requested by ${from}${text === null ? ' -- none saved yet' : ''}`);
        if (text === null) return sendJson(res, 404, { error: 'No plan has been saved yet.' });
        return sendJson(res, 200, text);
      }
      if (req.method === 'PUT' || req.method === 'POST') {
        const saved = await savePlan(await readBody(req));
        console.log(`${new Date().toLocaleTimeString()}  saved revision ${saved.revision} from ${from}`);
        return sendJson(res, 200, saved.text);
      }
      return sendJson(res, 405, { error: 'Use GET or PUT.' }, { Allow: 'GET, HEAD, PUT, POST' });
    }

    if (url.pathname === '/api/info') {
      return sendJson(res, 200, { port: PORT, addresses: lanAddresses().map((a) => `${a.address}:${PORT}`) });
    }

    if (url.pathname.startsWith('/api/')) return sendJson(res, 404, { error: 'No such endpoint.' });

    if (vite) {
      vite.middlewares(req, res, () => sendJson(res, 404, { error: 'Not found.' }));
      return;
    }
    await serveStatic(res, url.pathname);
  } catch (error) {
    const status = error instanceof HttpError ? error.status : 500;
    if (status === 500) console.error(error);
    if (!res.headersSent) sendJson(res, status, { error: error.message ?? 'Something went wrong.' });
    else res.end();
  }
});

server.on('error', (error) => {
  if (error.code === 'EADDRINUSE') {
    console.error(`Port ${PORT} is already in use -- is FloorPlanServer already running?`);
    console.error('To use another port: set PORT, and type the port into the app too (e.g. 192.168.1.20:5200).');
  } else {
    console.error(error);
  }
  process.exit(1);
});

// All interfaces, not just localhost: the phone is a different machine.
server.listen(PORT, '0.0.0.0', () => {
  const addresses = lanAddresses();
  console.log(`\nFloorPlanServer${DEV ? ' (development)' : ''}`);
  console.log(`  Editor:  http://localhost:${PORT}`);
  if (addresses.length) {
    console.log(`  Phone:   type ${addresses[0].address}:${PORT} into the app's Floor Plan panel`);
    for (const other of addresses.slice(1)) console.log(`           (or ${other.address}:${PORT}, on ${other.name})`);
  } else {
    console.log('  Phone:   no network address found -- is this computer on Wi-Fi or Ethernet?');
  }
  console.log(`  Plan:    ${PLAN_FILE}\n`);
});
