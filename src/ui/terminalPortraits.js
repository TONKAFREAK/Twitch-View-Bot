// Only send inline images to terminals that advertise the iTerm image protocol.
// Other terminals and redirected output get a three-column text badge.
class TerminalPortraits {
    constructor(output = process.stdout, env = process.env) {
        this.enabled = output.isTTY && !env.TMUX && !env.STY && ['iTerm.app', 'WezTerm'].includes(env.TERM_PROGRAM);
        this.images = new Map();
    }

    badge(channel) {
        return this.images.get(channel) || `[${channel[0].toUpperCase()}]`;
    }

    async load(channel) {
        if (!this.enabled || this.images.has(channel) || !/^[a-z0-9_]{1,25}$/.test(channel)) return;
        this.images.set(channel, null);
        const options = { signal: AbortSignal.timeout(1800), redirect: 'error', credentials: 'omit' };
        try {
            const lookup = await fetch(`https://decapi.me/twitch/avatar/${channel}`, options);
            if (!lookup.ok) return;
            const url = (await lookup.text()).trim();
            if (!url.startsWith('https://static-cdn.jtvnw.net/jtv_user_pictures/')) return;
            const thumbnail = url.replace(/-\d+x\d+(?=\.(png|jpe?g)$)/i, '-70x70');
            const response = await fetch(thumbnail, options);
            const size = Number(response.headers.get('content-length'));
            if (!response.ok || !(size > 0 && size <= 131072)) return;
            const bytes = Buffer.from(await response.arrayBuffer());
            const png = bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a';
            const jpeg = bytes.subarray(0, 3).toString('hex') === 'ffd8ff';
            if (bytes.length !== size || !(png || jpeg)) return;
            this.images.set(channel, `\x1b]1337;File=inline=1;width=2;height=1:${bytes.toString('base64')}\x07 `);
        } catch { /* Keep the initial when offline or the image is unavailable. */ }
    }
}

module.exports = { TerminalPortraits };
