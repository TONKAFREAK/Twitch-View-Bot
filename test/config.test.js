const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DEFAULT_CONFIG, mergeConfig, normalizeConfig, loadConfig, saveConfig } = require('../src/config');

test('normalizeConfig fills defaults, cleans channel names, and clamps limits', () => {
    const config = normalizeConfig({
        channel: 'https://www.twitch.tv/SomeChannel/',
        sessions: -5,
        proxies: [' http://127.0.0.1:8080 ', ''],
        limits: { memoryLimitMB: 8192, maxSessions: 12, enforceMode: 'unknown' },
        optimizations: { blockImages: false, disableChat: true },
    });
    assert.equal(config.channel, 'SomeChannel');
    assert.equal(config.sessions, 0);
    assert.deepEqual(config.proxies, ['http://127.0.0.1:8080']);
    assert.equal(config.limits.memoryLimitMB, 8192);
    assert.equal(config.limits.maxSessions, 12);
    assert.equal(config.limits.enforceMode, 'reject');
    assert.equal(config.limits.sessionMemoryMB, DEFAULT_CONFIG.limits.sessionMemoryMB);
    assert.equal(config.optimizations.blockImages, false);
    assert.equal(config.optimizations.blockFonts, true);
    assert.equal(config.optimizations.disableChat, true);
    assert.equal(config.optimizations.blockAds, true);
    assert.equal(config.limits.openConcurrency, 1);
    assert.equal(normalizeConfig({ limits: { openConcurrency: 99 } }).limits.openConcurrency, 8);
    assert.equal(normalizeConfig({ limits: { openConcurrency: 0 } }).limits.openConcurrency, 1);
    assert.equal(config.statusServer.enabled, true);
    assert.equal(config.statusServer.port, 0);
});

test('mergeConfig preserves nested defaults when applying partial edits', () => {
    const base = normalizeConfig({ limits: { memoryLimitMB: 8192 } });
    const merged = normalizeConfig(mergeConfig(base, { limits: { maxSessions: 5 }, quality: '480p' }));
    assert.equal(merged.limits.memoryLimitMB, 8192);
    assert.equal(merged.limits.maxSessions, 5);
    assert.equal(merged.quality, '480p');
    assert.equal(merged.channel, '');
});

test('loadConfig and saveConfig round-trip through a JSON file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'viewbot-config-'));
    const file = path.join(dir, 'config.json');
    const missing = loadConfig(file);
    assert.equal(missing.existed, false);
    assert.equal(missing.config.limits.memoryLimitMB, DEFAULT_CONFIG.limits.memoryLimitMB);

    const saved = saveConfig({ channel: 'fixture', limits: { memoryLimitMB: 8192 }, proxies: ['socks5://127.0.0.1:1080'] }, file);
    assert.equal(saved, file);
    const loaded = loadConfig(file);
    assert.equal(loaded.existed, true);
    assert.equal(loaded.config.channel, 'fixture');
    assert.equal(loaded.config.limits.memoryLimitMB, 8192);
    assert.deepEqual(loaded.config.proxies, ['socks5://127.0.0.1:1080']);
    fs.rmSync(dir, { recursive: true, force: true });
});
