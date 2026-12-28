const test = require('node:test');
const assert = require('node:assert/strict');
const { SessionManager } = require('../src/sessionManager');
const { normalizeConfig } = require('../src/config');

function createEnv(options = {}) {
    const calls = {
        setupDriver: [], opened: [], refreshed: [], navigated: [], quit: [], closedTabs: [],
        bridgesClosed: 0, quality: [], muted: [], startAndVerify: 0, gates: 0,
        openActive: 0, maxConcurrentOpens: 0,
    };
    const drivers = [];
    const statusById = new Map(options.statusById || []);
    const refreshThrow = new Set(options.refreshThrow || []);
    let openFailures = options.openFailures || 0;
    let currentTime = options.startTime || Date.now();
    const setupDriver = async (useGPU, config) => {
        const id = drivers.length + 1;
        calls.setupDriver.push({ id, useGPU, config });
        if (options.setupDelayMs) await new Promise((resolve) => setTimeout(resolve, options.setupDelayMs));
        const driver = {
            id,
            currentWindow: null,
            manage: () => ({ setTimeouts: async () => {} }),
            switchTo: () => ({
                window: async (handle) => { driver.currentWindow = handle; },
                defaultContent: async () => {},
                frame: async () => {},
            }),
            getWindowHandle: async () => `init-${id}`,
            getAllWindowHandles: async () => [`init-${id}`],
            get: async (url) => {
                if (options.navigateFails) throw new Error('navigation failed');
                calls.navigated.push({ driverId: id, url });
            },
            close: async () => { calls.closedTabs.push(id); },
            quit: async () => { calls.quit.push(id); },
            executeScript: async () => 'https://www.twitch.tv/fixture_channel',
            getCurrentUrl: async () => 'https://www.twitch.tv/fixture_channel',
        };
        drivers.push(driver);
        return driver;
    };
    const attachBridge = async () => ({ close: async () => { calls.bridgesClosed++; } });
    const openSession = async (driver, request) => {
        calls.openActive++;
        calls.maxConcurrentOpens = Math.max(calls.maxConcurrentOpens, calls.openActive);
        try {
            if (options.openDelayMs) await new Promise((resolve) => setTimeout(resolve, options.openDelayMs));
            if (openFailures > 0) {
                openFailures--;
                calls.opened.push({ driverId: driver.id, failed: true, ...request });
                throw new Error('Proxy unavailable');
            }
            calls.opened.push({ driverId: driver.id, ...request });
            const id = request.id;
            return {
                id,
                proxySite: request.proxySite,
                handle: `tab-${driver.id}-${id}-${calls.opened.length}`,
                submitted: true,
                playClicked: false,
                status: 'playing',
                reason: 'Video advancing',
                pageUrl: request.playbackUrl,
                playbackUrl: request.playbackUrl,
                checkedAt: new Date().toISOString(),
            };
        } finally {
            calls.openActive--;
        }
    };
    const refreshSession = async (driver, session) => {
        calls.refreshed.push({ driverId: driver.id, id: session.id });
        if (refreshThrow.has(session.id)) throw new Error('Tab closed');
        if (!session.submitted || !session.handle) return;
        const next = statusById.has(session.id) ? statusById.get(session.id) : 'playing';
        session.status = next;
        session.reason = next === 'playing' ? 'Video advancing' : 'Player is paused';
        session.playClicked = session.playClicked || false;
    };
    const startAndVerify = async (driver, session) => {
        calls.startAndVerify++;
        if (options.startAndVerifyFails) {
            session.status = 'failed';
            session.reason = 'still failed';
            return;
        }
        session.status = 'playing';
        session.reason = 'Video advancing';
    };
    const setSessionQuality = async (driver, channel, quality) => {
        calls.quality.push({ driverId: driver.id, channel, quality });
        return { ok: true, quality, label: quality };
    };
    const setSessionMuted = async (driver, muted) => {
        calls.muted.push({ driverId: driver.id, muted });
        return { ok: true, muted };
    };
    const readVideoState = async () => ({ time: 12.5, paused: false, readyState: 4, width: 1280, height: 720, muted: false, frames: 375 });
    const acceptContentGate = async () => { calls.gates++; return false; };
    return {
        calls,
        drivers,
        advance: (ms) => { currentTime += ms; },
        deps: {
            setupDriver, attachBridge, openSession, refreshSession, startAndVerify,
            setSessionQuality, setSessionMuted, readVideoState, acceptContentGate,
            loadTwitchCookies: options.loadTwitchCookies || (() => []),
            applyTwitchAuth: options.applyTwitchAuth || (async () => ({ applied: 0, total: 0, failures: [] })),
            now: () => currentTime,
        },
    };
}

const baseConfig = (overrides = {}) => normalizeConfig({
    channel: 'fixture_channel',
    limits: { memoryLimitMB: 8192, maxSessions: 10, sessionMemoryMB: 100, browserMemoryMB: 100 },
    statusServer: { enabled: false, port: 0 },
    ...overrides,
});

test('adds sessions in separate Chrome browsers and emits live status updates', async () => {
    const env = createEnv();
    const manager = new SessionManager(baseConfig(), env.deps);
    const events = [];
    for (const name of ['session:add', 'session:update', 'session:remove', 'log', 'viewer:count', 'resources']) {
        manager.on(name, (payload) => events.push({ name, payload }));
    }
    const result = await manager.addSessions(2);
    assert.equal(result.added.length, 2);
    assert.equal(result.errors.length, 0);
    assert.equal(env.calls.setupDriver.length, 2, 'each session gets its own visible Chrome browser');
    assert.equal(env.calls.opened.length, 2);
    assert.notEqual(env.calls.opened[0].proxySite, env.calls.opened[1].proxySite, 'web proxy sites rotate');
    assert.equal(env.calls.opened[0].playbackUrl, 'https://www.twitch.tv/fixture_channel');
    const snapshot = manager.getSnapshot();
    assert.equal(snapshot.channel, 'fixture_channel');
    assert.equal(snapshot.sessions.length, 2);
    assert.equal(snapshot.sessions[0].status, 'playing');
    assert.equal(snapshot.sessions[0].video.frames, 375);
    assert.equal(snapshot.resources.sessions, 2);
    assert.equal(snapshot.resources.browsers, 2);
    assert.ok(events.some((event) => event.name === 'session:add'));
    assert.ok(events.some((event) => event.name === 'session:update'));
    assert.ok(events.some((event) => event.name === 'log'));
    manager.setViewerCount(7);
    assert.equal(manager.getSnapshot().viewerCount, 7);
    assert.ok(events.some((event) => event.name === 'viewer:count' && event.payload.viewers === 7));
    await manager.close();
    assert.deepEqual(env.calls.quit, [1, 2]);
    assert.equal(env.calls.bridgesClosed, 2);
});

test('changing channel clears the previous channel viewer count', async () => {
    const env = createEnv();
    const manager = new SessionManager(baseConfig(), env.deps);
    const counts = [];
    manager.on('viewer:count', (payload) => counts.push(payload));
    manager.setViewerCount(6);
    manager.updateConfig({ channel: 'another_channel' });
    assert.equal(manager.getSnapshot().viewerCount, null);
    assert.equal(manager.getSnapshot().viewerCountAt, null);
    assert.deepEqual(counts[counts.length - 1], { viewers: null, time: null });
    manager.setViewerCount(2);
    await manager.setChannel('third_channel');
    assert.equal(manager.viewerCount, null);
    assert.deepEqual(counts[counts.length - 1], { viewers: null, time: null });
    assert.equal(counts.length, 4);
    await manager.close();
});

test('concurrent addSessions calls create one Chrome per session', async () => {
    const env = createEnv({ setupDelayMs: 30, openDelayMs: 25 });
    const manager = new SessionManager(baseConfig(), env.deps);
    const [first, second] = await Promise.all([manager.addSessions(2), manager.addSessions(2)]);
    assert.equal(env.calls.setupDriver.length, 4, 'each session gets its own Chrome even when calls overlap');
    assert.equal(first.errors.length, 0);
    assert.equal(second.errors.length, 0);
    assert.equal(manager.sessions.size, 4);
    assert.ok([...manager.sessions.values()].every((session) => session.status === 'playing'));
    assert.equal(manager.browsers.size, 4, 'the browser map has one entry per session');
    assert.deepEqual([...manager.sessions.values()].map((session) => session.id).sort(), [1, 2, 3, 4]);
    await manager.close();
});

test('loads Twitch login cookies into each Chrome instance when configured', async () => {
    const applied = [];
    const fakeCookies = [{ name: 'auth-token', value: 'secret-token', domain: '.twitch.tv', path: '/', secure: true, httpOnly: true, sameSite: 'Lax' }];
    const env = createEnv({
        loadTwitchCookies: () => fakeCookies,
        applyTwitchAuth: async (driver, cookies) => {
            applied.push({ driverId: driver.id, cookies });
            return { applied: cookies.length, total: cookies.length, failures: [] };
        },
    });
    const manager = new SessionManager(baseConfig(), env.deps);
    const logs = [];
    manager.on('log', (entry) => logs.push(entry.message));
    const result = await manager.addSessions(2);
    assert.equal(result.added.length, 2);
    assert.equal(applied.length, 2, 'each Chrome gets the login cookies once');
    assert.deepEqual(applied.map((item) => item.driverId), [1, 2]);
    assert.equal(applied[0].cookies[0].name, 'auth-token');
    assert.equal(logs.filter((message) => /Twitch login loaded \(1 cookie\)/.test(message)).length, 2);
    assert.ok(!JSON.stringify(manager.getSnapshot()).includes('secret-token'), 'auth token never appears in snapshots');
    await manager.close();
});

test('enforces max session count and estimated memory limits', async () => {
    const env = createEnv();
    const manager = new SessionManager(baseConfig({ limits: { memoryLimitMB: 8192, maxSessions: 2, sessionMemoryMB: 100, browserMemoryMB: 100 } }), env.deps);
    const limited = await manager.addSessions(4);
    assert.equal(limited.added.length, 2);
    assert.equal(limited.errors.length, 1);
    assert.match(limited.errors[0], /Session limit reached \(2\)/);
    assert.equal(manager.sessions.size, 2);
    await manager.close();

    const env2 = createEnv();
    const memManager = new SessionManager(baseConfig(), env2.deps);
    const limits = memManager.config.limits;
    const baseEstimate = memManager.estimateMemoryMB();
    memManager.config.limits.memoryLimitMB = baseEstimate + limits.browserMemoryMB + limits.sessionMemoryMB + 20;
    const byMemory = await memManager.addSessions(2);
    assert.equal(byMemory.added.length, 1);
    assert.match(byMemory.errors[0], /Memory limit .* would be exceeded/);
    await memManager.close();
});

test('custom proxies get one browser each and empty proxy browsers are closed', async () => {
    const env = createEnv();
    const manager = new SessionManager(baseConfig({ proxies: ['socks5://127.0.0.1:1080', 'http://127.0.0.1:8080'] }), env.deps);
    const result = await manager.addSessions(2);
    assert.equal(result.added.length, 2);
    assert.equal(env.calls.setupDriver.length, 2);
    assert.equal(env.calls.setupDriver[0].config.proxy, 'socks5://127.0.0.1:1080');
    assert.equal(env.calls.setupDriver[1].config.proxy, 'http://127.0.0.1:8080');
    assert.equal(manager.browsers.size, 2);
    assert.equal(manager.getSessionList()[0].proxy, 'socks5://127.0.0.1:1080');
    assert.equal(manager.getSessionList()[1].proxy, 'http://127.0.0.1:8080');
    await manager.removeSession(1);
    assert.equal(manager.browsers.size, 1);
    assert.deepEqual(env.calls.quit, [1]);
    await manager.removeSession(2);
    assert.equal(manager.browsers.size, 0);
    assert.deepEqual(env.calls.quit, [1, 2]);
    await manager.close();

    const env2 = createEnv();
    const authManager = new SessionManager(baseConfig({ proxies: ['http://user:pass@203.0.113.5:8080'] }), env2.deps);
    const authenticated = await authManager.addSessions(1);
    assert.equal(authenticated.added.length, 1);
    assert.equal(env2.calls.setupDriver[0].config.proxy, 'http://user:pass@203.0.113.5:8080');
    assert.equal(authManager.getSessionList()[0].proxyLabel, 'http://203.0.113.5:8080');
    await authManager.close();

    const env3 = createEnv();
    const colonManager = new SessionManager(baseConfig({ proxies: ['203.0.113.5:6014:user:pass'] }), env3.deps);
    const colonResult = await colonManager.addSessions(1);
    assert.equal(colonResult.added.length, 1);
    assert.equal(env3.calls.setupDriver[0].config.proxy, 'http://user:pass@203.0.113.5:6014');
    assert.equal(colonManager.getSessionList()[0].proxy, '203.0.113.5:6014:user:pass');
    assert.equal(colonManager.getSessionList()[0].proxyLabel, 'http://203.0.113.5:6014');
    await colonManager.close();

    const env4 = createEnv();
    const socksAuth = new SessionManager(baseConfig({ proxies: ['socks5://user:pass@203.0.113.5:1080'] }), env4.deps);
    const rejected = await socksAuth.addSessions(1);
    assert.equal(rejected.added.length, 0);
    assert.match(rejected.errors[0], /Authenticated SOCKS/);
    assert.equal(env4.calls.setupDriver.length, 0);
    await socksAuth.close();
});

test('applies and modifies per-session quality, mute, and audio-only controls', async () => {
    const env = createEnv();
    const manager = new SessionManager(baseConfig({ quality: '720p', muted: true }), env.deps);
    const result = await manager.addSessions(1);
    assert.equal(result.added.length, 1);
    assert.deepEqual(env.calls.quality[0], { driverId: 1, channel: 'fixture_channel', quality: '720p' });
    assert.deepEqual(env.calls.muted[0], { driverId: 1, muted: true });
    let session = manager.getSessionList()[0];
    assert.equal(session.quality, '720p');
    assert.equal(session.muted, true);

    const qualityResult = await manager.updateSessionQuality(1, '480p');
    assert.equal(qualityResult.ok, true);
    session = manager.getSessionList()[0];
    assert.equal(session.quality, '480p');
    assert.equal(session.desiredQuality, '480p');

    await manager.updateSessionMuted(1, false);
    session = manager.getSessionList()[0];
    assert.equal(session.muted, false);

    const enabled = await manager.updateSessionAudioOnly(1, true);
    assert.equal(enabled.ok, true);
    session = manager.getSessionList()[0];
    assert.equal(session.audioOnly, true);
    assert.equal(session.quality, '160p');
    assert.equal(session.muted, true);

    const disabled = await manager.updateSessionAudioOnly(1, false);
    assert.equal(disabled.ok, true);
    session = manager.getSessionList()[0];
    assert.equal(session.audioOnly, false);
    assert.equal(session.quality, '480p');
    assert.equal(session.muted, false);

    const reload = await manager.reloadSession(1);
    assert.equal(reload.ok, true);
    assert.ok(env.calls.navigated.some((item) => item.url === 'https://www.twitch.tv/fixture_channel'));
    assert.equal(env.calls.startAndVerify, 1);
    await manager.close();
});

test('a running session can be moved to a custom proxy and back to direct mid-run', async () => {
    const env = createEnv();
    const manager = new SessionManager(baseConfig({ proxies: [] }), env.deps);
    await manager.addSessions(1);
    assert.equal(env.calls.setupDriver.length, 1);
    assert.equal(manager.getSessionList()[0].proxy, null);

    const moved = await manager.updateSessionProxy(1, 'socks5://127.0.0.1:1080');
    assert.equal(moved.ok, true);
    assert.equal(moved.proxy, 'socks5://127.0.0.1:1080');
    assert.equal(env.calls.setupDriver.length, 2);
    assert.equal(env.calls.setupDriver[1].config.proxy, 'socks5://127.0.0.1:1080');
    assert.equal(manager.getSessionList()[0].proxy, 'socks5://127.0.0.1:1080');
    assert.equal(manager.getSessionList()[0].status, 'playing');
    assert.equal(env.calls.opened.length, 2);

    const back = await manager.updateSessionProxy(1, null);
    assert.equal(back.ok, true);
    assert.equal(back.proxy, null);
    assert.equal(manager.getSessionList()[0].proxy, null);
    assert.equal(manager.browsers.size, 1, 'empty proxy Chrome instance is released');
    assert.deepEqual(env.calls.quit, [1, 2]);

    const bad = await manager.updateSessionProxy(1, 'socks5://user:pass@203.0.113.9:1080');
    assert.equal(bad.ok, false);
    assert.match(bad.reason, /Authenticated SOCKS/);
    const invalid = await manager.updateSessionProxy(1, 'not a proxy');
    assert.equal(invalid.ok, false);
    const missing = await manager.updateSessionProxy(99, null);
    assert.equal(missing.ok, false);
    await manager.close();
});

test('failing sessions are auto-restored by reloading their playback page', async () => {
    const env = createEnv({ statusById: [[1, 'failed']] });
    const manager = new SessionManager(baseConfig(), env.deps);
    await manager.addSessions(1);
    await manager.refreshAll();
    const session = manager.getSessionList()[0];
    assert.equal(session.status, 'playing');
    assert.equal(session.recoveryAttempts, 0);
    assert.ok(env.calls.navigated.some((item) => item.url === 'https://www.twitch.tv/fixture_channel'));
    assert.ok(env.calls.startAndVerify >= 1);
    await manager.close();
});

test('a failed tab that cannot reload is replaced with a fresh tab', async () => {
    const env = createEnv({ statusById: [[1, 'failed']], navigateFails: true });
    const manager = new SessionManager(baseConfig(), env.deps);
    await manager.addSessions(1);
    await manager.refreshAll();
    const session = manager.getSessionList()[0];
    assert.equal(session.status, 'playing');
    assert.equal(env.calls.opened.length, 2, 'fresh openSession used after reload failure');
    assert.ok(env.calls.closedTabs.includes(1), 'old failed tab was closed before reopening');
    await manager.close();
});

test('a session that failed to open is reopened automatically with a rotated web proxy site', async () => {
    const env = createEnv({ openFailures: 1 });
    const manager = new SessionManager(baseConfig(), env.deps);
    const added = await manager.addSessions(1);
    assert.equal(added.added.length, 0);
    assert.equal(added.errors.length, 1);
    assert.equal(manager.getSessionList()[0].status, 'failed');
    await manager.refreshAll();
    const session = manager.getSessionList()[0];
    assert.equal(session.status, 'playing');
    assert.equal(manager.sessions.size, 1);
    assert.equal(env.calls.opened.length, 2);
    assert.notEqual(env.calls.opened[0].proxySite, env.calls.opened[1].proxySite, 'retry rotates the web proxy site');
    assert.equal(session.recoveryAttempts, 0);
    await manager.close();
});

test('auto-restore backs off after a failed attempt and retries after the cooldown', async () => {
    const env = createEnv({ startTime: 1000000, openFailures: 10 });
    const manager = new SessionManager(baseConfig(), env.deps);
    await manager.addSessions(1);
    await manager.refreshAll();
    let session = manager.getSessionList()[0];
    assert.equal(session.recoveryAttempts, 1);
    assert.equal(session.nextRecoveryAt, 1020000);
    const openedAfterFirst = env.calls.opened.length;
    await manager.refreshAll();
    assert.equal(env.calls.opened.length, openedAfterFirst, 'no retry before cooldown expires');
    env.advance(20001);
    await manager.refreshAll();
    session = manager.getSessionList()[0];
    assert.equal(session.recoveryAttempts, 2);
    assert.equal(session.nextRecoveryAt, 1060001);
    await manager.close();
});

test('monitoring refreshes sessions, emits summaries, and removeAllSessions closes everything', async () => {
    const env = createEnv({ statusById: [[1, 'unverified']] });
    const manager = new SessionManager(baseConfig(), env.deps);
    await manager.addSessions(2);
    const summaries = [];
    manager.on('summary', (payload) => summaries.push(payload));
    await manager.refreshAll();
    assert.equal(manager.getSessionList()[0].status, 'unverified');
    assert.equal(manager.getSessionList()[1].status, 'playing');
    assert.ok(summaries.length >= 1);
    assert.equal(summaries[summaries.length - 1].counts.unverified, 1);
    await manager.removeAllSessions();
    assert.equal(manager.sessions.size, 0);
    await manager.close();
});

test('estimates counted viewers per egress IP and warns when sessions share one IP', async () => {
    const env = createEnv();
    const manager = new SessionManager(baseConfig(), env.deps);
    const logs = [];
    manager.on('log', (entry) => logs.push(entry.message));
    const result = await manager.addSessions(4);
    assert.equal(result.added.length, 4);
    assert.deepEqual(manager.estimateViewerCapacity(), { sessions: 4, egressIps: 1, capacity: 3 });
    assert.equal(manager.getSnapshot().resources.egressIps, 1);
    assert.equal(manager.getSnapshot().resources.viewerCapacity, 3);
    assert.ok(logs.some((message) => /4 session\(s\) share 1 egress IP/.test(message)));
    assert.ok(logs.some((message) => /3 viewers per public IP/.test(message)));
    await manager.close();

    const env2 = createEnv();
    const proxied = new SessionManager(baseConfig({ proxies: ['http://127.0.0.1:8080', 'socks5://127.0.0.1:1080'] }), env2.deps);
    const proxiedLogs = [];
    proxied.on('log', (entry) => proxiedLogs.push(entry.message));
    await proxied.addSessions(4);
    assert.deepEqual(proxied.estimateViewerCapacity(), { sessions: 4, egressIps: 2, capacity: 6 });
    assert.ok(!proxiedLogs.some((message) => /Viewer count note/.test(message)));
    await proxied.close();
});

test('openConcurrency opens session browsers in parallel without exceeding the limit', async () => {
    const env = createEnv({ setupDelayMs: 30, openDelayMs: 25 });
    const manager = new SessionManager(baseConfig({ limits: { openConcurrency: 2 } }), env.deps);
    const result = await manager.addSessions(4);
    assert.equal(result.added.length, 4);
    assert.deepEqual(result.added.map((session) => session.id), [1, 2, 3, 4]);
    assert.equal(env.calls.setupDriver.length, 4);
    assert.equal(env.calls.maxConcurrentOpens, 2);
    assert.ok([...manager.sessions.values()].every((session) => session.status === 'playing'));
    assert.equal(manager.pendingBrowsers, 0);
    await manager.close();
});

test('auto-restore closes a dead Chrome and creates a fresh one on the next retry', async () => {
    const env = createEnv({ statusById: [[1, 'failed']] });
    const manager = new SessionManager(baseConfig(), env.deps);
    await manager.addSessions(1);
    const originalStartAndVerify = manager.deps.startAndVerify;
    const originalOpen = manager.deps.openSession;
    manager.deps.startAndVerify = async (driver, session) => {
        session.status = 'failed';
        session.reason = 'still failed';
    };
    manager.deps.openSession = async () => { throw new Error('invalid session id'); };
    await manager.refreshAll();
    assert.equal(manager.sessions.get(1).status, 'failed');
    assert.equal(manager.browsers.size, 0, 'dead Chrome was closed');
    assert.equal(manager.sessions.get(1).handle, null);
    manager.deps.startAndVerify = originalStartAndVerify;
    manager.deps.openSession = originalOpen;
    env.advance(60000);
    await manager.refreshAll();
    assert.equal(manager.sessions.get(1).status, 'playing');
    assert.equal(manager.browsers.size, 1, 'a fresh Chrome was created');
    assert.equal(env.calls.setupDriver.length, 2);
    await manager.close();
});

test('changing proxies resets rotation so newly launched sessions use the pasted proxies immediately', async () => {
    const env = createEnv();
    const manager = new SessionManager(baseConfig({ proxies: ['http://127.0.0.1:8080', 'socks5://127.0.0.1:1080'] }), env.deps);
    await manager.addSessions(1);
    assert.equal(env.calls.setupDriver[0].config.proxy, 'http://127.0.0.1:8080');
    manager.updateConfig({ proxies: ['socks5://127.0.0.1:2222', 'http://127.0.0.1:3333'] });
    assert.equal(manager.proxyCursor, 0, 'proxy rotation restarts after a proxy list change');
    await manager.addSessions(2);
    assert.equal(env.calls.setupDriver[1].config.proxy, 'socks5://127.0.0.1:2222');
    assert.equal(env.calls.setupDriver[2].config.proxy, 'http://127.0.0.1:3333');
    assert.equal(manager.getSessionList()[1].proxy, 'socks5://127.0.0.1:2222');
    assert.equal(manager.getSessionList()[2].proxy, 'http://127.0.0.1:3333');
    await manager.close();
});
