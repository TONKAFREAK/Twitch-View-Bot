const EventEmitter = require('node:events');
const os = require('node:os');
const setupDriver = require('./setupDriver');
const { attachStreamBridge, buildBlockedUrls } = require('./streamBridge');
const { openSession, refreshSession, startAndVerify, summarizeSessions } = require('./sessions');
const { clickPlayButton, acceptContentGate } = require('./playButton');
const { checkPlayback } = require('./playback');
const { setSessionQuality, setSessionMuted, readVideoState, normalizeQuality, QUALITY_CHOICES } = require('./sessionControl');
const { normalizeProxyUrl } = require('./proxyUtils');
const { normalizeConfig, mergeConfig } = require('./config');
const { loadTwitchCookies, applyTwitchCookies } = require('./twitchAuth');

const MB = 1024 * 1024;

class SessionManager extends EventEmitter {
    constructor(config, deps = {}) {
        super();
        this.config = normalizeConfig(config || {});
        this.deps = {
            setupDriver: deps.setupDriver || setupDriver,
            attachBridge: deps.attachBridge || attachStreamBridge,
            openSession: deps.openSession || openSession,
            refreshSession: deps.refreshSession || refreshSession,
            startAndVerify: deps.startAndVerify || startAndVerify,
            checkPlayback: deps.checkPlayback || checkPlayback,
            clickPlayButton: deps.clickPlayButton || clickPlayButton,
            acceptContentGate: deps.acceptContentGate || acceptContentGate,
            setSessionQuality: deps.setSessionQuality || setSessionQuality,
            setSessionMuted: deps.setSessionMuted || setSessionMuted,
            readVideoState: deps.readVideoState || readVideoState,
            loadTwitchCookies: deps.loadTwitchCookies || loadTwitchCookies,
            applyTwitchAuth: deps.applyTwitchAuth || applyTwitchCookies,
            now: deps.now || (() => Date.now()),
        };
        this.browsers = new Map();
        this.browserCreations = new Map();
        this.pendingBrowsers = 0;
        this.sessions = new Map();
        this.nextId = 1;
        this.proxyCursor = 0;
        this.viewerCount = null;
        this.viewerCountAt = null;
        this.logs = [];
        this.monitorTimer = null;
        this.checking = false;
        this.closed = false;
        this.cpuSnapshot = this._readCpu();
        this.limitWarned = false;
    }

    getSessionList() {
        return [...this.sessions.values()]
            .sort((a, b) => a.id - b.id)
            .map((session) => this.serializeSession(session));
    }

    serializeSession(session) {
        return {
            id: session.id,
            channel: session.channel,
            status: session.status,
            reason: session.reason || '',
            proxy: session.proxy || null,
            proxyLabel: session.proxy ? normalizeProxyUrl(session.proxy)?.display || session.proxy : session.proxySite || 'direct',
            proxySite: session.proxySite || null,
            pageUrl: session.pageUrl || null,
            playbackUrl: session.playbackUrl || null,
            browserKey: session.browserKey || '',
            quality: session.quality || session.desiredQuality || 'auto',
            desiredQuality: session.desiredQuality || 'auto',
            muted: Boolean(session.muted),
            audioOnly: Boolean(session.audioOnly),
            playClicked: Boolean(session.playClicked),
            submitted: Boolean(session.submitted),
            addedAt: session.addedAt || null,
            playSince: session.playSince || null,
            checkedAt: session.checkedAt || null,
            stalledChecks: session.stalledChecks || 0,
            checking: Boolean(session.checking),
            recovering: Boolean(session.recovering),
            recoveryAttempts: session.recoveryAttempts || 0,
            nextRecoveryAt: session.nextRecoveryAt || 0,
            video: session.video || null,
        };
    }

    _log(message, level = 'info') {
        const entry = { time: new Date().toISOString(), level, message: String(message) };
        this.logs.push(entry);
        if (this.logs.length > 200) this.logs.shift();
        this.emit('log', entry);
    }

    _emitUpdate(session) {
        this.emit('session:update', this.serializeSession(session));
    }

    _readCpu() {
        const cpus = os.cpus();
        let idle = 0;
        let total = 0;
        for (const cpu of cpus) {
            for (const value of Object.values(cpu.times)) total += value;
            idle += cpu.times.idle;
        }
        return { idle, total };
    }

    _cpuPercent() {
        const now = this._readCpu();
        const idleDelta = now.idle - this.cpuSnapshot.idle;
        const totalDelta = now.total - this.cpuSnapshot.total;
        this.cpuSnapshot = now;
        if (totalDelta <= 0) return 0;
        return Math.max(0, Math.min(100, Math.round((1 - idleDelta / totalDelta) * 100)));
    }

    estimateMemoryMB() {
        const limits = this.config.limits;
        const nodeRssMB = process.memoryUsage().rss / MB;
        return Math.round(nodeRssMB + (this.browsers.size + this.pendingBrowsers) * limits.browserMemoryMB + this.sessions.size * limits.sessionMemoryMB);
    }

    getResources() {
        const limits = this.config.limits;
        const viewer = this.estimateViewerCapacity();
        return {
            nodeRssMB: Math.round(process.memoryUsage().rss / MB),
            estimatedAppMB: this.estimateMemoryMB(),
            memoryLimitMB: limits.memoryLimitMB,
            systemTotalMB: Math.round(os.totalmem() / MB),
            systemFreeMB: Math.round(os.freemem() / MB),
            cpuPercent: this._cpuPercent(),
            sessions: this.sessions.size,
            maxSessions: limits.maxSessions,
            browsers: this.browsers.size,
            egressIps: viewer.egressIps,
            viewerCapacity: viewer.capacity,
            perSessionMemoryMB: limits.sessionMemoryMB,
            enforceMode: limits.enforceMode,
        };
    }

    getSnapshot() {
        return {
            channel: this.config.channel,
            viewerCount: this.viewerCount,
            viewerCountAt: this.viewerCountAt,
            checkedAt: new Date().toISOString(),
            sessions: this.getSessionList(),
            counts: summarizeSessions([...this.sessions.values()]),
            resources: this.getResources(),
            logs: this.logs.slice(-60),
            config: this.config,
            qualityChoices: QUALITY_CHOICES,
        };
    }

    _peekProxy() {
        const proxies = this.config.proxies.map((proxy) => normalizeProxyUrl(proxy)).filter(Boolean);
        if (!proxies.length) return null;
        return proxies[this.proxyCursor % proxies.length];
    }

    _proxyKey(proxy) {
        return proxy ? proxy.display : '';
    }

    // Every session gets its own Chrome instance. Twitch only counted the
    // visible tab when sessions shared one browser; separate processes (each
    // with a normal Chrome UA and audible playback) count independently.
    _sessionBrowserKey(proxy, id) {
        return `${this._proxyKey(proxy)}#session-${id}`;
    }

    // Twitch currently counts roughly three viewers per public IP address per
    // channel. Each distinct custom proxy (or the direct connection) is one
    // egress IP; web proxy sites only submit the URL and do not change playback IP.
    estimateViewerCapacity() {
        const ips = new Set();
        for (const session of this.sessions.values()) {
            if (!session.proxy) {
                ips.add('direct');
                continue;
            }
            const normalized = normalizeProxyUrl(session.proxy);
            ips.add(normalized ? normalized.display : session.proxy);
        }
        return { sessions: this.sessions.size, egressIps: ips.size, capacity: ips.size * 3 };
    }

    canAddSession() {
        const limits = this.config.limits;
        if (limits.maxSessions > 0 && this.sessions.size >= limits.maxSessions) {
            return { ok: false, reason: `Session limit reached (${limits.maxSessions})` };
        }
        const proxy = this._peekProxy();
        if (proxy && proxy.hasCredentials && !['http', 'https'].includes(proxy.scheme)) {
            return {
                ok: false,
                reason: `Authenticated ${proxy.scheme.toUpperCase()} proxies are not supported; use an HTTP proxy or an IP-whitelisted SOCKS proxy`,
            };
        }
        const estimatedMB = this.estimateMemoryMB() + limits.sessionMemoryMB + limits.browserMemoryMB;
        if (estimatedMB > limits.memoryLimitMB) {
            return {
                ok: false,
                reason: `Memory limit ${limits.memoryLimitMB} MB would be exceeded (estimated ${estimatedMB} MB)`,
            };
        }
        return { ok: true, proxy };
    }

    // All WebDriver commands on one Chrome session share its current window and
    // cannot run concurrently. Every browser gets a FIFO operation queue.
    _runBrowserTask(entry, fn) {
        if (!entry) return Promise.resolve().then(fn);
        const run = entry.opChain.then(() => fn(), () => fn());
        entry.opChain = run.catch(() => {});
        return run;
    }

    async _ensureBrowser(proxy, keyOverride) {
        const key = keyOverride || this._proxyKey(proxy);
        if (this.browsers.has(key)) return this.browsers.get(key);
        if (this.browserCreations.has(key)) return this.browserCreations.get(key);
        const creation = (async () => {
            const label = proxy ? `proxy ${proxy.display}` : 'direct connection';
            this._log(`Starting Chrome (${label})...`);
            const driver = await this.deps.setupDriver(this.config.useGPU, {
                proxy: proxy ? (proxy.hasCredentials ? proxy.authUrl : proxy.chromeArg) : null,
                optimizations: this.config.optimizations,
                limits: this.config.limits,
            });
            await driver.manage().setTimeouts({ pageLoad: 30000, script: 5000 });
            try {
                const authCookies = this.deps.loadTwitchCookies();
                if (authCookies.length) {
                    const auth = await this.deps.applyTwitchAuth(driver, authCookies);
                    if (auth.applied > 0) {
                        this._log(`Twitch login loaded (${auth.applied} cookie${auth.applied === 1 ? '' : 's'})`);
                    } else {
                        this._log(`Twitch login cookie was not applied: ${(auth.failures || []).join('; ') || 'no cookies accepted'}`, 'warn');
                    }
                }
            } catch (err) {
                this._log(`Twitch login cookie failed: ${err.message.split('\n')[0]}`, 'warn');
            }
            let bridge = null;
            try {
                bridge = await this.deps.attachBridge(driver, { blockUrls: buildBlockedUrls(this.config.optimizations) });
            } catch (err) {
                this._log(`Stream bridge unavailable: ${err.message.split('\n')[0]}`, 'warn');
            }
            const entry = { key, proxy, driver, bridge, sessions: new Set(), opChain: Promise.resolve() };
            this.browsers.set(key, entry);
            return entry;
        })();
        this.browserCreations.set(key, creation);
        try {
            return await creation;
        } finally {
            this.browserCreations.delete(key);
        }
    }

    async _closeBrowser(key) {
        const entry = this.browsers.get(key);
        if (!entry) return;
        this.browsers.delete(key);
        if (entry.bridge) {
            try { await entry.bridge.close(); } catch {}
        }
        try { await entry.driver.quit(); } catch {}
        this._log(`Closed Chrome (${entry.proxy ? entry.proxy.display : 'direct connection'})`);
        this.emit('resources', this.getResources());
    }

    _webProxySiteFor(id) {
        const sites = this.config.webProxySites;
        return sites[(Math.max(1, id) - 1) % sites.length];
    }

    async addSessions(count = 1, overrides = {}) {
        const result = { added: [], errors: [] };
        const total = Math.max(0, Math.floor(Number(count) || 0));
        const queue = [];
        for (let i = 0; i < total; i++) {
            if (this.closed) break;
            const admission = this.canAddSession();
            if (!admission.ok) {
                this._log(`Cannot add session: ${admission.reason}`, 'warn');
                result.errors.push(admission.reason);
                break;
            }
            const id = this.nextId++;
            const proxy = admission.proxy;
            if (proxy) this.proxyCursor++;
            const channel = overrides.channel || this.config.channel;
            const desiredQuality = overrides.quality || (this.config.audioOnly ? '160p' : this.config.quality || 'auto');
            const muted = overrides.muted !== undefined ? Boolean(overrides.muted) : (this.config.audioOnly || this.config.muted);
            const session = {
                id,
                channel,
                proxy: proxy ? proxy.raw : null,
                proxySite: this._webProxySiteFor(id),
                browserKey: this._sessionBrowserKey(proxy, id),
                handle: null,
                submitted: false,
                playClicked: false,
                status: 'opening',
                reason: 'Opening proxy and channel...',
                pageUrl: null,
                playbackUrl: `https://www.twitch.tv/${channel}`,
                desiredQuality,
                quality: 'auto',
                muted,
                audioOnly: Boolean(overrides.audioOnly !== undefined ? overrides.audioOnly : this.config.audioOnly),
                addedAt: this.deps.now(),
                playSince: null,
                checkedAt: null,
                stalledChecks: 0,
                checking: false,
                recovering: false,
                recoveryAttempts: 0,
                nextRecoveryAt: 0,
                video: null,
            };
            this.sessions.set(id, session);
            this.emit('session:add', this.serializeSession(session));
            this._log(`Opening session ${id}${proxy ? ` via ${proxy.display}` : ''}...`);
            // Reserve this session's Chrome in the memory estimate immediately;
            // the worker releases the reservation once Chrome exists.
            this.pendingBrowsers++;
            queue.push({ session, proxy });
        }
        if (queue.length) {
            const viewer = this.estimateViewerCapacity();
            if (viewer.sessions > viewer.capacity) {
                this._log(
                    `Viewer count note: ${viewer.sessions} session(s) share ${viewer.egressIps} egress IP(s); Twitch typically counts about 3 viewers per public IP (est. max ${viewer.capacity}). Add distinct HTTP/SOCKS proxies in Settings → Proxies for more counted viewers.`,
                    'warn',
                );
            }
            let next = 0;
            const concurrency = Math.max(1, Math.min(queue.length, Math.round(Number(this.config.limits.openConcurrency) || 1)));
            const worker = async () => {
                while (next < queue.length) {
                    const item = queue[next++];
                    await this._openQueuedSession(item.session, item.proxy, overrides, result);
                }
            };
            await Promise.all(Array.from({ length: concurrency }, () => worker()));
        }
        result.added.sort((a, b) => a.id - b.id);
        this.emit('summary', { streamer: this.config.channel, counts: summarizeSessions([...this.sessions.values()]) });
        return result;
    }

    async _openQueuedSession(session, proxy, overrides, result) {
        const id = session.id;
        let pending = true;
        const releasePending = () => {
            if (!pending) return;
            pending = false;
            this.pendingBrowsers = Math.max(0, this.pendingBrowsers - 1);
        };
        try {
            const entry = await this._ensureBrowser(proxy, session.browserKey);
            releasePending();
            entry.sessions.add(id);
            await this._runBrowserTask(entry, async () => {
                try {
                    const opened = await this.deps.openSession(entry.driver, {
                        id,
                        proxySite: session.proxySite,
                        channel: session.channel,
                        playbackUrl: overrides.playbackUrl || session.playbackUrl,
                        reuseInitialTab: true,
                    });
                    Object.assign(session, opened);
                    session.channel = session.channel || overrides.channel || this.config.channel;
                    session.proxySite = this._webProxySiteFor(id);
                    session.browserKey = entry.key;
                    session.proxy = proxy ? proxy.raw : null;
                    session.playbackUrl = overrides.playbackUrl || opened.playbackUrl || session.playbackUrl;
                    session.quality = 'auto';
                    if (session.status === 'playing') {
                        session.playSince = this.deps.now();
                        await this._applySessionControls(session, entry);
                    }
                    result.added.push(session);
                    this._log(`Session ${id} ${session.status.toUpperCase()}: ${session.reason}`);
                } catch (err) {
                    session.status = 'failed';
                    session.reason = err.message.split('\n')[0];
                    result.errors.push(session.reason);
                    this._log(`Session ${id} FAILED: ${session.reason}`, 'error');
                }
                session.checking = false;
                await this._sampleVideoUnlocked(session, entry);
            });
        } catch (err) {
            releasePending();
            session.status = 'failed';
            session.reason = err.message.split('\n')[0];
            result.errors.push(session.reason);
            this._log(`Session ${id} FAILED: ${session.reason}`, 'error');
        } finally {
            releasePending();
        }
        this._emitUpdate(session);
        this.emit('resources', this.getResources());
    }

    async _applySessionControls(session, browser) {
        if (!browser) return;
        const driver = browser.driver;
        try {
            await driver.switchTo().window(session.handle);
        } catch {
            return;
        }
        if (session.muted) {
            const muteResult = await this.deps.setSessionMuted(driver, true);
            session.muted = Boolean(muteResult.muted);
            if (!muteResult.ok) this._log(`Session ${session.id}: could not mute (${muteResult.reason || 'unknown'})`, 'warn');
        } else {
            // Twitch does not count muted viewers. When the user asked for
            // sound, explicitly unmute after autoplay in case the player
            // started muted on its own.
            try {
                const unmuteResult = await this.deps.setSessionMuted(driver, false);
                if (unmuteResult && unmuteResult.ok) session.muted = false;
            } catch {}
        }
        const targetQuality = session.audioOnly ? '160p' : normalizeQuality(session.desiredQuality);
        if (targetQuality && targetQuality !== 'auto') {
            const qualityResult = await this.deps.setSessionQuality(driver, session.channel, targetQuality);
            if (qualityResult.ok) {
                session.quality = qualityResult.quality;
                this._log(`Session ${session.id}: quality set to ${qualityResult.label || qualityResult.quality}`);
            } else {
                session.quality = 'auto';
                session.desiredQuality = 'auto';
                this._log(`Session ${session.id}: quality "${targetQuality}" skipped (${qualityResult.reason || 'unavailable'}); keeping Auto`, 'warn');
            }
        } else {
            session.quality = 'auto';
        }
        session.controlsApplied = true;
    }

    async _sampleVideoUnlocked(session, browser) {
        if (!browser || !session.handle) return;
        try {
            await browser.driver.switchTo().window(session.handle);
            const video = await this.deps.readVideoState(browser.driver);
            if (video) session.video = video;
        } catch {
            // Tab may be closed or busy; the next monitoring pass reports it.
        }
    }

    async _sampleVideo(session, browser) {
        if (!browser || !session.handle) return;
        return this._runBrowserTask(browser, () => this._sampleVideoUnlocked(session, browser));
    }

    startMonitoring() {
        if (this.monitorTimer) clearInterval(this.monitorTimer);
        const interval = Math.max(5000, this.config.monitorIntervalMs || 30000);
        this.monitorTimer = setInterval(() => {
            this.refreshAll().catch((err) => this._log(`Monitoring error: ${err.message.split('\n')[0]}`, 'error'));
        }, interval);
        this.monitorTimer.unref?.();
    }

    stopMonitoring() {
        if (this.monitorTimer) {
            clearInterval(this.monitorTimer);
            this.monitorTimer = null;
        }
    }

    async refreshAll() {
        if (this.checking || this.closed) return;
        this.checking = true;
        try {
            for (const session of [...this.sessions.values()]) {
                if (this.closed || !this.sessions.has(session.id)) continue;
                let entry = this.browsers.get(session.browserKey);
                if (!entry) {
                    const now = this.deps.now();
                    if (now < (session.nextRecoveryAt || 0)) {
                        session.status = 'failed';
                        session.reason = 'Browser for this session is unavailable';
                        this._emitUpdate(session);
                        continue;
                    }
                    try {
                        entry = await this._ensureBrowser(normalizeProxyUrl(session.proxy), session.browserKey);
                        entry.sessions.add(session.id);
                    } catch (err) {
                        const attempt = (session.recoveryAttempts || 0) + 1;
                        session.recoveryAttempts = attempt;
                        session.nextRecoveryAt = now + Math.min(300000, 20000 * Math.pow(2, Math.min(4, attempt - 1)));
                        session.status = 'failed';
                        session.reason = `Browser unavailable: ${err.message.split('\n')[0]}`;
                        this._emitUpdate(session);
                        continue;
                    }
                }
                const previous = `${session.status}:${session.reason}`;
                session.checking = true;
                this._emitUpdate(session);
                await this._runBrowserTask(entry, async () => {
                    if (this.closed || !this.sessions.has(session.id)) return;
                    try {
                        await this.deps.refreshSession(entry.driver, session, session.channel);
                        if (session.status === 'playing') {
                            if (!session.playSince) session.playSince = this.deps.now();
                            session.recoveryAttempts = 0;
                            session.nextRecoveryAt = 0;
                            if (!session.controlsApplied) {
                                await this._applySessionControls(session, entry);
                            }
                        } else {
                            session.playSince = null;
                        }
                    } catch (err) {
                        session.status = 'failed';
                        session.reason = `checking playback: ${err.message.split('\n')[0]}`;
                    }
                    if (session.status === 'failed') {
                        await this._autoRecoverFailed(session, entry);
                    }
                    session.checking = false;
                    await this._sampleVideoUnlocked(session, entry);
                    if (session.status === 'playing' && !session.muted && session.video && session.video.muted) {
                        try {
                            const unmute = await this.deps.setSessionMuted(entry.driver, false);
                            if (unmute && unmute.ok) await this._sampleVideoUnlocked(session, entry);
                        } catch {}
                    }
                });
                if (previous !== `${session.status}:${session.reason}`) {
                    this._log(`Session ${session.id} ${session.status.toUpperCase()}: ${session.reason}`);
                }
                this._emitUpdate(session);
            }
            await this._enforceLimits();
            const resources = this.getResources();
            this.emit('resources', resources);
            this.emit('summary', {
                streamer: this.config.channel,
                counts: summarizeSessions([...this.sessions.values()]),
                viewerCount: this.viewerCount,
            });
        } finally {
            this.checking = false;
        }
    }

    // Failing sessions are restored automatically. A session that still has a
    // usable tab is reloaded on its playback URL and re-verified; a session
    // whose tab/opening failed is reopened in a fresh tab (rotating web proxy
    // site). Retries back off up to five minutes so a permanent failure does
    // not spin, and the backoff resets as soon as playback recovers.
    _isDeadBrowserError(err) {
        const text = String(err && err.message ? err.message : err || '');
        return /invalid session id|session deleted|chrome not reachable|disconnected|not connected to devtools|no such window|target window already closed|browser has closed/i.test(text);
    }

    async _autoRecoverFailed(session, entry) {
        if (this.closed || session.recovering) return false;
        if (!session.channel) return false;
        const now = this.deps.now();
        if (now < (session.nextRecoveryAt || 0)) return false;
        session.recovering = true;
        const attempt = (session.recoveryAttempts || 0) + 1;
        session.recoveryAttempts = attempt;
        session.reason = `Auto-restoring (attempt ${attempt})...`;
        this._emitUpdate(session);
        this._log(`Auto-restoring session ${session.id} (attempt ${attempt})...`, 'warn');
        let recovered = false;
        try {
            const channel = session.channel;
            const playbackUrl = session.playbackUrl || `https://www.twitch.tv/${channel}`;
            // 1. Reload the existing tab when it is still alive.
            if (session.submitted && session.handle) {
                try {
                    await entry.driver.switchTo().window(session.handle);
                    await entry.driver.get(playbackUrl);
                    await this.deps.acceptContentGate(entry.driver).catch(() => false);
                    session.playClicked = false;
                    session.stalledChecks = 0;
                    await this.deps.startAndVerify(entry.driver, session, channel, this.deps.checkPlayback, this.deps.clickPlayButton, { timeoutMs: 15000, pollMs: 750 });
                    recovered = session.status === 'playing';
                } catch {
                    recovered = false;
                }
            }
            // 2. Reopen a fresh tab when the old tab is gone/dead or reload failed.
            if (!recovered) {
                if (session.handle) {
                    try {
                        await entry.driver.switchTo().window(session.handle);
                        await entry.driver.close();
                    } catch {}
                }
                const retryProxySite = this._webProxySiteFor(session.id + attempt * 3);
                const fresh = await this.deps.openSession(entry.driver, {
                    id: session.id,
                    proxySite: retryProxySite,
                    channel,
                    playbackUrl,
                    reuseInitialTab: true,
                });
                const preservedQuality = session.desiredQuality || 'auto';
                const preservedMuted = Boolean(session.muted);
                const preservedAudioOnly = Boolean(session.audioOnly);
                Object.assign(session, fresh);
                session.channel = channel;
                session.proxySite = retryProxySite;
                session.proxy = entry.proxy ? entry.proxy.raw : null;
                session.browserKey = entry.key;
                session.playbackUrl = fresh.playbackUrl || playbackUrl;
                session.desiredQuality = preservedQuality;
                session.muted = preservedMuted;
                session.audioOnly = preservedAudioOnly;
                session.quality = 'auto';
                if (!entry.sessions.has(session.id)) entry.sessions.add(session.id);
                recovered = session.status === 'playing';
            }
            if (recovered) {
                session.playSince = this.deps.now();
                session.stalledChecks = 0;
                session.recoveryAttempts = 0;
                session.nextRecoveryAt = 0;
                if (session.audioOnly || session.muted || (session.desiredQuality && session.desiredQuality !== 'auto')) {
                    await this._applySessionControls(session, entry).catch(() => {});
                }
                this._log(`Session ${session.id} auto-restored (PLAYING)`);
            } else {
                const delay = Math.min(300000, 20000 * Math.pow(2, Math.min(4, attempt - 1)));
                session.nextRecoveryAt = this.deps.now() + delay;
                if (session.status !== 'failed') {
                    session.status = 'failed';
                    session.reason = session.reason || 'Playback unavailable';
                }
                this._log(`Auto-restore failed for session ${session.id}; retrying in ${Math.round(delay / 1000)}s`, 'warn');
            }
        } catch (err) {
            const delay = Math.min(300000, 20000 * Math.pow(2, Math.min(4, attempt - 1)));
            session.nextRecoveryAt = this.deps.now() + delay;
            session.status = 'failed';
            session.reason = `Auto-restore failed: ${err.message.split('\n')[0]}`;
            this._log(`Auto-restore failed for session ${session.id}: ${err.message.split('\n')[0]}`, 'error');
            if (entry && this._isDeadBrowserError(err)) {
                // A crashed/closed Chrome cannot be reused. Drop it so the next
                // retry creates a fresh browser instead of failing forever.
                session.handle = null;
                session.submitted = false;
                session.playClicked = false;
                await this._closeBrowser(entry.key).catch(() => {});
                this._log(`Closed dead Chrome for session ${session.id}; a fresh browser will be created on retry`, 'warn');
            }
        } finally {
            session.recovering = false;
            session.checking = false;
            await this._sampleVideoUnlocked(session, entry);
            this._emitUpdate(session);
        }
        return recovered;
    }

    async _enforceLimits() {
        const resources = this.getResources();
        if (resources.estimatedAppMB <= resources.memoryLimitMB) {
            this.limitWarned = false;
            return;
        }
        if (!this.limitWarned) {
            this.limitWarned = true;
            this._log(`Memory estimate ${resources.estimatedAppMB} MB exceeds limit ${resources.memoryLimitMB} MB; new sessions are blocked`, 'warn');
        }
        if (this.config.limits.enforceMode === 'stop-oldest' && this.sessions.size > 0) {
            const oldest = [...this.sessions.values()].sort((a, b) => (a.addedAt || 0) - (b.addedAt || 0))[0];
            if (oldest) {
                this._log(`Memory limit mode stop-oldest: removing session ${oldest.id}`, 'warn');
                await this.removeSession(oldest.id);
            }
        }
    }

    async removeSession(id) {
        const session = this.sessions.get(id);
        if (!session) return false;
        const entry = this.browsers.get(session.browserKey);
        this.sessions.delete(id);
        if (entry) {
            entry.sessions.delete(id);
            await this._runBrowserTask(entry, async () => {
                if (session.handle) {
                    try {
                        await entry.driver.switchTo().window(session.handle);
                        await entry.driver.close();
                        // Leave the browser on another tab if any remain open.
                        const handles = await entry.driver.getAllWindowHandles();
                        if (handles.length) await entry.driver.switchTo().window(handles[0]);
                    } catch {
                        // Tab may already be closed; removing it from state is still correct.
                    }
                }
                if (entry.sessions.size === 0) {
                    await this._closeBrowser(entry.key);
                }
            });
        }
        this.emit('session:remove', { id });
        this._log(`Removed session ${id}`);
        this.emit('resources', this.getResources());
        return true;
    }

    async removeAllSessions() {
        for (const id of [...this.sessions.keys()]) {
            await this.removeSession(id);
        }
    }

    async _withSessionBrowser(id, fn) {
        const session = this.sessions.get(id);
        if (!session) return { ok: false, reason: `Session ${id} not found` };
        const entry = this.browsers.get(session.browserKey);
        if (!entry) return { ok: false, reason: `Browser for session ${id} is unavailable` };
        return this._runBrowserTask(entry, async () => {
            await entry.driver.switchTo().window(session.handle);
            return fn(session, entry);
        });
    }

    async updateSessionQuality(id, quality) {
        const result = await this._withSessionBrowser(id, async (session, entry) => {
            const desired = quality;
            const response = await this.deps.setSessionQuality(entry.driver, session.channel, desired);
            if (response.ok) {
                session.desiredQuality = response.quality;
                session.quality = response.quality;
                session.audioOnly = false;
            }
            return response;
        }).catch((err) => ({ ok: false, reason: err.message.split('\n')[0] }));
        if (result.ok) {
            const session = this.sessions.get(id);
            this._log(`Session ${id}: quality changed to ${result.label || result.quality}`);
            this.emit('session:update', this.serializeSession(session));
        } else {
            this._log(`Session ${id}: quality change failed (${result.reason || 'unavailable'})`, 'warn');
        }
        return result;
    }

    async updateSessionMuted(id, muted) {
        const result = await this._withSessionBrowser(id, async (session, entry) => {
            const response = await this.deps.setSessionMuted(entry.driver, muted);
            if (response.ok) {
                session.muted = Boolean(response.muted);
                if (muted) session.audioOnly = session.audioOnly && response.muted;
                else session.audioOnly = false;
            }
            return response;
        }).catch((err) => ({ ok: false, reason: err.message.split('\n')[0] }));
        if (result.ok) {
            const session = this.sessions.get(id);
            this._log(`Session ${id}: ${result.muted ? 'muted' : 'unmuted'}`);
            this.emit('session:update', this.serializeSession(session));
        } else {
            this._log(`Session ${id}: mute change failed (${result.reason || 'unknown'})`, 'warn');
        }
        return result;
    }

    async updateSessionAudioOnly(id, enabled) {
        const session = this.sessions.get(id);
        if (!session) return { ok: false, reason: `Session ${id} not found` };
        const entry = this.browsers.get(session.browserKey);
        if (!entry) return { ok: false, reason: `Browser for session ${id} is unavailable` };
        try {
            await entry.driver.switchTo().window(session.handle);
            if (enabled) {
                session.preAudioQuality = session.desiredQuality || 'auto';
                session.preAudioMuted = Boolean(session.muted);
                const quality = await this.deps.setSessionQuality(entry.driver, session.channel, '160p');
                const mute = await this.deps.setSessionMuted(entry.driver, true);
                if (!mute.ok) return { ok: false, reason: mute.reason || 'Could not mute session' };
                // Even if 160p is unavailable, muted playback at Auto still counts.
                session.desiredQuality = quality.ok ? '160p' : 'auto';
                session.quality = quality.ok ? quality.quality : 'auto';
                session.muted = true;
                session.audioOnly = true;
                this._log(`Session ${id}: audio-only mode enabled (${quality.ok ? '160p' : 'Auto'} + muted, playback stays video-backed so Twitch keeps counting)`);
            } else {
                const restoreQuality = session.preAudioQuality || 'auto';
                const restoreMuted = Boolean(session.preAudioMuted);
                const quality = restoreQuality === 'auto'
                    ? await this.deps.setSessionQuality(entry.driver, session.channel, 'auto')
                    : await this.deps.setSessionQuality(entry.driver, session.channel, restoreQuality);
                const mute = await this.deps.setSessionMuted(entry.driver, restoreMuted);
                session.desiredQuality = quality.ok ? quality.quality : 'auto';
                session.quality = quality.ok ? quality.quality : 'auto';
                session.muted = Boolean(mute.muted);
                session.audioOnly = false;
                this._log(`Session ${id}: audio-only mode disabled (quality ${session.quality}, ${session.muted ? 'muted' : 'unmuted'})`);
            }
            await this._sampleVideo(session, entry);
            this.emit('session:update', this.serializeSession(session));
            return { ok: true, audioOnly: session.audioOnly, quality: session.quality, muted: session.muted };
        } catch (err) {
            return { ok: false, reason: err.message.split('\n')[0] };
        }
    }

    async reloadSession(id) {
        const session = this.sessions.get(id);
        if (!session) return { ok: false, reason: `Session ${id} not found` };
        const entry = this.browsers.get(session.browserKey);
        if (!entry) return { ok: false, reason: `Browser for session ${id} is unavailable` };
        return this._runBrowserTask(entry, async () => {
            if (!this.sessions.has(id)) return { ok: false, reason: `Session ${id} not found` };
            try {
                await entry.driver.switchTo().window(session.handle);
                const url = session.playbackUrl || `https://www.twitch.tv/${session.channel}`;
                await entry.driver.get(url);
                await this.deps.acceptContentGate(entry.driver).catch(() => false);
                session.playClicked = false;
                session.stalledChecks = 0;
                await this.deps.startAndVerify(entry.driver, session, session.channel, this.deps.checkPlayback, this.deps.clickPlayButton, { timeoutMs: 15000, pollMs: 750 });
                if (session.status === 'playing') session.playSince = this.deps.now();
                else session.playSince = null;
                await this._sampleVideoUnlocked(session, entry);
                this._emitUpdate(session);
                this._log(`Session ${id} reloaded: ${session.status.toUpperCase()} - ${session.reason}`);
                return { ok: session.status === 'playing', status: session.status, reason: session.reason };
            } catch (err) {
                session.status = 'failed';
                session.reason = `reloading: ${err.message.split('\n')[0]}`;
                session.playSince = null;
                this._emitUpdate(session);
                this._log(`Session ${id} reload failed: ${session.reason}`, 'error');
                return { ok: false, reason: session.reason };
            }
        });
    }

    async updateSessionProxy(id, proxyRaw) {
        const session = this.sessions.get(id);
        if (!session) return { ok: false, reason: `Session ${id} not found` };
        const targetProxy = proxyRaw ? normalizeProxyUrl(proxyRaw) : null;
        if (proxyRaw && !targetProxy) return { ok: false, reason: `Invalid proxy "${proxyRaw}" (use http://host:port or socks5://host:port)` };
        if (targetProxy && targetProxy.hasCredentials && !['http', 'https'].includes(targetProxy.scheme)) {
            return {
                ok: false,
                reason: `Authenticated ${targetProxy.scheme.toUpperCase()} proxies are not supported; use an HTTP proxy or an IP-whitelisted SOCKS proxy`,
            };
        }
        const newKey = this._sessionBrowserKey(targetProxy, id);
        if (newKey === session.browserKey) return { ok: true, proxy: session.proxy, unchanged: true };
        const oldEntry = this.browsers.get(session.browserKey);
        if (!oldEntry) return { ok: false, reason: `Browser for session ${id} is unavailable` };
        // Check the new browser/session memory before tearing down the old tab.
        const needsNewBrowser = !this.browsers.has(newKey);
        const limits = this.config.limits;
        const projected = this.estimateMemoryMB() + (needsNewBrowser ? limits.browserMemoryMB : 0) - (oldEntry.sessions.size === 1 ? limits.browserMemoryMB : 0);
        if (projected > limits.memoryLimitMB) {
            return { ok: false, reason: `Memory limit ${limits.memoryLimitMB} MB would be exceeded (estimated ${projected} MB)` };
        }
        const previous = {
            proxy: session.proxy,
            proxySite: session.proxySite,
            browserKey: session.browserKey,
            handle: session.handle,
        };
        try {
            await this._runBrowserTask(oldEntry, async () => {
                if (session.handle) {
                    try {
                        await oldEntry.driver.switchTo().window(session.handle);
                        await oldEntry.driver.close();
                    } catch {}
                    const handles = await oldEntry.driver.getAllWindowHandles().catch(() => []);
                    if (handles.length) await oldEntry.driver.switchTo().window(handles[0]).catch(() => {});
                }
                oldEntry.sessions.delete(id);
                if (oldEntry.sessions.size === 0) await this._closeBrowser(oldEntry.key);
            });
            const newEntry = await this._ensureBrowser(targetProxy, newKey);
            newEntry.sessions.add(id);
            return await this._runBrowserTask(newEntry, async () => {
                Object.assign(session, {
                    proxy: targetProxy ? targetProxy.raw : null,
                    browserKey: newEntry.key,
                    proxySite: this._webProxySiteFor(id),
                    handle: null,
                    submitted: false,
                    status: 'opening',
                    reason: 'Reopening on new proxy...',
                    checking: false,
                    stalledChecks: 0,
                    video: null,
                    addedAt: this.deps.now(),
                    playSince: null,
                });
                this._emitUpdate(session);
                try {
                    const opened = await this.deps.openSession(newEntry.driver, {
                        id,
                        proxySite: session.proxySite,
                        channel: session.channel,
                        playbackUrl: session.playbackUrl,
                        reuseInitialTab: true,
                    });
                    Object.assign(session, opened);
                    session.proxy = targetProxy ? targetProxy.raw : null;
                    session.browserKey = newEntry.key;
                    session.playbackUrl = opened.playbackUrl || session.playbackUrl;
                    session.quality = 'auto';
                    if (session.status === 'playing') {
                        session.playSince = this.deps.now();
                        await this._applySessionControls(session, newEntry);
                    }
                    await this._sampleVideoUnlocked(session, newEntry);
                    this._emitUpdate(session);
                    this._log(`Session ${id} moved to ${targetProxy ? targetProxy.display : 'direct connection'}: ${session.status.toUpperCase()}`);
                    return { ok: true, proxy: session.proxy, status: session.status };
                } catch (err) {
                    // Best effort: keep the session record and mark it failed on the new proxy.
                    session.status = 'failed';
                    session.reason = `proxy switch failed: ${err.message.split('\n')[0]}`;
                    this._emitUpdate(session);
                    this._log(`Session ${id} proxy switch failed: ${session.reason}`, 'error');
                    return { ok: false, reason: session.reason, previous };
                }
            });
        } catch (err) {
            session.status = 'failed';
            session.reason = `proxy switch failed: ${err.message.split('\n')[0]}`;
            this._emitUpdate(session);
            this._log(`Session ${id} proxy switch failed: ${session.reason}`, 'error');
            return { ok: false, reason: session.reason, previous };
        }
    }

    async setChannel(channel) {
        const value = String(channel || '').trim().replace(/^https?:\/\/(www\.)?twitch\.tv\//i, '').replace(/^\/+|\/+$/g, '');
        if (!value) return false;
        const changed = value !== this.config.channel;
        this.config.channel = value;
        if (changed) this.resetViewerCount();
        this._log(`Channel set to ${value}`);
        this.emit('config', this.config);
        this.emit('summary', { streamer: value, counts: summarizeSessions([...this.sessions.values()]), viewerCount: this.viewerCount });
        return true;
    }

    resetViewerCount() {
        const hadCount = this.viewerCount !== null || this.viewerCountAt !== null;
        if (!hadCount) return;
        this.viewerCount = null;
        this.viewerCountAt = null;
        this.emit('viewer:count', { viewers: null, time: null });
    }

    setViewerCount(count) {
        if (!Number.isFinite(count)) return;
        this.viewerCount = count;
        this.viewerCountAt = new Date().toISOString();
        this.emit('viewer:count', { viewers: count, time: this.viewerCountAt });
    }

    updateConfig(patch) {
        const previousChannel = this.config.channel;
        const previousProxies = JSON.stringify(this.config.proxies);
        this.config = normalizeConfig(mergeConfig(this.config, patch));
        if (this.config.channel !== previousChannel) this.resetViewerCount();
        if (JSON.stringify(this.config.proxies) !== previousProxies) this.proxyCursor = 0;
        this._log('Configuration updated');
        this.emit('config', this.config);
        this.emit('resources', this.getResources());
        if (this.monitorTimer) this.startMonitoring();
        return this.config;
    }

    async close() {
        if (this.closed) return;
        this.closed = true;
        this.stopMonitoring();
        for (const session of this.sessions.values()) session.status = 'closed';
        this.sessions.clear();
        const entries = [...this.browsers.values()];
        this.browsers.clear();
        await Promise.all(entries.map(async (entry) => {
            if (entry.bridge) {
                try { await entry.bridge.close(); } catch {}
            }
            let timer = null;
            try {
                await Promise.race([
                    Promise.resolve().then(() => entry.driver.quit()).catch(() => {}),
                    new Promise((resolve) => { timer = setTimeout(resolve, 5000); }),
                ]);
            } finally {
                if (timer) clearTimeout(timer);
            }
        }));
        this.emit('closed');
    }
}

module.exports = { SessionManager, QUALITY_CHOICES };
