const fs = require('node:fs');
const path = require('node:path');

const catalogPath = path.join(__dirname, '..', 'data', 'webProxySites.json');
let cached = null;

function normalizeSiteUrl(raw) {
    try {
        const url = new URL(String(raw || '').trim());
        if (!['http:', 'https:'].includes(url.protocol)) return null;
        const pathname = url.pathname.replace(/\/+$/, '') || '/';
        const hostname = url.hostname.toLowerCase().replace(/^www\./, '');
        return `${url.protocol}//${hostname}${pathname}`;
    } catch {
        return null;
    }
}

function loadCatalog() {
    if (cached) return cached;
    try {
        const parsed = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
        cached = {
            ...parsed,
            sites: Array.isArray(parsed.sites) ? parsed.sites : [],
        };
    } catch {
        cached = { sites: [], defaultSites: [] };
    }
    return cached;
}

function findAdapter(proxySiteUrl) {
    const key = normalizeSiteUrl(proxySiteUrl);
    if (!key) return null;
    const catalog = loadCatalog();
    const exact = catalog.sites.find((site) => normalizeSiteUrl(site.url) === key);
    if (exact) return exact;
    // Allow a configured path variant (for example croxyproxy.com/proxy) to use
    // the catalog adapter for the same hostname.
    const target = new URL(key);
    return catalog.sites.find((site) => {
        try {
            return new URL(site.url).hostname.toLowerCase().replace(/^www\./, '') === target.hostname;
        } catch {
            return false;
        }
    }) || null;
}

function listCatalogSites() {
    return loadCatalog().sites;
}

function listDefaultSites() {
    const catalog = loadCatalog();
    const defaults = new Set((catalog.defaultSites || []).map(normalizeSiteUrl));
    return catalog.sites.filter((site) => site.default || defaults.has(normalizeSiteUrl(site.url)));
}

module.exports = {
    catalogPath,
    normalizeSiteUrl,
    loadCatalog,
    findAdapter,
    listCatalogSites,
    listDefaultSites,
};
