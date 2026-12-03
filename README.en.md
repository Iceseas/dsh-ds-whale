<div align="center">

<img src="assets/whale.png" width="220" alt="dsh-ds-whale" />

# 🐳 dsh-ds-whale

**A whale balance & usage widget for DeepSeek** · DSH Web UI plugin

[简体中文](README.md) · **English**

[![version](https://img.shields.io/badge/version-1.3.1-blue)](CHANGELOG.md)
[![license](https://img.shields.io/badge/license-MIT-green)](LICENSE)
[![platform](https://img.shields.io/badge/platform-DSH%20Web%20UI-purple)](https://github.com/Iceseas)

</div>

---

A little whale docked in the bottom-right corner: balance, today's official spend, per-turn cost and the peak/off-peak countdown — all narrated in character.

Install it into your DSH profile, reload once, and she shows up in the bottom-right corner. She greets you by nickname on startup; a left click refreshes the balance (6s cooldown by default); the right-click menu has balance details, today's weather and the settings page. Balance comes from the DSH credential `DEEPSEEK_API_KEY` (or your DSH DeepSeek sign-in), today's spend is pulled straight from the official usage API (the same numbers as `platform.deepseek.com/usage`), every turn's cost is narrated in a cute voice, and she switches between six hand-drawn expressions. Weather is fetched from Open-Meteo by the host process, with `wttr.in` as an automatic fallback; it uses your system proxy (`HTTPS_PROXY` / Windows proxy settings) when one is configured and falls back to a direct connection — **zero tokens**, never through a model. Everything is stored locally in `$DSH_HOME/.dsh-ds-whale.json`. The UI is available in **中文 / English**, auto-selected from your system locale.

> **1.0 stable**: APIs and settings are frozen. The headline addition is **swapping poses right in Settings** — upload jpg / png / webp / bmp and the browser removes the background, crops and scales it; no scripts, no file juggling.

## ✨ What it does

| | Feature | Details |
| --- | --- | --- |
| 💰 | **Balance** | Available balance (total / topped-up / granted), auto-refreshed every 60s by default. **Left click refreshes immediately** (6s cooldown by default, so mashing never hammers the API) — while refreshing you get a glow, a spinning progress ring and a "refreshing…" badge. Failures caused by the credential service not being ready right after host startup retry with backoff (4s→60s, up to 8 attempts) |
| 📊 | **Today's spend (official)** | Calls DeepSeek's usage endpoints `/api/v0/usage/by_api_key/{amount,cost}` directly, so money / requests / tokens match `platform.deepseek.com/usage` **exactly**. If the endpoint is unreachable it falls back to the balance-delta reading and labels that in the UI |
| 🗣️ | **Narrated turns** | After every turn she says, in character, how much that turn cost (5 tiers by amount), with model and input/output tokens in the sub-line. **Only closes on "got it~"** — never auto-dismisses |
| 🎭 | **Six expressions** | calm / pouting (on click) / blushing (while talking) / panicking (balance warning) / **waving hello (startup greeting)** / **chin on hand (weather)** |
| 🎨 | **Swap poses in Settings** | One row per expression: upload a jpg / png / webp / bmp and the browser removes white / light / solid-colour backgrounds (blue, green, pink, dark grey…; complex photo backgrounds are kept), crops the character to a square and exports 512 / 128 (plus 64 for the idle pose) into `$DSH_HOME/dsh-ds-whale-assets/` — no scripts and no file juggling for white-background JPGs. If one image is cut badly, turn off “Auto-remove background”; “Use default” restores the bundled art |
| 🖱️ | **Left click refresh · right-click menu** | Right click (no hit shake) opens: refresh now / balance details / top up / today's weather / open whale settings. "Top up" opens the official top-up page in one click (prefers the `topUpUrl` from DSH's account service, falls back to `platform.deepseek.com/top_up`) — no need to open a panel first. Menu items have proper hover highlight and transitions |
| 🌤️ | **Today's weather** | "Today's weather" in the right-click menu: **zero tokens**. Current temperature, today's range, rain probability, the next three hours, plus a line on whether to grab an umbrella or hydrate. First use lets you **type the city right in the bubble** (the input sits next to the whale; save and the weather shows up immediately, no trip to the settings page). City → lat/lon has three fallbacks (built-in city table → photon → Open-Meteo); the forecast races Open-Meteo against wttr.in and takes whichever answers first, and it distinguishes "city not found" from "network unreachable" |
| 🔊 | **Custom sounds** | Five independent scenes: **greeting** (when DSH opens) / **per-turn narration** / **click** / **balance & budget alert** / **peak switch**. Each row has its own on/off, preview, and upload (wav / mp3 / ogg / m4a / flac, ≤ 1 MB each). A successful upload swaps the sound instantly and previews it; "reset to default" goes back to the synthesized chime. Without an upload the five default chimes differ in pitch and rhythm (short click, rising greeting, two-note falling alert, three-note rise for peak switches), so you can tell events apart without looking. Rapid clicks on the same scene fade the previous playback out (about 10ms, no pop) and start the new one, so clicks never stack into a wall of sound — and it still never goes "sound once, silent after" |
| 👋 | **Startup greeting** | Every time DSH opens she greets you by your nickname in the same cute voice (six tiers by time of day), with the waving pose and a chime |
| 💬 | **Persistent bubble** | A small vertical bubble next to the avatar: a **peak/off-peak status strip** on top (dot + peak/idle + full price/50% off + countdown to the next switch), and the 1–3 metrics you picked below (balance / today / local estimate / this turn / peak countdown) |
| ⏰ | **Peak pricing** | Weekdays 09:00–12:00 and 14:00–18:00 are peak (full price); all other hours and weekends are idle (50% off). The bubble has the status strip, the details panel pins a **24-hour price band** with a now-cursor at the top, plus the current window and the next window's name; weekend countdowns are shown as "d:h" |
| 🧭 | **Tabbed details** | The brand-blue hero card at the top pins two primary numbers (available balance / spent today), the 24-hour price band and the current rates; everything else is split into three tabs: **Overview** (today's books with the official cache/input/output split, last round, reconcile link) / **Usage** (range totals, model cost) / **Records** (every entry, search, clear actions). Tabs are a solid-blue segmented control, range filters are small pills, and long content scrolls inside the panel instead of stacking up |
| 🔔 | **Peak-switch reminder** | When peak hours start or end, one bubble pops (auto-dismisses in 5s) and a sound plays; the fifth sound scene ("peak switch") can be toggled, previewed and customized like the others. Turn the reminder off in settings to keep only the countdown |
| ⚠️ | **Anomalous turn** | When a turn costs at least 5× the median of the last 20 turns (and at least ¥0.01 more), the narration marks it "⚠ N× pricier than usual" and the last round in Overview turns amber; fewer than 5 samples means no judgement |
| 📈 | **Cache hit rate · spend trend** | The token line in Overview now ends with the cache hit rate (≥80% green / ≥50% grey / lower amber); Usage has a 14-day bar chart with the daily average, falling back to the local estimate for days without observations |
| 🧮 | **Balance composition** | A 3px split bar under "topped-up / granted" in the hero card; hover for the percentages, no extra height |
| 🔄 | **New-version hint** | The host checks GitHub Releases every 6 hours (retries after 30 minutes on failure, caches to disk, stays silent offline or rate-limited); the settings page footer shows "up to date" or "new version vX", and you can check manually |
| 🚨 | **Balance / budget alerts** | Below the warning line or over today's budget she switches to the panicking face and narrates it, with "top up" / "see usage" / "got it" buttons |
| 📒 | **Usage ledger** | Inside the **Records** tab: filter by today / last 7 days / all time, search by model or date, entries grouped by day; clear today, clear all, reset baseline |
| ⚙️ | **Settings page** | A dedicated "小鲸鱼 / Whale" page in **DSH Settings → left nav** (right below 喵记忆), plus the host-generated form at **DSH Settings → Plugins → dsh-ds-whale**. "Open whale settings" in the right-click menu jumps straight to it |
| 🖱️ | **Feel** | Drag to move with position memory (stores "which edge + how far from that edge", so resizing the window keeps the edge, not the distance), edge snapping judged by the **page midline**, a size slider. The whale can be dragged to the very top of the window — narration bubbles and the details panel then flip below it (based on measured height), and the small persistent bubble follows vertically centered, so nothing gets clipped by the window edge |

<div align="center">
<img src="assets/whale-blush.png" width="110" alt="blushing" />
<img src="assets/whale-angry.png" width="110" alt="pouting" />
<img src="assets/whale-panic.png" width="110" alt="panicking" />
<img src="assets/whale-greet.png" width="110" alt="waving hello" />
<img src="assets/whale-think.png" width="110" alt="thinking" />
</div>

## 👋 Three new gestures

| When | Pose | Sample line |
| --- | --- | --- |
| DSH opens | waving hello | "小蓝，早上好呀！余额我盯好了，随时可以开工。" — "Good morning, Xiaolan! Balance is watched, we can start whenever." |
| Click "Today's weather" | chin on hand | "Beijing · 7°C clear" / today 4–16°C · mostly clear · 0% rain |
| Click weather before setting a city | chin on hand | "Tell me which city first~" → an input appears right in the bubble; save and the result shows immediately |

<div align="center">
<img src="assets/shot-dock.png" width="300" alt="Persistent bubble: peak status strip + three metrics" />
<img src="assets/shot-dock-cooldown.png" width="300" alt="Cooldown hint after a click" />
<br />
<img src="assets/shot-greet.png" width="286" alt="Startup greeting: waving pose + narration" />
<img src="assets/shot-summary.png" width="286" alt="Turn summary: how much it cost, whether it was worth it" />
</div>

## 🚀 Install

Prerequisites: DSH desktop app or `dsh web`, Node ≥ 20.

**Option 1: install from GitHub (recommended)**

```bash
# install the whole repo into the current profile's plugin directory
dsh plugin add github:Iceseas/dsh-ds-whale
```

Restart DSH (or reload the plugin) and the whale appears in the bottom-right corner. If your DSH build has no `plugin add`, do a one-off local install:

```bash
git clone https://github.com/Iceseas/dsh-ds-whale.git
# then in DSH run plugin_manager action=install_bundle with target set to that directory's absolute path
```

**Option 2: drop it in manually**

1. Copy the repo to `<DSH_PROFILE_DIR>/node_modules/dsh-ds-whale` (`DSH_PROFILE_DIR` is usually `~/.dsh/profiles/desktop`);
2. Add `"dsh-ds-whale"` to `dsh.profile.bundles` in that profile's `package.json`;
3. Restart DSH.

**What it needs to be useful right away**: DeepSeek credentials configured in DSH (`DEEPSEEK_API_KEY`) **or** a signed-in DeepSeek account. Without either, the widget still appears — the balance row just says credentials are needed.

## ⬆️ Update

To see the current version: whale panel → Settings; the bottom line shows `版本 vX.Y.Z` and "view new version" (goes to the Releases list). For the latest version see [Releases](https://github.com/Iceseas/dsh-ds-whale/releases) (from 1.0 on, releases are published as stable — the repo's Releases card and `/releases/latest` point at them; the 0.x history shipped as Pre-releases, which only affected display, not install or update).

**Installed without a version pin** (`github:Iceseas/dsh-ds-whale`) — tracks the default branch, one command:

```bash
dsh plugin update dsh-ds-whale
```

**Pinned to a tag** (`.../dsh-ds-whale#vX.Y.Z`) — `update` won't cross versions, switch the tag explicitly:

```bash
# replace vX.Y.Z with the target tag (pick the latest one from Releases)
dsh plugin add github:Iceseas/dsh-ds-whale#vX.Y.Z
```

**Installed from a zip / by hand**: download the new `dsh-ds-whale-x.y.z.zip`, overwrite `<DSH_PROFILE_DIR>/node_modules/dsh-ds-whale/` wholesale, restart.

Either way, **restart DSH** afterwards — the plugin has host-side code (`lib/index.js` routes and state) and hot reload only swaps the front end.

> Multi-profile setups (`desktop` + `web`) need `--profile`, e.g. `dsh plugin update dsh-ds-whale --profile web`.

## 🔐 Data & privacy

- The only data file: `$DSH_HOME/.dsh-ds-whale.json` (Windows default `C:\Users\<you>\.dsh\.dsh-ds-whale.json`), **local only**.
- It stores: balance observations, official usage cache, daily totals, per-turn amounts. **No conversation content**, nothing uploaded.
- Only four kinds of outbound requests, all using credentials already on your machine (the third and fourth are credential-free):
  1. `GET https://api.deepseek.com/user/balance` (Bearer `DEEPSEEK_API_KEY`)
  2. Official usage `GET https://platform.deepseek.com/api/v0/usage/by_api_key/{amount,cost}` (with the DSH-session `x-dsh-auth-token`)
  3. Weather (only when you click "Today's weather"): city name → lat/lon, then the forecast. **No credentials, no token, nothing beyond the city you typed**; results are cached in the host process for 10 minutes. Geocoding has three fallbacks: built-in coordinate table for common cities (a hit means no network at all) → `photon.komoot.io` → `geocoding-api.open-meteo.com`; forecasts prefer `api.open-meteo.com` and fall back to `wttr.in` (no key) when it is unreachable. These host-side requests prefer the local system proxy (`HTTPS_PROXY` / Windows proxy settings) and fall back to a direct connection
  4. Update check (at most every 6 hours): `GET https://api.github.com/repos/Iceseas/dsh-ds-whale/releases` — **no credentials at all**, only to read the latest version tag; skipped silently when offline or rate-limited
- No hard-coded secrets anywhere; the repo carries no `.env`, credentials or personal paths.
- "Clear today / clear all / reset baseline" at the bottom of the ledger page wipes the books whenever you want.

## ⚙️ Settings

| Field | Details |
| --- | --- |
| UI language `language` | `auto` follows the system locale / `zh` Chinese / `en` English; in English both the UI and the narration are fully English |
| Nickname `nickname` | How she addresses you in narration (up to 16 chars; leave empty to skip names) |
| Size `scale` | 0.6–2× |
| Auto-remove background `avatarAutoMatte` | Flood-fills light (white / cream / light grey) and solid-colour (blue / green / pink / dark grey…) backgrounds from the four edges and recomputes edge alpha against the sampled background colour; complex photo backgrounds are kept as-is. Turn it off to only crop and scale |
| Avatar padding `avatarPad` | Empty margin kept when cropping to a square (0–0.25, default 0.05 = 5%); smaller means a bigger character |
| Bubble metrics `miniFields` | `balance` / `today` / `estimate` / `turn` / `peak`, up to 3 |
| Per-turn narration `turnPop` | Turn it off and no narration popup appears |
| Warning line `warnBelow` | Below this value she switches to the panicking face; 0 = off |
| Daily budget `dailyBudget` | Alert once when exceeded; 0 = unlimited |
| Monthly budget `monthlyBudget` | Alert once when this month's spend exceeds it; the Usage tab shows progress (0 = unlimited) |
| Quiet hours `quietFrom` / `quietTo` | Local HH:MM; no sounds or turn bubbles in that window (preview still plays). Leave both empty to disable |
| Desktop notifications `notifyDesktop` | System notification on balance / budget alerts; the browser asks for permission once |
| Reduce motion `noMotion` | Disable widget, bubble and panel animations |
| Refresh interval `refreshMs` | Balance auto-refresh period (15s–1h) |
| Chime `soundOn` / `soundVolume` | End-of-turn chime and volume |
| Midline snap `snap` | Snap to the nearest side after dragging (judged by the page midline) |
| Peak hours `showPeak` | Whether the persistent bubble shows the status strip (peak/idle, full/50%, countdown to the next switch); off leaves only your chosen numbers |
| Click cooldown `clickCooldownMs` | Minimum interval between left-click refreshes (2000–120000ms, default 6000) so rapid clicking can't hammer the balance API |
| Startup greeting `greetOnStart` | Whether to greet you by nickname every time DSH opens |
| Weather city `weatherCity` | City used for weather (e.g. `Shanghai` / `Tokyo`). **Required**: without it, "Today's weather" asks right inside the bubble and shows the result once saved. In the settings page this field also saves as you type (800ms debounce, no blur needed) |
| Peak-switch reminder `peakNotify` | Pops one bubble and plays a sound when the pricing window switches; off leaves only the countdown |
| Peak-switch sound `soundPeak` | The fifth sound scene (peak hours start / end); preview and upload work like the others |
| Cache accounting `cacheInInput` | Whether `inputTokens` already includes cache hits; DeepSeek does not, so keep this off |

## 🧮 Pricing & math

CNY per million tokens, formatted `[idle, peak]`:

| Model family | Cache hit | Cache miss input | Output |
| --- | --- | --- | --- |
| `deepseek-flash` (incl. the v4-flash series) | 0.02 / 0.04 | 1 / 2 | 4 / 8 |
| `deepseek-v4-pro` (incl. pro / reasoner / r1) | 0.15 / 0.30 | 4.5 / 9.0 | 13.5 / 27.0 |

`cost = (cache hits × hit price + cache-miss input × input price + output × output price) / 1e6`

In DeepSeek's usage, `totalTokens = inputTokens + outputTokens + cacheReadTokens` — i.e. `inputTokens` **excludes** cache hits, so "cache-miss input" can use `inputTokens` directly. Only turn on `cacheInInput` when some provider folds cache hits into `inputTokens`.

**How the three readings relate**: official usage (authoritative, the main number) → balance-delta observation (corroborating) → local token estimate (cross-check). The panel renders their difference as "deviation", which is how you spot price-table drift.

## 🧩 Routes

Prefix `/api/dsh-ds-whale`, same-origin `POST` (reachable only from the local browser):

| Route | Purpose |
| --- | --- |
| `/state` | Balance + today (incl. official usage) + peak hours + settings + recent records (stale data is refetched automatically) |
| `/refresh` | Force-refresh balance and official usage |
| `/update` | Manual update check (POST); the response is the full `/state`, with `latest / hasUpdate / url` under `update` |
| `/weather` | Today's weather (`{force?, city?}`): zero tokens. Returns `{ok:false, error:"need-city"}` when no city is configured, `geocode-failed` when the city isn't found, `geocode-offline` on network failure (the two have different messages) |
| `/settings` | Write settings: `{"patch":{...}}` changes runtime state, `{"config":{...}}` writes into the profile's `cordis.patch.yml` |
| `/ledger` | `clear-today` / `clear-all` / `ack-adjust` / `rebaseline` / `restore-backup` (roll back to the newest automatic backup) |
| `/history` | Search history by model name or date |
| `/export?format=csv\|json` | Download the ledger as CSV (BOM, opens in Excel) or the full JSON (re-importable) |
| `/import` | Import that JSON: merged per turn with dedupe; money fields take the larger side |
| `/client-hello` | Front-end self-report (build / current mood) for troubleshooting |
| `GET /avatar.png` | Avatar PNG; supports `?size=128` and `&mood=angry\|blush\|panic\|greet\|think`; ETag enabled |
| `/avatar/upload` | Upload art: `{mood, name, big, small, tiny}` — three browser-processed PNGs at 512 / 128 (plus 64 for calm), base64; the host only validates the PNG signature and dimensions before writing, and responds with the new `avatars` metadata |
| `/avatar/reset` | Drop one pose's custom art and fall back to the bundled assets: `{mood}` |
| `GET /sound` | Custom sound file: `?scene=greet\|turn\|click\|warn\|peak`; ETag enabled (rev changes when the file changes, so the browser refetches) |
| `/sound/upload` | Upload a sound: `{scene, name, mime, data(base64)}`, ≤ 1 MB; the response carries the new `sounds` metadata |
| `/sound/reset` | Drop a scene's custom sound and go back to the default chime: `{scene}` |

## 🛠️ Development

```
dsh-ds-whale/
├── lib/index.js      # Host half: balance, official usage, ledger, HTTP routes, config schema
├── lib/client.js     # Client half: dock UI, mood animation, narration, settings page components
├── assets/           # six poses + small sizes
├── locale/           # meta.title / meta.description
├── scripts/gen-avatars.mjs  # batch-generate the poses via local Agnes (six moods)
├── scripts/cut-bg.ps1       # white → transparent (4-edge flood fill + edge feathering)
├── scripts/build-avatar.ps1 # trim to bbox + downscale to 512/128/64
├── scripts/finalize-avatars.ps1 # chains the two steps above
├── tools/avatar-selftest/      # upload-pipeline self-test (pixels + headless Chrome + host routes)
├── cordis.patch.yml  # plugin line declaration
└── package.json
```

- Editing `lib/client.js`: DSH's client-hmr hot-reloads it (do one Ctrl+Shift+R hard refresh if needed, so an old module instance doesn't sit under the new one).
- Editing `lib/index.js`: reload the host half (toggle the plugin off/on in the plugin manager).
- Sound files live in `$DSH_HOME/dsh-ds-whale-sounds/<scene>` (`greet` / `turn` / `click` / `warn` / `peak`); metadata travels with `.dsh-ds-whale.json`. Dropping same-named files in that directory (or deleting them) is reconciled from disk on the next start.
- Poses: `node scripts/gen-avatars.mjs` (requires DSH running + `dsh-agnes-studio` installed with `AGNES_API_KEY` configured) generates six images into `avatar-out/` from `CHARACTER` + `POSES`; then `& scripts\finalize-avatars.ps1 -SrcDir avatar-out -OutDir avatar-out\final -Pad 0.02` removes the white background, trims to the bbox and exports 512/128/64; finally overwrite `assets/`. File prefixes are fixed as `whale` / `whale-angry` / `whale-blush` / `whale-panic` / `whale-greet` / `whale-think`; the host serves them straight from `MOOD_FILES` (`mood=greet` / `mood=think`). Swapping art no longer means touching files: use the six upload rows under “Avatar art” in Settings (the browser removes the background, crops and scales — white JPG borders included). The scripts remain for batch generation, and dropping same-named files into `~/.dsh/dsh-ds-whale-assets/` still works. After changing the algorithm run `python tools/avatar-selftest/selftest.py`: it covers the pixel pipeline, a headless-Chrome end-to-end pass and the host routes.

## 📄 License

[MIT](LICENSE) © 2026 Iceseas

> Unofficial project. DeepSeek and DeepSeek Harness names and trademarks belong to their respective owners.
