# Tonka ViewBot

> [!WARNING]
> **Proxies are required to send more than 3 viewers.** This app only works for sending more than 3 viewers with proxies. Without proxies, the maximum it can send is **3 counted viewers** because Twitch limits counted viewers to about **3 per public IP**. All sessions without proxies share your direct IP. Add distinct HTTP/SOCKS proxies (roughly one per 3 sessions) on the **Add proxies** step at launch or in **Settings → Proxies**. HTTP/HTTPS proxies with username and password work in `host:port:user:pass`, `http://host:port:user:pass`, or `http://user:pass@host:port` format; authenticated SOCKS proxies are not supported.

A local dashboard for monitoring Twitch playback sessions. Select a square in the heatmap to see what its browser tab is doing, when it was last checked, and how much video it has decoded.

[Quick start](#quick-start) · [Desktop controls](#desktop-controls) · [Terminal shortcuts](#terminal-shortcuts) · [Troubleshooting](#troubleshooting) · [Discord](https://discord.gg/HVpmQWMs8F)

![Tonka ViewBot showing 56 sessions in a color-coded heatmap, recent activity, playback details for the selected session, and memory usage](docs/dashboard.png)

*Dashboard preview with sample data.*

> [!IMPORTANT]
> Twitch [prohibits fake engagement](https://help.twitch.tv/s/article/how-to-handle-view-follow-bots?language=en_US), including artificially inflating viewer counts. Use the app only for authorized testing. A **Playing** square means the browser observed video playback. Twitch reports one aggregate viewer count for the channel.

## Quick start

Install [Node.js](https://nodejs.org/) 22.12 or later with npm and [Git](https://git-scm.com/). Run these commands in a terminal on Windows or Linux.

```sh
git clone https://github.com/TONKAFREAK/Twitch-View-Bot.git
cd Twitch-View-Bot
npm install
npm ci --prefix src/gui/desktop
node src/index.js -gui
```

1. Enter a Twitch username or channel URL.
2. Choose the session count, then paste HTTP/SOCKS proxies on the **Add proxies** step. Distinct proxies are required to count more than **3 viewers** because Twitch limits counted viewers to about 3 per public IP; without proxies the app can send at most 3. Proxies are applied immediately when **Start sessions** launches the batch. Authenticated HTTP/HTTPS proxies can be pasted as `host:port:user:pass`, `http://host:port:user:pass`, or `http://user:pass@host:port`. Existing saved proxies are prefilled for editing.
3. Choose **0** sessions to explore the dashboard without starting playback.
4. Select **Memory** in the footer to review the estimated usage and set a limit.

The desktop package uses Electron. On first launch it downloads the runtime if needed. Drag the top bar to move the window. Minimize, maximize, and close sit beside **Settings**. If you skip the desktop package, the launcher falls back to a browser with its own title bar.

Close the desktop window, close the last browser tab showing the dashboard, or press **Ctrl+C** in the launching terminal to stop the app. Closing the last GUI page stops the local server and every Chrome session; if a shutdown hangs, the app force-exits after 15 seconds.

| Interface | Launch command |
| --- | --- |
| Desktop | `node src/index.js -gui` |
| Interactive terminal | `node src/index.js` or `run.bat` on Windows |
| Plain console | `node src/index.js --no-tui` |
| All command-line options | `node src/index.js --help` |

### Choose a streamer

Every launch asks for a streamer, a session count, and proxies, in the desktop window, interactive terminal, and plain console. Enter a username or Twitch channel link, or select a recent streamer. The second step suggests that streamer's last count, including zero. You can choose another recent count or type a new one before confirming. Confirming the count opens the **Add proxies** step: paste HTTP/SOCKS proxies and confirm to save them and launch the new sessions through those proxies immediately. On desktop enter one proxy per line or comma-separate them; terminals accept comma- or space-separated lists and combine pasted multi-line lists. Existing saved proxies are shown and prefilled for editing. Proxies can be IP-whitelisted or authenticated HTTP/HTTPS entries in `host:port:user:pass`, `http://host:port:user:pass`, or `http://user:pass@host:port` format.

| Interface | Select a recent choice | Change streamer |
| --- | --- | --- |
| Desktop | Click a streamer or count | Select **Change streamer** |
| Interactive terminal | Use **↑** or **↓**, then **Enter** | Press **Esc** at the count prompt |
| Plain console | Type a shortcut like `#1`, then press **Enter** | Type `back` at the count prompt |

In either terminal, press **Enter** at the count prompt to accept the suggested count. A bare number like `6` means six sessions. A shortcut like `#6` selects the sixth entry. After the count, the proxy prompt appears: paste a list and press **Enter** to start immediately, leave it empty and press **Enter** to keep saved proxies or use a direct connection, type `none` (or `direct`) to clear saved proxies and use direct, or type `back` (or press **Esc** in the TUI) to return to the count.

The desktop and terminal interfaces share the last 24 distinct streamer and count pairs. To clear this history, close the app and remove `recent-streamers.json` from the `Tonka ViewBot` folder in your system's application data directory (`%APPDATA%` on Windows). The channel in your current configuration can still appear as a suggestion. Proxy lists are saved in `config.json`, not in launch history. Browser-only history is separate and depends on the browser profile and local address.

## Desktop controls

Each heatmap square represents one session. Select a square or use the arrow keys to move between sessions. **Home** and **End** jump to the first and last sessions.

| Control | What it does |
| --- | --- |
| **+** at the end of the heatmap | Adds one session for the current channel. |
| **Session details** | Shows playback time, last check, resolution, decoded frames, and connection details. |
| **Reload** and **Remove** | Reloads the selected tab or asks you to confirm removal. |
| **Activity** | Shows the latest events first, with separate time, status, and message columns. |
| **Updated … ago** | Checks for a newer viewer count. The timestamp reflects the latest sample received by the app. |
| **Memory** | Opens **Settings → Limits**. Hover or focus the meter for the browser count and available system memory. |
| **Check for updates** | Select the refresh icon to the right of **Star** to compare the installed dashboard files with the latest published UI on GitHub. Local edits can also produce a difference. |

The footer shows **estimated app memory / configured limit**. Actual memory use varies by browser and stream. Watch the estimate before opening more tabs.

### Reading the heatmap

| Status | Meaning |
| --- | --- |
| Playing | The video advanced between checks. |
| Opening | The browser is loading the session. |
| Unverified | The app could not confirm continuous playback. |
| Blocked | The stream is offline, needs user interaction, or requires access. |
| Failed | The tab or playback check encountered an error. The session pane shows the reason. |

### Settings

- **Playback** sets the default quality, mute state, and GPU preference. A session can fall back to Auto when a quality is unavailable or does not keep playback active. Muting and audio-only still decode video and do not stop Twitch from counting the session.
- **Limits** sets the memory budget, estimates per browser and session, parallel Chrome launches, and what happens when the estimate exceeds the budget. Every session runs in its own Chrome.
- **Proxies** separates browser connection settings from web proxy sites. Use **Add entry** at the top of either list. Twitch counts roughly **three viewers per public IP per channel** (the exact count varies), so sessions without custom proxies share your direct IP; add one distinct HTTP/SOCKS proxy for every three sessions you want counted. Web proxy sites only submit the channel URL and do not change the playback IP. IP-whitelisted proxies are used directly. Authenticated HTTP/HTTPS proxies (`host:port:user:pass`, `http://host:port:user:pass`, or `http://user:pass@host:port`) get a local loopback relay per Chrome that adds the proxy authentication, because Chrome's command line cannot set proxy credentials. Authenticated SOCKS proxies are not supported. Proxy credentials are stored in `config.json` in plain text.
- **Optimizations** controls image, web font, chat, and ad/tracker blocking. Blocking targets images, fonts, chat, and ad hosts only; Twitch GraphQL, Usher, Spade, player stats, and video segments are never blocked so viewer counting stays intact.
- **Status and checks** shows the check interval and local status URLs.

Changes show a **Saved** toast after confirmation. Press **Enter** or leave a text field to save it. **Escape** reverts an edit.

### Tested web proxy sites catalog

`data/webProxySites.json` is the repository list of website proxy sites that were tested working for the channel submission step (22 sites, checked 2026-12-27). The shipped config still rotates through only the original six sites; the rest are opt-in. Add any URL from the catalog in **Settings → Proxies → Web proxy sites** (or in `webProxySites` in `config.json`). Sessions automatically use that site's input/submit selectors from the catalog; known slow result pages submit through an isolated hidden target, sites that open a result tab (My-Proxy, VPNBook) have the result tab adopted and the old tab closed, and unknown custom sites use generic form detection.

<details>
<summary>All 22 tested working web proxy sites</summary>

| Site | URL | Family |
| --- | --- | --- |
| Proxyium | `https://www.proxyium.com/` | Proxyium |
| CroxyProxy | `https://www.croxyproxy.com/` | Reflect4 |
| CroxyProxy.net | `https://www.croxyproxy.net/` | Reflect4 |
| Croxy.org | `https://www.croxy.org/` | Reflect4 |
| Croxy.network | `https://www.croxy.network/` | Reflect4 |
| BlockAway | `https://www.blockaway.net/` | Reflect4 |
| hide.me Web Proxy | `https://hide.me/en/proxy` | hide.me |
| 4everproxy | `https://www.4everproxy.com/` | ForeverProxy |
| HideIP | `https://www.hideip.co/` | ForeverProxy |
| SSLSecureProxy | `https://www.sslsecureproxy.com/` | ForeverProxy |
| Stop Block | `https://www.stop-block.com/` | ForeverProxy |
| Proxy.al | `https://www.proxy.al/` | ForeverProxy |
| BlewPass | `https://www.blewpass.com/` | ForeverProxy |
| FreeVideoProxy | `https://www.freevideoproxy.com/` | ForeverProxy |
| WebProxyFree | `https://www.webproxyfree.net/` | WebProxyFree |
| UnblockVideos | `https://www.unblockvideos.com/` | UnblockVideos |
| ProxySite.one | `https://www.proxysite.one/` | Didsoft |
| My-Proxy | `https://www.my-proxy.com/` | Didsoft (opens a result tab) |
| Unblock Proxy | `https://unblockproxy.win/` | Didsoft |
| Unblock Websites | `https://unblock-websites.com/` | Didsoft |
| ProxyWeb | `https://www.proxyweb.net/` | ProxyWeb (home page can take ~15-20 s) |
| VPNBook Web Proxy | `https://www.vpnbook.com/webproxy` | VPNBook (opens a result tab) |

Dead domains, Cloudflare-challenged pages, sites that only redirect directly, and sites whose proxy backend returned errors for Twitch were excluded. Free proxy sites change often; retest before relying on one.

To opt into every tested site in `config.json`:

```sh
node -e "const fs=require('node:fs');const c=require('./data/webProxySites.json');const p='./config.json';const cfg=fs.existsSync(p)?JSON.parse(fs.readFileSync(p,'utf8')):{};cfg.webProxySites=c.sites.map(s=>s.url);fs.writeFileSync(p,JSON.stringify(cfg,null,2)+'\n')"
```

</details>

## Terminal shortcuts

| Keys | Action |
| --- | --- |
| `↑` / `↓` or `k` / `j` | Select a session |
| `a` / `d` / `r` | Add, remove, or reload |
| `q` / `m` / `o` | Change quality, toggle mute, or toggle audio-only mode |
| `p` / `s` | Edit the session proxy or open settings |
| `x` | Remove all sessions |
| `h` or `?` | Show help |
| `Q` or `Ctrl+C` | Quit |

<details>
<summary>Configuration and local status endpoints</summary>

The app stores settings in `config.json` in the working directory. Use `--config <path>` to select another file.

| Setting | Purpose |
| --- | --- |
| `channel`, `sessions` | Channel and starting session count |
| `quality`, `muted`, `audioOnly`, `useGPU` | Playback defaults |
| `limits.memoryLimitMB` | Estimated app memory budget in MB |
| `limits.sessionMemoryMB`, `limits.browserMemoryMB` | Inputs to the memory estimate |
| `limits.perSessionHeapMB` | Renderer JavaScript heap cap |
| `limits.openConcurrency` | Session Chrome launches opened at once (1–8, default 1 = sequential) |
| `limits.enforceMode` | Reject a new session or close the oldest one |
| `proxies`, `webProxySites` | Browser connections (including authenticated HTTP/HTTPS proxies) and web proxy sites |
| `optimizations` | Image, font, chat, and ad/tracker blocking preferences |
| `monitorIntervalMs` | Time between checks in milliseconds |
| `statusServer.enabled`, `statusServer.port` | Local status service and port. Port `0` selects an available port. |

Use the address shown under **Status and checks** or in the terminal. `GET /status` returns a JSON snapshot. `GET /events` provides Server-Sent Events for session changes, viewer counts, resources, logs, and configuration updates.

Keep these endpoints local. Their responses can contain channel names, connection details, and activity logs.

</details>

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| A session stays **Blocked** | Check the reason in the session pane. If Twitch requires an account or subscription, confirm access on Twitch. |
| A session stays **Unverified** | Check whether playback is paused, loading, or showing an ad. |
| The app declines a new session | Select **Memory** and compare the estimate with the configured limit. Close unused sessions if needed. |
| Sessions are **Playing** but the viewer count stays near 3 | Twitch counts roughly **three viewers per public IP per channel**, and the exact limit varies. Sessions without custom proxies all share your direct IP, and web proxy sites only submit the URL. Add distinct HTTP/SOCKS proxies under **Settings → Proxies** (at least one per three sessions you want counted). `GET /status` reports `resources.egressIps` and `resources.viewerCapacity`, and the activity log warns when sessions exceed the per-IP estimate. |
| The viewer count takes a while to move | Twitch's PubSub viewer count can lag 60–120 seconds on small channels, and its GraphQL count can update even later. Keep playback running and wait for a newer sample. |
| Sessions using a custom proxy stall or stay Unverified | A custom proxy must carry all traffic, including video segments. Free public proxies are often slow, rate-limited, or dead; test the proxy on Twitch before assigning a batch. |
| An authenticated proxy is rejected | Only HTTP/HTTPS proxies with username and password are supported (`host:port:user:pass`, `http://host:port:user:pass`, `http://user:pass@host:port`, or `user:pass@host:port`). Authenticated SOCKS proxies are rejected; use IP-whitelisted SOCKS or an HTTP/HTTPS proxy instead. |
| Chrome exits on Ubuntu | Check `chromedriver.log` for `No usable sandbox!` and review [Chromium’s AppArmor guidance](https://chromium.googlesource.com/chromium/src/+/main/docs/security/apparmor-userns-restrictions.md). |
| The star count is missing | GitHub may be unavailable or rate-limiting requests. The repository link still works. |

## Community and privacy

[Join Discord](https://discord.gg/HVpmQWMs8F) for help or [report a bug](https://github.com/TONKAFREAK/Twitch-View-Bot/issues/new). Include your OS, Node.js version, and the exact error. Remove access tokens, cookies, and private addresses from screenshots or logs.

Select **Star** in the footer and confirm on [GitHub](https://github.com/TONKAFREAK/Twitch-View-Bot). The footer reads the public star count. Update checks run on demand and compare file identifiers locally. They never upload your files or install changes.

The desktop looks up public Twitch profile pictures through [DecAPI](https://docs.decapi.me/twitch) and falls back to [Unavatar](https://web.unavatar.io/twitch). The terminal prompts use DecAPI for inline pictures in [iTerm2](https://iterm2.com/documentation-images.html) and [WezTerm](https://wezterm.org/imgcat.html). Other terminals and unavailable pictures use initials. The history file stores names and counts only.

## Development

Run `npm test` for the regression suite. The optional browser checks use local fixtures and require Chrome.

```sh
node --test test/browser/playback.test.js test/browser/streamBridge.test.js test/browser/proxy.test.js
```

## License

Tonka ViewBot is available under the [PolyForm Noncommercial License 1.0.0](LICENSE). You can use, modify, and share the software for the purposes the license permits. Selling this version, bundling it with a paid product, or charging for access to a hosted version generally requires separate permission from the rights holders.

The license lists permitted personal and organizational uses. When sharing a copy, include the license or its URL and retain all required notices.

Earlier releases and material distributed under the [Apache License 2.0](LICENSES/Apache-2.0.txt) retain those permissions. Third-party code and assets keep their own licenses.

**Thank you for using Tonka ViewBot!** ❤️
