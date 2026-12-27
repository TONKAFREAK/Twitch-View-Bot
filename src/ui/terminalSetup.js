const { launchHistory, recentChoices, streamerLogin, validCount } = require('./launchHistory');
const { TerminalPortraits } = require('./terminalPortraits');

// Both terminal prompts use the same choices. Typing a name or choosing a
// suggestion only advances to the count step, never directly to the dashboard.
class TerminalSetup {
    constructor(choices, defaultCount, history, output) {
        this.choices = choices;
        this.defaultCount = validCount(defaultCount) ? defaultCount : 1;
        this.history = history;
        this.portraits = new TerminalPortraits(output);
        this.streamers = choices.filter((item, i) => choices.findIndex(other => other.channel === item.channel) === i);
        this.channel = '';
        this.counts = [];
        this.value = '';
        this.selected = -1;
        this.error = '';
    }

    static async open({ channel, sessions, history = launchHistory(), output } = {}) {
        const entries = await history.read().catch(() => []);
        return new TerminalSetup(recentChoices(entries, channel, sessions), sessions, history, output);
    }

    get options() {
        return this.channel ? this.counts : this.streamers.map(row => row.channel);
    }

    get suggestedCount() {
        return this.counts[0] ?? this.defaultCount;
    }

    move(delta) {
        const size = this.options.length;
        if (!size) return;
        this.value = '';
        this.selected = this.selected < 0 ? (delta > 0 ? 0 : size - 1) : (this.selected + delta + size) % size;
        this.error = '';
    }

    edit(value) {
        this.value = value;
        this.selected = -1;
        this.error = '';
    }

    back() {
        const previous = this.channel;
        this.channel = '';
        this.edit('');
        this.selected = this.streamers.findIndex(item => item.channel === previous);
        if (this.selected < 0) this.value = previous;
    }

    submit(input = this.value) {
        const text = String(input).trim();
        // Prefix shortcuts with # so a numeric login or count stays literal.
        const index = /^#\d+$/.test(text) ? Number(text.slice(1)) - 1 : this.selected;
        const value = index >= 0 ? this.options[index] : text;
        this.error = '';
        if (value === undefined) {
            this.error = 'Choose a number from the list.';
        } else if (!this.channel) {
            const channel = streamerLogin(value);
            if (!channel) {
                this.error = 'Enter a Twitch username or channel link.';
                return;
            }
            this.channel = channel;
            const matches = this.choices.filter(row => row.channel === channel);
            this.counts = [...new Set([...matches, ...this.choices].map(row => row.count))];
            this.edit('');
        } else {
            if (/^\/?back$/i.test(text)) return this.back();
            const count = value === '' ? this.suggestedCount : /^\d+$/.test(value) ? Number(value) : NaN;
            if (!validCount(count)) {
                this.error = 'Enter a whole number from 0 to 1,000.';
                return;
            }
            return { channel: this.channel, count };
        }
    }

    async remember({ channel, count }) {
        const others = this.choices.filter(item => item.channel !== channel || item.count !== count);
        try {
            return await this.history.save([{ channel, count }, ...others]);
        } catch {
            return false;
        }
    }
}

module.exports = { TerminalSetup };
