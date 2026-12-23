import fs from 'fs';
import path from 'path';
import { GoogleGenAI } from '@google/genai';
import { PDF } from '@libpdf/core';
import { getBrowserContext, withTimeout } from './browserUtils';
import { validatePdfFile } from './slides';
import { sendTelegramMessage } from './notifier';
import { DAILY_NEWS_FOLDER_NAME } from './merger';
import {
  MacroCalendarEvent,
  addDaysToYmd,
  fetchNextWeekMacroEvents,
  fetchTodayMacroEvents
} from './macroCalendar';
import {
  ExtractedArticle,
  fetchArticlesBatch,
  isFullTextUrlEligible
} from './articleExtractor';

export interface RssFeedConfig {
  source: string;
  url: string;
  category: 'global' | 'business' | 'macro' | 'markets' | 'energy' | 'tech';
  fullTextSupported: boolean;
}

export interface RssItem {
  source: string;
  category: RssFeedConfig['category'];
  title: string;
  description: string;
  link: string;
  fullTextEligible: boolean;
  pubDateMs: number | null;
  pubDateIso: string | null;
}

export type BriefingSectionId = 'global_economy' | 'macro_markets' | 'tech_ai';

export interface BriefingSectionPlan {
  id: BriefingSectionId;
  title: string;
  sectionOverview: string;
  telegramBullets: string[];
  selectedItemIds: number[];
}

export interface PaywalledHighlight {
  headline: string;
  summary: string;
  source: string;
}

export interface CalendarNote {
  id: string;
  titleRu: string;
  noteRu: string;
}

export interface EnrichedCalendarEvent extends MacroCalendarEvent {
  titleRu: string;
  noteRu: string;
}

export interface DailyBriefing {
  executiveHeadline: string;
  executiveOverview: string;
  sections: BriefingSectionPlan[];
  paywalledHighlights: PaywalledHighlight[];
  keyThemesToWatch: string[];
  calendarNotes: CalendarNote[];
}

export interface DossierSection {
  id: BriefingSectionId;
  title: string;
  sectionOverview: string;
  articles: Array<ExtractedArticle & { indexNumber: number }>;
}

export interface DailyNewsRunOptions {
  outDir: string;
  skipTelegram?: boolean;
  mock?: boolean;
}

export interface WeeklyNewsRunOptions {
  outDir: string;
  archiveDir?: string;
  skipTelegram?: boolean;
  mock?: boolean;
}

export interface DailyNewsRunResult {
  pdfPath: string;
  telegramHtmlPath: string;
  modelUsed: string;
  feedsSucceeded: number;
  itemsFetched: number;
  calendarCount: number;
  articleCount: number;
  pageCount: number;
  archiveCount?: number;
}

export interface ArchiveDailySummary {
  dateYmd: string;
  filename: string;
  text: string;
}

export const RSS_FEEDS: RssFeedConfig[] = [
  // 15 Open-Access Full-Text Feeds
  {
    source: 'CNBC Economy',
    url: 'https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=20910258',
    category: 'macro',
    fullTextSupported: true
  },
  {
    source: 'CNBC Top News',
    url: 'https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100003114',
    category: 'business',
    fullTextSupported: true
  },
  {
    source: 'CNBC Finance',
    url: 'https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=10000664',
    category: 'markets',
    fullTextSupported: true
  },
  {
    source: 'CNBC Energy',
    url: 'https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=19836768',
    category: 'energy',
    fullTextSupported: true
  },
  {
    source: 'CNBC Tech',
    url: 'https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=19854910',
    category: 'tech',
    fullTextSupported: true
  },
  {
    source: 'CNBC World',
    url: 'https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100727362',
    category: 'global',
    fullTextSupported: true
  },
  {
    source: 'BBC Business',
    url: 'https://feeds.bbci.co.uk/news/business/rss.xml',
    category: 'business',
    fullTextSupported: true
  },
  {
    source: 'BBC World',
    url: 'https://feeds.bbci.co.uk/news/world/rss.xml',
    category: 'global',
    fullTextSupported: true
  },
  {
    source: 'OilPrice',
    url: 'https://oilprice.com/rss/main',
    category: 'energy',
    fullTextSupported: true
  },
  {
    source: 'FXStreet',
    url: 'https://www.fxstreet.com/rss/news',
    category: 'macro',
    fullTextSupported: true
  },
  {
    source: 'Euronews Business',
    url: 'https://www.euronews.com/rss?format=mrss&level=theme&name=business',
    category: 'business',
    fullTextSupported: true
  },
  {
    source: 'MIT Tech Review',
    url: 'https://www.technologyreview.com/feed/',
    category: 'tech',
    fullTextSupported: true
  },
  {
    source: 'TechCrunch',
    url: 'https://techcrunch.com/feed/',
    category: 'tech',
    fullTextSupported: true
  },
  {
    source: 'The Register',
    url: 'https://www.theregister.com/headlines.atom',
    category: 'tech',
    fullTextSupported: true
  },
  {
    source: 'The Verge',
    url: 'https://www.theverge.com/rss/index.xml',
    category: 'tech',
    fullTextSupported: true
  },
  // 5 Reference / Paywalled Feeds (headline + summary only)
  {
    source: 'WSJ Markets',
    url: 'https://feeds.content.dowjones.io/public/rss/RSSMarketsMain',
    category: 'markets',
    fullTextSupported: false
  },
  {
    source: 'WSJ Business',
    url: 'https://feeds.content.dowjones.io/public/rss/WSJcomUSBusiness',
    category: 'business',
    fullTextSupported: false
  },
  {
    source: 'WSJ Tech',
    url: 'https://feeds.content.dowjones.io/public/rss/RSSWSJD',
    category: 'tech',
    fullTextSupported: false
  },
  {
    source: 'MarketWatch',
    url: 'https://feeds.content.dowjones.io/public/rss/mw_topstories',
    category: 'markets',
    fullTextSupported: false
  },
  {
    source: 'NYT Business',
    url: 'https://rss.nytimes.com/services/xml/rss/nyt/Business.xml',
    category: 'business',
    fullTextSupported: false
  }
];

// 5 distinct stable Free Tier models (avoid deprecated aliases & paid-only models)
const FREE_TIER_MODELS = [
  'gemini-3.8-flash',
  'gemini-3.6-flash',
  'gemini-4-hydrogen',
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite'
];
const GEMINI_PASS_DELAYS_MS = [25_000, 60_000]; // 3 total passes (pass 1 -> 25s -> pass 2 -> 60s -> pass 3)
const GEMINI_CALL_TIMEOUT_MS = 55_000;
const GEMINI_OUTER_TIMEOUT_MS = 60_000;
const MAX_TOTAL_GEMINI_MS = 8 * 60 * 1000; // Hard 8-minute ceiling across all passes
const FALLBACK_ITEMS_PER_FEED = 8;
const TELEGRAM_SAFE_MAX_LENGTH = 3850;
const ARCHIVE_DAY_TEXT_LIMIT = 4500;
const ARCHIVE_FRONT_PAGES_LIMIT = 4;

const HARD_BLOCK_PATTERN =
  /\b(epstein|melania|murder|shooting|gift guide|black friday|cyber monday|deals?|best gifts|box office|movie review|world cup|avengers|celebrity|horoscope|netflix|disney\+|oscar|grammy|nfl|nba|soccer|football|tennis|recipe|travel guide|christmas gift|holiday gift|dating|divorce)\b/i;

const PURE_POLITICS_PATTERN =
  /\b(election|senate hearing|democrat|republican|weapons package|arms sale|espionage|spies|sabotage|airstrike|ceasefire|missile|military strike|indict|supreme court|parliament|lawmakers|protest|abortion|nato|pentagon|zelensky|gaza|hamas|white house|congress|biden|trump|putin)\b/i;

const MARKET_ECON_ALLOW_PATTERN =
  /\b(oil|gas|crude|opec|tariff|tariffs|trade|inflation|fed|federal reserve|ecb|gdp|bond|treasury|yield|stock|stocks|market|markets|bank|banking|dollar|euro|gold|semiconductor|chip|chips|ai|economy|economic|recession|shipping|supply chain|energy|sanction|sanctions|central bank|rate cut|interest rate)\b/i;

function isBlockedFallbackItem(item: RssItem): boolean {
  const text = `${item.title} ${item.description}`;
  if (HARD_BLOCK_PATTERN.test(text)) return true;
  if (PURE_POLITICS_PATTERN.test(text) && !MARKET_ECON_ALLOW_PATTERN.test(text)) return true;
  return false;
}

const BRIEFING_JSON_SCHEMA = {
  type: 'object',
  properties: {
    executiveHeadline: { type: 'string' },
    executiveOverview: { type: 'string' },
    sections: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string', enum: ['global_economy', 'macro_markets', 'tech_ai'] },
          title: { type: 'string' },
          sectionOverview: { type: 'string' },
          telegramBullets: {
            type: 'array',
            items: { type: 'string' }
          },
          selectedItemIds: {
            type: 'array',
            items: { type: 'integer' }
          }
        },
        required: ['id', 'title', 'sectionOverview', 'telegramBullets', 'selectedItemIds']
      }
    },
    paywalledHighlights: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          headline: { type: 'string' },
          summary: { type: 'string' },
          source: { type: 'string' }
        },
        required: ['headline', 'summary', 'source']
      }
    },
    keyThemesToWatch: {
      type: 'array',
      items: { type: 'string' }
    },
    calendarNotes: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          titleRu: { type: 'string' },
          noteRu: { type: 'string' }
        },
        required: ['id', 'titleRu', 'noteRu']
      }
    }
  },
  required: [
    'executiveHeadline',
    'executiveOverview',
    'sections',
    'paywalledHighlights',
    'keyThemesToWatch',
    'calendarNotes'
  ]
};

const ANTI_POLITICS_RULE = `СТРОГО БЕЗ ОТДЕЛЬНОЙ ПОЛИТИКИ И ШУМА:
- Полностью исключай чисто политические новости: внутрипартийные споры, выборы, слушания в парламенте/Сенате, дипломатическую риторику, поставки оружия, шпионаж и диверсии, а также гайды по покупкам/подаркам/скидкам, спорт, кино, знаменитостей и криминал.
- Международные события допустимы ТОЛЬКО если они напрямую двигают нефть, газ, сырьё, мировую логистику и цепочки поставок, тарифы/торговлю, валюты или финансовые рынки.
- Не выбирай мелкие корпоративные новости и квартальные отчёты небольших тикеров.`;

const DAILY_SYSTEM_INSTRUCTION = `Ты — главный редактор большого ежедневного информационного досье для NotebookLM, предназначенного для частного инвестора.
Мы формируем сборник в два слоя: (1) твоё короткое русское введение и отбор статей для оглавления/Telegram, (2) далее система САМА скачает полные английские тексты отобранных тобой статей и упакует их в большой PDF на 25–35 страниц для глубокого подкаста в NotebookLM.

Жёсткие правила:
1. Опирайся ТОЛЬКО на факты, цифры и номера записей из переданного списка новостей и макрокалендаря. Ничего не выдумывай.
2. ${ANTI_POLITICS_RULE}
3. Пиши русские поля чистым, естественным языком без markdown-разметки (без **, #, HTML-тегов).
4. Ровно 3 раздела в следующем порядке:
   - id: "global_economy", title: "Мировая экономика, торговля и энергетика"
   - id: "macro_markets", title: "Макроэкономика и рынки"
   - id: "tech_ai", title: "Технологии и ИИ"
5. В каждом разделе:
   - sectionOverview: 2–3 предложения на русском с обзором главных тем раздела.
   - telegramBullets: 2–3 максимально сжатых пункта на русском (по 1–2 коротких предложения с ключевыми фактами/цифрами).
   - selectedItemIds: массив из 9–11 РАЗНЫХ целых номеров (id) новостей из списка, отсортированных от самой важной к менее важной. ВЫБИРАЙ ТОЛЬКО записи с пометкой [FULLTEXT] (не повторяй один и тот же id между разделами и не бери дубли одной и той же новости, если они не дают разную фактуру).
6. paywalledHighlights: 3–5 самых важных коротких заметок НА РУССКОМ исключительно из записей с пометкой [SUMMARY-ONLY] (WSJ, MarketWatch, NYT Business), которые добавляют уникальный угол, не покрытый выбранными [FULLTEXT] статьями. В каждой: headline, summary (2 коротких предложения), source.
7. executiveHeadline: 1 ёмкое предложение с главной экономической темой утра.
8. executiveOverview: 4–5 предложений, задающих общую картину утра.
9. keyThemesToWatch: 3–4 конкретные рыночные или отраслевые темы на ближайшие дни.
10. calendarNotes: для КАЖДОГО переданного события макрокалендаря верни объект с тем же id, русским названием titleRu и 1 коротким предложением noteRu, почему рынок следит за этим показателем. Если событий нет — верни [].`;

const WEEKLY_SYSTEM_INSTRUCTION = `Ты — главный редактор большого воскресного аналитического досье «Итоги недели» для NotebookLM (30–45 страниц с полными статьями недели для длинного подкаста).
Твоя задача: (1) на русском языке объединить ежедневные выпуски за неделю (если переданы) и свежие деловые ленты в цельную картину недели, (2) отобрать лучшие содержательные [FULLTEXT] статьи за последние 7 дней для включения в сборник целиком.

Жёсткие правила:
1. Опирайся ТОЛЬКО на факты, цифры и номера записей из переданных материалов и макрокалендаря. Ничего не выдумывай.
2. ${ANTI_POLITICS_RULE}
3. Пиши русские поля живым, ясным языком без markdown-разметки (без **, #, HTML-тегов).
4. Ровно 3 раздела в следующем порядке:
   - id: "global_economy", title: "Мировая экономика, торговля и энергетика"
   - id: "macro_markets", title: "Макроэкономика и рынки"
   - id: "tech_ai", title: "Технологии и ИИ"
5. В каждом разделе:
   - sectionOverview: 3–4 предложения на русском, связывающие ключевые тренды недели.
   - telegramBullets: 2–3 самых важных итога недели в сжатом виде.
   - selectedItemIds: массив из 11–13 РАЗНЫХ целых номеров (id) новостей с пометкой [FULLTEXT] из списка, отдавая приоритет глубоким аналитическим обзорам и крупным трендам недели (без повторов id между разделами).
6. paywalledHighlights: 3–5 самых ценных заметок НА РУССКОМ из [SUMMARY-ONLY] источников (WSJ, MarketWatch, NYT Business).
7. executiveHeadline: 1 сильное предложение, отражающее главный лейтмотив недели.
8. executiveOverview: 4–5 предложений, резюмирующих баланс сил в экономике и на рынках по итогам недели.
9. keyThemesToWatch: 3–4 главные интриги следующей недели (с опорой на события и макрокалендарь).
10. calendarNotes: для КАЖДОГО переданного события макрокалендаря следующей недели верни объект с тем же id, русским названием titleRu и 1 коротким предложением noteRu, почему рынок ждёт релиз. Если событий нет — верни [].`;

export function getTallinnDateInfo(now: Date = new Date()): { dateYmd: string; dateRu: string } {
  const dateYmd = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Tallinn',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(now);

  const dateRuRaw = new Intl.DateTimeFormat('ru-RU', {
    timeZone: 'Europe/Tallinn',
    day: 'numeric',
    month: 'long',
    year: 'numeric'
  }).format(now);

  return {
    dateYmd,
    dateRu: dateRuRaw.replace(/\s*г\.?$/i, '').trim()
  };
}

function formatYmdRuParts(ymd: string): { day: string; monthGenitive: string; year: string } {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  const parts = new Intl.DateTimeFormat('ru-RU', {
    timeZone: 'UTC',
    day: 'numeric',
    month: 'long',
    year: 'numeric'
  }).formatToParts(dt);
  const get = (t: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === t)?.value || '';
  return { day: get('day'), monthGenitive: get('month'), year: get('year') };
}

export function formatWeekRangeRu(startYmd: string, endYmd: string): string {
  const s = formatYmdRuParts(startYmd);
  const e = formatYmdRuParts(endYmd);
  if (s.year === e.year && s.monthGenitive === e.monthGenitive) {
    return `${s.day}–${e.day} ${e.monthGenitive} ${e.year}`;
  }
  if (s.year === e.year) {
    return `${s.day} ${s.monthGenitive} – ${e.day} ${e.monthGenitive} ${e.year}`;
  }
  return `${s.day} ${s.monthGenitive} ${s.year} – ${e.day} ${e.monthGenitive} ${e.year}`;
}

function decodeHtmlEntities(input: string): string {
  const named: Record<string, string> = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    nbsp: ' ',
    ndash: '–',
    mdash: '—',
    lsquo: '‘',
    rsquo: '’',
    ldquo: '“',
    rdquo: '”',
    hellip: '…'
  };

  return input
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : '';
    })
    .replace(/&([a-z]+);/gi, (match, name) => named[name.toLowerCase()] ?? match);
}

function stripCdata(value: string): string {
  return value.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/gi, '$1');
}

function cleanText(raw: string, maxLen?: number): string {
  const unwrapped = stripCdata(raw);
  const decodedOnce = decodeHtmlEntities(unwrapped);
  const noTags = decodedOnce.replace(/<[^>]*>/g, ' ');
  const decodedTwice = decodeHtmlEntities(noTags);
  const collapsed = decodedTwice.replace(/\s+/g, ' ').trim();
  if (maxLen && collapsed.length > maxLen) {
    return `${collapsed.slice(0, maxLen - 1).trimEnd()}…`;
  }
  return collapsed;
}

function extractTagValue(block: string, tagNames: string[]): string {
  for (const tag of tagNames) {
    const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${escaped}>`, 'i');
    const match = block.match(re);
    if (match && match[1]) {
      return match[1];
    }
  }
  return '';
}

function extractItemLink(block: string): string {
  const textLink = block.match(/<link(?:\s[^>]*)?>([\s\S]*?)<\/link>/i);
  if (textLink && textLink[1]) {
    const cleaned = decodeHtmlEntities(stripCdata(textLink[1])).trim();
    if (/^https?:\/\//i.test(cleaned)) return cleaned;
  }
  const attrLink =
    block.match(/<link[^>]*rel=["']alternate["'][^>]*href=["']([^"']+)["']/i) ||
    block.match(/<link[^>]*href=["']([^"']+)["']/i);
  if (attrLink && attrLink[1]) {
    const cleaned = decodeHtmlEntities(attrLink[1]).trim();
    if (/^https?:\/\//i.test(cleaned)) return cleaned;
  }
  return '';
}

function parseXmlItems(xml: string, feed: RssFeedConfig): RssItem[] {
  const rawBlocks: string[] = [];
  const itemMatches = xml.match(/<item(?:\s[^>]*)?>[\s\S]*?<\/item>/gi);
  if (itemMatches && itemMatches.length > 0) {
    rawBlocks.push(...itemMatches);
  } else {
    const entryMatches = xml.match(/<entry(?:\s[^>]*)?>[\s\S]*?<\/entry>/gi);
    if (entryMatches) {
      rawBlocks.push(...entryMatches);
    }
  }

  const parsed: RssItem[] = [];
  for (const block of rawBlocks) {
    const title = cleanText(extractTagValue(block, ['title']), 220);
    if (!title) continue;

    const description = cleanText(extractTagValue(block, ['description', 'summary', 'content:encoded']), 300);
    const link = extractItemLink(block);
    const dateRaw = cleanText(extractTagValue(block, ['pubDate', 'updated', 'published', 'dc:date']));
    let pubDateMs: number | null = null;
    let pubDateIso: string | null = null;

    if (dateRaw) {
      const ms = Date.parse(dateRaw);
      if (Number.isFinite(ms)) {
        pubDateMs = ms;
        pubDateIso = new Date(ms).toISOString();
      }
    }

    parsed.push({
      source: feed.source,
      category: feed.category,
      title,
      description,
      link,
      fullTextEligible: feed.fullTextSupported && isFullTextUrlEligible(link),
      pubDateMs,
      pubDateIso
    });
  }

  return parsed;
}

function normalizeTitleKey(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

export async function fetchAllRssItems(opts: {
  maxAgeHours?: number;
  maxPerFeed?: number;
  maxTotal?: number;
  nowMs?: number;
} = {}): Promise<{
  items: RssItem[];
  feedsSucceeded: number;
  feedsTotal: number;
}> {
  const maxAgeMs = (opts.maxAgeHours ?? 36) * 60 * 60 * 1000;
  const maxPerFeed = opts.maxPerFeed ?? 10;
  const maxTotal = opts.maxTotal ?? 160;
  const nowMs = opts.nowMs ?? Date.now();

  const results = await Promise.allSettled(
    RSS_FEEDS.map(async (feed) => {
      const res = await fetch(feed.url, {
        signal: AbortSignal.timeout(12_000),
        headers: {
          'User-Agent': 'Mozilla/5.0 (compatible; DailyNewsBrief/1.0)',
          Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*'
        }
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const xml = await withTimeout(res.text(), 12_000, `RSS body ${feed.source}`);
      const allItems = parseXmlItems(xml, feed);
      const recentItems = allItems.filter(
        (item) => item.pubDateMs !== null && nowMs - item.pubDateMs <= maxAgeMs && item.pubDateMs <= nowMs + 3_600_000
      );
      const selected = (recentItems.length > 0 ? recentItems : allItems.slice(0, FALLBACK_ITEMS_PER_FEED))
        .sort((a, b) => (b.pubDateMs ?? 0) - (a.pubDateMs ?? 0))
        .slice(0, maxPerFeed);

      return { feed, selected, totalParsed: allItems.length };
    })
  );

  const perFeedBuckets: RssItem[][] = [];
  let feedsSucceeded = 0;

  results.forEach((result, idx) => {
    const feed = RSS_FEEDS[idx];
    if (result.status === 'fulfilled') {
      feedsSucceeded++;
      const ftCount = result.value.selected.filter((x) => x.fullTextEligible).length;
      console.log(
        `[RSS] ${feed.source}: ${result.value.selected.length}/${result.value.totalParsed} kept (fulltext=${ftCount})`
      );
      if (result.value.selected.length > 0) {
        perFeedBuckets.push(result.value.selected);
      }
    } else {
      console.warn(`[RSS] ${feed.source} failed: ${result.reason?.message || result.reason}`);
    }
  });

  // Round-robin interleave across feeds with deduplication by normalized title
  const deduped: RssItem[] = [];
  const seenTitles = new Set<string>();
  let round = 0;
  let addedInRound = true;

  while (deduped.length < maxTotal && addedInRound) {
    addedInRound = false;
    for (const bucket of perFeedBuckets) {
      if (round >= bucket.length) continue;
      addedInRound = true;
      const item = bucket[round];
      const key = normalizeTitleKey(item.title);
      if (!key || seenTitles.has(key)) continue;
      seenTitles.add(key);
      deduped.push(item);
      if (deduped.length >= maxTotal) break;
    }
    round++;
  }

  const fullTextTotal = deduped.filter((x) => x.fullTextEligible).length;
  console.log(
    `[RSS] Summary: ${feedsSucceeded}/${RSS_FEEDS.length} feeds succeeded, ${deduped.length} unique items (${fullTextTotal} full-text eligible).`
  );

  if (deduped.length < 10) {
    throw new Error(`Insufficient RSS news items fetched (${deduped.length}); expected at least 10.`);
  }

  return {
    items: deduped,
    feedsSucceeded,
    feedsTotal: RSS_FEEDS.length
  };
}

export async function extractArchiveDailyPdfs(archiveDir?: string, maxFiles = 7): Promise<ArchiveDailySummary[]> {
  if (!archiveDir || !fs.existsSync(archiveDir)) {
    return [];
  }

  const files = fs
    .readdirSync(archiveDir)
    .filter((f) => /^\d{4}-\d{2}-\d{2}\s*-\s*Daily News\.pdf$/i.test(f))
    .sort((a, b) => b.localeCompare(a))
    .slice(0, maxFiles)
    .sort((a, b) => a.localeCompare(b));

  const summaries: ArchiveDailySummary[] = [];
  for (const filename of files) {
    const fullPath = path.join(archiveDir, filename);
    try {
      const bytes = fs.readFileSync(fullPath);
      const doc = await PDF.load(bytes);
      const pagesToRead = Math.min(ARCHIVE_FRONT_PAGES_LIMIT, doc.getPageCount());
      const pageTexts: string[] = [];
      for (let i = 0; i < pagesToRead; i++) {
        const page = doc.getPage(i);
        if (!page) continue;
        const extracted = page.extractText();
        const text = typeof extracted?.text === 'string' ? extracted.text.replace(/\s+/g, ' ').trim() : '';
        if (text) pageTexts.push(text);
      }
      const joined = pageTexts.join('\n').trim();
      if (!joined) continue;
      const clipped =
        joined.length > ARCHIVE_DAY_TEXT_LIMIT ? `${joined.slice(0, ARCHIVE_DAY_TEXT_LIMIT - 1)}…` : joined;
      const dateMatch = filename.match(/^(\d{4}-\d{2}-\d{2})/);
      const dateYmd = dateMatch ? dateMatch[1] : filename;
      summaries.push({ dateYmd, filename, text: clipped });
      console.log(`[Archive] Extracted ${clipped.length} chars (first ${pagesToRead}p) from ${filename}`);
    } catch (err: any) {
      console.warn(`[Archive] Skipping unreadable PDF ${filename}: ${err?.message || err}`);
    }
  }

  console.log(`[Archive] Loaded ${summaries.length} daily PDF summary(ies) from ${archiveDir}.`);
  return summaries;
}

function formatCalendarEventsForPrompt(events: MacroCalendarEvent[], heading: string): string {
  if (events.length === 0) {
    return `${heading}: проверенных ключевых событий не найдено (верни calendarNotes: []).`;
  }
  const lines = events.map((e, idx) => {
    const forecastPart = e.forecast ? `прогноз=${e.forecast}` : 'прогноз=нет';
    const prevPart = e.previous ? `пред=${e.previous}` : 'пред=нет';
    return `${idx + 1}. id="${e.id}" | ${e.weekdayRu} ${e.dayMonthRu} ${e.timeTallinn} (Таллин) | ${e.countryRu} | ${e.title} | важность=${e.importance} | ${forecastPart} | ${prevPart}`;
  });
  return `${heading} (${events.length} событий — переведи title в titleRu и добавь noteRu по каждому id):\n${lines.join('\n')}`;
}

function formatItemsForPrompt(items: RssItem[]): string {
  return items
    .map((item, idx) => {
      const tag = item.fullTextEligible ? 'FULLTEXT' : 'SUMMARY-ONLY';
      const descPart = item.description ? ` — ${item.description}` : '';
      const datePart = item.pubDateIso ? ` [${item.pubDateIso.slice(0, 16).replace('T', ' ')} UTC]` : '';
      return `${idx + 1}. [${tag} | ${item.source} | ${item.category}]${datePart} ${item.title}${descPart}`;
    })
    .join('\n');
}

function buildDailyUserPrompt(items: RssItem[], dateRu: string, calendarEvents: MacroCalendarEvent[]): string {
  return `Дата утреннего выпуска: ${dateRu} (Europe/Tallinn).
Всего передано ${items.length} новостей. Отбери в selectedItemIds лучшие [FULLTEXT] статьи (9–11 id на каждый из 3 разделов, без дублей и без политики), а самые интересные [SUMMARY-ONLY] (WSJ/MarketWatch/NYT) вынеси в paywalledHighlights.

${formatCalendarEventsForPrompt(calendarEvents, 'Макрокалендарь на сегодня')}

Список новостей:
${formatItemsForPrompt(items)}`;
}

function buildWeeklyUserPrompt(
  items: RssItem[],
  archives: ArchiveDailySummary[],
  weekRangeRu: string,
  nextWeekCalendar: MacroCalendarEvent[]
): string {
  const archiveBlock =
    archives.length > 0
      ? archives.map((a) => `--- Выпуск за ${a.dateYmd} ---\n${a.text}`).join('\n\n')
      : '(Архивные PDF за прошлые дни пока отсутствуют — опирайся на свежие ленты недели ниже.)';

  return `Воскресный выпуск «Итоги недели» за период: ${weekRangeRu} (Europe/Tallinn).
Подготовь русское аналитическое резюме недели и отбери в selectedItemIds лучшие [FULLTEXT] статьи недели (11–13 id на каждый из 3 разделов, без дублей и без политики).

${formatCalendarEventsForPrompt(nextWeekCalendar, 'Ключевые макрособытия следующей недели (Пн–Вс)')}

Архив ежедневных выпусков недели (${archives.length} шт., первые страницы):
${archiveBlock}

Список новостей за неделю (${items.length} шт.):
${formatItemsForPrompt(items)}`;
}

function extractInteractionText(interaction: any): string {
  if (typeof interaction?.output_text === 'string' && interaction.output_text.trim().length > 0) {
    return interaction.output_text.trim();
  }

  if (Array.isArray(interaction?.steps)) {
    const textChunks: string[] = [];
    for (const step of interaction.steps) {
      if (step?.type === 'model_output' && Array.isArray(step.content)) {
        for (const c of step.content) {
          if (c?.type === 'text' && typeof c.text === 'string') {
            textChunks.push(c.text);
          }
        }
      }
    }
    if (textChunks.length > 0) {
      return textChunks.join('').trim();
    }
  }

  if (Array.isArray(interaction?.outputs)) {
    const textChunks: string[] = [];
    for (const out of interaction.outputs) {
      if (out?.type === 'text' && typeof out.text === 'string') {
        textChunks.push(out.text);
      }
    }
    if (textChunks.length > 0) {
      return textChunks.join('').trim();
    }
  }

  return '';
}

function stripJsonCodeFences(raw: string): string {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return fenced ? fenced[1].trim() : trimmed;
}

function normalizeSectionId(rawId: unknown): BriefingSectionId {
  if (rawId === 'macro_markets') return 'macro_markets';
  if (rawId === 'tech_ai') return 'tech_ai';
  return 'global_economy';
}

function validateBriefing(raw: any): DailyBriefing {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Gemini briefing response is not a JSON object.');
  }

  const executiveHeadline = String(raw.executiveHeadline || '').trim();
  const executiveOverview = String(raw.executiveOverview || '').trim();
  if (!executiveHeadline || !executiveOverview) {
    throw new Error('Gemini briefing is missing executiveHeadline or executiveOverview.');
  }

  if (!Array.isArray(raw.sections) || raw.sections.length === 0) {
    throw new Error('Gemini briefing contains no sections.');
  }

  const sections: BriefingSectionPlan[] = raw.sections.map((sec: any) => {
    const id = normalizeSectionId(sec?.id);
    const title = String(sec?.title || '').trim();
    const sectionOverview = String(sec?.sectionOverview || '').trim();
    const telegramBullets = Array.isArray(sec?.telegramBullets)
      ? sec.telegramBullets.map((b: any) => String(b || '').trim()).filter(Boolean)
      : [];
    const selectedItemIds = Array.isArray(sec?.selectedItemIds)
      ? sec.selectedItemIds
          .map((x: any) => Number(x))
          .filter((n: number) => Number.isInteger(n) && n > 0)
      : [];

    if (!title) {
      throw new Error(`Gemini briefing section "${id}" is missing title.`);
    }

    return {
      id,
      title,
      sectionOverview,
      telegramBullets,
      selectedItemIds
    };
  });

  const paywalledHighlights: PaywalledHighlight[] = Array.isArray(raw.paywalledHighlights)
    ? raw.paywalledHighlights
        .map((h: any) => ({
          headline: String(h?.headline || '').trim(),
          summary: String(h?.summary || '').trim(),
          source: String(h?.source || '').trim()
        }))
        .filter((h: PaywalledHighlight) => h.headline && h.summary)
        .slice(0, 6)
    : [];

  const keyThemesToWatch = Array.isArray(raw.keyThemesToWatch)
    ? raw.keyThemesToWatch.map((t: any) => String(t || '').trim()).filter(Boolean)
    : [];

  const calendarNotes: CalendarNote[] = Array.isArray(raw.calendarNotes)
    ? raw.calendarNotes
        .map((n: any) => ({
          id: String(n?.id || '').trim(),
          titleRu: String(n?.titleRu || '').trim(),
          noteRu: String(n?.noteRu || '').trim()
        }))
        .filter((n: CalendarNote) => n.id && (n.titleRu || n.noteRu))
    : [];

  return {
    executiveHeadline,
    executiveOverview,
    sections,
    paywalledHighlights,
    keyThemesToWatch,
    calendarNotes
  };
}

function isTransientGeminiError(err: any): boolean {
  const status = Number(err?.status ?? err?.statusCode ?? err?.code ?? 0);
  if (status === 429 || status === 500 || status === 502 || status === 503 || status === 504) {
    return true;
  }
  const msg = String(err?.message || err || '').toLowerCase();
  return (
    msg.includes('429') ||
    msg.includes('500') ||
    msg.includes('503') ||
    msg.includes('rate limit') ||
    msg.includes('resource_exhausted') ||
    msg.includes('unavailable') ||
    msg.includes('overloaded') ||
    msg.includes('timeout') ||
    msg.includes('high demand') ||
    msg.includes('timed out') ||
    msg.includes('econnreset') ||
    msg.includes('fetch failed') ||
    msg.includes('deadline') ||
    msg.includes('temporarily')
  );
}

function isPermanentModelError(err: any): boolean {
  if (isTransientGeminiError(err)) return false;
  const status = Number(err?.status ?? err?.statusCode ?? err?.code ?? 0);
  if (status === 400 || status === 403 || status === 404) {
    return true;
  }
  const msg = String(err?.message || err || '');
  return /not found|is not supported|invalid_argument|permission_denied|api key not valid/i.test(msg);
}

function sanitizeErrorSummary(err: any): string {
  const msg = String(err?.message || err || 'Unknown error').replace(/AIza[0-9A-Za-z_-]{20,}/g, '[REDACTED]');
  return msg.length > 260 ? `${msg.slice(0, 257)}...` : msg;
}

async function callGeminiWithFallback(
  systemInstruction: string,
  inputPrompt: string,
  label: string,
  apiKey?: string
): Promise<{ briefing: DailyBriefing; modelUsed: string }> {
  const key = apiKey || process.env.GEMINI_API_KEY;
  if (!key) {
    throw new Error('GEMINI_API_KEY environment variable is not set.');
  }

  const client = new GoogleGenAI({
    apiKey: key,
    httpOptions: {
      timeout: GEMINI_CALL_TIMEOUT_MS,
      retryOptions: { attempts: 1 }
    }
  });
  const errors: string[] = [];
  const totalPasses = GEMINI_PASS_DELAYS_MS.length + 1;
  const overallStartMs = Date.now();
  const permanentSkipModels = new Set<string>();
  let budgetExhausted = false;

  for (let pass = 1; pass <= totalPasses; pass++) {
    for (const model of FREE_TIER_MODELS) {
      if (Date.now() - overallStartMs >= MAX_TOTAL_GEMINI_MS) {
        console.warn(
          `[Gemini] Time budget exhausted (${Math.round(MAX_TOTAL_GEMINI_MS / 1000)}s); stopping retries.`
        );
        budgetExhausted = true;
        break;
      }
      if (permanentSkipModels.has(model)) {
        continue;
      }

      const startedAt = Date.now();
      try {
        console.log(`[Gemini] Requesting ${label} curation from ${model} (pass ${pass}/${totalPasses})...`);
        const interaction = await withTimeout(
          client.interactions.create(
            {
              model,
              store: false,
              system_instruction: systemInstruction,
              input: inputPrompt,
              response_format: {
                type: 'text',
                mime_type: 'application/json',
                schema: BRIEFING_JSON_SCHEMA
              }
            },
            {
              timeout_ms: GEMINI_CALL_TIMEOUT_MS,
              retries: { strategy: 'none' }
            }
          ),
          GEMINI_OUTER_TIMEOUT_MS,
          `Gemini ${model}`
        );

        const rawText = extractInteractionText(interaction);
        if (!rawText) {
          throw new Error('Empty text output returned by Gemini.');
        }

        const parsed = JSON.parse(stripJsonCodeFences(rawText));
        const briefing = validateBriefing(parsed);
        const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
        console.log(`[Gemini] Successfully curated ${label} using ${model} in ${elapsedSec}s.`);
        return { briefing, modelUsed: model };
      } catch (err: any) {
        const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
        const summary = sanitizeErrorSummary(err);
        console.warn(`[Gemini] ${model} pass ${pass}/${totalPasses} failed after ${elapsedSec}s: ${summary}`);
        errors.push(`${model}#${pass} (${elapsedSec}s): ${summary}`);
        if (isPermanentModelError(err)) {
          permanentSkipModels.add(model);
          console.warn(`[Gemini] Marking ${model} as permanently skipped for this run.`);
        }
      }
    }

    if (budgetExhausted) break;
    if (permanentSkipModels.size >= FREE_TIER_MODELS.length) {
      console.warn('[Gemini] All configured models returned permanent errors; stopping retries early.');
      break;
    }

    if (pass < totalPasses) {
      const waitMs = GEMINI_PASS_DELAYS_MS[pass - 1];
      const remainingMs = MAX_TOTAL_GEMINI_MS - (Date.now() - overallStartMs);
      if (remainingMs <= waitMs) {
        console.warn(
          `[Gemini] Remaining time budget (${Math.round(remainingMs / 1000)}s) is insufficient for ${Math.round(waitMs / 1000)}s backoff; stopping retries.`
        );
        break;
      }
      console.warn(
        `[Gemini] All free-tier models failed on pass ${pass}/${totalPasses}; waiting ${Math.round(waitMs / 1000)}s before pass ${pass + 1}/${totalPasses}...`
      );
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }

  throw new Error(`All free-tier Gemini models failed. Details: ${errors.join(' | ')}`);
}

export function mergeCalendarWithNotes(
  events: MacroCalendarEvent[],
  notes: CalendarNote[]
): EnrichedCalendarEvent[] {
  const byId = new Map<string, CalendarNote>();
  for (const note of notes) {
    byId.set(note.id, note);
  }
  return events.map((ev) => {
    const matched = byId.get(ev.id);
    return {
      ...ev,
      titleRu: matched?.titleRu || ev.title,
      noteRu: matched?.noteRu || ''
    };
  });
}

function getPreferredCategoriesForSection(id: BriefingSectionId): RssFeedConfig['category'][] {
  if (id === 'global_economy') return ['energy', 'global', 'business'];
  if (id === 'macro_markets') return ['macro', 'markets', 'business'];
  return ['tech', 'business'];
}

async function collectSectionArticles(
  briefing: DailyBriefing,
  items: RssItem[],
  targetPerSection: number
): Promise<DossierSection[]> {
  const usedIndices = new Set<number>();
  const usedUrls = new Set<string>();
  const usedTitles = new Set<string>();
  const sections: DossierSection[] = [];
  let articleCounter = 1;

  const canUseItem = (item: RssItem, idxZeroBased: number): boolean => {
    if (!item.fullTextEligible) return false;
    if (usedIndices.has(idxZeroBased)) return false;
    const urlKey = item.link.split('?')[0].toLowerCase();
    const titleKey = normalizeTitleKey(item.title);
    if (!urlKey || usedUrls.has(urlKey) || (titleKey && usedTitles.has(titleKey))) return false;
    return true;
  };

  for (const sec of briefing.sections) {
    const candidateItems: Array<{ idx: number; item: RssItem }> = [];

    // 1. Primary: Gemini's ranked selectedItemIds (1-indexed)
    for (const id of sec.selectedItemIds) {
      const idx = id - 1;
      if (idx < 0 || idx >= items.length) continue;
      const item = items[idx];
      if (!canUseItem(item, idx)) continue;
      usedIndices.add(idx);
      candidateItems.push({ idx, item });
    }

    // 2. Top-up fallback pool (clean non-political/non-gift full-text items in matching categories)
    const prefCats = getPreferredCategoriesForSection(sec.id);
    const fallbackPool: Array<{ idx: number; item: RssItem }> = [];
    for (let idx = 0; idx < items.length; idx++) {
      const item = items[idx];
      if (!canUseItem(item, idx)) continue;
      if (!prefCats.includes(item.category)) continue;
      if (isBlockedFallbackItem(item)) continue;
      fallbackPool.push({ idx, item });
    }
    fallbackPool.sort(
      (a, b) => prefCats.indexOf(a.item.category) - prefCats.indexOf(b.item.category)
    );

    // Fetch Gemini picks first up to targetPerSection
    const primaryCandidates = candidateItems.map(({ item }) => ({
      url: item.link,
      source: item.source,
      category: item.category,
      title: item.title,
      pubDateIso: item.pubDateIso
    }));

    const fetched = await fetchArticlesBatch(primaryCandidates, targetPerSection, 6);

    // If short of min desired (4 for daily/weekly), top up from matching fallback pool
    const minDesired = Math.min(targetPerSection, Math.max(4, targetPerSection - 2));
    if (fetched.length < minDesired && fallbackPool.length > 0) {
      const needed = targetPerSection - fetched.length;
      const existingUrls = new Set(fetched.map((a) => a.url.split('?')[0].toLowerCase()));
      const extraCandidates = fallbackPool
        .filter(({ item }) => !existingUrls.has(item.link.split('?')[0].toLowerCase()))
        .slice(0, needed * 2 + 4)
        .map(({ item }) => ({
          url: item.link,
          source: item.source,
          category: item.category,
          title: item.title,
          pubDateIso: item.pubDateIso
        }));
      const extraFetched = await fetchArticlesBatch(extraCandidates, needed, 6);
      fetched.push(...extraFetched);
    }

    // Reserve fetched URLs/titles globally
    const numbered = fetched.map((art) => {
      usedUrls.add(art.url.split('?')[0].toLowerCase());
      usedTitles.add(normalizeTitleKey(art.title));
      return { ...art, indexNumber: articleCounter++ };
    });

    console.log(
      `[Dossier] Section "${sec.title}": ${numbered.length} full-text articles extracted (${numbered.reduce((s, a) => s + a.wordCount, 0)} words).`
    );

    sections.push({
      id: sec.id,
      title: sec.title,
      sectionOverview: sec.sectionOverview,
      articles: numbered
    });
  }

  return sections;
}

export function buildMockBriefing(
  items: RssItem[],
  calendarEvents: MacroCalendarEvent[],
  mode: 'daily' | 'weekly'
): DailyBriefing {
  const usedIds = new Set<number>();
  const pickIds = (cats: RssFeedConfig['category'][], count: number): number[] => {
    const out: number[] = [];
    for (const cat of cats) {
      for (let i = 0; i < items.length && out.length < count; i++) {
        const it = items[i];
        if (usedIds.has(i + 1) || !it.fullTextEligible || it.category !== cat) continue;
        if (isBlockedFallbackItem(it)) continue;
        usedIds.add(i + 1);
        out.push(i + 1);
      }
    }
    return out;
  };

  const econIds = pickIds(['energy', 'global', 'business'], mode === 'weekly' ? 12 : 10);
  const macroIds = pickIds(['macro', 'markets', 'business'], mode === 'weekly' ? 12 : 10);
  const techIds = pickIds(['tech', 'business'], mode === 'weekly' ? 12 : 10);

  const summaryOnlyItems = items.filter((i) => !i.fullTextEligible).slice(0, 4);

  const bulletsFromIds = (ids: number[]): string[] =>
    ids.slice(0, 3).map((id) => `${items[id - 1].title} (${items[id - 1].source}).`);

  return {
    executiveHeadline:
      mode === 'weekly'
        ? 'Тестовое полное досье «Итоги недели»: русское введение + календарь + полные статьи'
        : 'Тестовое полное досье дня: русское введение + календарь + полные статьи для NotebookLM',
    executiveOverview:
      mode === 'weekly'
        ? 'Этот выпуск проверяет сборку большого воскресного досье для NotebookLM: русское введение, проверенный календарь следующей недели, оглавление и полные очищенные тексты лучших деловых и технологических статей недели в оригинале.'
        : 'Этот выпуск проверяет сборку большого ежедневного досье для NotebookLM: короткое русское введение, оглавление, заметки из закрытых изданий и полные очищенные тексты отобранных статей в оригинале.',
    sections: [
      {
        id: 'global_economy',
        title: 'Мировая экономика, торговля и энергетика',
        sectionOverview: 'Тестовый обзор раздела по нефти, энергетике, сырью и мировой торговле.',
        telegramBullets: bulletsFromIds(econIds),
        selectedItemIds: econIds
      },
      {
        id: 'macro_markets',
        title: 'Макроэкономика и рынки',
        sectionOverview: 'Тестовый обзор раздела по ставкам, инфляции, валютам и фондовым рынкам.',
        telegramBullets: bulletsFromIds(macroIds),
        selectedItemIds: macroIds
      },
      {
        id: 'tech_ai',
        title: 'Технологии и ИИ',
        sectionOverview: 'Тестовый обзор раздела по ИИ, полупроводникам, облакам и кибербезопасности.',
        telegramBullets: bulletsFromIds(techIds),
        selectedItemIds: techIds
      }
    ],
    paywalledHighlights: summaryOnlyItems.map((it) => ({
      headline: it.title,
      summary: it.description || 'Краткий тезис из закрытого делового издания.',
      source: it.source
    })),
    keyThemesToWatch: [
      'Ключевые макроэкономические релизы США, Еврозоны и Китая на ближайшие дни.',
      'Динамика нефти, сырьевых рынков и мировой логистики.',
      'Капитальные инвестиции в ИИ, чипы и кибербезопасность.'
    ],
    calendarNotes: calendarEvents.map((ev) => ({
      id: ev.id,
      titleRu: ev.title,
      noteRu: 'Ключевой индикатор для оценки ставок, инфляции и деловой активности.'
    }))
  };
}

export function buildFallbackBriefing(
  items: RssItem[],
  calendarEvents: MacroCalendarEvent[],
  mode: 'daily' | 'weekly'
): DailyBriefing {
  const usedIds = new Set<number>();
  const usedTitles = new Set<string>();
  const targetCount = mode === 'weekly' ? 12 : 10;

  const canPick = (it: RssItem, idOneBased: number): boolean => {
    if (usedIds.has(idOneBased) || !it.fullTextEligible) return false;
    if (isBlockedFallbackItem(it)) return false;
    const titleKey = normalizeTitleKey(it.title);
    if (titleKey && usedTitles.has(titleKey)) return false;
    return true;
  };

  const pickIds = (cats: RssFeedConfig['category'][], count: number): number[] => {
    const out: number[] = [];
    for (const cat of cats) {
      for (let i = 0; i < items.length && out.length < count; i++) {
        const it = items[i];
        const id = i + 1;
        if (it.category !== cat || !canPick(it, id)) continue;
        usedIds.add(id);
        const titleKey = normalizeTitleKey(it.title);
        if (titleKey) usedTitles.add(titleKey);
        out.push(id);
      }
    }
    if (out.length < 6) {
      for (let i = 0; i < items.length && out.length < Math.min(count, 6); i++) {
        const it = items[i];
        const id = i + 1;
        if (!canPick(it, id)) continue;
        usedIds.add(id);
        const titleKey = normalizeTitleKey(it.title);
        if (titleKey) usedTitles.add(titleKey);
        out.push(id);
      }
    }
    return out;
  };

  const econIds = pickIds(getPreferredCategoriesForSection('global_economy'), targetCount);
  const macroIds = pickIds(getPreferredCategoriesForSection('macro_markets'), targetCount);
  const techIds = pickIds(getPreferredCategoriesForSection('tech_ai'), targetCount);

  const truncate = (text: string, maxLen: number): string =>
    text.length > maxLen ? `${text.slice(0, maxLen - 1).trimEnd()}…` : text;

  const bulletsFromIds = (ids: number[]): string[] =>
    ids.slice(0, 3).map((id) => `${truncate(items[id - 1].title, 150)} (${items[id - 1].source})`);

  const paywalledHighlights: PaywalledHighlight[] = [];
  const seenPaywallTitles = new Set<string>();
  for (const it of items) {
    if (paywalledHighlights.length >= 4) break;
    if (it.fullTextEligible || isBlockedFallbackItem(it)) continue;
    const key = normalizeTitleKey(it.title);
    if (!key || seenPaywallTitles.has(key)) continue;
    seenPaywallTitles.add(key);
    paywalledHighlights.push({
      headline: it.title,
      summary: it.description || 'Краткий заголовок из закрытого делового издания.',
      source: it.source
    });
  }

  const keyThemesToWatch = calendarEvents.slice(0, 3).map((ev) => {
    const when =
      mode === 'weekly'
        ? `${ev.weekdayRu} ${ev.dayMonthRu}, ${ev.timeTallinn}`
        : ev.timeTallinn;
    return `${when} (Таллин) — ${ev.countryRu}: ${ev.title}`;
  });
  keyThemesToWatch.push(
    'Динамика нефти, сырьевых рынков, валют и мировой логистики.',
    'Ключевые новости по технологиям, полупроводникам и искусственному интеллекту.'
  );

  return {
    executiveHeadline:
      mode === 'weekly'
        ? 'Резервный выпуск «Итоги недели»: полные статьи и проверенный макрокалендарь (без ИИ-перевода из-за временной нагрузки на Gemini)'
        : 'Резервный утренний выпуск: полные статьи и проверенный макрокалендарь (без ИИ-перевода из-за временной нагрузки на Gemini)',
    executiveOverview:
      mode === 'weekly'
        ? 'Сервис ИИ временно испытывал высокую нагрузку, поэтому это воскресное досье автоматически собрано в резервном режиме напрямую из проверенных деловых источников и подтверждённого макрокалендаря по времени Таллина. Все полные оригинальные статьи недели сохранены для глубокого анализа и подкаста в NotebookLM.'
        : 'Сервис ИИ временно испытывал высокую нагрузку, поэтому этот утренний выпуск автоматически собран в резервном режиме напрямую из проверенных деловых источников и подтверждённого макрокалендаря по времени Таллина. Все полные оригинальные статьи сохранены для глубокого анализа и подкаста в NotebookLM.',
    sections: [
      {
        id: 'global_economy',
        title: 'Мировая экономика, торговля и энергетика',
        sectionOverview: 'Подборка полных материалов об энергетике, мировой экономике, торговле и бизнесе из проверенных источников (резервный режим без ИИ-перевода).',
        telegramBullets: bulletsFromIds(econIds),
        selectedItemIds: econIds
      },
      {
        id: 'macro_markets',
        title: 'Макроэкономика и рынки',
        sectionOverview: 'Подборка полных материалов по макроэкономике, ставкам, валютам и финансовым рынкам (резервный режим без ИИ-перевода).',
        telegramBullets: bulletsFromIds(macroIds),
        selectedItemIds: macroIds
      },
      {
        id: 'tech_ai',
        title: 'Технологии и ИИ',
        sectionOverview: 'Подборка полных материалов о технологиях, полупроводниках, облаках и ИИ (резервный режим без ИИ-перевода).',
        telegramBullets: bulletsFromIds(techIds),
        selectedItemIds: techIds
      }
    ],
    paywalledHighlights,
    keyThemesToWatch,
    calendarNotes: []
  };
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function getSectionEmoji(id: BriefingSectionId): string {
  if (id === 'global_economy') return '🌐';
  if (id === 'macro_markets') return '📊';
  return '🤖';
}

function getSectionAccent(id: BriefingSectionId): string {
  if (id === 'global_economy') return '#1d4ed8';
  if (id === 'macro_markets') return '#0f766e';
  return '#6d28d9';
}

function formatCalendarStatsText(ev: { forecast: string | null; previous: string | null }): string {
  const parts: string[] = [];
  if (ev.forecast) parts.push(`прогноз ${ev.forecast}`);
  if (ev.previous) parts.push(`пред. ${ev.previous}`);
  return parts.length > 0 ? ` — ${parts.join(', ')}` : '';
}

function formatTelegramCalendarLine(ev: EnrichedCalendarEvent, includeDate: boolean): string {
  const when = includeDate ? `${ev.weekdayRu} ${ev.dayMonthRu}, ${ev.timeTallinn}` : ev.timeTallinn;
  const stats = formatCalendarStatsText(ev);
  return `• <b>${escapeHtml(when)}</b> ${ev.countryFlag} ${escapeHtml(ev.titleRu)}${escapeHtml(stats)}`;
}

function formatArticlesCountRu(n: number): string {
  const abs = Math.abs(n) % 100;
  const last = abs % 10;
  if (abs >= 11 && abs <= 19) return `${n} полных статей`;
  if (last === 1) return `${n} полная статья`;
  if (last >= 2 && last <= 4) return `${n} полные статьи`;
  return `${n} полных статей`;
}

function assembleTelegramHtml(params: {
  mode: 'daily' | 'weekly';
  briefing: DailyBriefing;
  label: string;
  bulletsPerSection: string[][];
  calendarLines: string[];
  articleCount: number;
  pageCount: number;
}): string {
  const { mode, briefing, label, bulletsPerSection, calendarLines, articleCount, pageCount } = params;
  const header =
    mode === 'weekly'
      ? `🗞 <b>Итоги недели — ${escapeHtml(label)}</b>`
      : `🌍 <b>Утренний дайджест — ${escapeHtml(label)}</b>`;

  const lines: string[] = [
    header,
    '',
    `<i>${escapeHtml(briefing.executiveHeadline)}</i>`,
    ''
  ];

  briefing.sections.forEach((sec, idx) => {
    const bullets = bulletsPerSection[idx] || [];
    if (bullets.length === 0) return;
    lines.push(`${getSectionEmoji(sec.id)} <b>${escapeHtml(sec.title)}</b>`);
    for (const b of bullets) {
      lines.push(`• ${escapeHtml(b)}`);
    }
    lines.push('');
  });

  if (calendarLines.length > 0) {
    const calHeader =
      mode === 'weekly'
        ? '📅 <b>Ключевые макрособытия следующей недели (Таллин)</b>'
        : '📅 <b>Что важного выходит сегодня (Таллин)</b>';
    lines.push(calHeader);
    lines.push(...calendarLines);
    lines.push('');
  }

  const articlesLabel = formatArticlesCountRu(articleCount);
  lines.push(
    mode === 'weekly'
      ? `🎧 Полное досье «Итоги недели» для NotebookLM (${articlesLabel}, ${pageCount} стр.) сохранено в <code>Earnings / ${escapeHtml(DAILY_NEWS_FOLDER_NAME)}</code>.`
      : `🎧 Полное досье для NotebookLM (${articlesLabel}, ${pageCount} стр.) сохранено на Google Диск в папку <code>Earnings / ${escapeHtml(DAILY_NEWS_FOLDER_NAME)}</code>.`
  );

  return lines.join('\n').trim();
}

function formatBriefingTelegramHtml(
  mode: 'daily' | 'weekly',
  briefing: DailyBriefing,
  label: string,
  calendarEvents: EnrichedCalendarEvent[],
  stats: { articleCount: number; pageCount: number }
): string {
  const bulletsPerSection = briefing.sections.map((s) => [...s.telegramBullets]);
  const calendarLines = calendarEvents
    .slice(0, mode === 'weekly' ? 8 : 5)
    .map((ev) => formatTelegramCalendarLine(ev, mode === 'weekly'));

  let message = assembleTelegramHtml({
    mode,
    briefing,
    label,
    bulletsPerSection,
    calendarLines,
    articleCount: stats.articleCount,
    pageCount: stats.pageCount
  });

  while (message.length > TELEGRAM_SAFE_MAX_LENGTH) {
    let longestIdx = -1;
    let longestLen = 1;
    for (let i = 0; i < bulletsPerSection.length; i++) {
      if (bulletsPerSection[i].length > longestLen) {
        longestLen = bulletsPerSection[i].length;
        longestIdx = i;
      }
    }
    if (longestIdx === -1) break;
    bulletsPerSection[longestIdx].pop();
    message = assembleTelegramHtml({
      mode,
      briefing,
      label,
      bulletsPerSection,
      calendarLines,
      articleCount: stats.articleCount,
      pageCount: stats.pageCount
    });
  }

  while (message.length > TELEGRAM_SAFE_MAX_LENGTH && calendarLines.length > 0) {
    calendarLines.pop();
    message = assembleTelegramHtml({
      mode,
      briefing,
      label,
      bulletsPerSection,
      calendarLines,
      articleCount: stats.articleCount,
      pageCount: stats.pageCount
    });
  }

  if (message.length > TELEGRAM_SAFE_MAX_LENGTH) {
    for (let i = 0; i < bulletsPerSection.length; i++) {
      bulletsPerSection[i] = bulletsPerSection[i].map((b) =>
        b.length > 200 ? `${b.slice(0, 197).trimEnd()}…` : b
      );
    }
    message = assembleTelegramHtml({
      mode,
      briefing,
      label,
      bulletsPerSection,
      calendarLines,
      articleCount: stats.articleCount,
      pageCount: stats.pageCount
    });
  }

  return message;
}

function renderCalendarSectionHtml(mode: 'daily' | 'weekly', events: EnrichedCalendarEvent[]): string {
  if (events.length === 0) return '';
  const heading =
    mode === 'weekly'
      ? 'Ключевые макрособытия следующей недели'
      : 'Что важного выходит сегодня';

  const rowsHtml = events
    .map((ev) => {
      const when =
        mode === 'weekly'
          ? `${ev.weekdayRu} ${ev.dayMonthRu}, ${ev.timeTallinn}`
          : ev.timeTallinn;
      const forecastText = ev.forecast ? escapeHtml(ev.forecast) : '—';
      const prevText = ev.previous ? escapeHtml(ev.previous) : '—';
      const noteHtml = ev.noteRu ? `<div class="cal-note">${escapeHtml(ev.noteRu)}</div>` : '';
      const impBadge =
        ev.importance === 'high' ? `<span class="imp-dot" title="Высокая важность">●</span>` : '';

      return `
      <tr>
        <td class="cal-time">${impBadge}${escapeHtml(when)}</td>
        <td class="cal-country">${ev.countryFlag} ${escapeHtml(ev.countryRu)}</td>
        <td class="cal-event">
          <div class="cal-title">${escapeHtml(ev.titleRu)}</div>
          ${noteHtml}
        </td>
        <td class="cal-num">${forecastText} / <span class="cal-prev">${prevText}</span></td>
      </tr>`;
    })
    .join('\n');

  // Avoid break-inside: avoid on large tables (>5 rows) so Page 1 stays dense and natural
  const cardClass = events.length > 5 ? 'calendar-card' : 'calendar-card avoid-break';
  return `
  <section class="${cardClass}">
    <div class="calendar-header">
      <div class="overview-label" style="margin:0;">${heading}</div>
      <span class="cal-tz">Время: Таллин</span>
    </div>
    <table class="cal-table">
      <thead>
        <tr>
          <th>Время</th>
          <th>Страна</th>
          <th>Событие и значение для рынка</th>
          <th style="text-align:right;">Прогноз / Пред.</th>
        </tr>
      </thead>
      <tbody>
        ${rowsHtml}
      </tbody>
    </table>
  </section>`;
}

function renderTocHtml(dossierSections: DossierSection[]): string {
  const groupsHtml = dossierSections
    .filter((s) => s.articles.length > 0)
    .map((sec) => {
      const accent = getSectionAccent(sec.id);
      const itemsHtml = sec.articles
        .map(
          (art) => `
        <div class="toc-row">
          <span class="toc-num" style="color:${accent};">${art.indexNumber}</span>
          <span class="toc-source">${escapeHtml(art.source)}</span>
          <span class="toc-title">${escapeHtml(art.title)}</span>
          <span class="toc-words">~${art.wordCount} сл.</span>
        </div>`
        )
        .join('\n');
      return `
      <div class="toc-group">
        <div class="toc-group-title" style="border-left-color:${accent};">${escapeHtml(sec.title)}</div>
        ${itemsHtml}
      </div>`;
    })
    .join('\n');

  return `
  <section class="toc-card">
    <div class="overview-label">Содержание полного досье (оригинальные статьи)</div>
    ${groupsHtml}
  </section>`;
}

function renderPaywalledHighlightsHtml(highlights: PaywalledHighlight[]): string {
  if (highlights.length === 0) return '';
  const itemsHtml = highlights
    .map(
      (h) => `
    <div class="pw-item">
      <div class="pw-title">${escapeHtml(h.headline)} <span class="source-pill">${escapeHtml(h.source)}</span></div>
      <p class="pw-summary">${escapeHtml(h.summary)}</p>
    </div>`
    )
    .join('\n');

  return `
  <section class="pw-card">
    <div class="overview-label">Краткие тезисы из закрытых деловых изданий (WSJ / MarketWatch / NYT)</div>
    ${itemsHtml}
  </section>`;
}

function renderArticleBlocksHtml(blocks: ExtractedArticle['blocks'], accent: string): string {
  return blocks
    .map((b) => {
      if (b.type === 'heading') return `<h4 class="art-h">${escapeHtml(b.text)}</h4>`;
      if (b.type === 'quote') return `<blockquote class="art-quote" style="border-left-color:${accent};">${escapeHtml(b.text)}</blockquote>`;
      if (b.type === 'bullet') return `<div class="art-bullet">&bull; ${escapeHtml(b.text)}</div>`;
      return `<p class="art-p">${escapeHtml(b.text)}</p>`;
    })
    .join('\n');
}

function renderDossierBodyHtml(dossierSections: DossierSection[]): string {
  return dossierSections
    .filter((sec) => sec.articles.length > 0)
    .map((sec, secIdx) => {
      const accent = getSectionAccent(sec.id);
      const articlesHtml = sec.articles
        .map((art) => {
          const pubTag = art.pubDateIso ? art.pubDateIso.slice(0, 16).replace('T', ' ') + ' UTC' : '';
          const metaParts = [
            `Статья ${art.indexNumber}`,
            art.source,
            ...(pubTag ? [pubTag] : []),
            `~${art.wordCount} слов`
          ];

          return `
          <article class="full-article">
            <div class="article-head">
              <div class="article-meta" style="color:${accent};">${metaParts.map(escapeHtml).join(' &bull; ')}</div>
              <h3 class="article-title">${escapeHtml(art.title)}</h3>
            </div>
            <div class="article-body">
              ${renderArticleBlocksHtml(art.blocks, accent)}
            </div>
          </article>`;
        })
        .join('\n');

      return `
      <section class="dossier-section${secIdx === 0 ? ' first-dossier-section' : ''}">
        <div class="dossier-banner" style="border-left-color:${accent};">
          <div class="dossier-banner-kicker" style="color:${accent};">Раздел ${secIdx + 1} из ${dossierSections.filter((s) => s.articles.length > 0).length}</div>
          <h2>${escapeHtml(sec.title)}</h2>
          ${sec.sectionOverview ? `<p class="dossier-banner-overview">${escapeHtml(sec.sectionOverview)}</p>` : ''}
        </div>
        ${articlesHtml}
      </section>`;
    })
    .join('\n');
}

export function buildDossierHtml(
  mode: 'daily' | 'weekly',
  briefing: DailyBriefing,
  calendarEvents: EnrichedCalendarEvent[],
  dossierSections: DossierSection[],
  meta: {
    label: string;
    feedsSucceeded: number;
    feedsTotal: number;
    itemsFetched: number;
    totalArticles: number;
    totalWords: number;
    archiveCount?: number;
  }
): string {
  const isWeekly = mode === 'weekly';
  const mastheadBg = isWeekly
    ? 'linear-gradient(135deg, #1e1b4b 0%, #312e81 100%)'
    : 'linear-gradient(135deg, #0f172a 0%, #1e293b 100%)';
  const badgeText = isWeekly
    ? 'Weekly Source Dossier &bull; Итоги недели'
    : 'Daily Source Dossier &bull; NotebookLM Edition';
  const mainTitle = isWeekly ? 'Итоги недели — полное досье' : 'Утреннее деловое досье';
  const overviewLabel = isWeekly ? 'Главная картина недели' : 'Главная картина утра';
  const themesTitle = isWeekly ? 'Ключевые темы следующей недели' : 'За чем следить в ближайшие дни';
  const statsTag = isWeekly && meta.archiveCount
    ? `${meta.totalArticles} статей • ~${meta.totalWords.toLocaleString('ru-RU')} сл. • ${meta.archiveCount} архив`
    : `${meta.totalArticles} полных статей • ~${meta.totalWords.toLocaleString('ru-RU')} сл. • ${meta.feedsSucceeded}/${meta.feedsTotal} лент`;

  const themesHtml = briefing.keyThemesToWatch.length
    ? `
    <section class="themes-box" style="background: ${isWeekly ? '#1e1b4b' : '#0f172a'};">
      <h2>${themesTitle}</h2>
      <ul>
        ${briefing.keyThemesToWatch.map((theme) => `<li>${escapeHtml(theme)}</li>`).join('\n')}
      </ul>
    </section>`
    : '';

  return `<!DOCTYPE html>
<html lang="ru">
<head>
  <meta charset="utf-8" />
  <title>${mainTitle} — ${escapeHtml(meta.label)}</title>
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 0;
      font-family: 'DejaVu Sans', 'Liberation Sans', 'Segoe UI', Arial, sans-serif;
      color: #1e293b;
      background: #ffffff;
      font-size: 9.2pt;
      line-height: 1.44;
    }
    .avoid-break {
      break-inside: avoid;
      page-break-inside: avoid;
    }
    .masthead {
      background: ${mastheadBg};
      color: #f8fafc;
      padding: 16px 20px 17px;
      border-radius: 10px;
      margin-bottom: 12px;
    }
    .masthead-top {
      display: flex;
      justify-content: space-between;
      align-items: center;
      font-size: 7.7pt;
      letter-spacing: 0.04em;
      text-transform: uppercase;
      color: #cbd5e1;
      margin-bottom: 7px;
      gap: 10px;
    }
    .masthead h1 {
      margin: 0 0 6px;
      font-size: 17.5pt;
      line-height: 1.18;
      font-weight: 700;
      color: #ffffff;
    }
    .masthead-lead {
      margin: 0;
      font-size: 9.9pt;
      line-height: 1.38;
      color: #e2e8f0;
    }
    .overview-card, .calendar-card, .toc-card, .pw-card {
      background: #f8fafc;
      border: 1px solid #cbd5e1;
      border-radius: 8px;
      padding: 10px 14px;
      margin-bottom: 11px;
    }
    .calendar-card, .toc-card { background: #ffffff; }
    .overview-label {
      font-size: 7.7pt;
      font-weight: 700;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      color: #475569;
      margin-bottom: 5px;
      break-after: avoid;
      page-break-after: avoid;
    }
    .overview-card p {
      margin: 0;
      font-size: 9.3pt;
      line-height: 1.44;
      color: #1e293b;
    }
    .calendar-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 6px;
      padding-bottom: 4px;
      border-bottom: 1px solid #e2e8f0;
    }
    .cal-tz { font-size: 7.5pt; color: #64748b; font-weight: 600; }
    .cal-table { width: 100%; border-collapse: collapse; font-size: 8.3pt; }
    .cal-table tr { break-inside: avoid; page-break-inside: avoid; }
    .cal-table th {
      text-align: left;
      font-size: 7.1pt;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: #64748b;
      padding: 0 6px 4px 0;
      border-bottom: 1px solid #e2e8f0;
    }
    .cal-table td {
      vertical-align: top;
      padding: 4px 6px 4px 0;
      border-bottom: 1px solid #f1f5f9;
    }
    .cal-table tr:last-child td { border-bottom: none; padding-bottom: 1px; }
    .cal-time { white-space: nowrap; font-weight: 700; color: #0f172a; width: 92px; }
    .imp-dot { color: #dc2626; font-size: 7.2pt; margin-right: 4px; vertical-align: middle; }
    .cal-country { white-space: nowrap; color: #334155; width: 102px; }
    .cal-title { font-weight: 600; color: #0f172a; }
    .cal-note { font-size: 7.7pt; color: #475569; margin-top: 1px; line-height: 1.3; }
    .cal-num { white-space: nowrap; text-align: right; font-weight: 600; color: #0f172a; width: 96px; }
    .cal-prev { font-weight: 400; color: #64748b; }
    .toc-group { margin-bottom: 7px; }
    .toc-group:last-child { margin-bottom: 0; }
    .toc-group-title {
      font-size: 8.3pt;
      font-weight: 700;
      color: #0f172a;
      border-left: 3px solid #1d4ed8;
      padding-left: 7px;
      margin-bottom: 3px;
      break-after: avoid;
      page-break-after: avoid;
    }
    .toc-row {
      display: flex;
      align-items: baseline;
      gap: 6px;
      font-size: 7.9pt;
      line-height: 1.35;
      padding: 1.5px 0;
      border-bottom: 1px dotted #e2e8f0;
      break-inside: avoid;
      page-break-inside: avoid;
    }
    .toc-row:last-child { border-bottom: none; }
    .toc-num { font-weight: 700; width: 18px; flex-shrink: 0; }
    .toc-source { font-size: 7.1pt; color: #475569; background: #e2e8f0; border-radius: 999px; padding: 1px 5px; white-space: nowrap; flex-shrink: 0; }
    .toc-title { color: #1e293b; flex: 1; }
    .toc-words { font-size: 7.1pt; color: #64748b; white-space: nowrap; flex-shrink: 0; }
    .pw-item { margin-bottom: 6px; break-inside: avoid; page-break-inside: avoid; }
    .pw-item:last-child { margin-bottom: 0; }
    .pw-title { font-weight: 700; font-size: 8.6pt; color: #0f172a; margin-bottom: 2px; }
    .pw-summary { margin: 0; font-size: 8.3pt; color: #334155; line-height: 1.38; }
    .source-pill {
      display: inline-block;
      font-size: 6.9pt;
      color: #475569;
      background: #e2e8f0;
      padding: 1px 5px;
      border-radius: 999px;
      font-weight: 600;
      margin-left: 4px;
      vertical-align: middle;
    }
    .themes-box {
      color: #f8fafc;
      border-radius: 8px;
      padding: 11px 15px;
      margin-top: 8px;
      break-inside: avoid;
      page-break-inside: avoid;
    }
    .themes-box h2 { margin: 0 0 5px; font-size: 10.6pt; color: #f8fafc; }
    .themes-box ul { margin: 0; padding-left: 16px; }
    .themes-box li { margin-bottom: 3px; font-size: 8.8pt; line-height: 1.38; color: #e2e8f0; }
    .themes-box li:last-child { margin-bottom: 0; }
    .first-dossier-section {
      page-break-before: always;
      break-before: page;
    }
    .dossier-section {
      margin-top: 16px;
    }
    .first-dossier-section { margin-top: 0; }
    .dossier-banner {
      background: #f1f5f9;
      border-left: 5px solid #1d4ed8;
      border-radius: 6px;
      padding: 10px 14px;
      margin-bottom: 12px;
      break-inside: avoid;
      page-break-inside: avoid;
      break-after: avoid;
      page-break-after: avoid;
    }
    .dossier-banner-kicker {
      font-size: 7.4pt;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      margin-bottom: 2px;
    }
    .dossier-banner h2 {
      margin: 0;
      font-size: 13.5pt;
      color: #0f172a;
      font-weight: 700;
    }
    .dossier-banner-overview {
      margin: 4px 0 0;
      font-size: 8.8pt;
      color: #334155;
      line-height: 1.4;
    }
    .full-article {
      padding: 0 0 12px;
      margin-bottom: 14px;
      border-bottom: 1px solid #cbd5e1;
    }
    .full-article:last-child {
      border-bottom: none;
      margin-bottom: 6px;
    }
    .article-head {
      break-after: avoid;
      page-break-after: avoid;
      margin-bottom: 6px;
    }
    .article-meta {
      font-size: 7.4pt;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      margin-bottom: 2px;
    }
    .article-title {
      margin: 0;
      font-size: 11.4pt;
      line-height: 1.26;
      color: #0f172a;
      font-weight: 700;
    }
    .art-p {
      margin: 0 0 5.5px;
      font-size: 8.9pt;
      line-height: 1.43;
      color: #1e293b;
      text-align: left;
    }
    .art-h {
      margin: 8px 0 3px;
      font-size: 9.5pt;
      font-weight: 700;
      color: #0f172a;
      break-after: avoid;
      page-break-after: avoid;
    }
    .art-quote {
      margin: 6px 0;
      padding: 5px 10px;
      border-left: 3px solid #1d4ed8;
      background: #f8fafc;
      font-style: italic;
      font-size: 8.8pt;
      color: #334155;
      break-inside: avoid;
      page-break-inside: avoid;
    }
    .art-bullet {
      margin: 0 0 3px 8px;
      font-size: 8.7pt;
      line-height: 1.38;
      color: #1e293b;
    }
  </style>
</head>
<body>
  <header class="masthead">
    <div class="masthead-top">
      <span>${badgeText}</span>
      <span>${escapeHtml(meta.label)} &bull; ${escapeHtml(statsTag)}</span>
    </div>
    <h1>${mainTitle}</h1>
    <p class="masthead-lead">${escapeHtml(briefing.executiveHeadline)}</p>
  </header>

  <section class="overview-card avoid-break">
    <div class="overview-label">${overviewLabel}</div>
    <p>${escapeHtml(briefing.executiveOverview)}</p>
  </section>

  ${renderCalendarSectionHtml(mode, calendarEvents)}

  ${renderTocHtml(dossierSections)}

  ${renderPaywalledHighlightsHtml(briefing.paywalledHighlights)}

  ${themesHtml}

  ${renderDossierBodyHtml(dossierSections)}
</body>
</html>`;
}

export async function renderDossierPdf(
  mode: 'daily' | 'weekly',
  briefing: DailyBriefing,
  calendarEvents: EnrichedCalendarEvent[],
  dossierSections: DossierSection[],
  outputPath: string,
  meta: {
    label: string;
    feedsSucceeded: number;
    feedsTotal: number;
    itemsFetched: number;
    totalArticles: number;
    totalWords: number;
    archiveCount?: number;
  }
): Promise<number> {
  const html = buildDossierHtml(mode, briefing, calendarEvents, dossierSections, meta);
  const ctx = await getBrowserContext();
  const page = await ctx.newPage();
  const footerPrefix = mode === 'weekly' ? 'Weekly Source Dossier' : 'Daily Source Dossier';

  try {
    await page.setContent(html, { waitUntil: 'load' });
    await page.pdf({
      path: outputPath,
      format: 'A4',
      printBackground: true,
      margin: {
        top: '13mm',
        right: '13mm',
        bottom: '15mm',
        left: '13mm'
      },
      displayHeaderFooter: true,
      headerTemplate: '<span></span>',
      footerTemplate:
        `<div style="font-family:'DejaVu Sans','Liberation Sans',Arial,sans-serif;font-size:7.2px;color:#64748b;width:100%;padding:0 13mm;display:flex;justify-content:space-between;align-items:center;">` +
        `<span>${footerPrefix} &mdash; ${escapeHtml(meta.label)} &bull; Без инвест-рекомендаций</span>` +
        `<span>Стр. <span class="pageNumber"></span> / <span class="totalPages"></span></span>` +
        `</div>`
    });
  } finally {
    await page.close().catch(() => {});
  }

  if (!validatePdfFile(outputPath, 1)) {
    throw new Error(`Generated PDF is invalid or empty: ${outputPath}`);
  }

  const doc = await PDF.load(fs.readFileSync(outputPath));
  return doc.getPageCount();
}

export async function runDailyNews(options: DailyNewsRunOptions): Promise<DailyNewsRunResult> {
  const outDir = path.resolve(options.outDir);
  fs.mkdirSync(outDir, { recursive: true });

  const { dateYmd, dateRu } = getTallinnDateInfo();
  const [{ items, feedsSucceeded, feedsTotal }, rawCalendar] = await Promise.all([
    fetchAllRssItems({ maxAgeHours: 36, maxPerFeed: 10, maxTotal: 160 }),
    fetchTodayMacroEvents(dateYmd)
  ]);

  let briefing: DailyBriefing;
  let modelUsed: string;

  if (options.mock) {
    briefing = buildMockBriefing(items, rawCalendar, 'daily');
    modelUsed = 'mock';
    console.log('[Daily News] Running in --mock mode (skipping Gemini API & Telegram send).');
  } else {
    if (!process.env.GEMINI_API_KEY) {
      throw new Error('GEMINI_API_KEY environment variable is not set.');
    }
    const prompt = buildDailyUserPrompt(items, dateRu, rawCalendar);
    try {
      const synthesized = await callGeminiWithFallback(DAILY_SYSTEM_INSTRUCTION, prompt, 'daily dossier');
      briefing = synthesized.briefing;
      modelUsed = synthesized.modelUsed;
    } catch (err: any) {
      console.warn(
        `[Daily News] Gemini unavailable after all retries (${sanitizeErrorSummary(err)}); switching to deterministic fallback-no-ai dossier.`
      );
      briefing = buildFallbackBriefing(items, rawCalendar, 'daily');
      modelUsed = 'fallback-no-ai';
    }
  }

  const dossierSections = await collectSectionArticles(briefing, items, 6);
  const articleCount = dossierSections.reduce((acc, s) => acc + s.articles.length, 0);
  const totalWords = dossierSections.reduce(
    (acc, s) => acc + s.articles.reduce((sum, a) => sum + a.wordCount, 0),
    0
  );

  if (articleCount === 0) {
    throw new Error('Failed to extract any full-text articles for the Daily News dossier.');
  }

  const enrichedCalendar = mergeCalendarWithNotes(rawCalendar, briefing.calendarNotes);
  const pdfPath = path.join(outDir, `${dateYmd} - Daily News.pdf`);
  const pageCount = await renderDossierPdf('daily', briefing, enrichedCalendar, dossierSections, pdfPath, {
    label: dateRu,
    feedsSucceeded,
    feedsTotal,
    itemsFetched: items.length,
    totalArticles: articleCount,
    totalWords
  });

  const telegramHtml = formatBriefingTelegramHtml('daily', briefing, dateRu, enrichedCalendar, {
    articleCount,
    pageCount
  });
  const telegramHtmlPath = path.join(outDir, 'telegram_message.html');
  fs.writeFileSync(telegramHtmlPath, telegramHtml, 'utf8');

  const pdfSizeKb = (fs.statSync(pdfPath).size / 1024).toFixed(1);
  console.log(
    `[Daily News] Saved PDF (${pdfSizeKb} KB, ${pageCount} pages, ${articleCount} full articles, ~${totalWords} words): ${pdfPath}`
  );
  console.log(`[Daily News] Saved Telegram HTML (${telegramHtml.length} chars): ${telegramHtmlPath}`);

  if (!options.skipTelegram && !options.mock) {
    const sent = await sendTelegramMessage(telegramHtml);
    if (!sent) {
      throw new Error('Failed to send Daily News summary to Telegram.');
    }
    console.log('[Daily News] Telegram summary sent successfully.');
  }

  return {
    pdfPath,
    telegramHtmlPath,
    modelUsed,
    feedsSucceeded,
    itemsFetched: items.length,
    calendarCount: enrichedCalendar.length,
    articleCount,
    pageCount
  };
}

export async function runWeeklyNews(options: WeeklyNewsRunOptions): Promise<DailyNewsRunResult> {
  const outDir = path.resolve(options.outDir);
  fs.mkdirSync(outDir, { recursive: true });

  const { dateYmd } = getTallinnDateInfo();
  const weekStartYmd = addDaysToYmd(dateYmd, -6);
  const weekRangeRu = formatWeekRangeRu(weekStartYmd, dateYmd);

  const [{ items, feedsSucceeded, feedsTotal }, nextWeekCalendar, archives] = await Promise.all([
    fetchAllRssItems({ maxAgeHours: 168, maxPerFeed: 12, maxTotal: 180 }),
    fetchNextWeekMacroEvents(dateYmd),
    extractArchiveDailyPdfs(options.archiveDir, 7)
  ]);

  let briefing: DailyBriefing;
  let modelUsed: string;

  if (options.mock) {
    briefing = buildMockBriefing(items, nextWeekCalendar, 'weekly');
    modelUsed = 'mock';
    console.log('[Weekly News] Running in --mock mode (skipping Gemini API & Telegram send).');
  } else {
    if (!process.env.GEMINI_API_KEY) {
      throw new Error('GEMINI_API_KEY environment variable is not set.');
    }
    const prompt = buildWeeklyUserPrompt(items, archives, weekRangeRu, nextWeekCalendar);
    try {
      const synthesized = await callGeminiWithFallback(WEEKLY_SYSTEM_INSTRUCTION, prompt, 'weekly dossier');
      briefing = synthesized.briefing;
      modelUsed = synthesized.modelUsed;
    } catch (err: any) {
      console.warn(
        `[Weekly News] Gemini unavailable after all retries (${sanitizeErrorSummary(err)}); switching to deterministic fallback-no-ai dossier.`
      );
      briefing = buildFallbackBriefing(items, nextWeekCalendar, 'weekly');
      modelUsed = 'fallback-no-ai';
    }
  }

  const dossierSections = await collectSectionArticles(briefing, items, 8);
  const articleCount = dossierSections.reduce((acc, s) => acc + s.articles.length, 0);
  const totalWords = dossierSections.reduce(
    (acc, s) => acc + s.articles.reduce((sum, a) => sum + a.wordCount, 0),
    0
  );

  if (articleCount === 0) {
    throw new Error('Failed to extract any full-text articles for the Weekly Recap dossier.');
  }

  const enrichedCalendar = mergeCalendarWithNotes(nextWeekCalendar, briefing.calendarNotes);
  const pdfPath = path.join(outDir, `${dateYmd} - Weekly Recap.pdf`);
  const pageCount = await renderDossierPdf('weekly', briefing, enrichedCalendar, dossierSections, pdfPath, {
    label: weekRangeRu,
    feedsSucceeded,
    feedsTotal,
    itemsFetched: items.length,
    totalArticles: articleCount,
    totalWords,
    archiveCount: archives.length
  });

  const telegramHtml = formatBriefingTelegramHtml('weekly', briefing, weekRangeRu, enrichedCalendar, {
    articleCount,
    pageCount
  });
  const telegramHtmlPath = path.join(outDir, 'telegram_weekly_message.html');
  fs.writeFileSync(telegramHtmlPath, telegramHtml, 'utf8');

  const pdfSizeKb = (fs.statSync(pdfPath).size / 1024).toFixed(1);
  console.log(
    `[Weekly News] Saved PDF (${pdfSizeKb} KB, ${pageCount} pages, ${articleCount} full articles, ~${totalWords} words): ${pdfPath}`
  );
  console.log(`[Weekly News] Saved Telegram HTML (${telegramHtml.length} chars): ${telegramHtmlPath}`);

  if (!options.skipTelegram && !options.mock) {
    const sent = await sendTelegramMessage(telegramHtml);
    if (!sent) {
      throw new Error('Failed to send Weekly News recap to Telegram.');
    }
    console.log('[Weekly News] Telegram weekly recap sent successfully.');
  }

  return {
    pdfPath,
    telegramHtmlPath,
    modelUsed,
    feedsSucceeded,
    itemsFetched: items.length,
    calendarCount: enrichedCalendar.length,
    articleCount,
    pageCount,
    archiveCount: archives.length
  };
}
