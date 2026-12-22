# Earnings — Automated Cloud Downloader to Google Drive

This project automatically monitors and downloads the latest 4 quarters of earnings materials for all companies in `tickers.txt` (~130 tickers), syncing clean PDFs directly to **Google Drive (`Earnings/<TICKER>/<YYYY Qx>/`)** via a scheduled GitHub Actions workflow and sending Telegram notifications.

## Project Purpose & Output Files
Generate clean, NotebookLM-ready PDFs (without `meta.json` clutter on Google Drive), requiring no paid data subscriptions or manual runs:
1. `_<TICKER> - <YYYY Qx> (<YYYY-MM-DD>).pdf` — Combined quarterly package (**Transcript + Report** with section divider pages and call date; falls back to `_<TICKER> - <YYYY Qx>.pdf` if call date is unavailable).
2. `transcript.pdf` — Earnings call transcript (StockAnalysis).
3. `report.pdf` — Quarterly / Annual financial report (StockAnalysis + SEC EDGAR `10-Q`/`10-K`/`20-F`/`40-F` and `8-K`/`6-K` `EX-99.1` press-release fallback).
4. `slides.pdf` — Investor presentation deck, fetched separately for the **latest quarter only** from Corporate Investor Relations portals (intentionally excluded from the combined PDF so delayed or encrypted decks never block or bloat NotebookLM packages).
5. `00_Latest/<YYYY-MM-DD> - <TICKER> (<YYYY Qx>).pdf` — Showcase copy of each company's latest complete **Transcript + Report** PDF, automatically replaced on new quarters for quick chronological picking in NotebookLM.

## Google Drive & Local Folder Structure
Quarter folders use year-first chronological naming (`YYYY Qx`) so descending alphabetical sorting puts the newest quarters at the top:
```text
Earnings/
  00_Latest/
    2026-11-17 - NVDA (2027 Q3).pdf
    ...
  00_Daily_News/
    2026-12-20 - Daily News.pdf
    2026-12-20 - Weekly Recap.pdf
    ...
  tickers.txt
  calendar.txt
  MSFT/
    2027 Q1/
      _MSFT - 2027 Q1 (YYYY-MM-DD).pdf
      transcript.pdf
      report.pdf
      slides.pdf   (optional; latest quarter only via corporate IR)
    2026 Q4/
      ...
  META/
    2026 Q3/
      _META - 2026 Q3 (YYYY-MM-DD).pdf
      transcript.pdf
      report.pdf
```

## Cloud Automation (GitHub Actions)
- **Daily World News (`.github/workflows/daily-news.yml`)**:
  - Dispatched via Google Apps Script (`telegram_bot/scheduler_apps_script.js`) Mon–Sat around `07:35 Europe/Tallinn` (avoiding GitHub cron queue delays) and supports manual **Run workflow**.
  - Pulls 20 business, markets, energy, macro, and tech RSS feeds (15 open-access full-text outlets + 5 reference outlets WSJ/MarketWatch/NYT) plus today's verified macro calendar (`Europe/Tallinn` times from TradingView with ForexFactory fallback).
  - Curates a full-length NotebookLM source dossier (`Earnings/00_Daily_News/YYYY-MM-DD - Daily News.pdf`, ~20–35 pages: Russian executive briefing + macro calendar + ToC + paywalled highlights + 18 full verbatim English articles) via the free **Gemini API** tier (`GEMINI_API_KEY`), auto-pruning daily PDFs older than 30 days, and sends a concise Russian summary to Telegram.
- **Weekly World News Recap (`.github/workflows/weekly-news.yml`)**:
  - Dispatched via Google Apps Script Sundays around `07:35 Europe/Tallinn`.
  - Combines the past week's daily briefing front pages, 7-day business/tech RSS, and next week's macro calendar into a full-length `YYYY-MM-DD - Weekly Recap.pdf` (~30–45 pages, 24 full articles, auto-pruning weekly recaps older than 60 days) and Telegram digest.
- **Earnings Pipeline (`.github/workflows/earnings-monitor.yml`)**:
  - Dispatched twice daily via Google Apps Script (`~06:15` and `~20:30 Europe/Tallinn`) and supports manual **Run workflow** inputs (`tickers`, `remove_tickers`, `backfill_merged`, `update_calendar_only`, `backfill_slides`).
  - Reads `Earnings/tickers.txt` directly from Google Drive, updates `calendar.txt`, downloads missing PDFs for the latest 4 quarters per ticker, uploads merged packages, and sends `Earnings Update` summaries with inline download buttons to Telegram.
  - Uses `GDRIVE_RCLONE_TOKEN`, `TELEGRAM_BOT_TOKEN`, and `TELEGRAM_CHAT_ID` in GitHub Repository Secrets.

## Telegram Bot (`telegram_bot/google_apps_script.js`)
Deployed as a Google Apps Script webhook connected to `Earnings/` on Google Drive and GitHub Actions:
- `/get <TICKER>` — Sends the latest merged quarterly PDF directly in chat.
- `/calendar` — Shows upcoming earnings sorted by market cap from cached `Earnings/calendar.txt`.
- `+<TICKER>` / `-<TICKER>` (or `/add`, `/del`) — Adds or removes tickers and syncs with GitHub Actions / Google Drive.
- `/list` / `/check` — Lists tracked tickers or triggers an immediate full portfolio run.

## Configuration

### `tickers.txt`
Contains the list of tracked tickers (one ticker per line or comma-separated). Stored privately on Google Drive (`Earnings/tickers.txt`) and kept locally outside git — copy `tickers.example.txt` to `tickers.txt` for local setup.

### Aliases & Cache
- **`fiscal_aliases.json`**: Maps ticker symbols where needed (e.g. `GOOG` to `GOOGL`).
- **`stockanalysis_company_map.json`**: Automatically managed cache storing StockAnalysis company URLs (stored privately in `Earnings/00_System/` on Google Drive).
- **`ir_sources_map.json`**: Automatically managed cache storing corporate Investor Relations URLs for slide deck discovery (stored privately in `Earnings/00_System/` on Google Drive).

## Local Launchers & CLI
- **`Update Earnings PDFs.cmd`**: Runs `npm run monitor` locally with `CONCURRENCY=1` and a visible browser (`HEADLESS=false`).
- **`Update Earnings PDFs Silent.vbs`**: Runs `npm.cmd run monitor` hidden in the background with `CONCURRENCY=3`, logging to `logs/`.
- **`Check Ticker.cmd`**: Prompts for one or more tickers (`NKE`, `NKE,SAP` or `NKE SAP`), compiles TypeScript, and runs `node --use-system-ca dist\cli.js monitor --tickers "..."`.
- Other CLI commands (`dist/cli.js`): `daily-news`, `weekly-news`, `send-telegram-file`, `merge-all`, `update-calendar`, `notify-telegram`, `normalize-local`.

## Logs
- **`logs/`**: Local runs store timestamped execution logs here.
