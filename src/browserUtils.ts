import { chromium, Browser, BrowserContext, Page } from 'playwright';
import { config } from './config';
import { logger } from './logger';
import fs from 'fs';
import path from 'path';

let browser: Browser | null = null;
let context: BrowserContext | null = null;
let initPromise: Promise<BrowserContext> | null = null;

export async function getBrowserContext(): Promise<BrowserContext> {
  if (context) return context;
  if (initPromise) return initPromise;

  initPromise = (async () => {
    logger.info('Initializing Playwright standard context...');
    browser = await chromium.launch({
      headless: config.headless,
      args: [
        '--disable-blink-features=AutomationControlled',
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage'
      ]
    });

    context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      acceptDownloads: true,
      ignoreHTTPSErrors: true,
      userAgent:
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
    });

    return context;
  })();

  try {
    return await initPromise;
  } finally {
    initPromise = null;
  }
}

export function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return new Promise<T>((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`Timeout after ${ms}ms (${label})`)), ms);
    promise.then(
      (v) => {
        if (timer) clearTimeout(timer);
        resolve(v);
      },
      (err) => {
        if (timer) clearTimeout(timer);
        reject(err);
      }
    );
  });
}

export async function closeBrowser() {
  initPromise = null;
  const ctx = context;
  const br = browser;
  context = null;
  browser = null;
  if (ctx) {
    await withTimeout(ctx.close().catch(() => {}), 5000, 'context.close').catch(() => {});
  }
  if (br) {
    let closed = false;
    await withTimeout(
      br
        .close()
        .then(() => {
          closed = true;
        })
        .catch(() => {}),
      5000,
      'browser.close'
    ).catch(() => {});
    if (!closed) {
      try {
        (br as any)._connection?.close?.();
      } catch {}
    }
  }
}

export async function takeScreenshot(page: Page, name: string) {
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const filename = path.join(config.paths.debug, `${name}-${timestamp}.png`);
  fs.mkdirSync(config.paths.debug, { recursive: true });
  await page.screenshot({ path: filename, fullPage: true });
  logger.info(`Screenshot saved to ${filename}`);
}

export async function saveHtml(page: Page, name: string) {
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const filename = path.join(config.paths.debug, `${name}-${timestamp}.html`);
  fs.mkdirSync(config.paths.debug, { recursive: true });
  const html = await page.content();
  fs.writeFileSync(filename, html);
  logger.info(`HTML snapshot saved to ${filename}`);
}
