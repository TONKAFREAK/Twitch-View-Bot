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
        selectedId: null,
        view: 'sessions',
        topic: 'playback',
        settingsStale: false,
        lastViewerString: null,
        connected: false,
        sse: null,
        pollTimer: null,
        tickTimer: null,
        savedTimers: {},
        confirmRemove: null,
        onboardingStep: 1,
        onboardingChannel: '',
        addOpener: null,
        helpOpener: null,
        pointerTipTimer: null,
        tooltipTarget: null,
        toasts: [],
        lastConfigSaveAt: 0,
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

    function hostOf(value) {
        if (!value) return '';
        try {
            return new URL(value.includes('://') ? value : `http://${value}`).host;
        } catch {
            return String(value);
        }
    }

    function proxySummary(session) {
        if (session.proxy) return `Proxy · ${hostOf(session.proxy)}`;
        if (session.proxyLabel) return `Site · ${hostOf(session.proxyLabel)}`;
        if (session.proxySite) return `Site · ${hostOf(session.proxySite)}`;
        return 'Direct';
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
        const duration = toastDuration(title, text, actionLabel);
        const el = document.createElement('div');
        el.className = 'toast';
        el.setAttribute('role', kind === 'error' ? 'alert' : 'status');
        el.innerHTML = `
            <div class="toast-body">
                <div class="toast-title">${esc(title)} <span class="toast-count prices"></span></div>
                ${text ? `<div class="toast-text">${esc(text)}</div>` : ''}
                ${actionLabel ? '<div class="toast-action"><button class="btn" type="button">' + esc(actionLabel) + '</button></div>' : ''}
            </div>
            <button class="toast-close" type="button" aria-label="Dismiss notification" data-tip="Dismiss">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"></path></svg>
            </button>`;
        const entry = {
            el, key: fullKey, kind, persistent, duration, count: 1,
            timer: null, endsAt: Date.now() + duration, pausedRemaining: null, removed: false,
        };
        const closeBtn = $('.toast-close', el);
        closeBtn.addEventListener('click', () => removeToast(entry));
        bindTooltip(el);
        if (actionLabel) {
            const actionBtn = $('.toast-action .btn', el);
            actionBtn.addEventListener('click', () => {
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
        if (!text) return;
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
        requestAnimationFrame(() => tooltip.classList.add('show'));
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
        if (!target) return;
        if (state.pointerTipTimer) clearTimeout(state.pointerTipTimer);
        state.pointerTipTimer = setTimeout(() => showTooltip(target), 300);
    });
    document.addEventListener('pointerout', (event) => {
        const target = event.target.closest?.('[data-tip]');
        if (!target) return;
        hideTooltip();
    });
    document.addEventListener('focusin', (event) => {
        const target = event.target.closest?.('[data-tip]');
        if (!target) return;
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

    function showSaved(name) {
        const el = $(`#${name}-saved`);
        if (!el) return;
        if (state.savedTimers[name]) clearTimeout(state.savedTimers[name]);
        el.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"></path></svg><span>Saved</span>`;
        el.classList.add('show');
        state.savedTimers[name] = setTimeout(() => {
            el.classList.remove('show');
            state.savedTimers[name] = null;
        }, 1800);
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
            const playing = list.find((session) => session.status === 'playing');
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
        state.view = view;
        document.body.dataset.view = view;
        for (const tab of $$('.tab')) {
            const selected = tab.dataset.view === view;
            tab.setAttribute('aria-selected', selected ? 'true' : 'false');
            tab.tabIndex = selected ? 0 : -1;
        }
        $('#view-sessions').hidden = view !== 'sessions';
        $('#view-settings').hidden = view !== 'settings';
        if (view === 'settings') renderSettings();
        else {
            renderOnboarding();
            renderSessions();
            renderDetail();
            updateLimitsUI();
        }
        updateTabThumb();
        hideTooltip();
    }

    /* Theme */

    function resolvedTheme(pref) {
        if (pref === 'dark') return 'dark';
        if (pref === 'light') return 'light';
        return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    }

    function applyTheme(pref) {
        const normalized = ['light', 'dark', 'system'].includes(pref) ? pref : 'system';
        document.documentElement.dataset.theme = resolvedTheme(normalized);
        document.documentElement.dataset.themePref = normalized;
        try { localStorage.setItem('viewbot-theme', normalized); } catch {}
        for (const button of $$('.theme-btn')) {
            button.setAttribute('aria-pressed', button.dataset.themePref === normalized ? 'true' : 'false');
        }
    }

    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
        if ((document.documentElement.dataset.themePref || 'system') === 'system') {
            applyTheme('system');
        }
    });

    for (const button of $$('.theme-btn')) {
        button.addEventListener('click', () => applyTheme(button.dataset.themePref));
    }

    /* Viewer header */

    function renderRollingNumber(value) {
        const el = $('#viewer-number');
        if (!el) return;
        if (!Number.isFinite(Number(value))) {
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

    function viewerSourceText() {
        if (!state.snapshot) return '';
        if (!Number.isFinite(Number(state.snapshot.viewerCount))) {
            return 'Waiting for Twitch’s viewer count from PubSub.';
        }
        const at = state.snapshot.viewerCountAt;
        return `Twitch viewer count, from PubSub. Updated ${formatAge(at)}.`;
    }

    function renderViewer() {
        const snap = state.snapshot;
        if (!snap) return;
        const channel = snap.channel || '';
        $('#channel-title').textContent = channel ? channel : 'No channel yet';
        $('#channel-label').textContent = channel ? 'Now watching' : 'Set up a channel';
        renderRollingNumber(snap.viewerCount);
        $('#viewer-source').textContent = viewerSourceText();
        document.title = channel ? `${channel} · Twitch view bot` : 'Twitch view bot';
    }

    /* Sessions */

    function statusInfo(session) {
        if (session.recovering) return { key: 'recovering', label: 'Restoring' };
        const key = String(session.status || 'opening').toLowerCase();
        return { key, label: STATUS_LABELS[key] || key.charAt(0).toUpperCase() + key.slice(1) };
    }

    function renderSessions() {
        const snap = state.snapshot;
        if (!snap) return;
        const list = sessionList();
        const rows = $('#session-rows');
        const empty = $('#sessions-empty');
        const tableWrap = $('#session-table-wrap');
        $('#session-count').textContent = String(list.length);
        $('#sessions-note').textContent = list.length
            ? `${countSessions().playing} playing`
            : '';
        if (!list.length) {
            rows.innerHTML = '';
            tableWrap.hidden = true;
            empty.hidden = false;
            return;
        }
        tableWrap.hidden = false;
        empty.hidden = true;
        rows.innerHTML = list.map((session) => {
            const info = statusInfo(session);
            const video = session.video || {};
            const watched = video.time != null ? formatTime(video.time) : '–';
            const frames = video.frames != null ? formatNumber(video.frames) : '–';
            const quality = session.audioOnly && session.quality === 'auto' ? 'Audio-only' : qualityLabel(session.quality || session.desiredQuality || 'auto');
            const selected = session.id === state.selectedId;
            const reason = session.recovering ? 'Restoring automatically…' : (session.reason || '');
            return `
                <div class="session-row${selected ? ' selected' : ''}" role="row" tabindex="0" data-session-id="${session.id}" aria-selected="${selected ? 'true' : 'false'}">
                    <span class="cell cell-id" role="cell">#${session.id}</span>
                    <span class="cell cell-status" role="cell"><span class="status" data-status="${esc(info.key)}"><span class="status-dot" aria-hidden="true"></span>${esc(info.label)}</span></span>
                    <span class="cell cell-quality" role="cell">${esc(quality)}</span>
                    <span class="cell cell-audio" role="cell">${esc(audioSummary(session))}</span>
                    <span class="cell cell-watched prices" role="cell">${esc(watched)}</span>
                    <span class="cell cell-frames prices" role="cell">${esc(frames)}</span>
                    <span class="cell cell-proxy" role="cell">${esc(proxySummary(session))}</span>
                    <span class="cell cell-state" role="cell">${esc(reason)}</span>
                </div>`;
        }).join('');
        requestAnimationFrame(updateHighlight);
        updateConfirmState();
    }

    function updateHighlight() {
        const highlight = $('#row-highlight');
        const rows = $('#session-rows');
        const row = $(`.session-row[data-session-id="${state.selectedId}"]`);
        if (!highlight || !rows || !row) {
            if (highlight) highlight.style.opacity = '0';
            return;
        }
        highlight.style.opacity = '1';
        highlight.style.height = `${row.offsetHeight}px`;
        highlight.style.transform = `translateY(${rows.offsetTop + row.offsetTop}px)`;
    }

    function selectSession(id, { focusRow = false } = {}) {
        if (state.selectedId === id) return;
        state.selectedId = id;
        for (const row of $$('.session-row')) {
            const selected = Number(row.dataset.sessionId) === id;
            row.classList.toggle('selected', selected);
            row.setAttribute('aria-selected', selected ? 'true' : 'false');
            if (selected && focusRow) row.focus();
        }
        updateHighlight();
        renderDetail();
    }

    function bindSessionListEvents() {
        const rows = $('#session-rows');
        rows.addEventListener('click', (event) => {
            const row = event.target.closest('.session-row');
            if (row) selectSession(Number(row.dataset.sessionId));
        });
        rows.addEventListener('keydown', (event) => {
            const row = event.target.closest('.session-row');
            if (!row) return;
            if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                selectSession(Number(row.dataset.sessionId), { focusRow: true });
            } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                event.preventDefault();
                const list = sessionList();
                const index = list.findIndex((session) => session.id === Number(row.dataset.sessionId));
                const next = list[Math.max(0, Math.min(list.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1)))];
                if (next) selectSession(next.id, { focusRow: true });
            }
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
        if (!session) {
            pane.textContent = 'Session';
            body.innerHTML = '<p class="pane-placeholder">Select a session to change its quality, audio, or proxy.</p>';
            return;
        }
        if (!force && detailIsEditing()) return;
        pane.textContent = `Session #${session.id}`;
        const info = statusInfo(session);
        const video = session.video || {};
        const quality = session.quality || session.desiredQuality || 'auto';
        const proxyValue = session.proxy || '';
        const choices = (state.snapshot?.qualityChoices || QUALITY_ORDER).filter((value) => QUALITY_ORDER.includes(value));
        const checkedMuted = session.muted ? 'true' : 'false';
        const checkedAudio = session.audioOnly ? 'true' : 'false';
        const confirming = state.confirmRemove && state.confirmRemove.id === session.id;
        body.innerHTML = `
            <div class="detail-summary">
                <div class="detail-summary-line">
                    <span class="status" data-status="${esc(info.key)}"><span class="status-dot" aria-hidden="true"></span>${esc(info.label)}</span>
                    <span> · ${esc(session.channel || state.snapshot?.channel || '')}</span>
                </div>
                <p class="detail-reason">${esc(session.recovering ? 'Restoring automatically…' : (session.reason || 'Waiting for the next check.'))}</p>
            </div>

            <div class="control-group">
                <div class="control-head"><span class="field-label">Video quality</span></div>
                <div class="pills" role="group" aria-label="Video quality">
                    ${choices.map((value) => `<button class="pill" type="button" data-action="quality" data-quality="${esc(value)}" aria-pressed="${value === (session.audioOnly ? null : quality) ? 'true' : 'false'}">${esc(qualityLabel(value))}</button>`).join('')}
                </div>
                <p class="field-hint">Checked after switching. If the stream doesn’t offer it or playback stalls, it goes back to Auto.</p>
            </div>

            <div class="control-group">
                <div class="switch-row">
                    <div class="switch-copy">
                        <div class="switch-title">Mute this tab</div>
                        <div class="switch-desc">Only changes sound. Playback and counting stay the same.</div>
                    </div>
                    <button class="switch" type="button" role="switch" aria-checked="${checkedMuted}" aria-label="Mute this tab" data-action="toggle-muted"></button>
                </div>
                <div class="switch-row">
                    <div class="switch-copy">
                        <div class="switch-title">Audio-only mode</div>
                        <div class="switch-desc">Lowest quality plus muted. Video keeps playing so Twitch still counts it.</div>
                    </div>
                    <button class="switch" type="button" role="switch" aria-checked="${checkedAudio}" aria-label="Audio-only mode" data-action="toggle-audio-only"></button>
                </div>
            </div>

            <div class="control-group">
                <label class="field-label" for="session-proxy-input">Proxy for this session</label>
                <div class="proxy-row">
                    <input class="field prices" id="session-proxy-input" type="text" value="${esc(proxyValue)}" placeholder="Direct connection" autocomplete="off" spellcheck="false" data-action="proxy-input">
                </div>
                <p class="field-hint">http:// or socks5://host:port. Leave empty for direct. Saves on Enter or when you leave the field; changing it reopens this session.</p>
            </div>

            <div class="detail-actions">
                <button class="btn soft sm" type="button" data-action="reload">
                    <span class="btn-spinner" aria-hidden="true"></span>
                    <svg class="btn-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 11a8 8 0 1 0-2.3 5.7"></path><path d="M20 4v7h-7"></path></svg>
                    <span class="btn-label">Reload</span>
                </button>
                <button class="btn danger sm${confirming ? ' confirming' : ''}" type="button" data-action="remove">
                    <span class="btn-label">${confirming ? 'Confirm remove' : 'Remove'}</span>
                </button>
            </div>

            <div class="detail-facts">
                <div><div class="fact-label">Watched</div><div class="fact-value">${esc(video.time != null ? formatTime(video.time) : '–')}</div></div>
                <div><div class="fact-label">Resolution</div><div class="fact-value">${esc(video.width ? `${video.width}×${video.height}` : '–')}</div></div>
                <div><div class="fact-label">Decoded frames</div><div class="fact-value">${esc(video.frames != null ? formatNumber(video.frames) : '–')}</div></div>
                <div><div class="fact-label">Last check</div><div class="fact-value" data-age-source="checkedAt" data-age-value="${esc(session.checkedAt || '')}">${esc(session.checkedAt ? formatAge(session.checkedAt) : '–')}</div></div>
                <div><div class="fact-label">Proxy</div><div class="fact-value">${esc(proxySummary(session))}</div></div>
                <div><div class="fact-label">Site</div><div class="fact-value">${esc(hostOf(session.proxySite) || '–')}</div></div>
            </div>`;
        bindTooltip(body);
    }

    function setDetailControlsDisabled(disabled) {
        for (const button of $$('#detail-body button, #detail-body input')) {
            if (disabled) button.setAttribute('data-pending-disabled', '1');
            else button.removeAttribute('data-pending-disabled');
        }
    }

    async function patchSession(id, patch, { control = null, saved = 'detail-saved' } = {}) {
        try {
            const result = await api(`/api/sessions/${id}`, { method: 'PATCH', body: patch });
            if (result.session) updateSnapshotSession(result.session);
            showSaved(saved);
            renderSessions();
            renderDetail(true);
            return result;
        } catch (err) {
            if (control) shake(control);
            errorToast('That session change didn’t go through', err.message || 'Try it again in a moment.', () => patchSession(id, patch, { control, saved }));
            renderDetail(true);
            return null;
        }
    }

    function bindDetailEvents() {
        const body = $('#detail-body');
        body.addEventListener('click', async (event) => {
            const actionEl = event.target.closest('[data-action]');
            if (!actionEl) return;
            const session = selectedSession();
            if (!session) return;
            const action = actionEl.dataset.action;
            if (action === 'quality') {
                const quality = actionEl.dataset.quality;
                actionEl.classList.add('pending');
                const result = await patchSession(session.id, { quality }, { control: actionEl });
                if (!result) actionEl.classList.remove('pending');
            } else if (action === 'toggle-muted') {
                actionEl.classList.add('pending');
                const result = await patchSession(session.id, { muted: !session.muted }, { control: actionEl });
                if (!result) actionEl.classList.remove('pending');
            } else if (action === 'toggle-audio-only') {
                actionEl.classList.add('pending');
                const result = await patchSession(session.id, { audioOnly: !session.audioOnly }, { control: actionEl });
                if (!result) actionEl.classList.remove('pending');
            } else if (action === 'reload') {
                if (actionEl.classList.contains('loading')) return;
                actionEl.classList.add('loading');
                const label = $('.btn-label', actionEl);
                const old = label.textContent;
                label.textContent = 'Reloading';
                try {
                    const result = await api(`/api/sessions/${session.id}/reload`, { method: 'POST' });
                    if (result.status) {
                        session.status = result.status;
                        session.reason = result.reason || session.reason;
                        updateSnapshotSession({ ...session });
                    }
                    if (result.ok) showToast({ title: `Session #${session.id} is playing again`, kind: 'info' });
                    else errorToast('That session didn’t start playing', result.reason || 'Check the state line, then try reloading again.', () => {});
                } catch (err) {
                    shake(actionEl);
                    errorToast('Reload didn’t go through', err.message || 'Try it again in a moment.');
                } finally {
                    actionEl.classList.remove('loading');
                    label.textContent = old;
                    renderSessions();
                    renderDetail(true);
                }
            } else if (action === 'remove') {
                const confirming = state.confirmRemove && state.confirmRemove.id === session.id;
                if (!confirming) {
                    if (state.confirmRemove?.timer) clearTimeout(state.confirmRemove.timer);
                    const timer = setTimeout(() => {
                        state.confirmRemove = null;
                        renderDetail(true);
                    }, 8000);
                    state.confirmRemove = { id: session.id, timer };
                    renderDetail(true);
                    return;
                }
                clearTimeout(state.confirmRemove.timer);
                state.confirmRemove = null;
                try {
                    await api(`/api/sessions/${session.id}`, { method: 'DELETE' });
                    removeSnapshotSession(session.id);
                    state.snapshot.sessions = sessionList();
                    renderSessions();
                    renderDetail(true);
                    updateLimitsUI();
                } catch (err) {
                    shake(actionEl);
                    errorToast('That session wasn’t removed', err.message || 'Try it again in a moment.');
                    renderDetail(true);
                }
            }
        });

        body.addEventListener('keydown', async (event) => {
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

        body.addEventListener('focusout', async (event) => {
            const input = event.target.closest('[data-action="proxy-input"]');
            if (!input) return;
            const session = selectedSession();
            if (!session) return;
            const next = input.value.trim();
            const current = session.proxy || '';
            if (next === current) return;
            input.classList.add('pending');
            const result = await patchSession(session.id, { proxy: next || null }, { control: input });
            if (!result) input.value = current;
            input.classList.remove('pending');
        });
    }

    function updateConfirmState() {
        // The confirm button text is rendered with the detail pane; rows reuse nothing here.
    }

    /* Limits pane */

    const memorySlider = $('#limit-memory');
    const memoryValue = $('#limit-memory-value');
    const maxSessionsInput = $('#limit-sessions');
    const maxSessionsValue = $('#limit-sessions-value');

    function setSliderFill(slider) {
        const min = Number(slider.min);
        const max = Number(slider.max);
        const value = Number(slider.value);
        const percent = max > min ? ((value - min) / (max - min)) * 100 : 0;
        slider.style.setProperty('--fill', `${percent}%`);
    }

    function updateLimitsUI() {
        const snap = state.snapshot;
        if (!snap) return;
        const resources = snap.resources || {};
        const limits = snap.config.limits || {};
        const memoryLimit = Number.isFinite(Number(limits.memoryLimitMB)) ? Number(limits.memoryLimitMB) : 4096;
        if (document.activeElement !== memorySlider) {
            memorySlider.value = String(Math.max(512, Math.min(32768, memoryLimit)));
        }
        setSliderFill(memorySlider);
        memoryValue.textContent = formatMB(memoryLimit);
        if (document.activeElement !== maxSessionsInput) {
            maxSessionsInput.value = String(limits.maxSessions ?? 0);
        }
        maxSessionsValue.textContent = Number(limits.maxSessions) === 0 ? 'No limit' : String(limits.maxSessions ?? 0);
        const estimated = Number(resources.estimatedAppMB) || 0;
        const ratio = memoryLimit > 0 ? estimated / memoryLimit : 0;
        const fill = $('#resource-meter-fill');
        fill.style.width = `${Math.max(0, Math.min(100, ratio * 100))}%`;
        fill.classList.toggle('over', ratio > 1);
        $('#resource-memory').textContent = `${formatMB(estimated)} / ${formatMB(memoryLimit)}`;
        const browsers = Number(resources.browsers) || 0;
        const sessions = Number(resources.sessions) || 0;
        const maxText = Number(limits.maxSessions) === 0 ? 'no session limit' : `${sessions} of ${limits.maxSessions} sessions`;
        const sys = Number.isFinite(Number(resources.systemFreeMB))
            ? `${formatMB(resources.systemFreeMB)} free of ${formatMB(resources.systemTotalMB)} on this machine`
            : '';
        const cpu = Number.isFinite(Number(resources.cpuPercent)) ? `CPU ${resources.cpuPercent}%.` : '';
        $('#resource-facts').textContent = `Using about ${formatMB(estimated)} of ${formatMB(memoryLimit)}. ${maxText}, ${browsers} Chrome ${browsers === 1 ? 'instance' : 'instances'}. ${cpu} ${sys}.`.replace(/\s+/g, ' ').trim();
        // Background meter for the browser UI never uses status colors for data; over-limit text is honest.
        $('#limit-memory-note').textContent = ratio > 1
            ? 'The estimate is over the limit. New sessions are blocked until it drops or you raise the limit.'
            : 'New sessions stop when the estimated app memory would pass this.';
    }

    async function saveConfigPatch(patch, { control = null, saved = 'limits-saved', onSuccess = null } = {}) {
        try {
            const result = await api('/api/config', { method: 'PATCH', body: patch });
            state.snapshot.config = result.config;
            state.lastConfigSaveAt = Date.now();
            setLocalConfig(patch);
            showSaved(saved);
            updateLimitsUI();
            if (onSuccess) onSuccess(result.config);
            return result.config;
        } catch (err) {
            if (control) shake(control);
            errorToast('That setting wasn’t saved', err.message || 'Try it again in a moment.', () => saveConfigPatch(patch, { control, saved, onSuccess }));
            updateLimitsUI();
            return null;
        }
    }

    function bindLimitsEvents() {
        memorySlider.addEventListener('input', () => {
            memoryValue.textContent = formatMB(Number(memorySlider.value));
            setSliderFill(memorySlider);
        });
        memorySlider.addEventListener('change', async () => {
            const value = Number(memorySlider.value);
            await saveConfigPatch({ limits: { memoryLimitMB: value } }, { control: memorySlider, saved: 'limits-saved' });
        });

        const setMax = async (value) => {
            if (!Number.isFinite(value) || value < 0) {
                shake(maxSessionsInput);
                errorToast('That session limit wasn’t saved', 'Enter zero or a positive whole number.');
                maxSessionsInput.value = String(configValue('limits.maxSessions') ?? 0);
                return;
            }
            const rounded = Math.floor(value);
            maxSessionsInput.value = String(rounded);
            maxSessionsValue.textContent = rounded === 0 ? 'No limit' : String(rounded);
            await saveConfigPatch({ limits: { maxSessions: rounded } }, { control: maxSessionsInput, saved: 'limits-saved' });
        };
        maxSessionsInput.addEventListener('change', () => setMax(Number(maxSessionsInput.value)));
        maxSessionsInput.addEventListener('keydown', (event) => {
            if (event.key === 'Enter') { event.preventDefault(); maxSessionsInput.blur(); }
            if (event.key === 'Escape') { maxSessionsInput.value = String(configValue('limits.maxSessions') ?? 0); maxSessionsInput.blur(); }
        });
        $('#limit-sessions-minus').addEventListener('click', () => setMax(Math.max(0, (Number(maxSessionsInput.value) || 0) - 1)));
        $('#limit-sessions-plus').addEventListener('click', () => setMax((Number(maxSessionsInput.value) || 0) + 1));
    }

    /* Activity */

    function renderActivity() {
        const list = $('#activity-list');
        if (!list || !state.snapshot) return;
        const logs = (state.snapshot.logs || []).slice(-40);
        if (!logs.length) {
            list.innerHTML = '<li class="activity-item"><span class="activity-text">Nothing has happened yet.</span></li>';
            return;
        }
        const nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 40;
        list.innerHTML = logs.map((entry) => `
            <li class="activity-item" data-level="${esc(entry.level || 'info')}">
                <span class="activity-time">${esc(formatClock(entry.time))}</span>
                <span class="activity-text">${esc(entry.message)}</span>
            </li>`).join('');
        if (nearBottom) list.scrollTop = list.scrollHeight;
    }

    /* Adding sessions */

    const addBackdrop = $('#add-dialog-backdrop');
    const addDialog = $('#add-dialog');

    function updateAddNote() {
        const snap = state.snapshot;
        if (!snap) return;
        const limits = snap.config.limits || {};
        const count = Math.max(1, Math.floor(Number($('#add-count').value) || 1));
        const per = Number(limits.sessionMemoryMB) || 320;
        const both = Number(limits.browserMemoryMB) || 180;
        const estimated = (Number(snap.resources?.estimatedAppMB) || 0) + count * per;
        const limitText = Number.isFinite(Number(limits.maxSessions)) && Number(limits.maxSessions) > 0
            ? `Up to ${limits.maxSessions} sessions are allowed.` : 'No session limit is set.';
        $('#add-dialog-note').textContent = `Each session opens its own tab after the proxy step. ${limitText} Estimated memory after adding: about ${formatMB(estimated)} of ${formatMB(limits.memoryLimitMB || 4096)}.`;
    }

    function openAddDialog() {
        if (!state.snapshot) return;
        state.addOpener = document.activeElement;
        $('#add-channel').value = state.snapshot.config.channel || '';
        $('#add-count').value = '1';
        updateAddNote();
        addBackdrop.hidden = false;
        addBackdrop.classList.remove('closing');
        requestAnimationFrame(() => {
            addDialog.focus();
            const target = $('#add-channel').value ? $('#add-count') : $('#add-channel');
            target.focus();
            target.select?.();
        });
    }

    function closeAddDialog() {
        if (addBackdrop.hidden) return;
        addBackdrop.classList.add('closing');
        setTimeout(() => {
            addBackdrop.hidden = true;
            addBackdrop.classList.remove('closing');
            state.addOpener?.focus?.();
        }, 140);
    }

    async function submitAddSessions() {
        const channelInput = $('#add-channel');
        const countInput = $('#add-count');
        const channel = channelInput.value.trim().replace(/^https?:\/\/(www\.)?twitch\.tv\//i, '').replace(/^\/+|\/+$/g, '');
        const count = Math.floor(Number(countInput.value));
        if (!channel) {
            shake(channelInput);
            showToast({ title: 'Channel name is missing', text: 'Enter the Twitch channel to watch, then try again.', kind: 'error' });
            channelInput.focus();
            return;
        }
        if (!Number.isFinite(count) || count < 1) {
            shake(countInput);
            showToast({ title: 'Session count isn’t valid', text: 'Enter a whole number of one or more.', kind: 'error' });
            countInput.focus();
            return;
        }
        if (channel !== (state.snapshot.config.channel || '')) {
            try { await api('/api/config', { method: 'PATCH', body: { channel } }); state.snapshot.config.channel = channel; } catch (err) {
                shake(channelInput);
                errorToast('That channel wasn’t saved', err.message || 'Try it again in a moment.');
                return;
            }
        }
        closeAddDialog();
        showToast({ title: `Opening ${count} ${count === 1 ? 'session' : 'sessions'}…`, text: 'Each one runs the proxy step, then starts real Twitch playback.', key: 'add-pending' });
        api('/api/sessions', { method: 'POST', body: { count, channel } }).then((result) => {
            const added = result.added?.length || 0;
            showToast({ title: `Added ${added} ${added === 1 ? 'session' : 'sessions'}`, text: 'They will show as playing once playback advances.', key: 'add-result' });
        }).catch((err) => {
            const detail = err.data?.errors?.join(' ') || err.message || 'Try it again in a moment.';
            errorToast('Those sessions didn’t start', detail, () => {
                api('/api/sessions', { method: 'POST', body: { count, channel } }).then(() => showToast({ title: 'Sessions started', key: 'add-result' })).catch((retryErr) => errorToast('Those sessions didn’t start', retryErr.message));
            });
        });
    }

    function bindAddDialog() {
        for (const trigger of [$('#open-add'), $('#empty-add')]) trigger?.addEventListener('click', openAddDialog);
        $('#add-dialog-close').addEventListener('click', closeAddDialog);
        $('#add-cancel').addEventListener('click', closeAddDialog);
        addBackdrop.addEventListener('mousedown', (event) => { if (event.target === addBackdrop) closeAddDialog(); });
        $('#add-count-minus').addEventListener('click', () => {
            const input = $('#add-count');
            input.value = String(Math.max(1, (Math.floor(Number(input.value)) || 1) - 1));
            updateAddNote();
        });
        $('#add-count-plus').addEventListener('click', () => {
            const input = $('#add-count');
            input.value = String(Math.min(1000, (Math.floor(Number(input.value)) || 1) + 1));
            updateAddNote();
        });
        $('#add-count').addEventListener('input', updateAddNote);
        $('#add-form').addEventListener('submit', (event) => {
            event.preventDefault();
            submitAddSessions();
        });
    }

    /* Help dialog */

    const helpBackdrop = $('#help-dialog-backdrop');
    const helpDialog = $('#help-dialog');

    function openHelpDialog() {
        state.helpOpener = document.activeElement;
        helpBackdrop.hidden = false;
        helpBackdrop.classList.remove('closing');
        requestAnimationFrame(() => {
            helpDialog.focus();
            $('#help-dialog-close').focus();
        });
    }

    function closeHelpDialog() {
        if (helpBackdrop.hidden) return;
        helpBackdrop.classList.add('closing');
        setTimeout(() => {
            helpBackdrop.hidden = true;
            helpBackdrop.classList.remove('closing');
            state.helpOpener?.focus?.();
        }, 140);
    }

    function bindHelpDialog() {
        $('#help-button').addEventListener('click', openHelpDialog);
        $('#help-dialog-close').addEventListener('click', closeHelpDialog);
        helpBackdrop.addEventListener('mousedown', (event) => { if (event.target === helpBackdrop) closeHelpDialog(); });
    }

    /* Onboarding */

    function onboardingActive() {
        return Boolean(state.snapshot && !state.snapshot.channel && state.sessions.size === 0);
    }

    function renderOnboarding() {
        const active = onboardingActive();
        document.body.classList.toggle('onboarding-mode', active && state.view === 'sessions');
        const onboarding = $('#onboarding');
        const dashboard = $('#dashboard');
        if (!onboarding || !dashboard) return;
        if (!active) {
            onboarding.hidden = true;
            dashboard.hidden = false;
            return;
        }
        onboarding.hidden = false;
        dashboard.hidden = true;
        const channelForm = $('#onboarding-channel-form');
        const countForm = $('#onboarding-count-form');
        if (state.onboardingStep === 1) {
            channelForm.hidden = false;
            countForm.hidden = true;
        } else {
            channelForm.hidden = true;
            countForm.hidden = false;
            $('#onboarding-step-text').textContent = `Watching ${state.onboardingChannel}. You can add or remove sessions at any time.`;
            const countInput = $('#onboarding-count');
            if (!countInput.dataset.touched) countInput.value = String(state.snapshot.config.sessions ?? 1);
        }
    }

    function bindOnboarding() {
        $('#onboarding-channel-form').addEventListener('submit', (event) => {
            event.preventDefault();
            const input = $('#onboarding-channel');
            const value = input.value.trim().replace(/^https?:\/\/(www\.)?twitch\.tv\//i, '').replace(/^\/+|\/+$/g, '');
            if (!value) {
                shake(input);
                showToast({ title: 'Channel name is missing', text: 'Enter the Twitch channel you want to watch.', kind: 'error' });
                input.focus();
                return;
            }
            state.onboardingChannel = value;
            state.onboardingStep = 2;
            renderOnboarding();
            requestAnimationFrame(() => {
                const count = $('#onboarding-count');
                count.focus();
                count.select?.();
            });
        });
        $('#onboarding-back').addEventListener('click', () => {
            state.onboardingStep = 1;
            $('#onboarding-count').dataset.touched = '';
            renderOnboarding();
            requestAnimationFrame(() => $('#onboarding-channel').focus());
        });
        $('#onboarding-count-form').addEventListener('submit', async (event) => {
            event.preventDefault();
            const countInput = $('#onboarding-count');
            const count = Math.floor(Number(countInput.value));
            if (!Number.isFinite(count) || count < 0) {
                shake(countInput);
                showToast({ title: 'Session count isn’t valid', text: 'Enter zero or a positive whole number.', kind: 'error' });
                countInput.focus();
                return;
            }
            const startBtn = $('#onboarding-start');
            const label = $('.btn-label', startBtn) || startBtn;
            const previousLabel = label.textContent;
            startBtn.classList.add('loading');
            label.textContent = 'Starting';
            try {
                const channel = state.onboardingChannel;
                const result = await api('/api/config', { method: 'PATCH', body: { channel, sessions: count } });
                state.snapshot.config = result.config;
                showToast({ title: `Watching ${channel}`, text: count > 0 ? `Opening ${count} ${count === 1 ? 'session' : 'sessions'} now.` : 'Add sessions whenever you are ready.' });
                if (count > 0) {
                    api('/api/sessions', { method: 'POST', body: { count, channel } }).catch((err) => {
                        errorToast('Those sessions didn’t start', err.message || 'Try adding them from the dashboard.', () => {});
                    });
                }
            } catch (err) {
                shake(countInput);
                errorToast('Your channel wasn’t saved', err.message || 'Check the local status server and try again.');
            } finally {
                startBtn.classList.remove('loading');
                label.textContent = previousLabel;
            }
        });
    }

    /* Settings */

    function savedMarkHtml(id) {
        return `<span class="saved-mark" id="${id}" aria-live="polite"></span>`;
    }

    function settingsShell(title, lead, innerHtml) {
        return `
            <section class="settings-pane" aria-labelledby="settings-pane-title">
                <div class="settings-pane-head">
                    <h2 class="settings-pane-title" id="settings-pane-title">${esc(title)}</h2>
                    ${savedMarkHtml('settings-saved')}
                </div>
                <p class="settings-pane-lead">${esc(lead)}</p>
                ${innerHtml}
            </section>`;
    }

    function settingRow(title, desc, controlHtml) {
        return `
            <div class="setting-row">
                <div class="setting-info">
                    <div class="setting-title">${esc(title)}</div>
                    <div class="setting-desc">${esc(desc)}</div>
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

    function listEditorHtml(path, items, placeholder) {
        const rows = (items && items.length ? items : []).map((item, index) => `
            <div class="proxy-row" data-list-row="${index}">
                <input class="field prices" type="text" data-list-path="${esc(path)}" data-list-index="${index}" value="${esc(item)}" placeholder="${esc(placeholder)}" autocomplete="off" spellcheck="false">
                <button class="icon-btn soft danger" type="button" data-list-remove aria-label="Remove entry" data-tip="Remove entry">
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16M9 7V5h6v2M7 7l1 12h8l1-12"></path></svg>
                </button>
            </div>`).join('');
        return `
            <div class="proxy-list" data-list-root="${esc(path)}">
                ${rows || `<p class="pane-note" data-list-empty>None added yet.</p>`}
                <button class="btn soft sm add-row-btn" type="button" data-list-add="${esc(path)}">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 5v14M5 12h14"></path></svg>
                    <span>Add entry</span>
                </button>
                <p class="field-hint">${esc(placeholder)}</p>
            </div>`;
    }

    function validateProxyList(values) {
        for (const raw of values) {
            const value = String(raw || '').trim();
            if (!value) continue;
            let normalized = value;
            if (!/^[a-z0-9+.-]+:\/\//i.test(normalized)) normalized = `http://${normalized}`;
            let url;
            try { url = new URL(normalized); } catch { return { ok: false, message: value }; }
            if (!['http:', 'https:', 'socks4:', 'socks5:'].includes(url.protocol) || !url.hostname || !url.port) {
                return { ok: false, message: value };
            }
            if (url.username || url.password) return { ok: false, message: `Authenticated proxy ${value} is not supported. Use an IP-whitelisted proxy.` };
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

    function renderSettings() {
        const snap = state.snapshot;
        const root = $('#settings-content');
        if (!snap || !root) return;
        const config = snap.config;
        const topic = state.topic;
        for (const button of $$('.topic-btn')) {
            button.setAttribute('aria-current', button.dataset.topic === topic ? 'true' : 'false');
        }
        let html = '';
        if (topic === 'playback') {
            html = settingsShell('Playback', 'Defaults for new sessions. Existing sessions keep their own controls until you change them.', [
                settingRow('Twitch channel', 'Used for new sessions and the viewer count. Existing sessions stay on the channel they opened with.', fieldHtml('channel', { value: config.channel || '', placeholder: 'channel name' })),
                settingRow('Startup session count', 'How many sessions the app opens when it launches next.', fieldHtml('sessions', { type: 'number', value: config.sessions, min: 0, step: 1 })),
                settingRow('Default video quality', 'Checked after switching. Auto is restored when playback stalls or the stream doesn’t offer it.', pillsHtml('quality', QUALITY_ORDER, config.quality, QUALITY_LABELS)),
                settingRow('Start sessions muted', 'Muting only changes sound. Playback and counting stay the same.', switchHtml('muted', 'Start sessions muted', config.muted)),
                settingRow('Audio-only by default', 'Lowest quality plus muted, with video still decoding so Twitch counts the session.', switchHtml('audioOnly', 'Audio-only by default', config.audioOnly)),
                settingRow('Use GPU compositing', 'Applies to new Chrome instances. Restart the app or add a session after changing this.', switchHtml('useGPU', 'Use GPU compositing', config.useGPU)),
            ].join(''));
        } else if (topic === 'limits') {
            const limits = config.limits;
            html = settingsShell('Limits', 'The app estimates its memory from Node and each Chrome instance, then blocks new sessions before it passes your cap. These numbers are estimates, not hard OS limits.', [
                settingRow('Memory limit', 'New sessions stop when the estimated app memory would pass this. For example, 8192 MB allows about 8 GB.', `
                    <div class="slider-row">
                        <div class="limit-head"><span class="pane-note">App memory cap</span><span class="limit-value prices" data-limit-label="memoryLimitMB">${esc(formatMB(limits.memoryLimitMB))}</span></div>
                        <input class="slider" type="range" min="512" max="32768" step="256" value="${esc(limits.memoryLimitMB)}" data-slider-path="limits.memoryLimitMB" aria-label="Memory limit in MB">
                    </div>`),
                settingRow('Maximum sessions', 'Zero means no session limit.', fieldHtml('limits.maxSessions', { type: 'number', value: limits.maxSessions, min: 0, step: 1 })),
                settingRow('RAM estimate per session', 'Used for the admission estimate and the resource bar.', fieldHtml('limits.sessionMemoryMB', { type: 'number', value: limits.sessionMemoryMB, min: 16, step: 1 })),
                settingRow('RAM estimate per Chrome', 'One shared Chrome is used without custom proxies; each custom proxy adds its own Chrome.', fieldHtml('limits.browserMemoryMB', { type: 'number', value: limits.browserMemoryMB, min: 32, step: 1 })),
                settingRow('Renderer JS heap cap', 'Passed to new Chrome instances as --js-flags max-old-space-size, capping each renderer’s V8 heap in MB.', fieldHtml('limits.perSessionHeapMB', { type: 'number', value: limits.perSessionHeapMB, min: 64, step: 16 })),
                settingRow('When the limit is passed', 'Stop oldest closes the oldest session, which lowers the counted viewers. Reject only blocks new sessions.', pillsHtml('limits.enforceMode', ['reject', 'stop-oldest'], limits.enforceMode, { reject: 'Reject new sessions', 'stop-oldest': 'Stop oldest' })),
            ].join(''));
        } else if (topic === 'proxies') {
            html = settingsShell('Proxies', 'Two proxy layers: custom forward proxies for the whole browser connection, and web proxy sites for the channel submission step.', [
                settingRow('Custom proxies', 'HTTP or SOCKS addresses applied per Chrome instance with --proxy-server and assigned round-robin to new sessions. Usernames and passwords aren’t supported by Chrome’s command line.', listEditorHtml('proxies', config.proxies, 'e.g. socks5://203.0.113.10:1080')),
                settingRow('Web proxy sites', 'Rotating sites that receive the channel URL submission before the tab opens the real Twitch page.', listEditorHtml('webProxySites', config.webProxySites, 'e.g. https://www.croxyproxy.com/')),
            ].join(''));
        } else if (topic === 'optimizations') {
            const opt = config.optimizations;
            html = settingsShell('Optimizations', 'These keep memory and bandwidth lower without touching video segments, player scripts, or Twitch API calls. Blocking rules apply when a browser or target starts.', [
                settingRow('Block images', 'Blocks PNG, JPEG, GIF, WebP, AVIF, and BMP requests in the browser. Video segments are never blocked.', switchHtml('optimizations.blockImages', 'Block images', opt.blockImages)),
                settingRow('Block web fonts', 'Blocks WOFF, WOFF2, TTF, OTF, and EOT font downloads in sessions.', switchHtml('optimizations.blockFonts', 'Block web fonts', opt.blockFonts)),
                settingRow('Disable Twitch chat', 'Blocks the chat websocket. Chat isn’t needed for counting. Open sessions keep their connection until they reload.', switchHtml('optimizations.disableChat', 'Disable Twitch chat', opt.disableChat)),
                '<p class="settings-footnote">One shared Chrome instance holds all sessions when no custom proxies are set, and an empty proxy Chrome closes as soon as its last session leaves.</p>',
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
        bindSettingsHandlers();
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
                slider.dataset.previous = slider.dataset.previous || '';
                const value = Number(slider.value);
                const saved = await saveConfigPatch(pathPatch(slider.dataset.sliderPath, value), { control: slider, saved: 'settings-saved' });
                if (!saved) renderSettings();
                else slider.dataset.previous = String(value);
            });
        }
        for (const sw of $$('[data-switch-path]', root)) {
            sw.addEventListener('click', async () => {
                const path = sw.dataset.switchPath;
                const next = sw.getAttribute('aria-checked') !== 'true';
                sw.setAttribute('aria-checked', next ? 'true' : 'false');
                const saved = await saveConfigPatch(pathPatch(path, next), { control: sw, saved: 'settings-saved' });
                if (!saved) {
                    sw.setAttribute('aria-checked', next ? 'false' : 'true');
                    sw.classList.add('shake');
                    setTimeout(() => sw.classList.remove('shake'), 380);
                }
            });
        }
        for (const group of $$('[data-choice-path]', root)) {
            const path = group.dataset.choicePath;
            for (const pill of $$('.pill', group)) {
                pill.addEventListener('click', async () => {
                    const value = pill.dataset.choice;
                    for (const other of $$('.pill', group)) other.setAttribute('aria-pressed', 'false');
                    pill.setAttribute('aria-pressed', 'true');
                    const saved = await saveConfigPatch(pathPatch(path, value), { control: pill, saved: 'settings-saved' });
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
            const commit = async () => {
                if (field.value === field.dataset.previous) return;
                let value;
                if (type === 'seconds') {
                    const sec = Number(field.value);
                    if (!Number.isFinite(sec) || sec < 5) {
                        shake(field);
                        errorToast('That check interval wasn’t saved', 'Use a whole number of 5 seconds or more.');
                        field.value = field.dataset.previous;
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
                        return;
                    }
                    value = Math.round(number);
                    field.value = String(value);
                } else if (path === 'channel') {
                    value = field.value.trim().replace(/^https?:\/\/(www\.)?twitch\.tv\//i, '').replace(/^\/+|\/+$/g, '');
                    if (!value) {
                        shake(field);
                        showToast({ title: 'Channel name is missing', text: 'Enter the Twitch channel used for new sessions.', kind: 'error' });
                        field.value = original();
                        return;
                    }
                    field.value = value;
                } else {
                    value = field.value.trim();
                }
                const saved = await saveConfigPatch(pathPatch(path, value), { control: field, saved: 'settings-saved' });
                if (saved) field.dataset.previous = value;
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
            const saveValues = async (values, control, structural = false) => {
                const check = validate(values);
                if (!check.ok) {
                    shake(control);
                    errorToast(invalidTitle, path === 'proxies' && /Authenticated proxy/.test(check.message) ? `${check.message}` : `${invalidText}`, null);
                    return false;
                }
                const saved = await saveConfigPatch(pathPatch(path, values), { control, saved: 'settings-saved' });
                if (saved) {
                    const current = configValue(path) || [];
                    if (structural) {
                        renderSettings();
                        showSaved('settings-saved');
                    } else {
                        // Reflect server-normalized values without rebuilding the editor.
                        const inputs = $$('input[data-list-path]', listRoot);
                        inputs.forEach((input, index) => { if (current[index] !== undefined) input.value = current[index]; input.dataset.previous = input.value; });
                    }
                }
                return saved;
            };

            listRoot.addEventListener('click', async (event) => {
                const addBtn = event.target.closest('[data-list-add]');
                if (addBtn) {
                    const empty = $('[data-list-empty]', listRoot);
                    if (empty) empty.remove();
                    const count = $$('input[data-list-path]', listRoot).length;
                    const row = document.createElement('div');
                    row.className = 'proxy-row';
                    row.innerHTML = `
                        <input class="field prices" type="text" data-list-path="${esc(path)}" data-list-index="${count}" value="" placeholder="${esc(path === 'proxies' ? 'e.g. socks5://203.0.113.10:1080' : 'e.g. https://www.croxyproxy.com/')}" autocomplete="off" spellcheck="false">
                        <button class="icon-btn soft danger" type="button" data-list-remove aria-label="Remove entry" data-tip="Remove entry">
                            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16M9 7V5h6v2M7 7l1 12h8l1-12"></path></svg>
                        </button>`;
                    const addRow = $('.add-row-btn', listRoot);
                    listRoot.insertBefore(row, addRow);
                    bindListRow(row, path, listRoot, validate, saveValues, invalidTitle, invalidText, true);
                    row.querySelector('input').focus();
                    return;
                }
                const removeBtn = event.target.closest('[data-list-remove]');
                if (removeBtn) {
                    const row = removeBtn.closest('.proxy-row');
                    const input = $('input', row);
                    const hadValue = input.value.trim() !== '';
                    row.remove();
                    if (!$$('input[data-list-path]', listRoot).length) {
                        const p = document.createElement('p');
                        p.className = 'pane-note';
                        p.setAttribute('data-list-empty', '');
                        p.textContent = 'None added yet.';
                        listRoot.insertBefore(p, $('.add-row-btn', listRoot));
                    }
                    if (hadValue) await saveValues(collect(), removeBtn, true);
                    else {
                        const current = configValue(path) || [];
                        if (!$$('input[data-list-path]', listRoot).length && current.length === 0) return;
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
        const commit = async () => {
            if (!isNew && input.value === input.dataset.previous) return;
            const values = $$('input[data-list-path]', listRoot).map((item) => item.value.trim());
            // Remove completely empty rows before saving.
            const nonEmpty = values.filter(Boolean);
            const check = validate(nonEmpty);
            if (!check.ok) {
                shake(input);
                const auth = /Authenticated proxy/.test(check.message);
                errorToast(invalidTitle, auth ? check.message : `${invalidText}`, null);
                input.value = input.dataset.previous;
                return;
            }
            const saved = await saveConfigPatch(pathPatch(path, nonEmpty), { control: input, saved: 'settings-saved' });
            if (saved) renderSettings();
            else input.value = input.dataset.previous;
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
        syncSessionsFromSnapshot(snapshot.sessions || []);
        renderOnboarding();
        if (!onboardingActive()) {
            renderViewer();
            renderSessions();
            renderDetail(forceDetail);
            updateLimitsUI();
            renderActivity();
        }
        if (state.view === 'settings') {
            const active = document.activeElement;
            const editing = active && $('#settings-content')?.contains(active) && ['INPUT', 'TEXTAREA'].includes(active.tagName);
            if (first || forceSettings || !editing) renderSettings();
            else state.settingsStale = true;
        }
        if (!$('#add-dialog-backdrop').hidden) updateAddNote();
    }

    function connectStream() {
        if (state.sse) state.sse.close();
        const es = new EventSource('/api/events');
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
                updateLimitsUI();
            } catch {}
        });
        es.addEventListener('session:update', (event) => {
            try {
                const session = JSON.parse(event.data);
                updateSnapshotSession(session);
                renderSessions();
                renderDetail();
                updateLimitsUI();
            } catch {}
        });
        es.addEventListener('session:remove', (event) => {
            try {
                const payload = JSON.parse(event.data);
                removeSnapshotSession(payload.id);
                renderSessions();
                renderDetail(true);
                updateLimitsUI();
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
                    updateLimitsUI();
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
                    renderViewer();
                }
            } catch {}
        });
        es.addEventListener('config', (event) => {
            try {
                const config = JSON.parse(event.data);
                if (state.snapshot) {
                    state.snapshot.config = config;
                    updateLimitsUI();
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
                if (!$('#add-dialog-backdrop').hidden) { event.preventDefault(); closeAddDialog(); return; }
                if (!$('#help-dialog-backdrop').hidden) { event.preventDefault(); closeHelpDialog(); return; }
            }
            // Keep keyboard focus inside whichever dialog is open.
            if (event.key === 'Tab') {
                const backdrop = !$('#add-dialog-backdrop').hidden ? $('#add-dialog-backdrop')
                    : !$('#help-dialog-backdrop').hidden ? $('#help-dialog-backdrop') : null;
                if (!backdrop) return;
                const focusable = $$('button, input, [href], [tabindex]:not([tabindex="-1"])', backdrop)
                    .filter((el) => !el.disabled && el.offsetParent !== null);
                if (!focusable.length) return;
                const first = focusable[0];
                const last = focusable[focusable.length - 1];
                if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
                else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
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
            updateHighlight();
            hideTooltip();
        });

        // Onboarding count input touches the value so we don't keep overwriting edits.
        $('#onboarding-count').addEventListener('input', (event) => { event.target.dataset.touched = '1'; });
    }

    /* Tick */

    function tick() {
        if (!state.snapshot) return;
        if (!onboardingActive()) {
            $('#viewer-source').textContent = viewerSourceText();
            for (const el of $$('[data-age-value]')) {
                const iso = el.dataset.ageValue;
                if (iso) el.textContent = formatAge(iso);
            }
        }
    }

    async function init() {
        document.body.dataset.view = state.view;
        applyTheme(document.documentElement.dataset.themePref || 'system');
        bindGlobalEvents();
        bindSessionListEvents();
        bindDetailEvents();
        bindLimitsEvents();
        bindAddDialog();
        bindHelpDialog();
        bindOnboarding();
        bindSettingsTopicNav();
        await pollStatus();
        if (!state.snapshot) {
            errorToast('The local status server didn’t answer', 'Keep this terminal window open, then try again.');
            return;
        }
        connectStream();
        state.pollTimer = setInterval(pollStatus, 15000);
        state.tickTimer = setInterval(tick, 1000);
        requestAnimationFrame(updateTabThumb);
    }

    init();
})();
