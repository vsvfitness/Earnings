import https from 'https';
import fs from 'fs';
import path from 'path';
import { parseTickers } from './parser';

export interface CalendarEvent {
  symbol: string;
  name: string;
  time: string;
  marketCapStr: string;
  marketCapNum: number;
}

export interface DayCalendar {
  dateStr: string;
  dayName: string;
  dayFormatted: string;
  relativeLabel: string;
  events: CalendarEvent[];
}

const httpsAgent = new https.Agent({ rejectUnauthorized: false });

function parseMarketCap(str?: string): number {
  if (!str) return 0;
  const num = Number(str.replace(/[$,]/g, ''));
  return isNaN(num) ? 0 : num;
}

export function formatMarketCap(num: number): string {
  if (!num || num === 0) return '';
  if (num >= 1e12) return '$' + (num / 1e12).toFixed(1) + 'T';
  if (num >= 1e9) return '$' + (num / 1e9).toFixed(1) + 'B';
  if (num >= 1e6) return '$' + (num / 1e6).toFixed(1) + 'M';
  return '$' + num.toLocaleString();
}

async function fetchNasdaqDate(
  dateStr: string,
  tracked: Set<string>
): Promise<{ ok: boolean; events: CalendarEvent[] }> {
  return new Promise((resolve) => {
    let settled = false;
    let req: ReturnType<typeof https.get> | null = null;
    const hardTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      console.error(`Nasdaq fetch error for ${dateStr}: Hard timeout after 13000ms`);
      try {
        req?.destroy(new Error('Hard timeout after 13000ms'));
      } catch {}
      resolve({ ok: false, events: [] });
    }, 13_000);

    const finish = (result: { ok: boolean; events: CalendarEvent[] }) => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      resolve(result);
    };

    try {
      req = https.get(
        `https://api.nasdaq.com/api/calendar/earnings?date=${dateStr}`,
        {
          agent: httpsAgent,
          timeout: 12_000,
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
            Accept: 'application/json, text/plain, */*'
          }
        },
        (res) => {
          const status = res.statusCode ?? 0;
          if (status !== 200) {
            res.resume();
            console.error(`Nasdaq fetch error for ${dateStr}: HTTP ${status}`);
            return finish({ ok: false, events: [] });
          }

          let body = '';
          res.on('data', (c) => (body += c));
          res.on('end', () => {
            try {
              const json = JSON.parse(body);
              const rows = (json.data && json.data.rows) || [];
              const matched: CalendarEvent[] = [];

              for (const r of rows) {
                const sym = (r.symbol || '').trim().toUpperCase();
                if (tracked.has(sym)) {
                  matched.push({
                    symbol: sym,
                    name: r.name || sym,
                    time: r.time || '',
                    marketCapStr: r.marketCap || '',
                    marketCapNum: parseMarketCap(r.marketCap)
                  });
                }
              }

              // Sort by market capitalization descending (крупнейшие компании вверху)
              matched.sort((a, b) => b.marketCapNum - a.marketCapNum);
              finish({ ok: true, events: matched });
            } catch (parseErr: any) {
              console.error(`Nasdaq parse error for ${dateStr}:`, parseErr?.message || parseErr);
              finish({ ok: false, events: [] });
            }
          });
          res.on('error', (err) => {
            console.error(`Nasdaq stream error for ${dateStr}:`, err.message || err);
            finish({ ok: false, events: [] });
          });
        }
      );

      req.on('timeout', () => {
        req?.destroy(new Error('Request timeout after 12000ms'));
      });

      req.on('error', (err) => {
        console.error(`Nasdaq fetch error for ${dateStr}:`, err.message || err);
        finish({ ok: false, events: [] });
      });
    } catch (err: any) {
      console.error(`Nasdaq fetch error for ${dateStr}:`, err?.message || err);
      finish({ ok: false, events: [] });
    }
  });
}

export async function generateEarningsCalendar(tickersFilePath: string = 'tickers.txt'): Promise<string | null> {
  let tracked = new Set<string>();
  if (fs.existsSync(tickersFilePath)) {
    const raw = fs.readFileSync(tickersFilePath, 'utf8');
    tracked = new Set(parseTickers(raw));
  }

  const dayNames = ['Вс', 'Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб'];
  const today = new Date();
  const targetDates: Array<{
    d: number;
    dayOfWeek: number;
    dayFormatted: string;
    relativeLabel: string;
    dateStr: string;
  }> = [];

  for (let d = 0; d < 8; d++) {
    const dt = new Date(today.getTime() + d * 86400000);
    const dayOfWeek = dt.getDay();
    if (dayOfWeek === 0 || dayOfWeek === 6) continue; // пропускаем субботу и воскресенье

    const y = dt.getFullYear();
    const m = String(dt.getMonth() + 1).padStart(2, '0');
    const day = String(dt.getDate()).padStart(2, '0');
    targetDates.push({
      d,
      dayOfWeek,
      dayFormatted: `${day}.${m}`,
      relativeLabel: d === 0 ? 'Сегодня' : d === 1 ? 'Завтра' : dayNames[dayOfWeek],
      dateStr: `${y}-${m}-${day}`
    });
  }

  const results = await Promise.all(
    targetDates.map(async (target) => ({
      target,
      res: await fetchNasdaqDate(target.dateStr, tracked)
    }))
  );

  const succeededCount = results.filter((item) => item.res.ok).length;
  if (targetDates.length > 0 && succeededCount === 0) {
    return null;
  }

  const days: DayCalendar[] = [];
  for (const { target, res } of results) {
    if (res.ok && res.events.length > 0) {
      days.push({
        dateStr: target.dateStr,
        dayName: dayNames[target.dayOfWeek],
        dayFormatted: target.dayFormatted,
        relativeLabel: target.relativeLabel,
        events: res.events
      });
    }
  }

  if (days.length === 0) {
    return '📅 <b>Календарь отчётов (на 7 дней):</b>\n\nВ ближайшие 7 дней среди ваших отслеживаемых компаний отчётов не запланировано.';
  }

  const lines: string[] = ['📅 <b>Календарь отчётов ваших компаний (на 7 дней):</b>\n'];

  for (const day of days) {
    lines.push(`📌 <b>${day.dayName}, ${day.dayFormatted} (${day.relativeLabel}):</b>`);
    for (const ev of day.events) {
      const capFormatted = formatMarketCap(ev.marketCapNum);
      const capTag = capFormatted ? ` [${capFormatted}]` : '';

      let timeBadge = '';
      if (ev.time.includes('pre')) {
        timeBadge = ' ☀️';
      } else if (ev.time.includes('after')) {
        timeBadge = ' 🌑';
      }

      lines.push(`  • <b>${ev.symbol}</b>${capTag}${timeBadge}`);
    }
    lines.push('');
  }

  const dt = new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Vilnius' });
  lines.push(`<i>Обновлено: ${dt}</i>`);

  return lines.join('\n').trim();
}
