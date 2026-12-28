const http = require('node:http');
const WebSocket = require('ws');

// Twitch now serves live playback through Amazon IVS-style endpoints:
//   usher.ttvnw.net/api/v2/channel/hls/<channel>.m3u8   (master playlist)
//   <edge>.playlist.ttvnw.net/v1/playlist/<token>        (media playlists)
//   <edge>.hls.live-video.net/v1/segment/<token>         (video segments)
//   <hash>.cloudfront.hls.ttvnw.net/v1/segment/<token>   (video segments)
// Free web-proxy sites rewrite these requests to their own domain with a
// base64 `__cpo=<origin>` hint. They can serve the HTML shell and GraphQL,
// but their handling of the new media hosts aborts segments, so the player
// buffers a few seconds and stalls. Real Twitch viewers stream segments
// directly, so those hosts are restored to their real origins here.
//
// GraphQL (playback token), Usher (viewer playback session) and Spade
// (viewer telemetry) are deliberately kept on the web proxy so the session
// still uses the proxy's network path for viewer identification.
const PROXIED_HOSTS = new Set(['gql.twitch.tv', 'usher.ttvnw.net', 'spade.twitch.tv']);

function decodeCpo(value) {
    let base64 = String(value).replace(/-/g, '+').replace(/_/g, '/');
    while (base64.length % 4) base64 += '=';
    return Buffer.from(base64, 'base64').toString('utf8');
}

function rewriteProxyUrl(rawUrl) {
    try {
        const url = new URL(rawUrl);
        const cpo = url.searchParams.get('__cpo');
        if (!cpo) return null;
        const origin = decodeCpo(cpo).replace(/\/+$/, '');
        if (!/^https?:\/\//i.test(origin)) return null;
        const host = new URL(origin).hostname.toLowerCase();
        if (PROXIED_HOSTS.has(host)) return null;
        url.searchParams.delete('__cpo');
        return origin + url.pathname + url.search + url.hash;
    } catch {
        return null;
    }
}

function shouldRewriteRequest(rawUrl, resourceType) {
    // Keep top-level page loads on the proxy origin so each session keeps its
    // own proxy-hosted page and cookie/storage identity.
    if (resourceType === 'Document') return null;
    return rewriteProxyUrl(rawUrl);
}

// Optional RAM/bandwidth trimming. These patterns deliberately exclude video
// segments (.mp4/.ts/.m3u8), player scripts, and Twitch API calls so playback
// and viewer counting are unaffected.
function buildBlockedUrls(optimizations = {}) {
    const urls = [];
    if (optimizations.blockImages) {
        urls.push('*.png', '*.jpg', '*.jpeg', '*.gif', '*.webp', '*.avif', '*.bmp');
    }
    if (optimizations.blockFonts) {
        urls.push('*.woff', '*.woff2', '*.ttf', '*.otf', '*.eot');
    }
    if (optimizations.disableChat) {
        urls.push('*irc-ws.chat.twitch.tv*');
    }
    if (optimizations.blockAds) {
        // Ad/tracker hosts only. Never block gql/usher/spade/player.stats or
        // video segment hosts: Twitch needs those to count the viewer.
        urls.push(
            '*doubleclick.net*',
            '*googlesyndication.com*',
            '*amazon-adsystem.com*',
            '*scorecardresearch.com*',
            '*imrworldwide.com*',
            '*twitchads.com*',
            '*ads.twitch.tv*',
            '*imasdk.googleapis.com*',
            '*googletagservices.com*',
            '*adnxs.com*',
            '*adsrvr.org*',
        );
    }
    return urls;
}

function debuggerJson(hostPort, path) {
    const [host, port] = hostPort.split(':');
    return new Promise((resolve, reject) => {
        const request = http.get({ host: host === 'localhost' ? '127.0.0.1' : host, port: Number(port), path }, (response) => {
            let body = '';
            response.on('data', (chunk) => { body += chunk; });
            response.on('end', () => {
                try { resolve(JSON.parse(body)); } catch (err) { reject(err); }
            });
        });
        request.on('error', reject);
    });
}

class StreamBridge {
    constructor(driver, options = {}) {
        this.driver = driver;
        this.blockUrls = Array.isArray(options.blockUrls) ? options.blockUrls : [];
        this.ws = null;
        this.nextId = 0;
        this.pending = new Map();
        this.sessions = new Map();
        this.attachedTargets = new Set();
        this.stats = { rewritten: 0, proxied: 0, errors: 0 };
    }

    async start() {
        const capabilities = await this.driver.getCapabilities();
        const options = capabilities.get('goog:chromeOptions') || {};
        const debuggerAddress = options.debuggerAddress;
        if (!debuggerAddress) throw new Error('Chrome debugger address is unavailable');
        const version = await debuggerJson(debuggerAddress, '/json/version');
        const wsUrl = version.webSocketDebuggerUrl;
        if (!wsUrl) throw new Error('Chrome browser WebSocket endpoint is unavailable');

        this.ws = new WebSocket(wsUrl.replace('localhost', '127.0.0.1'));
        await new Promise((resolve, reject) => {
            this.ws.once('open', resolve);
            this.ws.once('error', reject);
        });
        this.ws.on('message', (raw) => this._onMessage(raw));
        this.ws.on('close', () => { this.sessions.clear(); });
        this.ws.on('error', () => {});

        await this.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
        // Auto-attach covers targets created after this point. Attach to page
        // targets that already exist (the blank startup tab).
        await new Promise((resolve) => setTimeout(resolve, 100));
        const targets = await this.send('Target.getTargets');
        for (const target of targets.result?.targetInfos || []) {
            if (target.type === 'browser' || this.attachedTargets.has(target.targetId)) continue;
            const attached = await this.send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
            if (attached.result?.sessionId) {
                this.attachedTargets.add(target.targetId);
                this.sessions.set(attached.result.sessionId, target.type);
                await this._enableSession(attached.result.sessionId, target.type);
            }
        }
        return this;
    }

    send(method, params = {}, sessionId) {
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
            return Promise.reject(new Error('Stream bridge is not connected'));
        }
        const id = ++this.nextId;
        this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(new Error(`CDP ${method} timed out`));
            }, 10000);
            this.pending.set(id, {
                resolve: (message) => { clearTimeout(timer); resolve(message); },
                reject,
            });
        });
    }

    async _enableSession(sessionId, type) {
        const response = await this.send('Fetch.enable', {
            patterns: [{ urlPattern: '*__cpo*', requestStage: 'Request' }],
        }, sessionId);
        if (response?.error) throw new Error(response.error.message || 'Could not enable stream interception');
        if (this.blockUrls.length) {
            await this.send('Network.enable', {}, sessionId);
            await this.send('Network.setBlockedURLs', { urls: this.blockUrls }, sessionId);
        }
    }

    _onMessage(raw) {
        let message;
        try { message = JSON.parse(raw.toString()); } catch { return; }
        if (message.id && this.pending.has(message.id)) {
            const entry = this.pending.get(message.id);
            this.pending.delete(message.id);
            entry.resolve(message);
            return;
        }
        if (message.method === 'Target.attachedToTarget') {
            const { sessionId, targetInfo, waitingForDebugger } = message.params;
            this.attachedTargets.add(targetInfo.targetId);
            this.sessions.set(sessionId, targetInfo.type);
            this._enableSession(sessionId, targetInfo.type)
                .catch(() => {})
                .finally(() => {
                    if (waitingForDebugger) {
                        this.send('Runtime.runIfWaitingForDebugger', {}, sessionId).catch(() => {});
                    }
                });
        } else if (message.method === 'Target.detachedFromTarget') {
            this.sessions.delete(message.params.sessionId);
        } else if (message.method === 'Fetch.requestPaused') {
            const { requestId, request, resourceType } = message.params;
            const rewritten = shouldRewriteRequest(request.url, resourceType);
            const params = { requestId };
            if (rewritten) {
                params.url = rewritten;
                this.stats.rewritten++;
            } else {
                this.stats.proxied++;
            }
            this.send('Fetch.continueRequest', params, message.sessionId).catch(() => { this.stats.errors++; });
        }
    }

    async close() {
        if (!this.ws) return;
        const socket = this.ws;
        this.ws = null;
        for (const entry of this.pending.values()) entry.reject(new Error('Stream bridge closed'));
        this.pending.clear();
        this.sessions.clear();
        await new Promise((resolve) => {
            if (socket.readyState === WebSocket.CLOSED) return resolve();
            socket.once('close', resolve);
            try { socket.close(); } catch { resolve(); }
            setTimeout(resolve, 1000).unref?.();
        });
    }
}

async function attachStreamBridge(driver, options = {}) {
    const bridge = new StreamBridge(driver, options);
    try {
        return await bridge.start();
    } catch (err) {
        await bridge.close().catch(() => {});
        throw err;
    }
}

module.exports = {
    StreamBridge,
    attachStreamBridge,
    rewriteProxyUrl,
    shouldRewriteRequest,
    buildBlockedUrls,
    PROXIED_HOSTS,
};
