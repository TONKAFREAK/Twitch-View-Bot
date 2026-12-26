const test = require('node:test');
const assert = require('node:assert/strict');
const {
    QUALITY_CHOICES,
    normalizeQuality,
    qualityOptionLabel,
    matchQualityOption,
    pickQualityOption,
} = require('../src/sessionControl');

test('normalizeQuality maps aliases to Twitch quality tokens', () => {
    assert.equal(normalizeQuality('auto'), 'auto');
    assert.equal(normalizeQuality('BEST'), 'source');
    assert.equal(normalizeQuality('source'), 'source');
    assert.equal(normalizeQuality('720p60'), '720p');
    assert.equal(normalizeQuality('160p30'), '160p');
    assert.equal(normalizeQuality('1080p'), '1080p');
    assert.equal(normalizeQuality('bogus'), 'auto');
    assert.ok(QUALITY_CHOICES.includes('source'));
});

test('quality option labels and matching understand Twitch menu text', () => {
    assert.equal(qualityOptionLabel('Auto'), 'auto');
    assert.equal(qualityOptionLabel('1440p602k(Source)'), 'source');
    assert.equal(qualityOptionLabel('1080p60'), '1080p');
    assert.equal(qualityOptionLabel('720p60'), '720p');
    assert.equal(qualityOptionLabel('160p30'), '160p');
    assert.equal(qualityOptionLabel('Back to Video Player Settings'), null);
    assert.equal(qualityOptionLabel('QualityAuto'), null);

    assert.equal(matchQualityOption('Auto', 'auto'), true);
    assert.equal(matchQualityOption('160p30', '160p'), true);
    assert.equal(matchQualityOption('720p60', '720p60'), true);
    assert.equal(matchQualityOption('720p60', '480p'), false);
    assert.equal(matchQualityOption('1440p602k(Source)', 'source'), true);
});

test('pickQualityOption falls back to the highest resolution for source', () => {
    const options = ['Auto', '1080p60', '720p60', '360p30', '160p30'].map((text) => ({ text, element: text }));
    assert.equal(pickQualityOption(options, 'auto').text, 'Auto');
    assert.equal(pickQualityOption(options, '480p'), null);
    assert.equal(pickQualityOption(options, '360p').text, '360p30');
    // No explicit "(Source)" option: choose the highest numbered resolution.
    assert.equal(pickQualityOption(options, 'source').text, '1080p60');
});
