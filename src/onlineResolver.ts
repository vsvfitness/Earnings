import fs from 'fs';
import path from 'path';
import { normalizeDateToYMD } from './dateUtils';
import { config } from './config';

interface CompanyMapEntry {
  baseUrl: string;
  companyName: string;
  exchange: string;
}

let cachedCompanyMap: Record<string, CompanyMapEntry> | null = null;
let cachedCikMap: Record<string, string> | null = null;

function loadCompanyMap(): Record<string, CompanyMapEntry> {
  if (cachedCompanyMap) return cachedCompanyMap;
  const mapPath = path.resolve(process.cwd(), 'stockanalysis_company_map.json');
  if (fs.existsSync(mapPath)) {
    try {
      cachedCompanyMap = JSON.parse(fs.readFileSync(mapPath, 'utf8'));
      return cachedCompanyMap!;
    } catch {}
  }
  return {};
}

async function fetchWithTimeout(url: string, init: RequestInit = {}, timeoutMs = 6000): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    return res;
  } finally {
    clearTimeout(timer);
  }
}

function extractDateFromTranscriptsHtml(html: string, period: string): string | null {
  const m = period.match(/(?:Q([1-4])\s*(20\d\d)|(20\d\d)\s*Q([1-4]))/i);
  const q = m ? (m[1] || m[4]) : '';
  const y = m ? (m[2] || m[3]) : '';
  const periodPattern = q && y ? `(?:Q${q}[-_\\s]*${y}|${y}[-_\\s]*Q${q})` : period.replace(/\s+/g, '[-\\s]*');
  const periodNorm = periodPattern;

  // 1. Check table rows: <tr ...> ... period ... date ... </tr>
  const trRegex = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
  let match: RegExpExecArray | null;
  while ((match = trRegex.exec(html)) !== null) {
    const rowHtml = match[1];
    if (new RegExp(periodNorm, 'i').test(rowHtml)) {
      const dateMatch =
        rowHtml.match(/(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{1,2},?\s+20\d\d/i) ||
        rowHtml.match(/\b20\d\d-\d{2}-\d{2}\b/);
      if (dateMatch) {
        const norm = normalizeDateToYMD(dateMatch[0]);
        if (norm) return norm;
      }
    }
  }

  // 2. Check anchor links and following text
  const linkRegex = new RegExp(`<a[^>]*href=["']([^"']*transcripts[^"']*)["'][^>]*>([\\s\\S]*?)<\\/a>`, 'gi');
  while ((match = linkRegex.exec(html)) !== null) {
    const href = match[1];
    const text = match[2];
    if (new RegExp(periodNorm, 'i').test(text) || new RegExp(periodNorm, 'i').test(href)) {
      const following = html.substring(match.index, match.index + 600);
      const dateMatch =
        following.match(/(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{1,2},?\s+20\d\d/i) ||
        following.match(/\b20\d\d-\d{2}-\d{2}\b/);
      if (dateMatch) {
        const norm = normalizeDateToYMD(dateMatch[0]);
        if (norm) return norm;
      }
      // Also check URL if it contains YYYY/MM/DD
      const urlDate = href.match(/\/(20\d\d)\/(0?[1-9]|1[0-2])\/(0?[1-9]|[12]\d|3[01])\//);
      if (urlDate) {
        const norm = normalizeDateToYMD(`${urlDate[1]}-${urlDate[2]}-${urlDate[3]}`);
        if (norm) return norm;
      }
    }
  }

  // 3. Fallback: general regex near the period mention anywhere in HTML
  const periodIdx = html.search(new RegExp(periodNorm, 'i'));
  if (periodIdx !== -1) {
    const windowStart = Math.max(0, periodIdx - 300);
    const windowEnd = Math.min(html.length, periodIdx + 500);
    const snippet = html.substring(windowStart, windowEnd);
    const dateMatch =
      snippet.match(/(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{1,2},?\s+20\d\d/i) ||
      snippet.match(/\b20\d\d-\d{2}-\d{2}\b/);
    if (dateMatch) {
      const norm = normalizeDateToYMD(dateMatch[0]);
      if (norm) return norm;
    }
  }

  return null;
}

async function getSecCik(upperTicker: string): Promise<string> {
  if (cachedCikMap) return cachedCikMap[upperTicker] || '';
  try {
    const res = await fetchWithTimeout('https://www.sec.gov/files/company_tickers.json', {
      headers: { 'User-Agent': config.secUserAgent, 'Accept': 'application/json' }
    }, 6000);
    if (res.ok) {
      const data: any = await res.json();
      cachedCikMap = {};
      for (const k of Object.keys(data)) {
        if (data[k]?.ticker && data[k]?.cik_str !== undefined) {
          cachedCikMap[String(data[k].ticker).toUpperCase()] = String(data[k].cik_str).padStart(10, '0');
        }
      }
      return cachedCikMap[upperTicker] || '';
    }
  } catch {}
  return '';
}

export async function resolveQuarterCallDateOnline(
  ticker: string,
  period: string,
  stockAnalysisBaseUrl?: string
): Promise<string | null> {
  const upper = ticker.toUpperCase();
  const map = loadCompanyMap();
  const baseUrl = stockAnalysisBaseUrl || map[upper]?.baseUrl || `https://stockanalysis.com/stocks/${upper.toLowerCase()}/`;

  // 1. Try StockAnalysis transcripts list page (max 6s)
  try {
    const transcriptsUrl = `${baseUrl.replace(/\/$/, '')}/transcripts/`;
    const res = await fetchWithTimeout(transcriptsUrl, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
      }
    }, 6000);

    if (res.ok) {
      const html = await res.text();
      const extracted = extractDateFromTranscriptsHtml(html, period);
      if (extracted) {
        return extracted;
      }
    }
  } catch {}

  // 2. Try SEC EDGAR submissions API (max 6s)
  try {
    const cik = await getSecCik(upper);
    if (cik) {
      const subRes = await fetchWithTimeout(`https://data.sec.gov/submissions/CIK${cik}.json`, {
        headers: { 'User-Agent': config.secUserAgent, 'Accept': 'application/json' }
      }, 6000);
      if (subRes.ok) {
        const subJson: any = await subRes.json();
        const forms: string[] = subJson?.filings?.recent?.form || [];
        const filingDates: string[] = subJson?.filings?.recent?.filingDate || [];
        for (let i = 0; i < forms.length && i < 20; i++) {
          if (['10-Q', '10-K', '20-F', '8-K', '6-K'].includes(forms[i])) {
            const norm = normalizeDateToYMD(filingDates[i]);
            if (norm) return norm;
          }
        }
      }
    }
  } catch {}

  return null;
}
