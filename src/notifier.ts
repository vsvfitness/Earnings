import https from 'https';

export interface TickerSummaryEntry {
  ticker: string;
  period: string;
  status: string;
  downloaded: string[];
  existed: string[];
  missing: string[];
  hasMerged?: boolean;
  callDate?: string;
  manualRequest?: boolean;
}

const httpsAgent = new https.Agent({ rejectUnauthorized: false });

export function formatTelegramMessage(entries: TickerSummaryEntry[]): string | null {
  const newItems: TickerSummaryEntry[] = [];
  const updatedItems: TickerSummaryEntry[] = [];
  const alreadySyncedItems: TickerSummaryEntry[] = [];

  for (const item of entries) {
    if (item.downloaded && item.downloaded.length > 0) {
      if (item.existed.length === 0 || item.status.includes('NEW')) {
        newItems.push(item);
      } else {
        updatedItems.push(item);
      }
    } else if (item.manualRequest && item.existed && item.existed.length > 0) {
      alreadySyncedItems.push(item);
    }
  }

  if (newItems.length === 0 && updatedItems.length === 0 && alreadySyncedItems.length === 0) {
    return null;
  }

  const mapFileToRu = (name: string): string => {
    if (name === 'transcript.pdf') return 'Звонок';
    if (name === 'slides.pdf') return 'Слайды';
    if (name === 'report.pdf') return 'Отчёт';
    return name;
  };

  const sortOrder = ['transcript.pdf', 'slides.pdf', 'report.pdf'];
  const sortFiles = (files: string[]) => {
    return [...files].sort((a, b) => {
      const ai = sortOrder.indexOf(a);
      const bi = sortOrder.indexOf(b);
      return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
    });
  };

  const formatPeriodLabel = (item: TickerSummaryEntry) => {
    return item.callDate ? `${item.period}, ${item.callDate}` : item.period;
  };

  const lines: string[] = ['🔔 <b>Earnings Update</b>\n'];

  if (newItems.length > 0) {
    lines.push('🆕 <b>Новые кварталы:</b>');
    for (const item of newItems) {
      const parts = sortFiles(item.downloaded).map(mapFileToRu).join(' + ');
      lines.push(`• <b>${item.ticker}</b> (${formatPeriodLabel(item)}) — ${parts}`);
    }
    lines.push('');
  }

  if (updatedItems.length > 0) {
    lines.push('🔄 <b>Обновления:</b>');
    for (const item of updatedItems) {
      const parts = sortFiles(item.downloaded).map(mapFileToRu).join(', ');
      lines.push(`• <b>${item.ticker}</b> (${formatPeriodLabel(item)}) — +${parts}`);
    }
    lines.push('');
  }

  if (alreadySyncedItems.length > 0) {
    lines.push('✅ <b>Уже загружено на Google Диск:</b>');
    for (const item of alreadySyncedItems) {
      const parts = sortFiles(item.existed).map(mapFileToRu).join(' + ');
      lines.push(`• <b>${item.ticker}</b> (${formatPeriodLabel(item)}) — ${parts}`);
    }
    lines.push('');
  }

  return lines.join('\n').trim();
}

export function buildInlineKeyboard(entries: TickerSummaryEntry[]): any | undefined {
  const readyTickers: string[] = [];
  for (const item of entries) {
    if (item.hasMerged && !readyTickers.includes(item.ticker)) {
      readyTickers.push(item.ticker);
    }
  }

  if (readyTickers.length === 0) return undefined;

  const rows: any[] = [];
  for (let i = 0; i < readyTickers.length; i += 2) {
    const row = [{ text: `📄 Скачать ${readyTickers[i]}`, callback_data: `get:${readyTickers[i]}` }];
    if (i + 1 < readyTickers.length) {
      row.push({ text: `📄 Скачать ${readyTickers[i + 1]}`, callback_data: `get:${readyTickers[i + 1]}` });
    }
    rows.push(row);
  }

  return { inline_keyboard: rows };
}

interface TelegramPostResult {
  ok: boolean;
  retryable: boolean;
  retryAfterMs?: number;
  detail: string;
}

function formatRequestError(err: any): string {
  if (!err) return 'Unknown error';
  const parts: string[] = [];
  if (err.code) parts.push(String(err.code));
  if (err.message) parts.push(String(err.message));
  if (Array.isArray(err.errors) && err.errors.length > 0) {
    const inner = err.errors
      .map((e: any) => {
        const sub: string[] = [];
        if (e?.code) sub.push(String(e.code));
        if (e?.message) sub.push(String(e.message));
        return sub.length > 0 ? sub.join(' ') : String(e);
      })
      .join('; ');
    parts.push(`[${inner}]`);
  }
  return parts.length > 0 ? parts.join(' ') : String(err);
}

function postTelegramOnce(botToken: string, payload: string, useIPv4: boolean): Promise<TelegramPostResult> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (res: TelegramPostResult) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };

    const req = https.request(
      {
        hostname: 'api.telegram.org',
        path: `/bot${botToken}/sendMessage`,
        method: 'POST',
        agent: httpsAgent,
        timeout: 15000,
        ...(useIPv4 ? { family: 4 } : {}),
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload)
        }
      },
      (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => {
          const status = res.statusCode ?? 0;
          if (status === 200) {
            return finish({ ok: true, retryable: false, detail: '200 OK' });
          }
          if (status === 429) {
            let retryAfterMs: number | undefined;
            try {
              const parsed = JSON.parse(body);
              const sec = Number(parsed?.parameters?.retry_after);
              if (Number.isFinite(sec) && sec > 0) {
                retryAfterMs = Math.min(sec * 1000, 15000);
              }
            } catch {}
            return finish({ ok: false, retryable: true, retryAfterMs, detail: `HTTP 429: ${body}` });
          }
          const retryable = status === 0 || status >= 500;
          finish({ ok: false, retryable, detail: `HTTP ${status}: ${body}` });
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error('Request timeout after 15000ms'));
    });

    req.on('error', (err) => {
      finish({ ok: false, retryable: true, detail: formatRequestError(err) });
    });

    req.write(payload);
    req.end();
  });
}

export async function sendTelegramMessage(
  text: string,
  token?: string,
  chatId?: string,
  replyMarkup?: any
): Promise<boolean> {
  const botToken = token || process.env.TELEGRAM_BOT_TOKEN;
  const targetChatId = chatId || process.env.TELEGRAM_CHAT_ID;

  if (!botToken || !targetChatId) {
    console.log('[Telegram] Skipping notification: TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID not provided.');
    return false;
  }

  const bodyObj: any = {
    chat_id: targetChatId,
    text: text,
    parse_mode: 'HTML',
    disable_web_page_preview: true
  };

  if (replyMarkup) {
    bodyObj.reply_markup = replyMarkup;
  }

  const payload = JSON.stringify(bodyObj);
  const maxAttempts = 4;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const useIPv4 = attempt <= 3;
    const res = await postTelegramOnce(botToken, payload, useIPv4);
    if (res.ok) {
      return true;
    }

    console.error(`[Telegram] Attempt ${attempt}/${maxAttempts} failed: ${res.detail}`);
    if (!res.retryable || attempt === maxAttempts) {
      return false;
    }

    const delayMs = res.retryAfterMs ?? 1500 * Math.pow(2, attempt - 1);
    await new Promise((r) => setTimeout(r, delayMs));
  }

  return false;
}
