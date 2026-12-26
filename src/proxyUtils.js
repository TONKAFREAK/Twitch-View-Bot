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

module.exports = { normalizeProxyUrl, redactProxy, SUPPORTED_SCHEMES };
