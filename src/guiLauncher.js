const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function findBrowserExecutable() {
    const env = process.env;
    const candidates = [];
    if (process.platform === 'win32') {
        if (env.CHROME_PATH) candidates.push(env.CHROME_PATH);
        const pf = env.PROGRAMFILES || 'C:\\Program Files';
        const pf86 = env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)';
        const local = env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
        candidates.push(
            path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
            path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
            path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
            path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
            path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
            path.join(local, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        );
    } else if (process.platform === 'darwin') {
        if (env.CHROME_PATH) candidates.push(env.CHROME_PATH);
        candidates.push(
            '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
            '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
            '/Applications/Chromium.app/Contents/MacOS/Chromium',
        );
    } else {
        if (env.CHROME_PATH) candidates.push(env.CHROME_PATH);
        candidates.push(
            '/usr/bin/google-chrome',
            '/usr/bin/google-chrome-stable',
            '/usr/bin/chromium',
            '/usr/bin/chromium-browser',
            '/usr/bin/microsoft-edge',
            '/snap/bin/chromium',
        );
    }
    for (const candidate of candidates) {
        try {
            if (candidate && fs.existsSync(candidate)) return candidate;
        } catch {}
    }
    return null;
}

// The optional desktop package owns the native caption buttons. Keep its
// lifetime tied to this launch and preserve the browser launcher's contract.
function launchDesktopWindow(url) {
    if (!['win32', 'linux'].includes(process.platform)) return null;
    const desktop = path.join(__dirname, 'gui', 'desktop');
    const runtime = path.join(desktop, 'node_modules', 'electron');
    if (!fs.existsSync(runtime)) return null;
    try {
        const browser = require(runtime);
        if (!fs.existsSync(browser)) return null;
        const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tonka-desktop-'));
        const child = spawn(browser, [desktop, `--tonka-url=${url}`, `--user-data-dir=${profileDir}`], {
            stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        });
        return { mode: 'app', managed: true, browser, child, profileDir };
    } catch {
        return null;
    }
}

function launchGuiWindow(url) {
    const desktop = launchDesktopWindow(url);
    if (desktop) return desktop;

    const browser = findBrowserExecutable();
    if (browser) {
        let profileDir;
        try {
            profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'twitch-view-bot-gui-'));
        } catch {
            profileDir = path.join(os.tmpdir(), 'twitch-view-bot-gui');
        }
        const args = [
            `--app=${url}`,
            '--window-size=1440,920',
            `--user-data-dir=${profileDir}`,
            '--no-first-run',
            '--no-default-browser-check',
            '--disable-sync',
            '--disable-features=Translate',
        ];
        try {
            const child = spawn(browser, args, { detached: true, stdio: 'ignore' });
            child.unref();
            return { mode: 'app', managed: false, browser, child, profileDir };
        } catch {
            // Fall back to the system browser below.
        }
    }
    try {
        let child;
        if (process.platform === 'win32') {
            child = spawn(process.env.COMSPEC || 'cmd.exe', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true });
        } else if (process.platform === 'darwin') {
            child = spawn('open', [url], { detached: true, stdio: 'ignore' });
        } else {
            child = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
        }
        child.unref();
        return { mode: 'browser', managed: false, browser: null, child, profileDir: null };
    } catch {
        return { mode: 'none', managed: false, browser: null, child: null, profileDir: null };
    }
}

module.exports = { launchGuiWindow, findBrowserExecutable };
