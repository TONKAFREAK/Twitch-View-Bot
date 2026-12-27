const test = require('node:test');
const assert = require('node:assert/strict');
const { TerminalSetup } = require('../src/ui/terminalSetup');
const { recentChoices, streamerLogin, validCount } = require('../src/ui/launchHistory');

function memoryHistory(entries = []) {
    return {
        async read() { return entries; },
        async save(rows) { entries = rows; return true; },
    };
}

test('profile links and typed usernames resolve to the same streamer', () => {
    assert.equal(streamerLogin(' @Demo_Channel '), 'demo_channel');
    assert.equal(streamerLogin('https://m.twitch.tv/Demo_Channel/'), 'demo_channel');
    assert.equal(streamerLogin('https://twitch.tv.example.com/demo_channel'), '');
});

test('session counts must be whole numbers between 0 and 1,000 inclusive', () => {
    for (const count of [0, 1, 1000]) assert.equal(validCount(count), true);
    for (const count of [-1, 0.5, 1001, '5', null]) assert.equal(validCount(count), false);
});

test('a configured channel is a suggestion and zero still requires confirmation', async () => {
    const history = memoryHistory();
    const setup = await TerminalSetup.open({ history, channel: 'Example', sessions: 0 });
    assert.equal(setup.channel, '');
    assert.deepEqual(setup.options, ['example']);
    assert.equal(setup.submit(), undefined);
    assert.ok(setup.error);
    setup.move(1);
    assert.equal(setup.submit(), undefined);
    assert.equal(setup.channel, 'example');
    assert.equal(setup.suggestedCount, 0);
    assert.deepEqual(await history.read(), []);
    const confirmed = setup.submit();
    assert.deepEqual(confirmed, { channel: 'example', count: 0 });
    await setup.remember(confirmed);
    const next = await TerminalSetup.open({ history });
    assert.equal(next.channel, '');
    assert.deepEqual(next.streamers, [confirmed]);
});

test('streamers appear once and their own counts come first', async () => {
    const history = memoryHistory([
        { channel: 'other', count: 9 },
        { channel: 'example', count: 6 },
        { channel: 'example', count: 0 },
        { channel: 'other', count: 6 },
    ]);
    const setup = await TerminalSetup.open({ history });
    assert.deepEqual(setup.options, ['other', 'example']);
    setup.submit('https://www.twitch.tv/Example/?ref=home');
    assert.deepEqual(setup.options, [6, 0, 9]);
    assert.equal(setup.submit('#2').count, 0);
    const choice = setup.submit('6');
    await setup.remember(choice);
    const next = await TerminalSetup.open({ history });
    assert.deepEqual(next.options, ['example', 'other']);
    assert.equal((await history.read()).length, 4);
});

test('changing streamer and rejecting invalid answers do not save anything', async () => {
    const history = memoryHistory([{ channel: 'first', count: 5 }]);
    const setup = await TerminalSetup.open({ history });
    for (const value of ['', 'https://example.com/name', '#3', 'invalid name']) {
        assert.equal(setup.submit(value), undefined);
        assert.equal(setup.channel, '');
        assert.ok(setup.error);
    }
    setup.submit('#1');
    for (const value of ['-1', '1.5', '12x', '1001', '#99']) {
        assert.equal(setup.submit(value), undefined);
        assert.ok(setup.error);
    }
    setup.submit('back');
    setup.edit('@Second');
    setup.submit();
    assert.deepEqual(setup.submit('0'), { channel: 'second', count: 0 });
    assert.deepEqual(await history.read(), [{ channel: 'first', count: 5 }]);
});

test('malformed or unavailable local history never blocks manual setup', async () => {
    assert.deepEqual(recentChoices([null, { channel: 'bad!', count: 7 }, { channel: 'abc', count: -1 }]), []);
    const rows = Array.from({ length: 30 }, (_, i) => ({ channel: 'user_' + i, count: i }));
    assert.equal(recentChoices(rows, 'new', 4).length, 24);
    const offline = async () => { throw new Error('Unavailable'); };
    const setup = await TerminalSetup.open({ history: { read: offline, save: offline }, output: { isTTY: false } });
    setup.submit('123');
    assert.equal(setup.portraits.badge(setup.channel), '[1]');
    const choice = setup.submit('1000');
    assert.deepEqual(choice, { channel: '123', count: 1000 });
    assert.equal(await setup.remember(choice), false);
});
