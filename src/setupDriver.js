const { Builder } = require('selenium-webdriver');
const chrome = require('selenium-webdriver/chrome');
const fs = require('fs');
const path = require('path');
const { normalizeProxyUrl } = require('./proxyUtils');
const { startAuthProxyRelay } = require('./authProxyRelay');

let normalUserAgentPromise = null;

function buildChrome(options, service) {
    return new Builder()
        .forBrowser('chrome')
        .setChromeOptions(options)
        .setChromeService(service)
        .build();
}

function fallbackUserAgent() {
    if (process.platform === 'darwin') {
        return 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36';
    }
    if (process.platform === 'linux') {
        return 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36';
    }
    return 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36';
}

// New headless Chrome identifies itself as HeadlessChrome in the User-Agent
// string. Twitch does not count viewers whose UA advertises headless mode.
// A --user-agent launch switch fixes the UA while keeping client hints
// (Sec-CH-UA) and navigator.userAgentData intact, unlike a BiDi/CDP override.
// Read the real version/platform once, then reuse it for every browser.
async function resolveNormalUserAgent() {
    if (!normalUserAgentPromise) {
        normalUserAgentPromise = (async () => {
            let probe;
            try {
                const options = new chrome.Options();
                options.addArguments('--headless', '--no-first-run', '--no-default-browser-check', '--lang=en-US');
                options.addArguments('--mute-audio');
                const service = new chrome.ServiceBuilder().addArguments('--log-level=OFF');
                probe = await buildChrome(options, service);
                const ua = await probe.executeScript('return navigator.userAgent');
                if (typeof ua === 'string' && ua.trim()) {
                    return ua.replace(/HeadlessChrome/gi, 'Chrome');
                }
            } catch {
                // Fall back to a generic desktop Chrome UA below.
            } finally {
                try { await probe?.quit(); } catch {}
            }
            return fallbackUserAgent();
        })();
    }
    return normalUserAgentPromise;
}

async function setupDriver(useGPU, config = {}) {
    const options = new chrome.Options();
    options.enableBidi();

    options.addArguments('--headless');
    options.addArguments('--window-size=1280,800');
    options.addArguments('--disable-dev-shm-usage');
    options.addArguments('--mute-audio');
    options.addArguments('--log-level=3');
    // Behave like a normal Chrome viewer: allow Twitch autoplay, keep
    // background-tab playback running, and hide automation switches.
    options.addArguments('--autoplay-policy=no-user-gesture-required');
    options.addArguments('--disable-background-timer-throttling');
    options.addArguments('--disable-backgrounding-occluded-windows');
    options.addArguments('--disable-renderer-backgrounding');
    options.addArguments('--disable-blink-features=AutomationControlled');
    options.addArguments('--lang=en-US');
    // Trim background browser services that are not needed for watching a stream.
    options.addArguments('--disable-background-networking');
    options.addArguments('--disable-sync');
    options.addArguments('--metrics-recording-only');
    options.addArguments('--no-first-run');
    options.addArguments('--no-default-browser-check');
    options.addArguments('--disable-component-update');
    options.addArguments('--disable-default-apps');
    options.addArguments('--disable-extensions');
    options.addArguments('--no-pings');
    options.addArguments('--disable-breakpad');
    options.addArguments('--disable-crash-reporter');
    options.addArguments('--disable-domain-reliability');
    options.addArguments('--disable-client-side-phishing-detection');
    options.addArguments('--disable-features=Translate,BackForwardCache,MediaRouter,OptimizationHints');
    if (config.optimizations?.blockImages) {
        // Skip image decoding/compositing as well as image downloads.
        options.addArguments('--blink-settings=imagesEnabled=false');
    }
    try {
        options.excludeSwitches('enable-automation');
    } catch {
        // Older Chrome builds do not expose this switch; harmless to skip.
    }

    const heapMB = Number(config.limits?.perSessionHeapMB);
    if (Number.isFinite(heapMB) && heapMB >= 64) {
        // Caps each renderer's V8 heap so one heavy page cannot grow without bound.
        options.addArguments(`--js-flags=--max-old-space-size=${Math.round(heapMB)}`);
    }

    const proxy = normalizeProxyUrl(config.proxy);
    let proxyRelay = null;
    if (proxy) {
        let chromeProxy = proxy.chromeArg;
        if (proxy.hasCredentials) {
            proxyRelay = await startAuthProxyRelay(proxy);
            chromeProxy = proxyRelay.url;
        }
        options.addArguments(`--proxy-server=${chromeProxy}`);
        // Route even loopback traffic through the configured proxy so local
        // proxy tests and localhost targets use the injected proxy as well.
        options.addArguments('--proxy-bypass-list=<-loopback>');
    }

    if (!useGPU) {
        // Software video decoding is required for Twitch playback in headless
        // mode, so only disable GPU compositing here.
        options.addArguments('--disable-gpu');
    }
    // Do not load the bundled adblocker extension. It also blocks Twitch's
    // Spade and player telemetry endpoints (player.stats.live-video.net,
    // spade.twitch.tv); Twitch needs those beacons to count a viewer.
    // Optimization blocking is handled by the stream bridge instead.

    options.setAcceptInsecureCerts(true);

    const logPath = path.join(__dirname, '..', 'chromedriver.log');
    const service = new chrome.ServiceBuilder()
        .loggingTo(logPath)
        .enableChromeLogging();
    if (process.env.CHROMEDRIVER_VERBOSE === '1') {
        service.enableVerboseLogging();
    } else {
        service.addArguments('--log-level=WARNING');
    }

    const userAgent = await resolveNormalUserAgent();
    if (userAgent) options.addArguments(`--user-agent=${userAgent}`);

    let driver;
    try {
        driver = await buildChrome(options, service);
    } catch (error) {
        if (proxyRelay) await proxyRelay.close().catch(() => {});
        error.message += `\nChromeDriver startup log: ${logPath}`;
        let log = '';
        try {
            log = fs.readFileSync(logPath, 'utf8');
        } catch {
            // The service may have failed before creating its log.
        }
        if (process.platform === 'linux' && log.includes('No usable sandbox!')) {
            error.message += '\nChrome could not initialize its sandbox. On Ubuntu with Selenium-managed Chrome, run: bash scripts/allow-selenium-chrome.sh (see README.MD).';
        }
        throw error;
    }

    if (proxyRelay) {
        const quit = driver.quit.bind(driver);
        driver.quit = async () => {
            try { await quit(); } finally { await proxyRelay.close().catch(() => {}); }
        };
    }

    return driver;
}

module.exports = setupDriver;
