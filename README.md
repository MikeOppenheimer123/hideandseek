# Hide&Seek — Solana mint-alert Telegram bot

Watches Solana in real time for **newly launched tokens** and **new liquidity pools**
whose **name or symbol contains a keyword** (default `prom`, case-insensitive
substring), and sends a **rich Telegram alert** for each match.

**Notifications only** — no trading, no sniping. The bot does **not** judge whether
a token is legit; it matches the keyword and alerts. You decide real vs. fake.

- **Phase 1 (`/mint`)** — fires when a token's **metadata is created** (earliest
  warning, not tradeable yet). Watches the Metaplex Token Metadata program via
  Helius Enhanced WebSocket (`transactionSubscribe`).
- **Phase 2 (`/liquidity`)** — fires when a **pool is created** for a
  keyword-matching token (the "you can trade now" moment). A second WSS stream on
  the DEX pool programs, filtered to pool-**creation** instructions only.

No ngrok / inbound webhook / Express server — it's an **outbound** WSS stream, so
there's nothing public to expose.

---

## Setup

```bash
npm install
cp .env.example .env   # then fill in the values
```

### Required `.env` values

| Var | What |
|---|---|
| `HELIUS_API_KEY` | Helius Developer plan key (Enhanced WebSocket is enough — no Business/gRPC needed). |
| `TELEGRAM_BOT_TOKEN` | From [@BotFather](https://t.me/BotFather). |
| `TELEGRAM_CHAT_ID` | The chat the alerts go to (see below). |

### Getting your chat ID / user ID

DM your bot once, then open:

```
https://api.telegram.org/bot<TOKEN>/getUpdates
```

Read `chat.id` (for `TELEGRAM_CHAT_ID`) and `from.id` (for `TELEGRAM_ADMIN_IDS`).
`TELEGRAM_ADMIN_IDS` is a comma-separated allow-list of users permitted to run
commands; if left blank it defaults to the `TELEGRAM_CHAT_ID` owner.

> **Seed defaults vs. the settings file:** `MATCH_KEYWORDS`, `PHASE1_ENABLED`,
> `PHASE2_ENABLED` in `.env` only seed the settings store on the **first run**.
> After that, `settings.json` is the source of truth and you edit it via the
> Telegram commands. To re-seed from `.env`, delete `settings.json` and restart.

---

## Run

```bash
npm run dev                 # run live with ts-node
npm run build && npm start  # compiled
npm run simulate            # Phase 1: send ONE fake mint alert and exit (test formatting)
npm run simulate:phase2     # Phase 2: drive the champion logic through 3 scenarios (2 alerts)
```

`npm run simulate` pushes a fake `PROM` token through the match → supply → alert
path so you can confirm the Telegram message + Solscan/Dexscreener/Axiom/Bloom
buttons render, without waiting for a real launch.

### Telegram commands

| Command | What it does |
|---|---|
| `/start` | Welcome + current state. |
| `/add <word>` | Add a keyword (lowercased, de-duplicated). e.g. `/add prom` |
| `/delete <word>` | Remove a keyword. e.g. `/delete prom` |
| `/mint` | Toggle new-mint alerts (Phase 1). |
| `/liquidity` | Toggle liquidity-live alerts (Phase 2). |
| `/status` | Show what's on/off, keywords, WSS state, seen count, uptime. |
| `/help` | List all commands. |

Commands are **admin-only** and settings **persist across restarts**.

### Test persistence

`/add test`, restart the bot, then `/status` — `test` should still be listed.

---

## Cost & reliability

- A stream burns Helius **streaming credits continuously while connected**
  (~20 credits/MB against the 1M/month Developer plan). Set a usage/autoscaling
  alert in the Helius dashboard and prefer running during the launch window.
- **Both `/mint` and `/liquidity` ON = two firehoses (~double the burn)** — this
  is surfaced in `/status` and the startup log.
- **Pause everything** = turn both toggles OFF (drops all streams, zero burn).
- Optional `IDLE_DISCONNECT_MINUTES` closes an idle stream to save credits.
- **Real-time only, no backfill** — if the bot is down when a launch happens, you
  miss it. Run under a process manager (pm2 / systemd) with auto-restart:

  ```bash
  pm2 start npm --name hideandseek -- start   # after npm run build
  pm2 save
  ```

---

## Known gaps / notes

- **Token-2022 metadata-extension** tokens store metadata *inside the mint* and
  create no Metaplex account, so Phase 1 won't see them (uncommon for manual
  launches). Noted, not built.
- **Phase 2 program IDs / instructions:** all 5 program IDs and every create-
  instruction discriminator/tag in [src/phase2.ts](src/phase2.ts) are **verified**
  (July 2026) — program IDs against Solscan/official repos, and discriminators
  against each program's on-chain `lib.rs` names cross-checked with the Meteora
  DLMM IDL and Orca generated Rust client (exact byte matches). Multiple create
  variants are matched per program (permissioned / customizable / v2). Pool
  addresses are resolved via Dexscreener's authoritative pair address.
  **Still unproven end-to-end** against a live pool-creation event — the logic is
  exercised by `npm run simulate:phase2`, but real-stream behavior isn't yet
  confirmed.
- **Bloom button** uses the generic referral link from `.env`; making it
  token-specific needs Bloom's deep-link format confirmed.
- **Secrets:** `.env` and the `*.json` stores are git-ignored. A leaked Helius key
  or bot token is the most common way projects like this get drained/hijacked.
