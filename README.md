# Charon.Optimizer

This is my working fork of [Charon](https://github.com/yunus-0x/charon) by [@yunus-0x](https://github.com/yunus-0x). All credit for the original idea and codebase goes to him — I just kept changing things while running it, and at some point the diff got big enough that it needed its own home.

Charon is a Telegram bot that screens Solana pump.fun tokens, runs them through strategy filters, optionally asks an LLM to pick entries, and trades via Jupiter. Three modes: `dry_run` (paper trading into SQLite), `confirm` (Telegram approve/reject buttons), and `live` (real swaps, real money, real regret potential).

## What changed in this fork

- **Optimizer module** — the differentiator. Autonomous, data-driven tuning: it measures per-source win rate / avg PnL on closed positions and blacklists consistent losers (`optimizer_disabled_sources`), plus tunes exit knobs (SL floor, check concurrency). The 3-route blacklist it produced (`dual_source`, `fee_trending`, `graduated_trending`) removed ~80% of historical losses and flipped the bot from net-losing to net-profitable. Managed in `src/optimizer/`, audited in `optimizer_actions`, protected by a manual revert so the profit engine (`pumpfun_pregrad`) can't be killed by short-window overfitting.
- **Exit-accuracy knobs** — `use_dynamic_sl=0`, `trailing_floor_percent=0`, `trailing_tight_from_percent=9999` make SL/TP/trail fire exactly at their configured percentages.
- **PARITY FIX** — exit decisions in `dry_run` and `live` read the same executable Jupiter quote (removed the stale datapi-mark PnL override), so paper results match what live would do.
- **Dry-run slippage** — `dry_run_slippage_percent=1` applies an exit haircut so paper PnL isn't optimistic.
- **FLOW filter** — candidates need `s1h_priceChange >= 0` and `net_buyer_ratio_5m >= 0.2` before they enter the pipeline. Cut a lot of dying-chart entries.
- **PumpPortal WebSocket source** — real-time graduated-token stream instead of polling. Also feeds the pre-graduation scanner.
- **Pre-grad scanner** — optional module that watches tokens before they hit the bonding curve cap.
- **GMGN signed auth** — enrichment calls use Ed25519-signed requests against GMGN's API for holder counts, fees, and socials.
- **Trailing TP guard** — trailing take-profit no longer triggers on underwater positions. It used to "lock in profits" at a loss. Fixed.
- **Quote-first dry-run exits** — paper exits price off executable Jupiter quotes instead of stale mark data, so dry-run numbers track reality more closely.
- **Telegram reports + visual cards** — daily PnL reports (including 24h trend) and rendered entry/exit cards.
- **Backtest tooling** — scripts that run filter candidates against local trade history so changes get measured before they get deployed.
- **Live execution hardening** — realized PnL tracking, sell guards, Jupiter Ultra routing.

Everything from the original still applies: signal server, strategies (`sniper`, `dip_buy`, `smart_money`, `degen`), hot-reloaded config in SQLite, Telegram menus, the works.

## Requirements

- **Node.js 20+** (developed on v22).
- **Native build tools** — `better-sqlite3` and `canvas` compile from source:
  - Debian/Ubuntu: `sudo apt install -y build-essential python3 pkg-config libcairo2-dev libpango1.0-dev libjpeg-dev libgif-dev librsvg2-dev`
  - macOS: `xcode-select --install` and `brew install pkg-config cairo pango libpng jpeg giflib librsvg`
- A **Telegram bot token** and your chat ID.
- A **signal server key** — see the [original repo](https://github.com/yunus-0x/charon) for access.
- A **Helius RPC endpoint** (free tier is fine for `dry_run`).
- For `live` mode only: a **Solana wallet private key** and a **Jupiter API key**.

## Setup

```bash
git clone https://github.com/kaiserern/Kaiser.charon.git
cd Kaiser.charon
npm install
cp .env.example .env
# fill in .env — at minimum: TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID,
# SIGNAL_SERVER_KEY, HELIUS_API_KEY / SOLANA_RPC_URL
npm run check   # syntax check before first boot
npm start
```

Fresh installs boot with the tuned `charon.optimizer` defaults baked into
`src/db/connection.js` (settings seed + active `degen` strategy), so the bot
starts on the proven config instead of a blank slate.

The SQLite database is created automatically at `DB_PATH` on first run. Nothing else to provision.

If `npm install` fails on `better-sqlite3` or `canvas`, it's the native build — install the build tools listed above and retry.

## Configuration

`.env.example` documents every environment variable the bot reads. The ones without a default are the ones you actually have to fill in; the rest have sane values already.

Optional subsystems are off by default and stay off until you set their flag:

- `GMGN_ENABLED=true` — enrichment via GMGN (on by default; set `false` to fall back to Jupiter data)
- `PUMPPORTAL_ENABLED=true` — real-time WebSocket signals, needs `PUMPPORTAL_API_KEY`
- `PREGRAD_ENABLED=true` — pre-graduation scanner
- `ENABLE_LLM=true` — LLM entry selection (on by default; needs `LLM_API_KEY`)

Strategy parameters live in SQLite, not `.env`, and are hot-read — most tuning happens from the Telegram chat without restarts. API keys and RPC URLs are env values, so those need a restart.

## Usage

Run it, open Telegram, `/menu`.

Start with `TRADING_MODE=dry_run`. Watch it for a week. The dry-run numbers will look better than live because paper fills don't suffer slippage — expect 20-50% worse execution on real swaps during volatile moves. Only then decide if live is worth it.

## Honest warnings

- This trades memecoins. Most memecoins go to zero. The bot's edge is catching the few that don't — one good runner pays for a lot of small losses, and that's the whole strategy. If the runners don't show up, the PnL is negative. That's not a bug.
- Live mode signs transactions automatically. Use a dedicated wallet with money you can afford to lose completely.
- GMGN rate limits are aggressive. Don't lower `GMGN_REQUEST_DELAY_MS` below 2500 unless you enjoy banned API keys.
- Never commit your `.env`. It's gitignored — keep it that way.

## Credit

Original project: [yunus-0x/charon](https://github.com/yunus-0x/charon). If you're looking for the upstream version, that's the one. This fork is my personal trading setup, shared as-is.

---

## ▶️ Menyalakan Charon Lagi (Stop sementara → nyalakan)

Charon sempat dimatikan sementara dari VPS karena SQLite-nya membengkak (204 MB saat dimatikan; file DB dihapus, jadi mulai fresh — DB baru dibuat otomatis saat boot pertama). Folder project ini **tidak dihapus**, tinggal dinyalakan kapan saja.

### 1. Perbaiki path DB di skrip dashboard (sekali saja)

Skrip webui masih menunjuk ke path lama (lokasi project sebelumnya), dan file ini harus diperbaiki **sebelum** webui dipakai (bukan dipakai oleh bot utama, jadi tidak mendesak):

```bash
sed -i 's|/home/ubuntu/projects/charon/charon.sqlite|/home/ubuntu/charon/charon.sqlite|' \
  /home/ubuntu/charon/scripts/dashboard.py \
  /home/ubuntu/charon/scripts/metrics_server.py
```

### 2. Nyalakan Charon (utama) via PM2

```bash
cd /home/ubuntu/charon
pm2 start ecosystem.config.cjs    # nama process: charon
pm2 save                          # wajib — simpan daftar utk auto-start
```

Cek: `pm2 logs charon --lines 30 --nostream` → harusnya boot normal, lalu buka Telegram `/menu`.

### 3. Nyalakan Charon WebUI (dashboard HTML, port 8080)

```bash
cd /home/ubuntu/charon
pm2 start scripts/dashboard.py --name charon-webui --interpreter python3
pm2 save
```

Buka `http://<IP_VPS>:8080`. (Ganti port: `PORT=9090 pm2 start ...`.)

### 4. Auto-start saat server restart (sekali saja pengaturan)

PM2 startup systemd **sudah enabled** di VPS ini (`systemctl is-enabled pm2-ubuntu` = enabled). Yang perlu diingat:

```bash
pm2 save     # jalankan SETIAP habis start/stop process baru
```

`pm2 save` menyimpan daftar process aktif → setelah server reboot, `pm2 resurrect` (dijalankan otomatis oleh systemd) menyalakan ulang semua process yang tersimpan — termasuk charon dan charon-webui. Selama kamu selalu `pm2 save` setelah start, auto-start dijamin jalan.

### 5. Matikan lagi (kalau mau stop lagi)

```bash
pm2 stop charon charon-webui
# atau hapus permanen dari daftar (DB tidak dihapus):
pm2 delete charon charon-webui && pm2 save
```

Perhatian: `pm2 delete` hanya menghapus dari daftar PM2 — file & SQLite tetap ada. Bila mau hemat disk saat idle, hapus `charon.sqlite*` manual di `/home/ubuntu/charon/` (DB dibikin ulang otomatis saat boot berikutnya).
