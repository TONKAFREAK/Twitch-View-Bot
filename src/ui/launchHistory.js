// Shared by the desktop window and the two terminal interfaces.
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const LIMIT = 24;

function streamerLogin(input) {
    const match = String(input || '').trim().match(/^(?:(?:https?:\/\/)?(?:(?:www|m)\.)?twitch\.tv\/)?@?([a-z0-9_]{1,25})\/?(?:[?#].*)?$/i);
    return match ? match[1].toLowerCase() : '';
}

function validCount(count) {
    return Number.isInteger(count) && count >= 0 && count <= 1000;
}

function recentChoices(entries, channel, count) {
    const choices = [];
    for (const entry of Array.isArray(entries) ? entries.slice(0, LIMIT) : []) {
        const login = streamerLogin(entry?.channel);
        if (login && validCount(entry.count)) choices.push({ channel: login, count: entry.count });
    }
    const previous = streamerLogin(channel);
    if (previous && !choices.some(item => item.channel === previous)) {
        choices.unshift({ channel: previous, count: validCount(count) ? count : 1 });
    }
    return choices.slice(0, LIMIT);
}

// Match Electron's appData directory even when the terminal runs in another working directory.
function appDataDir() {
    if (process.platform === 'win32') return process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support');
    return process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
}

function launchHistory(appData = appDataDir()) {
    const dir = path.join(appData, 'Tonka ViewBot');
    const file = path.join(dir, 'recent-streamers.json');

    async function read() {
        try {
            return recentChoices(JSON.parse(await fs.readFile(file, 'utf8')));
        } catch (error) {
            if (error.code === 'ENOENT' || error instanceof SyntaxError) return [];
            throw error;
        }
    }

    async function save(entries) {
        if (!Array.isArray(entries)) return false;
        const history = entries.slice(0, LIMIT).map(({ channel, count }) => {
            if (typeof channel !== 'string' || !/^[a-z0-9_]{1,25}$/i.test(channel) || !validCount(count)) {
                throw new Error('Invalid launch history');
            }
            return { channel: channel.toLowerCase(), count };
        });
        await fs.mkdir(dir, { recursive: true, mode: 0o700 });
        const temp = `${file}.${process.pid}.tmp`;
        try {
            await fs.writeFile(temp, JSON.stringify(history), { mode: 0o600 });
            await fs.rename(temp, file);
        } catch (error) {
            await fs.unlink(temp).catch(() => {});
            throw error;
        }
        return true;
    }

    return { read, save };
}

module.exports = { launchHistory, recentChoices, streamerLogin, validCount };
