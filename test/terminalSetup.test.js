const test = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough } = require('node:stream');
const { TerminalSetup } = require('../src/ui/terminalSetup');
const { recentChoices, streamerLogin, validCount } = require('../src/ui/launchHistory');
const { promptQuestion } = require('../src/cli');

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
    assert.equal(setup.stage, 'count');
    assert.equal(setup.suggestedCount, 0);
    assert.deepEqual(await history.read(), []);
    assert.equal(setup.submit(), undefined);
    assert.equal(setup.stage, 'proxies');
    assert.equal(setup.count, 0);
    const confirmed = setup.submit('');
    assert.deepEqual(confirmed, { channel: 'example', count: 0, proxies: [] });
    await setup.remember(confirmed);
    const next = await TerminalSetup.open({ history });
    assert.equal(next.channel, '');
    assert.deepEqual(next.streamers, [{ channel: 'example', count: 0 }]);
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
    setup.submit('#2');
    assert.equal(setup.stage, 'proxies');
    assert.equal(setup.count, 0);
    setup.submit('back');
    assert.equal(setup.stage, 'count');
    setup.submit('6');
    assert.equal(setup.stage, 'proxies');
    const choice = setup.submit('http://127.0.0.1:8080');
    assert.deepEqual(choice, { channel: 'example', count: 6, proxies: ['http://127.0.0.1:8080'] });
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
    setup.submit('0');
    assert.equal(setup.stage, 'proxies');
    assert.deepEqual(setup.submit(''), { channel: 'second', count: 0, proxies: [] });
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
    setup.submit('1000');
    const choice = setup.submit('');
    assert.deepEqual(choice, { channel: '123', count: 1000, proxies: [] });
    assert.equal(await setup.remember(choice), false);
});

test('proxy step accepts pasted and saved proxies, clears, validates, and goes back', async () => {
    const history = memoryHistory([{ channel: 'first', count: 5 }]);
    const setup = await TerminalSetup.open({
        history,
        channel: 'first',
        sessions: 5,
        proxies: ['socks5://127.0.0.1:1080'],
    });
    setup.submit('#1');
    setup.submit('5');
    assert.equal(setup.stage, 'proxies');
    assert.equal(setup.count, 5);
    assert.deepEqual(setup.savedProxies, ['socks5://127.0.0.1:1080']);

    // Empty input keeps the saved proxies.
    assert.deepEqual(setup.submit(''), {
        channel: 'first',
        count: 5,
        proxies: ['socks5://127.0.0.1:1080'],
    });

    setup.submit('socks5://user:pass@127.0.0.1:1080');
    assert.match(setup.error, /Authenticated SOCKS/);
    setup.submit('not-a-proxy');
    assert.match(setup.error, /Invalid proxy/);

    const authenticated = setup.submit('203.0.113.5:6014:user:pass, http://user:pass@203.0.113.6:8080, http://203.0.113.7:6014:user:pass');
    assert.deepEqual(authenticated.proxies, [
        '203.0.113.5:6014:user:pass',
        'http://user:pass@203.0.113.6:8080',
        'http://203.0.113.7:6014:user:pass',
    ]);

    const pasted = setup.submit('127.0.0.1:8080, socks5://127.0.0.1:1080\nhttp://127.0.0.1:8080');
    assert.deepEqual(pasted, {
        channel: 'first',
        count: 5,
        proxies: ['http://127.0.0.1:8080', 'socks5://127.0.0.1:1080'],
    });
    assert.deepEqual(setup.submit('none').proxies, []);
    assert.deepEqual(setup.submit('direct').proxies, []);
    assert.deepEqual(setup.submit('-').proxies, []);

    setup.submit('back');
    assert.equal(setup.stage, 'count');
    setup.submit('3');
    assert.equal(setup.stage, 'proxies');
    assert.equal(setup.count, 3);
    setup.submit('back');
    setup.submit('back');
    assert.equal(setup.stage, 'streamer');
    assert.equal(setup.channel, '');
    assert.equal(setup.count, null);
});

test('plain terminal prompt collects pasted proxy lines and returns them for immediate use', async () => {
    const history = memoryHistory();
    const input = new PassThrough();
    const output = new PassThrough();
    let printed = '';
    output.on('data', (chunk) => { printed += chunk.toString('utf8'); });
    const pending = promptQuestion({ input, output, history, channel: '', sessions: 2, proxies: [], useGPU: false });
    input.write('fixture_channel\n2\nhttp://127.0.0.1:8080\nsocks5://127.0.0.1:1080\n');
    input.end();
    const selection = await pending;
    assert.deepEqual(selection, {
        streamer: 'fixture_channel',
        viewers: 2,
        proxies: ['http://127.0.0.1:8080', 'socks5://127.0.0.1:1080'],
        useGPU: false,
    });
    assert.match(printed, /Add proxies/);
    assert.match(printed, /Proxies \[direct\]/);
});
