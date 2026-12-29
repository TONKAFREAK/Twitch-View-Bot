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
    assert.match(text, /Tonka ViewBot/);
    assert.match(text, /fixture_channel/);
    assert.match(text, /7 viewers/);
    assert.match(text, /Playing 1/);
    assert.match(text, /Unverified 1/);
    assert.match(text, /Session #1/);
    assert.match(text, /160p/);
    const next = stripAnsi(renderDashboard(snapshot, { selected: 1 }, 120, 34).join('\n'));
    assert.match(next, /Session #2/);
    assert.match(next, /socks5:\/\/127\.0\.0\.1:1080/);
    assert.doesNotMatch(text, /socks5:/);
    assert.ok(text.indexOf('Quality skipped') < text.indexOf('Video advancing'));
    assert.match(text, /RAM/);
    assert.match(text, /650 MB/);
    assert.match(text, /http:\/\/127\.0\.0\.1:4848/);
    assert.match(text, / a +Add/);
    assert.equal(lines.every((line) => stripAnsi(line).length <= 120), true);
});

test('renderSettings lists editable configuration fields and current values', () => {
    const state = { settingsIndex: 0, configPath: 'config.json', message: '' };
    const lines = renderSettings(snapshot.config, state, 110, 30);
    const text = stripAnsi(lines.join('\n'));
    assert.match(text, /Settings/);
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
        assert.match(stripAnsi(output), /Settings/);
    } finally {
        process.stdout.write = originalWrite;
        Object.defineProperty(process.stdout, 'isTTY', { value: originalIsTTY, configurable: true });
        tui.stop();
    }
});

test('help, modal, and small formatters render without errors', () => {
    const help = stripAnsi(renderHelp(100, 30).join('\n'));
    assert.match(help, /Keyboard shortcuts/);
    assert.match(help, /Select a session/);
    assert.match(help, /Viewer count/);
    assert.match(help, /audio-only/i);
    const modal = stripAnsi(renderModal({ type: 'prompt', title: 'ADD SESSIONS', label: 'How many?', value: '3' }, 100).join('\n'));
    assert.match(modal, /ADD SESSIONS/);
    assert.match(modal, /How many\?/);
    assert.match(modal, /3▏/);
    assert.match(stripAnsi(statusBadge('playing')), /Playing/);
    assert.equal(formatMB(2048), '2.00 GB');
    assert.equal(formatMB(512), '512 MB');
    assert.equal(formatDuration(125000), '02:05');
    assert.equal(formatDuration(3725000), '1h 02m');
});

test('layout fits the terminal and keeps long lists scrolled to the selection', () => {
    const { default: stringWidth } = require('string-width');
    const many = Array.from({ length: 350 }, (_, i) => ({ ...snapshot.sessions[i % 2], id: i + 1 }));
    const crowded = { ...snapshot, sessions: many, channel: '夜の放送 ' + '☆'.repeat(200) };
    for (const [width, height] of [[34, 13], [48, 15], [80, 24], [110, 27], [140, 40]]) {
        const lines = renderDashboard(crowded, { selected: 349 }, width, height).map(stripAnsi);
        assert.equal(lines.length, height);
        assert.ok(lines.every(line => stringWidth(line) === width));
        assert.match(lines.join('\n'), /#350/);
        assert.match(lines.join('\n'), /\[■\]/);
        assert.match(lines.at(-1), /Help/);
        const last = renderSettings(snapshot.config, { settingsIndex: SETTINGS_FIELDS.length - 1 }, width, height);
        assert.match(stripAnsi(last.join('\n')), /› Status server/);
        assert.ok(last.every(line => stringWidth(stripAnsi(line)) <= width));
    }
});

test('layout handles empty data, narrow prompts and untrusted terminal control characters', () => {
    const channel = '\x1b[2Jnightwatch\n\x1b]0;malicious\x07';
    const lines = renderDashboard({ channel }, { selected: 0 }, 80, 24);
    assert.ok(!lines.join('').includes('\x1b[2J'));
    assert.ok(!lines.join('').includes('\x1b]0;'));
    const text = stripAnsi(lines.join('\n'));
    assert.match(text, /nightwatch/);
    assert.match(text, /No sessions yet/);
    assert.match(text, /No activity yet/);
    assert.doesNotMatch(text, /undefined|NaN/);
    const modal = renderModal({ title: 'Edit', type: 'prompt', value: 'a'.repeat(60) + 'tail' }, 30);
    assert.match(stripAnsi(modal.join('\n')), /…a+tail▏/);
    assert.ok(modal.every(line => stripAnsi(line).length <= 30));
});

test('stopping while the asynchronous renderer loads releases it without drawing', async () => {
    const { EventEmitter } = require('node:events');
    const { Tui } = require('../src/tui');
    const manager = new EventEmitter();
    let finish, disposed = 0;
    const tui = new Tui(manager, {
        splash: false,
        createScreen: () => new Promise(resolve => { finish = resolve; }),
    });
    const started = tui.start();
    tui.stop();
    finish({ destroy: () => disposed++, draw: () => assert.fail('closed screen was drawn') });
    await started;
    assert.equal(disposed, 1);
    assert.equal(tui.screen, null);
    assert.deepEqual(manager.eventNames(), []);
});

test('OpenTUI renders the GUI colors, reacts to keys, resizes and releases its renderer', async t => {
    const { nativeSupported, bindOpenTui } = require('../src/ui/terminalScreen');
    if (!nativeSupported()) return t.skip('OpenTUI needs Node 26.4+');
    try { require.resolve('@opentui/core'); } catch { return t.skip('Optional native dependency not installed'); }
    const core = await import('@opentui/core');
    const { createTestRenderer } = await import('@opentui/core/testing');
    const { EventEmitter } = require('node:events');
    const { Tui } = require('../src/tui');
    const manager = Object.assign(new EventEmitter(), {
        config: snapshot.config, getSnapshot: () => snapshot, getSessionList: () => snapshot.sessions,
    });
    const testScreen = await createTestRenderer({ width: 108, height: 30, useKittyKeyboard: null });
    const { renderer, mockInput, captureCharFrame, captureSpans, renderOnce, resize } = testScreen;
    const tui = new Tui(manager, {
        splash: false, createScreen: async events => bindOpenTui(core, renderer, events),
    });
    const draw = async () => { tui.render(); await renderOnce(); return captureCharFrame(); };
    try {
        await tui.start();
        assert.match(await draw(), /Session #1/);
        const header = captureSpans().lines[0].spans.find(part => part.text.includes('Tonka'));
        assert.deepEqual(header.fg.toInts().slice(0, 3), [240, 240, 240]);
        assert.deepEqual(header.bg.toInts().slice(0, 3), [28, 28, 28]);
        await mockInput.pasteBracketedText('s');
        assert.equal(tui.state.view, 'dashboard');
        mockInput.pressArrow('down');
        assert.match(await draw(), /Session #2/);
        resize(60, 18);
        await renderOnce();
        assert.equal(captureSpans().cols, 60);
        assert.equal(captureSpans().rows, 18);
        assert.match(captureCharFrame(), /#2/);
        mockInput.pressKey('s');
        assert.match(await draw(), /Playback defaults/);
        mockInput.pressKey('s');
        mockInput.pressKey('h');
        assert.match(await draw(), /Keyboard shortcuts/);
        mockInput.pressKey('h');
        resize(100, 30);
        await tui.openSetup({
            channel: 'nightwatch', sessions: 0, output: { isTTY: false },
            history: { read: async () => [], save: async () => assert.fail('unexpected write') },
            onSubmit: () => assert.fail('unexpected submit'),
        });
        assert.match(await draw(), /Choose a streamer/);
        assert.match(captureCharFrame(), /Recent streamers/);
        const colors = captureSpans().lines.flatMap(line => line.spans.map(part => part.fg.toInts().slice(0, 3).join(',')));
        assert.ok(colors.includes('238,132,150') && colors.includes('134,194,155'));
        await mockInput.pasteBracketedText('sample_channel');
        assert.match(await draw(), /sample_channel▏/);
        mockInput.pressEnter();
        assert.match(await draw(), /Number of sessions/);
        mockInput.pressCtrlC();
        assert.equal(tui.closed, true);
        assert.equal(renderer.isDestroyed, true);
        assert.deepEqual(manager.eventNames(), []);
    } finally {
        tui.stop();
        await testScreen.dispose();
    }
});

// Capturing the model misses this regression. A subprocess writing to the
// console scrolls the real screen but leaves OpenTUI's cell cache intact.
for (const mode of ['OpenTUI', 'ANSI']) {
    test(mode + ' repaints the whole terminal after unrelated output and on view changes', async t => {
        const { PassThrough } = require('node:stream');
        const { EventEmitter } = require('node:events');
        const { Tui } = require('../src/tui');
        const { ansiScreen, openTuiScreen, nativeSupported } = require('../src/ui/terminalScreen');
        if (mode === 'OpenTUI') {
            if (!nativeSupported()) return t.skip('Native rendering unavailable');
            try { require.resolve('@opentui/core'); } catch { return t.skip('Optional native dependency not installed'); }
        }
        t.mock.timers.enable({ apis: ['setInterval'] });
        const stdin = new PassThrough();
        const stdout = Object.assign(new PassThrough(), { columns: 80, rows: 24 });
        let output = '';
        stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
        const manager = Object.assign(new EventEmitter(), {
            config: snapshot.config,
            getSnapshot: () => snapshot,
            getSessionList: () => snapshot.sessions,
        });
        const open = mode === 'OpenTUI' ? openTuiScreen : ansiScreen;
        const tui = new Tui(manager, {
            splash: false, createScreen: async events => open(events, { stdin, stdout }),
        });
        const checkFrame = async (content, action) => {
            await tui.screen.idle?.();
            const sent = stripAnsi(output);
            const heading = tui.state.modal?.title || 'Tonka ViewBot';
            assert.ok(sent.includes(heading), 'missing heading on ' + tui.state.view);
            assert.ok(sent.includes(content), 'missing body on ' + tui.state.view);
            assert.ok(sent.includes(action), 'missing bottom row on ' + tui.state.view);
        };
        const paint = async (key, content, action) => {
            stdout.write('\r\nExternal diagnostic\r\n');
            output = '';
            if (key) {
                tui.handleInput(key);
                tui.render();
            } else {
                t.mock.timers.tick(500);
            }
            await checkFrame(content, action);
        };
        try {
            await tui.start();
            await tui.screen.idle?.();
            assert.ok(stripAnsi(output).includes('Tonka ViewBot'), 'initial frame');
            await paint('s', 'Playback defaults', 'Edit');
            await paint('\r', 'fixture_channel', 'Cancel');
            await paint('z', 'fixture_channelz', 'Cancel');
            await paint('\x1b', 'Playback defaults', 'Edit');
            await paint('j', 'Playback defaults', 'Edit');
            await paint('k', 'Playback defaults', 'Edit');
            tui.state.settingsIndex = SETTINGS_FIELDS.length - 1;
            await paint('', 'Status server port', 'Edit');
            await paint('', 'Status server port', 'Edit');
            await paint('j', 'Status server port', 'Edit'); // Already at the end.
            await paint('s', 'Activity', 'Select');
            await paint('j', 'Activity', 'Select');
            await paint('h', 'Keyboard shortcuts', 'Back');
            await paint('h', 'Activity', 'Select');
            for (const [columns, rows] of [[153, 45], [80, 24]]) {
                output = '';
                Object.assign(stdout, { columns, rows });
                stdout.emit('resize');
                const checkSize = () => assert.deepEqual([tui.screen.width, tui.screen.height], [columns, rows]);
                if (mode === 'OpenTUI') await t.waitFor(checkSize);
                else checkSize();
                await checkFrame('Activity', 'Select');
            }
        } finally {
            tui.stop();
            stdin.destroy();
            stdout.destroy();
        }
        assert.equal(stdout.listenerCount('resize'), 0);
    });
}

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
