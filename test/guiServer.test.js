const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const EventEmitter = require('node:events');
const { startStatusServer } = require('../src/statusServer');
const { normalizeConfig, mergeConfig } = require('../src/config');
const { parseArgs } = require('../src/index');

function fakeManager() {
    const manager = new EventEmitter();
    manager.calls = [];
    manager.config = normalizeConfig({ channel: 'fixture', quality: 'auto', limits: { memoryLimitMB: 8192, maxSessions: 10 } });
    manager.sessions = new Map([[1, { id: 1, channel: 'fixture', status: 'playing', reason: 'Video advancing' }]]);
    manager.serializeSession = (session) => ({ id: session.id, channel: session.channel, status: session.status, reason: session.reason });
    manager.getSnapshot = () => ({
        channel: manager.config.channel,
        viewerCount: 4,
        viewerCountAt: new Date().toISOString(),
        sessions: [...manager.sessions.values()].map(manager.serializeSession),
        resources: { sessions: manager.sessions.size, maxSessions: 10, estimatedAppMB: 250, memoryLimitMB: 8192 },
        logs: [],
        config: manager.config,
        qualityChoices: ['auto', '160p', '360p', '480p', '720p', '1080p', 'source'],
    });
    manager.getSessionList = () => [...manager.sessions.values()].map(manager.serializeSession);
    manager.addSessions = async (count, overrides) => {
        manager.calls.push(['addSessions', count, overrides]);
        manager.sessions.set(2, { id: 2, channel: overrides.channel || manager.config.channel, status: 'playing', reason: 'Video advancing' });
        return { added: [manager.sessions.get(2)], errors: [] };
    };
    manager.removeSession = async (id) => { manager.calls.push(['removeSession', id]); return manager.sessions.delete(id); };
    manager.removeAllSessions = async () => { manager.calls.push(['removeAll']); manager.sessions.clear(); };
    manager.reloadSession = async (id) => { manager.calls.push(['reloadSession', id]); return { ok: true, status: 'playing', reason: 'Video advancing' }; };
    manager.updateSessionQuality = async (id, quality) => { manager.calls.push(['quality', id, quality]); return { ok: true, quality }; };
    manager.updateSessionMuted = async (id, muted) => { manager.calls.push(['muted', id, muted]); return { ok: true, muted }; };
    manager.updateSessionAudioOnly = async (id, audioOnly) => { manager.calls.push(['audioOnly', id, audioOnly]); return { ok: true, audioOnly }; };
    manager.updateSessionProxy = async (id, proxy) => { manager.calls.push(['proxy', id, proxy]); return { ok: true, proxy }; };
    manager.updateConfig = (patch) => {
        manager.calls.push(['updateConfig', patch]);
        manager.config = normalizeConfig(mergeConfig(manager.config, patch));
        manager.emit('config', manager.config);
        return manager.config;
    };
    return manager;
}

test('parseArgs accepts -gui, --gui, and -g', () => {
    assert.equal(parseArgs(['-gui']).gui, true);
    assert.equal(parseArgs(['--gui']).gui, true);
    assert.equal(parseArgs(['-g']).gui, true);
    assert.equal(parseArgs(['--no-tui']).gui, false);
    assert.equal(parseArgs(['--channel', 'fixture', '-gui']).channel, 'fixture');
});

test('GUI server serves static files and full session/config control API', async () => {
    const guiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viewbot-gui-test-'));
    fs.writeFileSync(path.join(guiDir, 'index.html'), '<!doctype html><title>fixture gui</title>');
    fs.writeFileSync(path.join(guiDir, 'tokens.css'), ':root { --page: #fff; }');
    fs.writeFileSync(path.join(os.tmpdir(), 'viewbot-outside-secret.txt'), 'secret');
    const manager = fakeManager();
    const saved = [];
    let requests = 0;
    let shutdownCalls = 0;
    const server = await startStatusServer(manager, {
        guiDir,
        port: 0,
        onConfigSave: (config) => saved.push(config),
        onShutdown: () => { shutdownCalls += 1; },
        onRequest: () => { requests += 1; },
    });
    try {
        const home = await fetch(`${server.url}/`);
        assert.equal(home.status, 200);
        assert.match(await home.text(), /fixture gui/);
        const css = await fetch(`${server.url}/tokens.css`);
        assert.equal(css.status, 200);
        assert.match(css.headers.get('content-type'), /text\/css/);

        const status = await (await fetch(`${server.url}/api/status`)).json();
        assert.equal(status.channel, 'fixture');
        assert.equal(status.viewerCount, 4);

        const added = await (await fetch(`${server.url}/api/sessions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ count: 2, channel: 'other', muted: true }),
        })).json();
        assert.equal(added.ok, true);
        assert.equal(added.added.length, 1);
        assert.deepEqual(manager.calls.find((call) => call[0] === 'addSessions'), ['addSessions', 2, { channel: 'other', muted: true }]);

        const patched = await (await fetch(`${server.url}/api/sessions/1`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ quality: '160p', muted: true, audioOnly: false, proxy: 'socks5://127.0.0.1:1080' }),
        })).json();
        assert.equal(patched.ok, true);
        assert.equal(patched.session.status, 'playing');
        assert.ok(manager.calls.some((call) => call[0] === 'quality' && call[2] === '160p'));
        assert.ok(manager.calls.some((call) => call[0] === 'muted' && call[2] === true));
        assert.ok(manager.calls.some((call) => call[0] === 'audioOnly' && call[2] === false));
        assert.ok(manager.calls.some((call) => call[0] === 'proxy' && call[2] === 'socks5://127.0.0.1:1080'));

        const reload = await (await fetch(`${server.url}/api/sessions/1/reload`, { method: 'POST' })).json();
        assert.equal(reload.ok, true);

        const removed = await fetch(`${server.url}/api/sessions/1`, { method: 'DELETE' });
        assert.equal(removed.status, 200);
        const removedAgain = await fetch(`${server.url}/api/sessions/1`, { method: 'DELETE' });
        assert.equal(removedAgain.status, 404);

        const configResponse = await (await fetch(`${server.url}/api/config`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ quality: '480p', limits: { memoryLimitMB: 8192 }, proxies: ['socks5://127.0.0.1:1080'] }),
        })).json();
        assert.equal(configResponse.ok, true);
        assert.equal(configResponse.config.quality, '480p');
        assert.equal(configResponse.config.limits.memoryLimitMB, 8192);
        assert.equal(saved.length, 1);
        assert.equal(saved[0].quality, '480p');

        const badJson = await fetch(`${server.url}/api/config`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: '{nope',
        });
        assert.equal(badJson.status, 400);
        const badJsonBody = await badJson.json();
        assert.equal(badJsonBody.ok, false);

        const shutdown = await (await fetch(`${server.url}/api/shutdown`, { method: 'POST' })).json();
        assert.equal(shutdown.ok, true);
        await new Promise((resolve) => setTimeout(resolve, 120));
        assert.equal(shutdownCalls, 1);
        assert.ok(requests > 0);
    } finally {
        await server.close();
        fs.rmSync(guiDir, { recursive: true, force: true });
        fs.rmSync(path.join(os.tmpdir(), 'viewbot-outside-secret.txt'), { force: true });
    }
});

function openEvents(url) {
    return new Promise((resolve, reject) => {
        const request = http.get(url, (response) => {
            assert.equal(response.statusCode, 200);
            response.on('error', () => {});
            response.once('data', () => resolve({ request, response }));
        });
        request.on('error', reject);
    });
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('closing the last GUI event stream schedules shutdown while reconnects cancel it', async () => {
    let closed = 0;
    const server = await startStatusServer(fakeManager(), {
        port: 0,
        guiCloseGraceMs: 50,
        onGuiClosed: () => { closed += 1; },
    });
    try {
        // External event-stream clients (dashboards) do not count as the GUI.
        const external = await openEvents(`${server.url}/api/events`);
        external.response.destroy();
        await delay(90);
        assert.equal(closed, 0);

        const first = await openEvents(`${server.url}/api/events?client=gui`);
        first.response.destroy();
        await delay(15);
        const second = await openEvents(`${server.url}/api/events?client=gui`);
        await delay(100);
        assert.equal(closed, 0, 'a GUI reconnect within the grace period cancels shutdown');

        second.response.destroy();
        await delay(110);
        assert.equal(closed, 1, 'closing the final GUI stream notifies the launcher');
    } finally {
        await server.close();
    }
});

test('server shutdown cancels a pending GUI-close shutdown notification', async () => {
    let closed = 0;
    const server = await startStatusServer(fakeManager(), {
        port: 0,
        guiCloseGraceMs: 80,
        onGuiClosed: () => { closed += 1; },
    });
    const gui = await openEvents(`${server.url}/api/events?client=gui`);
    gui.response.destroy();
    await server.close();
    await delay(130);
    assert.equal(closed, 0);
});
