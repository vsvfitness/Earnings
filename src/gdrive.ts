import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { config } from './config';
import { parseTickers } from './parser';
import { getMergedPdfFilename, LATEST_FOLDER_NAME, isSpecialRootFolder, getLatestShowcaseFilename, parseLatestShowcaseTicker } from './merger';
import { validatePdfFile } from './slides';

interface DriveFileItem {
  id: string;
  name: string;
  mimeType: string;
  parents?: string[];
  size?: string;
  createdTime?: string;
}

interface PeriodEntry {
  folderId: string;
  files: Map<string, { id: string; name: string; size: number; createdTime: string }>;
}

interface LatestShowcaseEntry {
  id: string;
  name: string;
  size: number;
  createdTime: string;
}

const FOLDER_MIME = 'application/vnd.google-apps.folder';
const FINALIZE_TWO_FILE_DAYS = 5;

import { normalizePeriodName } from './dateUtils';
export { normalizePeriodName };

export class GoogleDriveSync {
  private accessToken = '';
  private tokenExpiresAt = 0;
  private rootFolderId = '';

  private tickerFolderIds = new Map<string, string>();
  private periodEntries = new Map<string, Map<string, PeriodEntry>>();
  private latestShowcaseFiles = new Map<string, LatestShowcaseEntry[]>();
  private folderLocks = new Map<string, Promise<string>>();
  private inventoryLoaded = false;

  isEnabled(): boolean {
    return config.gdrive.enabled || this.inventoryLoaded;
  }

  canDirectUpload(): boolean {
    return config.gdrive.enabled;
  }

  loadRcloneInventory(inventoryPath: string): void {
    if (!fs.existsSync(inventoryPath)) return;
    const raw = fs.readFileSync(inventoryPath, 'utf8').trim();
    this.inventoryLoaded = true;
    this.periodEntries.clear();
    this.latestShowcaseFiles.clear();
    if (!raw) return;

    const items: Array<{ Path: string; Name: string; Size: number; ModTime?: string }> = JSON.parse(raw);
    let count = 0;
    let latestCount = 0;
    for (const item of items) {
      const parts = (item.Path || '').split('/');
      if (parts.length === 2 && parts[0].trim().toLowerCase() === LATEST_FOLDER_NAME.toLowerCase()) {
        const rawName = parts[1].trim();
        const parsedTicker = parseLatestShowcaseTicker(rawName);
        if (parsedTicker) {
          const arr = this.latestShowcaseFiles.get(parsedTicker) || [];
          arr.push({
            id: item.Path,
            name: rawName,
            size: Number(item.Size || 0),
            createdTime: item.ModTime || ''
          });
          this.latestShowcaseFiles.set(parsedTicker, arr);
          latestCount++;
        }
        continue;
      }
      if (parts.length !== 3) continue;
      if (isSpecialRootFolder(parts[0])) continue;
      const ticker = parts[0].trim().toUpperCase();
      const period = normalizePeriodName(parts[1]);
      const rawFileName = parts[2].trim();
      const fileName = rawFileName.toLowerCase();

      if (!this.periodEntries.has(ticker)) {
        this.periodEntries.set(ticker, new Map());
      }
      if (!this.periodEntries.get(ticker)!.has(period)) {
        this.periodEntries.get(ticker)!.set(period, { folderId: '', files: new Map() });
      }
      this.periodEntries.get(ticker)!.get(period)!.files.set(fileName, {
        id: item.Path,
        name: rawFileName,
        size: Number(item.Size || 0),
        createdTime: item.ModTime || ''
      });
      count++;
    }
    console.log(
      `[Cloud Inventory] Loaded ${count} existing files across ${this.periodEntries.size} tickers (${latestCount} in ${LATEST_FOLDER_NAME}) from Google Drive.`
    );
  }

  getRootFolderId(): string {
    return this.rootFolderId;
  }

  private async getAccessToken(): Promise<string> {
    if (this.accessToken && Date.now() < this.tokenExpiresAt - 60_000) {
      return this.accessToken;
    }

    const body = new URLSearchParams({
      client_id: config.gdrive.clientId,
      client_secret: config.gdrive.clientSecret,
      refresh_token: config.gdrive.refreshToken,
      grant_type: 'refresh_token'
    });

    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString()
    });

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Google OAuth token refresh failed (${res.status}): ${errText}`);
    }

    const json: any = await res.json();
    this.accessToken = json.access_token;
    this.tokenExpiresAt = Date.now() + (Number(json.expires_in) || 3600) * 1000;
    return this.accessToken;
  }

  private async driveFetch(url: string, init: RequestInit = {}, retries = 3): Promise<Response> {
    for (let attempt = 1; attempt <= retries; attempt++) {
      const token = await this.getAccessToken();
      const headers = new Headers(init.headers || {});
      headers.set('Authorization', `Bearer ${token}`);

      const res = await fetch(url, { ...init, headers });
      if (res.ok) return res;

      if ((res.status === 429 || res.status >= 500) && attempt < retries) {
        const delay = 1000 * Math.pow(2, attempt - 1);
        await new Promise((r) => setTimeout(r, delay));
        continue;
      }

      const text = await res.text();
      throw new Error(`Google Drive API error (${res.status}) on ${url}: ${text}`);
    }
    throw new Error(`Google Drive API retries exhausted for ${url}`);
  }

  private async listQuery(q: string, fields = 'id,name,mimeType,parents,size,createdTime'): Promise<DriveFileItem[]> {
    const all: DriveFileItem[] = [];
    let pageToken = '';

    do {
      const params = new URLSearchParams({
        q,
        pageSize: '1000',
        fields: `nextPageToken,files(${fields})`,
        spaces: 'drive'
      });
      if (pageToken) params.set('pageToken', pageToken);

      const res = await this.driveFetch(`https://www.googleapis.com/drive/v3/files?${params.toString()}`);
      const data: any = await res.json();
      if (Array.isArray(data.files)) {
        all.push(...data.files);
      }
      pageToken = data.nextPageToken || '';
    } while (pageToken);

    return all;
  }

  private async createFolderRaw(name: string, parentId: string): Promise<string> {
    const escaped = name.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    const existing = await this.listQuery(
      `'${parentId}' in parents and name = '${escaped}' and mimeType = '${FOLDER_MIME}' and trashed = false`,
      'id,name,mimeType'
    );
    if (existing.length > 0) {
      return existing[0].id;
    }

    const res = await this.driveFetch('https://www.googleapis.com/drive/v3/files?fields=id,name', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name,
        mimeType: FOLDER_MIME,
        parents: [parentId]
      })
    });
    const created: any = await res.json();
    return created.id;
  }

  async init(): Promise<void> {
    if (!this.canDirectUpload()) return;

    if (config.gdrive.folderId) {
      this.rootFolderId = config.gdrive.folderId;
    } else {
      const folderName = config.gdrive.folderName || 'Earnings';
      this.rootFolderId = await this.createFolderRaw(folderName, 'root');
    }

    console.log(`[Google Drive] Connected to "${config.gdrive.folderName}" folder (ID: ${this.rootFolderId})`);
    await this.buildIndex();
  }

  async syncTickersList(localTickersPath: string): Promise<string[]> {
    const localContent = fs.existsSync(localTickersPath) ? fs.readFileSync(localTickersPath, 'utf8') : '';
    const localTickers = parseTickers(localContent);

    if (!this.isEnabled() || !this.rootFolderId) {
      return localTickers;
    }

    const found = await this.listQuery(
      `'${this.rootFolderId}' in parents and name = 'tickers.txt' and trashed = false`,
      'id,name,mimeType'
    );

    if (found.length === 0) {
      // Upload initial tickers.txt to Google Drive root Earnings folder
      await this.uploadTextFile('tickers.txt', this.rootFolderId, localContent);
      console.log(`[Google Drive] Uploaded tickers.txt (${localTickers.length} tickers) to Earnings/tickers.txt`);
      return localTickers;
    }

    // Download tickers.txt from Google Drive (Drive is the source of truth when user edits it in cloud!)
    const fileId = found[0].id;
    const res = await this.driveFetch(`https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`);
    const driveContent = await res.text();
    const driveTickers = parseTickers(driveContent);

    if (driveTickers.length > 0) {
      // Keep local file in sync too
      if (driveContent.trim() !== localContent.trim()) {
        fs.writeFileSync(localTickersPath, driveContent, 'utf8');
      }
      console.log(`[Google Drive] Loaded ${driveTickers.length} tickers from Earnings/tickers.txt`);
      return driveTickers;
    }

    return localTickers;
  }

  private async uploadTextFile(name: string, parentId: string, content: string, existingFileId?: string): Promise<string> {
    const metadata = existingFileId ? { name } : { name, parents: [parentId] };
    const boundary = '-------EarningsBoundary' + Date.now();
    const body =
      `--${boundary}\r\n` +
      `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
      `${JSON.stringify(metadata)}\r\n` +
      `--${boundary}\r\n` +
      `Content-Type: text/plain; charset=UTF-8\r\n\r\n` +
      `${content}\r\n` +
      `--${boundary}--`;

    const url = existingFileId
      ? `https://www.googleapis.com/upload/drive/v3/files/${existingFileId}?uploadType=multipart&fields=id`
      : `https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id`;

    const res = await this.driveFetch(url, {
      method: existingFileId ? 'PATCH' : 'POST',
      headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
      body
    });
    const json: any = await res.json();
    return json.id;
  }

  async buildIndex(): Promise<void> {
    this.tickerFolderIds.clear();
    this.periodEntries.clear();
    this.latestShowcaseFiles.clear();

    // 1. List ticker folders under Earnings/
    const tickerFolders = await this.listQuery(
      `'${this.rootFolderId}' in parents and mimeType = '${FOLDER_MIME}' and trashed = false`
    );

    const parentIdToTicker = new Map<string, string>();
    for (const tf of tickerFolders) {
      if (isSpecialRootFolder(tf.name)) continue;
      const t = tf.name.trim().toUpperCase();
      this.tickerFolderIds.set(t, tf.id);
      parentIdToTicker.set(tf.id, t);
    }

    if (tickerFolders.length === 0) {
      console.log('[Google Drive] Index built: 0 ticker folders currently in Drive.');
      return;
    }

    // 2. Batch-list quarter subfolders inside ticker folders
    const tickerIds = Array.from(parentIdToTicker.keys());
    const quarterFolders: DriveFileItem[] = [];
    const batchSize = 30;

    for (let i = 0; i < tickerIds.length; i += batchSize) {
      const chunk = tickerIds.slice(i, i + batchSize);
      const parentsClause = chunk.map((id) => `'${id}' in parents`).join(' or ');
      const items = await this.listQuery(
        `(${parentsClause}) and mimeType = '${FOLDER_MIME}' and trashed = false`
      );
      quarterFolders.push(...items);
    }

    const quarterIdToOwner = new Map<string, { ticker: string; period: string }>();
    for (const qf of quarterFolders) {
      const parentId = qf.parents?.[0];
      if (!parentId) continue;
      const ticker = parentIdToTicker.get(parentId);
      if (!ticker) continue;
      const period = normalizePeriodName(qf.name);

      if (!this.periodEntries.has(ticker)) {
        this.periodEntries.set(ticker, new Map());
      }
      this.periodEntries.get(ticker)!.set(period, {
        folderId: qf.id,
        files: new Map()
      });
      quarterIdToOwner.set(qf.id, { ticker, period });
    }

    // 3. Batch-list PDF files inside quarter folders
    const quarterIds = Array.from(quarterIdToOwner.keys());
    let totalFiles = 0;

    for (let i = 0; i < quarterIds.length; i += batchSize) {
      const chunk = quarterIds.slice(i, i + batchSize);
      const parentsClause = chunk.map((id) => `'${id}' in parents`).join(' or ');
      const files = await this.listQuery(
        `(${parentsClause}) and mimeType != '${FOLDER_MIME}' and trashed = false`
      );
      for (const f of files) {
        const parentId = f.parents?.[0];
        if (!parentId) continue;
        const owner = quarterIdToOwner.get(parentId);
        if (!owner) continue;
        const entry = this.periodEntries.get(owner.ticker)?.get(owner.period);
        if (entry) {
          entry.files.set(f.name.toLowerCase(), {
            id: f.id,
            name: f.name,
            size: Number(f.size || 0),
            createdTime: f.createdTime || ''
          });
          totalFiles++;
        }
      }
    }

    console.log(
      `[Google Drive] Index built: ${this.tickerFolderIds.size} tickers, ${quarterIds.length} quarter folders, ${totalFiles} files.`
    );
  }

  hasFile(ticker: string, period: string, filename: string): boolean {
    const p = normalizePeriodName(period);
    const entry = this.periodEntries.get(ticker.toUpperCase())?.get(p);
    if (!entry) return false;
    const f = entry.files.get(filename.toLowerCase());
    return Boolean(f && f.size >= 1024);
  }

  getCloudCallDate(ticker: string, period: string): string | null {
    const p = normalizePeriodName(period);
    const upper = ticker.toUpperCase();
    const entry = this.periodEntries.get(upper)?.get(p);
    if (!entry) return null;
    for (const fname of entry.files.keys()) {
      const m = fname.match(/\((20\d\d-\d{2}-\d{2})\)\.pdf$/i);
      if (m) return m[1];
    }
    return null;
  }

  isPeriodCompleteOrSettled(
    ticker: string,
    period: string,
    requireSlides: boolean = true,
    forceSlidesRecheck: boolean = false
  ): {
    complete3: boolean;
    settled2: boolean;
    hasTranscript: boolean;
    hasReport: boolean;
    hasSlides: boolean;
    hasMerged: boolean;
  } {
    const p = normalizePeriodName(period);
    const upper = ticker.toUpperCase();
    const entry = this.periodEntries.get(upper)?.get(p);

    const hasTranscript = Boolean(entry?.files.get('transcript.pdf')?.size && entry.files.get('transcript.pdf')!.size >= 1024);
    const reportSize = entry?.files.get('report.pdf')?.size || 0;
    const hasReport = reportSize >= 25_000;
    const hasSlides = Boolean(entry?.files.get('slides.pdf')?.size && entry.files.get('slides.pdf')!.size >= 1024);

    // Any merged PDF matching `_${upper} - ${p}*.pdf`
    let hasMerged = false;
    if (entry) {
      const prefix = `_${upper.toLowerCase()} - ${p.toLowerCase()}`;
      for (const [fname, finfo] of entry.files.entries()) {
        if (fname.startsWith(prefix) && fname.endsWith('.pdf') && finfo.size >= 1024) {
          hasMerged = true;
          break;
        }
      }
    }

    const complete3 = hasTranscript && hasReport && hasSlides && hasMerged;
    let settled2 = false;
    if (hasTranscript && hasReport && !hasSlides && hasMerged) {
      if (!requireSlides) {
        settled2 = true;
      } else if (!forceSlidesRecheck) {
        const created = entry?.files.get('transcript.pdf')?.createdTime;
        if (created) {
          const ageDays = (Date.now() - new Date(created).getTime()) / 86_400_000;
          if (ageDays > FINALIZE_TWO_FILE_DAYS) {
            settled2 = true;
          }
        }
      }
    }

    return { complete3, settled2, hasTranscript, hasReport, hasSlides, hasMerged };
  }

  pullCloudSourcesForMergeIfNeeded(ticker: string, period: string, periodDir: string): void {
    if (!this.inventoryLoaded) return;
    const upper = ticker.toUpperCase();
    const normPeriod = normalizePeriodName(period);
    const state = this.isPeriodCompleteOrSettled(upper, normPeriod);

    const needTranscript = state.hasTranscript && !fs.existsSync(path.join(periodDir, 'transcript.pdf'));
    const needReport = state.hasReport && !fs.existsSync(path.join(periodDir, 'report.pdf'));

    if (!needTranscript && !needReport) return;

    const includes: string[] = [];
    if (needTranscript) includes.push('--include', 'transcript.pdf');
    if (needReport) includes.push('--include', 'report.pdf');

    try {
      const folderName = config.gdrive.folderName || 'Earnings';
      execFileSync(
        'rclone',
        [
          'copy',
          `gdrive:${folderName}/${upper}/${normPeriod}`,
          periodDir,
          '--ignore-existing',
          ...includes
        ],
        { stdio: 'ignore', timeout: 90000 }
      );
    } catch (err: any) {
      console.warn(`[Google Drive] Warning pulling cloud sources for ${upper}/${normPeriod}: ${err?.message || err}`);
    }

    // If report.pdf was pulled from cloud but is corrupt or < 3 pages, delete it locally and purge from cloud
    const localReport = path.join(periodDir, 'report.pdf');
    if (fs.existsSync(localReport) && !validatePdfFile(localReport, 3)) {
      try { fs.unlinkSync(localReport); } catch {}
      try {
        const folderName = config.gdrive.folderName || 'Earnings';
        execFileSync('rclone', ['deletefile', `gdrive:${folderName}/${upper}/${normPeriod}/report.pdf`], {
          stdio: 'ignore',
          timeout: 20000
        });
      } catch {}
    }
  }

  private async ensureLockedFolder(lockKey: string, name: string, parentId: string): Promise<string> {
    if (this.folderLocks.has(lockKey)) {
      return this.folderLocks.get(lockKey)!;
    }
    const p = this.createFolderRaw(name, parentId).finally(() => {
      this.folderLocks.delete(lockKey);
    });
    this.folderLocks.set(lockKey, p);
    return p;
  }

  async ensureQuarterFolder(ticker: string, period: string): Promise<string> {
    const upper = ticker.toUpperCase();
    const normPeriod = normalizePeriodName(period);

    const existingPeriod = this.periodEntries.get(upper)?.get(normPeriod);
    if (existingPeriod?.folderId) {
      return existingPeriod.folderId;
    }

    let tickerFolderId = this.tickerFolderIds.get(upper);
    if (!tickerFolderId) {
      tickerFolderId = await this.ensureLockedFolder(`ticker:${upper}`, upper, this.rootFolderId);
      this.tickerFolderIds.set(upper, tickerFolderId);
    }

    const qFolderId = await this.ensureLockedFolder(`period:${upper}:${normPeriod}`, normPeriod, tickerFolderId);
    if (!this.periodEntries.has(upper)) {
      this.periodEntries.set(upper, new Map());
    }
    if (!this.periodEntries.get(upper)!.has(normPeriod)) {
      this.periodEntries.get(upper)!.set(normPeriod, {
        folderId: qFolderId,
        files: new Map()
      });
    }
    return qFolderId;
  }

  async uploadPdfIfMissing(
    ticker: string,
    period: string,
    filename: string,
    localPath: string
  ): Promise<'UPLOADED' | 'EXISTED_IN_DRIVE' | 'SKIPPED'> {
    if (!this.canDirectUpload()) return 'SKIPPED';
    if (!fs.existsSync(localPath)) return 'SKIPPED';

    const stat = fs.statSync(localPath);
    if (stat.size < 1024) return 'SKIPPED';

    const upper = ticker.toUpperCase();
    const normPeriod = normalizePeriodName(period);

    if (this.hasFile(upper, normPeriod, filename)) {
      return 'EXISTED_IN_DRIVE';
    }

    const folderId = await this.ensureQuarterFolder(upper, normPeriod);
    const fileBytes = fs.readFileSync(localPath);

    const metadata = JSON.stringify({
      name: filename,
      parents: [folderId],
      mimeType: 'application/pdf'
    });

    const boundary = '-------EarningsPdfBoundary' + Date.now() + Math.random().toString(16).slice(2);
    const preamble = Buffer.from(
      `--${boundary}\r\n` +
      `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
      `${metadata}\r\n` +
      `--${boundary}\r\n` +
      `Content-Type: application/pdf\r\n\r\n`,
      'utf8'
    );
    const ending = Buffer.from(`\r\n--${boundary}--`, 'utf8');
    const multipartBody = Buffer.concat([preamble, fileBytes, ending]);

    const res = await this.driveFetch(
      'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,size,createdTime',
      {
        method: 'POST',
        headers: {
          'Content-Type': `multipart/related; boundary=${boundary}`,
          'Content-Length': String(multipartBody.length)
        },
        body: multipartBody
      }
    );

    const uploaded: any = await res.json();
    const entry = this.periodEntries.get(upper)?.get(normPeriod);
    if (entry) {
      entry.files.set(filename.toLowerCase(), {
        id: uploaded.id,
        name: filename,
        size: Number(uploaded.size || stat.size),
        createdTime: uploaded.createdTime || new Date().toISOString()
      });

      // If uploading a merged package, purge any obsolete merged packages from Google Drive
      if (filename.startsWith('_')) {
        const prefix = `_${upper.toLowerCase()} - ${normPeriod.toLowerCase()}`;
        for (const [fname, finfo] of Array.from(entry.files.entries())) {
          if (fname.startsWith(prefix) && fname.endsWith('.pdf') && fname !== filename.toLowerCase() && finfo.id) {
            try {
              await this.driveFetch(`https://www.googleapis.com/drive/v3/files/${finfo.id}`, { method: 'DELETE' });
              entry.files.delete(fname);
              console.log(`[Google Drive] Purged obsolete merged file from Drive: ${fname}`);
            } catch {}
          }
        }
      }
    }

    return 'UPLOADED';
  }

  getLatestShowcaseFilesForTicker(ticker: string): LatestShowcaseEntry[] {
    return this.latestShowcaseFiles.get(ticker.toUpperCase()) || [];
  }

  getLatestMergedCloudFilename(ticker: string, period: string): string | null {
    const upper = ticker.toUpperCase();
    const normPeriod = normalizePeriodName(period);
    const entry = this.periodEntries.get(upper)?.get(normPeriod);
    if (!entry) return null;

    const prefix = `_${upper.toLowerCase()} - ${normPeriod.toLowerCase()}`;
    let chosen: { name: string; isDated: boolean; size: number } | null = null;
    for (const [fname, finfo] of entry.files.entries()) {
      if (!fname.startsWith(prefix) || !fname.endsWith('.pdf') || finfo.size < 1024) continue;
      const isDated = /\(20\d\d-\d{2}-\d{2}\)\.pdf$/i.test(fname);
      if (!chosen || (isDated && !chosen.isDated) || (isDated === chosen.isDated && finfo.size > chosen.size)) {
        chosen = { name: finfo.name || fname, isDated, size: finfo.size };
      }
    }
    return chosen ? chosen.name : null;
  }

  syncLatestShowcase(params: {
    ticker: string;
    period: string;
    callDate?: string | null;
    localMergedPath?: string;
    hasCoreTwo: boolean;
    useRclone: boolean;
    forceOverwrite?: boolean;
  }): void {
    const { ticker, period, callDate, localMergedPath, hasCoreTwo, useRclone, forceOverwrite } = params;
    if (!hasCoreTwo) return;

    const upper = ticker.toUpperCase();
    const normPeriod = normalizePeriodName(period);
    const targetName = getLatestShowcaseFilename(upper, normPeriod, callDate);
    const latestLocalDir = path.join(config.paths.data, LATEST_FOLDER_NAME);
    let localLatestPath: string | undefined;

    if (localMergedPath && validatePdfFile(localMergedPath)) {
      try {
        fs.mkdirSync(latestLocalDir, { recursive: true });
        for (const existingName of fs.readdirSync(latestLocalDir)) {
          if (
            parseLatestShowcaseTicker(existingName) === upper &&
            existingName.toLowerCase() !== targetName.toLowerCase()
          ) {
            try {
              fs.unlinkSync(path.join(latestLocalDir, existingName));
            } catch {}
          }
        }
        const destPath = path.join(latestLocalDir, targetName);
        fs.copyFileSync(localMergedPath, destPath);
        localLatestPath = destPath;
      } catch (err: any) {
        console.warn(`[${LATEST_FOLDER_NAME}] Local copy warning for ${upper}: ${err?.message || err}`);
      }
    }

    if (!useRclone) return;

    const folderName = config.gdrive.folderName || 'Earnings';
    const existingCloud = this.getLatestShowcaseFilesForTicker(upper);
    const alreadyMatchesExact = existingCloud.some(
      (f) => f.name.toLowerCase() === targetName.toLowerCase() && f.size >= 1024
    );
    const staleCloudFiles = existingCloud.filter((f) => f.name.toLowerCase() !== targetName.toLowerCase());

    let cloudReady = alreadyMatchesExact;
    if (localLatestPath && (forceOverwrite || !alreadyMatchesExact)) {
      try {
        execFileSync(
          'rclone',
          ['copyto', localLatestPath, `gdrive:${folderName}/${LATEST_FOLDER_NAME}/${targetName}`],
          { stdio: 'ignore', timeout: 90000 }
        );
        cloudReady = true;
        console.log(`[${LATEST_FOLDER_NAME}] Uploaded ${targetName} to Google Drive`);
      } catch (err: any) {
        console.warn(`[${LATEST_FOLDER_NAME}] Cloud upload warning for ${upper}: ${err?.message || err}`);
      }
    } else if (!alreadyMatchesExact) {
      const cloudMergedName = this.getLatestMergedCloudFilename(upper, normPeriod);
      if (cloudMergedName) {
        try {
          execFileSync(
            'rclone',
            [
              'copyto',
              `gdrive:${folderName}/${upper}/${normPeriod}/${cloudMergedName}`,
              `gdrive:${folderName}/${LATEST_FOLDER_NAME}/${targetName}`
            ],
            { stdio: 'ignore', timeout: 90000 }
          );
          cloudReady = true;
          console.log(`[${LATEST_FOLDER_NAME}] Copied ${targetName} in Google Drive`);
        } catch (err: any) {
          console.warn(`[${LATEST_FOLDER_NAME}] Cloud copy warning for ${upper}: ${err?.message || err}`);
        }
      }
    }

    if (!cloudReady) return;

    const remainingEntries: LatestShowcaseEntry[] = [
      {
        id: `${LATEST_FOLDER_NAME}/${targetName}`,
        name: targetName,
        size: localLatestPath && fs.existsSync(localLatestPath) ? fs.statSync(localLatestPath).size : 1024,
        createdTime: new Date().toISOString()
      }
    ];
    for (const stale of staleCloudFiles) {
      try {
        execFileSync(
          'rclone',
          ['deletefile', `gdrive:${folderName}/${LATEST_FOLDER_NAME}/${stale.name}`],
          { stdio: 'ignore', timeout: 30000 }
        );
        console.log(`[${LATEST_FOLDER_NAME}] Removed old file ${stale.name} from Google Drive`);
      } catch (err: any) {
        console.warn(`[${LATEST_FOLDER_NAME}] Cloud delete warning for ${stale.name}: ${err?.message || err}`);
        remainingEntries.push(stale);
      }
    }
    this.latestShowcaseFiles.set(upper, remainingEntries);
  }
}

export const gdriveSync = new GoogleDriveSync();
