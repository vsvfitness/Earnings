export type MacroCountryCode = 'US' | 'EU' | 'GB' | 'JP' | 'CN' | 'DE';

export interface MacroCalendarEvent {
  id: string;
  dateYmd: string;         // Europe/Tallinn YYYY-MM-DD
  dayMonthRu: string;      // e.g. '23.12'
  weekdayRu: string;       // Пн, Вт, Ср, Чт, Пт, Сб, Вс
  timeTallinn: string;     // HH:mm in Europe/Tallinn
  timestampMs: number;
  countryCode: MacroCountryCode;
  countryRu: string;       // США, Еврозона, Великобритания, Япония, Китай, Германия
  countryFlag: string;     // 🇺🇸, 🇪🇺, 🇬🇧, 🇯🇵, 🇨🇳, 🇩🇪
  title: string;           // Indicator name from source API
  importance: 'high' | 'medium';
  forecast: string | null;
  previous: string | null;
}

const COUNTRY_META: Record<MacroCountryCode, { ru: string; flag: string }> = {
  US: { ru: 'США', flag: '🇺🇸' },
  EU: { ru: 'Еврозона', flag: '🇪🇺' },
  GB: { ru: 'Великобритания', flag: '🇬🇧' },
  JP: { ru: 'Япония', flag: '🇯🇵' },
  CN: { ru: 'Китай', flag: '🇨🇳' },
  DE: { ru: 'Германия', flag: '🇩🇪' }
};

const FF_CURRENCY_TO_CODE: Record<string, MacroCountryCode> = {
  USD: 'US',
  EUR: 'EU',
  GBP: 'GB',
  JPY: 'JP',
  CNY: 'CN'
};

const NOISE_PATTERN =
  /\b(Bill Auction|Bond Auction|Note Auction|TIPS Auction|Car Registration|Redbook|Distributive Trades|Baker Hughes|MBA |Mortgage |API Weekly|CFTC|Speaks|Speech|Summit)\b/i;

const IMPORTANT_SPEECH_PATTERN = /\b(Fed|FOMC|Powell|ECB|Lagarde|BoE|BoJ|Interest Rate)\b/i;

const CORE_MACRO_PATTERN =
  /\b(Interest Rate|Loan Prime Rate|Deposit Facility Rate|CPI|Inflation|PCE|GDP|Payroll|Unemployment|Jobless|PMI|ISM|Retail Sales|Consumer Confidence|Minutes|Durable Goods|PPI|Industrial Production|Trade Balance|Housing Starts|Building Permits|Ifo|ZEW)\b/i;

const WEEKDAY_EN_TO_RU: Record<string, string> = {
  Mon: 'Пн',
  Tue: 'Вт',
  Wed: 'Ср',
  Thu: 'Чт',
  Fri: 'Пт',
  Sat: 'Сб',
  Sun: 'Вс'
};

export function addDaysToYmd(ymd: string, deltaDays: number): string {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

export function formatTallinnPartsFromMs(ms: number): {
  dateYmd: string;
  dayMonthRu: string;
  weekdayRu: string;
  timeTallinn: string;
} {
  const dt = new Date(ms);
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Tallinn',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(dt);

  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value || '';
  const year = get('year');
  const month = get('month');
  const day = get('day');
  const weekdayEn = get('weekday');
  const hour = get('hour').padStart(2, '0');
  const minute = get('minute').padStart(2, '0');

  return {
    dateYmd: `${year}-${month}-${day}`,
    dayMonthRu: `${day}.${month}`,
    weekdayRu: WEEKDAY_EN_TO_RU[weekdayEn] || weekdayEn,
    timeTallinn: `${hour}:${minute}`
  };
}

function formatTvValue(val: unknown, unit: unknown, scale: unknown): string | null {
  if (val === null || val === undefined || val === '') return null;
  const numStr = typeof val === 'number' ? String(Number(val.toFixed(4))) : String(val).trim();
  if (!numStr) return null;

  const u = typeof unit === 'string' ? unit.trim() : '';
  const s = typeof scale === 'string' ? scale.trim() : '';

  if (u === '%') {
    return `${numStr}%`;
  }
  if (u === '$' || u === '€' || u === '£' || u === '¥') {
    return `${u}${numStr}${s}`;
  }
  if (u) {
    return `${numStr}${s} ${u}`;
  }
  return `${numStr}${s}`;
}

function normalizeEventKey(e: MacroCalendarEvent): string {
  const normTitle = e.title.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  return `${e.dateYmd}|${e.timeTallinn}|${e.countryCode}|${normTitle}`;
}

function coreMacroScore(e: MacroCalendarEvent): number {
  const isCore = CORE_MACRO_PATTERN.test(e.title);
  const hasForecast = e.forecast !== null;
  if (isCore && hasForecast) return 3;
  if (isCore) return 2;
  if (hasForecast) return 1;
  return 0;
}

export function selectTopMacroEvents(
  events: MacroCalendarEvent[],
  maxTotal: number,
  minTarget: number
): MacroCalendarEvent[] {
  const seen = new Set<string>();
  const filtered: MacroCalendarEvent[] = [];

  for (const e of events) {
    const isNoise = NOISE_PATTERN.test(e.title);
    if (isNoise && !(e.importance === 'high' && IMPORTANT_SPEECH_PATTERN.test(e.title))) {
      continue;
    }
    const key = normalizeEventKey(e);
    if (seen.has(key)) continue;
    seen.add(key);
    filtered.push(e);
  }

  const high = filtered
    .filter((e) => e.importance === 'high')
    .sort((a, b) => a.timestampMs - b.timestampMs || coreMacroScore(b) - coreMacroScore(a));

  const selected: MacroCalendarEvent[] = high.slice(0, maxTotal);

  if (selected.length < minTarget) {
    const medium = filtered
      .filter((e) => e.importance === 'medium')
      .sort((a, b) => coreMacroScore(b) - coreMacroScore(a) || a.timestampMs - b.timestampMs);

    const needed = Math.min(maxTotal, minTarget) - selected.length;
    selected.push(...medium.slice(0, needed));
  }

  return selected.sort((a, b) => a.timestampMs - b.timestampMs || a.countryCode.localeCompare(b.countryCode));
}

async function fetchTradingViewEvents(fromIso: string, toIso: string): Promise<MacroCalendarEvent[]> {
  const url =
    `https://economic-calendar.tradingview.com/events` +
    `?from=${encodeURIComponent(fromIso)}&to=${encodeURIComponent(toIso)}` +
    `&countries=US,EU,GB,JP,CN,DE&minImportance=0`;

  const headers = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
    Accept: 'application/json',
    Origin: 'https://www.tradingview.com',
    Referer: 'https://www.tradingview.com/'
  };

  let lastErr: unknown;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await fetch(url, {
        headers,
        signal: AbortSignal.timeout(12_000)
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const json: any = await res.json();
      const rows: any[] = Array.isArray(json?.result) ? json.result : [];
      const events: MacroCalendarEvent[] = [];

      for (const row of rows) {
        const code = String(row?.country || '').toUpperCase() as MacroCountryCode;
        const meta = COUNTRY_META[code];
        if (!meta) continue;

        const impNum = Number(row?.importance);
        if (impNum !== 1 && impNum !== 0) continue;

        const tsMs = Date.parse(String(row?.date || ''));
        if (!Number.isFinite(tsMs)) continue;

        const title = String(row?.title || row?.indicator || '').trim();
        if (!title) continue;

        const tParts = formatTallinnPartsFromMs(tsMs);
        events.push({
          id: String(row?.id || `tv_${code}_${tsMs}_${events.length}`),
          dateYmd: tParts.dateYmd,
          dayMonthRu: tParts.dayMonthRu,
          weekdayRu: tParts.weekdayRu,
          timeTallinn: tParts.timeTallinn,
          timestampMs: tsMs,
          countryCode: code,
          countryRu: meta.ru,
          countryFlag: meta.flag,
          title,
          importance: impNum === 1 ? 'high' : 'medium',
          forecast: formatTvValue(row?.forecast, row?.unit, row?.scale),
          previous: formatTvValue(row?.previous, row?.unit, row?.scale)
        });
      }

      return events;
    } catch (err) {
      lastErr = err;
      if (attempt === 1) {
        await new Promise((r) => setTimeout(r, 2000));
      }
    }
  }

  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

async function fetchForexFactoryEvents(): Promise<MacroCalendarEvent[]> {
  const res = await fetch('https://nfs.faireconomy.media/ff_calendar_thisweek.json', {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      Accept: 'application/json'
    },
    signal: AbortSignal.timeout(12_000)
  });

  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }

  const rows: any[] = await res.json();
  if (!Array.isArray(rows)) {
    throw new Error('Unexpected ForexFactory JSON format');
  }

  const events: MacroCalendarEvent[] = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const impact = String(row?.impact || '').trim();
    if (impact !== 'High' && impact !== 'Medium') continue;

    const code = FF_CURRENCY_TO_CODE[String(row?.country || '').toUpperCase()];
    if (!code) continue;
    const meta = COUNTRY_META[code];

    const tsMs = Date.parse(String(row?.date || ''));
    if (!Number.isFinite(tsMs)) continue;

    const title = String(row?.title || '').trim();
    if (!title) continue;

    const forecast = row?.forecast ? String(row.forecast).trim() : '';
    const previous = row?.previous ? String(row.previous).trim() : '';
    const tParts = formatTallinnPartsFromMs(tsMs);

    events.push({
      id: `ff_${code}_${tsMs}_${i}`,
      dateYmd: tParts.dateYmd,
      dayMonthRu: tParts.dayMonthRu,
      weekdayRu: tParts.weekdayRu,
      timeTallinn: tParts.timeTallinn,
      timestampMs: tsMs,
      countryCode: code,
      countryRu: meta.ru,
      countryFlag: meta.flag,
      title,
      importance: impact === 'High' ? 'high' : 'medium',
      forecast: forecast || null,
      previous: previous || null
    });
  }

  return events;
}

async function fetchRawCalendarRange(fromIso: string, toIso: string): Promise<{ events: MacroCalendarEvent[]; source: string }> {
  try {
    const tvEvents = await fetchTradingViewEvents(fromIso, toIso);
    return { events: tvEvents, source: 'TradingView' };
  } catch (tvErr: any) {
    console.warn(`[MacroCalendar] TradingView failed (${tvErr?.message || tvErr}), trying ForexFactory fallback...`);
  }

  const ffEvents = await fetchForexFactoryEvents();
  return { events: ffEvents, source: 'ForexFactory' };
}

export async function fetchTodayMacroEvents(todayYmd: string): Promise<MacroCalendarEvent[]> {
  try {
    const fromIso = `${addDaysToYmd(todayYmd, -1)}T20:00:00.000Z`;
    const toIso = `${addDaysToYmd(todayYmd, 1)}T04:00:00.000Z`;
    const { events, source } = await fetchRawCalendarRange(fromIso, toIso);
    const todayOnly = events.filter((e) => e.dateYmd === todayYmd);
    const selected = selectTopMacroEvents(todayOnly, 5, 4);
    console.log(`[MacroCalendar] Today (${todayYmd}) via ${source}: ${selected.length} selected from ${todayOnly.length} events.`);
    return selected;
  } catch (err: any) {
    console.warn(`[MacroCalendar] Failed to load today's macro calendar: ${err?.message || err}`);
    return [];
  }
}

export async function fetchNextWeekMacroEvents(todayYmd: string): Promise<MacroCalendarEvent[]> {
  try {
    const startYmd = addDaysToYmd(todayYmd, 1);
    const endYmd = addDaysToYmd(todayYmd, 7);
    const fromIso = `${todayYmd}T20:00:00.000Z`;
    const toIso = `${addDaysToYmd(todayYmd, 8)}T04:00:00.000Z`;
    const { events, source } = await fetchRawCalendarRange(fromIso, toIso);
    const weekOnly = events.filter((e) => e.dateYmd >= startYmd && e.dateYmd <= endYmd);
    const selected = selectTopMacroEvents(weekOnly, 12, 8);
    console.log(
      `[MacroCalendar] Next week (${startYmd}..${endYmd}) via ${source}: ${selected.length} selected from ${weekOnly.length} events.`
    );
    return selected;
  } catch (err: any) {
    console.warn(`[MacroCalendar] Failed to load next week's macro calendar: ${err?.message || err}`);
    return [];
  }
}
