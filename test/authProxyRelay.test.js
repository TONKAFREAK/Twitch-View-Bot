const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const { startAuthProxyRelay } = require('../src/authProxyRelay');
const { normalizeProxyUrl } = require('../src/proxyUtils');

const listen = (server, port = 0) => new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server.address().port)));
const closeServer = (server) => new Promise((resolve) => {
    try { server.closeAllConnections?.(); } catch {}
    server.close(() => resolve());
});

function rawRequest(port, data) {
    return new Promise((resolve, reject) => {
        const socket = net.connect(port, '127.0.0.1', () => socket.write(data));
        let response = '';
        socket.setTimeout(5000, () => socket.destroy(new Error('request timed out')));
        socket.on('data', (chunk) => { response += chunk.toString('utf8'); });
        socket.on('end', () => resolve(response));
        socket.on('error', reject);
    });
}

test('normalizes provider host:port:user:pass proxies without exposing credentials in labels', () => {
    const proxy = normalizeProxyUrl('45.38.107.97:6014:user:pass:extra');
    assert.equal(proxy.scheme, 'http');
    assert.equal(proxy.host, '45.38.107.97');
    assert.equal(proxy.port, 6014);
    assert.equal(proxy.username, 'user');
    assert.equal(proxy.password, 'pass:extra');
    assert.equal(proxy.hasCredentials, true);
    assert.equal(proxy.display, 'http://45.38.107.97:6014');
    assert.equal(proxy.chromeArg, 'http://45.38.107.97:6014');
    assert.equal(proxy.authUrl, 'http://user:pass%3Aextra@45.38.107.97:6014');

    const prefixed = normalizeProxyUrl('http://45.38.107.97:6014:user:pass');
    assert.equal(prefixed.hasCredentials, true);
    assert.equal(prefixed.display, 'http://45.38.107.97:6014');
    assert.equal(prefixed.authUrl, 'http://user:pass@45.38.107.97:6014');

    const withoutScheme = normalizeProxyUrl('user:pass@45.38.107.97:6014');
    assert.equal(withoutScheme.hasCredentials, true);
    assert.equal(withoutScheme.authUrl, 'http://user:pass@45.38.107.97:6014');
});

test('authenticated proxy relay adds Basic auth for CONNECT tunnels and plain HTTP requests', async () => {
    const expected = `Basic ${Buffer.from('user:pass').toString('base64')}`;
    const seen = [];
    const target = http.createServer((req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/plain', Connection: 'close' });
        res.end('target-ok');
    });
    const targetPort = await listen(target);
    const upstream = http.createServer((req, res) => {
        seen.push({ kind: 'http', url: req.url, auth: req.headers['proxy-authorization'] });
        if (req.headers['proxy-authorization'] !== expected) {
            res.writeHead(407, { 'Content-Type': 'text/plain' });
            res.end('auth required');
            return;
        }
        const dest = new URL(req.url);
        const forwarded = http.request({
            host: dest.hostname,
            port: dest.port,
            path: dest.pathname + dest.search,
            method: req.method,
            headers: { ...req.headers, host: dest.host },
        }, (response) => {
            res.writeHead(response.statusCode || 502, response.headers);
            response.pipe(res);
        });
        forwarded.on('error', () => { res.writeHead(502); res.end(); });
        req.pipe(forwarded);
    });
    upstream.on('connect', (req, clientSocket, head) => {
        seen.push({ kind: 'connect', url: req.url, auth: req.headers['proxy-authorization'] });
        if (req.headers['proxy-authorization'] !== expected) {
            clientSocket.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');
            return;
        }
        const [host, port] = String(req.url).split(':');
        const dest = net.connect(Number(port), host, () => {
            clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
            if (head.length) dest.write(head);
            dest.pipe(clientSocket);
            clientSocket.pipe(dest);
        });
        dest.on('error', () => clientSocket.destroy());
        clientSocket.on('error', () => dest.destroy());
    });
    const upstreamPort = await listen(upstream);
    const proxy = normalizeProxyUrl(`127.0.0.1:${upstreamPort}:user:pass`);
    const relay = await startAuthProxyRelay(proxy);
    const relayPort = Number(new URL(relay.url).port);
    try {
        // CONNECT tunnel followed by a plain HTTP request to the tunneled target.
        const tunnel = await rawRequest(relayPort,
            `CONNECT 127.0.0.1:${targetPort} HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\n\r\n` +
            `GET / HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\nConnection: close\r\n\r\n`);
        assert.match(tunnel, /^HTTP\/1\.1 200 Connection Established/);
        assert.match(tunnel, /target-ok/);

        // Plain absolute-form proxy request.
        const plain = await rawRequest(relayPort,
            `GET http://127.0.0.1:${targetPort}/ HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\nConnection: close\r\n\r\n`);
        assert.match(plain, /target-ok/);
        assert.equal(seen.length, 2);
        assert.ok(seen.every((entry) => entry.auth === expected));
    } finally {
        await relay.close();
        await closeServer(upstream);
        await closeServer(target);
    }
});
