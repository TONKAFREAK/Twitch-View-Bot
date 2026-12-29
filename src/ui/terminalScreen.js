const { stripVTControlCharacters } = require('node:util');
const { isBuiltin } = require('node:module');
const { StringDecoder } = require('node:string_decoder');
const { color } = require('./terminalStyle');

const stripAnsi = text => stripVTControlCharacters(String(text ?? '').replace(/\x1b\]1337;File=[^\x07]*\x07/g, '  '));
const ansiColor = hex => hex.slice(1).match(/../g).map(x => parseInt(x, 16)).join(';');

// The same rows also work in Node 22 and terminals without the native package.
function ansiLine(parts) {
    let lastFg, lastBg, bold = false;
    let line = '';
    for (const part of parts) {
        const bg = part.bg || color.page;
        if (bg !== lastBg) line += '\x1b[48;2;' + ansiColor(bg) + 'm';
        if (part.fg !== lastFg) line += '\x1b[38;2;' + ansiColor(part.fg) + 'm';
        if (part.bold !== bold) line += part.bold ? '\x1b[1m' : '\x1b[22m';
        lastBg = bg;
        lastFg = part.fg;
        bold = part.bold;
        line += part.image ? '\x1b]1337;File=inline=1;width=2;height=1:' + part.image + '\x07 ' : part.text;
    }
    return line + '\x1b[0m';
}

function ansiScreen({ input, resize }, { stdin, stdout } = process) {
    const wasRaw = stdin.isRaw;
    const decoder = new StringDecoder('utf8');
    const onData = chunk => {
        const sequence = typeof chunk === 'string' ? chunk : decoder.write(chunk);
        if (sequence) input(sequence);
    };
    if (stdout.isTTY) stdout.write('\x1b[?1049h\x1b[?25l');
    if (stdin.isTTY) stdin.setRawMode(true);
    stdin.on('data', onData);
    stdout.on('resize', resize);
    let previous;
    return {
        get width() { return stdout.columns || 110; },
        get height() { return stdout.rows || 34; },
        draw(lines, repaint = false) {
            // Address rows directly. A newline after a full-width row can
            // advance twice in a wrapping terminal and scroll away row one.
            const frame = lines.map((parts, i) => '\x1b[' + (i + 1) + ';1H' + ansiLine(parts)).join('') + '\x1b[H';
            if (repaint || frame !== previous) stdout.write(frame);
            previous = frame;
        },
        destroy() {
            stdin.off('data', onData);
            stdout.off('resize', resize);
            if (stdin.isTTY) stdin.setRawMode(Boolean(wasRaw));
            if (!stdin.listenerCount('data')) stdin.pause();
            if (stdout.isTTY) stdout.write('\x1b[?25h\x1b[?1049l\x1b[0m');
        },
    };
}

function keySequence(key) {
    if (key.ctrl && key.name === 'c') return '\x03';
    if (key.ctrl && key.name === 'u') return '\x15';
    if (key.name === 'tab' && key.shift) return '\x1b[Z';
    const keys = { up: '\x1b[A', down: '\x1b[B', right: '\x1b[C', left: '\x1b[D',
        escape: '\x1b', return: '\r', enter: '\r', backspace: '\x7f', delete: '\x1b[3~', tab: '\t' };
    return keys[key.name] ?? key.sequence;
}

// OpenTUI owns the alternate screen, input parser, resize events and diffing.
// Keep one text node per row so changing a clock doesn't rebuild the dashboard.
function bindOpenTui(core, renderer, { input, paste, resize }, session) {
    const { BoxRenderable, TextRenderable, StyledText, TextAttributes, ImageRenderable, RGBA } = core;
    const surface = new BoxRenderable(renderer, {
        id: 'terminal', width: '100%', height: '100%', flexDirection: 'column',
        backgroundColor: color.page, overflow: 'hidden',
    });
    renderer.root.add(surface);
    const rows = [];
    const colors = new Map();
    const rgba = hex => {
        if (!colors.has(hex)) colors.set(hex, RGBA.fromHex(hex));
        return colors.get(hex);
    };
    const onKey = key => input(keySequence(key));
    const onPaste = event => paste(new TextDecoder().decode(event.bytes));
    const repaintScreen = () => {
        if (renderer.isDestroyed) return;
        if (session) session.repaint = true;
        renderer.requestRender();
    };
    renderer.keyInput.on('keypress', onKey);
    renderer.keyInput.on('paste', onPaste);
    renderer.on('resize', resize);
    renderer.on('focus', repaintScreen);
    renderer.once('destroy', () => {
        renderer.keyInput.off('keypress', onKey);
        renderer.keyInput.off('paste', onPaste);
        renderer.off('resize', resize);
        renderer.off('focus', repaintScreen);
    });

    function updateRow(parts, y) {
        if (!rows[y]) {
            const text = new TextRenderable(renderer, {
                id: 'line-' + y, width: '100%', height: 1, flexShrink: 0,
                wrapMode: 'none', selectable: false, fg: color.ink, bg: color.page,
            });
            surface.add(text);
            rows.push({ text });
        }
        const line = rows[y];
        const signature = JSON.stringify(parts);
        if (line.signature === signature) return;
        line.signature = signature;
        line.text.content = new StyledText(parts.map(part => ({
            __isChunk: true, text: part.text, fg: rgba(part.fg), bg: rgba(part.bg || color.page),
            attributes: part.bold ? TextAttributes.BOLD : TextAttributes.NONE,
        })));
        const photo = parts.findIndex(part => part.image);
        if (photo === -1) {
            line.image?.destroy();
            line.image = null;
        } else {
            const left = parts.slice(0, photo).reduce((x, part) => x + part.width, 0);
            if (!line.image) {
                line.image = new ImageRenderable(renderer, {
                    position: 'absolute', top: y, left, width: 2, height: 1, fit: 'cover', zIndex: 1,
                });
                surface.add(line.image);
            }
            line.image.left = left;
            if (line.photo !== parts[photo].image) line.image.source = Buffer.from(parts[photo].image, 'base64');
        }
        line.photo = parts[photo]?.image;
    }

    return {
        get width() { return renderer.width; },
        get height() { return renderer.height; },
        idle: () => renderer.idle(),
        draw(lines, repaint = false) {
            if (renderer.isDestroyed) return;
            while (rows.length > lines.length) {
                const last = rows.pop();
                last.image?.destroy();
                last.text.destroy();
            }
            lines.forEach(updateRow);
            if (repaint) repaintScreen();
        },
        destroy() { renderer.destroy(); },
    };
}

function nativeSupported() {
    const [major, minor] = process.versions.node.split('.').map(Number);
    return (major > 26 || (major === 26 && minor >= 4)) && isBuiltin('node:ffi');
}

async function openTuiScreen(events, { stdin, stdout } = process) {
    // Core's ESM graph is asynchronous. Do not load it on the GUI or plain CLI path.
    const core = await import('@opentui/core');
    // A native child can write to the console without touching Node's streams.
    // A normal requestRender() then emits only differences from a stale frame.
    // Force presentation through OpenTUI's output queue, retaining its ordering,
    // backpressure and synchronized writes. Never race it with a raw clear.
    class TerminalSession extends core.NativeSession {
        repaint = false;
        render(force, frame) {
            const status = super.render(force || this.repaint, frame);
            if (status !== core.NativeSessionRenderStatus.Skipped) this.repaint = false;
            return status;
        }
    }
    const session = new TerminalSession(stdout);
    let renderer;
    try {
        renderer = await core.createCliRenderer({
            stdin, stdout, nativeSession: session,
            screenMode: 'alternate-screen', backgroundColor: color.page,
            consoleMode: 'disabled', useMouse: false, useKittyKeyboard: null,
            exitOnCtrlC: false, exitSignals: [], debounceDelay: 40,
        });
        // OpenTUI handles SIGWINCH on process.stdout. Embedded terminals can
        // also deliver their dimensions as stream events, especially on Windows.
        if (stdout !== process.stdout || process.platform === 'win32') {
            const onSize = () => {
                if (stdout.columns > 0 && stdout.rows > 0) renderer.requestResize(stdout.columns, stdout.rows);
            };
            stdout.on('resize', onSize);
            renderer.once('destroy', () => stdout.off('resize', onSize));
        }
        return bindOpenTui(core, renderer, events, session);
    } catch (error) {
        if (renderer) renderer.destroy();
        else if (session.open) session.dispose();
        throw error;
    }
}

module.exports = { ansiLine, stripAnsi, ansiScreen, nativeSupported, openTuiScreen, bindOpenTui };
