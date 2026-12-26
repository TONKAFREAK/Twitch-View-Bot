const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const EventEmitter = require('node:events');
const { startStatusServer } = require('../src/statusServer');

function fakeManager() {
    const manager = new EventEmitter();
    manager.getSnapshot = () => ({
        channel: 'fixture',
        viewerCount: 5,
        sessions: [{ id: 1, status: 'playing', reason: 'Video advancing' }],
        resources: { sessions: 1, maxSessions: 10 },
        logs: [],
    });
    return manager;
}

test('status server exposes JSON snapshot and live SSE events', async () => {
    const manager = fakeManager();
    const status = await startStatusServer(manager, { port: 0 });
    try {
        assert.match(status.url, /^http:\/\/127\.0\.0\.1:\d+$/);
        const response = await fetch(`${status.url}/status`);
        assert.equal(response.status, 200);
        const snapshot = await response.json();
        assert.equal(snapshot.channel, 'fixture');
        assert.equal(snapshot.viewerCount, 5);
        assert.equal(snapshot.sessions[0].status, 'playing');

        const events = [];
        await new Promise((resolve, reject) => {
            const req = http.get(`${status.url}/events`, (res) => {
                assert.equal(res.statusCode, 200);
                assert.match(res.headers['content-type'], /text\/event-stream/);
                res.setEncoding('utf8');
                res.on('data', (chunk) => {
                    events.push(chunk);
                    if (events.join('').includes('event: snapshot')) {
                        manager.emit('session:update', { id: 1, status: 'unverified' });
                    }
                    if (events.join('').includes('event: session:update')) {
                        res.destroy();
                        resolve();
                    }
                });
                res.on('error', () => {});
            });
            req.on('error', (err) => { if (err.code !== 'ECONNRESET') reject(err); });
            setTimeout(() => { req.destroy(); reject(new Error('SSE timeout')); }, 5000).unref?.();
        });
        const text = events.join('');
        assert.match(text, /event: snapshot/);
        assert.match(text, /event: session:update/);
        assert.match(text, /"status":"unverified"/);

        const missing = await fetch(`${status.url}/nope`);
        assert.equal(missing.status, 404);
    } finally {
        await status.close();
    }
});
