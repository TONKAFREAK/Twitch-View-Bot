const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const setupDriver = require('../../src/setupDriver');
const { checkPlayback, samplePlayback } = require('../../src/playback');
const { openSession, refreshSession } = require('../../src/sessions');
const { clickPlayButton, acceptContentGate } = require('../../src/playButton');

let driver;
let server;
let origin;
const channel = 'fixture_channel';
const quickCheck = (browser, target) => checkPlayback(browser, target, { timeoutMs: 800, pollMs: 100 });
const noPlayFallback = async () => ({ clicked: false, status: 'unverified', reason: 'No visible, enabled Play button found' });

function playerPage({ target = channel, notice = '', broken = false, button = true, covered = false, gate = false } = {}) {
    return `<!doctype html><link rel="canonical" href="https://www.twitch.tv/${target}">
        ${notice}<div data-a-target="video-player"><video muted autoplay width="320" height="180"></video>
        ${button ? '<button data-a-target="player-play-pause-button" aria-label="Play">Play</button>' : ''}
        ${gate ? '<button data-a-target="content-classification-gate-overlay-start-watching-button">Start Watching</button>' : ''}</div>
        ${covered ? '<div style="position:fixed;inset:0;background:white;z-index:999">Covered</div>' : ''}
        <script>
        const video = document.querySelector('video');
        const button = document.querySelector('button');
        window.playClicks = 0;
        window.gateClicks = 0;
        const gateButton = document.querySelector('[data-a-target="content-classification-gate-overlay-start-watching-button"]');
        gateButton?.addEventListener('click', (event) => {
            window.gateClicks++;
            window.gateTrusted = event.isTrusted;
            gateButton.remove();
        });
        button?.addEventListener('click', (event) => {
            window.playClicks++;
            window.clickTrusted = event.isTrusted;
            if (video.paused) video.play().catch(() => {});
            else video.pause();
        });
        for (const event of ['play', 'pause']) video.addEventListener(event, () => {
            button?.setAttribute('aria-label', video.paused ? 'Play' : 'Pause');
        });
        ${broken ? "video.src='/missing.mp4';" : `
            const canvas = document.createElement('canvas');
            canvas.width = 320; canvas.height = 180;
            const context = canvas.getContext('2d');
            let frame = 0;
            setInterval(() => {
                context.fillStyle = frame++ % 2 ? 'red' : 'blue';
                context.fillRect(0, 0, 320, 180);
            }, 100);
            video.srcObject = canvas.captureStream(10);
            video.play().catch(() => {});
        `}
        </script>`;
}

before(async () => {
    server = http.createServer((req, res) => {
        const route = new URL(req.url, 'http://fixture').pathname;
        res.setHeader('Content-Type', 'text/html');
        switch (route) {
            case '/player': return res.end(playerPage());
            case '/wrong-channel': return res.end(playerPage({ target: 'another_channel' }));
            case '/ad': return res.end(playerPage({ notice: '<div data-a-target="video-ad-label">Advertisement</div>' }));
            case '/broken': return res.end(playerPage({ broken: true }));
            case '/no-button': return res.end(playerPage({ button: false }));
            case '/gate': return res.end(playerPage({ gate: true }));
            case '/covered': return res.end(playerPage({ covered: true }));
            case '/login-required': return res.end(playerPage({ notice: '<div data-a-target="player-overlay-content-gate"><div>The video download was cancelled. Please try again. (Error #1000)</div><button>Click Here to Reload Player</button></div>' }));
            case '/framed': return res.end(`<iframe width="640" height="360" src="http://localhost:${server.address().port}/player"></iframe>`);
            case '/proxy': return res.end('<form action="/player"><input id="url" name="url" type="url"></form>');
            case '/newtab-proxy': return res.end('<form action="/newtab-result" target="_blank"><input id="inputurl" name="url" type="text"></form>');
            case '/newtab-result': return res.end('<h1>Request submitted</h1>');
            case '/empty-proxy': return res.end('<form action="/submitted"><input id="url" name="url" type="url"></form>');
            case '/submitted': return res.end('<h1>Request submitted</h1>');
            case '/blocked': return res.end('<div id="challenge-running">Verify you are human</div>');
            default: res.statusCode = 404; return res.end('Not found');
        }
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${server.address().port}`;
    driver = await setupDriver(false);
    await driver.manage().setTimeouts({ pageLoad: 10000, script: 5000 });
});

after(async () => {
    try {
        if (driver) await driver.quit();
    } finally {
        if (server) await new Promise((resolve) => server.close(resolve));
    }
});

test('real video playback is detected; pausing removes playing status', async () => {
    await driver.get(`${origin}/player`);
    assert.equal((await checkPlayback(driver, channel, { timeoutMs: 6000 })).status, 'playing');
    await driver.executeScript("document.querySelector('video').pause()");
    const paused = await checkPlayback(driver, channel, { timeoutMs: 300, pollMs: 100 });
    assert.equal(paused.status, 'unverified');
    assert.match(paused.reason, /paused/);
});

test('inspect a player in a cross-origin iframe and restore the top document', async () => {
    await driver.get(`${origin}/framed`);
    assert.equal((await checkPlayback(driver, channel, { timeoutMs: 6000 })).status, 'playing');
    assert.equal(await driver.executeScript('return location.pathname'), '/framed');
});

test('video on a different channel is not accepted', async () => {
    await driver.get(`${origin}/wrong-channel`);
    assert.equal((await checkPlayback(driver, channel, { timeoutMs: 300, pollMs: 100 })).status, 'unverified');
    assert.equal((await samplePlayback(driver, channel)).videos.length, 0);
});

test('advertisements, challenges, and broken media do not pass', async () => {
    for (const [route, expected] of [['ad', 'unverified'], ['blocked', 'blocked'], ['broken', 'failed']]) {
        await driver.get(`${origin}/${route}`);
        assert.equal((await checkPlayback(driver, channel, { timeoutMs: 700, pollMs: 100 })).status, expected, route);
    }
});

test('a proxy form that opens its result in a new tab keeps the result tab and closes the proxy tab', async () => {
    const before = await driver.getAllWindowHandles();
    const verify = (browser, target) => checkPlayback(browser, target, { timeoutMs: 6000, pollMs: 200 });
    const session = await openSession(driver, { id: 9, proxySite: `${origin}/newtab-proxy`, channel, playbackUrl: `${origin}/player` }, verify, noPlayFallback);
    assert.equal(session.status, 'playing');
    assert.equal(session.pageUrl, `${origin}/player`);
    const after = await driver.getAllWindowHandles();
    assert.equal(after.length, before.length + 1, 'one result tab added; old proxy tab closed');
    assert.equal(await driver.getCurrentUrl(), `${origin}/player`);
    assert.ok(after.includes(session.handle));
    // Clean up the session tab for following tests.
    await driver.close();
    const remaining = await driver.getAllWindowHandles();
    if (remaining.length) await driver.switchTo().window(remaining[0]);
});

test('login-gated Error #1000 overlay reports login requirement instead of a Play interaction', async () => {
    await driver.get(`${origin}/login-required`);
    const playback = await checkPlayback(driver, channel, { timeoutMs: 500, pollMs: 100 });
    assert.equal(playback.status, 'blocked');
    assert.match(playback.reason, /requires login.*Error #1000/);
    const click = await clickPlayButton(driver, channel, { timeoutMs: 300, pollMs: 100 });
    assert.equal(click.clicked, false);
    assert.equal(click.status, 'blocked');
    assert.equal(click.reason, playback.reason);
});

test('successful form submission without a player remains unverified', async () => {
    const session = await openSession(driver, { id: 1, proxySite: `${origin}/empty-proxy`, channel, playbackUrl: `${origin}/submitted` }, quickCheck, noPlayFallback);
    assert.equal(session.submitted, true);
    assert.equal(session.status, 'unverified');
});

test('content classification Start Watching gate is dismissed with a trusted click', async () => {
    await driver.switchTo().newWindow('tab');
    await driver.get(`${origin}/gate`);
    assert.equal((await checkPlayback(driver, channel, { timeoutMs: 5000, pollMs: 200 })).status, 'playing');
    assert.equal(await acceptContentGate(driver), true);
    assert.equal(await driver.executeScript('return window.gateClicks'), 1);
    assert.equal(await driver.executeScript('return window.gateTrusted'), true);
    assert.equal(await acceptContentGate(driver), false);
    assert.equal(await driver.executeScript("return !!document.querySelector('[data-a-target=\"content-classification-gate-overlay-start-watching-button\"]')"), false);
});

test('autoplay is verified without clicking Play and preserves a proxy-style URL', async () => {
    await driver.switchTo().newWindow('tab');
    await driver.get(`${origin}/player`);
    assert.equal((await checkPlayback(driver, channel, { timeoutMs: 6000, pollMs: 200 })).status, 'playing');
    assert.equal(await driver.executeScript('return window.playClicks'), 0);
});

test('form → channel → autoplay playback → paused → closed tab updates the same session', async () => {
    const session = await openSession(driver, { id: 2, proxySite: `${origin}/proxy`, channel, playbackUrl: `${origin}/player` },
        (browser, target) => checkPlayback(browser, target, { timeoutMs: 6000, pollMs: 200 }),
        noPlayFallback);
    assert.equal(session.status, 'playing');
    assert.equal(session.playClicked, false);
    assert.equal(await driver.executeScript('return window.playClicks'), 0);
    await driver.executeScript("document.querySelector('video').pause()");
    await refreshSession(driver, session, channel,
        (browser, target) => checkPlayback(browser, target, { timeoutMs: 900, pollMs: 100 }),
        noPlayFallback);
    assert.equal(session.status, 'unverified');
    assert.match(session.reason, /paused|Play button/i);
    assert.equal(await driver.executeScript('return window.playClicks'), 0);
    await driver.close();
    await refreshSession(driver, session, channel);
    assert.equal(session.status, 'failed');
    await driver.switchTo().window((await driver.getAllWindowHandles())[0]);
});

test('monitoring resumes a paused player through a trusted Play button click', async () => {
    const session = await openSession(driver, { id: 3, proxySite: `${origin}/proxy`, channel, playbackUrl: `${origin}/player` },
        (browser, target) => checkPlayback(browser, target, { timeoutMs: 6000, pollMs: 200 }),
        noPlayFallback);
    assert.equal(session.status, 'playing');
    await driver.executeScript("document.querySelector('video').pause()");
    await refreshSession(driver, session, channel,
        (browser, target) => checkPlayback(browser, target, { timeoutMs: 6000, pollMs: 200 }));
    assert.equal(session.playClicked, true);
    assert.equal(session.status, 'playing');
    assert.equal(await driver.executeScript('return window.playClicks'), 1);
    assert.equal(await driver.executeScript('return window.clickTrusted'), true);
});

test('Play fallback works inside a cross-origin player frame', async () => {
    await driver.switchTo().newWindow('tab');
    await driver.get(`${origin}/framed`);
    assert.equal((await checkPlayback(driver, channel, { timeoutMs: 6000, pollMs: 200 })).status, 'playing');
    await driver.switchTo().frame(0);
    await driver.executeScript("document.querySelector('video').pause()");
    await driver.switchTo().defaultContent();
    const result = await clickPlayButton(driver, channel, { timeoutMs: 4000, pollMs: 100 });
    assert.equal(result.clicked, true);
    assert.equal(await driver.executeScript('return location.pathname'), '/framed');
    assert.equal((await checkPlayback(driver, channel, { timeoutMs: 6000, pollMs: 200 })).status, 'playing');
});

test('missing, covered, or wrong-channel Play buttons never trigger playback', async () => {
    for (const [route, expected] of [['no-button', 'unverified'], ['covered', 'blocked'], ['wrong-channel', 'unverified']]) {
        await driver.get(`${origin}/${route}`);
        await new Promise((resolve) => setTimeout(resolve, 500));
        await driver.executeScript("document.querySelector('video')?.pause()");
        const result = await clickPlayButton(driver, channel, { timeoutMs: 700, pollMs: 100 });
        assert.equal(result.clicked, false, route);
        assert.equal(result.status, expected, route);
        assert.equal(await driver.executeScript("return document.querySelector('video')?.paused ?? true"), true, route);
        assert.equal(await driver.executeScript('return window.playClicks'), 0, route);
    }
});
