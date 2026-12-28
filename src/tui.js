const { QUALITY_CHOICES } = require('./sessionControl');
const { BANNER_LINES } = require('./banner');
const { TerminalSetup } = require('./ui/terminalSetup');

const C = {
    reset: '\x1b[0m',
    bold: '\x1b[1m',
    boldOff: '\x1b[22m',
    dim: '\x1b[2m',
    dimOff: '\x1b[22m',
    fg: (rgb) => `\x1b[38;2;${rgb[0]};${rgb[1]};${rgb[2]}m`,
    fgOff: '\x1b[39m',
    bg: (rgb) => `\x1b[48;2;${rgb[0]};${rgb[1]};${rgb[2]}m`,
    bgOff: '\x1b[49m',
};

const COL = {
    cyan: [34, 211, 238],
    magenta: [192, 132, 252],
    green: [52, 211, 153],
    yellow: [251, 191, 36],
    red: [248, 113, 113],
    orange: [251, 146, 60],
    blue: [96, 165, 250],
    slate: [148, 163, 184],
    white: [241, 245, 249],
    muted: [100, 116, 139],
    selectedBg: [30, 41, 59],
    panelTitle: [56, 189, 248],
    bannerRed: [232, 38, 48],
};

const ANSI_RE = /\x1b\[[0-9;]*m/g;
const stripAnsi = (text) => String(text ?? '').replace(ANSI_RE, '').replace(/\x1b\]1337;File=[^\x07]*\x07/g, '  ');
const visibleLength = (text) => stripAnsi(text).length;
const paint = (text, rgb) => `${C.fg(rgb)}${text}${C.fgOff}`;
const bold = (text) => `${C.bold}${text}${C.boldOff}`;
const dim = (text) => `${C.dim}${text}${C.dimOff}`;

function fit(text, width) {
    const raw = String(text ?? '');
    const len = visibleLength(raw);
    if (len === width) return raw;
    if (len > width) {
        const plain = stripAnsi(raw);
        return width <= 1 ? plain.slice(0, Math.max(0, width)) : plain.slice(0, width - 1) + '…';
    }
    return raw + ' '.repeat(width - len);
}

function cell(text, width, rgb) {
    const fitted = fit(text, width);
    return rgb ? paint(fitted, rgb) : fitted;
}

function formatMB(mb) {
    if (!Number.isFinite(mb)) return '–';
    if (mb >= 1024) return `${(mb / 1024).toFixed(2)} GB`;
    return `${Math.round(mb)} MB`;
}

function formatDuration(ms) {
    if (!Number.isFinite(ms) || ms < 0) return '–';
    const totalSeconds = Math.floor(ms / 1000);
    const h = Math.floor(totalSeconds / 3600);
    const m = Math.floor((totalSeconds % 3600) / 60);
    const s = totalSeconds % 60;
    if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m`;
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function progressBar(ratio, width = 22, rgb = COL.cyan) {
    const clamped = Math.max(0, Math.min(1, Number.isFinite(ratio) ? ratio : 0));
    const filled = Math.round(clamped * width);
    return paint('█'.repeat(filled), rgb) + paint('░'.repeat(width - filled), COL.muted);
}

function statusBadge(status) {
    const key = String(status || '').toLowerCase();
    const map = {
        playing: { icon: '●', color: COL.green, label: 'PLAYING' },
        opening: { icon: '◌', color: COL.cyan, label: 'OPENING' },
        unverified: { icon: '◐', color: COL.yellow, label: 'UNVERIFIED' },
        blocked: { icon: '■', color: COL.orange, label: 'BLOCKED' },
        failed: { icon: '✖', color: COL.red, label: 'FAILED' },
        closed: { icon: '○', color: COL.muted, label: 'CLOSED' },
    };
    const item = map[key] || { icon: '○', color: COL.slate, label: key.toUpperCase() || 'UNKNOWN' };
    return paint(`${item.icon} ${item.label}`, item.color);
}

function box(title, lines, width, titleColor = COL.panelTitle) {
    const inner = Math.max(10, width - 4);
    const titleText = ` ${title} `;
    const fill = Math.max(0, width - 2 - visibleLength(titleText) - 2);
    const top = paint(`╭─${titleText}${'─'.repeat(fill)}─╮`, titleColor);
    const bottom = paint(`╰${'─'.repeat(width - 2)}╯`, titleColor);
    const body = lines.map((line) => `${paint('│', titleColor)} ${fit(line, inner)} ${paint('│', titleColor)}`);
    return [top, ...body, bottom];
}

function renderHeader(snapshot, state, width) {
    const inner = Math.max(10, width - 4);
    const title = `${paint('▌', COL.cyan)}${bold(paint('TWITCH VIEW BOT', COL.white))}  ${paint('live viewer control center', COL.muted)}`;
    const channel = snapshot.channel ? paint(`#${snapshot.channel}`, COL.magenta) : paint('no channel set', COL.muted);
    const viewers = Number.isFinite(snapshot.viewerCount)
        ? `${paint('●', COL.green)} Twitch viewers ${bold(paint(String(snapshot.viewerCount), COL.white))}`
        : paint('● viewers: waiting for Twitch PubSub...', COL.muted);
    const stream = state.statusUrl ? paint(`status stream ${state.statusUrl}`, COL.muted) : dim('status stream disabled');
    const stats = `${viewers}   ${paint('channel', COL.muted)} ${channel}   ${stream}`;
    return [
        paint('╭' + '─'.repeat(width - 2) + '╮', COL.cyan),
        `${paint('│', COL.cyan)} ${fit(`${title}`, inner)} ${paint('│', COL.cyan)}`,
        `${paint('│', COL.cyan)} ${fit(stats, inner)} ${paint('│', COL.cyan)}`,
        paint('╰' + '─'.repeat(width - 2) + '╯', COL.cyan),
    ];
}

function renderResources(snapshot, width) {
    const r = snapshot.resources || {};
    const ratio = r.memoryLimitMB ? r.estimatedAppMB / r.memoryLimitMB : 0;
    const color = ratio > 0.95 ? COL.red : ratio > 0.75 ? COL.yellow : COL.green;
    const mem = `${paint('RAM', COL.slate)} ${progressBar(ratio, 20, color)} ${paint(formatMB(r.estimatedAppMB), color)} ${dim('/')} ${paint(formatMB(r.memoryLimitMB), COL.white)} ${dim(`(limit · est. ${r.browsers || 0} Chrome, ${r.sessions || 0} sessions)`)}`;
    const sessions = `${paint('SESSIONS', COL.slate)} ${bold(paint(`${r.sessions || 0}`, COL.white))}${dim('/')}${paint(String(r.maxSessions || 0), COL.muted)}`;
    const sys = `${paint('SYSTEM', COL.slate)} ${paint(formatMB(r.systemFreeMB), COL.white)}${dim('/')}${paint(formatMB(r.systemTotalMB), COL.muted)} ${dim('free')}`;
    const cpu = `${paint('CPU', COL.slate)} ${paint(`${r.cpuPercent ?? 0}%`, (r.cpuPercent || 0) > 85 ? COL.red : (r.cpuPercent || 0) > 60 ? COL.yellow : COL.cyan)}`;
    const node = `${paint('NODE RSS', COL.slate)} ${paint(formatMB(r.nodeRssMB), COL.white)}`;
    return box('RESOURCES & LIMITS', [
        `${mem}`,
        `${sessions}   ${sys}   ${cpu}   ${node}`,
    ], width, COL.green);
}

const COLUMNS = [
    { key: 'id', label: 'ID', width: 4 },
    { key: 'status', label: 'STATUS', width: 13 },
    { key: 'quality', label: 'QUALITY', width: 8 },
    { key: 'audio', label: 'AUDIO', width: 7 },
    { key: 'uptime', label: 'UPTIME', width: 8 },
    { key: 'video', label: 'VIDEO', width: 13 },
    { key: 'frames', label: 'FRAMES', width: 7 },
    { key: 'proxy', label: 'PROXY / SITE', width: 27 },
    { key: 'reason', label: 'STATE', width: 999 },
];

function renderSessionsPanel(snapshot, state, width, height) {
    const sessions = snapshot.sessions || [];
    const inner = Math.max(20, width - 4);
    const fixed = COLUMNS.reduce((sum, col) => sum + (col.width !== 999 ? col.width + 1 : 0), 0);
    const reasonWidth = Math.max(8, inner - fixed - 1);
    const columns = COLUMNS.map((col) => ({ ...col, width: col.key === 'reason' ? reasonWidth : col.width }));
    const header = columns.map((col) => cell(col.label, col.width, COL.muted)).join(' ');
    const now = Date.now();
    const maxRows = Math.max(1, height);
    const rows = [];
    for (let i = 0; i < sessions.length && i < maxRows; i++) {
        const s = sessions[i];
        const selected = i === state.selected;
        const video = s.video || {};
        const uptime = s.playSince ? formatDuration(now - s.playSince) : s.addedAt ? formatDuration(now - s.addedAt) : '–';
        let videoText = '–';
        if (video.time !== undefined && video.time !== null) {
            const frameNote = video.width ? `${video.width}x${video.height}` : '';
            videoText = `${video.time.toFixed(0)}s${video.paused ? ' ⏸' : ''}${frameNote ? ` ${frameNote}` : ''}`;
        }
        const audio = s.audioOnly ? '160p+m' : s.muted ? 'muted' : 'on';
        const proxy = s.proxyLabel ? `${s.proxy ? 'P ' : 'W '}${s.proxyLabel}` : (s.proxy || 'direct');
        const values = {
            id: `#${s.id}`,
            status: s.recovering ? paint('◌ RESTORING', COL.cyan) : statusBadge(s.status),
            quality: s.quality || s.desiredQuality || 'auto',
            audio,
            uptime,
            video: videoText,
            frames: video.frames !== undefined && video.frames !== null ? String(video.frames) : '–',
            proxy: `${s.checking ? '◌ ' : ''}${proxy}`,
            reason: s.reason || '',
        };
        const line = columns.map((col) => {
            if (col.key === 'status') {
                const plain = stripAnsi(values.status);
                const pad = col.width - plain.length;
                return values.status + ' '.repeat(Math.max(0, pad));
            }
            return cell(values[col.key], col.width, selected ? COL.white : COL.slate);
        }).join(' ');
        rows.push(selected ? `${paint('▸', COL.cyan)} ${line}` : `  ${line}`);
    }
    if (!rows.length) {
        rows.push(paint('  No sessions yet. Press [a] to add sessions, [s] for settings.', COL.muted));
        rows.push(dim('  Sessions submit through a rotating web proxy site, then play the real Twitch channel directly.'));
    }
    return box(`SESSIONS (${sessions.length})`, [header, ...rows], width, COL.magenta);
}

function renderLogsPanel(snapshot, width, maxLines) {
    const logs = (snapshot.logs || []).slice(-maxLines).map((entry) => {
        const time = String(entry.time || '').slice(11, 19);
        const color = entry.level === 'error' ? COL.red : entry.level === 'warn' ? COL.yellow : COL.slate;
        return `${dim(time)} ${paint(entry.message, color)}`;
    });
    return box('ACTIVITY', logs.length ? logs : [dim('No activity yet.')], width, COL.blue);
}

function bannerBlock(width, color = COL.bannerRed) {
    const w = Math.max(1, width);
    const maxWidth = Math.max(...BANNER_LINES.map((line) => line.length));
    const left = Math.max(0, Math.floor((w - maxWidth) / 2));
    return BANNER_LINES.map((line) => fit(`${' '.repeat(left)}${paint(line, color)}`, w));
}

function renderBanner(width, height, options = {}) {
    const w = Math.max(1, width);
    const h = Math.max(1, height || 34);
    const block = bannerBlock(w, options.color || COL.bannerRed);
    const top = Math.max(0, Math.floor((h - block.length) / 2));
    return Array.from({ length: h }, (_, index) => {
        const offset = index - top;
        if (offset < 0 || offset >= block.length) return ' '.repeat(w);
        return block[offset];
    });
}

function renderSetup(setup, width, height) {
    const fullWidth = Math.max(1, width);
    const w = Math.min(54, Math.max(1, fullWidth - 4));
    const pad = ' '.repeat(Math.floor((fullWidth - w) / 2));
    const center = text => ' '.repeat(Math.max(0, Math.floor((fullWidth - visibleLength(text)) / 2))) + text;
    const red = text => center(paint(text, COL.bannerRed));
    const support = BANNER_LINES.at(-2).trim();
    const discord = BANNER_LINES.at(-1).trim();
    let banner = bannerBlock(fullWidth);
    if (fullWidth < Math.max(...BANNER_LINES.map(line => line.length))) {
        // Keep the support link and avoid cutting the red art off at 80 columns.
        const art = BANNER_LINES.slice(0, -2);
        const indent = Math.min(...art.map(line => line.search(/\S/)));
        const artWidth = Math.max(...art.map(line => line.length)) - indent;
        const left = ' '.repeat(Math.max(0, Math.floor((fullWidth - artWidth) / 2)));
        banner = artWidth <= fullWidth ? art.map(line => left + paint(line.slice(indent), COL.bannerRed)) : [red('TONKA')];
        const words = support.split(' ');
        const wrapAt = support.length > fullWidth ? Math.min(fullWidth, Math.ceil(support.length / 2) + 4) : fullWidth;
        let line = '';
        for (const word of words) {
            if (line && line.length + word.length + 1 > wrapAt) {
                banner.push(red(line));
                line = '';
            }
            line += (line ? ' ' : '') + word;
        }
        banner.push(red(line), red(discord));
    }
    if (height < banner.length + 10) banner = [red('TONKA'), red(discord)];
    const stage = setup.stage || (setup.channel ? (setup.count != null ? 'proxies' : 'count') : 'streamer');
    const proxyStep = stage === 'proxies';
    const counting = stage === 'count';
    const options = setup.options;
    const badge = channel => {
        // The regular TUI redraw picks up the photo without holding up typing.
        if (setup.portraits.enabled) void setup.portraits.load(channel);
        return setup.portraits.badge(channel);
    };
    const cursor = setup.busy ? '' : paint('█', COL.cyan);
    const label = proxyStep ? 'Proxies' : counting ? 'Number of sessions' : 'Streamer name';
    const title = proxyStep ? 'Add proxies' : counting ? 'Set up sessions' : 'Choose a streamer';
    const lead = proxyStep
        ? `${badge(setup.channel)} twitch.tv/${setup.channel} · ${setup.count} ${setup.count === 1 ? 'session' : 'sessions'}`
        : counting ? `${badge(setup.channel)} twitch.tv/${setup.channel}` : dim('Use a Twitch username or link.');
    const value = setup.selected >= 0 ? String(options[setup.selected]) : setup.value;
    const room = Math.max(2, w - label.length - 5);
    let input;
    if (proxyStep) {
        const suggestion = setup.savedProxies.length ? setup.savedProxies.join(', ') : 'direct connection';
        input = value
            ? (value.length > room ? '…' + value.slice(1 - room) : value)
            : dim(suggestion.length > room ? suggestion.slice(0, Math.max(1, room - 1)) + '…' : suggestion);
    } else {
        input = value.length > room ? '…' + value.slice(1 - room) : value || (counting ? dim(String(setup.suggestedCount)) : '');
    }
    const lines = [
        bold(paint(title, COL.white)),
        lead,
        '',
        `${label}  ${paint('›', COL.cyan)} ${input}${cursor}`,
    ];
    if (proxyStep) {
        const total = Math.max(0, Number(setup.count) || 0);
        const needed = Math.ceil(total / 3);
        lines.push('');
        lines.push(dim(fit('Pasted proxies start these sessions immediately.', w)));
        lines.push(dim(fit(total > 0 ? `~${needed} prox${needed === 1 ? 'y' : 'ies'} for ${total} sessions (Twitch counts ~3 per IP).` : 'Proxies are saved for later sessions.', w)));
    } else if (options.length) {
        lines.push('');
        const size = Math.max(1, Math.min(5, height - banner.length - 9));
        const start = Math.max(0, Math.min(setup.selected - size + 1, options.length - size));
        const range = options.length > size ? `  ${start + 1}–${start + size} of ${options.length}` : '';
        lines.push(dim((counting ? 'Recent counts' : 'Recent streamers') + range));
        for (let i = start; i < Math.min(options.length, start + size); i++) {
            const selected = setup.selected === i;
            const prefix = `${selected ? '›' : ' '} #${i + 1} `;
            let text = String(options[i]);
            if (!counting) {
                const { channel, count } = setup.streamers[i];
                const total = `${count} ${count === 1 ? 'session' : 'sessions'}`;
                text = fit(`${badge(channel)} ${channel}`, Math.max(6, w - prefix.length - total.length - 1)) + ' ' + total;
            }
            const row = fit(prefix + text, w);
            lines.push(selected ? C.bg(COL.selectedBg) + paint(row, COL.white) + C.bgOff : paint(row, COL.slate));
        }
    }
    const nav = options.length ? '↑↓ select   ' : '';
    const hint = proxyStep
        ? (setup.savedProxies.length ? 'Enter keep saved   none=direct   Esc back' : 'Enter direct connection   Esc back')
        : counting ? 'Enter confirm   Esc change streamer' : 'Enter continue';
    lines.push('', setup.error ? paint(setup.error, COL.red) : dim(setup.busy ? 'Saving…' : nav + hint));
    const rows = [...banner, '', ...lines.map(line => pad + fit(line, w))];
    const top = Math.max(0, Math.floor((height - rows.length) / 2));
    return [...Array(top).fill(''), ...rows].slice(-height);
}

function renderFooter(state, width) {
    const hints = [
        '[a] add', '[d] remove', '[r] reload', '[q] quality', '[m] mute', '[o] audio-only',
        '[p] proxy', '[s] settings', '[h] help', '[Q] quit',
    ].join('  ');
    const message = state.message ? paint(state.message, state.messageLevel === 'error' ? COL.red : COL.cyan) : dim('↑/↓ select · Enter/detail');
    const inner = Math.max(10, width - 4);
    return [
        `${paint('│', COL.muted)} ${fit(message, inner)} ${paint('│', COL.muted)}`,
        `${paint('╰─', COL.muted)}${fit(hints, Math.max(0, width - 4))}${paint('─╯', COL.muted)}`,
    ];
}

function renderDashboard(snapshot, state, width, height) {
    const w = Math.max(60, width);
    state.shortHelp = '↑/↓ select  a add  d remove  r reload  q quality  m mute  o audio-only  p proxy  s settings  h help  Q quit';
    const header = renderHeader(snapshot, state, w);
    const resources = renderResources(snapshot, w);
    const footer = renderFooter(state, w);
    const logLines = 4;
    const logsStatic = renderLogsPanel(snapshot, w, logLines); // header + logLines + 2 borders = logLines+3
    const fixedHeight = header.length + resources.length + footer.length + (logLines + 3);
    const availableForSessions = Math.max(5, height - fixedHeight - 2);
    const sessionBodyRows = Math.max(1, availableForSessions - 3);
    const sessions = renderSessionsPanel(snapshot, state, w, sessionBodyRows);
    // Clamp or trim session panel to available height.
    const maxSessionHeight = availableForSessions;
    const sessionLines = sessions.slice(0, maxSessionHeight);
    const logs = renderLogsPanel(snapshot, w, Math.max(1, logLines - (maxSessionHeight - sessionLines.length)));
    const lines = [...header, ...resources, ...sessionLines, ...logs, ...footer];
    return lines.map((line) => fit(line, w)).slice(0, height);
}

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
    { path: 'optimizations.blockImages', label: 'Block images (saves RAM/bandwidth)', type: 'bool', group: 'Optimizations' },
    { path: 'optimizations.blockFonts', label: 'Block web fonts', type: 'bool', group: 'Optimizations' },
    { path: 'optimizations.disableChat', label: 'Disable Twitch chat websocket', type: 'bool', group: 'Optimizations' },
    { path: 'optimizations.blockAds', label: 'Block ad/tracker hosts (keeps counting telemetry)', type: 'bool', group: 'Optimizations' },
    { path: 'proxies', label: 'Custom HTTP/SOCKS proxies (comma separated)', type: 'list', group: 'Proxies (new sessions)' },
    { path: 'webProxySites', label: 'Web proxy sites (comma separated)', type: 'list', group: 'Proxies (new sessions)' },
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

function displaySettingValue(field, value) {
    if (field.type === 'bool') return value ? paint('yes', COL.green) : paint('no', COL.muted);
    if (Array.isArray(value)) return value.length ? value.join(', ') : dim('(none)');
    return String(value ?? '');
}

function renderSettings(config, state, width, height) {
    const w = Math.max(64, width);
    const inner = w - 4;
    const lines = [];
    let lastGroup = null;
    SETTINGS_FIELDS.forEach((field, index) => {
        if (field.group !== lastGroup) {
            lastGroup = field.group;
            lines.push(paint(`── ${field.group.toUpperCase()} ${'─'.repeat(Math.max(0, inner - field.group.length - 5))}`, COL.magenta));
        }
        const value = getPath(config, field.path);
        const valueText = displaySettingValue(field, value);
        const label = `${String(index + 1).padStart(2, ' ')}. ${field.label}`;
        const selected = index === state.settingsIndex;
        const labelWidth = Math.max(30, Math.min(52, Math.floor(inner * 0.58)));
        const row = `${cell(label, labelWidth, selected ? COL.white : COL.slate)} ${valueText}`;
        lines.push(selected ? `${paint('▸', COL.cyan)} ${row}` : `  ${row}`);
    });
    const title = `${paint('▌', COL.cyan)}${bold(paint('SETTINGS', COL.white))} ${dim(`(${state.configPath || 'config.json'})`)}`;
    const header = [
        paint('╭' + '─'.repeat(w - 2) + '╮', COL.cyan),
        `${paint('│', COL.cyan)} ${fit(title, w - 4)} ${paint('│', COL.cyan)}`,
        paint('╰' + '─'.repeat(w - 2) + '╯', COL.cyan),
    ];
    const maxBody = Math.max(4, height - header.length - 4);
    // Keep selected field visible when the list is longer than the screen.
    let start = 0;
    if (state.settingsIndex >= maxBody) start = state.settingsIndex - maxBody + 1;
    const visible = lines.slice(start, start + maxBody);
    const body = visible.map((line) => fit(line, inner));
    const footer = [
        `${paint('│', COL.muted)} ${fit(state.message ? paint(state.message, state.messageLevel === 'error' ? COL.red : COL.cyan) : dim('↑/↓ move · Enter/←/→ edit or toggle · s/Esc back'), inner)} ${paint('│', COL.muted)}`,
        `${paint('╰─', COL.muted)}${fit('[s/Esc] dashboard  [Enter] edit/toggle  [←/→] cycle  [Q] quit', w - 4)}${paint('─╯', COL.muted)}`,
    ];
    return [...header, ...body.map((line) => paint('│ ', COL.muted) + fit(line, inner + 1) + paint('│', COL.muted)), ...footer];
}

function renderHelp(width, height) {
    const w = Math.max(64, width);
    const inner = w - 4;
    const lines = [
        `${paint('SESSIONS', COL.cyan)}`,
        '  ↑ / ↓        select a session',
        '  a            add one or more sessions (respects memory/session limits)',
        '  d            remove selected session (closes its tab)',
        '  r            reload selected session and re-verify playback',
        '  q            change selected session video quality (auto, 160p, 360p, 480p, 720p, 1080p, source)',
        '  m            toggle muted state for selected session',
        '  o            toggle audio-only mode for selected session (160p + muted; video stays active so Twitch counts it)',
        '  p            move selected session to another proxy (or direct) mid-run',
        '  x            remove all sessions',
        '  s            settings (resource limits, proxies, optimizations, defaults)',
        '  Q / Ctrl+C   quit and close all browsers',
        '',
        `${paint('HOW VIEWERS ARE COUNTED', COL.cyan)}`,
        '  Each session submits the channel through a rotating web proxy site, then opens the real Twitch',
        '  channel page so playback, integrity checks and telemetry work like a real viewer.',
        '  Twitch counts roughly three viewers per public IP. Custom proxies give sessions separate playback IPs.',
        '  Paused, blocked or uninitialized tabs are not counted; the monitor reloads stuck sessions.',
        '',
        `${paint('PROXIES & LIMITS', COL.cyan)}`,
        '  Paste custom proxies in the launch prompt or Settings. They are applied per Chrome via',
        '  --proxy-server, including video segments. Add one distinct proxy per 3 sessions you want counted;',
        '  web proxy sites only submit the channel URL.',
        '  The memory limit blocks new sessions when the estimated app RAM would exceed your cap.',
        '  Use statusServer + GET /status or GET /events for a live JSON / SSE status stream.',
    ];
    const boxed = box('HELP', lines.slice(0, Math.max(6, height - 4)).map((line) => fit(line, inner)), w, COL.magenta);
    const footer = paint('  Press any key to return to the dashboard.', COL.muted);
    return [...boxed, footer].slice(0, height);
}

function renderModal(modal, width) {
    const w = Math.min(Math.max(52, width - 12), 96);
    const inner = w - 4;
    const lines = [];
    if (modal.type === 'confirm') {
        lines.push(fit(modal.message || '', inner));
    } else {
        lines.push(fit(modal.label || '', inner));
        lines.push('');
        const value = modal.mask ? '*'.repeat(String(modal.value || '').length) : String(modal.value ?? '');
        lines.push(paint(`› ${value}█`, COL.cyan));
    }
    if (modal.hint) lines.push(dim(fit(modal.hint, inner)));
    if (modal.error) lines.push(paint(fit(modal.error, inner), COL.red));
    return box(modal.title || 'INPUT', lines, w, COL.cyan).map((line, index, arr) => fit(line, w));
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
        this.boundData = (chunk) => this.handleInput(chunk);
        this.boundResize = () => this.render();
        this.onQuit = options.onQuit || (() => {});
        this.optionsSave = options.saveConfig || null;
        this.manager.on('session:update', () => this.scheduleRender());
        this.manager.on('session:add', () => this.scheduleRender());
        this.manager.on('session:remove', () => this.scheduleRender());
        this.manager.on('viewer:count', ({ viewers }) => {
            if (!Number.isFinite(viewers)) {
                this.scheduleRender();
                return;
            }
            this.setMessage(`Twitch viewer count: ${viewers}`, 'info', 4000);
        });
        this.manager.on('log', (entry) => {
            if (entry.level === 'error' || entry.level === 'warn') {
                this.setMessage(entry.message, entry.level === 'error' ? 'error' : 'info', 5000);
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

    render() {
        if (this.closed) return;
        const width = process.stdout.columns || 110;
        const height = process.stdout.rows || 34;
        if (this.state.modal?.type === 'setup') {
            const lines = renderSetup(this.state.modal.setup, width, height);
            while (lines.length < height) lines.push('');
            const frame = '\x1b[H' + lines.map(line => fit(line, width)).join('\r\n') + C.reset;
            if (frame !== this.lastSetupFrame) process.stdout.write(frame);
            this.lastSetupFrame = frame;
            return;
        }
        const snapshot = this.manager.getSnapshot();
        if (this.state.selected >= snapshot.sessions.length) {
            this.state.selected = Math.max(0, snapshot.sessions.length - 1);
        }
        let lines;
        if (this.splash) {
            if (this.state.modal) {
                const block = bannerBlock(width);
                const modalLines = renderModal(this.state.modal, width);
                const total = block.length + 1 + modalLines.length;
                const top = Math.max(0, Math.floor((height - total) / 2));
                lines = Array.from({ length: height }, () => '');
                for (let i = 0; i < block.length && top + i < height; i++) lines[top + i] = block[i];
                const modalStart = top + block.length + 1;
                for (let i = 0; i < modalLines.length && modalStart + i < height; i++) {
                    const leftPad = Math.max(0, Math.floor((width - visibleLength(modalLines[i])) / 2));
                    lines[modalStart + i] = ' '.repeat(leftPad) + modalLines[i];
                }
            } else {
                lines = renderBanner(width, height);
            }
        } else if (this.state.view === 'settings') {
            lines = renderSettings(snapshot.config, { ...this.state, settingsIndex: this.state.settingsIndex }, width, height);
        } else if (this.state.view === 'help') {
            lines = renderHelp(width, height);
        } else {
            lines = renderDashboard(snapshot, this.state, width, height);
        }
        if (this.state.modal && !this.splash) {
            const modalLines = renderModal(this.state.modal, width);
            const start = Math.max(0, Math.floor((height - modalLines.length) / 2));
            for (let i = 0; i < modalLines.length && start + i < lines.length; i++) {
                const leftPad = Math.max(0, Math.floor((width - visibleLength(modalLines[i])) / 2));
                lines[start + i] = ' '.repeat(leftPad) + modalLines[i];
            }
        }
        while (lines.length < height) lines.push(' '.repeat(width));
        const frame = '\x1b[H' + lines.slice(0, height).map((line) => fit(line, width)).join('\r\n') + '\x1b[0m';
        process.stdout.write(frame);
    }

    dismissSplash() {
        if (!this.splash) return;
        if (this.splashTimer) clearTimeout(this.splashTimer);
        this.splashTimer = null;
        this.splash = false;
    }

    start() {
        this.closed = false;
        this.splash = this.optionsSplash && Boolean(process.stdout.isTTY);
        if (this.splash) {
            this.splashTimer = setTimeout(() => {
                this.splashTimer = null;
                this.splash = false;
                this.scheduleRender();
            }, 2400);
            this.splashTimer.unref?.();
        }
        if (process.stdout.isTTY) process.stdout.write('\x1b[?1049h\x1b[?25l');
        if (process.stdin.isTTY) process.stdin.setRawMode(true);
        process.stdin.resume();
        process.stdin.setEncoding('utf8');
        process.stdin.on('data', this.boundData);
        process.stdout.on('resize', this.boundResize);
        this.renderTimer = setInterval(() => this.render(), 500);
        this.renderTimer.unref?.();
        this.render();
    }

    stop() {
        if (this.closed) return;
        this.closed = true;
        this.dismissSplash();
        if (this.renderTimer) clearInterval(this.renderTimer);
        if (this.pendingRender) clearTimeout(this.pendingRender);
        if (this.messageTimer) clearTimeout(this.messageTimer);
        process.stdin.removeListener('data', this.boundData);
        process.stdout.removeListener('resize', this.boundResize);
        try { if (process.stdin.isTTY) process.stdin.setRawMode(false); } catch {}
        try { process.stdin.pause(); } catch {}
        if (process.stdout.isTTY) process.stdout.write('\x1b[?25h\x1b[?1049l\x1b[0m');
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
                this.lastSetupFrame = null;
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

module.exports = {
    Tui,
    renderDashboard,
    renderSettings,
    renderHelp,
    renderModal,
    renderBanner,
    renderSetup,
    formatMB,
    formatDuration,
    statusBadge,
    SETTINGS_FIELDS,
    stripAnsi,
};
