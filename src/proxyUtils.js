const SUPPORTED_SCHEMES = new Set(['http:', 'https:', 'socks4:', 'socks5:']);

function normalizeProxyUrl(raw) {
    if (!raw) return null;
    let value = String(raw).trim();
    if (!value) return null;
    if (!/^[a-z0-9+.-]+:\/\//i.test(value)) value = `http://${value}`;
    try {
        const url = new URL(value);
        if (!SUPPORTED_SCHEMES.has(url.protocol)) return null;
        if (!url.hostname || !url.port) return null;
        const username = url.username ? decodeURIComponent(url.username) : '';
        const password = url.password ? decodeURIComponent(url.password) : '';
        return {
            raw: String(raw).trim(),
            scheme: url.protocol.replace(':', ''),
            host: url.hostname,
            port: Number(url.port),
            username: username || null,
            password: password || null,
            hasCredentials: Boolean(username || password),
            chromeArg: `${url.protocol}//${url.hostname}:${url.port}`,
            display: `${url.protocol}//${url.hostname}:${url.port}`,
        };
    } catch {
        return null;
    }
}

function redactProxy(raw) {
    const proxy = normalizeProxyUrl(raw);
    return proxy ? proxy.display : String(raw || '');
}

function parseProxyList(raw) {
    const parts = Array.isArray(raw) ? raw : String(raw || '').split(/[\s,;]+/);
    const proxies = [];
    for (const part of parts) {
        const value = String(part || '').trim();
        if (!value) continue;
        proxies.push(/^[a-z0-9+.-]+:\/\//i.test(value) ? value : `http://${value}`);
    }
    return proxies;
}

function validateProxyList(values) {
    const proxies = [];
    const seen = new Set();
    for (const raw of Array.isArray(values) ? values : []) {
        const value = String(raw || '').trim();
        if (!value) continue;
        const withScheme = /^[a-z0-9+.-]+:\/\//i.test(value) ? value : `http://${value}`;
        const normalized = normalizeProxyUrl(withScheme);
        if (!normalized) return { ok: false, error: `Invalid proxy "${value}".` };
        if (normalized.hasCredentials) {
            return { ok: false, error: `Authenticated proxy ${value} is not supported. Use an IP-whitelisted proxy.` };
        }
        if (seen.has(normalized.display)) continue;
        seen.add(normalized.display);
        proxies.push(withScheme);
    }
    return { ok: true, proxies };
}

function proxySelection(text, savedProxies = []) {
    const trimmed = String(text || '').trim();
    if (!trimmed) return validateProxyList(savedProxies);
    if (/^(?:none|direct|-)$/i.test(trimmed)) return { ok: true, proxies: [] };
    return validateProxyList(parseProxyList(trimmed));
}

module.exports = { normalizeProxyUrl, redactProxy, parseProxyList, validateProxyList, proxySelection, SUPPORTED_SCHEMES };
