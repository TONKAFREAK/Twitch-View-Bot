const test = require('node:test');
const assert = require('node:assert/strict');
const {
    renderDashboard,
    renderSettings,
    renderHelp,
    renderModal,
    renderBanner,
    renderSetup,
    statusBadge,
    formatMB,
    formatDuration,
    stripAnsi,
    SETTINGS_FIELDS,
} = require('../src/tui');
const { normalizeConfig } = require('../src/config');
const { TerminalSetup } = require('../src/ui/terminalSetup');

const snapshot = {
    channel: 'fixture_channel',
    viewerCount: 7,
    sessions: [
        {
            id: 1,
            status: 'playing',
            reason: 'Channel video advanced across multiple samples',
            quality: '160p',
            desiredQuality: '160p',
            muted: true,
            audioOnly: true,
            proxy: null,
            proxyLabel: 'https://www.croxyproxy.com/',
            checking: false,
            addedAt: Date.now() - 65000,
            playSince: Date.now() - 60000,
            video: { time: 58.4, paused: false, frames: 1234, width: 284, height: 160 },
        },
        {
            id: 2,
            status: 'unverified',
            reason: 'Player is paused',
            quality: 'auto',
            desiredQuality: 'auto',
            muted: false,
            audioOnly: false,
            proxy: 'socks5://127.0.0.1:1080',
            proxyLabel: 'socks5://127.0.0.1:1080',
            checking: false,
            addedAt: Date.now() - 5000,
            playSince: null,
            video: { time: 0, paused: true, frames: 0, width: 1280, height: 720 },
        },
    ],
    counts: { total: 2, playing: 1, unverified: 1, blocked: 0, failed: 0 },
    resources: {
        nodeRssMB: 95,
        estimatedAppMB: 650,
        memoryLimitMB: 4096,
        systemTotalMB: 16384,
        systemFreeMB: 9000,
        cpuPercent: 23,
        sessions: 2,
        maxSessions: 20,
        browsers: 1,
    },
    logs: [
        { time: new Date().toISOString(), level: 'info', message: 'Session 1 PLAYING: Video advancing' },
        { time: new Date().toISOString(), level: 'warn', message: 'Quality skipped; keeping Auto' },
    ],
    config: normalizeConfig({ channel: 'fixture_channel', limits: { memoryLimitMB: 8192 } }),
};

test('renderDashboard shows sessions, viewer count, resources, and key hints', () => {
    const lines = renderDashboard(snapshot, { selected: 0, statusUrl: 'http://127.0.0.1:4848' }, 120, 34);
    assert.ok(lines.length <= 34);
    const text = stripAnsi(lines.join('\n'));
    assert.match(text, /TWITCH VIEW BOT/);
    assert.match(text, /fixture_channel/);
    assert.match(text, /Twitch viewers 7/);
    assert.match(text, /PLAYING/);
    assert.match(text, /UNVERIFIED/);
    assert.match(text, /#1/);
    assert.match(text, /#2/);
    assert.match(text, /160p/);
    assert.match(text, /socks5:\/\/127\.0\.0\.1:1080/);
    assert.match(text, /RAM/);
    assert.match(text, /650 MB/);
    assert.match(text, /http:\/\/127\.0\.0\.1:4848/);
    assert.match(text, /\[a\] add/);
    assert.equal(lines.every((line) => stripAnsi(line).length <= 120), true);
});

test('renderSettings lists editable configuration fields and current values', () => {
    const state = { settingsIndex: 0, configPath: 'config.json', message: '' };
    const lines = renderSettings(snapshot.config, state, 110, 30);
    const text = stripAnsi(lines.join('\n'));
    assert.match(text, /SETTINGS/);
    assert.match(text, /Twitch channel/);
    assert.match(text, /fixture_channel/);
    assert.match(text, /App memory limit/);
    assert.match(text, /Custom HTTP\/SOCKS proxies/);
    assert.ok(lines.length <= 30);
    assert.ok(SETTINGS_FIELDS.some((field) => field.path === 'limits.memoryLimitMB'));
    assert.ok(SETTINGS_FIELDS.some((field) => field.path === 'proxies'));
});

test('Tui applies settings, saves config, and renders dashboard/settings/help views', () => {
    const EventEmitter = require('node:events');
    const { Tui } = require('../src/tui');
    const { mergeConfig } = require('../src/config');
    const manager = new EventEmitter();
    manager.config = normalizeConfig({ channel: 'fixture_channel' });
    manager.getSnapshot = () => snapshot;
    manager.getSessionList = () => snapshot.sessions;
    manager.updateConfig = (patch) => { manager.config = normalizeConfig(mergeConfig(manager.config, patch)); return manager.config; };
    const saved = [];
    const tui = new Tui(manager, { configPath: 'config.json', saveConfig: (cfg) => saved.push(cfg) });
    const originalWrite = process.stdout.write;
    process.stdout.write = () => true;
    try {
        tui.start();
        tui.handleInput('s');
        assert.equal(tui.state.view, 'settings');
        // Field 0 is the channel text field: opens a prompt modal.
        tui.handleSettingsInput('\r', false, false);
        assert.equal(tui.state.modal.type, 'prompt');
        tui.handleModalInput('\x7f'.repeat(20));
        tui.handleModalInput('new_channel');
        tui.handleModalInput('\r');
        assert.equal(tui.state.modal, null);
        assert.equal(manager.config.channel, 'new_channel');
        assert.equal(saved.length, 1);
        // Toggle a boolean setting (find 480p? quality is choice: cycle it).
        const qualityIndex = SETTINGS_FIELDS.findIndex((field) => field.path === 'quality');
        tui.state.settingsIndex = qualityIndex;
        tui.handleSettingsInput('\r', false, false);
        assert.notEqual(manager.config.quality, 'auto');
        tui.state.view = 'dashboard';
        tui.render();
        tui.state.view = 'help';
        tui.render();
        tui.handleInput('x');
        assert.equal(tui.state.view, 'dashboard');
    } finally {
        process.stdout.write = originalWrite;
        tui.stop();
    }
});

test('terminal banner renders the TONKA art and Discord support lines', () => {
    let plain = '';
    const { printBanner, TONKA_BANNER } = require('../src/cli');
    printBanner({ write: (text) => { plain += text; } });
    const plainText = stripAnsi(plain);
    assert.match(plainText, /If you encounter any issues with the code, feel free to join my Discord for support\./);
    assert.match(plainText, /https:\/\/discord\.gg\/HVpmQWMs8F/);
    assert.match(TONKA_BANNER, /██/);
    const lines = renderBanner(100, 34);
    assert.equal(lines.length, 34);
    assert.ok(lines.every((line) => stripAnsi(line).length <= 100));
    const frame = stripAnsi(lines.join('\n'));
    assert.match(frame, /If you encounter any issues with the code/);
    assert.match(frame, /https:\/\/discord\.gg\/HVpmQWMs8F/);
    assert.ok(lines.some((line) => line.includes('\x1b[38;2;232;38;48m')), 'banner is drawn in red');
});

test('Tui shows the banner splash on a TTY and dismisses it on input', () => {
    const EventEmitter = require('node:events');
    const { Tui } = require('../src/tui');
    const manager = new EventEmitter();
    manager.config = normalizeConfig({ channel: 'fixture_channel' });
    manager.getSnapshot = () => snapshot;
    manager.getSessionList = () => snapshot.sessions;
    manager.updateConfig = () => manager.config;
    const tui = new Tui(manager, { configPath: 'config.json', splash: true });
    const originalWrite = process.stdout.write;
    const originalIsTTY = process.stdout.isTTY;
    let output = '';
    try {
        Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
        process.stdout.write = (chunk) => { output += chunk; return true; };
        tui.start();
        const splashText = stripAnsi(output);
        assert.match(splashText, /If you encounter any issues with the code/);
        assert.match(splashText, /https:\/\/discord\.gg\/HVpmQWMs8F/);
        assert.equal(tui.splash, true);
        output = '';
        tui.handleInput('s');
        assert.equal(tui.splash, false);
        tui.render();
        assert.match(stripAnsi(output), /SETTINGS/);
    } finally {
        process.stdout.write = originalWrite;
        Object.defineProperty(process.stdout, 'isTTY', { value: originalIsTTY, configurable: true });
        tui.stop();
    }
});

test('help, modal, and small formatters render without errors', () => {
    const help = stripAnsi(renderHelp(100, 30).join('\n'));
    assert.match(help, /SESSIONS/);
    assert.match(help, /HOW VIEWERS ARE COUNTED/);
    assert.match(help, /audio-only/i);
    const modal = stripAnsi(renderModal({ type: 'prompt', title: 'ADD SESSIONS', label: 'How many?', value: '3' }, 100).join('\n'));
    assert.match(modal, /ADD SESSIONS/);
    assert.match(modal, /How many\?/);
    assert.match(modal, /› 3/);
    assert.match(stripAnsi(statusBadge('playing')), /PLAYING/);
    assert.equal(formatMB(2048), '2.00 GB');
    assert.equal(formatMB(512), '512 MB');
    assert.equal(formatDuration(125000), '02:05');
    assert.equal(formatDuration(3725000), '1h 02m');
});

test('terminal setup renders the Add proxies stage after the session count', async () => {
    const setup = await TerminalSetup.open({
        history: { async read() { return []; }, async save() { return true; } },
        channel: 'fixture',
        sessions: 20,
        proxies: ['http://127.0.0.1:8080'],
    });
    setup.submit('#1');
    setup.submit('20');
    const frame = stripAnsi(renderSetup(setup, 100, 30).join('\n'));
    assert.match(frame, /Add proxies/);
    assert.match(frame, /fixture/);
    assert.match(frame, /20 sessions/);
    assert.match(frame, /Proxies/);
    assert.match(frame, /http:\/\/127\.0\.0\.1:8080/);
    assert.match(frame, /~7 proxies for 20 sessions/);
});

test('TUI setup input accepts pasted proxy lines and submits them with the choice', async () => {
    const { EventEmitter } = require('node:events');
    const { Tui } = require('../src/tui');
    const manager = new EventEmitter();
    manager.config = normalizeConfig({ channel: 'fixture_channel' });
    const setup = await TerminalSetup.open({
        history: { async read() { return []; }, async save() { return true; } },
        channel: '',
        sessions: 2,
        proxies: [],
    });
    const picked = [];
    const tui = new Tui(manager, { configPath: 'config.json' });
    tui.scheduleRender = () => {};
    tui.state.modal = { type: 'setup', setup, onSubmit: (choice) => picked.push(choice) };
    await tui.handleSetupInput('fixture_channel');
    await tui.handleSetupInput('\r');
    assert.equal(setup.stage, 'count');
    await tui.handleSetupInput('2');
    await tui.handleSetupInput('\r');
    assert.equal(setup.stage, 'proxies');
    await tui.handleSetupInput('\x1b[200~http://127.0.0.1:8080\r\nsocks5://127.0.0.1:1080\x1b[201~');
    assert.equal(picked.length, 0);
    assert.match(setup.value, /http:\/\/127\.0\.0\.1:8080 socks5:\/\/127\.0\.0\.1:1080/);
    await tui.handleSetupInput('\r');
    assert.equal(picked.length, 1);
    assert.deepEqual(picked[0], {
        channel: 'fixture_channel',
        count: 2,
        proxies: ['http://127.0.0.1:8080', 'socks5://127.0.0.1:1080'],
    });
});
