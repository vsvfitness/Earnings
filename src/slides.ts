import { BrowserContext } from 'playwright';
import dns from 'dns';
import fs from 'fs';
import path from 'path';
import { config } from './config';
import { logger } from './logger';
import { withTimeout } from './browserUtils';

const KNOWN_IR_URLS: Record<string, string> = {
  META: 'https://investor.atmeta.com/investor-events/default.aspx',
  GOOGL: 'https://abc.xyz/investor/',
  GOOG: 'https://abc.xyz/investor/',
  ADBE: 'https://www.adobe.com/investor-relations.html',
  AMZN: 'https://ir.aboutamazon.com/quarterly-results/default.aspx',
  APP: 'https://investors.applovin.com/',
  TOST: 'https://investors.toasttab.com/financials/quarterly-results/default.aspx',
  PLTR: 'https://investors.palantir.com/financials/quarterly-results',
  NFLX: 'https://ir.netflix.net/financials/quarterly-earnings/default.aspx',
  RDDT: 'https://investor.redditinc.com/overview/default.aspx',
  COIN: 'https://investor.coinbase.com/financials/quarterly-results/default.aspx',
  AXON: 'https://investor.axon.com/',
  FOUR: 'https://investors.shift4.com/',
  GEV: 'https://www.gevernova.com/investors',
  WIX: 'https://investors.wix.com/',
  DECK: 'https://ir.deckers.com/news-events/presentations',
  IBM: 'https://www.ibm.com/investor',
  RH: 'https://ir.rh.com/',
  NVO: 'https://www.novonordisk.com/investors.html',
  LULU: 'https://corporate.lululemon.com/investors',
  NKE: 'https://investors.nike.com/',
  KKR: 'https://ir.kkr.com/',
  LEN: 'https://investors.lennar.com/events-and-presentations',
  AXP: 'https://ir.americanexpress.com/'
};

let cikMapPromise: Promise<Record<string, string>> | null = null;
let lastSecReqTime = 0;
let secThrottleChain: Promise<void> = Promise.resolve();

const IR_MAP_PATH = path.resolve(process.cwd(), 'ir_sources_map.json');

interface IrCacheEntry {
  domain?: string;
  irUrl?: string;
  checkedAt?: string;
}

function loadIrMap(): Record<string, IrCacheEntry> {
  if (!fs.existsSync(IR_MAP_PATH)) return {};
  try {
    return JSON.parse(fs.readFileSync(IR_MAP_PATH, 'utf8'));
  } catch {
    return {};
  }
}

function saveIrMap(map: Record<string, IrCacheEntry>) {
  try {
    fs.writeFileSync(IR_MAP_PATH, JSON.stringify(map, null, 2));
  } catch {}
}

function upsertIrMap(upper: string, patch: Partial<IrCacheEntry>) {
  const fresh = loadIrMap();
  const prev = fresh[upper] || {};
  fresh[upper] = { ...prev, ...patch };
  saveIrMap(fresh);
}

const MULTI_PART_PUBLIC_SUFFIXES = new Set(['co.uk', 'com.br', 'com.au', 'co.jp', 'co.il', 'com.mx', 'com.sg', 'co.kr']);

function getRegistrableDomain(hostname: string): string {
  const clean = hostname.trim().toLowerCase().replace(/^www\./i, '');
  const parts = clean.split('.').filter(Boolean);
  if (parts.length <= 2) return clean;
  const lastTwo = parts.slice(-2).join('.');
  if (MULTI_PART_PUBLIC_SUFFIXES.has(lastTwo) && parts.length >= 3) {
    return parts.slice(-3).join('.');
  }
  return lastTwo;
}

function isLikelyIrUrl(urlStr: string): boolean {
  try {
    const parsed = new URL(urlStr);
    const host = parsed.hostname.toLowerCase();
    const pathname = parsed.pathname.toLowerCase();
    if (/^(investor|investors|ir|isrg)\./i.test(host)) return true;
    if (/investor|shareholder|earnings|quarterly|financial|presentation/i.test(pathname)) return true;
    return false;
  } catch {
    return false;
  }
}

export function validatePdfFile(destPath: string, minPages = 1): boolean {
  if (!fs.existsSync(destPath)) return false;
  try {
    const stats = fs.statSync(destPath);
    if (stats.size < 1024) return false;
    const fd = fs.openSync(destPath, 'r');
    const buf = Buffer.alloc(2048);
    const bytesRead = fs.readSync(fd, buf, 0, 2048, 0);
    fs.closeSync(fd);
    if (buf.subarray(0, 5).toString('utf8') !== '%PDF-') return false;

    const sampleStr = buf.subarray(0, bytesRead).toString('latin1');
    if (
      sampleStr.includes('stockanalysis.com') ||
      sampleStr.includes('Undeclared Automated Tool') ||
      sampleStr.includes('Robot or human?')
    ) {
      return false;
    }

    if (minPages > 1) {
      const fileBytes = fs.readFileSync(destPath);
      const matches = fileBytes.toString('latin1').match(/\/Type\s*\/Page\b/g);
      if (matches && matches.length < minPages) {
        return false;
      }
    }

    return true;
  } catch {
    return false;
  }
}

async function secGet(context: BrowserContext, url: string) {
  // Serialize politeness delay (max ~5 req/sec across workers)
  const waitTurn = secThrottleChain.then(async () => {
    const elapsed = Date.now() - lastSecReqTime;
    if (elapsed < 180) {
      await new Promise((r) => setTimeout(r, 180 - elapsed));
    }
    lastSecReqTime = Date.now();
  });
  secThrottleChain = waitTurn.catch(() => {});
  await waitTurn;

  let lastErr: any;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await context.request.get(url, {
        headers: {
          'User-Agent': config.secUserAgent,
          'Accept': 'application/json, text/html, application/pdf, */*'
        },
        timeout: 25000
      });
      if (res.ok() || res.status() === 404 || attempt === 3) {
        return res;
      }
      await new Promise((r) => setTimeout(r, 1200 * attempt));
    } catch (err) {
      lastErr = err;
      if (attempt === 3) throw err;
      await new Promise((r) => setTimeout(r, 1500 * attempt));
    }
  }
  throw lastErr;
}

async function getCikMap(context: BrowserContext): Promise<Record<string, string>> {
  if (!cikMapPromise) {
    cikMapPromise = (async () => {
      try {
        const res = await secGet(context, 'https://www.sec.gov/files/company_tickers.json');
        if (!res.ok()) {
          logger.warn(`SEC company_tickers.json returned ${res.status()}`);
          return {};
        }
        const json: any = await res.json();
        const map: Record<string, string> = {};
        for (const k of Object.keys(json)) {
          const item = json[k];
          if (item && item.ticker && item.cik_str !== undefined) {
            map[String(item.ticker).toUpperCase()] = String(item.cik_str).padStart(10, '0');
          }
        }
        return map;
      } catch (e: any) {
        logger.warn(`Failed to load SEC CIK map: ${e.message}`);
        return {};
      }
    })();
  }
  return cikMapPromise;
}

interface SecDoc {
  seq: string;
  desc: string;
  doc: string;
  type: string;
  url: string;
  filingDate: string;
  form: string;
}

async function renderSecOrWebDocToPdf(
  context: BrowserContext,
  docUrl: string,
  destPath: string,
  isSecHost: boolean,
  preferLandscapeSlides: boolean
): Promise<boolean> {
  const isExplicitPdf = /\.pdf(\?|$)/i.test(docUrl);
  const isBinaryCandidate =
    isExplicitPdf ||
    (!isSecHost &&
      preferLandscapeSlides &&
      /(\/static-files\/|\/file\/Index\?KeyFile=|\/media\/document\/|\/download\/)/i.test(docUrl) &&
      !/\.(html?|aspx)(\?|$)/i.test(docUrl));

  // 1. Try direct binary PDF download for .pdf URLs and non-extension IR download endpoints
  if (isBinaryCandidate) {
    let shouldFallbackToHtml = false;
    try {
      const res = isSecHost
        ? await secGet(context, docUrl)
        : await context.request.get(docUrl, {
            headers: {
              'User-Agent':
                'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
            },
            timeout: 25000
          });
      if (res.ok()) {
        const body = await withTimeout(res.body(), 25000, 'read response body');
        if (body.length > 1024 && body.subarray(0, 5).toString('utf8') === '%PDF-') {
          fs.writeFileSync(destPath, body);
          return validatePdfFile(destPath);
        }
        const ctype = (res.headers()['content-type'] || '').toLowerCase();
        const headTrim = body.subarray(0, 256).toString('utf8').trimStart();
        if (!isExplicitPdf && (ctype.includes('text/html') || headTrim.startsWith('<'))) {
          shouldFallbackToHtml = true;
        }
      }
    } catch (e: any) {
      logger.warn(`Direct PDF fetch failed for ${docUrl}: ${e.message}`);
    }

    if (!shouldFallbackToHtml) {
      const downloadPage = await context.newPage();
      let activeDownload: any = null;
      try {
        const downloadPromise = downloadPage.waitForEvent('download', { timeout: 20000 }).catch(() => null);
        const navRes = await downloadPage.goto(docUrl, { timeout: 20000 }).catch(() => null);
        let download: any = null;
        if (!navRes || navRes.status() < 400) {
          download = await withTimeout(downloadPromise, navRes ? 3000 : 20000, 'download wait').catch(() => null);
        }
        downloadPromise
          .then((d) => {
            if (d && d !== activeDownload) d.cancel().catch(() => {});
          })
          .catch(() => {});
        if (!download) {
          return false;
        }
        activeDownload = download;
        await withTimeout(download.saveAs(destPath), 25000, 'download.saveAs');
        return validatePdfFile(destPath);
      } catch (e: any) {
        if (activeDownload) {
          await activeDownload.cancel().catch(() => {});
        }
        logger.warn(`Browser PDF download failed for ${docUrl}: ${e.message}`);
        return false;
      } finally {
        await downloadPage.close().catch(() => {});
      }
    }
  }

  // 2. Otherwise render HTML document to PDF
  const page = await context.newPage();
  await page.route('**/*', (route) => {
    const req = route.request();
    const t = req.resourceType();
    const u = req.url();
    if (['font', 'media'].includes(t)) return route.abort();
    if (isSecHost && /^https?:\/\//i.test(u) && !/^https?:\/\/([^/]+\.)?sec\.gov(\/|$)/i.test(u)) {
      return route.abort();
    }
    return route.continue();
  });
  try {
    const cleanUrl = docUrl.replace(/\/ix\?doc=/i, '');

    if (isSecHost) {
      const res = await secGet(context, cleanUrl);
      if (!res.ok()) {
        logger.warn(`SEC request for ${cleanUrl} returned ${res.status()}`);
        return false;
      }
      const html = await withTimeout(res.text(), 25000, 'read SEC html');
      if (html.includes('Undeclared Automated Tool') || html.includes('Robot or human?')) {
        logger.warn(`SEC blocked request with bot protection for ${cleanUrl}`);
        return false;
      }
      await page.setContent(html, { waitUntil: 'domcontentloaded', timeout: 20000 });
    } else {
      await page.goto(cleanUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
      await page.waitForTimeout(1500);
    }

    // Wait up to 3s for any slide images
    const imgStats = await page.evaluate(async () => {
      const imgs = Array.from(document.images || []);
      await Promise.all(
        imgs.map((img) =>
          img.complete
            ? Promise.resolve()
            : new Promise<void>((res) => {
                img.addEventListener('load', () => res(), { once: true });
                img.addEventListener('error', () => res(), { once: true });
                setTimeout(() => res(), 2500);
              })
        )
      );
      const largeImgs = imgs.filter((i) => i.naturalWidth >= 450 && i.naturalHeight >= 250);
      return { total: imgs.length, large: largeImgs.length };
    });

    const landscape = preferLandscapeSlides && imgStats.large >= 3;

    await withTimeout(
      page.pdf({
        path: destPath,
        format: 'A4',
        landscape,
        printBackground: true,
        margin: landscape
          ? { top: '6mm', bottom: '6mm', left: '6mm', right: '6mm' }
          : { top: '12mm', bottom: '12mm', left: '12mm', right: '12mm' }
      }),
      45000,
      'page.pdf'
    );

    return validatePdfFile(destPath);
  } catch (e: any) {
    logger.warn(`Failed rendering ${docUrl} to PDF: ${e.message}`);
    return false;
  } finally {
    await page.close().catch(() => {});
  }
}

const secSubmissionsCache = new Map<string, any>();

async function getSecSubmission(context: BrowserContext, cik: string): Promise<any | null> {
  if (secSubmissionsCache.has(cik)) {
    return secSubmissionsCache.get(cik);
  }
  const subRes = await secGet(context, `https://data.sec.gov/submissions/CIK${cik}.json`);
  if (!subRes.ok()) return null;
  const sub: any = await subRes.json();
  secSubmissionsCache.set(cik, sub);
  return sub;
}

async function resolveSecReportCandidates(
  context: BrowserContext,
  ticker: string,
  targetCallDate?: string | null,
  includeReleaseExhibits: boolean = false
): Promise<SecDoc[]> {
  const cikMap = await getCikMap(context);
  const candidates = [
    ticker.toUpperCase(),
    ticker.toUpperCase().replace(/\./g, '-'),
    ticker === 'GOOG' ? 'GOOGL' : ''
  ].filter(Boolean);

  let cik = '';
  for (const c of candidates) {
    if (cikMap[c]) {
      cik = cikMap[c];
      break;
    }
  }
  if (!cik) return [];

  const sub = await getSecSubmission(context, cik);
  const rec = sub?.filings?.recent;
  if (!rec || !Array.isArray(rec.form)) return [];

  const cikNum = String(parseInt(cik, 10));
  const targetMs = targetCallDate ? new Date(targetCallDate).getTime() : 0;
  let anchorDateMs = 0;

  if (targetMs && !isNaN(targetMs)) {
    let bestDiff = Infinity;
    for (let i = 0; i < rec.form.length; i++) {
      const fDateMs = new Date(rec.filingDate[i]).getTime();
      if (isNaN(fDateMs)) continue;
      const diff = Math.abs(fDateMs - targetMs);
      if (diff > 15 * 86_400_000) continue;
      const form = rec.form[i];
      const items = String((rec.items && rec.items[i]) || '');
      if ((form === '8-K' && items.includes('2.02')) || form === '6-K') {
        if (diff < bestDiff) {
          bestDiff = diff;
          anchorDateMs = fDateMs;
        }
      }
    }
    if (!anchorDateMs) {
      anchorDateMs = targetMs;
    }
  } else {
    const cutoffMs = Date.now() - 135 * 86_400_000;
    for (let i = 0; i < rec.form.length; i++) {
      const fDateMs = new Date(rec.filingDate[i]).getTime();
      if (fDateMs < cutoffMs) break;
      const form = rec.form[i];
      const items = String((rec.items && rec.items[i]) || '');
      if ((form === '8-K' && items.includes('2.02')) || form === '6-K') {
        anchorDateMs = fDateMs;
        break;
      }
    }
  }

  const results: SecDoc[] = [];

  if (!includeReleaseExhibits) {
    // 1. Check 10-Q / 10-K / 20-F / 40-F periodic filings matching the quarter
    const periodicMatches: Array<{ doc: SecDoc; diff: number }> = [];
    const cutoffMs = Date.now() - 135 * 86_400_000;

    for (let i = 0; i < rec.form.length; i++) {
      const fDateMs = new Date(rec.filingDate[i]).getTime();
      if (isNaN(fDateMs)) continue;
      const form = rec.form[i];
      if (!['10-Q', '10-K', '20-F', '40-F'].includes(form) || !rec.primaryDocument?.[i]) continue;

      if (targetMs && !isNaN(targetMs)) {
        if (fDateMs >= anchorDateMs - 12 * 86_400_000 && fDateMs <= anchorDateMs + 60 * 86_400_000) {
          const acc = String(rec.accessionNumber[i]);
          const primary = String(rec.primaryDocument[i]);
          periodicMatches.push({
            doc: {
              seq: '1',
              desc: form,
              doc: primary,
              type: form,
              url: `https://www.sec.gov/Archives/edgar/data/${cikNum}/${acc.replace(/-/g, '')}/${primary}`,
              filingDate: rec.filingDate[i],
              form
            },
            diff: Math.abs(fDateMs - anchorDateMs)
          });
        }
      } else {
        if (fDateMs < cutoffMs) break;
        if (!anchorDateMs || fDateMs >= anchorDateMs - 15 * 86_400_000) {
          const acc = String(rec.accessionNumber[i]);
          const primary = String(rec.primaryDocument[i]);
          periodicMatches.push({
            doc: {
              seq: '1',
              desc: form,
              doc: primary,
              type: form,
              url: `https://www.sec.gov/Archives/edgar/data/${cikNum}/${acc.replace(/-/g, '')}/${primary}`,
              filingDate: rec.filingDate[i],
              form
            },
            diff: 0
          });
          break;
        }
      }
    }

    periodicMatches.sort((a, b) => a.diff - b.diff);
    for (const m of periodicMatches) {
      results.push(m.doc);
    }
    if (results.length > 0) {
      return results;
    }
  }

  // 2. Fallback: Inspect 8-K / 6-K filings around anchorDateMs for EX-99.1 earnings release
  if (!anchorDateMs) return results;

  const candidateIndices: Array<{ idx: number; priority: number; diff: number }> = [];
  for (let i = 0; i < rec.form.length; i++) {
    const form = rec.form[i];
    if (form !== '8-K' && form !== '6-K') continue;
    const fDateMs = new Date(rec.filingDate[i]).getTime();
    if (isNaN(fDateMs)) continue;
    const diff = Math.abs(fDateMs - anchorDateMs);
    if (diff > 14 * 86_400_000) continue;
    const items = String((rec.items && rec.items[i]) || '');
    const priority = form === '8-K' && items.includes('2.02') ? 0 : 1;
    candidateIndices.push({ idx: i, priority, diff });
  }

  candidateIndices.sort((a, b) => a.priority - b.priority || a.diff - b.diff);

  for (const { idx: i } of candidateIndices.slice(0, 5)) {
    const form = rec.form[i];
    const acc = String(rec.accessionNumber[i]);
    const accNoDash = acc.replace(/-/g, '');
    const indexUrl = `https://www.sec.gov/Archives/edgar/data/${cikNum}/${accNoDash}/${acc}-index.htm`;

    const idxRes = await secGet(context, indexUrl);
    if (!idxRes.ok()) continue;
    const idxHtml = await idxRes.text();

    const rows = [...idxHtml.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)];
    let primary6KFallback: SecDoc | undefined;

    for (const r of rows) {
      const cells = [...r[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((c) =>
        c[1].replace(/<[^>]+>/g, ' ').replace(/&nbsp;/gi, ' ').replace(/\s+/g, ' ').trim()
      );
      const hm = r[1].match(/href="([^"]+)"/i);
      if (cells.length < 4 || !hm) continue;

      const docName = cells[2].split(/\s+/)[0];
      const docType = cells[3];
      const desc = cells[1];
      if (!docName || /\.(xml|xsd|zip|json|txt)$/i.test(docName) || /GRAPHIC/i.test(docType)) continue;

      const fullUrl = new URL(hm[1], 'https://www.sec.gov').href;
      const combined = `${docType} ${desc} ${docName}`;
      const isSlideDeck = /slide|presentation|deck|charts/i.test(combined) && !/press[-_\s]*release|earnings[-_\s]*release/i.test(combined);

      if (/^EX-99(\.0?1)?$/i.test(docType) || (/^EX-99/i.test(docType) && !isSlideDeck)) {
        results.push({
          seq: cells[0],
          desc,
          doc: docName,
          type: docType,
          url: fullUrl,
          filingDate: rec.filingDate[i],
          form
        });
        break;
      }

      if (form === '6-K' && /^6-K$/i.test(docType) && /\.(htm|html|pdf)$/i.test(docName) && !primary6KFallback) {
        primary6KFallback = {
          seq: cells[0],
          desc,
          doc: docName,
          type: docType,
          url: fullUrl,
          filingDate: rec.filingDate[i],
          form
        };
      }
    }

    if (results.length > 0) break;
    if (primary6KFallback) {
      results.push(primary6KFallback);
    }
  }

  return results;
}

async function resolveSecSlidesCandidates(
  context: BrowserContext,
  ticker: string,
  targetCallDate?: string | null
): Promise<SecDoc[]> {
  const cikMap = await getCikMap(context);
  const candidates = [
    ticker.toUpperCase(),
    ticker.toUpperCase().replace(/\./g, '-'),
    ticker === 'GOOG' ? 'GOOGL' : ''
  ].filter(Boolean);

  let cik = '';
  for (const c of candidates) {
    if (cikMap[c]) {
      cik = cikMap[c];
      break;
    }
  }
  if (!cik) return [];

  const sub = await getSecSubmission(context, cik);
  const rec = sub?.filings?.recent;
  if (!rec || !Array.isArray(rec.form)) return [];

  const cikNum = String(parseInt(cik, 10));
  const targetMs = targetCallDate ? new Date(targetCallDate).getTime() : 0;
  const cutoffMs = Date.now() - 135 * 86_400_000;

  const candidateIndices: Array<{ idx: number; priority: number; diff: number }> = [];
  for (let i = 0; i < rec.form.length; i++) {
    const form = rec.form[i];
    if (form !== '8-K' && form !== '6-K') continue;
    const fDateMs = new Date(rec.filingDate[i]).getTime();
    if (isNaN(fDateMs)) continue;

    if (targetMs && !isNaN(targetMs)) {
      const diff = Math.abs(fDateMs - targetMs);
      if (diff > 10 * 86_400_000) continue;
      const items = String((rec.items && rec.items[i]) || '');
      if (form === '8-K' && !items.includes('2.02') && !items.includes('7.01')) continue;
      const priority = form === '8-K' && items.includes('2.02') ? 0 : 1;
      candidateIndices.push({ idx: i, priority, diff });
    } else {
      if (fDateMs < cutoffMs) break;
      const items = String((rec.items && rec.items[i]) || '');
      if (form === '8-K' && !items.includes('2.02') && !items.includes('7.01')) continue;
      const priority = form === '8-K' && items.includes('2.02') ? 0 : 1;
      candidateIndices.push({ idx: i, priority, diff: Date.now() - fDateMs });
    }
  }

  candidateIndices.sort((a, b) => a.priority - b.priority || a.diff - b.diff);

  const matched: Array<{ doc: SecDoc; rank: number; order: number }> = [];
  let orderCounter = 0;

  for (const { idx: i } of candidateIndices.slice(0, 5)) {
    const form = rec.form[i];
    const acc = String(rec.accessionNumber[i]);
    const accNoDash = acc.replace(/-/g, '');
    const indexUrl = `https://www.sec.gov/Archives/edgar/data/${cikNum}/${accNoDash}/${acc}-index.htm`;

    const idxRes = await secGet(context, indexUrl);
    if (!idxRes.ok()) continue;
    const idxHtml = await idxRes.text();

    const rows = [...idxHtml.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)];
    for (const r of rows) {
      const cells = [...r[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((c) =>
        c[1].replace(/<[^>]+>/g, ' ').replace(/&nbsp;/gi, ' ').replace(/\s+/g, ' ').trim()
      );
      const hm = r[1].match(/href="([^"]+)"/i);
      if (cells.length < 4 || !hm) continue;

      const docName = cells[2].split(/\s+/)[0];
      const docType = cells[3];
      const desc = cells[1];
      if (!docName || /\.(xml|xsd|zip|json|txt)$/i.test(docName) || /GRAPHIC/i.test(docType)) continue;
      if (!/^EX-99\.[2-9]/i.test(docType)) continue;

      const combined = `${desc} ${docName}`;
      if (
        /proxy|press[-_\s]*release|earnings[-_\s]*release|indenture|credit[-_\s]*agreement|underwriting|bylaws|charter|consent|certification|md&a|management.?s\s+discussion|xmda|10-q|10-k|20-f|form\s+6-k/i.test(
          combined
        )
      ) {
        continue;
      }

      const fullUrl = new URL(hm[1], 'https://www.sec.gov').href;
      const isStrongHint = /presentation|slide|deck|charts|shareholder|shl|letter|supplement|cc_final|earnings|q[1-4]/i.test(
        combined
      );
      matched.push({
        doc: {
          seq: cells[0],
          desc,
          doc: docName,
          type: docType,
          url: fullUrl,
          filingDate: rec.filingDate[i],
          form
        },
        rank: isStrongHint ? 0 : 1,
        order: orderCounter++
      });
    }
  }

  matched.sort((a, b) => a.rank - b.rank || a.order - b.order);
  return matched.map((m) => m.doc);
}

const ORDINAL_QUARTER_NAMES: Record<string, string[]> = {
  '1': ['first', '1st'],
  '2': ['second', '2nd'],
  '3': ['third', '3rd'],
  '4': ['fourth', '4th']
};

const MONTH_ABBREVS: Array<[string, string]> = [
  ['january', 'jan'],
  ['february', 'feb'],
  ['march', 'mar'],
  ['april', 'apr'],
  ['may', 'may'],
  ['june', 'jun'],
  ['july', 'jul'],
  ['august', 'aug'],
  ['september', 'sep'],
  ['october', 'oct'],
  ['november', 'nov'],
  ['december', 'dec']
];

interface PeriodSignalInspection {
  parsed: boolean;
  decoded: string;
  norm: string;
  yyyy: string;
  hasQuarter: boolean;
  hasYear: boolean;
  hasOtherQuarter: boolean;
  explicitYears: string[];
  hasConflict: boolean;
}

function inspectPeriodSignal(
  textAndUrl: string,
  periodName: string,
  targetCallDate?: string | null
): PeriodSignalInspection {
  let decoded = textAndUrl;
  try {
    decoded = decodeURIComponent(textAndUrl);
  } catch {}
  const norm = decoded.replace(/[_+]+/g, ' ');

  const m1 = periodName.match(/(20\d\d)\s+Q([1-4])/i);
  const m2 = periodName.match(/Q([1-4])\s+(20\d\d)/i);
  const q = m1 ? m1[2] : m2 ? m2[1] : null;
  const yyyy = m1 ? m1[1] : m2 ? m2[2] : null;
  if (!q || !yyyy) {
    return {
      parsed: false,
      decoded,
      norm,
      yyyy: '',
      hasQuarter: false,
      hasYear: false,
      hasOtherQuarter: false,
      explicitYears: [],
      hasConflict: false
    };
  }
  const yy = yyyy.slice(2);

  const ordNames = ORDINAL_QUARTER_NAMES[q] || [];
  const qRegex = new RegExp(
    `(?:(?<![a-z0-9])(?:q${q}|${q}q)(?![a-z0-9])|` +
      `(?<![a-z0-9])(?:q${q}|${q}q)[-'\\s]*(?:fy)?[-'\\s]*(?:${yyyy}|${yy})(?!\\d)|` +
      `fy[-'\\s]*(?:${yyyy}|${yy})[-'\\s]*q${q}(?!\\d)|` +
      `/q${q}/|` +
      `\\b(?:${ordNames.join('|')})\\s+quarter\\b)`,
    'i'
  );
  const yRegex = new RegExp(
    `(?:(?<!\\d)${yyyy}(?!\\d)|fy[-'\\s]*${yy}(?!\\d)|(?<![a-z0-9])(?:q${q}|${q}q)[-'\\s]*(?:fy)?[-'\\s]*${yy}(?!\\d)|/${yyyy}/)`,
    'i'
  );

  const hasQuarter = qRegex.test(norm);
  const hasYear = yRegex.test(norm);

  const hasOtherQuarter = ['1', '2', '3', '4']
    .filter((other) => other !== q)
    .some((other) => {
      const otherOrd = ORDINAL_QUARTER_NAMES[other] || [];
      const otherRe = new RegExp(
        `(?:(?<![a-z0-9])(?:q${other}|${other}q)(?:[-'\\s]*(?:fy)?[-'\\s]*(?:20\\d\\d|\\d\\d))?(?![a-z0-9])|\\b(?:${otherOrd.join('|')})\\s+quarter\\b)`,
        'i'
      );
      return otherRe.test(norm);
    });

  const explicitYears = [...norm.matchAll(/(?<!\d)(20[12]\d)(?!\d)/g)].map((m) => m[1]);
  const callYear = targetCallDate ? targetCallDate.slice(0, 4) : '';
  const hasConflictingQuarter = hasOtherQuarter && !hasQuarter;
  const hasConflictingYear =
    explicitYears.length > 0 &&
    !explicitYears.includes(yyyy) &&
    !hasYear &&
    (!callYear || !explicitYears.includes(callYear));

  return {
    parsed: true,
    decoded,
    norm,
    yyyy,
    hasQuarter,
    hasYear,
    hasOtherQuarter,
    explicitYears,
    hasConflict: hasConflictingQuarter || hasConflictingYear
  };
}

function matchesQuarterSignal(textAndUrl: string, periodName: string, targetCallDate?: string | null): boolean {
  const info = inspectPeriodSignal(textAndUrl, periodName, targetCallDate);
  if (!info.parsed) return true;
  if (info.hasConflict) return false;
  if (info.hasQuarter && info.hasYear) return true;

  // Fallback: match presentation filename/text dated around targetCallDate (±2 days or matching Month YYYY)
  if (targetCallDate && /^20\d\d-\d{2}-\d{2}$/.test(targetCallDate) && !info.hasOtherQuarter) {
    const baseMs = Date.parse(`${targetCallDate}T00:00:00Z`);
    if (!isNaN(baseMs)) {
      const allowedYears = new Set([info.yyyy]);
      for (let offset = -2; offset <= 2; offset++) {
        const dt = new Date(baseMs + offset * 86_400_000);
        const y = String(dt.getUTCFullYear());
        const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
        const d = String(dt.getUTCDate()).padStart(2, '0');
        allowedYears.add(y);

        if (
          info.decoded.includes(`${m}${d}${y}`) ||
          info.decoded.includes(`${y}${m}${d}`) ||
          info.decoded.includes(`${y}-${m}-${d}`) ||
          info.decoded.includes(`${m}-${d}-${y}`)
        ) {
          if (info.explicitYears.length === 0 || info.explicitYears.some((ey) => allowedYears.has(ey))) {
            return true;
          }
        }

        const [fullMon, shortMon] = MONTH_ABBREVS[dt.getUTCMonth()];
        const monthYearRe = new RegExp(`\\b(?:${fullMon}|${shortMon})\\.?[-\\s]+${y}\\b`, 'i');
        const isEarningsOrInvestorDeck =
          /\b(?:earnings|quarterly|financial\s+results|shareholder|investor\s+(?:deck|presentation|update)|business\s+update)\b/i.test(
            info.norm
          );
        const isNonEarningsEvent =
          /\b(?:conference|summit|fireside|symposium|asset[- ]based|investor\s+day|analyst\s+day|capital\s+markets\s+day|roadshow)\b/i.test(
            info.norm
          );
        if (monthYearRe.test(info.norm) && isEarningsOrInvestorDeck && !isNonEarningsEvent) {
          return true;
        }
      }
    }
  }

  return false;
}

function hasConflictingPeriod(textAndUrl: string, periodName: string, targetCallDate?: string | null): boolean {
  return inspectPeriodSignal(textAndUrl, periodName, targetCallDate).hasConflict;
}

async function discoverIrSlidesUrl(
  context: BrowserContext,
  ticker: string,
  stockAnalysisBaseUrl: string,
  periodName: string,
  targetCallDate?: string | null
): Promise<string | null> {
  const irMap = loadIrMap();
  const upper = ticker.toUpperCase();
  const entry: IrCacheEntry = { ...(irMap[upper] || {}) };

  const page = await context.newPage();
  await page.route('**/*', (route) => {
    const t = route.request().resourceType();
    if (['image', 'font', 'media'].includes(t)) route.abort();
    else route.continue();
  });

  try {
    // 1. Discover official domain from StockAnalysis /company/ page if unknown
    if (!entry.domain && stockAnalysisBaseUrl) {
      const companyPageUrl = `${stockAnalysisBaseUrl.replace(/\/$/, '')}/company/`;
      await page.goto(companyPageUrl, { waitUntil: 'domcontentloaded', timeout: 15000 });
      const websiteHref = await page.evaluate(() => {
        const links = Array.from(document.querySelectorAll('a[href^="http"]'))
          .map((a) => (a as HTMLAnchorElement).href)
          .filter(
            (h) =>
              !/stockanalysis|apple\.com\/.*app|play\.google|facebook|twitter|x\.com|linkedin|youtube|instagram|sec\.gov|wikipedia/i.test(
                h
              )
          );
        return links[0] || '';
      });
      if (websiteHref) {
        try {
          entry.domain = getRegistrableDomain(new URL(websiteHref).hostname);
        } catch {}
      }
    }

    // 2. Discover IR landing page via curated overrides, valid cached irUrl, and DNS subdomains
    const candidateIrUrls: string[] = [];
    const seenHosts = new Set<string>();
    const pushCandidate = (u: string) => {
      if (!u || candidateIrUrls.includes(u)) return;
      candidateIrUrls.push(u);
      try {
        seenHosts.add(new URL(u).hostname.toLowerCase());
      } catch {}
    };

    if (KNOWN_IR_URLS[upper]) {
      pushCandidate(KNOWN_IR_URLS[upper]);
    }
    if (entry.irUrl && isLikelyIrUrl(entry.irUrl)) {
      pushCandidate(entry.irUrl);
    }

    if (entry.domain) {
      const rootDomain = getRegistrableDomain(entry.domain);
      const subHosts = [`investors.${rootDomain}`, `investor.${rootDomain}`, `ir.${rootDomain}`];
      const dnsChecks = await Promise.allSettled(
        subHosts.map((h) => withTimeout(dns.promises.lookup(h), 5000, `dns(${h})`))
      );
      for (let idx = 0; idx < subHosts.length; idx++) {
        if (dnsChecks[idx].status === 'fulfilled' && !seenHosts.has(subHosts[idx].toLowerCase())) {
          pushCandidate(`https://${subHosts[idx]}`);
        }
      }

      if (candidateIrUrls.length === 0) {
        try {
          await page.goto(`https://www.${rootDomain}`, { waitUntil: 'domcontentloaded', timeout: 6000 });
          const irLink = await page.evaluate(() => {
            const anchors = Array.from(document.querySelectorAll('a[href]'));
            const found = anchors.find((a) =>
              /\binvestor(\s+relations|s)?\b/i.test(
                ((a as HTMLElement).innerText || '') + ' ' + ((a as HTMLAnchorElement).href || '')
              )
            );
            return found ? (found as HTMLAnchorElement).href : '';
          });
          if (irLink && irLink.startsWith('http') && isLikelyIrUrl(irLink)) {
            pushCandidate(irLink);
          }
        } catch {}
      }
    }

    const extractSlidePdfFromCurrentPage = async (): Promise<{ slidePdf?: string; subPages: string[] }> => {
      const links = await page.evaluate(() =>
        Array.from(document.querySelectorAll('a[href]')).map((a) => {
          const card = a.closest(
            'tr, li, article, [class*="quarter"], [class*="event"], [class*="result"], [class*="item"], [class*="card"]'
          );
          let ctx = card ? ((card as HTMLElement).innerText || '').replace(/\s+/g, ' ').trim() : '';
          if (ctx.length > 600) ctx = '';
          return {
            text: ((a as HTMLElement).innerText || '').replace(/\s+/g, ' ').trim().slice(0, 140),
            aria: a.getAttribute('aria-label') || '',
            title: a.getAttribute('title') || '',
            href: (a as HTMLAnchorElement).href,
            ctx: ctx.slice(0, 300)
          };
        })
      );

      let bestMatch: { priority: number; href: string } | null = null;

      for (const l of links) {
        if (!l.href || !l.href.startsWith('http')) continue;
        const isPdfLike =
          /\.pdf(\?|$)|\/static-files\/|\/file\/Index\?KeyFile=|\/media\/document\/|\/download\//i.test(l.href) &&
          !/\.(xlsx|xls|csv|mp3|mp4|zip|pptx|docx)(\?|$)/i.test(l.href);
        if (!isPdfLike) continue;

        let decodedHref = l.href;
        try {
          decodedHref = decodeURIComponent(l.href);
        } catch {}

        const ownMeta = `${l.text} ${l.aria} ${l.title} ${decodedHref}`;
        const isExcluded =
          /sec\.gov|edgar|transcript|prepared[-_\s]*remarks|press[-_\s]*release|earnings[-_\s]*release|exhibit[-_\s]*99[-_\s]*1|10-q|10-k|20-f|follow[-_\s]*up|proxy|annual[-_\s]*report|sustainability|esg|governance|code[-_\s]*of|bylaws|charter|webcast/i.test(
            ownMeta
          );
        if (isExcluded) continue;

        const isPrimaryDeck =
          /presentation|slide|webslide|\bcharts?\b|investor[-_\s]*deck|earnings[-_\s]*deck|quarterly[-_\s]*deck/i.test(
            ownMeta
          );
        const isSecondaryDeck =
          /shareholder[-_\s]*letter|letter[-_\s]*to[-_\s]*shareholders|financial[-_\s]*update|business[-_\s]*update|earnings[-_\s]*update|shareholder[-_\s]*update|investor[-_\s]*update|supplement(?:al)?|financial[-_\s]*schedules|earnings[-_\s]*summary|fact[-_\s]*sheet/i.test(
            ownMeta
          );

        if (!isPrimaryDeck && !isSecondaryDeck) continue;

        let priority = 99;
        if (isPrimaryDeck && matchesQuarterSignal(ownMeta, periodName, targetCallDate)) {
          priority = 1;
        } else if (isSecondaryDeck && matchesQuarterSignal(ownMeta, periodName, targetCallDate)) {
          priority = 2;
        } else if (
          l.ctx &&
          !hasConflictingPeriod(ownMeta, periodName, targetCallDate) &&
          isPrimaryDeck &&
          matchesQuarterSignal(`${ownMeta} ${l.ctx}`, periodName, targetCallDate)
        ) {
          priority = 3;
        } else if (
          l.ctx &&
          !hasConflictingPeriod(ownMeta, periodName, targetCallDate) &&
          isSecondaryDeck &&
          matchesQuarterSignal(`${ownMeta} ${l.ctx}`, periodName, targetCallDate)
        ) {
          priority = 4;
        }

        if (priority < 99 && (!bestMatch || priority < bestMatch.priority)) {
          bestMatch = { priority, href: l.href };
          if (priority === 1) break;
        }
      }

      if (bestMatch) {
        return { slidePdf: bestMatch.href, subPages: [] };
      }

      // Collect promising subpages without #hash duplicates or self-links
      const currentNorm = page.url().split('#')[0].replace(/\/$/, '').toLowerCase();
      const rawSubCandidates = links
        .filter((l) =>
          /quarterly[-_\s]*(results|earnings)|investor[-_\s]*events|events[-_\s]*(and|&)[-_\s]*presentations|\bpresentations\b|financial[-_\s]*(results|information)|earnings/i.test(
            `${l.text} ${l.aria} ${l.href}`
          )
        )
        .map((l) => (l.href || '').split('#')[0])
        .filter((h) => {
          if (!h.startsWith('http')) return false;
          if (/\.pdf(\?|$)|\/static-files\/|\/file\/Index\?KeyFile=|\/media\/document\/|\/download\//i.test(h)) {
            return false;
          }
          const hNorm = h.replace(/\/$/, '').toLowerCase();
          return hNorm !== currentNorm;
        });

      const dedupedSubs = Array.from(new Set(rawSubCandidates));
      dedupedSubs.sort((a, b) => {
        const strong = /quarterly[-_\s]*(results|earnings)|presentations|events[-_\s]*(and|&)[-_\s]*presentations/i;
        const as = strong.test(a) ? 0 : 1;
        const bs = strong.test(b) ? 0 : 1;
        return as - bs;
      });

      return { subPages: dedupedSubs.slice(0, 4) };
    };

    for (const url of candidateIrUrls.slice(0, 3)) {
      try {
        const res = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 10000 });
        if (!res || res.status() >= 400) {
          logger.warn(`[IR Slides] ${upper}: ${url} returned HTTP ${res ? res.status() : 'no-response'}`);
          continue;
        }
        await page.waitForTimeout(1200);

        const finalIrUrl = page.url();
        const firstPass = await extractSlidePdfFromCurrentPage();
        if (firstPass.slidePdf) {
          const patch: Partial<IrCacheEntry> = {
            checkedAt: new Date().toISOString()
          };
          if (entry.domain) patch.domain = entry.domain;
          if (isLikelyIrUrl(finalIrUrl)) patch.irUrl = finalIrUrl;
          upsertIrMap(upper, patch);
          return firstPass.slidePdf;
        }

        for (const subUrl of firstPass.subPages) {
          try {
            const subRes = await page.goto(subUrl, { waitUntil: 'domcontentloaded', timeout: 10000 });
            if (!subRes || subRes.status() >= 400) {
              logger.warn(`[IR Slides] ${upper}: ${subUrl} returned HTTP ${subRes ? subRes.status() : 'no-response'}`);
              continue;
            }
            await page.waitForTimeout(1200);
            const secondPass = await extractSlidePdfFromCurrentPage();
            if (secondPass.slidePdf) {
              const subFinalUrl = page.url();
              const patch: Partial<IrCacheEntry> = {
                checkedAt: new Date().toISOString()
              };
              if (entry.domain) patch.domain = entry.domain;
              if (isLikelyIrUrl(subFinalUrl)) patch.irUrl = subFinalUrl;
              upsertIrMap(upper, patch);
              return secondPass.slidePdf;
            }
          } catch {}
        }

        if (isLikelyIrUrl(finalIrUrl) && (!entry.irUrl || !isLikelyIrUrl(entry.irUrl))) {
          const patch: Partial<IrCacheEntry> = { irUrl: finalIrUrl };
          if (entry.domain) patch.domain = entry.domain;
          upsertIrMap(upper, patch);
          entry.irUrl = finalIrUrl;
        }
      } catch {}
    }

    if (entry.domain) {
      upsertIrMap(upper, { domain: entry.domain });
    }
    return null;
  } finally {
    await page.close().catch(() => {});
  }
}

export async function fetchSlidesAndReportFallback(params: {
  context: BrowserContext;
  ticker: string;
  periodName: string;
  periodDir: string;
  stockAnalysisBaseUrl: string;
  needSlides: boolean;
  needReportFallback: boolean;
  targetCallDate?: string | null;
}): Promise<{
  slidesResult: 'DOWNLOADED' | 'MISSING' | 'DOWNLOAD_ERROR';
  reportFallbackResult?: 'DOWNLOADED' | 'MISSING' | 'DOWNLOAD_ERROR';
}> {
  const {
    context,
    ticker,
    periodName,
    periodDir,
    stockAnalysisBaseUrl,
    needSlides,
    needReportFallback,
    targetCallDate
  } = params;

  let slidesResult: 'DOWNLOADED' | 'MISSING' | 'DOWNLOAD_ERROR' = 'MISSING';
  let reportFallbackResult: 'DOWNLOADED' | 'MISSING' | 'DOWNLOAD_ERROR' | undefined = needReportFallback
    ? 'MISSING'
    : undefined;

  if (!needSlides && !needReportFallback) {
    return { slidesResult };
  }

  try {
    // 1. Check SEC EDGAR for official financial report (10-Q/10-K/20-F/8-K EX-99.1) matching targetCallDate
    if (needReportFallback) {
      const reportPath = path.join(periodDir, 'report.pdf');
      let candidates = await resolveSecReportCandidates(context, ticker, targetCallDate, false);
      let downloaded = false;

      for (const candidate of candidates) {
        logger.info(
          `Using SEC ${candidate.form} (${candidate.type}: ${candidate.doc}, filed ${candidate.filingDate}) for ${periodName} report.pdf...`
        );
        const ok = await renderSecOrWebDocToPdf(context, candidate.url, reportPath, true, false);
        if (ok && validatePdfFile(reportPath, 3)) {
          const size = fs.statSync(reportPath).size;
          logger.info(`[OK] Report downloaded via SEC EDGAR (${candidate.form}). Size: ${size} bytes.`);
          reportFallbackResult = 'DOWNLOADED';
          downloaded = true;
          break;
        } else if (fs.existsSync(reportPath)) {
          try { fs.unlinkSync(reportPath); } catch {}
        }
      }

      // If periodic report failed validation, fall back to 8-K/6-K EX-99.1 release exhibits
      if (!downloaded && candidates.length > 0 && ['10-Q', '10-K', '20-F', '40-F'].includes(candidates[0].form)) {
        const releaseCandidates = await resolveSecReportCandidates(context, ticker, targetCallDate, true);
        for (const candidate of releaseCandidates) {
          logger.info(
            `Fallback to SEC ${candidate.form} exhibit (${candidate.type}: ${candidate.doc}, filed ${candidate.filingDate}) for ${periodName} report.pdf...`
          );
          const ok = await renderSecOrWebDocToPdf(context, candidate.url, reportPath, true, false);
          if (ok && validatePdfFile(reportPath, 3)) {
            const size = fs.statSync(reportPath).size;
            logger.info(`[OK] Report fallback downloaded via SEC EDGAR (${candidate.form}). Size: ${size} bytes.`);
            reportFallbackResult = 'DOWNLOADED';
            downloaded = true;
            break;
          } else if (fs.existsSync(reportPath)) {
            try { fs.unlinkSync(reportPath); } catch {}
          }
        }
      }

      if (!downloaded && candidates.length > 0) {
        reportFallbackResult = 'DOWNLOAD_ERROR';
      }
    }

    // 2. For Slides: try official Corporate IR presentation first, then SEC EDGAR EX-99.2+ exhibit fallback
    if (needSlides) {
      const slidesPath = path.join(periodDir, 'slides.pdf');
      const irSlidePdfUrl = await withTimeout(
        discoverIrSlidesUrl(context, ticker, stockAnalysisBaseUrl, periodName, targetCallDate),
        55000,
        `discoverIrSlidesUrl(${ticker})`
      ).catch((e: any) => {
        logger.warn(`[IR Slides] ${ticker}: ${e.message}`);
        return null;
      });
      if (irSlidePdfUrl) {
        logger.info(`Found IR presentation PDF: ${irSlidePdfUrl}`);
        const ok = await renderSecOrWebDocToPdf(context, irSlidePdfUrl, slidesPath, false, true);
        if (ok && validatePdfFile(slidesPath, 5)) {
          const size = fs.statSync(slidesPath).size;
          logger.info(`[OK] Slides downloaded via Corporate IR. Size: ${size} bytes.`);
          slidesResult = 'DOWNLOADED';
        } else if (fs.existsSync(slidesPath)) {
          try { fs.unlinkSync(slidesPath); } catch {}
        }
      }

      if (slidesResult !== 'DOWNLOADED') {
        const secSlidesCandidates = await resolveSecSlidesCandidates(context, ticker, targetCallDate);
        for (const cand of secSlidesCandidates.slice(0, 3)) {
          logger.info(
            `Trying SEC ${cand.form} (${cand.type}: ${cand.doc}, filed ${cand.filingDate}) for ${periodName} slides.pdf...`
          );
          const ok = await renderSecOrWebDocToPdf(context, cand.url, slidesPath, true, true);
          if (ok && validatePdfFile(slidesPath, 5)) {
            const size = fs.statSync(slidesPath).size;
            logger.info(
              `[OK] Slides downloaded via SEC EDGAR (${cand.form} ${cand.type}: ${cand.doc}). Size: ${size} bytes.`
            );
            slidesResult = 'DOWNLOADED';
            break;
          } else if (fs.existsSync(slidesPath)) {
            try { fs.unlinkSync(slidesPath); } catch {}
          }
        }
      }
    }
  } catch (e: any) {
    logger.warn(`Slides/SEC lookup warning for ${ticker} (${periodName}): ${e.message}`);
  }

  return { slidesResult, reportFallbackResult };
}
