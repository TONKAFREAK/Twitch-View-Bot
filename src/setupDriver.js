const { Builder } = require('selenium-webdriver');
const chrome = require('selenium-webdriver/chrome');
const fs = require('fs');
const path = require('path');
const { normalizeProxyUrl } = require('./proxyUtils');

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
    options.addArguments('--disable-features=Translate,BackForwardCache,MediaRouter,OptimizationHints');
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
    if (proxy) {
        options.addArguments(`--proxy-server=${proxy.chromeArg}`);
        // Route even loopback traffic through the configured proxy so local
        // proxy tests and localhost targets use the injected proxy as well.
        options.addArguments('--proxy-bypass-list=<-loopback>');
    }

    if (!useGPU) {
        // Software video decoding is required for Twitch playback in headless
        // mode, so only disable GPU compositing here.
        options.addArguments('--disable-gpu');
    }
    options.addExtensions(path.join(__dirname, 'extension', 'adblocker.crx'));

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

    try {
        return await new Builder()
            .forBrowser('chrome')
            .setChromeOptions(options)
            .setChromeService(service)
            .build();
    } catch (error) {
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
}

module.exports = setupDriver;
