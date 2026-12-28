const test = require('node:test');
const assert = require('node:assert/strict');
const { rewriteProxyUrl, shouldRewriteRequest, buildBlockedUrls } = require('../src/streamBridge');

const encode = (value, urlSafe = false) => Buffer.from(value).toString(urlSafe ? 'base64url' : 'base64');
const proxied = (path, origin, extra = '') =>
    `https://203.0.113.10${path}?${extra}${extra ? '&' : ''}__cpo=${encode(origin)}`;

test('restores Twitch IVS media endpoints to their real origins', () => {
    const cases = [
        ['/v1/playlist/abc.m3u8', 'https://use14.playlist.ttvnw.net'],
        ['/v1/segment/abc.mp4', 'https://87b24480e17e.j.cloudfront.hls.ttvnw.net'],
        ['/v1/segment/abc.ts', 'https://52a960.rufio.hls.live-video.net'],
        ['/probe', 'https://87b24480e17e.j.cloudfront.hls.ttvnw.net'],
        ['/', 'https://player.stats.live-video.net'],
        ['/', 'https://global.poe.live-video.net'],
        ['/player-web-v1.json', 'https://prod.ivs-device-config.live-video.net'],
        ['/149e9513/p.js', 'https://k.twitchcdn.net'],
        ['/assets/core.js', 'https://assets.twitch.tv'],
    ];
    for (const [path, origin] of cases) {
        assert.equal(rewriteProxyUrl(proxied(path, origin)), `${origin}${path}`, path);
    }
});

test('keeps playback token, Usher session, and Spade telemetry on the web proxy', () => {
    for (const origin of ['https://gql.twitch.tv', 'https://usher.ttvnw.net', 'https://spade.twitch.tv']) {
        assert.equal(rewriteProxyUrl(proxied('/gql', origin)), null, origin);
    }
});

test('keeps top-level document navigation on the proxy origin but rewrites subresources', () => {
    const mediaUrl = proxied('/v1/segment/abc.mp4', 'https://52a960.rufio.hls.live-video.net');
    assert.equal(shouldRewriteRequest(mediaUrl, 'Document'), null);
    assert.equal(shouldRewriteRequest(mediaUrl, 'XHR'), 'https://52a960.rufio.hls.live-video.net/v1/segment/abc.mp4');
});

test('keeps other query parameters, drops only __cpo, and handles URL-safe base64', () => {
    const url = proxied('/api/v2/channel/hls/channel.m3u8', 'https://usher.ttvnw.net', 'acmb=abc%3D%3D&sig=123');
    assert.equal(rewriteProxyUrl(url), null);
    const segment = `https://203.0.113.10/v1/segment/abc.mp4?dna=xyz&__cpo=${encode('https://edge.hls.live-video.net', true)}#frag`;
    assert.equal(rewriteProxyUrl(segment), 'https://edge.hls.live-video.net/v1/segment/abc.mp4?dna=xyz#frag');
});

test('ignores proxy URLs without a valid upstream origin hint', () => {
    for (const url of [
        'https://203.0.113.10/theburntpeanut',
        'https://203.0.113.10/__cpi.php?s=abc&__cpo=',
        'https://203.0.113.10/g/collect?__cpo=1',
        'https://203.0.113.10/probe?__cpo=not-a-url',
        'not a url',
    ]) {
        assert.equal(rewriteProxyUrl(url), null, url);
    }
});

test('optimization URL block list trims images/fonts/chat without touching media segments', () => {
    const all = buildBlockedUrls({ blockImages: true, blockFonts: true, disableChat: true });
    assert.ok(all.includes('*.png'));
    assert.ok(all.includes('*.jpg'));
    assert.ok(all.includes('*.woff2'));
    assert.ok(all.includes('*irc-ws.chat.twitch.tv*'));
    for (const url of all) {
        assert.doesNotMatch(url, /m3u8|\.ts\b|\.mp4/i, 'video playback URLs must never be blocked');
        assert.doesNotMatch(url, /gql|integrity|usher|playlist|segment/i);
    }
    assert.deepEqual(buildBlockedUrls({}), []);
    assert.deepEqual(buildBlockedUrls({ blockImages: false, blockFonts: false, disableChat: false }), []);
});

test('ad blocking never targets playback, usher, Spade, or player telemetry hosts', () => {
    const ads = buildBlockedUrls({ blockAds: true });
    assert.ok(ads.includes('*doubleclick.net*'));
    assert.ok(ads.includes('*googlesyndication.com*'));
    assert.ok(ads.includes('*ads.twitch.tv*'));
    for (const url of ads) {
        assert.doesNotMatch(url, /gql|integrity|usher|playlist|spade|player\.stats|live-video|m3u8|\.ts\b|\.mp4/i);
    }
    assert.deepEqual(buildBlockedUrls({ blockAds: false }), []);
    assert.deepEqual(buildBlockedUrls({}), []);
});
