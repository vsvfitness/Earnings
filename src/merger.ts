import fs from 'fs';
import path from 'path';
import { PDFDocument, StandardFonts, rgb as pdfRgb } from 'pdf-lib';
import { PDF } from '@libpdf/core';
import { execFileSync } from 'child_process';
import { validatePdfFile } from './slides';
import { logger } from './logger';
import { config } from './config';
import { normalizeDateToYMD, loadQuarterMetadata, saveQuarterMetadata, parseMergedPdfFilename } from './dateUtils';

export const LATEST_FOLDER_NAME = '00_Latest';
export const DAILY_NEWS_FOLDER_NAME = '00_Daily_News';
export const SYSTEM_FOLDER_NAME = '00_System';

export function isSpecialRootFolder(name: string): boolean {
  const lower = name.trim().toLowerCase();
  return (
    lower === LATEST_FOLDER_NAME.toLowerCase() ||
    lower === DAILY_NEWS_FOLDER_NAME.toLowerCase() ||
    lower === SYSTEM_FOLDER_NAME.toLowerCase()
  );
}

export function getMergedPdfFilename(ticker: string, period: string, callDate?: string | null): string {
  const normDate = normalizeDateToYMD(callDate);
  if (normDate) {
    return `_${ticker.toUpperCase()} - ${period} (${normDate}).pdf`;
  }
  return `_${ticker.toUpperCase()} - ${period}.pdf`;
}

export function getLatestShowcaseFilename(ticker: string, period: string, callDate?: string | null): string {
  const upper = ticker.toUpperCase();
  const normDate = normalizeDateToYMD(callDate);
  if (normDate) {
    return `${normDate} - ${upper} (${period}).pdf`;
  }
  return `${period} - ${upper}.pdf`;
}

export function parseLatestShowcaseTicker(filename: string): string | null {
  const m = filename.match(/^(?:20\d\d-\d{2}-\d{2}|20\d\d\s+Q[1-4])\s*-\s*([A-Z0-9.-]+)(?:\s*\([^)]+\))?\.pdf$/i);
  return m ? m[1].toUpperCase() : null;
}

interface SourcePart {
  filename: string;
  title: string;
  subtitle: string;
  fullPath: string;
  minPages: number;
  mtimeMs: number;
}

async function renderDividerPage(
  upperTicker: string,
  period: string,
  sectionIdx: number,
  totalSections: number,
  title: string,
  subtitle: string,
  filename: string,
  pageCount: number,
  callDate?: string | null
): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([595.28, 841.89]);
  const { width, height } = page.getSize();
  const fontBold = await doc.embedFont(StandardFonts.HelveticaBold);
  const fontRegular = await doc.embedFont(StandardFonts.Helvetica);

  // Subtle dark header accent bar
  page.drawRectangle({
    x: 50,
    y: height - 150,
    width: width - 100,
    height: 4,
    color: pdfRgb(0.12, 0.29, 0.55)
  });

  // Ticker, Period & Call Date header (ASCII-safe for WinAnsi Helvetica)
  const cleanPeriod = period.replace(/[^\x20-\x7E]/g, ' ');
  const headerText = callDate
    ? `${upperTicker}  |  ${cleanPeriod}  (${callDate})`
    : `${upperTicker}  |  ${cleanPeriod}`;

  page.drawText(headerText, {
    x: 50,
    y: height - 125,
    size: 24,
    font: fontBold,
    color: pdfRgb(0.1, 0.14, 0.22)
  });

  const sectionBadge = `SECTION ${sectionIdx} OF ${totalSections}`;
  page.drawText(sectionBadge, {
    x: 50,
    y: height - 210,
    size: 12,
    font: fontBold,
    color: pdfRgb(0.18, 0.38, 0.68)
  });

  page.drawText(title, {
    x: 50,
    y: height - 242,
    size: 22,
    font: fontBold,
    color: pdfRgb(0.08, 0.08, 0.1)
  });

  page.drawText(subtitle, {
    x: 50,
    y: height - 270,
    size: 13,
    font: fontRegular,
    color: pdfRgb(0.35, 0.38, 0.44)
  });

  page.drawText(`Source file: ${filename}  (${pageCount} pages)`, {
    x: 50,
    y: height - 305,
    size: 11,
    font: fontRegular,
    color: pdfRgb(0.45, 0.48, 0.54)
  });

  return await doc.save();
}

function purgeObsoleteMergedFiles(
  ticker: string,
  period: string,
  periodDir: string,
  targetFilename: string,
  purgeCloud = false
): string[] {
  const upperTicker = ticker.toUpperCase();
  const purged: string[] = [];
  if (!fs.existsSync(periodDir)) return purged;

  try {
    const files = fs.readdirSync(periodDir);
    for (const f of files) {
      if (f.startsWith(`_${upperTicker} - `) && f.endsWith('.pdf') && f !== targetFilename) {
        const filePath = path.join(periodDir, f);
        try {
          fs.unlinkSync(filePath);
          purged.push(f);
          logger.info(`[PURGE-LOCAL] Removed obsolete merged file ${ticker}/${period}/${f}`);
        } catch {}

        if (purgeCloud) {
          try {
            const folderName = config.gdrive.folderName || 'Earnings';
            execFileSync('rclone', ['deletefile', `gdrive:${folderName}/${upperTicker}/${period}/${f}`], {
              stdio: 'ignore',
              timeout: 20000
            });
            logger.info(`[PURGE-CLOUD] Deleted obsolete merged file gdrive:${folderName}/${upperTicker}/${period}/${f}`);
          } catch {}
        }
      }
    }
  } catch {}

  return purged;
}

export async function buildMergedQuarterPdf(
  ticker: string,
  period: string,
  periodDir: string,
  forceRebuild = false,
  callDate?: string | null,
  purgeCloud = false
): Promise<{
  status: 'CREATED' | 'UPDATED' | 'EXISTED' | 'SKIPPED';
  filePath?: string;
  partsCount: number;
  mergedName: string;
  callDate?: string;
}> {
  const upperTicker = ticker.toUpperCase();

  // Resolve effective call date:
  // 1. Argument `callDate`
  // 2. meta.json in `periodDir`
  // 3. Existing dated file in `periodDir`
  let effectiveCallDate = normalizeDateToYMD(callDate);
  if (!effectiveCallDate) {
    const meta = loadQuarterMetadata(periodDir);
    if (meta?.callDate) {
      effectiveCallDate = normalizeDateToYMD(meta.callDate);
    }
  }
  if (!effectiveCallDate && fs.existsSync(periodDir)) {
    try {
      const files = fs.readdirSync(periodDir);
      for (const f of files) {
        const parsed = parseMergedPdfFilename(f);
        if (parsed?.callDate) {
          effectiveCallDate = parsed.callDate;
          break;
        }
      }
    } catch {}
  }

  const mergedName = getMergedPdfFilename(upperTicker, period, effectiveCallDate);
  const mergedPath = path.join(periodDir, mergedName);

  try {
    const candidates: Array<{ filename: string; title: string; subtitle: string; minPages: number }> = [
      {
        filename: 'transcript.pdf',
        title: 'EARNINGS CALL TRANSCRIPT',
        subtitle: 'Prepared Remarks & Analyst Q&A Session',
        minPages: 1
      },
      {
        filename: 'report.pdf',
        title: 'FINANCIAL REPORT',
        subtitle: 'Official Financial Statements, Tables & Filing Notes',
        minPages: 3
      }
    ];

    const availableParts: SourcePart[] = [];
    for (const c of candidates) {
      const p = path.join(periodDir, c.filename);
      if (validatePdfFile(p, c.minPages)) {
        const st = fs.statSync(p);
        availableParts.push({
          ...c,
          fullPath: p,
          mtimeMs: st.mtimeMs
        });
      }
    }

    if (availableParts.length === 0) {
      return { status: 'SKIPPED', partsCount: 0, mergedName };
    }

    // Clean up any other obsolete merged files
    purgeObsoleteMergedFiles(upperTicker, period, periodDir, mergedName, purgeCloud);

    const existedBefore = validatePdfFile(mergedPath);
    if (existedBefore && !forceRebuild) {
      const mergedStat = fs.statSync(mergedPath);
      const newestSourceMtime = Math.max(...availableParts.map((p) => p.mtimeMs));
      if (mergedStat.mtimeMs >= newestSourceMtime) {
        // Ensure metadata is saved
        saveQuarterMetadata(periodDir, {
          ticker: upperTicker,
          period,
          callDate: effectiveCallDate,
          mergedPdf: mergedName
        });
        return {
          status: 'EXISTED',
          filePath: mergedPath,
          partsCount: availableParts.length,
          mergedName,
          callDate: effectiveCallDate || undefined
        };
      }
    }

    const itemsToMerge: Uint8Array[] = [];
    const includedNames: string[] = [];

    for (let idx = 0; idx < availableParts.length; idx++) {
      const part = availableParts[idx];
      try {
        const fileBytes = fs.readFileSync(part.fullPath);
        const srcDoc = await PDF.load(fileBytes);
        const pageCount = srcDoc.getPageCount();
        if (pageCount === 0) continue;

        const dividerBytes = await renderDividerPage(
          upperTicker,
          period,
          idx + 1,
          availableParts.length,
          part.title,
          part.subtitle,
          part.filename,
          pageCount,
          effectiveCallDate
        );

        itemsToMerge.push(dividerBytes, fileBytes);
        includedNames.push(part.filename);
        logger.info(`[MERGE] Prepared ${part.filename} (${pageCount} pages)`);
      } catch (e: any) {
        logger.warn(`Could not load ${upperTicker}/${period}/${part.filename} for merging: ${e.message}`);
      }
    }

    if (itemsToMerge.length === 0) {
      return { status: 'SKIPPED', partsCount: 0, mergedName };
    }

    const mergedDoc = await PDF.merge(itemsToMerge);
    mergedDoc.setTitle(`${upperTicker} - ${period} (Earnings Package)`);
    mergedDoc.setSubject(`PARTS:${includedNames.join(',')}${effectiveCallDate ? `;DATE:${effectiveCallDate}` : ''}`);

    const mergedBytes = await mergedDoc.save();
    fs.writeFileSync(mergedPath, mergedBytes);

    saveQuarterMetadata(periodDir, {
      ticker: upperTicker,
      period,
      callDate: effectiveCallDate,
      mergedPdf: mergedName
    });

    logger.info(
      `[OK] All-in-one PDF assembled: ${mergedName} (${mergedDoc.getPageCount()} pages, ${includedNames.length} sections)`
    );

    return {
      status: existedBefore ? 'UPDATED' : 'CREATED',
      filePath: mergedPath,
      partsCount: includedNames.length,
      mergedName,
      callDate: effectiveCallDate || undefined
    };
  } catch (error: any) {
    logger.warn(`Could not create merged PDF for ${upperTicker}/${period}: ${error.message}`);
    return { status: 'SKIPPED', partsCount: 0, mergedName };
  }
}
