const { color: c, mix, span, strong, dim, space, rule, row, size, fit, across, shortcut } = require('./terminalStyle');

function formatMB(mb) {
    if (!Number.isFinite(mb)) return '–';
    return mb >= 1024 ? `${(mb / 1024).toFixed(2)} GB` : `${Math.round(mb)} MB`;
}

function formatDuration(ms) {
    if (!Number.isFinite(ms) || ms < 0) return '–';
    const seconds = Math.floor(ms / 1000);
    const h = Math.floor(seconds / 3600);
    const m = String(Math.floor((seconds % 3600) / 60)).padStart(2, '0');
    const s = String(seconds % 60).padStart(2, '0');
    return h ? `${h}h ${m}m` : `${m}:${s}`;
}

// Tile fills match the GUI color mixes. Text uses the brighter foregrounds.
const statuses = {
    playing: ['Playing', c.gain, mix(c.gainBar, c.gain, 0.75)],
    opening: ['Opening', c.studyFast],
    recovering: ['Restoring', c.focus, c.study],
    unverified: ['Unverified', c.ringB, mix(c.glowB, c.ringB, 0.6)],
    blocked: ['Blocked', c.warn, c.order],
    failed: ['Failed', c.loss],
    closed: ['Closed', c.ink3],
};
function statusFor(session) {
    const key = session.recovering ? 'recovering' : String(session.status).toLowerCase();
    return Object.hasOwn(statuses, key) ? key : 'unknown';
}
function statusBadge(key) {
    const [label, fg] = statuses[key] || ['Unknown', c.ink3];
    return row(span('■ ', fg), span(label, fg));
}

function topbar(view, width) {
    const tabs = ['Sessions', 'Settings', 'Help'];
    const active = view === 'dashboard' ? 0 : view === 'settings' ? 1 : 2;
    const tab = (label, i) => i === active ? strong(` ${label} `, c.ink, c.thumb) : span(` ${label} `, c.ink2);
    const navigation = width >= 52 ? tabs.map(tab) : tab(tabs[active], active);
    return across([width >= 34 ? '  ' : ' ', strong('Tonka ViewBot')], [navigation, ' '], width, c.panel);
}

function hints(items, width) {
    const cells = [];
    for (const [key, label, primary] of items) {
        const hint = shortcut(key, label, primary);
        if (size(cells) + size(hint) + 2 <= width) cells.push('  ', hint);
    }
    return fit(cells.length ? cells : row(' ', ...items.map(([key]) => key + ' ')), width, c.panel);
}

function message(state, width) {
    const fg = state.messageLevel === 'error' ? c.loss : state.messageLevel === 'warn' ? c.warn : c.ink2;
    return fit(['  ', span(state.message, fg)], width, c.raise);
}

function memoryBar(resources, width, url) {
    const r = resources || {};
    const used = r.estimatedAppMB;
    const ratio = r.memoryLimitMB && Number.isFinite(used) ? Math.min(1, Math.max(0, used / r.memoryLimitMB)) : 0;
    const warn = ratio >= 0.95 ? c.loss : ratio >= 0.75 ? c.warn : c.ink2;
    const length = width > 64 ? 14 : 7;
    const filled = Math.round(length * ratio);
    const meter = width >= 48 && row(span('━'.repeat(filled), warn), span('━'.repeat(length - filled), c.thumb), ' ');
    const ram = row('  ', dim('RAM '), meter, span(formatMB(used), warn),
        width >= 38 && dim(' / ' + formatMB(r.memoryLimitMB)));
    const cpu = row(dim('   CPU '), span(r.cpuPercent == null ? '–' : r.cpuPercent + '%', r.cpuPercent > 85 ? c.loss : c.ink2));
    const summary = row(ram, width >= 25 && cpu);
    const link = url && size(summary) + String(url).length + 5 < width ? [dim(url), '  '] : [];
    return across(summary, link, width);
}

function heatmap(sessions, selected, width, maxRows) {
    const count = sessions.length;
    const columns = Math.max(1, Math.floor((width - 1) / 2));
    const perPage = Math.max(1, maxRows) * columns;
    const first = Math.floor(selected / perPage) * perPage;
    const last = Math.min(count, first + perPage);
    const range = count > perPage ? dim(`${first + 1}–${last} / ${count}`) : [];
    const header = across([strong('Sessions'), dim('  ' + count)], range, width);
    const rows = [];
    if (!count) rows.push(row(dim('No sessions yet.')));
    for (let index = first; index < last; index += columns) {
        const tiles = [];
        const end = Math.min(index + columns, last);
        for (let i = index; i < end; i++) {
            const [, fg, tile = fg] = statuses[statusFor(sessions[i])] || ['', c.ink3];
            if (i === selected) {
                tiles.push(span('[', c.ringA, c.raise), span('■', mix(tile, c.ringB, 0.25), c.raise), span(']', c.ringC, c.raise));
            } else {
                if (i === index || i !== selected + 1) tiles.push(' ');
                tiles.push(span('■', tile));
            }
        }
        rows.push(row(tiles));
    }
    const counts = new Map();
    for (const s of sessions) {
        const key = statusFor(s);
        counts.set(key, (counts.get(key) || 0) + 1);
    }
    const items = [...counts].map(([key, total]) => {
        const [label, fg, tile = fg] = statuses[key] || ['Unknown', c.ink3];
        return { label, total, tile };
    });
    const compact = items.reduce((length, item) => length + item.label.length + String(item.total).length + 6, -3) > width;
    const legend = items.map(({ label, total, tile }, i) => row(i > 0 && (compact ? '  ' : '   '),
        span('■ ', tile), !compact && span(label + ' ', c.ink2), strong(total)));
    return { header, rows, legend };
}

function activity(logs, width, height) {
    const parts = [row(strong('Activity'))];
    if (height > 6) parts.push([]);
    if (!logs?.length) parts.push(row(dim('No activity yet.')));
    const levels = {
        error: ['Error', c.loss], warn: ['Warning', c.warn], warning: ['Warning', c.warn],
        success: ['Success', c.gain], info: ['Info', c.ink2],
    };
    for (let i = (logs?.length || 0) - 1; i >= 0 && parts.length < height; i--) {
        const entry = logs[i];
        let level = String(entry.status || entry.level || 'info').toLowerCase();
        let message = String(entry.message ?? '');
        // Match the desktop activity feed when the status is part of the message.
        const match = /^(Session #?\d+) (?:is )?(\w+)(?::\s*|\.?$)/i.exec(message);
        if (match && Object.hasOwn(statuses, match[2].toLowerCase())) {
            level = match[2].toLowerCase();
            const reason = message.slice(match[0].length);
            message = reason ? match[1] + ' · ' + reason : match[1];
        }
        const [label, fg] = Object.hasOwn(statuses, level) ? statuses[level]
            : Object.hasOwn(levels, level) ? levels[level] : levels.info;
        const time = String(entry.time || '').match(/\d\d:\d\d:\d\d/)?.[0] || '–';
        parts.push(row(width >= 26 && fit(dim(time), 10), width >= 40 && fit(span(label, fg), 12),
            span(message, width < 40 && level !== 'info' ? fg : c.ink)));
    }
    return parts.slice(0, Math.max(0, height));
}

function sessionInfo(session) {
    const video = session.video || {};
    const since = session.playSince || session.addedAt;
    const elapsed = since ? formatDuration(Date.now() - since) : '–';
    const resolution = video.width && video.height ? `${video.width}×${video.height}` : '–';
    const audio = session.audioOnly ? 'Audio only' : session.muted ? 'Muted' : 'On';
    const quality = session.quality || session.desiredQuality || 'Auto';
    const videoTime = Number.isFinite(video.time) ? formatDuration(video.time * 1000) : '–';
    return { elapsed, resolution, audio, quality: quality === 'auto' ? 'Auto' : quality, videoTime };
}

function details(session, width, height) {
    if (!session) return [row(strong('Session')), [], row(dim('Select a session to see details.'))];
    const { elapsed, resolution, audio, quality, videoTime } = sessionInfo(session);
    const status = statusBadge(statusFor(session));
    const title = strong(`Session #${session.id}`);
    const line = (label, value) => across(dim(label), value, width);
    const connection = String(session.proxyLabel || session.proxy || 'Direct').replace(/^(.*?:\/\/)?[^/]*@/, '$1');
    const metrics = [
        ['Watched', elapsed], ['Resolution', resolution], ['Quality', quality], ['Audio', audio],
        ['Video time', videoTime], ['Frames', session.video?.frames ?? '–'],
    ];
    const rows = [across(title, status, width)];
    if (session.reason && height >= 10) {
        const words = String(session.reason).split(/\s+/);
        let text = '';
        for (const [index, word] of words.entries()) {
            if (text && size([text, ' ', word]) > width) {
                rows.push(row(dim(text)));
                text = '';
                rows.push(fit(dim(words.slice(index).join(' ')), width));
                break;
            }
            text += (text ? ' ' : '') + word;
        }
        if (text) rows.push(row(dim(text)));
    }
    rows.push([rule(width)]);
    if (height >= 16) {
        const half = Math.floor(width / 2);
        for (let i = 0; i < metrics.length; i += 2) {
            const [left, right] = [metrics[i], metrics[i + 1]];
            rows.push([], row(fit(dim(left[0]), half), dim(right[0])), row(fit(left[1], half), right[1]));
        }
    } else {
        rows.push(...metrics.map(([label, value]) => line(label, value)));
    }
    if (height - rows.length >= 3) rows.push([], [rule(width)]);
    if (height - rows.length >= 2) rows.push(row(dim('Connection')), row(connection));
    else rows.push(line('Connection', connection));
    return rows;
}

function dashboard(snapshot, state, width, height) {
    const sessions = snapshot.sessions || [];
    const selected = Math.max(0, Math.min(state.selected || 0, sessions.length - 1));
    const current = sessions[selected];
    const wide = width >= 88 && height >= 15;
    const pad = width >= 44 ? 2 : 1;
    const rightWidth = wide ? Math.min(41, Math.floor(width * 0.36)) : 0;
    const leftWidth = width - rightWidth - (wide ? 1 : 0);
    const inner = Math.max(1, leftWidth - 2 * pad);
    const viewers = Number.isFinite(snapshot.viewerCount) ? `${snapshot.viewerCount} ${snapshot.viewerCount === 1 ? 'viewer' : 'viewers'}` : 'Waiting for viewer count';
    const channel = row(strong(snapshot.channel || 'No channel'), dim('  ·  ' + viewers));
    const top = [topbar('dashboard', width)];
    if (height >= 21) top.push([]);
    if (height >= 7) top.push(row(space(pad), channel), [rule(width)]);
    const bottom = [];
    if (state.message && height >= 6) bottom.push(message(state, width));
    else if (height >= 10) bottom.push([rule(width)]);
    if (height >= 8) bottom.push(memoryBar(snapshot.resources, width, state.statusUrl));
    const commands = [];
    if (width >= 30) commands.push(['↑↓', 'Select']);
    if (width >= 39) commands.push(['a', 'Add']);
    if (width >= 83) commands.push(['d', 'Remove'], ['r', 'Reload']);
    if (width >= 112) commands.push(['q', 'Quality'], ['m', 'Mute']);
    if (width >= 58) commands.push(['s', 'Settings']);
    bottom.push(hints([...commands, ['?', 'Help'], ['Q', 'Quit']], width));

    const room = Math.max(0, height - top.length - bottom.length);
    const spare = room >= 15;
    const map = heatmap(sessions, selected, inner, Math.max(1, Math.floor((room - 4) / 2)));
    const left = [map.header];
    if (spare) left.push([]);
    left.push(...map.rows);
    if (map.legend.length && room >= 9) {
        if (spare) left.push([]);
        left.push(map.legend);
    }
    if (!wide && current) {
        const info = sessionInfo(current);
        const id = strong((inner >= 51 ? 'Session ' : '') + '#' + current.id);
        const details = row(id, '  ', statusBadge(statusFor(current)), dim('  ' + info.elapsed));
        if (spare) left.push([]);
        const summary = row(inner >= 66 && dim(info.resolution + '   '), info.quality, dim('  ' + info.audio));
        left.push(across(details, summary, inner, c.panel));
        if (room >= 12 && current.reason) left.push(row(dim(current.reason)));
    }
    if (room - left.length >= 3) {
        if (spare) left.push([]);
        left.push([rule(inner)]);
        if (spare) left.push([]);
        left.push(...activity(snapshot.logs, inner, room - left.length));
    }
    const right = wide ? details(current, rightWidth - 2 * pad, room) : [];
    const body = Array.from({ length: room }, (_, i) => {
        const main = [space(pad), fit(left[i], inner), space(pad)];
        if (!wide) return row(main);
        return row(main, span('│', c.lineStrong), space(pad), fit(right[i], rightWidth - 2 * pad), space(pad));
    });
    return [...top, ...body, ...bottom].slice(0, height);
}

module.exports = { dashboard, topbar, hints, message, statusBadge, formatDuration, formatMB };
