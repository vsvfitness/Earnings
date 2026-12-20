import fs from 'fs';
import path from 'path';

const MONTH_MAP: Record<string, string> = {
  jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06',
  jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12',
  january: '01', february: '02', march: '03', april: '04', june: '06',
  july: '07', august: '08', september: '09', october: '10', november: '11', december: '12'
};

/**
 * Normalizes any date string (ISO, "Oct 29, 2026", "29 October 2026", "10/29/2026", etc.)
 * into canonical "YYYY-MM-DD". Returns null if unparseable or outside 2020-2035.
 */
export function normalizeDateToYMD(rawDate?: string | null): string | null {
  if (!rawDate) return null;
  const str = String(rawDate).trim();
  if (!str || str.toLowerCase() === 'unknown') return null;

  // 1. ISO format: 2026-10-29 or 2026/10/29
  const isoMatch = str.match(/\b(20\d\d)[-/](0[1-9]|1[0-2])[-/](0[1-9]|[12]\d|3[01])\b/);
  if (isoMatch) {
    return `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}`;
  }

  // 2. Month Name + Day: "Oct 29, 2026" or "October 29 2026"
  const mNameMatch = str.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2}),?\s+(20\d\d)\b/i);
  if (mNameMatch) {
    const monthKey = mNameMatch[1].toLowerCase();
    const mm = MONTH_MAP[monthKey];
    const dd = String(mNameMatch[2]).padStart(2, '0');
    const yyyy = mNameMatch[3];
    if (mm) return `${yyyy}-${mm}-${dd}`;
  }

  // 3. Day + Month Name: "29 Oct 2026" or "29 October 2026"
  const dNameMatch = str.match(/\b(\d{1,2})\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?,?\s+(20\d\d)\b/i);
  if (dNameMatch) {
    const dd = String(dNameMatch[1]).padStart(2, '0');
    const monthKey = dNameMatch[2].toLowerCase();
    const mm = MONTH_MAP[monthKey];
    const yyyy = dNameMatch[3];
    if (mm) return `${yyyy}-${mm}-${dd}`;
  }

  // 4. US slash format: 10/29/2026
  const usSlashMatch = str.match(/\b(0?[1-9]|1[0-2])\/(0?[1-9]|[12]\d|3[01])\/(20\d\d)\b/);
  if (usSlashMatch) {
    const mm = String(usSlashMatch[1]).padStart(2, '0');
    const dd = String(usSlashMatch[2]).padStart(2, '0');
    const yyyy = usSlashMatch[3];
    return `${yyyy}-${mm}-${dd}`;
  }

  // 5. Native Date parser fallback
  const clean = str.replace(/ET|EDT|EST|UTC|GMT/g, '').trim();
  const d = new Date(clean);
  if (!isNaN(d.getTime()) && d.getFullYear() >= 2020 && d.getFullYear() <= 2035) {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  return null;
}

export function normalizePeriodName(period: string): string {
  const m1 = period.trim().match(/^Q([1-4])[-_\s]+(20\d\d)$/i);
  if (m1) return `${m1[2]} Q${m1[1]}`;
  const m2 = period.trim().match(/^(20\d\d)[-_\s]+Q([1-4])$/i);
  if (m2) return `${m2[1]} Q${m2[2]}`;
  return period.trim();
}

/**
 * Parses merged PDF filename:
 * e.g. "_RDDT - Q3 2026 (2026-10-29).pdf" or legacy "_RDDT - Q3 2026.pdf"
 */
export function parseMergedPdfFilename(filename: string): { ticker: string; period: string; callDate?: string } | null {
  const m = filename.match(/^_([A-Z0-9.-]+)\s*-\s*((?:Q[1-4]\s*20\d\d)|(?:20\d\d\s*Q[1-4]))(?:\s*\((20\d\d-\d{2}-\d{2})\))?\.pdf$/i);
  if (!m) return null;
  return {
    ticker: m[1].toUpperCase(),
    period: normalizePeriodName(m[2]),
    callDate: m[3] || undefined
  };
}

export interface QuarterMetadata {
  ticker: string;
  period: string;
  callDate?: string | null;
  mergedPdf?: string | null;
  updatedAt?: string;
}

export function loadQuarterMetadata(periodDir: string): QuarterMetadata | null {
  const metaPath = path.join(periodDir, 'meta.json');
  if (!fs.existsSync(metaPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  } catch {
    return null;
  }
}

export function saveQuarterMetadata(_periodDir: string, _data: Partial<QuarterMetadata>): void {
  // Obsolete: meta.json is no longer stored on disk/drive
}
