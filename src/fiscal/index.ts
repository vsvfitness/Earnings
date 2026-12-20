import { Page } from 'playwright';
import { getBrowserContext, takeScreenshot, saveHtml } from '../browserUtils';
import { logger } from '../logger';
import { config } from '../config';
import { gdriveSync, normalizePeriodName } from '../gdrive';
import { fetchSlidesAndReportFallback, validatePdfFile } from '../slides';
import { buildMergedQuarterPdf, getMergedPdfFilename } from '../merger';
import { normalizeDateToYMD } from '../dateUtils';
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';

export interface QuarterProcessResult {
  period: string;
  callDate: string;
  stats: {
    transcript: 'DOWNLOADED' | 'EXISTED' | 'MISSING' | 'DOWNLOAD_ERROR';
    report: 'DOWNLOADED' | 'EXISTED' | 'MISSING' | 'DOWNLOAD_ERROR';
    slides: 'DOWNLOADED' | 'EXISTED' | 'MISSING' | 'DOWNLOAD_ERROR' | 'NOT_APPLICABLE';
  };
  mergedBuilt: boolean;
}

export interface EarningsData {
  companyName: string;
  ticker: string;
  period: string;
  earningsDate: string;
  exchange?: string;
  fiscalUrl?: string;
  sources: {
    transcript?: string;
    report?: string;
    presentation?: string;
  };
  downloadStats?: {
    transcript: 'DOWNLOADED' | 'EXISTED' | 'MISSING' | 'DOWNLOAD_ERROR';
    report: 'DOWNLOADED' | 'EXISTED' | 'MISSING' | 'DOWNLOAD_ERROR';
    slides?: 'DOWNLOADED' | 'EXISTED' | 'MISSING' | 'DOWNLOAD_ERROR' | 'NOT_APPLICABLE';
  };
  quartersProcessed?: QuarterProcessResult[];
  gdriveUploaded?: string[];
}

export function migrateLegacyQuarterFoldersForTicker(tickerDir: string) {
  if (!fs.existsSync(tickerDir)) return;
  try {
    const entries = fs.readdirSync(tickerDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const norm = normalizePeriodName(entry.name);
      if (norm !== entry.name) {
        const oldPath = path.join(tickerDir, entry.name);
        const newPath = path.join(tickerDir, norm);
        if (!fs.existsSync(newPath)) {
          fs.renameSync(oldPath, newPath);
        } else {
          for (const f of fs.readdirSync(oldPath)) {
            const srcFile = path.join(oldPath, f);
            const dstFile = path.join(newPath, f);
            if (!fs.existsSync(dstFile)) {
              fs.renameSync(srcFile, dstFile);
            } else {
              fs.unlinkSync(srcFile);
            }
          }
          try {
            fs.rmdirSync(oldPath);
          } catch {}
        }
      }
    }
  } catch {}
}

export async function resolveLatestEarnings(
  ticker: string,
  download: boolean = false,
  minQuarters: number = 4,
  backfillSlides: boolean = false
): Promise<EarningsData> {
  return await resolveViaBrowser(ticker, download, minQuarters, backfillSlides);
}

async function resolveViaBrowser(
  ticker: string,
  download: boolean,
  minQuarters: number = 4,
  backfillSlides: boolean = false
): Promise<EarningsData> {
  const context = await getBrowserContext();
  const page = await context.newPage();

  // Abort heavy media & third-party ad/auth scripts on StockAnalysis text pages to prevent timeouts and CSP frame errors
  await page.route('**/*', (route) => {
    const req = route.request();
    const type = req.resourceType();
    const url = req.url().toLowerCase();
    if (
      ['image', 'font', 'media'].includes(type) ||
      url.includes('accounts.google.com') ||
      url.includes('googlesyndication.com') ||
      url.includes('googletagmanager.com') ||
      url.includes('doubleclick.net') ||
      url.includes('adtrafficquality.google') ||
      url.includes('google-analytics.com') ||
      url.includes('clarity.ms') ||
      url.includes('amazon-adsystem.com') ||
      url.includes('facebook.net')
    ) {
      route.abort();
    } else {
      route.continue();
    }
  });

  const gotoWithRetry = async (targetUrl: string, timeoutMs: number = 25000) => {
    let lastErr: any;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        return await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
      } catch (err: any) {
        lastErr = err;
        logger.warn(`[Retry ${attempt}/3] page.goto timeout/error for ${targetUrl}: ${err.message}`);
        if (attempt < 3) {
          await page.waitForTimeout(1500 * attempt).catch(() => {});
        }
      }
    }
    throw lastErr;
  };

  try {
    logger.step(`Resolving ${ticker} via StockAnalysis`);

    let queryTicker = ticker.toUpperCase();
    let aliasExchange = '';

    // 1. Check explicit alias map (e.g. GOOG -> GOOGL)
    const aliasPath = path.resolve(process.cwd(), 'fiscal_aliases.json');
    if (fs.existsSync(aliasPath)) {
      try {
        const aliases = JSON.parse(fs.readFileSync(aliasPath, 'utf8'));
        if (aliases[ticker]) {
          queryTicker = aliases[ticker].ticker || ticker;
          aliasExchange = aliases[ticker].exchange || '';
          logger.info(`Alias mapped: ${ticker} -> ${queryTicker}`);
        }
      } catch {}
    }

    // 2. Check company map cache
    const mapPath = path.resolve(process.cwd(), 'stockanalysis_company_map.json');
    let companyMap: Record<string, { baseUrl: string; companyName: string; exchange: string }> = {};
    if (fs.existsSync(mapPath)) {
      try {
        companyMap = JSON.parse(fs.readFileSync(mapPath, 'utf8'));
      } catch {}
    }

    let baseUrl = '';
    let companyName = ticker;
    let exchange = aliasExchange || 'US';

    if (companyMap[ticker]) {
      baseUrl = companyMap[ticker].baseUrl;
      companyName = companyMap[ticker].companyName;
      exchange = companyMap[ticker].exchange;
      logger.info(`Loaded cached URL for ${ticker}: ${baseUrl}`);
    } else {
      // 3. Search via StockAnalysis API
      logger.info(`Searching StockAnalysis for ${queryTicker}...`);
      const searchUrl = `https://stockanalysis.com/api/search?q=${encodeURIComponent(queryTicker)}`;
      await gotoWithRetry(searchUrl, 20000);

      let searchData: any[] = [];
      try {
        const text = await page.evaluate(() => document.body.innerText);
        const parsed = JSON.parse(text);
        searchData = parsed.data || parsed || [];
      } catch {}

      const exactMatches = searchData.filter((item: any) => {
        const sym = (item.s || '').split('/')[1] || item.s || '';
        return sym.toUpperCase() === queryTicker || item.id?.toUpperCase() === queryTicker;
      });

      let chosen = exactMatches.find((item: any) => item.t === 's') || exactMatches[0];
      if (!chosen && searchData.length > 0) {
        chosen = searchData.find((item: any) => (item.s || '').toUpperCase().includes(queryTicker)) || searchData[0];
      }

      if (chosen) {
        companyName = chosen.n || ticker;
        if (chosen.t === 's') {
          baseUrl = `https://stockanalysis.com/stocks/${chosen.s.toLowerCase()}/`;
          exchange = 'US';
        } else {
          baseUrl = `https://stockanalysis.com/quote/${chosen.s}/`;
          exchange = (chosen.s || '').split('/')[0].toUpperCase();
        }
      } else {
        baseUrl = `https://stockanalysis.com/stocks/${queryTicker.toLowerCase()}/`;
        exchange = 'US';
      }

      // Concurrency-safe save to cache
      try {
        const latestMap = fs.existsSync(mapPath) ? JSON.parse(fs.readFileSync(mapPath, 'utf8')) : {};
        latestMap[ticker] = { baseUrl, companyName, exchange };
        fs.writeFileSync(mapPath, JSON.stringify(latestMap, null, 2));
      } catch {}
    }

    logger.info(`Resolved ${ticker} to ${companyName} (${exchange})`);

    // 4. Load Transcripts listing page (with automatic primary-exchange fallback for ADRs)
    logger.step(`Checking earnings transcripts for ${ticker} (target: ${minQuarters} quarters)`);
    let transcriptsUrl = `${baseUrl}transcripts/`;
    let tListRes = await gotoWithRetry(transcriptsUrl, 25000);

    if (tListRes && tListRes.status() === 404) {
      logger.info(`US ADR transcripts returned 404 for ${ticker}; checking primary exchange listing for "${companyName}"...`);
      const fallbackSearchUrl = `https://stockanalysis.com/api/search?q=${encodeURIComponent(companyName)}`;
      await gotoWithRetry(fallbackSearchUrl, 20000);
      let altListings: any[] = [];
      try {
        const txt = await page.evaluate(() => document.body.innerText);
        const parsed = JSON.parse(txt);
        altListings = (parsed.data || parsed || []).filter((item: any) => item.t !== 's' && item.s);
      } catch {}

      let foundAlt = false;
      for (const alt of altListings.slice(0, 4)) {
        const candidateBase = `https://stockanalysis.com/quote/${alt.s}/`;
        const candidateTranscripts = `${candidateBase}transcripts/`;
        const altRes = await gotoWithRetry(candidateTranscripts, 20000);
        if (altRes && altRes.status() === 200) {
          baseUrl = candidateBase;
          exchange = String(alt.s).split('/')[0].toUpperCase();
          transcriptsUrl = candidateTranscripts;
          tListRes = altRes;
          foundAlt = true;
          logger.info(`Switched ${ticker} to primary listing: ${baseUrl} (${exchange})`);
          try {
            const latestMap = fs.existsSync(mapPath) ? JSON.parse(fs.readFileSync(mapPath, 'utf8')) : {};
            latestMap[ticker] = { baseUrl, companyName, exchange };
            fs.writeFileSync(mapPath, JSON.stringify(latestMap, null, 2));
          } catch {}
          break;
        }
      }

      if (!foundAlt) {
        throw new Error(`TICKER_NOT_FOUND: Company transcripts page not found at ${transcriptsUrl}`);
      }
    }

    await page.waitForTimeout(800);

    const transcriptRows = await page.evaluate(() => {
      const allAnchors = Array.from(document.querySelectorAll('a'));
      const results: Array<{ href: string; text: string; callDateRaw: string }> = [];

      for (const a of allAnchors) {
        const href = a.getAttribute('href') || '';
        if (!href.includes('/transcripts/') || href.endsWith('/transcripts/')) continue;
        const text = a.innerText.trim().replace(/\s+/g, ' ');

        let callDateRaw = '';
        const tr = a.closest('tr');
        if (tr) {
          const timeEl = tr.querySelector('time');
          if (timeEl) {
            callDateRaw = timeEl.getAttribute('datetime') || timeEl.innerText.trim();
          } else {
            for (const td of Array.from(tr.querySelectorAll('td'))) {
              const txt = td.innerText.trim();
              if (
                /(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{1,2},?\s+20\d\d/i.test(txt) ||
                /\b20\d\d-\d{2}-\d{2}\b/.test(txt)
              ) {
                callDateRaw = txt;
                break;
              }
            }
          }
        }
        if (!callDateRaw) {
          const container = a.closest('li, div.flex, div.grid, article');
          if (container) {
            const timeEl = container.querySelector('time');
            if (timeEl) {
              callDateRaw = timeEl.getAttribute('datetime') || (timeEl as HTMLElement).innerText || timeEl.textContent || '';
            } else {
              const cText = (container as HTMLElement).innerText || container.textContent || '';
              const m = cText.match(
                /(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{1,2},?\s+20\d\d/i
              );
              if (m) callDateRaw = m[0];
            }
          }
        }

        results.push({ href, text, callDateRaw });
      }

      return results;
    });

    if (transcriptRows.length === 0) {
      throw new Error(`NO_TRANSCRIPTS_FOUND: No earnings call transcripts found for ${ticker}`);
    }

    // Deduplicate and collect up to minQuarters unique Qx YYYY items
    const targetQuarters: Array<{ href: string; text: string; periodName: string; callDateRaw: string }> = [];
    const seenPeriods = new Set<string>();

    for (const row of transcriptRows) {
      const qMatch = (row.text + ' ' + row.href).match(/Q([1-4])[-_\s]*(20\d\d)/i);
      if (!qMatch) continue;
      const periodName = `${qMatch[2]} Q${qMatch[1]}`;
      if (seenPeriods.has(periodName)) continue;
      seenPeriods.add(periodName);
      targetQuarters.push({
        href: row.href,
        text: row.text,
        periodName,
        callDateRaw: row.callDateRaw
      });
      if (targetQuarters.length >= minQuarters) break;
    }

    if (targetQuarters.length === 0) {
      const first = transcriptRows[0];
      targetQuarters.push({
        href: first.href,
        text: first.text,
        periodName: 'Latest',
        callDateRaw: first.callDateRaw
      });
    }

    const latestQ = targetQuarters[0];
    const latestCallDate =
      normalizeDateToYMD(latestQ.callDateRaw) || gdriveSync.getCloudCallDate(ticker, latestQ.periodName) || 'Unknown';

    logger.step(`Found ${targetQuarters.length} quarter(s) for ${ticker}: ${targetQuarters.map((q) => q.periodName).join(', ')}`);

    const result: EarningsData = {
      companyName,
      exchange,
      fiscalUrl: latestQ.href,
      ticker,
      period: latestQ.periodName,
      earningsDate: latestCallDate,
      sources: {},
      downloadStats: {
        transcript: 'MISSING',
        report: 'MISSING',
        slides: 'MISSING'
      },
      quartersProcessed: [],
      gdriveUploaded: []
    };

    if (download) {
      const tickerDir = path.join(config.paths.data, ticker);
      migrateLegacyQuarterFoldersForTicker(tickerDir);

      for (let qIdx = 0; qIdx < targetQuarters.length; qIdx++) {
        const qItem = targetQuarters[qIdx];
        const isLatest = qIdx === 0;
        const periodName = qItem.periodName;
        const tHref = qItem.href;

        let qCallDate: string | null =
          normalizeDateToYMD(qItem.callDateRaw) || gdriveSync.getCloudCallDate(ticker, periodName) || null;

        const periodDir = path.join(tickerDir, periodName);
        fs.mkdirSync(periodDir, { recursive: true });

        const transcriptPath = path.join(periodDir, 'transcript.pdf');
        const reportPath = path.join(periodDir, 'report.pdf');
        const slidesPath = path.join(periodDir, 'slides.pdf');

        const driveState = gdriveSync.isEnabled()
          ? gdriveSync.isPeriodCompleteOrSettled(ticker, periodName, isLatest, backfillSlides)
          : {
              complete3: false,
              settled2: false,
              hasTranscript: false,
              hasReport: false,
              hasSlides: false,
              hasMerged: false
            };

        const qStats: QuarterProcessResult['stats'] = {
          transcript: 'MISSING',
          report: 'MISSING',
          slides: isLatest ? 'MISSING' : 'NOT_APPLICABLE'
        };

        const localReportCorrupt = fs.existsSync(reportPath) && !validatePdfFile(reportPath, 3);
        if (localReportCorrupt) {
          logger.warn(`Local report.pdf in ${ticker}/${periodName} is invalid (< 3 pages). Removing...`);
          try {
            fs.unlinkSync(reportPath);
          } catch {}
          try {
            const folderName = config.gdrive.folderName || 'Earnings';
            execFileSync('rclone', ['deletefile', `gdrive:${folderName}/${ticker}/${periodName}/report.pdf`], {
              stdio: 'ignore',
              timeout: 20000
            });
          } catch {}
        }

        if (!localReportCorrupt && (driveState.complete3 || driveState.settled2)) {
          logger.info(`[Google Drive] ${ticker} / ${periodName} already synced — fast skip.`);
          qStats.transcript = 'EXISTED';
          qStats.report = 'EXISTED';
          qStats.slides = isLatest ? (driveState.hasSlides ? 'EXISTED' : 'MISSING') : 'NOT_APPLICABLE';
          result.quartersProcessed!.push({
            period: periodName,
            callDate: qCallDate || 'Unknown',
            stats: qStats,
            mergedBuilt: false
          });
          if (isLatest) {
            result.downloadStats = { ...qStats };
            if (qCallDate) result.earningsDate = qCallDate;
          }
          continue;
        }

        logger.step(`Processing ${ticker} / ${periodName} (${qIdx + 1}/${targetQuarters.length})`);

        // 5. Transcript PDF
        if (driveState.hasTranscript || validatePdfFile(transcriptPath)) {
          if (isLatest) result.sources.transcript = transcriptPath;
          qStats.transcript = 'EXISTED';
        } else {
          logger.info(`Generating Transcript PDF for ${ticker} / ${periodName}...`);
          try {
            const transcriptFullUrl = new URL(tHref, 'https://stockanalysis.com').href;
            await gotoWithRetry(transcriptFullUrl, 30000);
            await page.waitForTimeout(1000);

            if (!qCallDate) {
              try {
                const pageDateRaw = await page.evaluate(() => {
                  const metaTime =
                    document.querySelector('meta[property="article:published_time"]')?.getAttribute('content') ||
                    document.querySelector('meta[name="date"]')?.getAttribute('content');
                  if (metaTime) return metaTime;

                  const timeEl = document.querySelector('time');
                  if (timeEl) {
                    const dt =
                      timeEl.getAttribute('datetime') || (timeEl as HTMLElement).innerText || timeEl.textContent || '';
                    if (dt) return dt;
                  }

                  const scripts = Array.from(document.querySelectorAll('script[type="application/ld+json"]'));
                  for (const s of scripts) {
                    try {
                      const d = JSON.parse(s.textContent || '{}');
                      if (d.datePublished) return String(d.datePublished);
                      if (d.uploadDate) return String(d.uploadDate);
                    } catch {}
                  }

                  const h1 = document.querySelector('h1');
                  if (h1 && h1.parentElement) {
                    const pText = (h1.parentElement as HTMLElement).innerText || h1.parentElement.textContent || '';
                    const m = pText.match(
                      /(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{1,2},?\s+20\d\d/i
                    );
                    if (m) return m[0];
                  }
                  return '';
                });

                const normPageDate = normalizeDateToYMD(pageDateRaw);
                if (normPageDate) {
                  qCallDate = normPageDate;
                  logger.info(`Extracted call date from transcript detail page: ${normPageDate}`);
                }
              } catch {}
            }

            await page.addStyleTag({
              content: `
                header, nav, footer, #search-header, [id*="sidebar"], .banner, .ad-banner {
                  display: none !important;
                }
                body {
                  background: #ffffff !important;
                  color: #000000 !important;
                }
              `
            });

            await page.pdf({
              path: transcriptPath,
              format: 'A4',
              margin: { top: '15mm', bottom: '15mm', left: '15mm', right: '15mm' }
            });

            if (validatePdfFile(transcriptPath)) {
              const stats = fs.statSync(transcriptPath);
              logger.info(`[OK] Transcript downloaded for ${periodName} (${stats.size} bytes).`);
              if (isLatest) result.sources.transcript = transcriptPath;
              qStats.transcript = 'DOWNLOADED';
            } else {
              throw new Error('Generated transcript PDF failed validation');
            }
          } catch (e: any) {
            logger.error(`Failed to download Transcript for ${periodName}: ${e.message}`);
            qStats.transcript = 'DOWNLOAD_ERROR';
          }
        }

        // 6. Report PDF (Official SEC EDGAR 10-Q/10-K/20-F/40-F or EX-99.1 earnings release)
        let needSecReportFallback = false;
        if (driveState.hasReport || validatePdfFile(reportPath, 3)) {
          if (isLatest) result.sources.report = reportPath;
          qStats.report = 'EXISTED';
        } else {
          if (fs.existsSync(reportPath)) {
            logger.warn(`Existing report.pdf in ${periodName} failed validation (< 3 pages). Refetching from SEC EDGAR...`);
            try {
              fs.unlinkSync(reportPath);
            } catch {}
            try {
              const folderName = config.gdrive.folderName || 'Earnings';
              execFileSync('rclone', ['deletefile', `gdrive:${folderName}/${ticker}/${periodName}/report.pdf`], {
                stdio: 'ignore',
                timeout: 20000
              });
            } catch {}
          }
          needSecReportFallback = true;
        }

        // 7. Slides PDF via Corporate IR (only fetched for latest quarter; historical quarters skip IR slides)
        let needSlides = false;
        if (isLatest) {
          if (driveState.hasSlides || validatePdfFile(slidesPath, 5)) {
            result.sources.presentation = slidesPath;
            qStats.slides = 'EXISTED';
          } else {
            if (fs.existsSync(slidesPath)) {
              try {
                fs.unlinkSync(slidesPath);
              } catch {}
            }
            needSlides = true;
          }
        }

        if (needSlides || needSecReportFallback) {
          const extra = await fetchSlidesAndReportFallback({
            context,
            ticker,
            periodName,
            periodDir,
            stockAnalysisBaseUrl: baseUrl,
            needSlides,
            needReportFallback: needSecReportFallback,
            targetCallDate: qCallDate
          });

          if (needSlides) {
            qStats.slides = extra.slidesResult;
            if (extra.slidesResult === 'DOWNLOADED' && isLatest) {
              result.sources.presentation = slidesPath;
            }
          }

          if (needSecReportFallback && extra.reportFallbackResult) {
            qStats.report = extra.reportFallbackResult;
            if (extra.reportFallbackResult === 'DOWNLOADED' && isLatest) {
              result.sources.report = reportPath;
            }
          }
        }

        // 8. Build or update combined All-in-One PDF (_<TICKER> - <Period> (<CallDate>).pdf) strictly from Transcript + Report
        const anyNewCoreDownloaded =
          qStats.transcript === 'DOWNLOADED' || qStats.report === 'DOWNLOADED';

        const mergedFilename = getMergedPdfFilename(ticker, periodName, qCallDate);
        const mergedPath = path.join(periodDir, mergedFilename);
        let mergedBuilt = false;

        if (anyNewCoreDownloaded || !driveState.hasMerged || (!gdriveSync.isEnabled() && !validatePdfFile(mergedPath))) {
          gdriveSync.pullCloudSourcesForMergeIfNeeded(ticker, periodName, periodDir);
          const mergeRes = await buildMergedQuarterPdf(
            ticker,
            periodName,
            periodDir,
            anyNewCoreDownloaded,
            qCallDate,
            true
          );
          if (mergeRes.status === 'CREATED' || mergeRes.status === 'UPDATED') {
            mergedBuilt = true;
            logger.info(
              `[OK] Built merged package "${mergeRes.mergedName}" (${mergeRes.partsCount} source files combined).`
            );
          }
        }

        // 9. Upload any local PDFs for this period to Google Drive (if direct API mode is configured)
        if (gdriveSync.isEnabled() && gdriveSync.canDirectUpload()) {
          const effectiveMergedName = getMergedPdfFilename(ticker, periodName, qCallDate);
          for (const fname of ['transcript.pdf', 'report.pdf', 'slides.pdf', effectiveMergedName]) {
            const fpath = path.join(periodDir, fname);
            if (validatePdfFile(fpath)) {
              const up = await gdriveSync.uploadPdfIfMissing(ticker, periodName, fname, fpath);
              if (up === 'UPLOADED') {
                result.gdriveUploaded!.push(`${periodName}/${fname}`);
                logger.info(`[Google Drive] Uploaded ${ticker}/${periodName}/${fname}`);
              }
            }
          }
        }

        result.quartersProcessed!.push({
          period: periodName,
          callDate: qCallDate || 'Unknown',
          stats: qStats,
          mergedBuilt
        });

        if (isLatest) {
          result.downloadStats = { ...qStats };
          if (qCallDate) result.earningsDate = qCallDate;
        }
      }
    }

    await page.close();
    return result;
  } catch (error) {
    logger.error(`Browser automation failed for ${ticker}`, error);
    await takeScreenshot(page, 'stockanalysis_error').catch(() => {});
    await saveHtml(page, 'stockanalysis_error').catch(() => {});
    await page.close().catch(() => {});
    throw error;
  }
}
