const test = require('node:test');
const assert = require('node:assert/strict');
const { openSession, refreshSession, summarizeSessions } = require('../src/sessions');
const { printSummary } = require('../src/cli');

function fakeDriver(failAt) {
    let opened = false;
    let loaded = false;
    let submitted = false;
    let currentUrl = '';
    const loadedUrls = [];
    const input = {
        isDisplayed: async () => true,
        isEnabled: async () => true,
        clear: async () => {},
        sendKeys: async () => { if (failAt === 'submit') throw new Error('Submission failed'); submitted = true; },
    };
    const driver = {
        loadedUrls,
        selectors: [],
        switchTo: () => ({
            newWindow: async () => { await Promise.resolve(); opened = true; },
            window: async () => { if (failAt === 'closed') throw new Error('Tab closed'); },
        }),
        getWindowHandle: async () => { assert.equal(opened, true); return 'new-tab'; },
        getAllWindowHandles: async () => ['new-tab'],
        get: async (url) => {
            if (failAt === 'load') throw new Error('Proxy unavailable');
            loaded = true;
            currentUrl = url;
            submitted = false;
            loadedUrls.push(url);
        },
        getCurrentUrl: async () => {
            assert.equal(loaded, true);
            return submitted ? `${currentUrl.replace(/\/+$/, '')}/submitted` : currentUrl;
        },
        findElements: async (selector) => {
            if (selector && selector.value) driver.selectors.push(selector.value);
            if (failAt === 'input') return [];
            if (selector && selector.value && /content-classification|Dismiss content classification/.test(selector.value)) return [];
            return [input];
        },
        wait: async (predicate) => {
            const result = await predicate();
            if (!result) throw new Error('Input timed out');
            return result;
        },
    };
    return driver;
}
const request = { id: 1, proxySite: 'https://proxy.invalid', channel: 'fixture_channel' };

test('submitted sessions use the proxy form then verify direct channel playback without a Play click', async () => {
    const events = [];
    const driver = fakeDriver();
    const session = await openSession(driver, request,
        async () => { events.push('verify'); return { status: 'playing', reason: 'Video advancing' }; },
        async () => { events.push('click'); return { clicked: true }; });
    assert.deepEqual(events, ['verify']);
    assert.deepEqual(driver.loadedUrls, ['https://proxy.invalid', 'https://www.twitch.tv/fixture_channel']);
    assert.equal(session.handle, 'new-tab');
    assert.equal(session.submitted, true);
    assert.equal(session.status, 'playing');
    assert.equal(session.playClicked, false);
    assert.equal(session.playbackUrl, 'https://www.twitch.tv/fixture_channel');
    assert.equal(session.pageUrl, 'https://www.twitch.tv/fixture_channel');
});

for (const failure of ['load', 'input', 'submit']) {
    test(`${failure} failure is counted and never reported as submitted or playing`, async () => {
        const session = await openSession(fakeDriver(failure), request, async () => {
            assert.fail('Playback must not be checked after a failed submission');
        });
        assert.equal(session.submitted, false);
        assert.equal(session.status, 'failed');
        assert.equal(summarizeSessions([session]).playing, 0);
    });
}

test('paused autoplay falls back to the trusted Play control and re-verifies', async () => {
    const events = [];
    let verifyCount = 0;
    const verify = async () => {
        events.push('verify');
        verifyCount++;
        return verifyCount === 1
            ? { status: 'unverified', reason: 'Player is paused' }
            : { status: 'playing', reason: 'Video advancing' };
    };
    const start = async () => { events.push('click'); return { clicked: true }; };
    const session = await openSession(fakeDriver(), request, verify, start);
    assert.deepEqual(events, ['verify', 'click', 'verify']);
    assert.equal(session.playClicked, true);
    assert.equal(session.status, 'playing');

    // Monitoring retries the Play control when playback pauses again.
    events.length = 0;
    verifyCount = 0;
    await refreshSession(fakeDriver(), session, request.channel,
        async () => { events.push('verify'); verifyCount++; return verifyCount === 1
            ? { status: 'unverified', reason: 'Player is paused' }
            : { status: 'playing', reason: 'Video advancing' }; },
        start);
    assert.deepEqual(events, ['verify', 'click', 'verify']);
    assert.equal(session.status, 'playing');
});

test('a blocked or missing Play control is reported when autoplay stays paused', async () => {
    const session = await openSession(fakeDriver(), request,
        async () => ({ status: 'unverified', reason: 'Player is paused' }),
        async () => ({ clicked: false, status: 'blocked', reason: 'Play button covered' }));
    assert.equal(session.status, 'blocked');
    assert.equal(session.reason, 'Play button covered');
});

test('monitor downgrades stalled or closed tabs and can report recovery', async () => {
    const session = await openSession(fakeDriver(), request,
        async () => ({ status: 'playing', reason: 'Video advancing' }));
    assert.equal(session.status, 'playing');
    await refreshSession(fakeDriver(), session, request.channel,
        async () => ({ status: 'unverified', reason: 'Playback stalled' }),
        async () => ({ clicked: false, status: 'unverified', reason: 'No visible, enabled Play button found' }));
    assert.equal(session.status, 'unverified');
    assert.equal(session.reason, 'Playback stalled');
    await refreshSession(fakeDriver(), session, request.channel,
        async () => ({ status: 'playing', reason: 'Video advancing' }));
    assert.equal(session.status, 'playing');
    await refreshSession(fakeDriver('closed'), session, request.channel);
    assert.equal(session.status, 'failed');
});

test('a session stalled on two checks reloads its playback page to restart playback', async () => {
    const gets = [];
    const driver = fakeDriver();
    const originalGet = driver.get;
    driver.get = async (url) => { gets.push(url); return originalGet(url); };
    const session = await openSession(driver, request, async () => ({ status: 'playing', reason: 'Video advancing' }));
    gets.length = 0;
    const noPlay = async () => ({ clicked: false, status: 'unverified', reason: 'No Play button' });
    await refreshSession(driver, session, request.channel,
        async () => ({ status: 'unverified', reason: 'Player is paused' }), noPlay);
    assert.equal(gets.length, 0, 'does not reload on the first stalled check');
    const verifyAfterReload = async () => gets.length
        ? { status: 'playing', reason: 'Video advancing' }
        : { status: 'unverified', reason: 'Player is paused' };
    await refreshSession(driver, session, request.channel, verifyAfterReload, noPlay);
    assert.deepEqual(gets, [session.pageUrl]);
    assert.equal(session.playClicked, false);
    assert.equal(session.status, 'playing');
});

test('catalog adapters pick the right input and submit the form through an isolated target', async () => {
    const { findAdapter } = require('../src/webProxyCatalog');
    const adapter = findAdapter('https://www.hideip.co/');
    assert.equal(adapter.input, 'input[name="u"]');
    assert.equal(adapter.isolatedSubmit, true);

    const loadedUrls = [];
    const openedInputs = [];
    const injectedScripts = [];
    const input = {
        isDisplayed: async () => true,
        isEnabled: async () => true,
        clear: async () => {},
        sendKeys: async () => {},
    };
    const driver = {
        switchTo: () => ({
            newWindow: async () => {},
            window: async () => {},
        }),
        getWindowHandle: async () => 'proxy-tab',
        getAllWindowHandles: async () => ['proxy-tab'],
        get: async (url) => { loadedUrls.push(url); },
        getCurrentUrl: async () => loadedUrls[loadedUrls.length - 1],
        executeScript: async (script, ...args) => {
            injectedScripts.push({ script, args });
            if (/location\.href/.test(script)) return loadedUrls[loadedUrls.length - 1];
            if (/__viewbot_submit_frame/.test(script)) return { ok: true };
            return null;
        },
        findElements: async (selector) => {
            if (selector && selector.value && selector.value.includes('input[name="u"]')) openedInputs.push(selector.value);
            if (selector && selector.value && /content-classification|Dismiss content classification/.test(selector.value)) return [];
            return [input];
        },
        wait: async (predicate) => predicate(),
    };
    const session = await openSession(driver, { id: 7, proxySite: 'https://www.hideip.co/', channel: request.channel },
        async () => ({ status: 'playing', reason: 'Video advancing' }),
        async () => ({ clicked: false }));
    assert.equal(session.status, 'playing');
    assert.equal(session.handle, 'proxy-tab', 'the session stays in the proxy tab when submission is isolated');
    assert.ok(openedInputs.length > 0, 'the catalog input selector is tried first');
    assert.ok(injectedScripts.some((entry) => /__viewbot_submit_frame/.test(entry.script)), 'catalog form submits into a hidden iframe target');
    assert.ok(loadedUrls.includes('https://www.hideip.co/'));
    assert.equal(loadedUrls[loadedUrls.length - 1], 'https://www.twitch.tv/fixture_channel');
});

test('unknown proxy sites fall back to Enter/click and adopt a result tab that opens in a new window', async () => {
    const handles = ['start-tab'];
    const closed = [];
    const loadedUrls = [];
    let submitted = false;
    const input = {
        isDisplayed: async () => true,
        isEnabled: async () => true,
        clear: async () => {},
        sendKeys: async () => {
            submitted = true;
            if (!handles.includes('result-tab')) handles.push('result-tab');
        },
    };
    const driver = {
        current: 'start-tab',
        switchTo: () => ({
            newWindow: async () => { handles.push('proxy-tab'); driver.current = 'proxy-tab'; },
            window: async (handle) => {
                if (!handles.includes(handle)) throw new Error(`No such window ${handle}`);
                driver.current = handle;
            },
        }),
        getWindowHandle: async () => driver.current,
        getAllWindowHandles: async () => [...handles],
        get: async (url) => { loadedUrls.push(url); submitted = false; },
        getCurrentUrl: async () => (submitted ? 'https://us6.my-proxy.com/index.php?q=abc' : loadedUrls[loadedUrls.length - 1]),
        getTitle: async () => 'index.php - Twitch',
        close: async () => { closed.push(driver.current); handles.splice(handles.indexOf(driver.current), 1); },
        findElements: async (selector) => {
            if (selector && selector.value && /content-classification|Dismiss content classification/.test(selector.value)) return [];
            return [input];
        },
        wait: async (predicate) => predicate(),
    };
    const session = await openSession(driver, { id: 8, proxySite: 'https://unknown-proxy.invalid/', channel: request.channel },
        async () => ({ status: 'playing', reason: 'Video advancing' }),
        async () => ({ clicked: false }));
    assert.equal(session.status, 'playing');
    assert.equal(session.handle, 'result-tab', 'the result tab becomes the session tab');
    assert.deepEqual(closed, ['proxy-tab'], 'the old proxy tab is closed');
    assert.ok(loadedUrls.includes('https://unknown-proxy.invalid/'));
    assert.equal(loadedUrls[loadedUrls.length - 1], 'https://www.twitch.tv/fixture_channel');
});

test('a login-gated stream is reported honestly and is not reloaded every check', async () => {
    const driver = fakeDriver();
    const gets = [];
    const originalGet = driver.get;
    driver.get = async (url) => { gets.push(url); return originalGet(url); };
    const session = await openSession(driver, request, async () => ({ status: 'playing', reason: 'Video advancing' }));
    gets.length = 0;
    session.lastReloadAt = Date.now() - 120000;
    const noPlay = async () => ({ clicked: false, status: 'unverified', reason: 'No Play button' });
    for (let check = 0; check < 4; check++) {
        await refreshSession(driver, session, request.channel,
            async () => ({ status: 'blocked', reason: 'Twitch requires login for this stream (player Error #1000)' }), noPlay);
    }
    assert.equal(session.status, 'blocked');
    assert.match(session.reason, /requires login.*Error #1000/);
    assert.equal(gets.length, 0, 'reloading cannot fix a login-gated stream');
});

test('refreshSession returns playback to the direct Twitch page if a proxy redirect lands later', async () => {
    const driver = fakeDriver();
    const session = await openSession(driver, request, async () => ({ status: 'playing', reason: 'Video advancing' }));
    driver.loadedUrls.length = 0;
    let hijacked = true;
    driver.getCurrentUrl = async () => (hijacked
        ? 'https://51.83.128.163/fixture_channel?__cpo=aHR0cHM6Ly93d3cudHdpdGNoLnR2'
        : 'https://www.twitch.tv/fixture_channel');
    driver.get = async (url) => { hijacked = false; driver.loadedUrls.push(url); };
    const check = async () => ({ status: 'playing', reason: 'Video advancing' });
    await refreshSession(driver, session, request.channel, check, async () => ({ clicked: true }));
    assert.deepEqual(driver.loadedUrls, ['https://www.twitch.tv/fixture_channel']);
    assert.equal(session.status, 'playing');
});

test('playback URL matching ignores trailing slashes but rejects proxy rewritten pages', () => {
    const { matchesPlaybackUrl } = require('../src/sessions');
    assert.equal(matchesPlaybackUrl('https://www.twitch.tv/fixture_channel', 'https://www.twitch.tv/fixture_channel'), true);
    assert.equal(matchesPlaybackUrl('https://www.twitch.tv/fixture_channel/', 'https://www.twitch.tv/fixture_channel'), true);
    assert.equal(matchesPlaybackUrl('https://51.83.128.163/fixture_channel?__cpo=aHR0cHM6Ly93d3cudHdpdGNoLnR2', 'https://www.twitch.tv/fixture_channel'), false);
    assert.equal(matchesPlaybackUrl('not a url', 'https://www.twitch.tv/fixture_channel'), false);
});

test('summary uses observed outcomes and never claims requested views were sent', () => {
    const sessions = ['playing', 'unverified', 'blocked', 'failed', 'failed'].map((status) => ({ status }));
    assert.deepEqual(summarizeSessions(sessions), { total: 5, playing: 1, unverified: 1, blocked: 1, failed: 2 });
    const output = [];
    const original = console.log;
    try {
        console.log = (message) => output.push(message);
        printSummary(sessions, request.channel);
    } finally {
        console.log = original;
    }
    assert.match(output.join('\n'), /1 playing.*1 unverified.*1 blocked.*2 failed/);
    assert.match(output.join('\n'), /Check Twitch analytics for counted viewers/);
    assert.doesNotMatch(output.join('\n'), /Sent.*view/);
});
