const { QUALITY_CHOICES } = require('./sessionControl');
const { TerminalSetup } = require('./ui/terminalSetup');

const { dashboard, statusBadge, formatDuration, formatMB } = require('./ui/terminalDashboard');
const { banner, centered, setupView, settings, help, modalView } = require('./ui/terminalForms');
const { fit } = require('./ui/terminalStyle');
const { ansiScreen, ansiLine, stripAnsi, nativeSupported, openTuiScreen } = require('./ui/terminalScreen');

const SETTINGS_FIELDS = [
    { path: 'channel', label: 'Twitch channel', type: 'text', group: 'Playback defaults' },
    { path: 'sessions', label: 'Startup session count', type: 'number', min: 0, group: 'Playback defaults' },
    { path: 'quality', label: 'Default video quality', type: 'choice', choices: QUALITY_CHOICES, group: 'Playback defaults' },
    { path: 'muted', label: 'Start sessions muted', type: 'bool', group: 'Playback defaults' },
    { path: 'audioOnly', label: 'Audio-only default (160p + muted)', type: 'bool', group: 'Playback defaults' },
    { path: 'useGPU', label: 'Use GPU compositing', type: 'bool', group: 'Playback defaults' },
    { path: 'limits.memoryLimitMB', label: 'App memory limit (MB)', type: 'number', min: 128, group: 'Resource limits' },
    { path: 'limits.maxSessions', label: 'Maximum sessions', type: 'number', min: 0, group: 'Resource limits' },
    { path: 'limits.sessionMemoryMB', label: 'RAM estimate per session (MB)', type: 'number', min: 16, group: 'Resource limits' },
    { path: 'limits.browserMemoryMB', label: 'RAM estimate per Chrome (MB)', type: 'number', min: 32, group: 'Resource limits' },
    { path: 'limits.perSessionHeapMB', label: 'Renderer JS heap cap (MB)', type: 'number', min: 64, group: 'Resource limits' },
    { path: 'limits.openConcurrency', label: 'Parallel Chrome launches (1-8)', type: 'number', min: 1, group: 'Resource limits' },
    { path: 'limits.enforceMode', label: 'When over memory limit', type: 'choice', choices: ['reject', 'stop-oldest'], group: 'Resource limits' },
    { path: 'optimizations.blockImages', label: 'Block images', type: 'bool', group: 'Optimizations' },
    { path: 'optimizations.blockFonts', label: 'Block web fonts', type: 'bool', group: 'Optimizations' },
    { path: 'optimizations.disableChat', label: 'Disable Twitch chat websocket', type: 'bool', group: 'Optimizations' },
    { path: 'optimizations.blockAds', label: 'Block ad/tracker hosts', type: 'bool', group: 'Optimizations' },
    { path: 'proxies', label: 'Custom HTTP/SOCKS proxies', type: 'list', group: 'Proxies (new sessions)' },
    { path: 'webProxySites', label: 'Web proxy sites', type: 'list', group: 'Proxies (new sessions)' },
    { path: 'monitorIntervalMs', label: 'Playback check interval (ms)', type: 'number', min: 5000, group: 'Monitoring' },
    { path: 'statusServer.enabled', label: 'Status stream server (SSE/JSON)', type: 'bool', group: 'Monitoring' },
    { path: 'statusServer.port', label: 'Status server port (0 = auto)', type: 'number', min: 0, group: 'Monitoring' },
];

function getPath(object, path) {
    return path.split('.').reduce((value, key) => (value == null ? value : value[key]), object);
}

function setPath(object, path, value) {
    const keys = path.split('.');
    let current = object;
    for (let i = 0; i < keys.length - 1; i++) {
        if (current[keys[i]] == null || typeof current[keys[i]] !== 'object') current[keys[i]] = {};
        current = current[keys[i]];
    }
    current[keys[keys.length - 1]] = value;
}

function setupNotes(setup) {
    if (setup.stage !== 'proxies') return [];
    const lines = [];
    const total = Math.max(0, Number(setup.count) || 0);
    const needed = Math.ceil(total / 3);
    lines.push('Pasted proxies start these sessions immediately.');
    lines.push(total > 0 ? `~${needed} prox${needed === 1 ? 'y' : 'ies'} for ${total} sessions (Twitch counts ~3 per IP).` : 'Proxies are saved for later sessions.');
    return lines;
}

function frame(view, width, height) {
    return Array.from({ length: height }, (_, y) => fit(view[y], width));
}

function renderSettings(config, state, width, height) {
    return settings(config, state, width, height, SETTINGS_FIELDS, getPath);
}

function renderSetup(setup, width, height) {
    return setupView(setup, width, height, setupNotes(setup));
}

class Tui {
    constructor(manager, options = {}) {
        this.manager = manager;
        this.configPath = options.configPath || 'config.json';
        this.statusUrl = options.statusUrl || null;
        this.state = {
            view: 'dashboard',
            selected: 0,
            settingsIndex: 0,
            modal: null,
            message: '',
            messageLevel: 'info',
            statusUrl: this.statusUrl,
            configPath: this.configPath,
        };
        this.renderTimer = null;
        this.messageTimer = null;
        this.splashTimer = null;
        this.optionsSplash = options.splash !== false;
        this.splash = false;
        this.closed = false;
        this.createScreen = options.createScreen;
        this.screen = null;
        this.repaintPending = false;
        this.onQuit = options.onQuit || (() => {});
        this.optionsSave = options.saveConfig || null;
        const refresh = () => this.scheduleRender();
        this.subscriptions = new Map(['session:update', 'session:add', 'session:remove', 'viewer:count']
            .map(event => [event, refresh]));
        this.subscriptions.set('log', (entry) => {
            if (entry.level === 'error' || entry.level === 'warn') {
                this.setMessage(entry.message, entry.level, 5000);
            }
            this.scheduleRender();
        });
    }

    setMessage(message, level = 'info', timeoutMs = 5000) {
        this.state.message = String(message || '');
        this.state.messageLevel = level;
        if (this.messageTimer) clearTimeout(this.messageTimer);
        if (timeoutMs > 0) {
            this.messageTimer = setTimeout(() => {
                this.state.message = '';
                this.scheduleRender();
            }, timeoutMs);
            this.messageTimer.unref?.();
        }
        this.scheduleRender();
    }

    scheduleRender() {
        if (this.closed) return;
        if (this.pendingRender) return;
        this.pendingRender = setTimeout(() => {
            this.pendingRender = null;
            this.render();
        }, 40);
        this.pendingRender.unref?.();
    }

    render({ repaint = false } = {}) {
        if (this.closed || !this.screen) return;
        const width = Math.max(1, this.screen.width);
        const height = Math.max(1, this.screen.height);
        const { modal, view } = this.state;
        let lines;
        if (modal?.type === 'setup') {
            lines = renderSetup(modal.setup, width, height);
        } else if (modal) {
            const dialog = modalView(modal, width);
            const room = Math.max(0, height - dialog.length - 1);
            const logo = this.splash && room ? [...banner(width, room), []] : [];
            lines = centered([...logo, ...dialog].slice(-height), width, height);
        } else if (this.splash) {
            lines = centered(banner(width, height), width, height);
        } else if (view === 'help') {
            lines = help(width, height);
        } else {
            const snapshot = this.manager.getSnapshot();
            this.state.selected = Math.min(this.state.selected, Math.max(0, snapshot.sessions.length - 1));
            lines = view === 'settings'
                ? renderSettings(snapshot.config, this.state, width, height)
                : dashboard(snapshot, this.state, width, height);
        }
        const surface = modal?.type === 'setup' ? modal.setup.stage : modal || (this.splash ? 'splash' : view);
        this.screen.draw(frame(lines, width, height), repaint || this.repaintPending || surface !== this.lastSurface);
        this.lastSurface = surface;
        this.repaintPending = false;
    }

    dismissSplash() {
        if (!this.splash) return;
        if (this.splashTimer) clearTimeout(this.splashTimer);
        this.splashTimer = null;
        this.splash = false;
    }

    start() {
        if (this.screen || this.opening) return this.opening;
        this.closed = false;
        for (const [name, listener] of this.subscriptions) this.manager.on(name, listener);
        this.splash = this.optionsSplash && Boolean(process.stdout.isTTY);
        if (this.splash) {
            this.splashTimer = setTimeout(() => {
                this.splashTimer = null;
                this.splash = false;
                this.scheduleRender();
            }, 2400);
            this.splashTimer.unref?.();
        }
        const events = {
            input: chunk => { if (!this.closed) this.handleInput(chunk); },
            resize: () => this.render({ repaint: true }),
            paste: text => {
                // A pasted shortcut must never act as a dashboard command or confirm a dialog.
                if (this.closed || !['prompt', 'setup'].includes(this.state.modal?.type)) return;
                const value = text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, '');
                if (value.trim()) this.handleInput(value);
            },
        };
        const attach = screen => {
            if (this.closed) return screen.destroy();
            this.screen = screen;
            // Repair any output that bypassed the UI on the existing clock
            // tick. Routine data changes still use cell diffs between ticks.
            this.renderTimer = setInterval(() => this.render({ repaint: true }), 500);
            this.renderTimer.unref?.();
            this.render();
        };
        if (!this.createScreen && (!process.stdin.isTTY || !process.stdout.isTTY || !nativeSupported())) {
            return attach(ansiScreen(events));
        }
        const open = this.createScreen || openTuiScreen;
        this.opening = open(events).then(attach, error => {
            if (this.closed) return;
            if (this.createScreen) throw error;
            this.setMessage('OpenTUI unavailable. Using the compatibility renderer.', 'info');
            attach(ansiScreen(events));
        }).finally(() => { this.opening = null; });
        return this.opening;
    }

    stop() {
        if (this.closed) return;
        this.closed = true;
        this.dismissSplash();
        if (this.renderTimer) clearInterval(this.renderTimer);
        if (this.pendingRender) clearTimeout(this.pendingRender);
        if (this.messageTimer) clearTimeout(this.messageTimer);
        this.pendingRender = null;
        for (const [name, listener] of this.subscriptions) this.manager.off(name, listener);
        this.screen?.destroy();
        this.screen = null;
        this.lastSurface = null;
    }

    openPrompt(modal) {
        this.state.modal = { type: 'prompt', value: '', ...modal };
        this.scheduleRender();
    }

    async openSetup({ onSubmit, ...options }) {
        const setup = await TerminalSetup.open(options);
        if (this.closed) return;
        this.dismissSplash();
        this.splash = true;
        this.state.modal = { type: 'setup', setup, onSubmit };
        this.render();
    }

    async handleSetupInput(text) {
        const { setup, onSubmit } = this.state.modal;
        if (setup.busy) return;
        text = text.replace(/^\x1b\[200~/, '').replace(/\x1b\[201~$/, '');
        if (text === '\x1b[A' || text === '\x1b[Z') setup.move(-1);
        else if (text === '\x1b[B' || text === '\t') setup.move(1);
        else if (text === '\x1b') setup.channel ? setup.back() : setup.edit('');
        else if (text === '\r' || text === '\n' || text === '\r\n') {
            const choice = setup.submit();
            if (choice) {
                setup.busy = true;
                this.scheduleRender();
                const saved = await setup.remember(choice);
                if (this.closed) return;
                this.state.modal = null;
                this.dismissSplash();
                onSubmit(choice);
                if (!saved) this.setMessage('Could not save recent choices.', 'error');
            }
        } else if (/^[\x7f\b]+$/.test(text)) {
            setup.edit(setup.value.slice(0, -text.length));
        } else if (text === '\x15') {
            setup.edit('');
        } else if (!text.startsWith('\x1b')) {
            const printable = text.replace(/[\r\n\t]+/g, ' ').replace(/[\x00-\x1f\x7f-\x9f]/g, '');
            if (printable) {
                const limit = setup.stage === 'proxies' ? 8192 : 512;
                setup.edit((setup.value + printable).slice(0, limit));
            }
        }
        this.scheduleRender();
    }

    openConfirm(modal) {
        this.state.modal = { type: 'confirm', ...modal };
        this.scheduleRender();
    }

    handleInput(chunk) {
        if (this.closed) return;
        const text = String(chunk || '');
        if (text.includes('\x03')) {
            this.stop();
            this.onQuit();
            return;
        }
        // Repair the whole viewport on interaction, including dialog edits
        // and movement at a list boundary. scheduleRender coalesces key repeats.
        this.repaintPending = true;
        if (this.state.modal?.type === 'setup') {
            this.handleSetupInput(text);
            return;
        }
        if (this.splash && !this.state.modal) this.dismissSplash();
        if (this.state.modal) {
            this.handleModalInput(text);
            return;
        }
        // Escape sequences for arrow keys (may arrive with or without other chars).
        const isUp = text === '\x1b[A' || text === 'k';
        const isDown = text === '\x1b[B' || text === 'j';
        if (this.state.view === 'help') {
            this.state.view = 'dashboard';
            this.scheduleRender();
            return;
        }
        if (this.state.view === 'settings') {
            this.handleSettingsInput(text, isUp, isDown);
            return;
        }
        const sessions = this.manager.getSessionList();
        const selectedSession = sessions[this.state.selected];
        if (isUp) {
            this.state.selected = Math.max(0, this.state.selected - 1);
            this.scheduleRender();
        } else if (isDown) {
            this.state.selected = Math.min(Math.max(0, sessions.length - 1), this.state.selected + 1);
            this.scheduleRender();
        } else if (text === '\x1b' || text === 'h' || text === '?') {
            this.state.view = 'help';
            this.scheduleRender();
        } else if (text === 's') {
            this.state.view = 'settings';
            this.state.settingsIndex = 0;
            this.scheduleRender();
        } else if (text === 'a') {
            this.openPrompt({
                title: 'ADD SESSIONS',
                label: 'How many sessions to open?',
                value: '1',
                hint: 'Respects your configured session and memory limits.',
                onSubmit: (value) => {
                    const count = Math.max(1, Math.floor(Number(value)));
                    if (!Number.isFinite(count) || count < 1) {
                        this.state.message = 'Enter a positive number';
                        this.state.messageLevel = 'error';
                        return;
                    }
                    this.setMessage(`Opening ${count} session(s)...`, 'info', 4000);
                    this.manager.addSessions(count).then((res) => {
                        if (res.errors.length) this.setMessage(res.errors[0], 'error', 6000);
                        else this.setMessage(`Added ${res.added.length} session(s)`, 'info', 4000);
                    }).catch((err) => this.setMessage(`Add failed: ${err.message}`, 'error', 6000));
                },
            });
        } else if (text === 'd' || text === '\x7f' || text === '\x1b[3~') {
            if (selectedSession) {
                this.manager.removeSession(selectedSession.id).then(() => {
                    const remaining = this.manager.getSessionList().length;
                    this.state.selected = Math.min(this.state.selected, Math.max(0, remaining - 1));
                    this.scheduleRender();
                });
            }
        } else if (text === 'r') {
            if (selectedSession) {
                this.setMessage(`Reloading session #${selectedSession.id}...`, 'info', 3000);
                this.manager.reloadSession(selectedSession.id).then((res) => {
                    this.setMessage(res.ok ? `Session #${selectedSession.id} playing again` : `Reload failed: ${res.reason}`, res.ok ? 'info' : 'error', 5000);
                });
            }
        } else if (text === 'q') {
            if (!selectedSession) return;
            this.openPrompt({
                title: `QUALITY · SESSION #${selectedSession.id}`,
                label: 'Quality (auto, 160p, 360p, 480p, 720p, 1080p, source)',
                value: selectedSession.desiredQuality || 'auto',
                hint: 'Playback is verified after switching; Auto is restored if it stalls.',
                onSubmit: (value) => {
                    this.setMessage(`Changing quality of session #${selectedSession.id}...`, 'info', 4000);
                    this.manager.updateSessionQuality(selectedSession.id, value).then((res) => {
                        this.setMessage(res.ok ? `Session #${selectedSession.id} quality: ${res.label || res.quality}` : `Quality failed: ${res.reason || 'unavailable'}`, res.ok ? 'info' : 'error', 6000);
                    });
                },
            });
        } else if (text === 'm') {
            if (selectedSession) {
                this.manager.updateSessionMuted(selectedSession.id, !selectedSession.muted).then((res) => {
                    this.setMessage(res.ok ? `Session #${selectedSession.id} ${res.muted ? 'muted' : 'unmuted'}` : `Mute failed: ${res.reason}`, res.ok ? 'info' : 'error', 4000);
                });
            }
        } else if (text === 'o') {
            if (selectedSession) {
                this.manager.updateSessionAudioOnly(selectedSession.id, !selectedSession.audioOnly).then((res) => {
                    this.setMessage(res.ok ? `Session #${selectedSession.id} audio-only ${res.audioOnly ? 'ON' : 'OFF'} (quality ${res.quality}, ${res.muted ? 'muted' : 'unmuted'})` : `Audio-only failed: ${res.reason}`, res.ok ? 'info' : 'error', 5000);
                });
            }
        } else if (text === 'p') {
            if (!selectedSession) return;
            this.openPrompt({
                title: `PROXY · SESSION #${selectedSession.id}`,
                label: 'Proxy URL (empty = direct, or http://host:port / socks5://host:port)',
                value: selectedSession.proxy || '',
                hint: 'Reopens this session in a Chrome instance using the chosen proxy.',
                onSubmit: (value) => {
                    this.setMessage(`Switching session #${selectedSession.id} proxy...`, 'info', 4000);
                    this.manager.updateSessionProxy(selectedSession.id, value || null).then((res) => {
                        this.setMessage(res.ok ? `Session #${selectedSession.id} proxy: ${res.proxy || 'direct'}` : `Proxy switch failed: ${res.reason}`, res.ok ? 'info' : 'error', 6000);
                    });
                },
            });
        } else if (text === 'x') {
            this.openConfirm({
                title: 'REMOVE ALL SESSIONS',
                message: 'Stop playback and close every session tab?',
                onConfirm: () => {
                    this.setMessage('Removing all sessions...', 'info', 3000);
                    this.manager.removeAllSessions().then(() => this.setMessage('All sessions removed', 'info', 3000));
                },
            });
        } else if (text === 'Q') {
            this.stop();
            this.onQuit();
        }
    }

    handleModalInput(text) {
        const modal = this.state.modal;
        if (modal.type === 'confirm') {
            if (text === '\x1b') {
                this.state.modal = null;
            } else if (text.toLowerCase() === 'y' || text === '\r' || text === '\n') {
                this.state.modal = null;
                modal.onConfirm?.();
            } else if (text.toLowerCase() === 'n') {
                this.state.modal = null;
            }
            this.scheduleRender();
            return;
        }
        if (text === '\x1b') {
            this.state.modal = null;
            this.scheduleRender();
            return;
        }
        if (text === '\r' || text === '\n') {
            const value = String(modal.value ?? '').trim();
            if (modal.validate) {
                const error = modal.validate(value);
                if (error) {
                    modal.error = error;
                    this.scheduleRender();
                    return;
                }
            }
            this.state.modal = null;
            this.state.message = '';
            modal.onSubmit?.(value);
            this.scheduleRender();
            return;
        }
        if (/^[\x7f\b]+$/.test(text)) {
            modal.value = String(modal.value ?? '').slice(0, -text.length);
            modal.error = '';
            this.scheduleRender();
            return;
        }
        // Ignore escape sequences (arrow keys) while typing.
        if (text.startsWith('\x1b')) return;
        const printable = text.replace(/[\x00-\x1f]/g, '');
        if (printable) {
            modal.value = String(modal.value ?? '') + printable;
            modal.error = '';
            this.scheduleRender();
        }
    }

    handleSettingsInput(text, isUp, isDown) {
        const fields = SETTINGS_FIELDS;
        const field = fields[this.state.settingsIndex];
        if (isUp) {
            this.state.settingsIndex = Math.max(0, this.state.settingsIndex - 1);
            this.scheduleRender();
            return;
        }
        if (isDown) {
            this.state.settingsIndex = Math.min(fields.length - 1, this.state.settingsIndex + 1);
            this.scheduleRender();
            return;
        }
        if (text === '\x1b' || text === 's') {
            this.state.view = 'dashboard';
            this.scheduleRender();
            return;
        }
        if (text === 'Q') {
            this.stop();
            this.onQuit();
            return;
        }
        if (text !== '\r' && text !== '\n' && text !== ' ' && text !== '\x1b[C' && text !== '\x1b[D') return;
        if (field.type === 'bool') {
            const current = Boolean(getPath(this.manager.config, field.path));
            this.applySetting(field, !current);
        } else if (field.type === 'choice') {
            const current = String(getPath(this.manager.config, field.path));
            const index = Math.max(0, field.choices.indexOf(current));
            const step = text === '\x1b[D' ? -1 : 1;
            const next = field.choices[(index + step + field.choices.length) % field.choices.length];
            this.applySetting(field, next);
        } else {
            const current = getPath(this.manager.config, field.path);
            const initial = Array.isArray(current) ? current.join(', ') : String(current ?? '');
            this.openPrompt({
                title: field.label.toUpperCase(),
                label: field.type === 'list' ? 'Comma-separated values' : 'Value',
                value: initial,
                validate: (value) => {
                    if (field.type === 'number') {
                        const number = Number(value);
                        if (!Number.isFinite(number)) return 'Enter a number';
                        if (field.min !== undefined && number < field.min) return `Minimum is ${field.min}`;
                    }
                    return null;
                },
                onSubmit: (value) => {
                    if (field.type === 'number') this.applySetting(field, Number(value));
                    else if (field.type === 'list') this.applySetting(field, value.split(',').map((item) => item.trim()).filter(Boolean));
                    else this.applySetting(field, value);
                },
            });
        }
    }

    applySetting(field, value) {
        const patch = {};
        setPath(patch, field.path, value);
        try {
            const updated = this.manager.updateConfig(patch);
            this.optionsSave?.(updated);
            this.state.message = `${field.label} updated${['useGPU', 'optimizations.blockImages', 'optimizations.blockFonts', 'optimizations.disableChat', 'optimizations.blockAds', 'limits.perSessionHeapMB', 'limits.openConcurrency', 'statusServer.enabled', 'statusServer.port'].includes(field.path) ? ' (new browsers/sessions or restart may be needed)' : ''}`;
            this.state.messageLevel = 'info';
        } catch (err) {
            this.state.message = `Failed to save: ${err.message}`;
            this.state.messageLevel = 'error';
        }
        this.scheduleRender();
    }
}

// Keep the synchronous, line-oriented API for terminal snapshots and callers
// that don't own an interactive screen. It uses the exact same view functions.
const asLines = view => (...args) => view(...args).map(ansiLine);
module.exports = {
    Tui,
    renderDashboard: asLines((snapshot, state, width, height) => frame(dashboard(snapshot, state, width, height), width, height)),
    renderSettings: asLines(renderSettings),
    renderHelp: asLines(help),
    renderModal: asLines(modalView),
    renderBanner: asLines((width, height = 34) => centered(banner(width, height), width, height)),
    renderSetup: asLines(renderSetup),
    formatMB,
    formatDuration,
    statusBadge: key => ansiLine(statusBadge(key)),
    SETTINGS_FIELDS,
    stripAnsi,
};
