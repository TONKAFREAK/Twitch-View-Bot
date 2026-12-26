const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const setupDriver = require('../../src/setupDriver');

test('custom HTTP proxy is injected into Chrome via --proxy-server', async () => {
    const seen = [];
    const proxy = http.createServer((req, res) => {
        seen.push(req.url);
        if (req.url.startsWith('http://fixture.test/')) {
            res.writeHead(200, { 'Content-Type': 'text/html' });
            res.end('<!doctype html><title>via-proxy</title><h1>proxied</h1>');
            return;
        }
        res.writeHead(404);
        res.end('not found');
    });
    await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const port = proxy.address().port;
    let driver;
    try {
        driver = await setupDriver(false, { proxy: `http://127.0.0.1:${port}` });
        await driver.manage().setTimeouts({ pageLoad: 10000, script: 5000 });
        await driver.get('http://fixture.test/');
        assert.equal(await driver.getTitle(), 'via-proxy');
        assert.ok(seen.some((url) => url.startsWith('http://fixture.test/')), 'proxy should receive the HTTP request');
    } finally {
        try { if (driver) await driver.quit(); } catch {}
        await new Promise((resolve) => proxy.close(resolve));
    }
});
