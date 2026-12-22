# nino

Telegram bot berbasis Node.js (ESM) dengan [Telegraf](https://github.com/telegraf/telegraf), dukungan AI (Gemini / OpenRouter), dan process manager bawaan untuk auto-restart serta pengelolaan memori (`[WIP]`).

## Prasyarat

- **Node.js** `>= 24.0.0`
- **npm** `>= 11.0.0`
- **FFmpeg** (terpasang secara global; `ffprobe` opsional untuk media probing)

## Setup & Menjalankan

1. Jalankan script setup untuk memasang dependensi sistem dan paket npm:

   ```bash
   npm run setup
   ```

2. Buat file `.env` di root project dan isi konfigurasi yang dibutuhkan (minimal `BOT_TOKEN`).

3. Jalankan bot:

   ```bash
   npm start
   ```

   Untuk mode development (auto-reload saat file di `./script` berubah):

   ```bash
   npm run dev
   ```

## Konfigurasi Environment (`.env`)

| Variabel | Keterangan | Wajib |
| --- | --- | --- |
| `BOT_TOKEN` | Token bot Telegram dari `@BotFather` | Ya |
| `BOT_CONN` | Mode koneksi: `polling` (default) atau `webhook` | Tidak |
| `WEBHOOK_URL` | URL webhook publik (wajib jika `BOT_CONN=webhook`) | Kondisional |
| `PORT` | Port server untuk mode webhook (default `3000`) | Tidak |
| `OWNER_ID` | Telegram user ID owner bot | Tidak |
| `CHANNEL_ID` | ID channel Telegram | Tidak |
| `TIMEZONE` | Zona waktu (contoh: `Asia/Jakarta`) | Tidak |
| `DB_URL`, `DB_KEY` | URL & API key Supabase (opsional untuk sync cloud) | Tidak |
| `AI_APIKEY_1`, `AI_MODEL_1` | API key & model AI (Gemini atau OpenRouter `sk-or-...`) | Tidak |
| `AI_THINKING` | Level thinking AI (opsional) | Tidak |

## Scripts

- `npm run setup` — Menjalankan `setup.sh` (install FFmpeg, Node.js, dan dependensi npm)
- `npm start` — Menjalankan bot dengan process manager (`start.js`)
- `npm run dev` — Menjalankan bot dengan `--watch` pada direktori `./script`
- `npm run clean` — Membersihkan dan membuat ulang folder `database/`
- `npm run update` — Menarik update terbaru (`git pull && npm install`)

## Lisensi

[MIT](./LICENSE)
