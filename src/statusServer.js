const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.ico': 'image/x-icon',
    '.woff2': 'font/woff2',
    '.woff': 'font/woff',
};

function sendJson(res, status, payload) {
    res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*',
    });
    res.end(JSON.stringify(payload));
}

function readJsonBody(req) {
    return new Promise((resolve, reject) => {
        let size = 0;
        const chunks = [];
        req.on('data', (chunk) => {
            size += chunk.length;
            if (size > 128 * 1024) {
                reject(new Error('Request body is too large'));
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8').trim();
            if (!raw) return resolve({});
            try {
                const parsed = JSON.parse(raw);
                resolve(parsed && typeof parsed === 'object' ? parsed : {});
            } catch {
                reject(new Error('Invalid JSON body'));
            }
        });
        req.on('error', reject);
    });
}

function serveStatic(guiDir, pathname, res) {
    const root = path.resolve(guiDir);
    let relative;
    try {
        relative = decodeURIComponent(pathname === '/' ? '/index.html' : pathname).replace(/^\/+/, '');
    } catch {
        res.writeHead(400);
        res.end('Bad path');
        return;
    }
    const filePath = path.resolve(root, relative);
    if (filePath !== root && !filePath.startsWith(root + path.sep)) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
    }
    fs.readFile(filePath, (err, data) => {
        if (err) {
            res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('Not found');
            return;
        }
        const type = MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
        res.writeHead(200, {
            'Content-Type': type,
            'Cache-Control': 'no-cache',
            'X-Content-Type-Options': 'nosniff',
        });
        res.end(data);
    });
}

// Local status + control server.
//   GET  /status, /api/status         -> JSON snapshot
//   GET  /events, /api/events         -> SSE stream of session/resource updates
//   GET  /                            -> GUI (when guiDir is provided)
//   POST /api/sessions                -> add sessions { count, channel?, quality?, muted?, audioOnly? }
//   DELETE /api/sessions/:id          -> remove a session
//   POST /api/sessions/:id/reload     -> reload a session
//   PATCH /api/sessions/:id           -> modify { quality?, muted?, audioOnly?, proxy? }
//   DELETE /api/sessions              -> remove all sessions
//   GET/PATCH /api/config             -> read/update configuration
//   POST /api/shutdown                -> stop the app (when onShutdown is provided)
function startStatusServer(manager, options = {}) {
    const host = options.host || '127.0.0.1';
    const port = Number.isFinite(Number(options.port)) ? Number(options.port) : 0;
    const guiDir = options.guiDir ? path.resolve(options.guiDir) : null;
    const onConfigSave = typeof options.onConfigSave === 'function' ? options.onConfigSave : null;
    const onShutdown = typeof options.onShutdown === 'function' ? options.onShutdown : null;
    const onRequest = typeof options.onRequest === 'function' ? options.onRequest : null;
    const onGuiClosed = typeof options.onGuiClosed === 'function' ? options.onGuiClosed : null;
    const guiCloseGraceMs = Number.isFinite(Number(options.guiCloseGraceMs)) ? Math.max(0, Number(options.guiCloseGraceMs)) : 8000;
    const clients = new Set();
    const guiClients = new Set();
    let guiCloseTimer = null;
    let closed = false;
    const eventNames = ['session:add', 'session:update', 'session:remove', 'log', 'viewer:count', 'resources', 'summary', 'config'];
    const listeners = new Map();

    const broadcast = (type, payload) => {
        if (!clients.size) return;
        const frame = `event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`;
        for (const response of clients) {
            try { response.write(frame); } catch { clients.delete(response); }
        }
    };

    const scheduleGuiClose = () => {
        if (!onGuiClosed || closed || guiClients.size) return;
        if (guiCloseTimer) clearTimeout(guiCloseTimer);
        guiCloseTimer = setTimeout(() => {
            guiCloseTimer = null;
            if (closed || guiClients.size) return;
            try { onGuiClosed(); } catch {}
        }, guiCloseGraceMs);
        guiCloseTimer.unref?.();
    };

    const openEvents = (req, res, isGui = false) => {
        res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            'Connection': 'keep-alive',
            'Access-Control-Allow-Origin': '*',
        });
        res.write(`event: snapshot\ndata: ${JSON.stringify(manager.getSnapshot())}\n\n`);
        clients.add(res);
        if (isGui) {
            guiClients.add(res);
            if (guiCloseTimer) clearTimeout(guiCloseTimer);
            guiCloseTimer = null;
        }
        let removed = false;
        const remove = () => {
            if (removed) return;
            removed = true;
            clients.delete(res);
            if (isGui) {
                guiClients.delete(res);
                scheduleGuiClose();
            }
        };
        res.on('close', remove);
    };

    const server = http.createServer(async (req, res) => {
        if (onRequest) {
            try { onRequest(req); } catch {}
        }
        let pathname = '/';
        let parsedUrl = null;
        try {
            parsedUrl = new URL(req.url, 'http://localhost');
            pathname = parsedUrl.pathname;
        } catch {}
        const method = req.method || 'GET';

        try {
            if (method === 'GET' && (pathname === '/status' || pathname === '/api/status')) {
                sendJson(res, 200, manager.getSnapshot());
                return;
            }
            if (method === 'GET' && (pathname === '/events' || pathname === '/api/events')) {
                openEvents(req, res, parsedUrl?.searchParams.get('client') === 'gui');
                return;
            }

            if (pathname === '/api/config' && method === 'GET') {
                sendJson(res, 200, { ok: true, config: manager.config });
                return;
            }
            if (pathname === '/api/config' && method === 'PATCH') {
                const patch = await readJsonBody(req);
                const updated = manager.updateConfig(patch);
                if (onConfigSave) {
                    try { onConfigSave(updated); } catch {}
                }
                sendJson(res, 200, { ok: true, config: updated });
                return;
            }

            if (pathname === '/api/sessions' && method === 'GET') {
                sendJson(res, 200, { ok: true, sessions: manager.getSessionList() });
                return;
            }
            if (pathname === '/api/sessions' && method === 'POST') {
                const body = await readJsonBody(req);
                const count = Math.max(1, Math.min(1000, Math.floor(Number(body.count) || 1)));
                const overrides = {};
                if (body.channel) overrides.channel = String(body.channel);
                if (body.quality) overrides.quality = String(body.quality);
                if (body.muted !== undefined) overrides.muted = Boolean(body.muted);
                if (body.audioOnly !== undefined) overrides.audioOnly = Boolean(body.audioOnly);
                if (body.playbackUrl) overrides.playbackUrl = String(body.playbackUrl);
                const result = await manager.addSessions(count, overrides);
                sendJson(res, 200, {
                    ok: result.errors.length === 0,
                    added: result.added.map((session) => (manager.serializeSession ? manager.serializeSession(session) : { id: session.id })),
                    errors: result.errors,
                    snapshot: manager.getSnapshot(),
                });
                return;
            }
            if (pathname === '/api/sessions' && method === 'DELETE') {
                if (typeof manager.removeAllSessions === 'function') await manager.removeAllSessions();
                else {
                    for (const id of [...manager.getSessionList().map((s) => s.id)]) await manager.removeSession(id);
                }
                sendJson(res, 200, { ok: true });
                return;
            }

            const sessionMatch = pathname.match(/^\/api\/sessions\/(\d+)(?:\/(reload))?$/);
            if (sessionMatch) {
                const id = Number(sessionMatch[1]);
                if (method === 'DELETE' && !sessionMatch[2]) {
                    const removed = await manager.removeSession(id);
                    sendJson(res, removed ? 200 : 404, removed ? { ok: true, id } : { ok: false, reason: `Session ${id} not found` });
                    return;
                }
                if (method === 'POST' && sessionMatch[2] === 'reload') {
                    const result = await manager.reloadSession(id);
                    sendJson(res, 200, result);
                    return;
                }
                if (method === 'PATCH' && !sessionMatch[2]) {
                    const body = await readJsonBody(req);
                    const results = {};
                    let ok = true;
                    const exists = manager.sessions && typeof manager.sessions.has === 'function'
                        ? manager.sessions.has(id)
                        : manager.getSessionList().some((session) => session.id === id);
                    if (!exists) {
                        sendJson(res, 404, { ok: false, reason: `Session ${id} not found` });
                        return;
                    }
                    if (body.quality !== undefined) {
                        results.quality = await manager.updateSessionQuality(id, body.quality);
                        ok = ok && Boolean(results.quality.ok);
                    }
                    if (body.muted !== undefined) {
                        results.muted = await manager.updateSessionMuted(id, Boolean(body.muted));
                        ok = ok && Boolean(results.muted.ok);
                    }
                    if (body.audioOnly !== undefined) {
                        results.audioOnly = await manager.updateSessionAudioOnly(id, Boolean(body.audioOnly));
                        ok = ok && Boolean(results.audioOnly.ok);
                    }
                    if (body.proxy !== undefined) {
                        results.proxy = await manager.updateSessionProxy(id, body.proxy || null);
                        ok = ok && Boolean(results.proxy.ok);
                    }
                    if (!Object.keys(results).length) {
                        sendJson(res, 400, { ok: false, reason: 'No session fields to update' });
                        return;
                    }
                    const reason = Object.values(results).find((item) => item && item.ok === false)?.reason;
                    const rawSession = manager.sessions && typeof manager.sessions.get === 'function' ? manager.sessions.get(id) : null;
                    sendJson(res, 200, { ok, results, reason, session: rawSession && manager.serializeSession ? manager.serializeSession(rawSession) : null });
                    return;
                }
            }

            if (pathname === '/api/shutdown' && method === 'POST') {
                sendJson(res, 200, { ok: true });
                if (onShutdown) setTimeout(() => { try { onShutdown(); } catch {} }, 60);
                return;
            }

            if (method === 'GET' && guiDir && !pathname.startsWith('/api/')) {
                serveStatic(guiDir, pathname, res);
                return;
            }

            sendJson(res, 404, { ok: false, reason: 'Not found. Use /status, /events, or the /api endpoints.' });
        } catch (err) {
            sendJson(res, 400, { ok: false, reason: err.message || 'Request failed' });
        }
    });

    for (const event of eventNames) {
        const listener = (payload) => broadcast(event, payload);
        listeners.set(event, listener);
        manager.on(event, listener);
    }

    const heartbeat = setInterval(() => {
        for (const response of clients) {
            try { response.write(': ping\n\n'); } catch { clients.delete(response); }
        }
    }, 15000);
    heartbeat.unref?.();

    const ready = new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
            server.removeListener('error', reject);
            resolve({ host, port: server.address().port });
        });
    });

    const close = async () => {
        closed = true;
        if (guiCloseTimer) {
            clearTimeout(guiCloseTimer);
            guiCloseTimer = null;
        }
        clearInterval(heartbeat);
        for (const [event, listener] of listeners) manager.removeListener(event, listener);
        for (const response of clients) {
            try { response.end(); } catch {}
        }
        clients.clear();
        guiClients.clear();
        await new Promise((resolve) => server.close(() => resolve()));
    };

    return ready.then((address) => ({
        server,
        host: address.host,
        port: address.port,
        url: `http://${address.host}:${address.port}`,
        close,
    }));
}

module.exports = { startStatusServer };
