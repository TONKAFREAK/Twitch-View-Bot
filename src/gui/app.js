(() => {
    'use strict';

    const $ = (selector, root = document) => root.querySelector(selector);
    const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
    const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
    const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ESC[char]);
    const MINUS = '−';

    const state = {
        snapshot: null,
        sessions: new Map(),
        openingAtLaunch: new Set(),
        selectedId: null,
        view: 'sessions',
        topic: 'playback',
        settingsStale: false,
        lastViewerString: null,
        connected: false,
        sse: null,
        pollTimer: null,
        tickTimer: null,
        confirmRemove: null,
        onboardingStep: 1,
        onboardingChannel: '',
        onboardingCount: 0,
        recentChoices: [],
        pointerTipTimer: null,
        tooltipTarget: null,
        toasts: [],
        lastConfigSaveAt: 0,
        renderedDetailKey: null,
        renderedSettingsConfig: null,
        renderedSettingsTopic: null,
    };

    const QUALITY_ORDER = ['auto', '160p', '360p', '480p', '720p', '1080p', 'source'];
    const QUALITY_LABELS = {
        auto: 'Auto',
        '160p': '160p',
        '360p': '360p',
        '480p': '480p',
        '720p': '720p',
        '1080p': '1080p',
        source: 'Source',
    };
    const STATUS_LABELS = {
        playing: 'Playing',
        opening: 'Opening',
        recovering: 'Restoring',
        unverified: 'Unverified',
        blocked: 'Blocked',
        failed: 'Failed',
        closed: 'Closed',
    };

    /* Formatting */

    function formatNumber(value) {
        if (!Number.isFinite(Number(value))) return '–';
        return Math.round(Number(value)).toLocaleString('en-US');
    }

    function formatMB(mb) {
        if (!Number.isFinite(Number(mb))) return '–';
        if (Number(mb) >= 1024) return `${(Number(mb) / 1024).toFixed(1)} GB`;
        return `${Math.round(Number(mb))} MB`;
    }

    function formatDuration(seconds) {
        if (!Number.isFinite(Number(seconds)) || seconds < 0) return '–';
        const total = Math.floor(Number(seconds));
        const h = Math.floor(total / 3600);
        const m = Math.floor((total % 3600) / 60);
        const s = total % 60;
        if (h > 0) return `${h} h ${String(m).padStart(2, '0')} m`;
        return `${m}:${String(s).padStart(2, '0')}`;
    }

    function formatClock(iso) {
        if (!iso) return '–';
        const date = new Date(iso);
        if (Number.isNaN(date.getTime())) return '–';
        return date.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
    }

    function formatAge(iso) {
        if (!iso) return 'just now';
        const then = new Date(iso).getTime();
        if (!Number.isFinite(then)) return 'just now';
        const seconds = Math.max(0, Math.round((Date.now() - then) / 1000));
        if (seconds < 5) return 'just now';
        if (seconds < 60) return `${seconds} s ago`;
        const minutes = Math.round(seconds / 60);
        if (minutes < 60) return `${minutes} min ago`;
        return new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
    }

    function formatTime(seconds) {
        if (!Number.isFinite(Number(seconds))) return '–';
        return formatDuration(Number(seconds));
    }

    function qualityLabel(value) {
        return QUALITY_LABELS[value] || String(value || 'Auto');
    }

    function proxyDetails(session) {
        const proxy = String(session.proxy || '').trim();
        const site = String(session.proxySite || session.proxyLabel || '').trim();
        if (!proxy && !site) return { type: 'Direct' };

        const raw = proxy || site;
        const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw);
        const type = proxy ? 'Custom' : 'Site';
        try {
            const url = new URL(hasScheme ? raw : `https://${raw}`);
            if (proxy) {
                const protocol = url.protocol.slice(0, -1).toUpperCase();
                const isIP = /^[\d.]+$/.test(url.hostname) || url.hostname.startsWith('[');
                return {
                    type: hasScheme && ['HTTP', 'HTTPS', 'SOCKS4', 'SOCKS5'].includes(protocol) ? protocol : type,
                    label: isIP ? 'IP' : 'Host',
                    value: url.hostname,
                };
            }
            if (['http:', 'https:'].includes(url.protocol) && url.hostname && !url.username && !url.password) {
                return { type, label: 'Site', value: url.host, href: url.href };
            }
        } catch {
            // Never use an unparsed proxy label or a credential-bearing URL as a link.
        }
        return { type, label: proxy ? 'IP' : 'Site', value: '–' };
    }

    function audioSummary(session) {
        if (session.audioOnly) return 'Audio-only';
        if (session.muted) return 'Muted';
        return 'Sound on';
    }

    /* Toasts */

    const toastRegion = $('#toast-region');

    function toastWordsLength(text) {
        return String(text || '').trim().split(/\s+/).filter(Boolean).length;
    }

    function toastDuration(title, text, actionLabel) {
        const words = toastWordsLength(`${title} ${text}`);
        let duration = 4000 + Math.min(10, Math.ceil(words / 10)) * 1000;
        if (actionLabel) duration = Math.max(8000, duration);
        return duration;
    }

    function removeToast(entry, immediate = false) {
        if (!entry || entry.removed) return;
        entry.removed = true;
        if (entry.el.contains(state.tooltipTarget)) hideTooltip();
        if (entry.timer) clearTimeout(entry.timer);
        if (entry.pausedRemaining != null) entry.pausedRemaining = null;
        const finish = () => {
            entry.el.remove();
            state.toasts = state.toasts.filter((item) => item !== entry);
        };
        if (immediate) finish();
        else {
            entry.el.classList.add('closing');
            setTimeout(finish, 140);
        }
    }

    function pauseToast(entry) {
        if (!entry || entry.removed || entry.persistent || entry.timer == null) return;
        clearTimeout(entry.timer);
        entry.timer = null;
        entry.pausedRemaining = Math.max(0, entry.endsAt - Date.now());
    }

    function resumeToast(entry) {
        if (!entry || entry.removed || entry.persistent || entry.timer || entry.pausedRemaining == null) return;
        entry.endsAt = Date.now() + entry.pausedRemaining;
        entry.pausedRemaining = null;
        entry.timer = setTimeout(() => removeToast(entry), Math.max(0, entry.endsAt - Date.now()));
    }

    function refreshToastTimersForVisibility() {
        for (const entry of state.toasts) {
            if (document.hidden) pauseToast(entry);
            else resumeToast(entry);
        }
    }

    function showToast({ title, text = '', kind = 'info', actionLabel = null, onAction = null, key = null }) {
        const fullKey = key || `${kind}:${title}:${text}`;
        const existing = state.toasts.find((item) => !item.removed && item.key === fullKey);
        if (existing) {
            existing.count += 1;
            const countEl = $('.toast-count', existing.el);
            if (countEl) countEl.textContent = `×${existing.count}`;
            if (!existing.persistent) {
                if (existing.timer) clearTimeout(existing.timer);
                existing.timer = null;
                existing.pausedRemaining = null;
                existing.endsAt = Date.now() + existing.duration;
                existing.timer = setTimeout(() => removeToast(existing), existing.duration);
            }
            return existing;
        }
        const persistent = kind === 'error';
        const isSaved = kind === 'saved';
        const duration = isSaved ? 1800 : toastDuration(title, text, actionLabel);
        const el = document.createElement('div');
        el.className = isSaved ? 'toast saved' : 'toast';
        el.setAttribute('role', kind === 'error' ? 'alert' : 'status');
        if (isSaved) {
            el.innerHTML = `
                <svg class="check" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"></path></svg>
                <span class="toast-title">${esc(title)}</span>`;
        } else {
            el.innerHTML = `
                <div class="toast-body">
                    <div class="toast-title">${esc(title)} <span class="toast-count prices"></span></div>
                    ${text ? `<div class="toast-text">${esc(text)}</div>` : ''}
                    ${actionLabel ? '<div class="toast-action"><button class="btn" type="button">' + esc(actionLabel) + '</button></div>' : ''}
                </div>
                <button class="toast-close" type="button" aria-label="Dismiss notification" data-tip="Dismiss">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"></path></svg>
                </button>`;
        }
        const entry = {
            el, key: fullKey, kind, persistent, duration, count: 1,
            timer: null, endsAt: Date.now() + duration, pausedRemaining: null, removed: false,
        };
        const closeBtn = $('.toast-close', el);
        if (closeBtn) closeBtn.addEventListener('click', () => removeToast(entry));
        bindTooltip(el);
        if (actionLabel) {
            const actionBtn = $('.toast-action .btn', el);
            if (actionBtn) actionBtn.addEventListener('click', () => {
                removeToast(entry);
                try { onAction?.(); } catch {}
            });
        }
        el.addEventListener('mouseenter', () => pauseToast(entry));
        el.addEventListener('mouseleave', () => resumeToast(entry));
        el.addEventListener('focusin', () => pauseToast(entry));
        el.addEventListener('focusout', () => resumeToast(entry));

        // Keep errors; cap the deck at six, and show at most three non-errors.
        const visibleNonErrors = state.toasts.filter((item) => !item.removed && !item.persistent);
        if (!persistent && visibleNonErrors.length >= 3) removeToast(visibleNonErrors[0]);
        state.toasts.push(entry);
        const all = state.toasts.filter((item) => !item.removed);
        if (all.length > 6) {
            const trimmable = all.find((item) => !item.persistent);
            if (trimmable) removeToast(trimmable, true);
        }
        toastRegion.appendChild(el);
        if (!persistent) {
            entry.timer = setTimeout(() => removeToast(entry), duration);
        }
        return entry;
    }

    function errorToast(title, text, retry) {
        showToast({ title, text, kind: 'error', actionLabel: retry ? 'Try again' : null, onAction: retry });
    }

    /* Tooltip (custom, no title attributes) */

    const tooltip = $('#tooltip');

    function showTooltip(target) {
        const text = target.getAttribute('data-tip');
        if (!text || !target.isConnected || target.closest('.toast.closing') || !target.getClientRects().length) return;
        state.tooltipTarget = target;
        tooltip.textContent = text;
        tooltip.hidden = false;
        tooltip.classList.remove('hiding');
        const rect = target.getBoundingClientRect();
        const tipRect = tooltip.getBoundingClientRect();
        let left = rect.left + rect.width / 2 - tipRect.width / 2;
        left = Math.max(8, Math.min(window.innerWidth - tipRect.width - 8, left));
        let top = rect.top - tipRect.height - 8;
        if (top < 8) top = rect.bottom + 8;
        tooltip.style.left = `${Math.round(left)}px`;
        tooltip.style.top = `${Math.round(top)}px`;
        requestAnimationFrame(() => {
            if (state.tooltipTarget === target) tooltip.classList.add('show');
        });
    }

    function hideTooltip() {
        if (state.pointerTipTimer) {
            clearTimeout(state.pointerTipTimer);
            state.pointerTipTimer = null;
        }
        state.tooltipTarget = null;
        if (tooltip.hidden) return;
        tooltip.classList.remove('show');
        tooltip.classList.add('hiding');
        setTimeout(() => {
            if (!tooltip.classList.contains('show')) {
                tooltip.hidden = true;
                tooltip.classList.remove('hiding');
            }
        }, 90);
    }

    function bindTooltip() {
        // Tooltips use one delegated pointer/focus listener on document for every [data-tip] element.
    }

    document.addEventListener('pointerover', (event) => {
        const target = event.target.closest?.('[data-tip]');
        if (!target || event.pointerType === 'touch') return;
        if (target.closest('#session-grid') && state.tooltipTarget?.closest('#session-grid')) {
            showTooltip(target);
            return;
        }
        if (state.pointerTipTimer) clearTimeout(state.pointerTipTimer);
        state.pointerTipTimer = setTimeout(() => showTooltip(target), 300);
    });
    document.addEventListener('pointerout', (event) => {
        const target = event.target.closest?.('[data-tip]');
        if (!target) return;
        if (target.closest('#session-grid') && event.relatedTarget?.closest?.('#session-grid [data-tip]')) return;
        hideTooltip();
    });
    document.addEventListener('focusin', (event) => {
        const target = event.target.closest?.('[data-tip]');
        if (!target || !target.matches(':focus-visible')) return;
        if (state.pointerTipTimer) clearTimeout(state.pointerTipTimer);
        state.pointerTipTimer = setTimeout(() => {
            if (document.activeElement === target) showTooltip(target);
        }, 300);
    });
    document.addEventListener('focusout', () => hideTooltip());
    window.addEventListener('scroll', () => hideTooltip(), true);
    window.addEventListener('resize', () => hideTooltip());

    /* API */

    async function api(path, options = {}) {
        const init = { ...options, headers: { ...(options.headers || {}) } };
        if (init.body && typeof init.body !== 'string') {
            init.body = JSON.stringify(init.body);
            init.headers['Content-Type'] = 'application/json';
        }
        const response = await fetch(path, init);
        let data = null;
        try { data = await response.json(); } catch {}
        if (!response.ok) {
            const err = new Error((data && data.reason) || `The request didn’t go through (${response.status}).`);
            err.data = data;
            throw err;
        }
        if (data && data.ok === false) {
            const reason = (data.errors && data.errors[0]) || data.reason || 'The action didn’t finish.';
            const err = new Error(reason);
            err.data = data;
            throw err;
        }
        return data;
    }

    /* Saved feedback */

    function showSaved() {
        showToast({ title: 'Saved', kind: 'saved', key: 'saved-toast' });
    }

    function shake(el) {
        if (!el) return;
        el.classList.remove('shake');
        void el.offsetWidth;
        el.classList.add('shake');
        setTimeout(() => el.classList.remove('shake'), 380);
    }

    /* State helpers */

    function sessionList() {
        return [...state.sessions.values()].sort((a, b) => a.id - b.id);
    }

    function selectedSession() {
        return state.selectedId != null ? state.sessions.get(state.selectedId) || null : null;
    }

    function ensureSelection() {
        const list = sessionList();
        if (!list.length) {
            state.selectedId = null;
            return;
        }
        if (state.selectedId == null || !state.sessions.has(state.selectedId)) {
            const playing = list.find((session) => statusInfo(session).key === 'playing');
            state.selectedId = (playing || list[0]).id;
        }
    }

    function syncSessionsFromSnapshot(sessions) {
        state.sessions = new Map((sessions || []).map((session) => [session.id, session]));
        ensureSelection();
    }

    function updateSnapshotSession(session) {
        if (!session || session.id == null) return;
        state.sessions.set(session.id, session);
        if (state.snapshot) {
            state.snapshot.sessions = sessionList();
            state.snapshot.counts = countSessions();
        }
        ensureSelection();
    }

    function removeSnapshotSession(id) {
        state.sessions.delete(id);
        if (state.snapshot) {
            state.snapshot.sessions = sessionList();
            state.snapshot.counts = countSessions();
        }
        ensureSelection();
    }

    function countSessions() {
        const counts = { total: 0, playing: 0, unverified: 0, blocked: 0, failed: 0 };
        for (const session of state.sessions.values()) {
            counts.total += 1;
            if (counts[session.status] !== undefined) counts[session.status] += 1;
        }
        return counts;
    }

    function configValue(path) {
        return path.split('.').reduce((value, key) => (value == null ? value : value[key]), state.snapshot?.config);
    }

    function setLocalConfig(patch) {
        if (!state.snapshot) return;
        const apply = (target, source) => {
            for (const [key, value] of Object.entries(source)) {
                if (value && typeof value === 'object' && !Array.isArray(value)) {
                    if (!target[key] || typeof target[key] !== 'object') target[key] = {};
                    apply(target[key], value);
                } else {
                    target[key] = Array.isArray(value) ? [...value] : value;
                }
            }
        };
        apply(state.snapshot.config, patch);
    }

    function pathPatch(path, value) {
        const keys = path.split('.');
        const root = {};
        let current = root;
        for (let i = 0; i < keys.length - 1; i++) {
            current[keys[i]] = {};
            current = current[keys[i]];
        }
        current[keys[keys.length - 1]] = value;
        return root;
    }

    function setPath(obj, path, value) {
        const keys = path.split('.');
        let current = obj;
        for (let i = 0; i < keys.length - 1; i++) {
            if (!current[keys[i]] || typeof current[keys[i]] !== 'object') current[keys[i]] = {};
            current = current[keys[i]];
        }
        current[keys[keys.length - 1]] = value;
    }

    /* Views and tabs */

    function updateTabThumb() {
        const tabs = $('#main-tabs');
        const thumb = $('#tab-thumb');
        const active = $('.tab[aria-selected="true"]', tabs);
        if (!tabs || !thumb || !active) return;
        const tabsRect = tabs.getBoundingClientRect();
        const rect = active.getBoundingClientRect();
        thumb.style.width = `${rect.width}px`;
        thumb.style.transform = `translateX(${rect.left - tabsRect.left}px)`;
    }

    function switchView(view) {
        cancelRemove();
        state.view = view;
        document.body.dataset.view = view;
        for (const tab of $$('.tab')) {
            const selected = tab.dataset.view === view;
            tab.setAttribute('aria-selected', selected ? 'true' : 'false');
            tab.tabIndex = selected ? 0 : -1;
        }
        $('#view-sessions').hidden = view !== 'sessions';
        $('#view-settings').hidden = view !== 'settings';
        renderOnboarding();
        if (view === 'settings') renderSettings();
        else {
            renderSessions();
            renderDetail();
        }
        updateTabThumb();
        hideTooltip();
    }

    /* Viewer header */

    function renderRollingNumber(value) {
        const el = $('#viewer-number');
        if (!el) return;
        if (value == null || !Number.isFinite(Number(value))) {
            el.textContent = '–';
            state.lastViewerString = null;
            return;
        }
        const next = formatNumber(value);
        const previous = state.lastViewerString || '';
        const chars = [...next];
        el.innerHTML = chars.map((char, index) => {
            const changed = previous[index] !== char;
            const isDigit = /\d/.test(char);
            return `<span class="digit${changed && isDigit ? ' rolling' : ''}">${esc(char)}</span>`;
        }).join('');
        state.lastViewerString = next;
    }

    function renderViewerAge() {
        const { viewerCount, viewerCountAt } = state.snapshot;
        const available = viewerCount != null && Number.isFinite(Number(viewerCount));
        $('#viewer-update').hidden = !available || !viewerCountAt;
        const button = $('#viewer-refresh');
        if (!button.hasAttribute('aria-busy') && available && viewerCountAt) {
            button.textContent = `Updated ${formatAge(viewerCountAt)}`;
            button.setAttribute('aria-label', `Refresh viewer count. ${button.textContent}`);
        }
    }

    async function refreshViewer() {
        const button = $('#viewer-refresh');
        if (button.hasAttribute('aria-busy') || !state.snapshot) return;
        const { channel } = state.snapshot;
        hideTooltip();
        button.setAttribute('aria-busy', 'true');
        button.textContent = 'Updating…';
        try {
            const latest = await api('/api/status', { cache: 'no-store', signal: AbortSignal.timeout(8000) });
            const current = state.snapshot;
            if (current.channel !== channel) return;
            if (latest?.channel !== channel || latest.viewerCount == null || !Number.isFinite(Number(latest.viewerCount))) {
                throw new Error('No viewer count is available for this channel yet.');
            }
            // A live update may have arrived while this request was in flight.
            if (new Date(latest.viewerCountAt) < new Date(current.viewerCountAt)) return;
            if (latest.viewerCountAt === current.viewerCountAt && latest.viewerCount === current.viewerCount) {
                showToast({ title: 'No newer viewer count yet', key: 'viewer-current' });
                return;
            }
            current.viewerCount = latest.viewerCount;
            current.viewerCountAt = latest.viewerCountAt || current.viewerCountAt;
            renderViewer();
        } catch (err) {
            errorToast('Couldn’t refresh the viewer count', err.message, refreshViewer);
        } finally {
            button.removeAttribute('aria-busy');
            renderViewerAge();
        }
    }

    const avatarSources = new Map();

    async function twitchPhoto(login) {
        try {
            const response = await fetch(`https://decapi.me/twitch/avatar/${login}`, {
                credentials: 'omit', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(5000),
            });
            if (response.ok) {
                const url = (await response.text()).trim();
                if (url.startsWith('https://static-cdn.jtvnw.net/')) return url;
            }
        } catch { /* Use the existing avatar service if the lookup is unavailable. */ }
        return `https://unavatar.io/twitch/${login}?fallback=false`;
    }

    async function renderAvatar(channel, avatar = $('#channel-avatar')) {
        const login = channel.trim().replace(/^@/, '').toLowerCase();
        if (avatar.dataset.login === login) return;
        avatar.dataset.login = login;
        avatar.hidden = !login;
        avatar.textContent = login.charAt(0).toUpperCase();
        if (!/^[a-z0-9_]{1,25}$/.test(login)) return;

        // Reuse the lookup across recent choices, the count prompt, and the dashboard.
        if (!avatarSources.has(login)) avatarSources.set(login, twitchPhoto(login));
        const src = await avatarSources.get(login);
        if (avatar.dataset.login !== login) return;
        const photo = new Image();
        photo.alt = '';
        photo.referrerPolicy = 'no-referrer';
        photo.crossOrigin = 'anonymous';
        photo.decoding = 'async';
        photo.onload = () => {
            if (avatar.dataset.login === login) avatar.replaceChildren(photo);
        };
        photo.src = src;
    }

    function renderViewer() {
        const snap = state.snapshot;
        if (!snap) return;
        const channel = snap.channel || '';
        renderAvatar(channel);
        $('#channel-title').textContent = channel ? channel : 'No channel yet';
        renderRollingNumber(snap.viewerCount);
        $('#viewer-source').textContent = state.lastViewerString === null
            ? 'Waiting for the Twitch viewer count'
            : Number(snap.viewerCount) === 1 ? 'viewer' : 'viewers';
        renderViewerAge();
        document.title = channel ? `${channel} · Tonka ViewBot` : 'Tonka ViewBot';
    }

    /* Sessions */

    const sessionGrid = $('#session-grid');
    const sessionCells = $('#session-cells');

    function statusLabel(key) {
        return Object.hasOwn(STATUS_LABELS, key) ? STATUS_LABELS[key] : key.charAt(0).toUpperCase() + key.slice(1);
    }

    function statusInfo(session) {
        const key = session.recovering ? 'recovering' : String(session.status || 'opening').toLowerCase();
        return { key, label: statusLabel(key) };
    }

    function sessionQuality(session) {
        if (session.audioOnly && session.quality === 'auto') return 'Audio-only';
        return qualityLabel(session.quality || session.desiredQuality || 'auto');
    }

    function renderLegend(counts) {
        const legend = $('#status-legend');
        const entries = [...counts].filter(([, count]) => count);
        const key = JSON.stringify(entries);
        if (legend.dataset.counts === key) return;
        legend.dataset.counts = key;
        legend.hidden = !entries.length;
        legend.innerHTML = entries.map(([status, count]) => `
            <li data-status="${esc(status)}">
                <span class="status-dot" aria-hidden="true"></span>
                ${esc(statusLabel(status))}
                <span class="legend-count">${formatNumber(count)}</span>
            </li>`).join('');
    }

    function renderHeatmap(list) {
        const counts = new Map(Object.keys(STATUS_LABELS).map(key => [key, 0]));
        const cells = sessionCells.children;
        const focused = sessionCells.contains(document.activeElement);
        sessionGrid.dataset.density = list.length > 240 ? 'dense' : list.length > 60 ? 'compact' : 'regular';
        for (let i = 0; i < list.length; i++) {
            const session = list[i];
            const { key, label } = statusInfo(session);
            counts.set(key, (counts.get(key) || 0) + 1);
            const selected = session.id === state.selectedId;
            const playback = session.audioOnly ? audioSummary(session) : `${sessionQuality(session)} · ${audioSummary(session)}`;
            const tip = `Session #${session.id} · ${label} · ${playback}`;
            let cell = cells[i];
            // Preserve focus and pointer targets across snapshots and individual status updates.
            if (!cell || cell.dataset.sessionId !== String(session.id)) {
                const button = document.createElement('button');
                button.type = 'button';
                button.className = 'session-cell';
                button.dataset.sessionId = session.id;
                button.setAttribute('role', 'radio');
                button.setAttribute('aria-controls', 'detail-pane');
                if (cell) cell.replaceWith(button);
                else sessionCells.append(button);
                cell = button;
            }
            if (cell.dataset.status !== key) cell.dataset.status = key;
            if (cell.dataset.tip !== tip) {
                cell.dataset.tip = tip;
                cell.setAttribute('aria-label', tip);
                if (state.tooltipTarget === cell) showTooltip(cell);
            }
            if (cell.getAttribute('aria-checked') !== String(selected)) {
                cell.setAttribute('aria-checked', String(selected));
                cell.tabIndex = selected ? 0 : -1;
            }
        }
        while (cells.length > list.length) sessionCells.lastElementChild.remove();
        if (focused && !sessionCells.contains(document.activeElement)) {
            (sessionCells.querySelector('[aria-checked="true"]') || $('#open-add')).focus();
        }
        if (state.tooltipTarget && !state.tooltipTarget.isConnected) hideTooltip();

        renderLegend(counts);
    }

    function renderSessions() {
        if (!state.snapshot) return;
        const list = sessionList();
        renderHeatmap(list);
        $('#session-count').textContent = formatNumber(list.length);
        if (state.openingAtLaunch.size) syncLaunchSpinner();
    }

    function selectSession(target) {
        const rawId = target.dataset.sessionId;
        const id = state.sessions.has(rawId) ? rawId : Number(rawId);
        if (!state.sessions.has(id) || state.selectedId === id) return;
        const current = sessionCells.querySelector('[aria-checked="true"]');
        if (current) {
            current.setAttribute('aria-checked', 'false');
            current.tabIndex = -1;
        }
        state.selectedId = id;
        target.setAttribute('aria-checked', 'true');
        target.tabIndex = 0;
        renderDetail(true);
    }

    function bindHeatmapEvents() {
        sessionGrid.addEventListener('focusin', (event) => {
            if (event.target.matches(':focus-visible')) {
                event.target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
            }
        });
        sessionCells.addEventListener('click', (event) => {
            const target = event.target.closest('[data-session-id]');
            if (target) selectSession(target);
        });
        sessionCells.addEventListener('keydown', (event) => {
            const target = event.target.closest('[data-session-id]');
            if (!target) return;
            const index = Array.prototype.indexOf.call(sessionCells.children, target);
            const columns = getComputedStyle(sessionGrid).gridTemplateColumns.split(' ').length;
            const last = state.sessions.size - 1;
            let next;
            switch (event.key) {
                case 'Home': next = 0; break;
                case 'End': next = last; break;
                case 'ArrowUp': next = index < columns ? index : index - columns; break;
                case 'ArrowDown': next = index + columns > last ? index : index + columns; break;
                case 'ArrowLeft': next = Math.max(0, index - 1); break;
                case 'ArrowRight': next = Math.min(last, index + 1); break;
                default: return;
            }
            event.preventDefault();
            const cell = sessionCells.children[next];
            cell.focus();
            selectSession(cell);
        });
    }

    /* Session detail pane */

    function detailIsEditing() {
        const active = document.activeElement;
        const pane = $('#detail-body');
        return Boolean(active && pane && pane.contains(active) && ['INPUT', 'TEXTAREA'].includes(active.tagName));
    }

    function renderDetail(force = false) {
        const pane = $('#detail-title');
        const body = $('#detail-body');
        if (!pane || !body) return;
        const session = selectedSession();
        const status = $('#detail-status');
        const actions = $('#detail-actions');
        const actionsFocused = actions.contains(document.activeElement);
        if (state.confirmRemove && state.confirmRemove.id !== session?.id) cancelRemove();
        actions.hidden = !session;
        const active = body.contains(document.activeElement) ? document.activeElement : null;
        status.hidden = !session;
        if (!session) {
            state.renderedDetailKey = null;
            pane.textContent = 'Session';
            delete body.dataset.controls;
            body.innerHTML = '<p class="pane-placeholder">Select a session to change its quality, audio, or proxy.</p>';
            if (active || actionsFocused) $('#open-add').focus();
            return;
        }
        if (!force && detailIsEditing()) return;
        const detailKey = `${session.id}|${JSON.stringify(session)}`;
        if (!force && detailKey === state.renderedDetailKey) return;
        state.renderedDetailKey = detailKey;
        pane.textContent = `Session #${session.id}`;
        const info = statusInfo(session);
        status.dataset.status = info.key;
        $('#detail-status-label').textContent = info.label;
        const video = session.video || {};
        const quality = session.quality || session.desiredQuality || 'auto';
        const proxyValue = session.proxy || '';
        const proxy = proxyDetails(session);
        const address = proxy.href
            ? `<a class="proxy-site" href="${esc(proxy.href)}" target="_blank" rel="noopener noreferrer" tabindex="0">${esc(proxy.value)}</a>`
            : esc(proxy.value);
        const choices = (state.snapshot?.qualityChoices || QUALITY_ORDER).filter((value) => QUALITY_ORDER.includes(value));
        // Keep controls mounted while live status and save responses update the facts.
        const controlsKey = JSON.stringify([session.id, choices]);
        if (body.dataset.controls !== controlsKey) {
            body.dataset.controls = controlsKey;
            body.innerHTML = `
                <div class="detail-overview"></div>
                <div class="control-group">
                    <div class="control-head"><span class="field-label">Video quality</span></div>
                    <div class="pills" role="group" aria-label="Video quality">
                        ${choices.map((value) => `<button class="pill" type="button" data-action="quality" data-quality="${esc(value)}">${esc(qualityLabel(value))}</button>`).join('')}
                    </div>
                </div>

                <div class="control-group">
                    <div class="switch-row">
                        <span class="switch-title">Mute this tab</span>
                        <button class="switch" type="button" role="switch" aria-label="Mute this tab" data-action="toggle-muted"></button>
                    </div>
                    <div class="switch-row">
                        <span class="switch-title">Audio-only mode</span>
                        <button class="switch" type="button" role="switch" aria-label="Audio-only mode" data-action="toggle-audio-only"></button>
                    </div>
                </div>

                <div class="control-group">
                    <label class="field-label" for="session-proxy-input">Proxy for this session</label>
                    <div class="proxy-row">
                        <input class="field prices" id="session-proxy-input" type="text" placeholder="HTTP or SOCKS5 address" autocomplete="off" spellcheck="false" data-action="proxy-input">
                    </div>
                    <p class="field-hint">Saving reopens this tab. Blank means direct.</p>
                </div>`;
        }
        $('.detail-overview', body).innerHTML = `
            <p class="detail-reason">${esc(session.recovering ? 'Restoring automatically…' : (session.reason || 'Waiting for the next check.'))}</p>
            <div class="detail-facts">
                <div><div class="fact-label">Watched</div><div class="fact-value">${esc(video.time != null ? formatTime(video.time) : '–')}</div></div>
                <div><div class="fact-label">Last check</div><div class="fact-value" data-age-source="checkedAt" data-age-value="${esc(session.checkedAt || '')}">${esc(session.checkedAt ? formatAge(session.checkedAt) : '–')}</div></div>
                <div><div class="fact-label">Resolution</div><div class="fact-value">${esc(video.width ? `${video.width}×${video.height}` : '–')}</div></div>
                <div><div class="fact-label">Decoded frames</div><div class="fact-value">${esc(video.frames != null ? formatNumber(video.frames) : '–')}</div></div>
                <div><div class="fact-label">Proxy</div><div class="fact-value">${esc(proxy.type)}</div></div>
                ${proxy.label ? `<div><div class="fact-label">${esc(proxy.label)}</div><div class="fact-value">${address}</div></div>` : ''}
            </div>`;
        for (const pill of $$('[data-quality]', body)) {
            pill.setAttribute('aria-pressed', String(!session.audioOnly && pill.dataset.quality === quality));
        }
        for (const sw of $$('.switch:not([aria-busy])', body)) {
            const checked = sw.dataset.action === 'toggle-muted' ? session.muted : session.audioOnly;
            sw.setAttribute('aria-checked', String(!!checked));
        }
        const input = $('#session-proxy-input', body);
        if (input !== active && !input.hasAttribute('aria-busy')) input.value = proxyValue;
        if (active && !active.isConnected && active.matches(':is(a, button)')) {
            const selector = active.matches('a') ? '.proxy-site'
                : active.dataset.quality ? `[data-quality="${active.dataset.quality}"]`
                : `[data-action="${active.dataset.action}"]`;
            ($(selector, body) || sessionCells.querySelector('[aria-checked="true"]'))?.focus({ preventScroll: true });
        }
        bindTooltip(body);
    }

    function updateRemoveButton() {
        const button = $('#detail-actions [data-action="remove"]');
        const label = state.confirmRemove ? 'Confirm removal' : 'Remove session';
        button.classList.toggle('confirming', !!state.confirmRemove);
        button.dataset.tip = label;
        button.setAttribute('aria-label', label);
        if (state.tooltipTarget === button) showTooltip(button);
    }

    function cancelRemove() {
        if (!state.confirmRemove) return;
        clearTimeout(state.confirmRemove.timer);
        state.confirmRemove = null;
        updateRemoveButton();
    }

    async function patchSession(id, patch, { control = null } = {}) {
        try {
            const result = await api(`/api/sessions/${id}`, { method: 'PATCH', body: patch });
            if (result.session) updateSnapshotSession(result.session);
            showSaved();
            renderSessions();
            renderDetail(true);
            return result;
        } catch (err) {
            if (control) shake(control);
            errorToast('That session change didn’t go through', err.message || 'Try it again in a moment.', () => patchSession(id, patch, { control }));
            renderDetail(true);
            return null;
        }
    }

    // Session controls all touch the same browser tab, so serialize them in the
    // order the user triggered them (for example: proxy blur, then a quality click).
    let sessionActionChain = Promise.resolve();

    function enqueueSessionAction(fn) {
        const run = sessionActionChain.then(fn, fn);
        sessionActionChain = run.catch(() => {});
        return run;
    }

    function bindDetailEvents() {
        const body = $('#detail-body');
        $('#detail-pane').addEventListener('click', (event) => {
            const actionEl = event.target.closest('[data-action]');
            if (!actionEl || actionEl.hasAttribute('aria-busy')) return;
            const session = selectedSession();
            if (!session) return;
            const action = actionEl.dataset.action;
            const sessionId = session.id;
            if (action === 'quality') {
                if (actionEl.classList.contains('pending')) return;
                const quality = actionEl.dataset.quality;
                actionEl.classList.add('pending');
                actionEl.setAttribute('aria-busy', 'true');
                enqueueSessionAction(async () => {
                    await patchSession(sessionId, { quality }, { control: actionEl });
                    actionEl.classList.remove('pending');
                    actionEl.removeAttribute('aria-busy');
                });
            } else if (action === 'toggle-muted' || action === 'toggle-audio-only') {
                const key = action === 'toggle-muted' ? 'muted' : 'audioOnly';
                const next = actionEl.getAttribute('aria-checked') !== 'true';
                actionEl.setAttribute('aria-checked', String(next));
                actionEl.setAttribute('aria-busy', 'true');
                enqueueSessionAction(async () => {
                    const result = await patchSession(sessionId, { [key]: next }, { control: actionEl });
                    actionEl.removeAttribute('aria-busy');
                    if (!result || result.session) {
                        actionEl.setAttribute('aria-checked', String(!!state.sessions.get(sessionId)?.[key]));
                    }
                });
            } else if (action === 'reload') {
                cancelRemove();
                actionEl.setAttribute('aria-busy', 'true');
                enqueueSessionAction(async () => {
                    try {
                        const result = await api(`/api/sessions/${sessionId}/reload`, { method: 'POST' });
                        if (result.status) {
                            const current = state.sessions.get(sessionId);
                            if (current) {
                                current.status = result.status;
                                current.reason = result.reason || current.reason;
                                updateSnapshotSession({ ...current });
                            }
                        }
                        if (result.ok) showToast({ title: `Session #${sessionId} is playing again`, kind: 'info' });
                        else errorToast('That session didn’t start playing', result.reason || 'Check the state line, then try reloading again.');
                    } catch (err) {
                        const data = err.data;
                        if (data && data.status) {
                            const current = state.sessions.get(sessionId);
                            if (current) {
                                current.status = data.status;
                                current.reason = data.reason || current.reason;
                                updateSnapshotSession({ ...current });
                            }
                            errorToast('That session didn’t start playing', data.reason || 'Check the state line, then try reloading again.');
                        } else {
                            shake(actionEl);
                            errorToast('Reload didn’t go through', err.message || 'Try it again in a moment.');
                        }
                    } finally {
                        actionEl.removeAttribute('aria-busy');
                        renderSessions();
                        renderDetail(true);
                    }
                });
            } else if (action === 'remove') {
                if (state.confirmRemove?.id !== sessionId) {
                    cancelRemove();
                    state.confirmRemove = { id: sessionId, timer: setTimeout(cancelRemove, 8000) };
                    updateRemoveButton();
                    showTooltip(actionEl);
                    return;
                }
                hideTooltip();
                cancelRemove();
                actionEl.setAttribute('aria-busy', 'true');
                enqueueSessionAction(async () => {
                    try {
                        await api(`/api/sessions/${sessionId}`, { method: 'DELETE' });
                        removeSnapshotSession(sessionId);
                        if (state.snapshot) state.snapshot.sessions = sessionList();
                        renderSessions();
                        renderDetail(true);
                    } catch (err) {
                        shake(actionEl);
                        errorToast('That session wasn’t removed', err.message || 'Try it again in a moment.');
                        renderDetail(true);
                    } finally {
                        actionEl.removeAttribute('aria-busy');
                    }
                });
            }
        });

        body.addEventListener('keydown', (event) => {
            const input = event.target.closest('[data-action="proxy-input"]');
            if (!input) return;
            const session = selectedSession();
            if (!session) return;
            if (event.key === 'Escape') {
                input.value = session.proxy || '';
                input.blur();
            } else if (event.key === 'Enter') {
                event.preventDefault();
                input.blur();
            }
        });

        body.addEventListener('focusout', (event) => {
            const input = event.target.closest('[data-action="proxy-input"]');
            if (!input) return;
            const session = selectedSession();
            if (!session) return;
            const next = input.value.trim();
            const current = session.proxy || '';
            if (next === current) return;
            if (input.classList.contains('pending')) return;
            const sessionId = session.id;
            input.classList.add('pending');
            input.setAttribute('aria-busy', 'true');
            enqueueSessionAction(async () => {
                const result = await patchSession(sessionId, { proxy: next || null }, { control: input });
                input.classList.remove('pending');
                input.removeAttribute('aria-busy');
                if (!result && input.isConnected) input.value = current;
            });
        });
    }

    /* Footer */

    function bindProjectLinks() {
        const github = $('#github-link');
        const repo = new URL(github.href).pathname.slice(1);
        const star = $('#star-link');
        const count = $('#star-count');
        const updates = $('#check-updates');
        let notice;
        let returning = false;

        async function readGitHub(path = '') {
            const response = await fetch(`https://api.github.com/repos/${repo}${path}`, {
                credentials: 'omit',
                referrerPolicy: 'no-referrer',
                cache: 'no-store',
                signal: AbortSignal.timeout(8000),
            });
            if (!response.ok) throw new Error('GitHub unavailable', { cause: response.status });
            return response.json();
        }

        async function updateCount() {
            try {
                const { stargazers_count: total } = await readGitHub();
                if (!Number.isSafeInteger(total) || total < 0) return;
                count.textContent = formatNumber(total);
                count.hidden = false;
                star.setAttribute('aria-description', `${count.textContent} ${total === 1 ? 'star' : 'stars'} on GitHub`);
            } catch {
                // Keep the last known count, or just the link if GitHub is offline.
            }
        }

        // Git identifies a blob by its byte length and contents. Keep local files on this machine.
        async function fileMatches(name, expected) {
            const response = await fetch(name === 'index.html' ? '/' : '/' + name, { cache: 'no-store' });
            if (!response.ok) throw new Error('Local file unavailable');
            const text = await response.text();
            const encoder = new TextEncoder();
            async function blobId(source) {
                const size = encoder.encode(source).byteLength;
                const bytes = encoder.encode(`blob ${size}\0${source}`);
                const digest = await crypto.subtle.digest('SHA-1', bytes);
                return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
            }
            if (await blobId(text) === expected) return true;
            // Git on Windows may have converted the checkout to CRLF.
            return text.includes('\r\n') && await blobId(text.replaceAll('\r\n', '\n')) === expected;
        }

        async function checkForUpdates() {
            if (updates.hasAttribute('aria-busy')) return;
            updates.setAttribute('aria-busy', 'true');
            removeToast(notice, true);
            hideTooltip();
            try {
                const history = await readGitHub('/commits?path=src%2Fgui&per_page=1');
                if (Array.isArray(history) && !history.length) {
                    notice = showToast({ title: 'No desktop build published yet' });
                    return;
                }
                const revision = history[0]?.sha;
                if (!/^[a-f0-9]{40}$/.test(revision)) throw new Error('Missing revision');
                const files = await readGitHub(`/contents/src/gui?ref=${revision}`);
                const assets = ['index.html', 'styles.css', 'tokens.css', 'app.js'];
                const matches = await Promise.all(assets.map(name => {
                    const published = files.find(file => file.name === name && file.type === 'file');
                    return published && fileMatches(name, published.sha);
                }));
                notice = matches.every(Boolean)
                    ? showToast({ title: 'Desktop UI is up to date' })
                    : showToast({
                        title: 'A different desktop build is available',
                        text: 'Local edits can also cause differences.',
                        actionLabel: 'View changes',
                        onAction: () => window.open(`${github.href}/commits/${revision}/src/gui`, '_blank', 'noopener,noreferrer'),
                    });
            } catch (error) {
                notice = showToast({
                    kind: 'error',
                    title: 'Couldn’t check for updates',
                    text: [403, 429].includes(error.cause) ? 'GitHub is limiting requests. Try again later.' : 'Check your connection and try again.',
                    actionLabel: 'Try again',
                    onAction: checkForUpdates,
                });
            } finally {
                updates.removeAttribute('aria-busy');
            }
        }

        updates.addEventListener('click', checkForUpdates);
        for (const link of [github, star]) {
            link.addEventListener('click', () => { returning = true; });
        }
        window.addEventListener('focus', () => {
            if (!returning) return;
            returning = false;
            updateCount();
        });
        updateCount();
    }

    function renderResources() {
        const snap = state.snapshot;
        if (!snap) return;
        const summary = $('#open-limits');
        const resources = snap.resources || {};
        const limit = Number(snap.config.limits?.memoryLimitMB) || 4096;
        const used = Number(resources.estimatedAppMB);
        const ratio = Number.isFinite(used) ? used / limit : 0;
        const memory = `${formatMB(used)} / ${formatMB(limit)}`;
        $('#resource-memory').textContent = memory;
        $('#resource-meter-fill').style.width = `${Math.max(0, Math.min(100, ratio * 100))}%`;
        summary.classList.toggle('over', ratio > 1);

        const cpu = resources.cpuPercent != null && Number.isFinite(Number(resources.cpuPercent))
            ? `${Math.round(Number(resources.cpuPercent))}%` : '';
        $('#cpu-reading').hidden = !cpu;
        $('#resource-cpu').textContent = cpu;
        const browsers = Number(resources.browsers);
        const facts = [
            ratio > 1 ? 'Memory limit exceeded' : 'Estimated app memory',
            memory,
            cpu && `CPU ${cpu}`,
            Number.isFinite(browsers) && `${browsers} Chrome ${browsers === 1 ? 'instance' : 'instances'}`,
            resources.systemFreeMB != null && resources.systemTotalMB != null &&
                `${formatMB(resources.systemFreeMB)} free of ${formatMB(resources.systemTotalMB)}`,
        ].filter(Boolean).join(' · ');
        summary.dataset.tip = facts;
        summary.setAttribute('aria-label', `Open memory limits. ${facts}`);
        if (state.tooltipTarget === summary) showTooltip(summary);
    }

    let configWriteChain = Promise.resolve();

    function writeConfig(patch) {
        const run = async () => {
            // A list edit must include earlier additions and any field that just blurred.
            if (typeof patch === 'function') patch = patch();
            if (!patch) return state.snapshot.config;
            // Zero removes the legacy count limit. Memory and its enforcement policy still apply.
            if ((patch.sessions != null || patch.limits) && Number(configValue('limits.maxSessions')) > 0) {
                patch = { ...patch, limits: { ...patch.limits, maxSessions: 0 } };
            }
            const result = await api('/api/config', { method: 'PATCH', body: patch });
            state.snapshot.config = result.config;
            state.lastConfigSaveAt = Date.now();
            if (state.view === 'settings') {
                // A successful retry can arrive after the original switch rolled back.
                syncSettingOptions($('#settings-content'));
                syncSiteButtons();
                state.renderedSettingsConfig = JSON.stringify(result.config);
                state.renderedSettingsTopic = state.topic;
            }
            renderResources();
            return result.config;
        };
        const next = configWriteChain.then(run, run);
        configWriteChain = next.catch(() => {});
        return next;
    }

    async function saveConfigPatch(patch, { control = null, onSuccess = null } = {}) {
        try {
            const config = await writeConfig(patch);
            showSaved();
            if (onSuccess) onSuccess(config);
            return config;
        } catch (err) {
            if (control) shake(control);
            errorToast('That setting wasn’t saved', err.message || 'Try it again in a moment.', () => saveConfigPatch(patch, { control, onSuccess }));
            renderResources();
            return null;
        }
    }

    /* Activity */

    function activityRow(entry) {
        let message = String(entry.message ?? '');
        let status = String(entry.status || entry.level || 'info').toLowerCase();
        // Some log entries include the session status only in the message.
        const match = /^(Session #?\d+) (?:is )?(\w+)(?::\s*|\.?$)/i.exec(message);
        if (match && Object.hasOwn(STATUS_LABELS, match[2].toLowerCase())) {
            status = match[2].toLowerCase();
            const reason = message.slice(match[0].length);
            message = reason ? `${match[1]} · ${reason}` : match[1];
        } else if (/^Auto-restore failed\b/i.test(message)) {
            status = 'failed';
        } else if (/^Auto-restoring\b/i.test(message)) {
            status = 'recovering';
        } else if (/^Opening session\b/i.test(message)) {
            status = 'opening';
        }
        const label = status === 'warn' ? 'Warning' : statusLabel(status);
        return `<li class="activity-item" data-status="${esc(status)}">
            <time class="activity-time">${esc(formatClock(entry.time))}</time>
            <span class="activity-status">${esc(label)}</span>
            <span class="activity-text">${esc(message)}</span>
        </li>`;
    }

    const activityList = $('#activity-list');
    const activityLimit = 40;
    let activityRows = [];

    function renderActivity() {
        // The snapshot is chronological. Keep it intact for later stream updates.
        const rows = (state.snapshot.logs || []).slice(-activityLimit).reverse().map(activityRow);
        if (!rows.length) rows.push('<li class="activity-empty">Nothing has happened yet.</li>');
        // Reuse the overlapping rows so a poll doesn't announce the whole log again.
        const offset = rows.indexOf(activityRows[0]);
        const overlap = offset < 0 ? 0 : Math.min(activityRows.length, rows.length - offset);
        const keep = overlap && rows.slice(offset, offset + overlap).every((row, i) => row === activityRows[i])
            ? overlap : 0;
        const scrollTop = activityList.scrollTop;
        while (activityList.childElementCount > keep) activityList.lastElementChild.remove();
        const anchor = activityList.firstElementChild;
        const top = anchor?.offsetTop;
        const added = keep ? offset : rows.length;
        if (added) activityList.insertAdjacentHTML('afterbegin', rows.slice(0, added).join(''));
        if (keep && added + keep < rows.length) activityList.insertAdjacentHTML('beforeend', rows.slice(added + keep).join(''));
        activityList.scrollTop = scrollTop && anchor ? scrollTop + anchor.offsetTop - top : 0;
        activityRows = rows;
    }

    /* The last heatmap tile doubles as the loading indicator. */

    function setAddingSessions(count) {
        const button = $('#open-add');
        const label = count > 1 ? `Starting ${formatNumber(count)} sessions…` : 'Starting session…';
        if (count) {
            hideTooltip();
            button.setAttribute('aria-busy', 'true');
            button.setAttribute('aria-disabled', 'true');
        } else {
            button.removeAttribute('aria-busy');
            button.removeAttribute('aria-disabled');
        }
        button.dataset.tip = count ? label : 'Add session';
        button.setAttribute('aria-label', button.dataset.tip);
        if (state.tooltipTarget === button) showTooltip(button);
    }

    function syncLaunchSpinner() {
        for (const id of state.openingAtLaunch) {
            const session = state.sessions.get(id);
            if (!session || statusInfo(session).key !== 'opening') state.openingAtLaunch.delete(id);
        }
        if (!state.openingAtLaunch.size) setAddingSessions(0);
    }

    async function startInitialSessions(channel, count) {
        const existing = new Set(state.sessions.keys());
        setAddingSessions(count);
        try {
            const result = await api('/api/sessions', { method: 'POST', body: { count, channel } });
            // The response can arrive before the final session events.
            const ids = Array.isArray(result?.added)
                ? result.added.map(item => item?.id ?? item)
                : [...state.sessions.keys()].filter(id => !existing.has(id));
            if (ids.some(id => !state.sessions.has(id))) await pollStatus();
            state.openingAtLaunch = new Set(ids);
        } catch (err) {
            errorToast('Those sessions didn’t start', err.message || 'Try adding them from the dashboard.');
        } finally {
            syncLaunchSpinner();
        }
    }

    async function addSession() {
        const button = $('#open-add');
        if (!state.snapshot || button.hasAttribute('aria-busy')) return;
        const channel = state.snapshot.channel || state.snapshot.config.channel || selectedSession()?.channel;
        if (!channel) {
            errorToast('No channel selected', 'Choose a streamer at launch.');
            return;
        }
        setAddingSessions(1);
        try {
            // Older configurations can still have a saved count cap.
            if (Number(configValue('limits.maxSessions')) > 0) {
                await writeConfig({ limits: { maxSessions: 0 } });
            }
            const previousCount = state.sessions.size;
            const result = await api('/api/sessions', { method: 'POST', body: { count: 1, channel } });
            if (result?.added?.length === 0) {
                errorToast('Session not added', result.errors?.join(' ') || result.reason || 'Check the memory limit in Settings.');
            } else if (state.sessions.size === previousCount) {
                // A delayed session:add event shouldn't leave the map stale until the next poll.
                await pollStatus();
            }
        } catch (err) {
            errorToast('Session not added', err.data?.errors?.join(' ') || err.message, addSession);
        } finally {
            setAddingSessions(0);
        }
    }

    /* Onboarding */

    const historyKey = 'tonka.recent-streamers';
    const historyLimit = 24;

    function streamerLogin(input) {
        const match = String(input || '').trim().match(/^(?:(?:https?:\/\/)?(?:(?:www|m)\.)?twitch\.tv\/)?@?([a-z0-9_]{1,25})\/?(?:[?#].*)?$/i);
        return match ? match[1].toLowerCase() : '';
    }

    function validCount(value) {
        return Number.isInteger(value) && value >= 0 && value <= 1000;
    }

    async function loadRecentChoices() {
        try {
            const entries = window.tonkaDesktop?.readLaunchHistory
                ? await window.tonkaDesktop.readLaunchHistory()
                : JSON.parse(localStorage.getItem(historyKey) || '[]');
            if (!Array.isArray(entries)) return;
            for (const entry of entries.slice(0, historyLimit)) {
                const channel = streamerLogin(entry?.channel);
                if (channel && validCount(entry.count)) state.recentChoices.push({ channel, count: entry.count });
            }
        } catch { /* Setup stays available when local history is unavailable. */ }
    }

    async function rememberChoice(channel, count) {
        state.recentChoices = [
            { channel, count },
            ...state.recentChoices.filter(item => item.channel !== channel || item.count !== count),
        ].slice(0, historyLimit);
        try {
            if (window.tonkaDesktop?.saveLaunchHistory) {
                return await window.tonkaDesktop.saveLaunchHistory(state.recentChoices);
            }
            localStorage.setItem(historyKey, JSON.stringify(state.recentChoices));
            return true;
        } catch {
            return false;
        }
    }

    function renderRecentStreamers() {
        // Include the last saved streamer on the first launch after upgrading.
        const previous = streamerLogin(state.snapshot.channel || configValue('channel'));
        const previousCount = configValue('sessions');
        if (previous && !state.recentChoices.some(item => item.channel === previous)) {
            state.recentChoices.unshift({ channel: previous, count: validCount(previousCount) ? previousCount : 1 });
            if (state.recentChoices.length > historyLimit) state.recentChoices.pop();
        }
        if (!state.recentChoices.length) return;
        const list = $('#recent-streamer-list');
        const shown = new Set();
        const photos = new IntersectionObserver((entries, observer) => {
            for (const entry of entries) {
                if (!entry.isIntersecting) continue;
                const row = entry.target;
                observer.unobserve(row);
                renderAvatar(row.dataset.streamer, $('.channel-avatar', row));
            }
        }, { root: list });
        for (const { channel, count } of state.recentChoices) {
            if (shown.has(channel)) continue;
            shown.add(channel);
            const row = document.createElement('button');
            row.type = 'button';
            row.className = 'recent-streamer';
            row.dataset.streamer = channel;
            row.innerHTML = `
                <span class="channel-avatar" aria-hidden="true">${esc(channel[0].toUpperCase())}</span>
                <span class="recent-name">${esc(channel)}</span>
                <span class="recent-total">${formatNumber(count)} ${count === 1 ? 'session' : 'sessions'}</span>
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>`;
            list.append(row);
            photos.observe(row);
        }
        $('#recent-streamers').hidden = false;
    }

    function syncRecentCounts() {
        const selected = $('#onboarding-count').valueAsNumber;
        for (const button of $$('#recent-count-list button')) {
            button.setAttribute('aria-pressed', String(Number(button.dataset.count) === selected));
        }
    }

    function prepareCountStep(channel) {
        const input = $('#onboarding-count');
        const recent = state.recentChoices;
        const last = recent.find(item => item.channel === channel);
        if (channel !== state.onboardingChannel) {
            input.value = String(last?.count ?? recent[0]?.count ?? configValue('sessions') ?? 1);
        }
        state.onboardingChannel = channel;
        state.onboardingStep = 2;
        $('#onboarding-step-text').textContent = `twitch.tv/${channel}`;
        renderAvatar(channel, $('#onboarding-avatar'));

        const counts = new Set(recent.filter(item => item.channel === channel).map(item => item.count));
        for (const { count } of recent) counts.add(count);
        $('#recent-counts').hidden = !counts.size;
        $('#recent-count-list').innerHTML = [...counts].map(count =>
            `<button type="button" data-count="${count}">${formatNumber(count)}</button>`
        ).join('');
        syncRecentCounts();
    }

    function parseProxyList(raw) {
        const tokens = String(raw || '').split(/[\s,;]+/).map((item) => item.trim()).filter(Boolean);
        const seen = new Set();
        const proxies = [];
        for (let token of tokens) {
            if (!/^[a-z0-9+.-]+:\/\//i.test(token) && !/^[^:\s/]+:\d+:[^:\s]+:.+$/.test(token)) token = `http://${token}`;
            const key = token.toLowerCase();
            if (seen.has(key)) continue;
            seen.add(key);
            proxies.push(token);
        }
        return proxies;
    }

    function updateOnboardingProxyHint() {
        const hint = $('#onboarding-proxy-hint');
        const input = $('#onboarding-proxies');
        if (!hint || !input) return;
        const count = Math.max(0, Number(state.onboardingCount) || 0);
        const proxies = parseProxyList(input.value);
        const needed = Math.ceil(count / 3);
        if (!proxies.length) {
            hint.textContent = count > 0
                ? `Direct connection: Twitch typically counts about 3 viewers per public IP. Add about ${needed} distinct proxies for ${count} session${count === 1 ? '' : 's'}, or leave empty to use your direct IP.`
                : 'Optional: paste HTTP/SOCKS proxies now to save them for later.';
            return;
        }
        const capacity = proxies.length * 3;
        hint.textContent = count > capacity
            ? `${proxies.length} distinct prox${proxies.length === 1 ? 'y' : 'ies'} · about ${capacity} counted viewers (roughly 3 per IP). Add about ${needed} proxies for ${count} sessions; extra sessions may not count.`
            : `${proxies.length} distinct prox${proxies.length === 1 ? 'y' : 'ies'} · about ${capacity} counted viewers across those IPs. These sessions will start through them immediately.`;
    }

    function prepareProxyStep(count) {
        state.onboardingCount = Math.max(0, Math.floor(Number(count) || 0));
        state.onboardingStep = 3;
        const stepText = $('#onboarding-proxy-step-text');
        if (stepText) {
            stepText.textContent = `twitch.tv/${state.onboardingChannel} · ${formatNumber(state.onboardingCount)} ${state.onboardingCount === 1 ? 'session' : 'sessions'}`;
        }
        renderAvatar(state.onboardingChannel, $('#onboarding-proxy-avatar'));
        const input = $('#onboarding-proxies');
        if (input && input.dataset.loaded !== '1') {
            const saved = configValue('proxies');
            input.value = Array.isArray(saved) ? saved.join('\n') : '';
            input.dataset.loaded = '1';
        }
        const label = $('#onboarding-start .btn-label');
        if (label) label.textContent = state.onboardingCount > 0 ? 'Start sessions' : 'Save';
        updateOnboardingProxyHint();
    }

    function onboardingActive() {
        // A saved channel is a suggestion. Only confirming this launch completes setup.
        return state.onboardingStep !== 0;
    }

    function renderOnboarding() {
        const active = onboardingActive();
        const wasActive = document.body.classList.contains('onboarding-mode');
        document.body.classList.toggle('onboarding-mode', active && state.view === 'sessions');
        const onboarding = $('#onboarding');
        const dashboard = $('#dashboard');
        if (!onboarding || !dashboard) return;
        if (!active) {
            onboarding.hidden = true;
            dashboard.hidden = false;
            if (wasActive) requestAnimationFrame(updateTabThumb);
            return;
        }
        onboarding.hidden = false;
        dashboard.hidden = true;
        $('#onboarding-channel-form').hidden = state.onboardingStep !== 1;
        $('#onboarding-count-form').hidden = state.onboardingStep !== 2;
        $('#onboarding-proxy-form').hidden = state.onboardingStep !== 3;
    }

    function bindOnboarding() {
        let validationToast;
        $('#recent-streamer-list').addEventListener('click', event => {
            const button = event.target.closest('[data-streamer]');
            if (!button) return;
            $('#onboarding-channel').value = button.dataset.streamer;
            $('#onboarding-channel-form').requestSubmit();
        });
        $('#recent-count-list').addEventListener('click', event => {
            const button = event.target.closest('[data-count]');
            if (!button) return;
            removeToast(validationToast);
            $('#onboarding-count').value = button.dataset.count;
            syncRecentCounts();
        });
        $('#onboarding-count').addEventListener('input', syncRecentCounts);
        $('#onboarding-proxies').addEventListener('input', updateOnboardingProxyHint);
        $('#onboarding-channel-form').addEventListener('submit', (event) => {
            event.preventDefault();
            const input = $('#onboarding-channel');
            const value = streamerLogin(input.value);
            if (!value) {
                shake(input);
                validationToast = showToast({ title: 'Enter a streamer name', text: 'Use a Twitch username or link.', kind: 'error' });
                input.focus();
                return;
            }
            removeToast(validationToast);
            prepareCountStep(value);
            renderOnboarding();
            requestAnimationFrame(() => {
                const count = $('#onboarding-count');
                count.focus();
                count.select?.();
            });
        });
        $('#onboarding-back').addEventListener('click', () => {
            removeToast(validationToast);
            state.onboardingStep = 1;
            renderOnboarding();
            requestAnimationFrame(() => $('#onboarding-channel').focus());
        });
        $('#onboarding-proxy-back').addEventListener('click', () => {
            removeToast(validationToast);
            state.onboardingStep = 2;
            renderOnboarding();
            requestAnimationFrame(() => {
                const count = $('#onboarding-count');
                count.focus();
                count.select?.();
            });
        });
        $('#onboarding-count-form').addEventListener('submit', (event) => {
            event.preventDefault();
            const countInput = $('#onboarding-count');
            const count = countInput.valueAsNumber;
            if (!countInput.validity.valid) {
                shake(countInput);
                validationToast = showToast({ title: 'Check the session count', text: 'Enter a whole number from 0 to 1,000.', kind: 'error' });
                countInput.focus();
                return;
            }
            removeToast(validationToast);
            prepareProxyStep(count);
            renderOnboarding();
            requestAnimationFrame(() => $('#onboarding-proxies').focus());
        });
        $('#onboarding-proxy-form').addEventListener('submit', async (event) => {
            event.preventDefault();
            const proxyInput = $('#onboarding-proxies');
            const proxies = parseProxyList(proxyInput.value);
            const check = validateProxyList(proxies);
            if (!check.ok) {
                shake(proxyInput);
                const auth = /Authenticated /.test(check.message || '');
                validationToast = showToast({
                    title: 'Check the proxies',
                    text: auth ? check.message : `Use an address like http://host:port or socks5://host:port. Invalid: ${check.message}`,
                    kind: 'error',
                });
                proxyInput.focus();
                return;
            }
            removeToast(validationToast);
            const count = Math.max(0, Math.floor(Number(state.onboardingCount) || 0));
            const channel = state.onboardingChannel;
            if (!channel) {
                state.onboardingStep = 1;
                renderOnboarding();
                return;
            }
            const startBtn = $('#onboarding-start');
            if (startBtn.classList.contains('loading')) return;
            const label = $('.btn-label', startBtn);
            startBtn.classList.add('loading');
            $('#onboarding-proxy-form').inert = true;
            label.textContent = 'Starting';
            try {
                const config = await writeConfig({ channel, sessions: count, proxies });
                const remembered = await rememberChoice(channel, count);
                state.onboardingStep = 0;
                applySnapshot({ ...state.snapshot, channel: config.channel || channel, config });
                if (!remembered) showToast({ title: 'Couldn’t save recent choices on this device' });
                const using = proxies.length
                    ? ` with ${proxies.length} prox${proxies.length === 1 ? 'y' : 'ies'}`
                    : ' on your direct connection';
                showToast({
                    title: 'Channel saved',
                    text: count > 0
                        ? `Opening ${count} ${count === 1 ? 'session' : 'sessions'}${using} now.`
                        : proxies.length ? `${proxies.length} prox${proxies.length === 1 ? 'y' : 'ies'} saved for later.` : 'Add sessions whenever you are ready.',
                });
                if (count > 0) void startInitialSessions(channel, count);
            } catch (err) {
                shake(proxyInput);
                errorToast('Your setup wasn’t saved', err.message || 'Check the local status server and try again.');
            } finally {
                $('#onboarding-proxy-form').inert = false;
                startBtn.classList.remove('loading');
                label.textContent = count > 0 ? 'Start sessions' : 'Save';
            }
        });
    }

    /* Settings */

    function settingsShell(title, lead, innerHtml) {
        return `
            <section class="settings-pane" aria-labelledby="settings-pane-title">
                <div class="settings-pane-head">
                    <h2 class="settings-pane-title" id="settings-pane-title">${esc(title)}</h2>
                </div>
                ${lead ? `<p class="settings-pane-lead">${esc(lead)}</p>` : ''}
                ${innerHtml}
            </section>`;
    }

    function settingRow(title, desc, controlHtml, extraInfoHtml = '') {
        return `
            <div class="setting-row">
                <div class="setting-info">
                    <div class="setting-title">${esc(title)}</div>
                    <div class="setting-desc">${esc(desc)}</div>
                    ${extraInfoHtml}
                </div>
                <div class="setting-control">${controlHtml}</div>
            </div>`;
    }

    function switchHtml(path, label, checked) {
        return `<button class="switch" type="button" role="switch" aria-checked="${checked ? 'true' : 'false'}" aria-label="${esc(label)}" data-switch-path="${esc(path)}"></button>`;
    }

    function pillsHtml(path, choices, current, labels = {}) {
        return `<div class="pills" role="group" data-choice-path="${esc(path)}">${choices.map((value) => {
            const text = labels[value] || String(value);
            return `<button class="pill" type="button" data-choice="${esc(value)}" aria-pressed="${value === current ? 'true' : 'false'}">${esc(text)}</button>`;
        }).join('')}</div>`;
    }

    function fieldHtml(path, { type = 'text', value = '', min = null, max = null, step = null, placeholder = '', unit = '' } = {}) {
        return `<input class="field${type === 'number' ? ' prices' : ''}" type="${type}" data-field-path="${esc(path)}" value="${esc(value)}"${min !== null ? ` min="${min}"` : ''}${max !== null ? ` max="${max}"` : ''}${step !== null ? ` step="${step}"` : ''}${placeholder ? ` placeholder="${esc(placeholder)}"` : ''} data-unit="${esc(unit)}">`;
    }

    function listRowHtml(path, item, index, placeholder) {
        return `
            <div class="proxy-row" data-list-row="${index}">
                <input class="field prices" type="text" data-list-path="${esc(path)}" data-list-index="${index}" value="${esc(item)}" placeholder="${esc(placeholder)}" autocomplete="off" spellcheck="false">
                <button class="icon-btn soft danger" type="button" data-list-remove aria-label="Remove entry" data-tip="Remove entry">
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                        <use href="#trash-can"></use>
                    </svg>
                </button>
            </div>`;
    }

    function listEditorHtml(path, items, placeholder) {
        const rows = (items || []).map((item, index) => listRowHtml(path, item, index, placeholder)).join('');
        return `
            <div class="proxy-list" data-list-root="${esc(path)}" data-placeholder="${esc(placeholder)}">
                <button class="btn soft sm add-row-btn" type="button" data-list-add="${esc(path)}">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 5v14M5 12h14"></path></svg>
                    <span>Add entry</span>
                </button>
                ${rows}
                <p class="field-hint">${esc(placeholder)}</p>
            </div>`;
    }

    function validateProxyList(values) {
        for (const raw of values) {
            const value = String(raw || '').trim();
            if (!value) continue;
            let normalized = value;
            const authMatch = value.match(/^([^:\s/]+):(\d+):([^:\s]+):(.+)$/);
            const schemeAuth = value.match(/^([a-z][a-z0-9+.-]*):\/\/([^:\s/]+):(\d+):([^:\s]+):(.+)$/i);
            if (schemeAuth) {
                normalized = `${schemeAuth[1]}://${encodeURIComponent(schemeAuth[4])}:${encodeURIComponent(schemeAuth[5])}@${schemeAuth[2]}:${schemeAuth[3]}`;
            } else if (authMatch && !/^[a-z0-9+.-]+:\/\//i.test(value)) {
                normalized = `http://${encodeURIComponent(authMatch[3])}:${encodeURIComponent(authMatch[4])}@${authMatch[1]}:${authMatch[2]}`;
            } else if (!/^[a-z0-9+.-]+:\/\//i.test(normalized)) {
                normalized = `http://${normalized}`;
            }
            let url;
            try { url = new URL(normalized); } catch { return { ok: false, message: value }; }
            if (!['http:', 'https:', 'socks4:', 'socks5:'].includes(url.protocol) || !url.hostname || !url.port) {
                return { ok: false, message: value };
            }
            if ((url.username || url.password) && !['http:', 'https:'].includes(url.protocol)) {
                return { ok: false, message: `Authenticated ${url.protocol.replace(':', '').toUpperCase()} proxies are not supported. Use an HTTP proxy or an IP-whitelisted SOCKS proxy.` };
            }
        }
        return { ok: true };
    }

    function validateSiteList(values) {
        for (const raw of values) {
            const value = String(raw || '').trim();
            if (!value) continue;
            try {
                const url = new URL(/^[a-z0-9+.-]+:\/\//i.test(value) ? value : `https://${value}`);
                if (!url.hostname) return { ok: false, message: value };
            } catch {
                return { ok: false, message: value };
            }
        }
        return { ok: true };
    }

    /* Web proxy site picker */

    const sitePicker = $('#site-picker');
    const siteSearch = $('#site-search');
    const siteResults = $('#site-results');
    const siteMessage = $('#site-list-message');
    const addingSites = new Set();
    let siteRequest = 0;

    function siteKey(raw) {
        const value = typeof raw === 'string' ? raw.trim() : '';
        if (!value || /\s/.test(value)) return '';
        try {
            const url = new URL(value.includes('://') ? value : `https://${value}`);
            if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password) return '';
            return url.host.replace(/^www\./, '') + url.pathname.replace(/\/+$/, '') + url.search;
        } catch {
            return '';
        }
    }

    function syncSiteButtons() {
        if (!sitePicker.open) return;
        const saved = new Set((configValue('webProxySites') || []).map(siteKey));
        for (const button of $$('[data-add-site]', siteResults)) {
            const key = siteKey(button.dataset.addSite);
            const added = saved.has(key);
            const pending = !added && addingSites.has(key);
            const label = added ? 'Added' : pending ? 'Adding…' : 'Add';
            button.disabled = added || pending;
            button.classList.toggle('added', added);
            button.setAttribute('aria-label', `${label} ${button.dataset.siteName}`);
            button.textContent = label;
        }
    }

    function filterSiteList() {
        if (!siteResults.childElementCount) return;
        const query = siteSearch.value.trim().toLowerCase();
        let matches = 0;
        for (const row of siteResults.children) {
            row.hidden = !row.firstElementChild.textContent.toLowerCase().includes(query);
            if (!row.hidden) matches++;
        }
        siteResults.scrollTop = 0;
        siteMessage.hidden = matches > 0;
        siteMessage.textContent = 'No matching sites';
    }

    async function openSiteList() {
        if (sitePicker.open) return;
        const request = ++siteRequest;
        hideTooltip();
        siteSearch.value = '';
        siteSearch.placeholder = 'Search sites';
        siteResults.replaceChildren();
        siteMessage.textContent = 'Loading sites…';
        siteMessage.hidden = false;
        // Native dialogs make content outside the top layer inert, including toast actions.
        sitePicker.append(toastRegion, tooltip);
        sitePicker.showModal();
        try {
            const sites = window.tonkaDesktop
                ? await window.tonkaDesktop.listWebProxySites()
                : JSON.parse($('#bundled-site-list').textContent);
            if (!sitePicker.open || request !== siteRequest) return;
            const seen = new Set();
            const rows = [];
            for (const site of sites) {
                const key = siteKey(site?.url);
                if (!key || seen.has(key)) continue;
                seen.add(key);
                const name = site.name || key;
                rows.push(`
                    <li class="site-result">
                        <div><strong>${esc(name)}</strong><span>${esc(site.url)}</span></div>
                        <button class="btn soft sm" type="button" data-add-site="${esc(site.url)}" data-site-name="${esc(name)}">Add</button>
                    </li>`);
            }
            siteResults.innerHTML = rows.join('');
            if (!rows.length) {
                siteMessage.textContent = 'No sites available';
                return;
            }
            siteSearch.placeholder = `Search ${rows.length} ${rows.length === 1 ? 'site' : 'sites'}`;
            syncSiteButtons();
            filterSiteList();
        } catch {
            if (request === siteRequest) siteMessage.textContent = 'Couldn’t load webProxySites.json. Reopen the list to retry.';
        }
    }

    async function addWebSite(button) {
        const url = button.dataset.addSite;
        const key = siteKey(url);
        if (!key || button.disabled || addingSites.has(key)) return;
        addingSites.add(key);
        syncSiteButtons();
        try {
            await saveConfigPatch(() => {
                const current = configValue('webProxySites') || [];
                if (current.some(value => siteKey(value) === key)) return null;
                return { webProxySites: [...current, url] };
            }, {
                control: button,
                onSuccess: () => {
                    if (state.view === 'settings' && state.topic === 'proxies') renderSettings();
                },
            });
        } finally {
            addingSites.delete(key);
            syncSiteButtons();
        }
    }

    function bindSitePicker() {
        $('#settings-content').addEventListener('click', event => {
            if (event.target.closest('#open-site-list')) openSiteList();
        });
        siteSearch.addEventListener('input', filterSiteList);
        siteResults.addEventListener('click', event => {
            const button = event.target.closest('[data-add-site]');
            if (button) addWebSite(button);
        });
        $('#close-site-list').addEventListener('click', () => sitePicker.close());
        sitePicker.addEventListener('click', event => {
            if (event.target === sitePicker) sitePicker.close();
        });
        sitePicker.addEventListener('close', () => {
            hideTooltip();
            document.body.append(toastRegion, tooltip);
            $('#open-site-list')?.focus({ preventScroll: true });
        });
    }

    function syncSettingOptions(root) {
        for (const sw of $$('[data-switch-path]:not([aria-busy])', root)) {
            sw.setAttribute('aria-checked', String(!!configValue(sw.dataset.switchPath)));
        }
        for (const group of $$('[data-choice-path]', root)) {
            if (group.dataset.busy === '1') continue;
            const current = configValue(group.dataset.choicePath);
            for (const pill of $$('.pill', group)) {
                pill.setAttribute('aria-pressed', String(pill.dataset.choice === current));
            }
        }
    }

    function renderSettings() {
        const snap = state.snapshot;
        const root = $('#settings-content');
        if (!snap || !root) return;
        const config = snap.config;
        const topic = state.topic;
        for (const button of $$('.topic-btn')) {
            button.setAttribute('aria-current', button.dataset.topic === topic ? 'true' : 'false');
        }
        // A live snapshot can arrive mid-transition. Update existing toggles in place.
        if (state.renderedSettingsTopic === topic && (topic === 'playback' || topic === 'optimizations')) {
            syncSettingOptions(root);
            state.renderedSettingsConfig = JSON.stringify(config);
            return;
        }
        let html = '';
        if (topic === 'playback') {
            html = settingsShell('Playback', '', [
                settingRow('Default video quality', 'Checked after switching. Auto is restored when playback stalls or the stream doesn’t offer it.', pillsHtml('quality', QUALITY_ORDER, config.quality, QUALITY_LABELS)),
                settingRow('Start sessions muted', 'Muting only changes sound. Playback and counting stay the same.', switchHtml('muted', 'Start sessions muted', config.muted)),
                settingRow('Audio-only by default', 'Lowest quality plus muted, with video still decoding so Twitch counts the session.', switchHtml('audioOnly', 'Audio-only by default', config.audioOnly)),
                settingRow('Use GPU compositing', 'Applies to new Chrome instances. Restart the app or add a session after changing this.', switchHtml('useGPU', 'Use GPU compositing', config.useGPU)),
            ].join(''));
        } else if (topic === 'limits') {
            const limits = config.limits;
            html = settingsShell('Limits', '', [
                settingRow('Memory limit', 'The app checks this estimate before opening a session.', `
                    <div class="slider-row">
                        <div class="limit-head"><span class="pane-note">App memory cap</span><span class="limit-value prices" data-limit-label="memoryLimitMB">${esc(formatMB(limits.memoryLimitMB))}</span></div>
                        <input class="slider" type="range" min="512" max="32768" step="256" value="${esc(limits.memoryLimitMB)}" data-slider-path="limits.memoryLimitMB" aria-label="Memory limit in MB">
                    </div>`),
                settingRow('RAM estimate per session', 'Used for the admission estimate and the resource bar.', fieldHtml('limits.sessionMemoryMB', { type: 'number', value: limits.sessionMemoryMB, min: 16, step: 1 })),
                settingRow('RAM estimate per Chrome', 'Every session runs in its own Chrome. This is the estimate used per browser in the memory budget.', fieldHtml('limits.browserMemoryMB', { type: 'number', value: limits.browserMemoryMB, min: 32, step: 1 })),
                settingRow('Renderer JS heap cap', 'Passed to new Chrome instances as --js-flags max-old-space-size, capping each renderer’s V8 heap in MB.', fieldHtml('limits.perSessionHeapMB', { type: 'number', value: limits.perSessionHeapMB, min: 64, step: 16 })),
                settingRow('Parallel Chrome launches', 'How many session browsers open at once. 1 is the reliable default; 2–3 makes large batches much faster but can hit a slow proxy site. Launch speed does not change how Twitch counts viewers.', fieldHtml('limits.openConcurrency', { type: 'number', value: limits.openConcurrency, min: 1, max: 8, step: 1 })),
                settingRow('When the limit is passed', 'Stop oldest closes the oldest session, which lowers the counted viewers. Reject only blocks new sessions.', pillsHtml('limits.enforceMode', ['reject', 'stop-oldest'], limits.enforceMode, { reject: 'Reject new sessions', 'stop-oldest': 'Stop oldest' })),
            ].join(''));
        } else if (topic === 'proxies') {
            html = settingsShell('Proxies', '', [
                settingRow(
                    'Custom proxies',
                    'HTTP or SOCKS addresses applied to the whole Chrome session (page, API calls, and video segments) and assigned round-robin to new sessions. HTTP/HTTPS proxies can use username and password (host:port:user:pass or http://user:pass@host:port); authenticated SOCKS is not supported. Twitch counts roughly 3 viewers per public IP, so add at least one distinct proxy for every 3 sessions you want counted.',
                    listEditorHtml('proxies', config.proxies, 'e.g. host:port:user:pass or socks5://203.0.113.10:1080'),
                    $('#proxy-recommendations').innerHTML,
                ),
                settingRow(
                    'Web proxy sites',
                    'Sites that receive the channel URL submission before the tab opens the real Twitch page. Submission does not change the playback IP, so these sites do not bypass Twitch’s per-IP counted-viewer limit.',
                    listEditorHtml('webProxySites', config.webProxySites, 'e.g. https://www.croxyproxy.com/'),
                    $('#site-list-trigger').innerHTML,
                ),
            ].join(''));
        } else if (topic === 'optimizations') {
            const opt = config.optimizations;
            html = settingsShell('Optimizations', 'These keep memory and bandwidth lower without touching video segments, player scripts, or Twitch API calls. Blocking rules apply when a browser or target starts.', [
                settingRow('Block images', 'Blocks PNG, JPEG, GIF, WebP, AVIF, and BMP requests in the browser. Video segments are never blocked.', switchHtml('optimizations.blockImages', 'Block images', opt.blockImages)),
                settingRow('Block web fonts', 'Blocks WOFF, WOFF2, TTF, OTF, and EOT font downloads in sessions.', switchHtml('optimizations.blockFonts', 'Block web fonts', opt.blockFonts)),
                settingRow('Disable Twitch chat', 'Blocks the chat websocket. Chat isn’t needed for counting. Open sessions keep their connection until they reload.', switchHtml('optimizations.disableChat', 'Disable Twitch chat', opt.disableChat)),
                settingRow('Block ads and trackers', 'Blocks ad/tracking hosts (DoubleClick, Amazon Ads, scorecards, and similar) while leaving Twitch GraphQL, Usher, Spade, player stats, and video segments untouched so viewer counting is unaffected.', switchHtml('optimizations.blockAds', 'Block ads and trackers', opt.blockAds)),
                '<p class="settings-footnote">Every session runs in its own Chrome process. Blocking rules apply when a browser or target starts; open sessions keep their current rules until they reload.</p>',
            ].join(''));
        } else {
            const origin = window.location.origin;
            html = settingsShell('Status and checks', 'The local server keeps this window live and also serves a JSON snapshot and Server-Sent Events stream for dashboards and scripts.', [
                settingRow('Playback check interval', 'How often every session is rechecked. The minimum is 5 seconds.', fieldHtml('monitorIntervalMs', { type: 'number', value: Math.round((config.monitorIntervalMs || 30000) / 1000), min: 5, step: 1, unit: 'seconds' })),
                settingRow('JSON snapshot', 'Current sessions, viewer count, resources, logs, and config.', `<code class="prices">${esc(origin)}/status</code>`),
                settingRow('Live events', 'Server-Sent Events: session updates, viewer count, resources, logs, and config.', `<code class="prices">${esc(origin)}/events</code>`),
                settingRow('Viewer count source', 'Twitch’s public PubSub topic video-playback-by-id, updated about every 30 seconds.', `<span class="pane-note">Honest live count</span>`),
                '<p class="settings-footnote">The status server address is chosen when the app starts. Change statusServer.port in config.json if you launch in TUI or plain mode and need a fixed port.</p>',
            ].join(''));
        }
        root.innerHTML = html;
        state.renderedSettingsConfig = JSON.stringify(config);
        state.renderedSettingsTopic = topic;
        bindSettingsHandlers();
        syncSiteButtons();
    }

    function bindSettingsHandlers() {
        const root = $('#settings-content');
        if (!root) return;
        for (const slider of $$('input[type="range"][data-slider-path]', root)) {
            const update = () => {
                const value = Number(slider.value);
                const label = $(`[data-limit-label="${slider.dataset.sliderPath.split('.').pop()}"]`, root);
                if (label) label.textContent = formatMB(value);
                const percent = ((value - Number(slider.min)) / (Number(slider.max) - Number(slider.min))) * 100;
                slider.style.setProperty('--fill', `${percent}%`);
            };
            update();
            slider.addEventListener('input', update);
            slider.addEventListener('change', async () => {
                if (slider.hasAttribute('aria-busy')) return;
                slider.setAttribute('aria-busy', 'true');
                const value = Number(slider.value);
                const saved = await saveConfigPatch(pathPatch(slider.dataset.sliderPath, value), { control: slider });
                slider.removeAttribute('aria-busy');
                if (!saved) renderSettings();
            });
        }
        for (const sw of $$('[data-switch-path]', root)) {
            sw.addEventListener('click', async () => {
                if (sw.hasAttribute('aria-busy')) return;
                const path = sw.dataset.switchPath;
                const next = sw.getAttribute('aria-checked') !== 'true';
                sw.setAttribute('aria-checked', String(next));
                sw.setAttribute('aria-busy', 'true');
                await saveConfigPatch(pathPatch(path, next), { control: sw });
                sw.removeAttribute('aria-busy');
                sw.setAttribute('aria-checked', String(!!configValue(path)));
            });
        }
        for (const group of $$('[data-choice-path]', root)) {
            const path = group.dataset.choicePath;
            for (const pill of $$('.pill', group)) {
                pill.addEventListener('click', async () => {
                    if (group.dataset.busy === '1') return;
                    group.dataset.busy = '1';
                    const value = pill.dataset.choice;
                    for (const other of $$('.pill', group)) other.setAttribute('aria-pressed', 'false');
                    pill.setAttribute('aria-pressed', 'true');
                    pill.classList.add('pending');
                    const saved = await saveConfigPatch(pathPatch(path, value), { control: pill });
                    group.dataset.busy = '';
                    pill.classList.remove('pending');
                    if (!saved) {
                        const current = configValue(path);
                        for (const other of $$('.pill', group)) other.setAttribute('aria-pressed', other.dataset.choice === current ? 'true' : 'false');
                        shake(pill);
                    }
                });
            }
        }
        for (const field of $$('[data-field-path]', root)) {
            const path = field.dataset.fieldPath;
            const type = field.dataset.unit === 'seconds' ? 'seconds' : field.type === 'number' ? 'number' : 'text';
            const original = () => {
                if (type === 'seconds') return String(Math.round((configValue('monitorIntervalMs') || 30000) / 1000));
                return String(configValue(path) ?? '');
            };
            field.dataset.previous = field.value;
            let committing = false;
            const commit = async () => {
                if (committing || field.value === field.dataset.previous) return;
                committing = true;
                let value;
                if (type === 'seconds') {
                    const sec = Number(field.value);
                    if (!Number.isFinite(sec) || sec < 5) {
                        shake(field);
                        errorToast('That check interval wasn’t saved', 'Use a whole number of 5 seconds or more.');
                        field.value = field.dataset.previous;
                        committing = false;
                        return;
                    }
                    value = Math.round(sec) * 1000;
                    field.value = String(Math.round(sec));
                } else if (type === 'number') {
                    const number = Number(field.value);
                    const min = field.min !== '' ? Number(field.min) : -Infinity;
                    const max = field.max !== '' ? Number(field.max) : Infinity;
                    if (!Number.isFinite(number) || number < min || number > max) {
                        shake(field);
                        errorToast('That number wasn’t saved', min >= 0 ? `Use a whole number of ${min} or more.` : 'Use a whole number.');
                        field.value = original();
                        committing = false;
                        return;
                    }
                    value = Math.round(number);
                    field.value = String(value);
                } else {
                    value = field.value.trim();
                }
                const saved = await saveConfigPatch(pathPatch(path, value), { control: field });
                committing = false;
                if (saved) field.dataset.previous = field.value;
                else field.value = field.dataset.previous;
            };
            field.addEventListener('blur', commit);
            field.addEventListener('keydown', (event) => {
                if (event.key === 'Enter') { event.preventDefault(); field.blur(); }
                else if (event.key === 'Escape') { field.value = field.dataset.previous; field.blur(); }
            });
        }
        bindListEditors(root);
    }

    function bindListEditors(root) {
        for (const listRoot of $$('[data-list-root]', root)) {
            const path = listRoot.dataset.listRoot;
            const validate = path === 'proxies' ? validateProxyList : validateSiteList;
            const invalidTitle = path === 'proxies' ? 'That proxy address wasn’t recognized' : 'That web proxy address wasn’t recognized';
            const invalidText = path === 'proxies'
                ? 'Use an address like http://host:port or socks5://host:port. Leave the field empty or remove the row.'
                : 'Use an address like https://www.example.com/.';

            const collect = () => $$('input[data-list-path]', listRoot).map((input) => input.value.trim());
            const updateRowIndices = () => {
                $$('.proxy-row', listRoot).forEach((row, index) => {
                    row.dataset.listRow = index;
                    $('input', row).dataset.listIndex = index;
                });
            };
            const saveValues = async (values, control, structural = false) => {
                const check = validate(values);
                if (!check.ok) {
                    shake(control);
                    const auth = /Authenticated proxy/.test(check.message);
                    errorToast(invalidTitle, auth ? check.message : invalidText);
                    return false;
                }
                const current = configValue(path) || [];
                if (JSON.stringify(values) === JSON.stringify(current)) {
                    if (structural) renderSettings();
                    return true;
                }
                const saved = await saveConfigPatch(pathPatch(path, values), { control });
                if (saved) {
                    const normalized = configValue(path) || [];
                    if (structural) {
                        renderSettings();
                        const again = $(`[data-list-root="${path}"]`, $('#settings-content'));
                        const target = again?.querySelector('input[data-list-path]') || again?.querySelector('[data-list-add]');
                        target?.focus({ preventScroll: true });
                    } else {
                        // Reflect server-normalized values without rebuilding the editor.
                        let index = 0;
                        for (const input of $$('input[data-list-path]', listRoot)) {
                            if (!input.value.trim()) continue;
                            if (normalized[index] !== undefined) input.value = normalized[index];
                            input.dataset.previous = input.value;
                            index++;
                        }
                    }
                }
                return saved;
            };

            // Keep the focused input through add/remove clicks so blur/commit and the
            // click don't race into two overlapping config writes.
            listRoot.addEventListener('pointerdown', (event) => {
                if (event.target.closest('[data-list-add], [data-list-remove]')) event.preventDefault();
            });

            listRoot.addEventListener('click', async (event) => {
                const addBtn = event.target.closest('[data-list-add]');
                if (addBtn) {
                    addBtn.insertAdjacentHTML('afterend', listRowHtml(path, '', 0, listRoot.dataset.placeholder));
                    const row = addBtn.nextElementSibling;
                    updateRowIndices();
                    bindListRow(row, path, listRoot, validate, saveValues, invalidTitle, invalidText, true);
                    row.querySelector('input').focus();
                    return;
                }
                const removeBtn = event.target.closest('[data-list-remove]');
                if (removeBtn) {
                    if (removeBtn.hasAttribute('aria-busy')) return;
                    const row = removeBtn.closest('.proxy-row');
                    const input = $('input', row);
                    const hadValue = input.value.trim() !== '';
                    row.dataset.removing = 'true';
                    row.remove();
                    updateRowIndices();
                    const values = collect().filter(Boolean);
                    const current = configValue(path) || [];
                    if (hadValue || JSON.stringify(values) !== JSON.stringify(current)) {
                        removeBtn.setAttribute('aria-busy', 'true');
                        const saved = await saveValues(values, removeBtn, true);
                        removeBtn.removeAttribute('aria-busy');
                        if (!saved) renderSettings();
                    }
                }
            });

            for (const row of $$('.proxy-row', listRoot)) {
                bindListRow(row, path, listRoot, validate, saveValues, invalidTitle, invalidText, false);
            }
        }
    }

    function bindListRow(row, path, listRoot, validate, saveValues, invalidTitle, invalidText, isNew) {
        const input = $('input', row);
        input.dataset.previous = input.value;
        let committing = false;
        const commit = async () => {
            if (committing || row.dataset.removing === 'true') return;
            const values = $$('input[data-list-path]', listRoot).map((item) => item.value.trim());
            // Remove completely empty rows before saving.
            const nonEmpty = values.filter(Boolean);
            const current = configValue(path) || [];
            if (JSON.stringify(nonEmpty) === JSON.stringify(current)) {
                input.dataset.previous = input.value;
                return;
            }
            const check = validate(nonEmpty);
            if (!check.ok) {
                shake(input);
                const auth = /Authenticated proxy/.test(check.message);
                errorToast(invalidTitle, auth ? check.message : invalidText);
                input.value = input.dataset.previous;
                return;
            }
            committing = true;
            input.setAttribute('aria-busy', 'true');
            const saved = await saveConfigPatch(pathPatch(path, nonEmpty), { control: input });
            committing = false;
            input.removeAttribute('aria-busy');
            if (saved) {
                const normalized = configValue(path) || [];
                let index = 0;
                for (const item of $$('input[data-list-path]', listRoot)) {
                    if (!item.value.trim()) continue;
                    if (normalized[index] !== undefined) item.value = normalized[index];
                    item.dataset.previous = item.value;
                    index++;
                }
            } else {
                input.value = input.dataset.previous;
            }
        };
        input.addEventListener('blur', commit);
        input.addEventListener('keydown', (event) => {
            if (event.key === 'Enter') { event.preventDefault(); input.blur(); }
            else if (event.key === 'Escape') { input.value = input.dataset.previous; input.blur(); }
        });
    }

    function bindSettingsTopicNav() {
        for (const button of $$('.topic-btn')) {
            button.addEventListener('click', () => {
                state.topic = button.dataset.topic;
                renderSettings();
            });
        }
    }

    /* Snapshot and stream */

    function applySnapshot(snapshot, { forceSettings = false, forceDetail = false } = {}) {
        if (!snapshot) return;
        const first = !state.snapshot;
        state.snapshot = snapshot;
        if (first) renderRecentStreamers();
        syncSessionsFromSnapshot(snapshot.sessions || []);
        renderResources();
        renderOnboarding();
        if (!onboardingActive()) {
            renderViewer();
            renderSessions();
            renderDetail(forceDetail);
            renderActivity();
        }
        if (state.view === 'settings') {
            const active = document.activeElement;
            const editing = active && $('#settings-content')?.contains(active) && ['INPUT', 'TEXTAREA'].includes(active.tagName);
            const configChanged = state.renderedSettingsConfig !== JSON.stringify(snapshot.config) || state.renderedSettingsTopic !== state.topic;
            if (first || forceSettings || (configChanged && !editing)) renderSettings();
            else if (configChanged && editing) state.settingsStale = true;
        }
    }

    function connectStream() {
        if (state.sse) state.sse.close();
        const es = new EventSource('/api/events?client=gui');
        state.sse = es;
        es.onopen = () => { state.connected = true; };
        es.onerror = () => { state.connected = false; };
        es.addEventListener('snapshot', (event) => {
            try { applySnapshot(JSON.parse(event.data)); } catch {}
        });
        es.addEventListener('session:add', (event) => {
            try {
                const session = JSON.parse(event.data);
                updateSnapshotSession(session);
                renderSessions();
                renderDetail();
            } catch {}
        });
        es.addEventListener('session:update', (event) => {
            try {
                const session = JSON.parse(event.data);
                updateSnapshotSession(session);
                renderSessions();
                renderDetail();
            } catch {}
        });
        es.addEventListener('session:remove', (event) => {
            try {
                const payload = JSON.parse(event.data);
                removeSnapshotSession(payload.id);
                renderSessions();
                renderDetail(true);
            } catch {}
        });
        es.addEventListener('viewer:count', (event) => {
            try {
                const payload = JSON.parse(event.data);
                if (state.snapshot) {
                    state.snapshot.viewerCount = payload.viewers;
                    state.snapshot.viewerCountAt = payload.time;
                    if (!onboardingActive()) renderViewer();
                }
            } catch {}
        });
        es.addEventListener('resources', (event) => {
            try {
                const payload = JSON.parse(event.data);
                if (state.snapshot) {
                    state.snapshot.resources = payload;
                    renderResources();
                }
            } catch {}
        });
        es.addEventListener('summary', (event) => {
            try {
                const payload = JSON.parse(event.data);
                if (state.snapshot) {
                    if (Number.isFinite(Number(payload.viewerCount))) {
                        state.snapshot.viewerCount = payload.viewerCount;
                    }
                    state.snapshot.counts = payload.counts || state.snapshot.counts;
                    if (!onboardingActive()) renderViewer();
                }
            } catch {}
        });
        es.addEventListener('config', (event) => {
            try {
                const config = JSON.parse(event.data);
                if (state.snapshot) {
                    state.snapshot.config = config;
                    renderResources();
                    syncSiteButtons();
                    if (Date.now() - state.lastConfigSaveAt < 1000) return;
                    if (state.view === 'settings') {
                        const active = document.activeElement;
                        const editing = active && $('#settings-content')?.contains(active) && ['INPUT', 'TEXTAREA'].includes(active.tagName);
                        if (!editing) renderSettings();
                        else state.settingsStale = true;
                    }
                }
            } catch {}
        });
        es.addEventListener('log', (event) => {
            try {
                const entry = JSON.parse(event.data);
                if (state.snapshot) {
                    state.snapshot.logs ??= [];
                    state.snapshot.logs.push(entry);
                    if (state.snapshot.logs.length > 200) state.snapshot.logs.shift();
                    renderActivity();
                }
            } catch {}
        });
    }

    async function pollStatus() {
        try {
            const snapshot = await api('/api/status');
            applySnapshot(snapshot);
        } catch {
            state.connected = false;
        }
    }

    /* Global events */

    function bindGlobalEvents() {
        $('#viewer-refresh').addEventListener('click', refreshViewer);
        $('#open-limits').addEventListener('click', () => {
            state.topic = 'limits';
            switchView('settings');
        });
        $('#main-tabs').addEventListener('click', (event) => {
            const tab = event.target.closest('.tab');
            if (tab) switchView(tab.dataset.view);
        });
        $('#main-tabs').addEventListener('keydown', (event) => {
            const tabs = $$('.tab');
            const index = tabs.findIndex((tab) => tab.getAttribute('aria-selected') === 'true');
            let next = null;
            if (event.key === 'ArrowRight') next = tabs[(index + 1) % tabs.length];
            else if (event.key === 'ArrowLeft') next = tabs[(index - 1 + tabs.length) % tabs.length];
            else if (event.key === 'Home') next = tabs[0];
            else if (event.key === 'End') next = tabs[tabs.length - 1];
            if (next) {
                event.preventDefault();
                next.focus();
                switchView(next.dataset.view);
            }
        });

        document.addEventListener('keydown', (event) => {
            if (event.key === 'Escape') {
                if (sitePicker.open) {
                    event.preventDefault();
                    sitePicker.close();
                    return;
                }
                if (state.tooltipTarget || state.confirmRemove) event.preventDefault();
                cancelRemove();
                hideTooltip();
            }
        });

        $('#settings-content').addEventListener('focusout', () => {
            setTimeout(() => {
                if (!state.settingsStale) return;
                const active = document.activeElement;
                if (active && $('#settings-content')?.contains(active) && ['INPUT', 'TEXTAREA'].includes(active.tagName)) return;
                state.settingsStale = false;
                renderSettings();
            }, 0);
        });

        document.addEventListener('visibilitychange', refreshToastTimersForVisibility);
        window.addEventListener('resize', () => {
            updateTabThumb();
            hideTooltip();
        });

    }

    /* Tick */

    function tick() {
        if (!state.snapshot) return;
        if (!onboardingActive()) {
            renderViewerAge();
            for (const el of $$('[data-age-value]')) {
                const iso = el.dataset.ageValue;
                if (iso) el.textContent = formatAge(iso);
            }
        }
    }

    async function init() {
        document.body.dataset.view = state.view;
        bindGlobalEvents();
        bindHeatmapEvents();
        bindDetailEvents();
        $('#open-add').addEventListener('click', addSession);
        bindOnboarding();
        bindSettingsTopicNav();
        bindSitePicker();
        await loadRecentChoices();
        await pollStatus();
        if (!state.snapshot) {
            $('.startup').dataset.failed = '';
            $('.startup').setAttribute('aria-label', 'Sessions unavailable');
            errorToast('The local status server didn’t answer', 'Check the connection and try again.', () => location.reload());
            return;
        }
        document.body.classList.remove('starting');
        if (matchMedia('(pointer: fine)').matches) $('#onboarding-channel').focus({ preventScroll: true });
        bindProjectLinks();
        connectStream();
        state.pollTimer = setInterval(pollStatus, 15000);
        state.tickTimer = setInterval(tick, 1000);
        requestAnimationFrame(updateTabThumb);
    }

    init();
})();
