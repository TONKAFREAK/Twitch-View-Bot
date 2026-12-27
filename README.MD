## ⭐ No Proxy Needed! Please consider giving this project a star if you find it helpful. It's free and open source, and you can leave a star by clicking on the top right corner. ⭐
---
* This software uses Selenium to submit a Twitch channel URL through proxy websites and keep Twitch live playback running in each browser session. Live testing against Twitch's own PubSub viewer count confirmed that playing sessions raise the reported count; paused or uninitialized tabs do not count.

* Each session streams live status updates to the modern terminal UI (TUI), a local JSON/SSE status server, and the plain console. Every session can be added, removed, reloaded, re-proxied, muted, set to audio-only, or quality-controlled mid-run.

> ***⚠️ Important: Many browser tabs can use substantial RAM and CPU. Use the TUI settings / `config.json` to cap app RAM (e.g. 8192 MB), sessions, and per-renderer heap, and enable built-in resource trimming.***

## 📥 USAGE
---
* Node.js must be installed.


**WINDOWS**
```cmd
git clone https://github.com/TONKAFREAK/Twitch-View-Bot tonkaviewbot

cd tonkaviewbot

run.bat
```
**LINUX**
```cmd
git clone https://github.com/TONKAFREAK/Twitch-View-Bot tonkaviewbot

cd tonkaviewbot

npm i

node src/index.js
```
The first interactive launch opens the TUI and asks for the channel name and
starting session count, then saves them to `config.json`. Use `--no-tui` for the
classic plain prompts, or pass `--channel <name> --sessions <n>` directly.
Launch with `-gui` (or `--gui`) to open the desktop GUI instead of the terminal UI:

```cmd
node src/index.js -gui
node src/index.js -gui --channel aib_poker_models --sessions 3
```
### How viewer playback works now

Twitch changed live playback and request integrity during 2025–2026:

* Playback moved to Amazon IVS-style endpoints:
  `usher.ttvnw.net/api/v2/channel/hls/<channel>.m3u8` returns the master
  playlist, `*.playlist.ttvnw.net/v1/playlist/<token>` returns media playlists,
  and segments are served from `*.hls.live-video.net` or
  `*.cloudfront.hls.ttvnw.net`. Player telemetry/configuration uses
  `player.stats.live-video.net`, `global.poe.live-video.net`, and
  `prod.ivs-device-config.live-video.net`.
* GraphQL (`gql.twitch.tv/gql`) and the integrity endpoint require Twitch's
  Kasada-backed `Client-Integrity` flow (`gql.twitch.tv/integrity` plus
  `k.twitchcdn.net` scripts).
* Free web-proxy sites rewrite Twitch requests to their own domain and add a
  base64 `__cpo=<origin>` hint. They can serve the HTML page and basic GraphQL,
  but they abort the new media-host playlist/segment requests, so the player
  buffers a few seconds and stalls. A stalled player stops fetching segments, so
  the session is not sustained like a real viewer.

This script still opens a new tab per viewer, loads a rotating proxy site, and
submits the Twitch channel URL through the proxy form. In live testing, free
web proxies still aborted the new IVS media host requests (or stalled after a
few seconds), which stops playback and therefore stops viewer counting. After
the proxy submission succeeds, the tab opens the channel's real Twitch page
directly so the playback token, IVS playlists/segments, integrity checks, and
Spade telemetry all run on real Twitch endpoints, exactly like a viewer
navigating to the channel. Set `PROXY_PLAYBACK=1` to keep playback inside the
proxy page instead and rely only on the Chrome DevTools stream bridge
(`src/streamBridge.js`), which restores proxied Twitch media/Kasada/static
requests to their real origins.

Chrome is launched with autoplay enabled like a normal viewer, so sessions do
not block media or require a manual click. Mature/content-classified channels
can show a **Start Watching** gate or content notice; the script accepts these
with a trusted WebDriver click. If Twitch's player is still paused, it falls
back to clicking its visible **Play** control (or the video surface) with a
trusted WebDriver click and re-checks playback. There is no direct `video.play()`
fallback. A first-load stall is reloaded once while opening, and a session that
stays stalled across two monitoring passes reloads its playback page to restart.

**Auto-restore for failing sessions:** any session marked `failed` (closed or
crashed tab, renderer timeout, failed initial open, dead web proxy site) is
restored automatically on monitoring passes. It first reloads the existing tab
on the playback URL and re-verifies; if the tab is gone or reloading fails, it
closes the old tab and opens a fresh one, rotating to the next web proxy site
while preserving the session ID, quality, mute, and audio-only settings. Failed
restore attempts back off from 20s up to 5 minutes and reset to zero as soon as
playback recovers; the TUI shows `◌ RESTORING` while an attempt is running.

### Live viewer count verification

While running, the program subscribes to Twitch's public PubSub topic
`video-playback-by-id.<channel id>` and prints `Twitch viewer count: N` about
every 30 seconds. This is the same active-viewer count Twitch reports for the
channel. Live testing confirmed that three playing headless Selenium sessions
moved Twitch's reported viewer count from 1 to 4, while a loaded tab whose
player never started playback did not count. Twitch counted multiple playing
tabs from the same machine/IP, so the reported count follows the number of
sessions that are actually playing, not the number of proxy IPs.

### Desktop GUI (`-gui`)

`node src/index.js -gui` (also `--gui` or `-g`) starts the local control server
and opens the app in a standalone Chrome/Edge app window using an isolated
profile (falls back to the default browser if neither is installed). Closing
that window stops the app and its viewer sessions; Ctrl+C in the terminal also
stops it. The GUI follows the Gryphold design book from `D:\optoins\DESIGN.md`:

* **Surfaces:** thin-lined panes touching in one frame (`rounded-lg`,
  `--line` hairlines), 360 px side column, full-width dashboard that fills the
  window on desktop.
* **Tokens only:** light and dark themes are separate designs from
  `src/gui/tokens.css`, with a light / dark / match-device switch applied before
  the first paint. Components never hard-code hex colors.
* **Type:** Newsreader serif for big headings and the viewer sum, Inter for text,
  IBM Plex Mono with tabular figures for numbers.
* **Calm color:** nearly everything is gray. Green means playing/on/saved, rose
  means failed/remove, amber means unverified/blocked, and every state also has a
  word (never color alone).
* **One main thing:** the live Twitch viewer count and channel are first and
  biggest; the sessions pane and selected-session controls follow.
* **Motion:** 150 ms hover/press, 220 ms dialogs from 0.94, 280 ms toasts,
  260 ms row highlight, 500 ms rolling viewer digits, leaves faster than it
  arrives, and `prefers-reduced-motion` removes all motion.
* **Feedback:** errors and validation are always toasts (bottom right, stacked,
  persistent errors, repeat counters, pause on hover/focus); fields save on
  Enter or blur and Escape reverts; Remove becomes an in-place Confirm remove
  for 8 seconds; buttons show a spinner and a saved check; controls shake and
  explain in a toast when a value is invalid.
* **Tooltips:** one custom tooltip system for every icon through `data-tip`
  after 300 ms, never `title` attributes; a focus ring in rose/sand/green appears
  for keyboard focus; dialogs trap focus and close on Escape.

The dashboard offers live viewer count and sessions, add sessions, an inline
selected-session pane (quality pills, mute switch, audio-only switch, per-session
proxy field that reopens the session on that proxy, reload, confirm remove, and
facts), limits (memory slider, maximum sessions, live resource estimate), and
recent activity. Settings has five topics: Playback, Limits, Proxies,
Optimizations, and Status and checks. A first-run page asks for the channel and
starting session count one question at a time.

### Terminal UI (TUI)

Running `node src/index.js` in an interactive terminal (or `run.bat`) opens a
modern full-screen TUI. Non-interactive shells and scripts automatically fall
back to plain output; use `--no-tui` to force plain mode.

* **Header:** channel, live Twitch viewer count from PubSub, and the local
  status-stream URL.
* **Resources & Limits:** estimated app RAM against your configured limit,
  session count vs max sessions, system free/total RAM, CPU usage, and Node RSS.
* **Sessions table:** live status badge (`PLAYING`, `UNVERIFIED`, `BLOCKED`,
  `FAILED`, `OPENING`), selected quality, audio state, uptime, video time /
  resolution, decoded frame count, proxy / web-proxy site, and current state
  reason.
* **Activity panel:** recent status changes, warnings, viewer count updates, and
  control actions.
* **Settings screen:** edit every configuration option live and persist it to
  `config.json`.

Dashboard keys:

| Key | Action |
| --- | --- |
| `↑` / `↓` (or `k` / `j`) | Select a session |
| `a` | Add one or more sessions mid-run |
| `d` | Remove the selected session (closes its tab) |
| `r` | Reload the selected session and re-verify playback |
| `q` | Change the selected session's quality (`auto`, `160p`, `360p`, `480p`, `720p`, `1080p`, `source`) |
| `m` | Toggle muted state for the selected session |
| `o` | Toggle audio-only mode for the selected session |
| `p` | Move the selected session to a custom proxy or back to direct mid-run |
| `s` | Open settings |
| `x` | Remove all sessions |
| `h` / `?` | Help |
| `Q` / `Ctrl+C` | Quit and close all browsers |

Session qualities are selected through Twitch's real player menu and verified
after switching. If a stream does not offer the requested quality, or playback
stops advancing, the session automatically falls back to `Auto` so viewer
counting is never interrupted. **Audio-only** is implemented as lowest available
video quality (`160p`, falling back to Auto if unavailable) plus muted audio; the
video element keeps decoding/advancing because Twitch only counts sessions with
active playback. True no-video audio-only playback is intentionally not used
because it would stop the session from counting.

### Session status streaming

Every session state change is emitted in real time to the TUI and to an optional
local status server (enabled by default on an OS-assigned localhost port; shown
in the TUI header or plain log as `Status stream: http://127.0.0.1:<port>/...`):

* `GET /status` — JSON snapshot of channel, viewer count, every session's
  status/reason/quality/muted/audioOnly/proxy/video state/frame count, resource
  usage, and recent logs.
* `GET /events` — Server-Sent Events stream (`session:add`, `session:update`,
  `session:remove`, `viewer:count`, `resources`, `summary`, `log`, `config`,
  plus an initial `snapshot` event). A heartbeat is sent every 15 seconds.

Configure via `statusServer.enabled` and `statusServer.port` (0 = automatic
port) or in the TUI settings screen.

### Custom proxies & proxy injection

Two proxy layers are configurable:

* **Web proxy sites (`webProxySites`)**: the rotating sites used for the channel
  URL submission step. Add/replace sites in config or TUI settings.
* **Custom forward proxies (`proxies`)**: real HTTP/HTTPS/SOCKS4/SOCKS5 proxies
  injected into Chrome with `--proxy-server` (plus `--proxy-bypass-list=<-loopback>`).
  Example: `"proxies": ["http://203.0.113.10:8080", "socks5://203.0.113.11:1080"]`.
  They can also be passed with repeatable `--proxy <url>` CLI flags.

Custom proxies are assigned round-robin to new sessions. Each distinct proxy
gets its own Chrome instance/profile (RAM estimate includes one Chrome per
proxy); sessions for the same proxy reuse its tabs. When the last session on a
proxy is removed or moved away, that proxy's Chrome instance is closed to free
memory. Moving a live session to another proxy reopens it in the matching
browser. Chrome CLI cannot answer proxy authentication prompts, so proxies must
be IP-whitelisted/unauthenticated; entries containing credentials are rejected
with a clear message.

### Configuration, limits & RAM optimizations

Settings live in `config.json` in the working directory (created automatically;
override with `--config <path>`), and all fields are editable in the TUI
settings screen.

Key sections:

* `channel`, `sessions` — channel and startup session count.
* `quality`, `muted`, `audioOnly` — defaults applied to new sessions.
* `proxies`, `webProxySites` — custom forward proxies and web proxy sites.
* `limits`:
  * `memoryLimitMB` — application RAM cap, e.g. set `8192` for 8 GB. New
    sessions are blocked when `estimatedAppMB` (Node RSS + configured Chrome
    estimate + per-session estimate) would exceed this cap.
  * `maxSessions` — hard session count cap (0 = unlimited).
  * `sessionMemoryMB`, `browserMemoryMB` — RAM estimates used for admission
    control and the resource bar.
  * `perSessionHeapMB` — passed to Chrome as `--js-flags=--max-old-space-size=...`
    to cap each renderer's V8 heap.
  * `enforceMode` — `reject` (default: block new sessions when over limit) or
    `stop-oldest` (automatically remove the oldest session when over limit).
* `optimizations`:
  * `blockImages` (default on) and `blockFonts` (default on) — block image/font
    requests in Chrome via `Network.setBlockedURLs`, reducing RAM and bandwidth.
    Video segments (`.mp4`/`.ts`/`.m3u8`), player scripts, and Twitch API calls
    are never blocked.
  * `disableChat` — optionally block `irc-ws.chat.twitch.tv` websocket traffic
    (chat is not needed for counting).
* `monitorIntervalMs` — playback recheck interval (default 30 s).
* `statusServer.enabled`, `statusServer.port` — local JSON/SSE status stream.

Additional runtime optimizations: one shared Chrome browser with tabs is used
when no custom proxies are configured; dead proxy sites are removed; empty
proxy browser instances are closed immediately; logs are bounded in memory;
blocked resource rules and heap limits keep per-tab memory lower. Use `--gpu`
if you have a GPU and prefer hardware compositing.

CLI flags: `-gui` / `--gui`, `--channel <name>`, `--sessions <n>`, `--quality <q>`,
`--proxy <url>` (repeatable), `--gpu`, `--config <path>`, `--no-tui`, `--help`.

### Login-gated streams (Blocked / Twitch Error #1000)

Some channels only allow logged-in viewers (subscriber-only streams or another
login restriction). For guests Twitch returns an IVS master playlist with no
playable variants (`AUTHORIZATION_REASONS: AUTHZ_NOT_LOGGED_IN`) and the player
shows “The video download was cancelled. Please try again. (Error #1000) Click
Here to Reload Player”. Reloading or clicking Play cannot fix an authorization
error. The app reports this as:

`Blocked — Twitch requires login for this stream (player Error #1000)`

and stops reloading those tabs on every check.

If you have a Twitch account that is allowed to watch the channel (a subscriber
for subscriber-only broadcasts), you can let the app use your Twitch login
cookies. They are read from environment variables only and are never written to
`config.json`, logs, status snapshots, or the GUI:

```powershell
# raw auth-token cookie value, or a full "auth-token=..." cookie header
$env:TWITCH_AUTH_TOKEN = '<paste auth-token cookie value>'
node src/index.js -gui

# or a file containing only the token
$env:TWITCH_AUTH_TOKEN_FILE = 'C:\Users\you\twitch-token.txt'
node src/index.js -gui

# or a full cookie export (Netscape cookies.txt or JSON array) from a browser
$env:TWITCH_COOKIE_FILE = 'C:\Users\you\twitch-cookies.txt'
node src/index.js -gui
```

To get the `auth-token` value, open twitch.tv while logged in, then DevTools →
Application → Cookies → `https://www.twitch.tv` → copy `auth-token`. Cookies are
injected into each Chrome instance when it starts. The account must be allowed
to watch the stream; for subscriber-only broadcasts that means an active
subscription. Multiple sessions share that one Twitch login, so Twitch may count
that account differently than separate guests.

### Reading the session results

Submitting a URL is only an attempt. The console (or TUI) reports each browser session as:

* **Playing:** a visible player associated with the requested channel advanced
  across multiple observations over at least two seconds, with presented frames
  advancing when the browser exposes that information.
* **Unverified:** the player could not be identified or inspected, is paused or
  stalled, or is displaying a recognized advertisement.
* **Blocked:** a recognized access challenge, offline notice, player gate, or
  login-required player error (Error #1000) is visible.
* **Failed:** navigation, form submission, tab access, or video playback failed.

The checker looks inside visible frames and uses the channel/player URL or
canonical page metadata to identify the requested channel. A proxy that hides
this evidence remains unverified. Page markup and ad indicators can change, so
these are conservative browser observations, not a guarantee that Twitch counted
a viewer. Twitch's
[Get Streams API](https://dev.twitch.tv/docs/api/reference/#get-streams) exposes
an aggregate viewer count; it cannot attribute a count increase to one of these
browser sessions.

Totals reflect observed outcomes, including failures. After setup, the program
pauses for 30 seconds between monitoring passes and reports status changes.
Each pass takes additional time to inspect all submitted sessions. Identical
proxy URLs do not prove duplicate viewers and no longer cause tabs to be replaced.
Press Ctrl+C to close the browser.

Run regression tests with `npm test`. The optional browser checks use only local
fixture pages and require working Chrome setup:

```bash
node --test test/browser/playback.test.js test/browser/streamBridge.test.js test/browser/proxy.test.js
```

### Chrome exits immediately on Ubuntu

If startup fails with `SessionNotCreatedError`, check `chromedriver.log` in the
project directory. If it contains `No usable sandbox!`, Ubuntu's AppArmor user
namespace restrictions may be preventing Selenium's downloaded Chrome from
starting. Chrome and ChromeDriver can have matching versions and still hit this
error.

For full driver diagnostics, run `CHROMEDRIVER_VERBOSE=1 node src/index.js`.

For the default Selenium cache on Ubuntu 24.04+, run this once as your normal
user from the project directory (it requests your sudo password):

```bash
bash scripts/allow-selenium-chrome.sh
node src/index.js
```

The script validates and installs an AppArmor profile for only
`$HOME/.cache/selenium/chrome/linux64/*/chrome`. It allows Chrome to create its
sandbox, including after Selenium updates Chrome. Review the generated profile
without installing it with `bash scripts/allow-selenium-chrome.sh --print`.
The profile grants user namespace access to any executable at that path, so keep
that cache under your control. See the
[Chromium documentation](https://chromium.googlesource.com/chromium/src/+/main/docs/security/apparmor-userns-restrictions.md)
for background. Chrome's sandbox remains enabled.

## Support
---
> If have any questions feel free to join my [Discord](https://discord.gg/HVpmQWMs8F) server and ask!!

## Full disclaimer
---
This project was established to contribute to open-source collaboration and showcase the educational value of reverse engineering. Although its primary purpose is for learning and understanding, users must be aware that altering viewer metrics on platforms such as Twitch violates their Terms of Service and could lead to legal repercussions. We urge users to engage with this tool responsibly. Misuse is solely at your discretion and risk. Discussions promoting illegal activities will be promptly removed.

# TANK YOU FOR USING MY SOFTWARE! ❤

