const { By, error } = require('selenium-webdriver');
const { samplePlayback } = require('./playback');

const GATE_SELECTORS = [
    '[data-a-target="content-classification-gate-overlay-start-watching-button"]',
    '[aria-label="Dismiss content classification notice"]',
].join(', ');

// Mature/content-classified channels can show a "Start Watching" gate or a
// content classification notice. Real viewers accept these before watching.
async function acceptContentGate(driver) {
    let clicked = false;
    let buttons;
    try {
        buttons = await driver.findElements(By.css(GATE_SELECTORS));
    } catch (err) {
        if (err instanceof error.NoSuchWindowError || err instanceof error.NoSuchElementError) return false;
        throw err;
    }
    for (const button of buttons) {
        try {
            if (!(await button.isDisplayed()) || !(await button.isEnabled())) continue;
            await button.click();
            clicked = true;
        } catch (err) {
            if (err instanceof error.ElementClickInterceptedError || err instanceof error.StaleElementReferenceError ||
                err instanceof error.ElementNotInteractableError || err instanceof error.NoSuchElementError) {
                continue;
            }
            throw err;
        }
    }
    return clicked;
}

function findPlayButtons(video) {
    const player = video.closest('[data-a-target="video-player"], .video-player') || document;
    return [...player.querySelectorAll('button, [role="button"]')].filter((button) => {
        const target = button.getAttribute('data-a-target');
        const label = (button.getAttribute('aria-label') || button.getAttribute('title') || button.textContent || '').trim();
        // Never toggle a control that is still labelled Pause while the UI is
        // catching up with a paused video.
        if (/^pause\b/i.test(label)) return false;
        return ['player-play-pause-button', 'player-overlay-play-button'].includes(target) ||
            /^play(?: video| stream)?(?:\s*\([^)]*\))?$/i.test(label);
    });
}

// Fallback for when Twitch's player does not start on its own. Real viewers
// click the player's Play control; this uses a WebDriver click so the browser
// treats it as a trusted user gesture, and never calls media.play() directly.
async function clickPlayButton(driver, channel, { timeoutMs = 15000, pollMs = 500 } = {}) {
    const deadline = Date.now() + timeoutMs;
    let result = { clicked: false, status: 'unverified', reason: 'No Play button found for the requested channel' };
    let gateClicks = 0;
    do {
        try {
            const accepted = await acceptContentGate(driver).catch(() => false);
            if (accepted && gateClicks < 3) {
                gateClicks++;
                await new Promise((resolve) => setTimeout(resolve, 600));
                continue;
            }
            const snapshot = await samplePlayback(driver, channel);
            if (snapshot.issues.length) {
                const issue = snapshot.issues.find((item) => item.status === 'failed') || snapshot.issues[0];
                result = { clicked: false, ...issue };
            } else if (snapshot.videos.length === 1) {
                const video = snapshot.videos[0];
                if (!video.paused && video.readyState >= 2) return { clicked: true };
                for (const frame of video.framePath) await driver.switchTo().frame(frame);
                await driver.executeScript((element) => {
                    element.autoplay = false;
                    element.pause();
                    element.scrollIntoView({ block: 'center' });
                }, video.element);
                await driver.actions({ async: true }).move({ origin: video.element }).perform();
                // Twitch hides its control bar until the pointer moves over the player.
                await new Promise((resolve) => setTimeout(resolve, 250));
                const buttons = await driver.executeScript(findPlayButtons, video.element);
                result = { clicked: false, status: 'unverified', reason: 'No visible, enabled Play button found for the requested channel' };
                for (const button of buttons) {
                    if (!(await button.isDisplayed()) || !(await button.isEnabled())) continue;
                    try {
                        // WebDriver generates the real button click. No JS
                        // click() or media.play() fallback is used here.
                        await button.click();
                    } catch (err) {
                        if (err instanceof error.ElementClickInterceptedError) {
                            result = { clicked: false, status: 'blocked', reason: 'Play button is covered by another element' };
                            continue;
                        }
                        if (err instanceof error.StaleElementReferenceError || err instanceof error.ElementNotInteractableError ||
                            err instanceof error.MoveTargetOutOfBoundsError) {
                            result = { clicked: false, status: 'unverified', reason: 'Player controls changed or are not interactable yet' };
                            continue;
                        }
                        throw err;
                    }
                    await new Promise((resolve) => setTimeout(resolve, 300));
                    const state = await driver.executeScript((element) => ({
                        paused: element.paused,
                        readyState: element.readyState,
                    }), video.element);
                    if (!state.paused) return { clicked: true };
                    result = { clicked: false, status: 'unverified', reason: 'Play button clicked but playback has not started yet' };
                }
                // Twitch also toggles playback when a viewer clicks the video
                // surface. Use a trusted WebDriver click on the video element
                // itself if the control bar is hidden or unresponsive.
                if (result.status !== 'blocked') {
                    try {
                        await video.element.click();
                        await new Promise((resolve) => setTimeout(resolve, 300));
                        const state = await driver.executeScript((element) => ({ paused: element.paused }), video.element);
                        if (!state.paused) return { clicked: true };
                        result = { clicked: false, status: 'unverified', reason: 'Clicked the player but playback has not started yet' };
                    } catch (err) {
                        if (err instanceof error.ElementClickInterceptedError) {
                            result = { clicked: false, status: 'blocked', reason: 'Player is covered by another element' };
                        } else if (err instanceof error.StaleElementReferenceError || err instanceof error.ElementNotInteractableError ||
                            err instanceof error.MoveTargetOutOfBoundsError) {
                            result = { clicked: false, status: 'unverified', reason: 'Player is not interactable yet' };
                        } else {
                            throw err;
                        }
                    }
                }
            } else {
                result = { clicked: false, status: 'unverified', reason: snapshot.videos.length > 1
                    ? 'Multiple candidate players found; Play button is ambiguous'
                    : 'No identifiable player for the requested channel' };
            }
        } catch (err) {
            if (err instanceof error.ElementClickInterceptedError) {
                result = { clicked: false, status: 'blocked', reason: 'Play button is covered by another element' };
            } else if (err instanceof error.StaleElementReferenceError || err instanceof error.NoSuchFrameError ||
                err instanceof error.ElementNotInteractableError || err instanceof error.MoveTargetOutOfBoundsError) {
                result = { clicked: false, status: 'unverified', reason: 'Player controls changed or are not interactable yet' };
            } else {
                throw err;
            }
        } finally {
            await driver.switchTo().defaultContent();
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, remaining)));
    } while (Date.now() <= deadline);
    return result;
}

module.exports = { clickPlayButton, findPlayButtons, acceptContentGate };
