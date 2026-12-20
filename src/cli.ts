import { Command } from 'commander';
import { resolveLatestEarnings, migrateLegacyQuarterFoldersForTicker } from './fiscal';
import { closeBrowser, withTimeout } from './browserUtils';
import { gdriveSync } from './gdrive';
import { buildMergedQuarterPdf, getMergedPdfFilename, isSpecialRootFolder } from './merger';
import { validatePdfFile } from './slides';
import { PDF } from '@libpdf/core';
import { execFileSync } from 'child_process';
import { formatTelegramMessage, sendTelegramMessage, buildInlineKeyboard, TickerSummaryEntry } from './notifier';
import { generateEarningsCalendar } from './calendar';
import { normalizeDateToYMD, loadQuarterMetadata } from './dateUtils';
import { resolveQuarterCallDateOnline } from './onlineResolver';
import { runDailyNews, runWeeklyNews } from './dailyNews';
import fs from 'fs';
import path from 'path';

import { parseTickers } from './parser';
import { config } from './config';

function normalizeAllLocalDataFolders() {
  if (!fs.existsSync(config.paths.data)) return;
  try {
    const entries = fs.readdirSync(config.paths.data, { withFileTypes: true });
    for (const e of entries) {
      if (e.isDirectory() && !isSpecialRootFolder(e.name)) {
        migrateLegacyQuarterFoldersForTicker(path.join(config.paths.data, e.name));
      }
    }
  } catch {}
}

const program = new Command();

program
  .name('earnings-monitor')
  .description('Automated cloud & local downloader for Earnings Transcripts, Reports, and Slides');

program
  .command('normalize-local')
  .description('Normalize local data/<TICKER>/<Qx YYYY> folder names (e.g. Q2-2026 -> Q2 2026)')
  .action(() => {
    normalizeAllLocalDataFolders();
    console.log('Normalized all local quarter folder names to "<TICKER>/Q<x> <YYYY>".');
  });

program
  .command('merge-all')
  .description('Generate combined _<TICKER> - <Period> (<CallDate>).pdf package inside every local quarter folder')
  .option('-f, --force', 'Force rebuild even if merged PDF already exists')
  .option('--purge-cloud', 'Purge invalid slides.pdf, report.pdf, and obsolete merged PDFs from Google Drive via rclone')
  .option('--resolve-dates', 'Query online call dates from StockAnalysis / SEC EDGAR if missing')
  .action(async (opts: { force?: boolean; purgeCloud?: boolean; resolveDates?: boolean }) => {
    normalizeAllLocalDataFolders();
    if (!fs.existsSync(config.paths.data)) {
      console.log('No data directory found.');
      return;
    }

    const tickerDirs = fs
      .readdirSync(config.paths.data, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !isSpecialRootFolder(d.name))
      .map((d) => d.name)
      .sort();

    let created = 0;
    let updated = 0;
    let existed = 0;
    let skipped = 0;
    let purgedSlides = 0;
    let purgedReports = 0;

    for (const ticker of tickerDirs) {
      const tDir = path.join(config.paths.data, ticker);
      const qDirs = fs
        .readdirSync(tDir, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
        .sort();

      for (const period of qDirs) {
        const pDir = path.join(tDir, period);
        const transcriptPath = path.join(pDir, 'transcript.pdf');
        const reportPath = path.join(pDir, 'report.pdf');
        const slidesPath = path.join(pDir, 'slides.pdf');

        // Fast skip empty folders that have neither transcript nor report
        if (!fs.existsSync(transcriptPath) && !fs.existsSync(reportPath)) {
          continue;
        }

        if (fs.existsSync(slidesPath)) {
          let isValidSlideDeck = validatePdfFile(slidesPath, 5);
          let pageCount = 0;
          if (isValidSlideDeck) {
            try {
              const doc = await PDF.load(fs.readFileSync(slidesPath));
              pageCount = doc.getPageCount();
              if (pageCount < 5) isValidSlideDeck = false;
            } catch {
              isValidSlideDeck = false;
            }
          }
          if (!isValidSlideDeck) {
            console.log(`[PURGE-STUB] Removing invalid slides.pdf (${pageCount} pages) in ${ticker}/${period}`);
            try {
              fs.unlinkSync(slidesPath);
            } catch {}
            if (opts.purgeCloud) {
              try {
                const folderName = config.gdrive.folderName || 'Earnings';
                execFileSync('rclone', ['deletefile', `gdrive:${folderName}/${ticker}/${period}/slides.pdf`], {
                  stdio: 'ignore',
                  timeout: 20000
                });
                console.log(`[PURGE-CLOUD] Deleted gdrive:${folderName}/${ticker}/${period}/slides.pdf`);
              } catch {}
            }
            purgedSlides++;
          }
        }

        if (fs.existsSync(reportPath)) {
          let isValidReport = validatePdfFile(reportPath, 3);
          let reportPages = 0;
          if (isValidReport) {
            try {
              const doc = await PDF.load(fs.readFileSync(reportPath));
              reportPages = doc.getPageCount();
              if (reportPages < 3) isValidReport = false;
            } catch {
              isValidReport = false;
            }
          }
          if (!isValidReport) {
            console.log(`[PURGE-REPORT-STUB] Removing invalid report.pdf (${reportPages} pages) in ${ticker}/${period}`);
            try {
              fs.unlinkSync(reportPath);
            } catch {}
            if (opts.purgeCloud) {
              try {
                const folderName = config.gdrive.folderName || 'Earnings';
                execFileSync('rclone', ['deletefile', `gdrive:${folderName}/${ticker}/${period}/report.pdf`], {
                  stdio: 'ignore',
                  timeout: 20000
                });
                console.log(`[PURGE-CLOUD] Deleted gdrive:${folderName}/${ticker}/${period}/report.pdf`);
              } catch {}
            }
            purgedReports++;
          }
        }

        // Determine call date: from meta.json, from existing filename, or online query
        let callDate: string | null = null;
        const meta = loadQuarterMetadata(pDir);
        if (meta?.callDate) {
          callDate = normalizeDateToYMD(meta.callDate);
        }
        if (!callDate) {
          try {
            const files = fs.readdirSync(pDir);
            for (const f of files) {
              const m = f.match(/^_([A-Z0-9.-]+)\s*-\s*(Q[1-4]\s*20\d\d)\s*\((20\d\d-\d{2}-\d{2})\)\.pdf$/i);
              if (m) {
                callDate = m[3];
                break;
              }
            }
          } catch {}
        }
        if (!callDate && opts.resolveDates) {
          try {
            console.log(`[RESOLVE-DATE] Resolving call date for ${ticker} / ${period}...`);
            callDate = await resolveQuarterCallDateOnline(ticker, period);
            if (callDate) {
              console.log(`[RESOLVE-DATE] Resolved date: ${callDate}`);
            }
          } catch (e: any) {
            console.warn(`[RESOLVE-DATE] Query failed for ${ticker}/${period}: ${e.message}`);
          }
        }

        const res = await buildMergedQuarterPdf(
          ticker,
          period,
          pDir,
          Boolean(opts.force),
          callDate,
          Boolean(opts.purgeCloud)
        );
        if (res.status === 'CREATED') {
          created++;
          console.log(`[CREATED] ${ticker}/${period}/${res.mergedName} (${res.partsCount} parts)`);
        } else if (res.status === 'UPDATED') {
          updated++;
          console.log(`[UPDATED] ${ticker}/${period}/${res.mergedName} (${res.partsCount} parts)`);
        } else if (res.status === 'EXISTED') {
          existed++;
        } else {
          skipped++;
        }
      }
    }

    console.log(
      `\nMerge complete: ${created} created, ${updated} updated, ${existed} already up-to-date, ${skipped} skipped, ${purgedSlides} invalid slides.pdf purged, ${purgedReports} invalid report.pdf purged.`
    );
  });

program
  .command('monitor')
  .option('-t, --tickers <list>', 'Check only these tickers (comma/space separated) instead of tickers.txt')
  .option('-i, --inventory <file>', 'Path to rclone lsjson inventory file from Google Drive')
  .option('--backfill-slides', 'Re-check missing slides.pdf for latest quarter even if settled')
  .action(async (options: { tickers?: string; inventory?: string; backfillSlides?: boolean }) => {
    normalizeAllLocalDataFolders();

    if (options.inventory) {
      gdriveSync.loadRcloneInventory(path.resolve(process.cwd(), options.inventory));
    } else if (gdriveSync.canDirectUpload()) {
      await gdriveSync.init();
    }

    let tickers: string[] = [];
    if (options.tickers && options.tickers.trim().length > 0) {
      const tickersRaw = options.tickers.replace(/\s+/g, ',');
      tickers = parseTickers(tickersRaw);
    } else if (gdriveSync.canDirectUpload()) {
      tickers = await gdriveSync.syncTickersList(path.resolve(process.cwd(), 'tickers.txt'));
    } else {
      try {
        const tickersRaw = fs.readFileSync('tickers.txt', 'utf8');
        tickers = parseTickers(tickersRaw);
      } catch {
        console.error('tickers.txt not found!');
        console.log('\n========================================');
        console.log('RUN FAILED');
        console.log('========================================');
        console.log('Exit code: 1');
        process.exit(1);
      }
    }

    if (tickers.length === 0) {
      console.error('No tickers provided.');
      process.exit(1);
    }

    const summaryData: Record<
      string,
      {
        latest: string;
        callDate?: string;
        status: string;
        downloaded: string[];
        existed: string[];
        missing: string[];
        errors: string[];
        fatalError?: string;
        elapsedSeconds: number;
      }
    > = {};

    let newPeriodsCount = 0;
    let pdfsDownloaded = 0;
    let alreadyCurrentCount = 0;
    let partialPeriodsCount = 0;
    let errorsCount = 0;

    const concurrency = Math.max(1, Math.min(10, config.concurrency));
    console.log(`Starting monitor for ${tickers.length} ticker(s) with CONCURRENCY=${concurrency}`);

    const queue = [...tickers];
    const runStartTime = Date.now();

    async function worker() {
      while (queue.length > 0) {
        const ticker = queue.shift();
        if (!ticker) break;

        const tickerStartTime = Date.now();
        try {
          console.log(`\nProcessing ${ticker}...`);
          const data = await withTimeout(
            resolveLatestEarnings(ticker, true, 4, Boolean(options.backfillSlides)),
            180_000,
            `resolveLatestEarnings(${ticker})`
          );

          const stats = data.downloadStats || { transcript: 'MISSING', report: 'MISSING', slides: 'MISSING' };

          const downloaded: string[] = [];
          const existed: string[] = [];
          const missing: string[] = [];
          const errors: string[] = [];

          const mapStat = (stat: string, filename: string) => {
            if (stat === 'DOWNLOADED') downloaded.push(filename);
            else if (stat === 'EXISTED') existed.push(filename);
            else if (stat === 'DOWNLOAD_ERROR') errors.push(filename);
            else missing.push(filename);
          };

          mapStat(stats.transcript, 'transcript.pdf');
          mapStat(stats.report, 'report.pdf');
          if (stats.slides && stats.slides !== 'NOT_APPLICABLE') {
            mapStat(stats.slides, 'slides.pdf');
          }

          let tickerNewPdfs = 0;
          let anyQuarterUpdated = false;
          if (data.quartersProcessed && data.quartersProcessed.length > 0) {
            for (const q of data.quartersProcessed) {
              if (q.stats.transcript === 'DOWNLOADED') tickerNewPdfs++;
              if (q.stats.report === 'DOWNLOADED') tickerNewPdfs++;
              if (q.stats.slides === 'DOWNLOADED') tickerNewPdfs++;
              if (
                q.stats.transcript === 'DOWNLOADED' ||
                q.stats.report === 'DOWNLOADED' ||
                q.stats.slides === 'DOWNLOADED' ||
                q.mergedBuilt
              ) {
                anyQuarterUpdated = true;
              }
            }
          } else {
            tickerNewPdfs = downloaded.length;
            anyQuarterUpdated = downloaded.length > 0;
          }

          pdfsDownloaded += tickerNewPdfs;

          const tickerLocalDir = path.join(config.paths.data, ticker);
          if (options.inventory && anyQuarterUpdated) {
            if (fs.existsSync(tickerLocalDir)) {
              try {
                const folderName = config.gdrive.folderName || 'Earnings';
                execFileSync(
                  'rclone',
                  ['copy', tickerLocalDir, `gdrive:${folderName}/${ticker}`, '--include', '*.pdf', '--transfers', '4'],
                  { stdio: 'ignore', timeout: 120000 }
                );
                console.log(`[Google Drive] Synced ${ticker} quarters to gdrive:${folderName}/${ticker}`);
              } catch (syncErr: any) {
                console.warn(`[Google Drive] Incremental sync warning for ${ticker}: ${syncErr.message}`);
              }
            }
          }

          const hasCoreTwo =
            (stats.transcript === 'DOWNLOADED' || stats.transcript === 'EXISTED') &&
            (stats.report === 'DOWNLOADED' || stats.report === 'EXISTED');
          const hasSlides = stats.slides === 'DOWNLOADED' || stats.slides === 'EXISTED';

          const callDate =
            (data.earningsDate !== 'Unknown' ? data.earningsDate : undefined) ||
            gdriveSync.getCloudCallDate(ticker, data.period) ||
            undefined;

          if (hasCoreTwo) {
            const latestQuarter = data.quartersProcessed?.[0];
            const latestCoreUpdated = Boolean(
              latestQuarter &&
                (latestQuarter.stats.transcript === 'DOWNLOADED' ||
                  latestQuarter.stats.report === 'DOWNLOADED' ||
                  latestQuarter.mergedBuilt)
            );
            const latestMergedFilename = getMergedPdfFilename(ticker, data.period, callDate);
            const latestMergedPath = path.join(tickerLocalDir, data.period, latestMergedFilename);
            gdriveSync.syncLatestShowcase({
              ticker,
              period: data.period,
              callDate,
              localMergedPath: fs.existsSync(latestMergedPath) ? latestMergedPath : undefined,
              hasCoreTwo,
              useRclone: Boolean(options.inventory),
              forceOverwrite: latestCoreUpdated
            });
          }

          let status = 'UNKNOWN';
          if (hasCoreTwo) {
            const fileCountLabel = hasSlides ? '3/3' : '2/2 (no slides)';
            if (downloaded.length > 0 && existed.length === 0) {
              status = `NEW PERIOD [${fileCountLabel}]`;
              newPeriodsCount++;
            } else if (downloaded.length > 0) {
              status = `COMPLETE (UPDATED) [${fileCountLabel}]`;
              alreadyCurrentCount++;
            } else {
              status = `COMPLETE [${fileCountLabel}]`;
              alreadyCurrentCount++;
            }
          } else if (downloaded.length + existed.length > 0) {
            status = 'PARTIAL';
            partialPeriodsCount++;
          } else if (errors.length > 0) {
            status = 'ERROR';
            errorsCount++;
          } else {
            status = 'NEW PERIOD (EMPTY)';
            newPeriodsCount++;
          }

          summaryData[ticker] = {
            latest: data.period,
            callDate,
            status,
            downloaded,
            existed,
            missing,
            errors,
            elapsedSeconds: (Date.now() - tickerStartTime) / 1000
          };
        } catch (e: any) {
          console.error(`Failed monitoring ${ticker}`, e.message || e);
          summaryData[ticker] = {
            latest: 'Unknown',
            status: 'ERROR',
            downloaded: [],
            existed: [],
            missing: [],
            errors: [],
            fatalError: e.message,
            elapsedSeconds: (Date.now() - tickerStartTime) / 1000
          };
          errorsCount++;
        }
      }
    }

    const workers = Array(concurrency)
      .fill(null)
      .map(() => worker());
    await Promise.all(workers);

    await withTimeout(closeBrowser(), 15000, 'closeBrowser').catch(() => {});

    const runTotalSeconds = (Date.now() - runStartTime) / 1000;
    const runMinutes = Math.floor(runTotalSeconds / 60);
    const runRemainderSeconds = Math.round(runTotalSeconds % 60);

    console.log('\n========================================');
    console.log('EARNINGS PDF UPDATE');
    console.log('========================================\n');

    for (const ticker of tickers) {
      const s = summaryData[ticker];
      if (!s) continue;
      console.log(ticker);
      console.log(`Latest fiscal period: ${s.latest}`);
      console.log(`Status: ${s.status}`);

      if (s.fatalError) {
        console.log(`Error: ${s.fatalError}\n`);
        continue;
      }

      if (s.existed.length > 0) {
        console.log('Existing files:');
        s.existed.forEach((d) => console.log(`- ${d}: EXISTS`));
      } else {
        console.log('Existing files: 0');
      }

      if (s.downloaded.length > 0) {
        console.log('Downloaded files:');
        s.downloaded.forEach((d) => console.log(`- ${d}: DOWNLOADED`));
      } else {
        console.log('Downloaded files: 0');
      }

      if (s.missing.length > 0) {
        console.log('Missing/unavailable files:');
        s.missing.forEach((d) => console.log(`- ${d}: NOT_AVAILABLE`));
      } else {
        console.log('Missing/unavailable files: 0');
      }

      if (s.errors.length > 0) {
        console.log('Download errors:');
        s.errors.forEach((d) => console.log(`- ${d}: DOWNLOAD_ERROR`));
      } else {
        console.log('Download errors: 0');
      }

      console.log('');
    }

    console.log('========================================');
    console.log('TIMING METRICS');
    console.log('========================================\n');
    let totalProcessingTime = 0;
    for (const ticker of tickers) {
      const s = summaryData[ticker];
      if (!s) continue;
      const stat =
        s.status === 'ERROR' || s.fatalError ? 'ERROR' : s.status.includes('COMPLETE') ? 'CURRENT' : 'PARTIAL';
      const displayStatus = s.status === 'ERROR' ? 'ERROR' : s.status.includes('NEW') ? 'NEW' : stat;
      console.log(`${ticker.padEnd(6)} ${s.latest.padEnd(10)} ${displayStatus.padEnd(9)} ${s.elapsedSeconds.toFixed(1)}s`);
      totalProcessingTime += s.elapsedSeconds;
    }

    console.log('\nPerformance:');
    console.log(`Total runtime: ${runMinutes}m ${runRemainderSeconds}s`);
    console.log(`Tickers: ${tickers.length}`);
    console.log(`Concurrency: ${concurrency}`);
    const average = tickers.length > 0 ? (totalProcessingTime / tickers.length).toFixed(1) : '0';
    console.log(`Average processing time: ${average}s`);

    console.log('\n========================================');
    console.log('SUMMARY');
    console.log('========================================\n');
    console.log(`Tickers checked: ${tickers.length}`);
    console.log(`New periods found: ${newPeriodsCount}`);
    console.log(`PDFs downloaded: ${pdfsDownloaded}`);
    console.log(`Already current: ${alreadyCurrentCount}`);
    console.log(`Partial periods: ${partialPeriodsCount}`);
    console.log(`Errors: ${errorsCount}`);
    console.log('');

    // Append manually checked tickers to tickers.txt if they succeeded
    if (options.tickers) {
      const successfulTickers = tickers.filter((t) => summaryData[t] && summaryData[t].status !== 'ERROR');
      if (successfulTickers.length > 0) {
        try {
          const existingContent = fs.existsSync('tickers.txt') ? fs.readFileSync('tickers.txt', 'utf8') : '';
          const existingTickers = new Set(parseTickers(existingContent));
          const toAdd = successfulTickers.filter((t) => !existingTickers.has(t.toUpperCase()));
          if (toAdd.length > 0) {
            const appendStr =
              (existingContent.endsWith('\n') || existingContent === '' ? '' : '\n') +
              toAdd.map((t) => t.toUpperCase()).join('\n') +
              '\n';
            fs.appendFileSync('tickers.txt', appendStr);
            console.log(`[Auto-Save] Added new ticker(s) to tickers.txt: ${toAdd.join(', ')}\n`);
          }
        } catch (e) {
          console.error('[Auto-Save] Failed to append to tickers.txt', e);
        }
      }
    }


    const isManualTickerRun = Boolean(options.tickers && options.tickers.trim().length > 0);
    const summaryList: TickerSummaryEntry[] = [];
    for (const ticker of tickers) {
      const s = summaryData[ticker];
      if (!s) continue;
      if (s.downloaded.length === 0 && !(isManualTickerRun && s.existed.length > 0)) continue;
      const mergedFilename = getMergedPdfFilename(ticker, s.latest, s.callDate);
      const mergedPath = path.join(config.paths.data, ticker, s.latest, mergedFilename);
      const driveState = gdriveSync.isEnabled() ? gdriveSync.isPeriodCompleteOrSettled(ticker, s.latest, false) : null;
      const hasMerged = fs.existsSync(mergedPath) || Boolean(driveState?.hasMerged);
      summaryList.push({
        ticker,
        period: s.latest,
        callDate: s.callDate,
        status: s.status,
        downloaded: s.downloaded,
        existed: s.existed,
        missing: s.missing,
        hasMerged,
        manualRequest: isManualTickerRun
      });
    }

    try {
      fs.writeFileSync('run_summary.json', JSON.stringify(summaryList, null, 2), 'utf8');
    } catch (e: any) {
      console.error('Failed writing run_summary.json:', e.message || e);
    }

    const dt = new Date().toISOString().replace('T', ' ').split('.')[0];
    console.log('========================================');
    console.log('RUN COMPLETED');
    console.log('========================================');
    console.log(`Finished: ${dt}`);
    process.exit(0);
  });


program
  .command('notify-telegram')
  .description('Send Telegram notification based on run_summary.json')
  .action(async () => {
    if (!fs.existsSync('run_summary.json')) {
      console.log('No run_summary.json found.');
      return;
    }
    try {
      const data: TickerSummaryEntry[] = JSON.parse(fs.readFileSync('run_summary.json', 'utf8'));
      const message = formatTelegramMessage(data);
      if (!message) {
        console.log('No new or updated earnings to notify.');
        return;
      }
      const ok = await sendTelegramMessage(message);
      if (ok) {
        console.log('Telegram notification sent successfully!');
      } else {
        console.log('Telegram notification skipped or failed.');
      }
    } catch (e: any) {
      console.error('Error during Telegram notification:', e.message || e);
    }
  });

program
  .command('update-calendar')
  .description('Fetch upcoming 7-day earnings from Nasdaq and save to calendar.txt')
  .option('-o, --output <path>', 'Output file path', 'calendar.txt')
  .action(async (opts: { output: string }) => {
    try {
      console.log('Generating earnings calendar for tracked tickers...');
      const text = await generateEarningsCalendar('tickers.txt');
      if (text === null) {
        console.warn('[Calendar] All Nasdaq requests failed or timed out — keeping existing calendar.txt untouched.');
      } else {
        fs.writeFileSync(opts.output, text, 'utf8');
        console.log('Earnings calendar generated and written to ' + opts.output);
        console.log(text);
      }
    } catch (e: any) {
      console.error('Failed to generate earnings calendar:', e.message || e);
    }
    process.exit(0);
  });

program
  .command('daily-news')
  .description('Generate daily global & markets news briefing (PDF + Telegram HTML) using free Gemini API tier')
  .option('-o, --out-dir <dir>', 'Output directory for PDF and Telegram HTML', path.resolve(process.cwd(), 'output', 'daily_news'))
  .option('--skip-telegram', 'Do not send Telegram message directly')
  .option('--mock', 'Use live RSS feeds with a mock Russian briefing instead of calling Gemini API or Telegram')
  .action(async (opts: { outDir: string; skipTelegram?: boolean; mock?: boolean }) => {
    let exitCode = 0;
    try {
      const result = await runDailyNews({
        outDir: path.resolve(opts.outDir),
        skipTelegram: Boolean(opts.skipTelegram),
        mock: Boolean(opts.mock)
      });
      console.log(
        `[Daily News] Complete: model=${result.modelUsed}, feeds=${result.feedsSucceeded}, items=${result.itemsFetched}, calendar=${result.calendarCount}, articles=${result.articleCount}, pages=${result.pageCount}, pdf=${result.pdfPath}`
      );
    } catch (e: any) {
      console.error('[Daily News] Failed:', e?.message || e);
      exitCode = 1;
    } finally {
      await withTimeout(closeBrowser(), 15000, 'closeBrowser').catch(() => {});
    }
    process.exit(exitCode);
  });

program
  .command('weekly-news')
  .description('Generate Sunday weekly recap briefing (PDF + Telegram HTML) using archive PDFs, RSS, and next-week macro calendar')
  .option('-o, --out-dir <dir>', 'Output directory for PDF and Telegram HTML', path.resolve(process.cwd(), 'output', 'weekly_news'))
  .option('-a, --archive-dir <dir>', 'Directory containing past week YYYY-MM-DD - Daily News.pdf files')
  .option('--skip-telegram', 'Do not send Telegram message directly')
  .option('--mock', 'Use live RSS & calendar with a mock Russian recap instead of calling Gemini API or Telegram')
  .action(async (opts: { outDir: string; archiveDir?: string; skipTelegram?: boolean; mock?: boolean }) => {
    let exitCode = 0;
    try {
      const result = await runWeeklyNews({
        outDir: path.resolve(opts.outDir),
        archiveDir: opts.archiveDir ? path.resolve(opts.archiveDir) : undefined,
        skipTelegram: Boolean(opts.skipTelegram),
        mock: Boolean(opts.mock)
      });
      console.log(
        `[Weekly News] Complete: model=${result.modelUsed}, archives=${result.archiveCount ?? 0}, feeds=${result.feedsSucceeded}, items=${result.itemsFetched}, calendar=${result.calendarCount}, articles=${result.articleCount}, pages=${result.pageCount}, pdf=${result.pdfPath}`
      );
    } catch (e: any) {
      console.error('[Weekly News] Failed:', e?.message || e);
      exitCode = 1;
    } finally {
      await withTimeout(closeBrowser(), 15000, 'closeBrowser').catch(() => {});
    }
    process.exit(exitCode);
  });

program
  .command('send-telegram-file')
  .description('Send an HTML-formatted Telegram message from a UTF-8 file')
  .requiredOption('-f, --file <path>', 'Path to UTF-8 HTML message file')
  .action(async (opts: { file: string }) => {
    const filePath = path.resolve(opts.file);
    if (!fs.existsSync(filePath)) {
      console.error(`[Telegram] Message file not found: ${filePath}`);
      process.exit(1);
    }
    const text = fs.readFileSync(filePath, 'utf8').trim();
    if (!text) {
      console.error(`[Telegram] Message file is empty: ${filePath}`);
      process.exit(1);
    }
    const ok = await sendTelegramMessage(text);
    if (ok) {
      console.log('[Telegram] Daily news message sent successfully!');
      process.exit(0);
    } else {
      console.error('[Telegram] Failed to send daily news message.');
      process.exit(1);
    }
  });

program.parse(process.argv);
