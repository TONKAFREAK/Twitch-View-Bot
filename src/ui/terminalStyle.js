const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { stripVTControlCharacters } = require('node:util');
const { default: stringWidth } = require('string-width');

// Load the same opaque color tokens used by the desktop UI, once per process.
const css = readFileSync(join(__dirname, '../gui/tokens.css'), 'utf8');
const color = Object.fromEntries(Array.from(css.matchAll(/--([\w-]+):\s*(#[\da-f]{6});/gi),
    ([, name, hex]) => [name.replace(/-(\w)/g, (_, c) => c.toUpperCase()), hex]));
color.banner = '#e82630'; // The original red TONKA wordmark.
Object.freeze(color);

function mix(a, b, amount) {
    return '#' + [1, 3, 5].map(i => {
        const start = parseInt(a.slice(i, i + 2), 16);
        const end = parseInt(b.slice(i, i + 2), 16);
        return Math.round(start + (end - start) * amount).toString(16).padStart(2, '0');
    }).join('');
}

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const widthOf = text => /^[\x20-\x7e]*$/.test(text) ? text.length : stringWidth(text);
const clean = text => stripVTControlCharacters(String(text ?? '')).replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, ' ');

// A row is a sequence of styled terminal cells. Never pass terminal commands
// from a log, a channel name or an editable value to either renderer.
function span(value, fg = color.ink, bg, bold = false) {
    const text = clean(value);
    return { text, width: widthOf(text), fg, bg, bold };
}

const strong = (value, fg, bg) => span(value, fg, bg, true);
const dim = value => span(value, color.ink3);
const space = (width, bg) => span(' '.repeat(Math.max(0, width)), color.ink, bg);
const rule = width => span('─'.repeat(Math.max(0, width)), color.lineStrong);
const row = (...values) => values.flat(Infinity).filter(item => item != null && item !== false)
    .map(item => typeof item === 'object' ? item : span(item)).filter(item => item.width);
const size = parts => row(parts).reduce((sum, item) => sum + item.width, 0);

function truncate(text, width, tail = false) {
    if (width < 1) return '';
    if (widthOf(text) <= width) return text;
    let left = width - 1;
    let cut = '';
    const segments = graphemes.segment(text);
    for (const { segment } of tail ? Array.from(segments).reverse() : segments) {
        left -= widthOf(segment);
        if (left < 0) break;
        cut = tail ? segment + cut : cut + segment;
    }
    return tail ? '…' + cut : cut + '…';
}

function fit(parts, width, bg, align = 'left') {
    const result = [];
    let free = Math.max(0, width);
    for (let item of row(parts)) {
        if (!free) break;
        if (item.width > free) {
            item = span(truncate(item.text, free), item.fg, item.bg || bg, item.bold);
            result.push(item);
            free -= item.width;
            break;
        }
        result.push(bg && !item.bg ? { ...item, bg } : item);
        free -= item.width;
    }
    const left = align === 'center' ? Math.floor(free / 2) : align === 'right' ? free : 0;
    if (left) result.unshift(space(left, bg));
    if (free - left) result.push(space(free - left, bg));
    return result;
}

function across(left, right, width, bg) {
    const end = size(right);
    if (end + 2 >= width) return fit(left, width, bg);
    return [...fit(left, width - end, bg), ...fit(right, end, bg)];
}

function focusLine(width) {
    return Array.from({ length: width }, (_, i) => {
        const t = 2 * i / Math.max(1, width - 1);
        return span('─', t < 1 ? mix(color.ringA, color.ringB, t) : mix(color.ringB, color.ringC, t - 1));
    });
}

function shortcut(key, label, primary = false) {
    const cap = primary ? strong(' ' + key + ' ', color.onAction, color.action)
        : span(' ' + key + ' ', color.ink, color.raise);
    return row(cap, span(' ' + label, color.ink2));
}

module.exports = { color, mix, clean, widthOf, span, strong, dim, space, rule, row, size, truncate,
    fit, across, focusLine, shortcut };
