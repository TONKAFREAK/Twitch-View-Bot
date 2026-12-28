const SUPPORTED_SCHEMES = new Set(['http:', 'https:', 'socks4:', 'socks5:']);
const COLON_AUTH_PROXY = /^[^:\s/]+:\d+:[^:\s]+:.+$/;

function normalizeProxyUrl(raw) {
    if (!raw) return null;
    let value = String(raw).trim();
    if (!value) return null;
    if (!/^[a-z0-9+.-]+:\/\//i.test(value)) {
        const authMatch = value.match(/^([^:\s/]+):(\d+):([^:\s]+):(.+)$/);
        value = authMatch
            ? `http://${encodeURIComponent(authMatch[3])}:${encodeURIComponent(authMatch[4])}@${authMatch[1]}:${authMatch[2]}`
            : `http://${value}`;
    } else {
        const schemeAuth = value.match(/^([a-z][a-z0-9+.-]*):\/\/([^:\s/]+):(\d+):([^:\s]+):(.+)$/i);
        if (schemeAuth) {
            value = `${schemeAuth[1]}://${encodeURIComponent(schemeAuth[4])}:${encodeURIComponent(schemeAuth[5])}@${schemeAuth[2]}:${schemeAuth[3]}`;
        }
    }
    try {
        const url = new URL(value);
        if (!SUPPORTED_SCHEMES.has(url.protocol)) return null;
        if (!url.hostname || !url.port) return null;
        const username = url.username ? decodeURIComponent(url.username) : '';
        const password = url.password ? decodeURIComponent(url.password) : '';
        const scheme = url.protocol.replace(':', '');
        const auth = username || password ? `${encodeURIComponent(username)}:${encodeURIComponent(password)}@` : '';
        return {
            raw: String(raw).trim(),
            scheme,
            host: url.hostname,
            port: Number(url.port),
            username: username || null,
            password: password || null,
            hasCredentials: Boolean(username || password),
            chromeArg: `${url.protocol}//${url.hostname}:${url.port}`,
            authUrl: `${url.protocol}//${auth}${url.hostname}:${url.port}`,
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
        proxies.push(/^[a-z0-9+.-]+:\/\//i.test(value) || COLON_AUTH_PROXY.test(value) ? value : `http://${value}`);
    }
    return proxies;
}

function validateProxyList(values) {
    const proxies = [];
    const seen = new Set();
    for (const raw of Array.isArray(values) ? values : []) {
        const value = String(raw || '').trim();
        if (!value) continue;
        const withScheme = /^[a-z0-9+.-]+:\/\//i.test(value) || COLON_AUTH_PROXY.test(value) ? value : `http://${value}`;
        const normalized = normalizeProxyUrl(withScheme);
        if (!normalized) return { ok: false, error: `Invalid proxy "${value}".` };
        if (normalized.hasCredentials && !['http', 'https'].includes(normalized.scheme)) {
            return {
                ok: false,
                error: `Authenticated ${normalized.scheme.toUpperCase()} proxies are not supported. Use an HTTP proxy or an IP-whitelisted SOCKS proxy.`,
            };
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

module.exports = { normalizeProxyUrl, redactProxy, parseProxyList, validateProxyList, proxySelection, SUPPORTED_SCHEMES, COLON_AUTH_PROXY };
