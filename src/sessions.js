const { By, Key, error } = require('selenium-webdriver');
const { checkPlayback } = require('./playback');
const { clickPlayButton, acceptContentGate } = require('./playButton');

const NOT_RETRYABLE = /No identifiable player|Multiple candidate/i;
// A login-gated stream (for example a subscriber-only broadcast) returns an
// IVS master playlist with no playable variants and Twitch player Error #1000.
// Reloading the tab cannot fix an authorization error, so skip the periodic
// stalled-page reload while that reason is showing.
const LOGIN_REQUIRED = /requires login|requires a logged-in account|AUTHZ_NOT_LOGGED_IN|Error #1000/i;

function matchesPlaybackUrl(currentUrl, expectedUrl) {
    try {
        const current = new URL(currentUrl);
        const expected = new URL(expectedUrl);
        const normalizePath = (path) => path.replace(/\/+$/, '');
        return current.origin === expected.origin && normalizePath(current.pathname) === normalizePath(expected.pathname);
    } catch {
        return false;
    }
}

async function openPlaybackPage(driver, url) {
    try {
        await driver.get(url);
    } catch (err) {
        // The proxy form submission may still be navigating when the direct
        // playback page opens; retry the interrupted navigation once.
        if (err instanceof error.TimeoutError || /interrupted|aborted|detached/i.test(err.message || '')) {
            await driver.get(url);
        } else {
            throw err;
        }
    }
}

// The proxy site submits its form asynchronously and can still finish a
// navigation after an immediate direct driver.get(). Wait briefly for the
// direct Twitch URL to actually stick; if the proxy page won the race, load
// the real Twitch page again so cookies and direct media authorization apply.
async function ensurePlaybackPage(driver, url, { force = false, attempts = 3 } = {}) {
    let shouldLoad = force;
    for (let attempt = 0; attempt < attempts; attempt++) {
        if (!shouldLoad) {
            try {
                const current = await driver.getCurrentUrl();
                if (matchesPlaybackUrl(current, url)) return true;
            } catch {
                // The page may be between navigations; try loading it below.
            }
        }
        await openPlaybackPage(driver, url);
        await new Promise((resolve) => setTimeout(resolve, 300));
        shouldLoad = false;
        try {
            const current = await driver.getCurrentUrl();
            if (matchesPlaybackUrl(current, url)) return true;
        } catch {
            // Checked once more on the next attempt.
        }
    }
    return false;
}

async function openSession(driver, { id, proxySite, channel, playbackUrl }, verify = checkPlayback, start = clickPlayButton) {
    const session = {
        id,
        proxySite,
        handle: null,
        submitted: false,
        playClicked: false,
        status: 'failed',
        reason: '',
        pageUrl: null,
        // Twitch's new IVS media hosts stall inside free web proxies. After
        // submitting the channel through the proxy site, the tab plays the
        // real Twitch channel page directly like a regular viewer.
        playbackUrl: playbackUrl || (process.env.PROXY_PLAYBACK === '1' ? null : `https://www.twitch.tv/${channel}`),
    };
    let stage = 'opening tab';
    try {
        await driver.switchTo().newWindow('tab');
        session.handle = await driver.getWindowHandle();
        stage = 'loading proxy';
        await driver.get(proxySite);
        stage = 'finding proxy URL input';
        // Retry stale inputs as proxies often replace the form during load.
        const input = await driver.wait(async () => {
            const inputs = await driver.findElements(By.css('#unique-form-control, #url, input[type="url"]'));
            for (const candidate of inputs) {
                try {
                    if (await candidate.isDisplayed() && await candidate.isEnabled()) return candidate;
                } catch (err) {
                    if (!(err instanceof error.StaleElementReferenceError)) throw err;
                }
            }
            return false;
        }, 10000, 'No visible, enabled proxy URL input');
        stage = 'submitting channel URL';
        await input.clear();
        await input.sendKeys(`https://www.twitch.tv/${channel}`);
        await input.sendKeys(Key.ENTER);
        session.submitted = true;
        if (session.playbackUrl) {
            // Let the proxy's own form submission start navigating before the
            // direct Twitch page takes over the tab; otherwise a delayed proxy
            // navigation can override the direct page and break auth/media.
            await new Promise((resolve) => setTimeout(resolve, 250));
            stage = 'loading channel';
            await ensurePlaybackPage(driver, session.playbackUrl);
            stage = 'accepting content gate';
            await acceptContentGate(driver);
        }
        stage = 'verifying playback';
        await startAndVerify(driver, session, channel, verify, start, { timeoutMs: 20000, pollMs: 750 });
        if (session.status === 'unverified' && session.playbackUrl) {
            // A first load can stall while Twitch initializes the player (or
            // resets it after accepting a mature-content gate). One reload
            // behaves like a viewer refreshing a stuck channel tab.
            stage = 'retrying playback';
            await ensurePlaybackPage(driver, session.playbackUrl, { force: true });
            await acceptContentGate(driver);
            await startAndVerify(driver, session, channel, verify, start, { timeoutMs: 20000, pollMs: 750 });
        }
        try {
            session.pageUrl = await driver.executeScript('return window.location.href');
        } catch {
            try {
                session.pageUrl = await driver.getCurrentUrl();
            } catch {
                session.pageUrl = null;
            }
        }
    } catch (err) {
        session.status = 'failed';
        session.reason = `${stage}: ${err.message.split('\n')[0]}`;
    }
    session.checkedAt = new Date().toISOString();
    return session;
}

// Real viewers let Twitch autoplay and accept mature-content notices. Only
// when playback does not start on its own (paused, stalled, or blocked start)
// fall back to the player's Play control using a trusted WebDriver click.
async function startAndVerify(driver, session, channel, verify, start, options) {
    await acceptContentGate(driver).catch(() => false);
    let result = await verify(driver, channel, options);
    if (result.status === 'playing') {
        // A content gate may only appear after the player has initialized.
        const accepted = await acceptContentGate(driver).catch(() => false);
        if (!accepted) {
            Object.assign(session, result);
            return;
        }
        await new Promise((resolve) => setTimeout(resolve, 600));
        const reverified = await verify(driver, channel, options);
        if (reverified.status === 'playing') {
            Object.assign(session, reverified);
            return;
        }
        result = reverified;
    }
    const canRetryWithPlayControl = result.status === 'unverified' &&
        !NOT_RETRYABLE.test(result.reason || '');
    if (canRetryWithPlayControl) {
        const started = await start(driver, channel, options);
        if (started.clicked) {
            session.playClicked = true;
            await acceptContentGate(driver).catch(() => false);
            result = await verify(driver, channel, options);
        } else if (started.status === 'failed' || started.status === 'blocked') {
            result = { status: started.status, reason: started.reason };
        } else if (/paused/i.test(result.reason || '') && started.reason) {
            result = { status: started.status || 'unverified', reason: started.reason };
        }
    }
    Object.assign(session, result);
}

async function refreshSession(driver, session, channel, verify = checkPlayback, start = clickPlayButton) {
    if (!session.submitted || !session.handle) return;
    try {
        await driver.switchTo().window(session.handle);
        await startAndVerify(driver, session, channel, verify, start, { timeoutMs: 5000, pollMs: 750 });
        if (session.status === 'playing') {
            session.stalledChecks = 0;
        } else {
            session.stalledChecks = (session.stalledChecks || 0) + 1;
            // A player that stalled twice in a row (for example after a stalled
            // playback init or a broken proxy request) is reloaded like a
            // viewer refreshing a stuck stream tab.
            const lastReload = session.lastReloadAt || 0;
            const reloadUrl = session.playbackUrl || session.pageUrl;
            if (reloadUrl && session.stalledChecks >= 2 && Date.now() - lastReload > 60000 && !LOGIN_REQUIRED.test(session.reason || '')) {
                session.lastReloadAt = Date.now();
                session.stalledChecks = 0;
                session.playClicked = false;
                await ensurePlaybackPage(driver, reloadUrl, { force: true });
                await acceptContentGate(driver).catch(() => false);
                await startAndVerify(driver, session, channel, verify, start, { timeoutMs: 15000, pollMs: 750 });
            }
        }
    } catch (err) {
        session.status = 'failed';
        session.reason = `checking playback: ${err.message.split('\n')[0]}`;
    }
    session.checkedAt = new Date().toISOString();
}

function summarizeSessions(sessions) {
    const counts = { total: sessions.length, playing: 0, unverified: 0, blocked: 0, failed: 0 };
    for (const session of sessions) counts[session.status]++;
    return counts;
}

module.exports = { openSession, refreshSession, startAndVerify, summarizeSessions, matchesPlaybackUrl };
