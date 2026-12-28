const { BANNER_LINES } = require('../banner');
const { color: c, span, strong, dim, space, rule, row, size, fit, across, truncate, focusLine, shortcut } = require('./terminalStyle');
const { topbar, hints, message } = require('./terminalDashboard');

const center = (parts, width) => fit(parts, width, undefined, 'center');

function banner(width, height) {
    const red = text => center(span(text, c.banner), width);
    const art = BANNER_LINES.slice(0, -2);
    const offset = Math.min(...art.map(line => line.search(/\S/)));
    const artWidth = Math.max(...art.map(line => line.length)) - offset;
    const logo = art.map(line => red(line.slice(offset).padEnd(artWidth)));
    const support = BANNER_LINES.at(-2).trim();
    const discord = red(BANNER_LINES.at(-1).trim());
    const copy = support.length <= width ? [red(support)]
        : [red(support.split(', ')[0] + ','), red(support.split(', ')[1])];
    if (width >= artWidth && height >= logo.length + copy.length + 1) return [...logo, ...copy, discord];
    if (height > logo.length && width >= artWidth) return [...logo, discord];
    if (height >= 2) return [red('TONKA'), discord];
    return height ? [red('TONKA')] : [];
}

function centered(lines, width, height) {
    const top = Math.max(0, Math.floor((height - lines.length) / 2));
    return Array.from({ length: height }, (_, i) => center(lines[i - top], width));
}

function field(value, placeholder, width, busy = false, invalid = false) {
    const text = span(value);
    const shown = text.width ? span(truncate(text.text, width - 4, true)) : dim(placeholder);
    const cursor = !busy && span('▏', c.action);
    const input = fit([' ', text.width ? [shown, cursor] : [cursor, shown]], width, c.raise);
    return [input, invalid ? [span('─'.repeat(width), c.loss)] : focusLine(width)];
}

function avatar(setup, channel) {
    const portraits = setup.portraits;
    if (portraits?.enabled) void portraits.load(channel);
    const badge = portraits?.badge(channel);
    const image = badge?.match(/^\x1b\]1337;File=inline=1;width=2;height=1:([a-zA-Z0-9+/=]+)\x07 /);
    if (image) return { ...space(3), image: image[1] };
    return strong(` ${channel[0]?.toUpperCase() || '·'} `, c.ink, c.thumb);
}

function recents(setup, width, room) {
    const { options, selected, streamers } = setup;
    if (room < 2 || !options.length) return [];
    const counting = setup.stage === 'count';
    const visible = Math.min(options.length, counting ? Math.max(1, Math.floor(width / 8)) : Math.min(5, room - 1));
    const first = Math.max(0, Math.min(selected - visible + 1, options.length - visible));
    const range = options.length > visible ? dim(`${first + 1}–${first + visible} of ${options.length}`) : [];
    const lines = [across(dim(counting ? 'Recent counts' : 'Recent streamers'), range, width)];
    const chips = [];
    for (let i = first; i < first + visible; i++) {
        const active = i === selected;
        if (counting) {
            if (chips.length) chips.push('  ');
            chips.push(strong(` ${options[i]} `, active ? c.page : c.ink2, active ? c.action : c.raise));
        } else {
            const { channel, count } = streamers[i];
            const name = row(active ? strong('› ') : '  ', avatar(setup, channel), ' ', span(channel, active ? c.ink : c.ink2));
            const total = dim(`${count} ${count === 1 ? 'session' : 'sessions'} `);
            lines.push(across(name, width >= 28 ? total : [], width, active ? c.raise : undefined));
        }
    }
    if (counting) lines.push(fit(chips, width));
    return lines;
}

function setupView(setup, width, height, notes) {
    const w = Math.max(1, Math.min(width - 4, 48));
    const stage = setup.stage || (setup.channel ? 'count' : 'streamer');
    const counting = stage === 'count';
    const optional = stage === 'proxies';
    const title = optional ? 'Add proxies' : counting ? 'Set up sessions' : 'Choose a streamer';
    const label = optional ? 'Proxies' : counting ? 'Number of sessions' : 'Streamer name';
    const lead = setup.channel ? row(avatar(setup, setup.channel), span(' twitch.tv/' + setup.channel, c.ink2),
        optional && dim(` · ${setup.count} ${setup.count === 1 ? 'session' : 'sessions'}`)) : dim('Use a Twitch username or link.');
    const value = setup.selected >= 0 ? setup.options[setup.selected] : setup.value;
    const placeholder = counting ? setup.suggestedCount : optional ? setup.savedProxies.join(', ') || 'Direct connection' : '';
    const art = banner(width, Math.max(0, height - (setup.options.length ? 12 : 10)));
    const head = [center(strong(title), w), center(lead, w)];
    if (height >= 12) head.push([]);
    const body = [
        across(strong(label), optional ? dim('Optional') : [], w),
        ...field(value, placeholder, w, setup.busy, Boolean(setup.error)),
    ];
    const available = height - art.length - head.length - body.length - 3;
    const extra = optional ? notes.map(text => fit(dim(text), w)) : recents(setup, w, available);
    const shortcuts = [];
    if (setup.options.length && w >= 32) shortcuts.push(shortcut('↑↓', 'Select'), '  ');
    shortcuts.push(shortcut('Enter', counting ? 'Confirm' : 'Continue', true));
    if (setup.channel) shortcuts.push('  ', shortcut('Esc', 'Back'));
    const footer = setup.error ? span(setup.error, c.loss)
        : setup.busy ? dim('Saving…') : shortcuts;
    const content = [...head, ...body];
    if (extra.length) content.push([], ...extra);
    if (content.length + art.length + 2 < height) content.push([]);
    content.push(center(footer, w));
    const lines = [...art, ...(art.length ? [[]] : []), ...content.map(parts => fit(parts, w))];
    return centered(lines.slice(-height), width, height);
}

function settings(config, state, width, height, fields, getPath) {
    const w = Math.max(1, Math.min(width - 4, 92));
    const lines = [];
    let lastGroup, selectedRow = 0;
    fields.forEach((field, i) => {
        if (lastGroup !== field.group) {
            if (lastGroup && height >= 16) lines.push([]);
            lastGroup = field.group;
            lines.push(row(strong(field.group), '  ', rule(w - field.group.length - 2)));
        }
        const active = i === state.settingsIndex;
        if (active) selectedRow = lines.length;
        const value = getPath(config, field.path);
        let display;
        if (value == null) display = dim('–');
        else if (field.type === 'bool') display = value ? span('● On', c.gain) : dim('○ Off');
        else if (Array.isArray(value)) display = dim(`${value.length} ${value.length === 1 ? 'entry' : 'entries'}`);
        else display = span(value, active ? c.ink : c.ink2);
        const label = row(active ? strong('› ') : '  ', span(field.label, active ? c.ink : c.ink2));
        const limit = Math.max(1, Math.floor(w * 0.4));
        const end = size(display) > limit ? fit(display, limit) : display;
        lines.push(across(label, [end, ' '], w, active ? c.raise : undefined));
    });
    const header = [topbar('settings', width)];
    const footer = [hints([['↑↓', 'Move'], ['Enter', 'Edit'], ['Esc', 'Back'], ['←→', 'Cycle'], ['Q', 'Quit']], width)];
    if (height >= 9) {
        header.push(center(across(dim(state.configPath || 'config.json'), dim(`${(state.settingsIndex || 0) + 1} / ${fields.length}`), w), width));
        if (height >= 24) header.push([]);
    }
    if (state.message && height > 5) footer.unshift(message(state, width));
    const room = Math.max(1, height - header.length - footer.length);
    let first = Math.max(0, Math.min(selectedRow - Math.floor(room / 2), lines.length - room));
    if (first && !lines[first].length) first--;
    const body = Array.from({ length: room }, (_, i) => center(fit(lines[first + i], w), width));
    return [...header, ...body, ...footer].slice(0, height);
}

function help(width, height) {
    const w = Math.max(1, Math.min(76, width - 4));
    const keys = [
        ['↑ ↓', 'Select a session'], ['a', 'Add'], ['d', 'Remove selected'], ['r', 'Reload'],
        ['q', 'Video quality'], ['m', 'Toggle mute'], ['o', 'Toggle audio-only'], ['p', 'Connection'],
        ['x', 'Remove all'], ['s', 'Settings'], ['Q / Ctrl+C', 'Quit'],
    ];
    const rows = [row(strong('Keyboard shortcuts')), []];
    const columns = w >= 62 ? 2 : 1;
    for (let i = 0; i < keys.length; i += columns) {
        rows.push(row(keys.slice(i, i + columns).map(([key, label]) =>
            fit([fit(strong(key), Math.min(12, Math.max(5, Math.floor(w / 4)))), span(label, c.ink2)], Math.floor(w / columns)))));
    }
    rows.push([], [rule(w)], [], row(strong('Viewer count')),
        row(dim('The channel audience is separate from the number of sessions.')));
    const body = centered(rows.slice(0, Math.max(0, height - 2)).map(parts => fit(parts, w)), width, Math.max(0, height - 2));
    return [topbar('help', width), ...body, hints([['Any key', 'Back']], width)];
}

function modalView(modal, width) {
    const w = Math.max(1, Math.min(58, width - 4));
    const inner = Math.max(1, w - 4);
    const confirm = modal.type === 'confirm';
    const title = modal.title || (confirm ? 'Confirm' : 'Input');
    const parts = [[], row(strong(title)), [], row(span(confirm ? modal.message : modal.label, c.ink2))];
    if (!confirm) {
        const value = String(modal.value ?? '');
        parts.push(...field(modal.mask ? '•'.repeat(value.length) : value, '', inner, false, Boolean(modal.error)));
    }
    if (modal.hint) parts.push(row(dim(modal.hint)));
    if (modal.error) parts.push(row(span(modal.error, c.loss)));
    parts.push([], row(shortcut('Enter', confirm ? 'Confirm' : 'Save', true), '  ', shortcut('Esc', 'Cancel')), []);
    return parts.map(line => fit(['  ', fit(line, inner, c.panel), '  '], w, c.panel));
}

module.exports = { banner, centered, setupView, settings, help, modalView };
