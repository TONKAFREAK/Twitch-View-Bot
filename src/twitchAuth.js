const fs = require('node:fs');

// Optional Twitch authentication for login-gated streams. Guest sessions get
// an empty IVS master playlist (AUTHORIZATION_REASONS: AUTHZ_NOT_LOGGED_IN) on
// subscriber-only or otherwise login-restricted channels. Cookie values are
// read from the environment or a file and never written to config.json, logs,
// status snapshots, or the GUI.

function normalizeToken(raw) {
    let value = String(raw || '').trim();
    if (!value) return '';
    const match = value.match(/(?:^|;\s*)auth-token=([^;]+)/i);
    if (match) value = match[1];
    return value.replace(/^["']|["']$/g, '').trim();
}

function normalizeSameSite(value) {
    const normalized = String(value || '').toLowerCase();
    if (normalized === 'strict') return 'Strict';
    if (normalized === 'none' || normalized === 'no_restriction') return 'None';
    return 'Lax';
}

function isTwitchDomain(domain) {
    const normalized = String(domain || '').replace(/^\./, '').toLowerCase();
    return normalized === 'twitch.tv' || normalized.endsWith('.twitch.tv');
}

// Reads either a JSON cookie export (array, { cookies: [...] }, or a single
// cookie object) or a Netscape cookies.txt file. Only twitch.tv cookies are kept.
function parseCookieFile(content) {
    const text = String(content || '').trim();
    if (!text) return [];
    const cookies = [];
    const push = (cookie) => {
        if (!cookie || !cookie.name || cookie.value === undefined || cookie.value === null) return;
        const domain = String(cookie.domain || '.twitch.tv');
        if (!isTwitchDomain(domain)) return;
        const expires = Number(cookie.expirationDate ?? cookie.expires ?? cookie.expiry);
        cookies.push({
            name: String(cookie.name),
            value: String(cookie.value),
            domain,
            path: String(cookie.path || '/'),
            secure: cookie.secure !== false,
            httpOnly: Boolean(cookie.httpOnly),
            sameSite: normalizeSameSite(cookie.sameSite),
            expires: Number.isFinite(expires) && expires > 0 ? expires : null,
        });
    };
    if (text.startsWith('[') || text.startsWith('{')) {
        try {
            const data = JSON.parse(text);
            const list = Array.isArray(data) ? data : Array.isArray(data.cookies) ? data.cookies : [data];
            for (const cookie of list) push(cookie);
            return cookies;
        } catch {
            return [];
        }
    }
    for (const rawLine of text.split(/\r?\n/)) {
        let line = rawLine.trim();
        if (!line) continue;
        let httpOnly = false;
        if (/^#HttpOnly_/i.test(line)) {
            httpOnly = true;
            line = line.replace(/^#HttpOnly_/i, '');
        } else if (line.startsWith('#')) {
            continue;
        }
        const parts = line.split('\t');
        if (parts.length < 7) continue;
        const [domain, , cookiePath, secure, expires, name, ...rest] = parts;
        push({
            domain,
            path: cookiePath || '/',
            secure: String(secure).toUpperCase() === 'TRUE',
            expires: Number(expires) > 0 ? Number(expires) : null,
            name,
            value: rest.join('\t'),
            httpOnly,
            sameSite: 'Lax',
        });
    }
    return cookies;
}

function loadTwitchCookies(env = process.env, fsImpl = fs) {
    const cookies = new Map();
    const add = (cookie) => cookies.set(`${cookie.name}|${cookie.domain}`, cookie);

    if (env.TWITCH_COOKIE_FILE) {
        let content;
        try {
            content = fsImpl.readFileSync(env.TWITCH_COOKIE_FILE, 'utf8');
        } catch (err) {
            throw new Error(`Could not read TWITCH_COOKIE_FILE: ${err.message.split('\n')[0]}`);
        }
        for (const cookie of parseCookieFile(content)) add(cookie);
    }

    let rawToken = env.TWITCH_AUTH_TOKEN || '';
    if (!rawToken && env.TWITCH_AUTH_TOKEN_FILE) {
        try {
            rawToken = fsImpl.readFileSync(env.TWITCH_AUTH_TOKEN_FILE, 'utf8');
        } catch (err) {
            throw new Error(`Could not read TWITCH_AUTH_TOKEN_FILE: ${err.message.split('\n')[0]}`);
        }
    }
    const token = normalizeToken(rawToken);
    if (token) {
        add({
            name: 'auth-token',
            value: token,
            domain: '.twitch.tv',
            path: '/',
            secure: true,
            httpOnly: true,
            sameSite: 'Lax',
            expires: null,
        });
    }
    return [...cookies.values()];
}

async function applyTwitchCookies(driver, cookies) {
    const list = (Array.isArray(cookies) ? cookies : [])
        .filter((cookie) => cookie && cookie.name && cookie.value !== undefined && cookie.value !== null && cookie.value !== '');
    if (!list.length) return { applied: 0, total: 0, failures: [] };

    if (typeof driver.createCDPConnection === 'function') {
        try {
            const cdp = await driver.createCDPConnection('page');
            if (cdp && typeof cdp.send === 'function') {
                let applied = 0;
                const failures = [];
                for (const cookie of list) {
                    const params = {
                        name: cookie.name,
                        value: String(cookie.value),
                        domain: isTwitchDomain(cookie.domain) ? cookie.domain : '.twitch.tv',
                        path: cookie.path || '/',
                        secure: cookie.secure !== false,
                        httpOnly: Boolean(cookie.httpOnly),
                        sameSite: normalizeSameSite(cookie.sameSite),
                        url: 'https://www.twitch.tv/',
                    };
                    if (Number.isFinite(cookie.expires) && cookie.expires > 0) params.expires = cookie.expires;
                    try {
                        const response = await cdp.send('Network.setCookie', params);
                        const result = response?.result || {};
                        if (result.success === false) failures.push(`${cookie.name}: ${result.error || 'rejected'}`);
                        else applied++;
                    } catch (err) {
                        failures.push(`${cookie.name}: ${err.message.split('\n')[0]}`);
                    }
                }
                return { applied, total: list.length, failures };
            }
        } catch {
            // Fall back to WebDriver cookies below.
        }
    }

    let windowHandle = null;
    try { windowHandle = await driver.getWindowHandle(); } catch {}
    let opened = false;
    try {
        await driver.switchTo().newWindow('tab');
        opened = true;
        await driver.get('https://www.twitch.tv/');
        let applied = 0;
        const failures = [];
        for (const cookie of list) {
            try {
                const next = {
                    name: cookie.name,
                    value: String(cookie.value),
                    domain: isTwitchDomain(cookie.domain) ? cookie.domain : '.twitch.tv',
                    path: cookie.path || '/',
                    secure: cookie.secure !== false,
                    httpOnly: Boolean(cookie.httpOnly),
                    sameSite: normalizeSameSite(cookie.sameSite),
                };
                if (Number.isFinite(cookie.expires) && cookie.expires > 0) next.expiry = cookie.expires;
                await driver.manage().addCookie(next);
                applied++;
            } catch (err) {
                failures.push(`${cookie.name}: ${err.message.split('\n')[0]}`);
            }
        }
        return { applied, total: list.length, failures };
    } finally {
        if (opened) { try { await driver.close(); } catch {} }
        if (windowHandle) { try { await driver.switchTo().window(windowHandle); } catch {} }
    }
}

module.exports = {
    loadTwitchCookies,
    parseCookieFile,
    applyTwitchCookies,
    normalizeToken,
    normalizeSameSite,
    isTwitchDomain,
};
