const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const setupDriver = require('../../src/setupDriver');
const { attachStreamBridge } = require('../../src/streamBridge');

let driver;
let bridge;
let proxyServer;
let directServer;
let proxyOrigin;
let directOrigin;

function listen(server) {
    return new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
}
const encode = (value) => Buffer.from(value).toString('base64');

before(async () => {
    directServer = http.createServer((req, res) => {
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Content-Type', 'text/plain');
        if (new URL(req.url, 'http://direct').pathname === '/data') return res.end('DIRECT');
        res.statusCode = 404;
        res.end('missing');
    });
    await listen(directServer);
    directOrigin = `http://127.0.0.1:${directServer.address().port}`;

    proxyServer = http.createServer((req, res) => {
        const url = new URL(req.url, 'http://proxy');
        res.setHeader('Access-Control-Allow-Origin', '*');
        if (url.pathname === '/page') {
            res.setHeader('Content-Type', 'text/html');
            return res.end(`<script>
                window.rewritten = fetch('/data?__cpo=${encode(directOrigin)}').then((r) => r.text());
                window.untouched = fetch('/data?plain=1').then((r) => r.text());
            </script>`);
        }
        if (url.pathname === '/data') {
            res.setHeader('Content-Type', 'text/plain');
            return res.end(url.searchParams.has('__cpo') ? 'VIA_PROXY' : 'VIA_PROXY_PLAIN');
        }
        res.statusCode = 404;
        res.end('missing');
    });
    await listen(proxyServer);
    proxyOrigin = `http://127.0.0.1:${proxyServer.address().port}`;

    driver = await setupDriver(false);
    await driver.manage().setTimeouts({ pageLoad: 10000, script: 5000 });
    bridge = await attachStreamBridge(driver);
});

after(async () => {
    try {
        if (bridge) await bridge.close();
    } finally {
        try {
            if (driver) await driver.quit();
        } finally {
            await Promise.all([proxyServer, directServer].map((server) => new Promise((resolve) => server.close(resolve))));
        }
    }
});

test('keeps the proxy document while rewriting proxied subrequests to their real origin', async () => {
    await driver.get(`${proxyOrigin}/page?__cpo=${encode(directOrigin)}`);
    assert.equal(await driver.executeScript('return location.origin'), proxyOrigin);
    const results = await driver.executeAsyncScript(`
        const done = arguments[arguments.length - 1];
        Promise.all([window.rewritten, window.untouched]).then(([rewritten, untouched]) => done({ rewritten, untouched }));
    `);
    assert.equal(results.rewritten, 'DIRECT');
    assert.equal(results.untouched, 'VIA_PROXY_PLAIN');
    assert.ok(bridge.stats.rewritten >= 1);
});
