const http = require('node:http');
const net = require('node:net');
const tls = require('node:tls');

// Chrome's --proxy-server switch cannot send Proxy-Authorization credentials.
// Run a tiny loopback HTTP proxy per browser that adds Basic auth for an
// upstream HTTP/HTTPS proxy and tunnels CONNECT traffic (including TLS video).
function basicAuth(proxy) {
    return Buffer.from(`${proxy.username || ''}:${proxy.password || ''}`).toString('base64');
}

function connectUpstream(proxy) {
    const options = { host: proxy.host, port: proxy.port };
    if (proxy.scheme === 'https') {
        return tls.connect({ ...options, servername: proxy.host, rejectUnauthorized: false });
    }
    return net.connect(options);
}

function startAuthProxyRelay(proxy) {
    if (!proxy || !proxy.hasCredentials) {
        return Promise.reject(new Error('Relay requires an authenticated upstream proxy'));
    }
    if (!['http', 'https'].includes(proxy.scheme)) {
        return Promise.reject(new Error(`Authenticated ${String(proxy.scheme || '').toUpperCase()} proxies are not supported; use an HTTP proxy or an IP-whitelisted SOCKS proxy`));
    }
    const auth = basicAuth(proxy);
    const sockets = new Set();
    const track = (socket) => {
        sockets.add(socket);
        socket.once('close', () => sockets.delete(socket));
        return socket;
    };

    const server = http.createServer((req, res) => {
        let target;
        try {
            target = new URL(req.url);
            if (!['http:', 'https:'].includes(target.protocol)) throw new Error('unsupported protocol');
        } catch {
            res.writeHead(400, { 'Content-Type': 'text/plain' });
            res.end('Invalid proxy request URL');
            return;
        }
        const headers = { ...req.headers };
        delete headers['proxy-authorization'];
        delete headers['proxy-connection'];
        headers.host = target.host;
        headers['proxy-authorization'] = `Basic ${auth}`;
        headers['proxy-connection'] = 'keep-alive';
        const transport = proxy.scheme === 'https' ? require('node:https') : http;
        const upstreamReq = transport.request({
            host: proxy.host,
            port: proxy.port,
            method: req.method,
            path: req.url,
            headers,
            ...(proxy.scheme === 'https' ? { rejectUnauthorized: false } : {}),
        }, (upstreamRes) => {
            res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);
            upstreamRes.pipe(res);
        });
        upstreamReq.on('error', (err) => {
            if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain' });
            res.end(`Proxy upstream error: ${err.message}`);
        });
        req.on('aborted', () => upstreamReq.destroy());
        req.pipe(upstreamReq);
    });

    server.on('connect', (req, clientSocket, head) => {
        track(clientSocket);
        const target = String(req.url || '');
        if (!/^[^\s]+:\d+$/.test(target)) {
            clientSocket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
            return;
        }
        let settled = false;
        const upstream = track(connectUpstream(proxy));
        const finish = (data) => {
            if (settled) return;
            settled = true;
            upstream.destroy();
            if (data) clientSocket.end(data);
            else clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
        };
        clientSocket.on('error', () => { settled = true; upstream.destroy(); });
        clientSocket.on('close', () => { if (!settled) upstream.destroy(); });
        upstream.on('error', () => finish());
        upstream.once(proxy.scheme === 'https' ? 'secureConnect' : 'connect', () => {
            upstream.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\nProxy-Authorization: Basic ${auth}\r\nProxy-Connection: Keep-Alive\r\n\r\n`);
        });
        let buffer = Buffer.alloc(0);
        const onData = (chunk) => {
            buffer = Buffer.concat([buffer, chunk]);
            const end = buffer.indexOf('\r\n\r\n');
            if (end < 0) {
                if (buffer.length > 64 * 1024) finish('HTTP/1.1 502 Bad Gateway\r\n\r\n');
                return;
            }
            upstream.removeListener('data', onData);
            const headerText = buffer.subarray(0, end + 4).toString('latin1');
            const rest = buffer.subarray(end + 4);
            const statusLine = headerText.split('\r\n')[0] || '';
            const ok = /^HTTP\/1\.[01] 200\b/.test(statusLine);
            if (!ok) {
                const code = Number((statusLine.match(/^HTTP\/1\.[01]\s+(\d+)/) || [])[1]) || 502;
                const reason = code === 407 ? 'Proxy Authentication Required' : 'Bad Gateway';
                finish(`HTTP/1.1 ${code} ${reason}\r\nConnection: close\r\n\r\n`);
                return;
            }
            settled = true;
            clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
            if (head && head.length) upstream.write(head);
            if (rest.length) clientSocket.write(rest);
            upstream.pipe(clientSocket);
            clientSocket.pipe(upstream);
            upstream.on('close', () => clientSocket.destroy());
            clientSocket.on('close', () => upstream.destroy());
        };
        upstream.on('data', onData);
    });

    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            server.removeListener('error', reject);
            const address = server.address();
            resolve({
                url: `http://127.0.0.1:${address.port}`,
                close: () => new Promise((done) => {
                    for (const socket of sockets) {
                        try { socket.destroy(); } catch {}
                    }
                    sockets.clear();
                    server.close(() => done());
                }),
            });
        });
    });
}

module.exports = { startAuthProxyRelay };
