const { By, Key, error } = require('selenium-webdriver');
const { checkPlayback } = require('./playback');

const QUALITY_CHOICES = ['auto', '160p', '360p', '480p', '720p', '1080p', 'source'];

function normalizeQuality(value) {
    const raw = String(value || 'auto').trim().toLowerCase();
    if (!raw || raw === 'auto') return 'auto';
    if (['source', 'best', 'chunked', 'original'].includes(raw)) return 'source';
    const match = raw.match(/^(\d{3,4})p(?:\d+)?$/);
    if (match) return `${match[1]}p`;
    return 'auto';
}

function qualityOptionLabel(text) {
    const value = String(text || '').replace(/\s+/g, ' ').trim();
    if (!value) return null;
    if (/^auto\b/i.test(value)) return 'auto';
    if (/back to video player settings|^quality\b/i.test(value)) return null;
    if (/\(source\)/i.test(value)) return 'source';
    const match = value.match(/(\d{3,4})p(?:\d+)?/i);
    if (match) return `${match[1]}p`;
    return null;
}

function matchQualityOption(text, desired) {
    const target = normalizeQuality(desired);
    const label = qualityOptionLabel(text);
    if (!label) return false;
    if (target === 'auto') return label === 'auto';
    if (target === 'source') return label === 'source';
    return label === target;
}

function pickQualityOption(options, desired) {
    const target = normalizeQuality(desired);
    const parsed = options
        .map((option) => ({ ...option, label: qualityOptionLabel(option.text) }))
        .filter((option) => option.label);
    const direct = parsed.find((option) => matchQualityOption(option.text, target));
    if (direct) return direct;
    if (target === 'source') {
        const numbered = parsed.filter((option) => /^\d+p$/.test(option.label));
        numbered.sort((a, b) => parseInt(b.label, 10) - parseInt(a.label, 10));
        if (numbered.length) return numbered[0];
    }
    return null;
}

async function clickVisible(driver, selector) {
    const elements = await driver.findElements(By.css(selector));
    for (const element of elements) {
        try {
            if (!(await element.isDisplayed()) || !(await element.isEnabled())) continue;
            await element.click();
            return true;
        } catch (err) {
            if (err instanceof error.ElementClickInterceptedError || err instanceof error.StaleElementReferenceError ||
                err instanceof error.ElementNotInteractableError || err instanceof error.NoSuchElementError) {
                continue;
            }
            throw err;
        }
    }
    return false;
}

async function revealControls(driver) {
    try {
        const videos = await driver.findElements(By.css('video'));
        let video = null;
        for (const element of videos) {
            try {
                if (await element.isDisplayed()) { video = element; break; }
            } catch {}
        }
        if (!video) return;
        await driver.executeScript((element) => element.scrollIntoView({ block: 'center', inline: 'center' }), video);
        await driver.actions({ async: true }).move({ origin: video }).perform();
        await new Promise((resolve) => setTimeout(resolve, 300));
    } catch {
        // Hovering only reveals the control bar; quality selection falls back to Auto.
    }
}

async function listQualityOptions(driver) {
    const elements = await driver.findElements(By.css('[role="menuitem"], [role="menuitemradio"], [data-a-target*="quality"], button'));
    const options = [];
    for (const element of elements) {
        try {
            if (!(await element.isDisplayed())) continue;
            const text = ((await element.getText()) || '').replace(/\s+/g, ' ').trim();
            if (!qualityOptionLabel(text)) continue;
            options.push({ element, text, label: qualityOptionLabel(text) });
        } catch (err) {
            if (err instanceof error.StaleElementReferenceError) continue;
            throw err;
        }
    }
    return options;
}

async function openQualityList(driver) {
    await revealControls(driver);
    for (let attempt = 0; attempt < 3; attempt++) {
        const settingsButtons = await driver.findElements(By.css('button[data-a-target="player-settings-button"]'));
        let clicked = false;
        for (const button of settingsButtons) {
            try {
                if (!(await button.isDisplayed()) || !(await button.isEnabled())) continue;
                await button.click();
                clicked = true;
                break;
            } catch (err) {
                if (err instanceof error.ElementClickInterceptedError || err instanceof error.StaleElementReferenceError ||
                    err instanceof error.ElementNotInteractableError) continue;
                throw err;
            }
        }
        if (!clicked) {
            await revealControls(driver);
            continue;
        }
        await new Promise((resolve) => setTimeout(resolve, 450));
        const qualityItems = await driver.findElements(By.css('[data-a-target="player-settings-menu-item-quality"]'));
        for (const item of qualityItems) {
            try {
                if (!(await item.isDisplayed())) continue;
                await item.click();
                await new Promise((resolve) => setTimeout(resolve, 450));
                return true;
            } catch (err) {
                if (err instanceof error.ElementClickInterceptedError || err instanceof error.StaleElementReferenceError ||
                    err instanceof error.ElementNotInteractableError) continue;
                throw err;
            }
        }
        await closePlayerMenus(driver);
        await revealControls(driver);
    }
    return false;
}

async function closePlayerMenus(driver) {
    try {
        await driver.actions({ async: true }).sendKeys(Key.ESCAPE).perform();
        await driver.actions({ async: true }).sendKeys(Key.ESCAPE).perform();
    } catch {
        // Menus may already be closed or the page may have changed frames.
    }
}

// Selects a Twitch player quality using the real settings menu. The selected
// quality is only kept if playback keeps advancing; otherwise Auto is restored
// so viewer counting is not interrupted.
async function setSessionQuality(driver, channel, quality, { verifyMs = 8000 } = {}) {
    const desired = normalizeQuality(quality);
    const defaultContent = async () => { try { await driver.switchTo().defaultContent(); } catch {} };
    await defaultContent();
    await closePlayerMenus(driver);
    try {
        if (desired !== 'auto') {
            const opened = await openQualityList(driver);
            if (!opened) {
                await closePlayerMenus(driver);
                return { ok: false, quality: desired, reason: 'Could not open the Twitch quality menu' };
            }
            const options = await listQualityOptions(driver);
            const choice = pickQualityOption(options, desired);
            const available = options.map((option) => option.text);
            if (!choice) {
                await closePlayerMenus(driver);
                return { ok: false, quality: desired, available, reason: `Quality "${desired}" is not offered by this stream` };
            }
            await choice.element.click();
            await new Promise((resolve) => setTimeout(resolve, 700));
            const check = await checkPlayback(driver, channel, { timeoutMs: verifyMs, pollMs: 500 });
            if (check.status === 'playing') {
                return { ok: true, quality: desired, label: choice.text, available };
            }
        } else {
            const opened = await openQualityList(driver);
            if (opened) {
                const options = await listQualityOptions(driver);
                const choice = pickQualityOption(options, 'auto');
                if (choice) {
                    await choice.element.click();
                    await new Promise((resolve) => setTimeout(resolve, 500));
                }
            }
            await closePlayerMenus(driver);
            const check = await checkPlayback(driver, channel, { timeoutMs: verifyMs, pollMs: 500 });
            return check.status === 'playing'
                ? { ok: true, quality: 'auto' }
                : { ok: false, quality: 'auto', reason: `Playback is not advancing (${check.reason})` };
        }
    } catch (err) {
        await closePlayerMenus(driver);
        if (err instanceof error.StaleElementReferenceError || err instanceof error.ElementNotInteractableError) {
            return { ok: false, quality: desired, reason: 'Player quality menu changed while selecting quality' };
        }
        throw err;
    }

    // The selected quality did not keep playback advancing: restore Auto.
    try {
        await closePlayerMenus(driver);
        if (await openQualityList(driver)) {
            const options = await listQualityOptions(driver);
            const auto = pickQualityOption(options, 'auto');
            if (auto) {
                await auto.element.click();
                await new Promise((resolve) => setTimeout(resolve, 500));
            }
        }
    } catch {}
    await closePlayerMenus(driver);
    return { ok: false, quality: 'auto', restored: 'auto', reason: `Playback did not stay active after selecting "${desired}"` };
}

async function readVideoState(driver) {
    await driver.switchTo().defaultContent();
    return driver.executeScript(`
        const video = document.querySelector('video');
        if (!video) return null;
        const quality = video.getVideoPlaybackQuality ? video.getVideoPlaybackQuality() : null;
        return {
            time: video.currentTime,
            paused: video.paused,
            ended: video.ended,
            readyState: video.readyState,
            muted: video.muted,
            width: video.videoWidth,
            height: video.videoHeight,
            frames: quality ? quality.totalVideoFrames : null,
            droppedFrames: quality ? quality.droppedVideoFrames : null
        };
    `);
}

async function setSessionMuted(driver, muted) {
    const desired = Boolean(muted);
    await driver.switchTo().defaultContent();
    const before = await readVideoState(driver);
    if (!before) return { ok: false, muted: desired, reason: 'No video element found' };
    if (Boolean(before.muted) === desired) return { ok: true, muted: desired };
    try {
        const buttons = await driver.findElements(By.css('button[data-a-target="player-mute-unmute-button"]'));
        for (const button of buttons) {
            try {
                if (!(await button.isDisplayed()) || !(await button.isEnabled())) continue;
                const label = ((await button.getAttribute('aria-label')) || '').trim();
                // Twitch labels the button with the action it will perform.
                if (desired && !/^mute\b/i.test(label)) continue;
                if (!desired && !/^unmute\b/i.test(label)) continue;
                await button.click();
                await new Promise((resolve) => setTimeout(resolve, 250));
                const afterClick = await readVideoState(driver);
                if (afterClick && Boolean(afterClick.muted) === desired) return { ok: true, muted: desired };
            } catch (err) {
                if (err instanceof error.ElementClickInterceptedError || err instanceof error.StaleElementReferenceError ||
                    err instanceof error.ElementNotInteractableError) continue;
                throw err;
            }
        }
    } catch {}
    // Muting the media element directly does not affect playback or counting.
    await driver.executeScript((value) => {
        const video = document.querySelector('video');
        if (video) video.muted = value;
    }, desired);
    const after = await readVideoState(driver);
    return after && Boolean(after.muted) === desired
        ? { ok: true, muted: desired }
        : { ok: false, muted: after ? after.muted : null, reason: 'Could not change mute state' };
}

module.exports = {
    QUALITY_CHOICES,
    normalizeQuality,
    qualityOptionLabel,
    matchQualityOption,
    pickQualityOption,
    setSessionQuality,
    setSessionMuted,
    readVideoState,
};
