const chalk = require("chalk");
const path = require("node:path");
const fs = require("node:fs");
const { promptQuestion, printSummary, printBanner } = require("./cli");
const { SessionManager } = require("./sessionManager");
const { createViewerCountMonitor } = require("./twitchViewerCount");
const { startStatusServer } = require("./statusServer");
const { loadConfig, saveConfig } = require("./config");
const { Tui } = require("./tui");
const { launchGuiWindow } = require("./guiLauncher");

const HELP = `
Twitch View Bot

Usage: node src/index.js [options]

Options:
  --channel <name>     Twitch channel to watch
  --sessions <n>       Number of sessions to start
  --quality <q>        auto | 160p | 360p | 480p | 720p | 1080p | source
  --proxy <url>        Custom HTTP/SOCKS proxy (repeatable, e.g. socks5://host:port)
  --gpu                Enable GPU compositing
  --config <path>      Config file path (default: ./config.json)
  -gui, --gui          Launch the desktop window (local GUI) instead of the TUI
  --no-tui             Use the classic plain terminal output instead of the TUI
  --help               Show this help

TUI keys:
  a add sessions · d remove · r reload · q quality · m mute · o audio-only
  s settings · h help · x remove all · Q quit
`;

function parseArgs(argv) {
    const args = {
        configPath: null,
        channel: null,
        sessions: null,
        quality: null,
        proxies: [],
        gpu: false,
        noTui: false,
        gui: false,
        help: false,
    };
    for (let i = 0; i < argv.length; i++) {
        const arg = String(argv[i]);
        if (arg === '-gui' || arg === '--gui' || arg === '-g') args.gui = true;
        else if (arg === '--no-tui' || arg === '--plain') args.noTui = true;
        else if (arg === '--help' || arg === '-h') args.help = true;
        else if (arg === '--gpu') args.gpu = true;
        else if (arg.startsWith('--config=')) args.configPath = arg.slice('--config='.length);
        else if (arg === '--config' && argv[i + 1]) args.configPath = argv[++i];
        else if (arg.startsWith('--channel=')) args.channel = arg.slice('--channel='.length);
        else if (arg === '--channel' && argv[i + 1]) args.channel = argv[++i];
        else if (arg.startsWith('--sessions=')) args.sessions = Number(arg.slice('--sessions='.length));
        else if (arg === '--sessions' && argv[i + 1]) args.sessions = Number(argv[++i]);
        else if (arg.startsWith('--quality=')) args.quality = arg.slice('--quality='.length);
        else if (arg === '--quality' && argv[i + 1]) args.quality = argv[++i];
        else if (arg.startsWith('--proxy=')) args.proxies.push(arg.slice('--proxy='.length));
        else if (arg === '--proxy' && argv[i + 1]) args.proxies.push(argv[++i]);
    }
    return args;
}

function sessionLine(session) {
    const color = session.status === 'playing' ? chalk.green
        : session.status === 'failed' ? chalk.red : chalk.yellow;
    const where = session.proxyLabel ? `${session.proxyLabel}${session.proxySite ? ` via ${session.proxySite}` : ''}` : session.proxySite || 'direct';
    return color(`Session ${session.id}: ${String(session.status || '').toUpperCase()} — ${session.reason || ''} (${where})`);
}

async function main(argv = process.argv.slice(2)) {
    const args = parseArgs(argv);
    if (args.help) {
        console.log(HELP);
        return;
    }
    const loaded = loadConfig(args.configPath);
    const configPath = loaded.path;
    const config = loaded.config;
    if (args.channel) config.channel = args.channel;
    if (args.sessions !== null && Number.isFinite(args.sessions)) config.sessions = Math.max(0, Math.floor(args.sessions));
    if (args.quality) config.quality = args.quality;
    if (args.proxies.length) config.proxies = [...new Set([...config.proxies, ...args.proxies])];
    if (args.gpu) config.useGPU = true;

    const manager = new SessionManager(config);
    let viewerMonitor = null;
    let viewerMonitorChannel = null;
    let viewerMonitorPending = null;
    let statusServer = null;
    let statusServerKey = '';
    let tui = null;
    let guiHandle = null;
    let guiMode = Boolean(args.gui);
    let guiSeen = false;
    let shutdownPromise = null;
    let lastPlainState = new Map();
    const guiDir = path.join(__dirname, 'gui');

    const syncViewerMonitor = async () => {
        const channel = manager.config.channel;
        if (!channel) return;
        if (viewerMonitor && viewerMonitorChannel === channel) return;
        if (viewerMonitorPending && viewerMonitorChannel === channel) return viewerMonitorPending;
        if (viewerMonitor) {
            try { viewerMonitor.close(); } catch {}
            viewerMonitor = null;
        }
        viewerMonitorChannel = channel;
        viewerMonitorPending = (async () => {
            try {
                const monitor = await createViewerCountMonitor(channel, (count) => manager.setViewerCount(count));
                if (viewerMonitorChannel !== channel) {
                    try { monitor?.close(); } catch {}
                    return;
                }
                if (monitor) {
                    viewerMonitor = monitor;
                    manager._log(`Monitoring Twitch viewer count for ${channel}`);
                }
            } catch {
                // Viewer count stream is best-effort; sessions still run normally.
            } finally {
                viewerMonitorPending = null;
            }
        })();
        return viewerMonitorPending;
    };

    const syncStatusServer = async () => {
        const cfg = manager.config.statusServer;
        const key = `${cfg.enabled}:${cfg.port}`;
        if (key === statusServerKey) return;
        statusServerKey = key;
        if (statusServer) {
            try { await statusServer.close(); } catch {}
            statusServer = null;
        }
        if (!cfg.enabled) {
            if (tui) { tui.state.statusUrl = null; tui.scheduleRender(); }
            return;
        }
        try {
            const server = await startStatusServer(manager, {
                port: cfg.port,
                guiDir,
                onConfigSave: (updated) => {
                    try { saveConfig(updated, configPath); } catch {}
                },
            });
            statusServer = server;
            manager._log(`Status stream: ${server.url}/status (JSON) and ${server.url}/events (SSE)`);
            if (tui) {
                tui.state.statusUrl = server.url;
                tui.scheduleRender();
            } else {
                console.log(chalk.cyan(`Status stream: ${server.url}/status (JSON) and ${server.url}/events (SSE)`));
            }
        } catch (err) {
            manager._log(`Status server unavailable: ${err.message}`, 'warn');
            statusServerKey = '';
        }
    };

    const shutdown = () => {
        if (!shutdownPromise) {
            shutdownPromise = (async () => {
                if (viewerMonitor) {
                    try { viewerMonitor.close(); } catch {}
                    viewerMonitor = null;
                }
                if (guiHandle) {
                    try {
                        if (guiHandle.child && !guiHandle.exitedByUs) {
                            guiHandle.exitedByUs = true;
                            try { guiHandle.child.kill(); } catch {}
                        }
                        if (guiHandle.profileDir) {
                            try { fs.rmSync(guiHandle.profileDir, { recursive: true, force: true }); } catch {}
                        }
                    } catch {}
                    guiHandle = null;
                }
                if (statusServer) {
                    try { await statusServer.close(); } catch {}
                    statusServer = null;
                }
                try { await manager.close(); } catch {}
            })();
        }
        return shutdownPromise;
    };

    manager.on('config', () => {
        syncViewerMonitor().catch(() => {});
        if (!guiMode) syncStatusServer().catch(() => {});
    });

    try {
        saveConfig(manager.config, configPath);
    } catch {
        // A read-only config location should not stop the bot.
    }

    if (guiMode) {
        const guiOptions = {
            guiDir,
            onConfigSave: (updated) => {
                try { saveConfig(updated, configPath); } catch {}
            },
            onShutdown: () => {
                shutdown().then(() => process.exit(0));
            },
            onRequest: () => { guiSeen = true; },
        };
        let started = false;
        const configuredPort = manager.config.statusServer.port || 0;
        try {
            statusServer = await startStatusServer(manager, { port: configuredPort, ...guiOptions });
            started = true;
        } catch (err) {
            manager._log(`Status port ${configuredPort} unavailable (${err.message}); using an automatic port`, 'warn');
        }
        if (!started) {
            statusServer = await startStatusServer(manager, { port: 0, ...guiOptions });
        }
        console.log(chalk.cyan(`GUI running at ${statusServer.url}`));
        console.log('Opening the app window. Close it or press Ctrl+C here to stop.');
        await syncViewerMonitor();
        guiHandle = launchGuiWindow(statusServer.url);
        if (guiHandle.mode === 'app' && guiHandle.child) {
            guiHandle.child.on('exit', () => {
                if (!guiSeen || guiHandle?.exitedByUs) return;
                shutdown().then(() => process.exit(0));
            });
        } else if (guiHandle.mode === 'browser') {
            console.log(chalk.yellow('Opened the GUI in your default browser. Press Ctrl+C here to stop.'));
        } else {
            console.log(chalk.yellow('No browser executable was found. Open the GUI URL above in any browser. Press Ctrl+C here to stop.'));
        }
        if (manager.config.channel) {
            const initial = args.sessions !== null ? Math.max(0, Math.floor(args.sessions)) : manager.config.sessions;
            if (initial > 0) {
                manager.addSessions(initial).catch((err) => {
                    manager._log(`Add failed: ${err.message.split('\n')[0]}`, 'error');
                });
            }
        }
        manager.startMonitoring();
        const stopGui = () => { shutdown().then(() => process.exit(0)); };
        process.once('SIGINT', stopGui);
        process.once('SIGTERM', stopGui);
        return;
    }

    const useTui = !args.noTui && process.stdout.isTTY && process.stdin.isTTY;
    if (useTui) {
        tui = new Tui(manager, {
            configPath,
            saveConfig: (cfg) => saveConfig(cfg, configPath),
            onQuit: async () => {
                try { if (tui) tui.stop(); } catch {}
                await shutdown();
                process.exit(0);
            },
        });
        tui.start();
        await syncStatusServer();
        if (manager.config.channel) {
            await syncViewerMonitor();
            const initial = args.sessions !== null ? Math.max(0, Math.floor(args.sessions)) : manager.config.sessions;
            if (initial > 0) {
                manager.addSessions(initial).then((res) => {
                    if (res.errors.length) tui.setMessage(res.errors[0], 'error', 7000);
                }).catch((err) => tui.setMessage(`Add failed: ${err.message}`, 'error', 7000));
            }
        } else {
            tui.openPrompt({
                title: 'WELCOME',
                label: 'Enter the Twitch channel name to watch:',
                value: '',
                hint: 'You can change this later in Settings [s].',
                validate: (value) => (String(value || '').trim() ? null : 'Channel name is required'),
                onSubmit: (value) => {
                    manager.setChannel(value);
                    try { saveConfig(manager.config, configPath); } catch {}
                    syncViewerMonitor().catch(() => {});
                    tui.openPrompt({
                        title: 'START SESSIONS',
                        label: 'How many sessions should start?',
                        value: String(manager.config.sessions || 1),
                        hint: 'Respects your configured memory and session limits.',
                        validate: (v) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? null : 'Enter a number'),
                        onSubmit: (countValue) => {
                            const count = Math.max(0, Math.floor(Number(countValue)));
                            manager.updateConfig({ sessions: count });
                            try { saveConfig(manager.config, configPath); } catch {}
                            if (count > 0) {
                                tui.setMessage(`Opening ${count} session(s)...`, 'info', 4000);
                                manager.addSessions(count).then((res) => {
                                    if (res.errors.length) tui.setMessage(res.errors[0], 'error', 7000);
                                    else tui.setMessage(`Added ${res.added.length} session(s)`, 'info', 4000);
                                }).catch((err) => tui.setMessage(`Add failed: ${err.message}`, 'error', 7000));
                            }
                        },
                    });
                },
            });
        }
        manager.startMonitoring();
        process.once('SIGINT', () => { tui.stop(); shutdown().then(() => process.exit(0)); });
        process.once('SIGTERM', () => { tui.stop(); shutdown().then(() => process.exit(0)); });
        return;
    }

    // Plain mode (non-TTY, --no-tui, or scripts).
    printBanner();
    let initialCount = args.sessions !== null ? Math.max(0, Math.floor(args.sessions)) : manager.config.sessions;
    if (!manager.config.channel) {
        const data = await promptQuestion();
        manager.updateConfig({ channel: data.streamer, sessions: data.viewers, useGPU: data.useGPU });
        initialCount = data.viewers;
    } else if (!args.channel && args.sessions === null && !loaded.existed) {
        const data = await promptQuestion();
        manager.updateConfig({ channel: data.streamer, sessions: data.viewers, useGPU: data.useGPU });
        initialCount = data.viewers;
    }
    await syncStatusServer();
    await syncViewerMonitor();
    manager.on('session:update', (session) => {
        const key = `${session.status}:${session.reason}:${session.quality}:${session.muted}:${session.audioOnly}:${session.checking}`;
        if (lastPlainState.get(session.id) === key) return;
        lastPlainState.set(session.id, key);
        if (!session.checking || session.status !== 'opening') console.log(sessionLine(session));
    });
    manager.on('viewer:count', ({ viewers }) => {
        console.log(chalk.magenta(`Twitch viewer count: ${viewers}`));
    });
    manager.on('summary', () => {
        if (manager.sessions.size) printSummary(manager.getSessionList(), manager.config.channel, manager.viewerCount);
    });
    console.log(`Opening ${initialCount} browser session(s) for ${manager.config.channel}.`);
    console.log("Each session submits the channel through a proxy, then keeps real Twitch playback running.");
    if (initialCount > 0) {
        const result = await manager.addSessions(initialCount);
        if (result.errors.length) console.log(chalk.red(`Session warnings: ${result.errors.join('; ')}`));
    }
    if (!manager.sessions.size) {
        await shutdown();
        return;
    }
    printSummary(manager.getSessionList(), manager.config.channel, manager.viewerCount);
    console.log('Rechecking playback after each monitoring pause. Press CTRL + C to close the browser and exit.');
    manager.startMonitoring();
    await new Promise((resolve) => {
        const stop = () => {
            process.removeListener('SIGINT', stop);
            process.removeListener('SIGTERM', stop);
            console.log(chalk.yellow('\nClosing browser sessions...'));
            shutdown().then(resolve);
        };
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
    });
}

if (require.main === module) {
    main().catch((error) => {
        console.error(chalk.red(error && error.stack ? error.stack : error));
        process.exitCode = 1;
    });
}

module.exports = { main, parseArgs };
