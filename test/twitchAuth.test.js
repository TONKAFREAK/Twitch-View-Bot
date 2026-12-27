const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
    loadTwitchCookies,
    parseCookieFile,
    applyTwitchCookies,
    normalizeToken,
} = require('../src/twitchAuth');

test('normalizes Twitch auth tokens from raw values or a cookie header', () => {
    assert.equal(normalizeToken('  abc123  '), 'abc123');
    assert.equal(normalizeToken('auth-token=secret-token; persistent=1'), 'secret-token');
    assert.equal(normalizeToken('"quoted-token"'), 'quoted-token');
    assert.equal(normalizeToken(''), '');
});

test('parses JSON cookie exports and Netscape cookies.txt for twitch.tv only', () => {
    const json = JSON.stringify([
        { name: 'auth-token', value: 'token-1', domain: '.twitch.tv', path: '/', secure: true, httpOnly: true, sameSite: 'lax', expirationDate: 1900000000 },
        { name: 'persistent', value: '2', domain: 'www.twitch.tv', path: '/', secure: true },
        { name: 'session', value: 'nope', domain: '.example.com', path: '/' },
    ]);
    const fromJson = parseCookieFile(json);
    assert.equal(fromJson.length, 2);
    assert.deepEqual(fromJson[0], {
        name: 'auth-token', value: 'token-1', domain: '.twitch.tv', path: '/',
        secure: true, httpOnly: true, sameSite: 'Lax', expires: 1900000000,
    });
    assert.equal(fromJson[1].sameSite, 'Lax');

    const playright = parseCookieFile(JSON.stringify({ cookies: [{ name: 'unique_id', value: 'u1', domain: '.twitch.tv', sameSite: 'Strict' }] }));
    assert.equal(playright.length, 1);
    assert.equal(playright[0].sameSite, 'Strict');

    const netscape = [
        '# Netscape HTTP Cookie File',
        '#HttpOnly_.twitch.tv\tTRUE\t/\tTRUE\t1900000000\tauth-token\tnetscape-token',
        '.twitch.tv\tTRUE\t/\tFALSE\t0\tunique_id\tu2',
        '.example.com\tTRUE\t/\tFALSE\t0\tother\tx',
    ].join('\n');
    const fromNetscape = parseCookieFile(netscape);
    assert.equal(fromNetscape.length, 2);
    assert.equal(fromNetscape[0].name, 'auth-token');
    assert.equal(fromNetscape[0].value, 'netscape-token');
    assert.equal(fromNetscape[0].httpOnly, true);
    assert.equal(fromNetscape[0].expires, 1900000000);
    assert.equal(fromNetscape[1].expires, null);
});

test('loadTwitchCookies reads env token, token file, and cookie file without persisting elsewhere', () => {
    assert.deepEqual(loadTwitchCookies({}), []);
    const token = loadTwitchCookies({ TWITCH_AUTH_TOKEN: 'auth-token=env-token' });
    assert.equal(token.length, 1);
    assert.equal(token[0].name, 'auth-token');
    assert.equal(token[0].value, 'env-token');
    assert.equal(token[0].domain, '.twitch.tv');
    assert.equal(token[0].httpOnly, true);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'viewbot-auth-test-'));
    try {
        const tokenFile = path.join(dir, 'token.txt');
        fs.writeFileSync(tokenFile, 'file-token\n');
        const fromFile = loadTwitchCookies({ TWITCH_AUTH_TOKEN_FILE: tokenFile });
        assert.equal(fromFile[0].value, 'file-token');

        const cookieFile = path.join(dir, 'cookies.txt');
        fs.writeFileSync(cookieFile, '.twitch.tv\tTRUE\t/\tTRUE\t0\tpersistent\t2\n');
        const combined = loadTwitchCookies({ TWITCH_COOKIE_FILE: cookieFile, TWITCH_AUTH_TOKEN: 'env-token' });
        assert.deepEqual(combined.map((cookie) => cookie.name).sort(), ['auth-token', 'persistent']);

        const overridden = loadTwitchCookies({
            TWITCH_COOKIE_FILE: cookieFile,
            TWITCH_AUTH_TOKEN: 'fresh-token',
        });
        assert.equal(overridden.find((cookie) => cookie.name === 'auth-token').value, 'fresh-token');
        assert.throws(() => loadTwitchCookies({ TWITCH_COOKIE_FILE: path.join(dir, 'missing.txt') }), /TWITCH_COOKIE_FILE/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('applyTwitchCookies sets cookies through CDP and reports rejected cookies', async () => {
    const sent = [];
    const driver = {
        createCDPConnection: async () => ({
            send: async (method, params) => {
                sent.push({ method, params });
                if (params.name === 'bad') return { result: { success: false, error: 'Invalid cookie' } };
                return { result: { success: true } };
            },
        }),
    };
    const cookies = [
        { name: 'auth-token', value: 'secret', domain: '.twitch.tv', path: '/', secure: true, httpOnly: true, sameSite: 'Lax', expires: null },
        { name: 'bad', value: 'x', domain: '.twitch.tv' },
    ];
    const result = await applyTwitchCookies(driver, cookies);
    assert.equal(result.applied, 1);
    assert.equal(result.total, 2);
    assert.match(result.failures[0], /bad: Invalid cookie/);
    assert.equal(sent.length, 2);
    assert.equal(sent[0].method, 'Network.setCookie');
    assert.equal(sent[0].params.name, 'auth-token');
    assert.equal(sent[0].params.domain, '.twitch.tv');
    assert.equal(sent[0].params.url, 'https://www.twitch.tv/');

    assert.deepEqual(await applyTwitchCookies(driver, []), { applied: 0, total: 0, failures: [] });
});

test('applyTwitchCookies falls back to WebDriver cookies in a temporary Twitch tab', async () => {
    const events = [];
    const added = [];
    const driver = {
        getWindowHandle: async () => 'start-tab',
        switchTo: () => ({
            newWindow: async (type) => { events.push(`new:${type}`); },
            window: async (handle) => { events.push(`switch:${handle}`); },
        }),
        get: async (url) => { events.push(`get:${url}`); },
        close: async () => { events.push('close'); },
        manage: () => ({ addCookie: async (cookie) => { added.push(cookie); } }),
    };
    const result = await applyTwitchCookies(driver, [
        { name: 'auth-token', value: 'secret', domain: '.twitch.tv', httpOnly: true, secure: true, sameSite: 'Lax' },
    ]);
    assert.equal(result.applied, 1);
    assert.equal(added.length, 1);
    assert.equal(added[0].name, 'auth-token');
    assert.equal(added[0].value, 'secret');
    assert.deepEqual(events, ['new:tab', 'get:https://www.twitch.tv/', 'close', 'switch:start-tab']);
});
