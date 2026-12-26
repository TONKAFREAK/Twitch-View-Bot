const WebSocket = require('ws');

const CLIENT_ID = 'kimne78kx3ncx6brgo4mv6wki5h1ko';
const GET_ID_HASH = '94e82a7b1e3c21e186daa73ee2afc4b8f23bade1fbbff6fe8ac133f50a2f58ca';

async function getChannelId(login) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
        const response = await fetch('https://gql.twitch.tv/gql', {
            method: 'POST',
            signal: controller.signal,
            headers: {
                'Client-ID': CLIENT_ID,
                'Content-Type': 'application/json',
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36',
            },
            body: JSON.stringify([{
                operationName: 'GetIDFromLogin',
                variables: { login },
                extensions: { persistedQuery: { version: 1, sha256Hash: GET_ID_HASH } },
            }]),
        });
        if (!response.ok) return null;
        const payload = await response.json();
        return payload?.[0]?.data?.user?.id || null;
    } catch {
        return null;
    } finally {
        clearTimeout(timer);
    }
}

// Twitch publishes the active viewer count for a channel on its public PubSub
// topic (video-playback-by-id.<channel id>) about every 30 seconds. This lets
// the console show the same viewer number Twitch reports without polling the
// channel page or adding another viewer session.
class ViewerCountMonitor {
    constructor(channelId, onUpdate) {
        this.channelId = channelId;
        this.onUpdate = onUpdate;
        this.count = null;
        this.ws = null;
        this.closed = false;
    }

    connect() {
        if (this.closed) return;
        const topic = `video-playback-by-id.${this.channelId}`;
        const ws = new WebSocket('wss://pubsub-edge.twitch.tv/v1');
        this.ws = ws;
        let pingTimer = null;
        ws.on('open', () => {
            ws.send(JSON.stringify({ type: 'LISTEN', nonce: 'viewer-count', data: { topics: [topic], auth_token: '' } }));
            pingTimer = setInterval(() => {
                if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'PING' }));
            }, 240000);
        });
        ws.on('message', (data) => {
            let message;
            try { message = JSON.parse(data.toString()); } catch { return; }
            if (message.type === 'MESSAGE' && message.data?.topic === topic) {
                try {
                    const inner = JSON.parse(message.data.message);
                    if (inner.type === 'viewcount' && typeof inner.viewers === 'number') {
                        this.count = inner.viewers;
                        try { this.onUpdate?.(inner.viewers); } catch {}
                    }
                } catch {}
            } else if (message.type === 'RECONNECT') {
                ws.close();
            }
        });
        ws.on('close', () => {
            if (pingTimer) clearInterval(pingTimer);
            if (this.ws === ws) this.ws = null;
            if (!this.closed) {
                const timer = setTimeout(() => this.connect(), 3000);
                timer.unref?.();
            }
        });
        ws.on('error', () => {});
    }

    getCount() {
        return this.count;
    }

    close() {
        this.closed = true;
        if (this.ws) {
            try { this.ws.close(); } catch {}
            this.ws = null;
        }
    }
}

async function createViewerCountMonitor(login, onUpdate) {
    const channelId = await getChannelId(login);
    if (!channelId) return null;
    const monitor = new ViewerCountMonitor(channelId, onUpdate);
    monitor.connect();
    return monitor;
}

module.exports = { createViewerCountMonitor, getChannelId, ViewerCountMonitor };
