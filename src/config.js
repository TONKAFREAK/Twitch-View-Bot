const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_CONFIG = {
    channel: '',
    sessions: 1,
    useGPU: false,
    quality: 'auto',
    muted: false,
    audioOnly: false,
    webProxySites: [
        'https://proxyium.com/',
        'https://www.croxyproxy.com/',
        'https://www.blockaway.net/',
        'https://www.croxy.org',
        'https://www.croxy.network',
        'https://www.croxyproxy.net',
    ],
    proxies: [],
    limits: {
        memoryLimitMB: 4096,
        maxSessions: 30,
        sessionMemoryMB: 320,
        browserMemoryMB: 180,
        perSessionHeapMB: 256,
        openConcurrency: 1,
        enforceMode: 'reject',
    },
    optimizations: {
        blockImages: true,
        blockFonts: true,
        disableChat: false,
        blockAds: true,
    },
    monitorIntervalMs: 30000,
    statusServer: {
        enabled: true,
        port: 0,
    },
};

const clampNumber = (value, fallback, min, max) => {
    const number = Number(value);
    if (!Number.isFinite(number)) return fallback;
    return Math.min(max, Math.max(min, number));
};

function mergeConfig(base, override) {
    const result = {};
    const keys = new Set([...Object.keys(base || {}), ...Object.keys(override || {})]);
    for (const key of keys) {
        const a = base ? base[key] : undefined;
        const b = override ? override[key] : undefined;
        if (a && typeof a === 'object' && !Array.isArray(a) && b && typeof b === 'object' && !Array.isArray(b)) {
            result[key] = mergeConfig(a, b);
        } else if (b !== undefined) {
            result[key] = Array.isArray(b) ? [...b] : b;
        } else {
            result[key] = Array.isArray(a) ? [...a] : a;
        }
    }
    return result;
}

function normalizeConfig(input = {}) {
    const merged = mergeConfig(DEFAULT_CONFIG, input);
    const config = {
        channel: String(merged.channel || '').trim().replace(/^https?:\/\/(www\.)?twitch\.tv\//i, '').replace(/^\/+|\/+$/g, ''),
        sessions: Math.round(clampNumber(merged.sessions, DEFAULT_CONFIG.sessions, 0, 10000)),
        useGPU: Boolean(merged.useGPU),
        quality: String(merged.quality || 'auto').trim() || 'auto',
        muted: Boolean(merged.muted),
        audioOnly: Boolean(merged.audioOnly),
        webProxySites: (Array.isArray(merged.webProxySites) ? merged.webProxySites : DEFAULT_CONFIG.webProxySites)
            .map((site) => String(site || '').trim())
            .filter(Boolean),
        proxies: (Array.isArray(merged.proxies) ? merged.proxies : [])
            .map((proxy) => String(proxy || '').trim())
            .filter(Boolean),
        limits: {
            memoryLimitMB: clampNumber(merged.limits?.memoryLimitMB, DEFAULT_CONFIG.limits.memoryLimitMB, 128, 1024 * 1024),
            maxSessions: Math.round(clampNumber(merged.limits?.maxSessions, DEFAULT_CONFIG.limits.maxSessions, 0, 10000)),
            sessionMemoryMB: clampNumber(merged.limits?.sessionMemoryMB, DEFAULT_CONFIG.limits.sessionMemoryMB, 16, 16384),
            browserMemoryMB: clampNumber(merged.limits?.browserMemoryMB, DEFAULT_CONFIG.limits.browserMemoryMB, 32, 16384),
            perSessionHeapMB: clampNumber(merged.limits?.perSessionHeapMB, DEFAULT_CONFIG.limits.perSessionHeapMB, 64, 8192),
            openConcurrency: Math.round(clampNumber(merged.limits?.openConcurrency, DEFAULT_CONFIG.limits.openConcurrency, 1, 8)),
            enforceMode: merged.limits?.enforceMode === 'stop-oldest' ? 'stop-oldest' : 'reject',
        },
        optimizations: {
            blockImages: Boolean(merged.optimizations?.blockImages),
            blockFonts: Boolean(merged.optimizations?.blockFonts),
            disableChat: Boolean(merged.optimizations?.disableChat),
            blockAds: Boolean(merged.optimizations?.blockAds),
        },
        monitorIntervalMs: Math.round(clampNumber(merged.monitorIntervalMs, DEFAULT_CONFIG.monitorIntervalMs, 5000, 3600000)),
        statusServer: {
            enabled: merged.statusServer?.enabled !== false,
            port: Math.round(clampNumber(merged.statusServer?.port, 0, 0, 65535)),
        },
    };
    if (!config.webProxySites.length) config.webProxySites = [...DEFAULT_CONFIG.webProxySites];
    return config;
}

function resolveConfigPath(explicitPath) {
    return explicitPath || process.env.TWITCH_BOT_CONFIG || path.join(process.cwd(), 'config.json');
}

function loadConfig(explicitPath) {
    const filePath = resolveConfigPath(explicitPath);
    try {
        const raw = fs.readFileSync(filePath, 'utf8');
        return { config: normalizeConfig(JSON.parse(raw)), path: filePath, existed: true };
    } catch {
        return { config: normalizeConfig({}), path: filePath, existed: false };
    }
}

function saveConfig(config, explicitPath) {
    const filePath = resolveConfigPath(explicitPath);
    const normalized = normalizeConfig(config);
    fs.writeFileSync(filePath, JSON.stringify(normalized, null, 2) + '\n', 'utf8');
    return filePath;
}

module.exports = {
    DEFAULT_CONFIG,
    mergeConfig,
    normalizeConfig,
    resolveConfigPath,
    loadConfig,
    saveConfig,
};
