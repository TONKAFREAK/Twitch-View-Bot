const test = require('node:test');
const assert = require('node:assert/strict');
const {
    loadCatalog,
    findAdapter,
    normalizeSiteUrl,
    listCatalogSites,
    listDefaultSites,
} = require('../src/webProxyCatalog');
const { loadConfig } = require('../src/config');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

test('web proxy catalog lists at least 20 tested working sites with unique HTTPS URLs', () => {
    const sites = listCatalogSites();
    assert.ok(sites.length >= 20, `expected at least 20 catalog sites, got ${sites.length}`);
    const urls = new Set();
    for (const site of sites) {
        assert.match(site.url, /^https:\/\//, `${site.url} should be HTTPS`);
        assert.ok(site.name, `${site.url} needs a name`);
        assert.ok(site.input, `${site.url} needs an input selector`);
        assert.equal(site.status, 'working');
        const key = normalizeSiteUrl(site.url);
        assert.ok(key);
        assert.ok(!urls.has(key), `duplicate catalog URL ${site.url}`);
        urls.add(key);
    }
    const names = new Set(sites.map((site) => site.name));
    assert.ok(names.has('Proxyium'));
    assert.ok(names.has('hide.me Web Proxy'));
    assert.ok(names.has('VPNBook Web Proxy'));
    assert.ok(names.has('My-Proxy'));
});

test('findAdapter matches exact URLs, trailing slashes, www variants and hostname aliases', () => {
    assert.equal(findAdapter('https://www.proxyium.com/').name, 'Proxyium');
    assert.equal(findAdapter('https://proxyium.com').name, 'Proxyium');
    assert.equal(findAdapter('https://www.my-proxy.com').name, 'My-Proxy');
    assert.equal(findAdapter('https://www.croxyproxy.com/proxy').name, 'CroxyProxy');
    assert.equal(findAdapter('https://example.com/'), null);
    assert.equal(findAdapter('not a url'), null);
});

test('default config still uses only the original six proxy sites; catalog holds the rest', () => {
    const config = loadConfig(path.join(os.tmpdir(), 'viewbot-catalog-check-none.json')).config;
    assert.equal(config.webProxySites.length, 6, 'default config should not enroll every catalog site');
    for (const url of config.webProxySites) {
        assert.ok(findAdapter(url), `default webProxySite ${url} should be supported by the catalog`);
    }
    const defaults = listDefaultSites();
    assert.ok(defaults.length <= 6);
    const catalog = loadCatalog();
    assert.ok(catalog.notes.includes('default config'));
});

test('catalog JSON has no markup or hidden input selectors', () => {
    const catalog = loadCatalog();
    assert.ok(fs.existsSync(require('../src/webProxyCatalog').catalogPath));
    for (const site of catalog.sites) {
        assert.ok(!/type=hidden|checkbox|radio/i.test(site.input), `${site.name} input should target a URL field`);
    }
});
