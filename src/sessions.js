const { By, Key, error } = require('selenium-webdriver');
const { checkPlayback } = require('./playback');
const { clickPlayButton, acceptContentGate } = require('./playButton');
const { findAdapter } = require('./webProxyCatalog');

const GENERIC_PROXY_INPUT = [
    '#unique-form-control', '#url', '#proxy-form-url', '#inputurl', '#inputURL', '#inputLarge', '#input', '#address_box',
    'input[type="url"]', 'input[name="url"]', 'input[name="u"]', 'input[name="q"]', 'input[name="query"]',
    'input[placeholder*="url" i]', 'input[placeholder*="http" i]', 'input[placeholder*="web address" i]',
    'input[placeholder*="website" i]', 'input[placeholder*="web address" i]',
].join(', ');
const GENERIC_PROXY_SUBMIT = 'button[type="submit"], input[type="submit"], button:not([type])';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function findVisibleElement(driver, selector) {
    let elements;
    try {
        elements = await driver.findElements(By.css(selector));
    } catch (err) {
        if (err instanceof error.InvalidSelectorError || /invalid selector/i.test(err.message || '')) return null;
        throw err;
    }
    for (const element of elements) {
        try {
            if (await element.isDisplayed() && await element.isEnabled()) return element;
        } catch (err) {
            if (!(err instanceof error.StaleElementReferenceError)) throw err;
        }
    }
    return null;
}

async function waitForProxyInput(driver, adapter) {
    return driver.wait(async () => {
        if (adapter && adapter.input) {
            const preferred = await findVisibleElement(driver, adapter.input);
            if (preferred) return preferred;
        }
        const generic = await findVisibleElement(driver, GENERIC_PROXY_INPUT);
        if (generic) return generic;
        return false;
    }, 10000, 'No visible, enabled proxy URL input');
}

async function findProxySubmit(driver, adapter) {
    if (adapter && adapter.submit) {
        const preferred = await findVisibleElement(driver, adapter.submit);
        if (preferred) return preferred;
    }
    return findVisibleElement(driver, GENERIC_PROXY_SUBMIT);
}

async function handleList(driver) {
    try { return await driver.getAllWindowHandles(); } catch { return []; }
}

async function safeCurrentUrl(driver) {
    try { return await driver.getCurrentUrl(); } catch { return ''; }
}

async function safeTitle(driver) {
    try { return typeof driver.getTitle === 'function' ? await driver.getTitle() : ''; } catch { return ''; }
}

async function findNewWindowResult(driver, baselineHandles) {
    const handles = await handleList(driver);
    const fresh = handles.filter((handle) => !baselineHandles.includes(handle));
    if (!fresh.length) return null;
    let best = fresh[0];
    let bestScore = -Infinity;
    for (const handle of fresh) {
        let score = 0;
        try {
            await driver.switchTo().window(handle);
            const url = await safeCurrentUrl(driver);
            const title = await safeTitle(driver);
            const label = `${url} ${title}`;
            if (/twitch|aib_poker|fixture_channel/i.test(label)) score += 5;
            if (/my-proxy|vpnbook\.net|proxy|unblock|surf|browse/i.test(label)) score += 2;
            if (/doubleclick|googleads|adservice|popads|adsterra|onclickads|propeller/i.test(url)) score -= 8;
            if (url && url !== 'about:blank') score += 1;
        } catch {
            score -= 1;
        }
        if (score > bestScore) {
            bestScore = score;
            best = handle;
        }
    }
    try { await driver.switchTo().window(best); } catch {}
    return { newHandle: best, freshHandles: fresh };
}

async function waitForNewWindow(driver, baselineHandles, timeoutMs = 1500) {
    const deadline = Date.now() + timeoutMs;
    do {
        const found = await findNewWindowResult(driver, baselineHandles);
        if (found) return found;
        await sleep(120);
    } while (Date.now() < deadline);
    return null;
}

// Generic fallback for unknown/custom proxy sites: detects a new result tab or
// a same-tab URL change after form submission.
async function detectSubmission(driver, { startUrl, baselineHandles, timeoutMs = 1000 }) {
    const deadline = Date.now() + timeoutMs;
    do {
        const found = await findNewWindowResult(driver, baselineHandles);
        if (found) return found;
        const current = await safeCurrentUrl(driver);
        if (current && current !== 'about:blank' && current !== startUrl && !current.startsWith('data:')) {
            return { navigated: true, currentUrl: current };
        }
        await sleep(120);
    } while (Date.now() < deadline);
    return null;
}

// When a proxy form opens its result in a new tab, adopt that tab as the
// session handle, close the old proxy tab and any extra popups, and let the
// caller continue in the result tab.
// Known catalog sites submit their form into a hidden iframe. The real form
// submission (including site onsubmit handlers) still runs through the proxy,
// but slow proxy result pages no longer block the WebDriver command or stall
// the session's tab before the direct Twitch playback page opens.
async function submitProxyFormInIframe(driver, input) {
    try {
        return await driver.executeScript(`
            const el = arguments[0];
            const form = el && el.closest ? el.closest('form') : null;
            if (!form) return { ok: false, reason: 'no form' };
            let frame = document.getElementById('__viewbot_submit_frame');
            if (!frame) {
                frame = document.createElement('iframe');
                frame.id = '__viewbot_submit_frame';
                frame.name = '__viewbot_submit_frame';
                frame.setAttribute('aria-hidden', 'true');
                frame.style.display = 'none';
                (document.body || document.documentElement).appendChild(frame);
            }
            try { form.target = '__viewbot_submit_frame'; } catch {}
            try {
                if (typeof form.requestSubmit === 'function') form.requestSubmit();
                else form.submit();
                return { ok: true };
            } catch (err) {
                try { form.submit(); return { ok: true }; }
                catch (fallbackErr) { return { ok: false, reason: String(fallbackErr) }; }
            }
        `, input);
    } catch (err) {
        return { ok: false, reason: err.message.split('\n')[0] };
    }
}

async function adoptSubmissionWindow(driver, session, outcome) {
    if (!outcome || !outcome.newHandle) return;
    const keep = outcome.newHandle;
    const oldHandle = session.handle;
    const extras = (outcome.freshHandles || []).filter((handle) => handle !== keep);
    try { await driver.switchTo().window(keep); } catch {}
    // Closing the old proxy tab during the new tab's first navigation can
    // leave the new renderer in a bad state; let it settle briefly first.
    await sleep(350);
    for (const handle of [oldHandle, ...extras]) {
        if (!handle || handle === keep) continue;
        try {
            await driver.switchTo().window(handle);
            await driver.close();
        } catch {
            // The popup or old tab may already be gone.
        }
    }
    try { await driver.switchTo().window(keep); } catch {}
    session.handle = keep;
}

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

async function openSession(driver, { id, proxySite, channel, playbackUrl, reuseInitialTab = false }, verify = checkPlayback, start = clickPlayButton) {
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
        if (reuseInitialTab) {
            const existing = await handleList(driver);
            if (existing.length === 1) {
                await driver.switchTo().window(existing[0]);
                session.handle = existing[0];
            }
        }
        if (!session.handle) {
            await driver.switchTo().newWindow('tab');
            session.handle = await driver.getWindowHandle();
        }
        stage = 'loading proxy';
        await driver.get(proxySite);
        const adapter = findAdapter(proxySite);
        stage = 'finding proxy URL input';
        // Retry stale inputs as proxies often replace the form during load.
        let input = await waitForProxyInput(driver, adapter);
        stage = 'submitting channel URL';
        const baselineHandles = await handleList(driver);
        if (session.handle && !baselineHandles.includes(session.handle)) baselineHandles.push(session.handle);
        const startUrl = await safeCurrentUrl(driver);
        let typed = false;
        let isolated = false;
        let outcome = null;
        for (let attempt = 0; attempt < 2 && !typed; attempt++) {
            try {
                await input.clear();
                await input.sendKeys(`https://www.twitch.tv/${channel}`);
                if (adapter && adapter.input && adapter.isolatedSubmit) {
                    const submitted = await submitProxyFormInIframe(driver, input);
                    if (submitted && submitted.ok) {
                        isolated = true;
                        typed = true;
                        break;
                    }
                }
                await input.sendKeys(Key.ENTER);
                typed = true;
            } catch (err) {
                if (attempt === 0 && (err instanceof error.StaleElementReferenceError ||
                    err instanceof error.NoSuchElementError || /stale|not interactable|element not found/i.test(err.message || ''))) {
                    await sleep(150);
                    input = await waitForProxyInput(driver, adapter);
                    continue;
                }
                throw err;
            }
        }
        session.submitted = true;
        if (isolated) {
            // Submission is running in the hidden iframe; give the request a
            // moment, then open the direct Twitch playback page in this tab.
            await sleep(350);
        } else if (adapter && adapter.newTab) {
            // Known catalog site whose form opens the result in a new tab.
            outcome = await waitForNewWindow(driver, baselineHandles, 1500);
            if (!outcome) {
                const submitButton = await findProxySubmit(driver, adapter);
                if (submitButton) {
                    try { await submitButton.click(); } catch {}
                    outcome = await waitForNewWindow(driver, baselineHandles, 1500);
                }
            }
        } else if (adapter) {
            // Known catalog site: wait for the proxy submission to navigate to
            // its result page (or open a result tab) before loading direct
            // Twitch. Otherwise a slow proxy redirect can replace the direct
            // playback page later and Twitch won't count that session.
            outcome = await detectSubmission(driver, { startUrl, baselineHandles, timeoutMs: 6000 });
            if (!outcome) {
                const submitButton = await findProxySubmit(driver, adapter);
                if (submitButton) {
                    try { await submitButton.click(); } catch {}
                    outcome = await detectSubmission(driver, { startUrl, baselineHandles, timeoutMs: 2000 });
                }
            }
        } else {
            // Unknown custom site: generic detection + submit-button fallback.
            outcome = await detectSubmission(driver, { startUrl, baselineHandles, timeoutMs: 1000 });
            if (!outcome) {
                const submitButton = await findProxySubmit(driver, adapter);
                if (submitButton) {
                    try { await submitButton.click(); } catch {}
                    outcome = await detectSubmission(driver, { startUrl, baselineHandles, timeoutMs: 1000 });
                }
            }
        }
        await adoptSubmissionWindow(driver, session, outcome);
        if (outcome && outcome.newHandle) {
            // Let the freshly opened result tab finish its first navigation
            // before replacing it with the direct Twitch playback page.
            await sleep(400);
        }
        if (session.playbackUrl) {
            // Submission has been accepted (or attempted); load the direct
            // Twitch page in the active tab so cookies and direct media
            // authorization apply.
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
        if (session.playbackUrl) {
            // Guarantee the verified playback lives on the direct Twitch page,
            // not on a proxy-rewritten copy that Twitch may not count.
            const current = await safeCurrentUrl(driver);
            if (current && !matchesPlaybackUrl(current, session.playbackUrl)) {
                stage = 'restoring direct playback page';
                await ensurePlaybackPage(driver, session.playbackUrl, { force: true });
                await acceptContentGate(driver);
                await startAndVerify(driver, session, channel, verify, start, { timeoutMs: 20000, pollMs: 750 });
            }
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
        if (session.playbackUrl) {
            const current = await safeCurrentUrl(driver);
            if (current && !matchesPlaybackUrl(current, session.playbackUrl)) {
                // A delayed proxy navigation replaced the direct page; move
                // playback back to Twitch before judging the session.
                await ensurePlaybackPage(driver, session.playbackUrl, { force: true });
                await acceptContentGate(driver).catch(() => false);
            }
        }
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
