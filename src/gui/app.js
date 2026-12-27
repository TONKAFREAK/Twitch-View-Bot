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
        confirmRemove: null,
        onboardingStep: 1,
        onboardingChannel: '',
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
        if (!text || !target.isConnected || !target.getClientRects().length) return;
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
        if (view === 'settings') renderSettings();
        else {
            renderOnboarding();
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

    function viewerSourceText() {
        if (!state.snapshot) return '';
        const { viewerCount, viewerCountAt } = state.snapshot;
        if (viewerCount == null || !Number.isFinite(Number(viewerCount))) {
            return 'Waiting for the Twitch viewer count';
        }
        const age = viewerCountAt ? ` · Updated ${formatAge(viewerCountAt)}` : '';
        return `${Number(viewerCount) === 1 ? 'viewer' : 'viewers'} · Twitch PubSub${age}`;
    }

    function renderAvatar(channel) {
        const avatar = $('#channel-avatar');
        const login = channel.trim().replace(/^@/, '').toLowerCase();
        if (avatar.dataset.login === login) return;
        avatar.dataset.login = login;
        avatar.hidden = !login;
        avatar.textContent = login.charAt(0).toUpperCase();
        if (!/^[a-z0-9_]{1,25}$/.test(login)) return;

        // Keep the initial in place until the photo for this channel loads.
        const photo = new Image();
        photo.alt = '';
        photo.referrerPolicy = 'no-referrer';
        photo.crossOrigin = 'anonymous';
        photo.decoding = 'async';
        photo.onload = () => {
            if (avatar.dataset.login === login) avatar.replaceChildren(photo);
        };
        photo.src = `https://unavatar.io/twitch/${login}?fallback=false`;
    }

    function renderViewer() {
        const snap = state.snapshot;
        if (!snap) return;
        const channel = snap.channel || '';
        renderAvatar(channel);
        $('#channel-title').textContent = channel ? channel : 'No channel yet';
        renderRollingNumber(snap.viewerCount);
        $('#viewer-source').textContent = viewerSourceText();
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

    /* Header resource summary */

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
            // Zero removes the legacy count limit. Memory and its enforcement policy still apply.
            if ((patch.sessions != null || patch.limits) && Number(configValue('limits.maxSessions')) > 0) {
                patch = { ...patch, limits: { ...patch.limits, maxSessions: 0 } };
            }
            const result = await api('/api/config', { method: 'PATCH', body: patch });
            state.snapshot.config = result.config;
            state.lastConfigSaveAt = Date.now();
            if (state.view === 'settings') {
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

    /* Add one session to the current channel. */

    async function addSession() {
        const button = $('#open-add');
        if (!state.snapshot || button.hasAttribute('aria-busy')) return;
        const channel = state.snapshot.channel || state.snapshot.config.channel || selectedSession()?.channel;
        if (!channel) {
            errorToast('No channel selected', 'Choose a streamer at launch.');
            return;
        }
        hideTooltip();
        button.setAttribute('aria-busy', 'true');
        button.setAttribute('aria-disabled', 'true');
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
            button.removeAttribute('aria-busy');
            button.removeAttribute('aria-disabled');
        }
    }

    /* Onboarding */

    function onboardingActive() {
        return Boolean(state.snapshot && !state.snapshot.channel && state.sessions.size === 0);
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
        const channelForm = $('#onboarding-channel-form');
        const countForm = $('#onboarding-count-form');
        if (state.onboardingStep === 1) {
            channelForm.hidden = false;
            countForm.hidden = true;
        } else {
            channelForm.hidden = true;
            countForm.hidden = false;
            $('#onboarding-step-text').textContent = `twitch.tv/${state.onboardingChannel}`;
            const countInput = $('#onboarding-count');
            if (!countInput.dataset.touched) countInput.value = String(state.snapshot.config.sessions ?? 1);
        }
    }

    function bindOnboarding() {
        let validationToast;
        $('#onboarding-channel-form').addEventListener('submit', (event) => {
            event.preventDefault();
            const input = $('#onboarding-channel');
            const value = input.value.trim().replace(/^https?:\/\/(www\.)?twitch\.tv\//i, '').replace(/^\/+|\/+$/g, '');
            if (!value) {
                shake(input);
                validationToast = showToast({ title: 'Enter a streamer name', text: 'Use a Twitch username or link.', kind: 'error' });
                input.focus();
                return;
            }
            removeToast(validationToast);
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
            removeToast(validationToast);
            state.onboardingStep = 1;
            $('#onboarding-count').dataset.touched = '';
            renderOnboarding();
            requestAnimationFrame(() => $('#onboarding-channel').focus());
        });
        $('#onboarding-count-form').addEventListener('submit', async (event) => {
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
            const startBtn = $('#onboarding-start');
            if (startBtn.classList.contains('loading')) return;
            const label = $('.btn-label', startBtn);
            const previousLabel = label.textContent;
            startBtn.classList.add('loading');
            label.textContent = 'Starting';
            try {
                const channel = state.onboardingChannel;
                const config = await writeConfig({ channel, sessions: count });
                applySnapshot({ ...state.snapshot, channel: config.channel || channel, config });
                showToast({ title: 'Channel saved', text: count > 0 ? `Opening ${count} ${count === 1 ? 'session' : 'sessions'} now.` : 'Add sessions whenever you are ready.' });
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
        // A live snapshot can arrive mid-transition. Update existing toggles in place.
        if (state.renderedSettingsTopic === topic && (topic === 'playback' || topic === 'optimizations')) {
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
                settingRow('RAM estimate per Chrome', 'One shared Chrome is used without custom proxies; each custom proxy adds its own Chrome.', fieldHtml('limits.browserMemoryMB', { type: 'number', value: limits.browserMemoryMB, min: 32, step: 1 })),
                settingRow('Renderer JS heap cap', 'Passed to new Chrome instances as --js-flags max-old-space-size, capping each renderer’s V8 heap in MB.', fieldHtml('limits.perSessionHeapMB', { type: 'number', value: limits.perSessionHeapMB, min: 64, step: 16 })),
                settingRow('When the limit is passed', 'Stop oldest closes the oldest session, which lowers the counted viewers. Reject only blocks new sessions.', pillsHtml('limits.enforceMode', ['reject', 'stop-oldest'], limits.enforceMode, { reject: 'Reject new sessions', 'stop-oldest': 'Stop oldest' })),
            ].join(''));
        } else if (topic === 'proxies') {
            html = settingsShell('Proxies', '', [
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
        state.renderedSettingsConfig = JSON.stringify(config);
        state.renderedSettingsTopic = topic;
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
                sw.setAttribute('aria-checked', next ? 'true' : 'false');
                sw.setAttribute('aria-busy', 'true');
                sw.classList.add('pending');
                const saved = await saveConfigPatch(pathPatch(path, next), { control: sw });
                sw.removeAttribute('aria-busy');
                sw.classList.remove('pending');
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
            const ensureEmpty = () => {
                if (!$$('input[data-list-path]', listRoot).length) {
                    if (!$('[data-list-empty]', listRoot)) {
                        const p = document.createElement('p');
                        p.className = 'pane-note';
                        p.setAttribute('data-list-empty', '');
                        p.textContent = 'None added yet.';
                        listRoot.insertBefore(p, $('.add-row-btn', listRoot));
                    }
                } else {
                    const empty = $('[data-list-empty]', listRoot);
                    if (empty) empty.remove();
                }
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
                    if (removeBtn.hasAttribute('aria-busy')) return;
                    const row = removeBtn.closest('.proxy-row');
                    const input = $('input', row);
                    const hadValue = input.value.trim() !== '';
                    row.dataset.removing = 'true';
                    row.remove();
                    ensureEmpty();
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
                    renderViewer();
                }
            } catch {}
        });
        es.addEventListener('config', (event) => {
            try {
                const config = JSON.parse(event.data);
                if (state.snapshot) {
                    state.snapshot.config = config;
                    renderResources();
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
        bindGlobalEvents();
        bindHeatmapEvents();
        bindDetailEvents();
        $('#open-add').addEventListener('click', addSession);
        bindOnboarding();
        bindSettingsTopicNav();
        await pollStatus();
        if (!state.snapshot) {
            $('.startup').dataset.failed = '';
            $('.startup').setAttribute('aria-label', 'Sessions unavailable');
            errorToast('The local status server didn’t answer', 'Check the connection and try again.', () => location.reload());
            return;
        }
        document.body.classList.remove('starting');
        connectStream();
        state.pollTimer = setInterval(pollStatus, 15000);
        state.tickTimer = setInterval(tick, 1000);
        requestAnimationFrame(updateTabThumb);
    }

    init();
})();
