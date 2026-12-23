import { withTimeout } from './browserUtils';

export interface ArticleBlock {
  type: 'heading' | 'paragraph' | 'quote' | 'bullet';
  text: string;
}

export interface ExtractedArticle {
  url: string;
  source: string;
  category: string;
  title: string;
  pubDateIso: string | null;
  blocks: ArticleBlock[];
  charCount: number;
  wordCount: number;
}

export interface ArticleCandidate {
  url: string;
  source: string;
  category: string;
  title: string;
  pubDateIso: string | null;
}

const FETCH_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const INELIGIBLE_URL_PATTERN =
  /\/(pro|investingclub|video|videos|live|livecoverage|podcasts?|audio|photos?|gallery|deals|buying-guides?)\//i;

const BOILERPLATE_PREFIX_PATTERN =
  /^(data is a real-time snapshot|got a confidential news tip|sign up for(?: free)?|subscribe to|read more:|more from|follow us|copyright\b|all rights reserved|this website uses cookies|posts from this topic|from jan 1, some blends|keep real-time wti prices|create a free account|share this article|watch live|watch:\s+|listen to|click here|disclaimer:|advertisement|promoted|related stories|sign in to|already a subscriber|get the latest|discover special offers|merchant of record:|update,\s*[a-z]+\s+\d+|follow\b.*on\s+(x|twitter)|editors['’]?\s+note:|correction:|want more\b|this story originally appeared|image source,|image caption,|source:\s*reuters|breaking news:?$|\d+\s+(?:min|mins|minute|minutes|hour|hours|day|days)\s+)/i;

const BOILERPLATE_CONTAINS_PATTERN =
  /(cookie policy|privacy policy|terms of service|all rights reserved|data is delayed at least|joins the fxstreet team|updated to reflect current price|a media solutions trading as oilprice|sign up for our newsletter|download the .* app|for more stories like this|manage your privacy|do not sell or share my personal|is a veteran energy journalist|covers? the global oil and gas sector|nothing contained on the web site shall be considered)/i;

const NOISE_HEADING_PATTERN =
  /^(related|more on|trending|latest|sign up|newsletter|watch|follow|comments|tags|topics|most popular|recommended|advertisement|share|more stories|read next|keep reading|up next|popular now|also read|see also)/i;

const MIN_ARTICLE_CHARS = 500;
const MIN_CONTENT_BLOCKS = 3;
const MAX_ARTICLE_CHARS = 8500;

export function isFullTextUrlEligible(url: string): boolean {
  const trimmed = (url || '').trim();
  if (!/^https?:\/\//i.test(trimmed)) return false;
  if (INELIGIBLE_URL_PATTERN.test(trimmed)) return false;
  return true;
}

function decodeEntities(input: string): string {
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
    hellip: '…',
    middot: '·',
    bull: '•'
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

function cleanInlineText(rawHtml: string): string {
  const decodedOnce = decodeEntities(rawHtml);
  const stripped = decodedOnce.replace(/<[^>]*>/g, ' ');
  return decodeEntities(stripped).replace(/\s+/g, ' ').trim();
}

function isBoilerplateText(text: string): boolean {
  if (BOILERPLATE_PREFIX_PATTERN.test(text)) return true;
  if (BOILERPLATE_CONTAINS_PATTERN.test(text)) return true;
  return false;
}

export function extractBlocksFromHtml(html: string): ArticleBlock[] | null {
  if (!html || html.length < 400) return null;

  let cleaned = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<svg[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<header[\s\S]*?<\/header>/gi, ' ')
    .replace(/<footer[\s\S]*?<\/footer>/gi, ' ')
    .replace(/<nav[\s\S]*?<\/nav>/gi, ' ')
    .replace(/<aside[\s\S]*?<\/aside>/gi, ' ')
    .replace(/<form[\s\S]*?<\/form>/gi, ' ')
    .replace(/<figure[\s\S]*?<\/figure>/gi, ' ')
    .replace(/<figcaption[\s\S]*?<\/figcaption>/gi, ' ');

  const oilPriceMatch = cleaned.match(
    /<div[^>]*id=["']article-content["'][^>]*class=["'][^"']*wysiwyg[^"']*["'][^>]*>([\s\S]*?)(?:<div[^>]*class=["']article_register_block_container["']|<!--\s*\/\.singleArticle__content\s*-->)/i
  );
  const articleMatch = cleaned.match(/<article(?:\s[^>]*)?>([\s\S]*?)<\/article>/i);
  const mainMatch = cleaned.match(/<main(?:\s[^>]*)?>([\s\S]*?)<\/main>/i);

  let scope = cleaned;
  if (oilPriceMatch && oilPriceMatch[1] && oilPriceMatch[1].length > 500) {
    scope = oilPriceMatch[1];
  } else if (articleMatch && articleMatch[1] && articleMatch[1].length > 1200) {
    scope = articleMatch[1];
  } else if (mainMatch && mainMatch[1] && mainMatch[1].length > 1200) {
    scope = mainMatch[1];
  }

  const blockRegex = /<(h2|h3|p|blockquote|li)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/gi;
  const rawBlocks: ArticleBlock[] = [];
  const seen = new Set<string>();
  let match: RegExpExecArray | null;

  while ((match = blockRegex.exec(scope)) !== null) {
    const tag = match[1].toLowerCase();
    const inner = match[2];
    // Skip nested <p> inside <blockquote> being emitted twice? Since regex doesn't backtrack into consumed match,
    // blockquote captures its whole inner text cleanly once.
    const text = cleanInlineText(inner);
    if (!text) continue;

    let type: ArticleBlock['type'];
    if (tag === 'h2' || tag === 'h3') {
      if (text.length < 10 || text.length > 140 || NOISE_HEADING_PATTERN.test(text)) continue;
      if (isBoilerplateText(text)) continue;
      type = 'heading';
    } else if (tag === 'blockquote') {
      if (text.length < 35 || isBoilerplateText(text)) continue;
      type = 'quote';
    } else if (tag === 'li') {
      if (text.length < 45 || text.length > 350 || isBoilerplateText(text)) continue;
      type = 'bullet';
    } else {
      if (text.length < 55 || isBoilerplateText(text)) continue;
      type = 'paragraph';
    }

    const dedupeKey = text.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    rawBlocks.push({ type, text });
  }

  // Strip trailing orphan headings (often related-article headers with no body)
  while (rawBlocks.length > 0 && rawBlocks[rawBlocks.length - 1].type === 'heading') {
    rawBlocks.pop();
  }

  // Cap cleanly on a block boundary so no single article dominates 10+ pages
  const capped: ArticleBlock[] = [];
  let totalChars = 0;
  for (const blk of rawBlocks) {
    if (capped.length >= 3 && totalChars + blk.text.length > MAX_ARTICLE_CHARS) {
      break;
    }
    capped.push(blk);
    totalChars += blk.text.length;
  }

  while (capped.length > 0 && capped[capped.length - 1].type === 'heading') {
    totalChars -= capped[capped.length - 1].text.length;
    capped.pop();
  }

  const contentBlocks = capped.filter((b) => b.type !== 'heading').length;
  if (totalChars < MIN_ARTICLE_CHARS || contentBlocks < MIN_CONTENT_BLOCKS) {
    return null;
  }

  return capped;
}

export async function fetchFullArticle(candidate: ArticleCandidate): Promise<ExtractedArticle | null> {
  if (!isFullTextUrlEligible(candidate.url)) return null;

  try {
    const res = await fetch(candidate.url, {
      signal: AbortSignal.timeout(10_000),
      headers: {
        'User-Agent': FETCH_USER_AGENT,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9'
      }
    });

    if (!res.ok) return null;
    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    if (contentType && !contentType.includes('text/html') && !contentType.includes('application/xhtml')) {
      return null;
    }

    const html = await withTimeout(res.text(), 10_000, `Article body ${candidate.source}`);
    const blocks = extractBlocksFromHtml(html);
    if (!blocks) return null;

    const fullText = blocks.map((b) => b.text).join(' ');
    const charCount = fullText.length;
    const wordCount = fullText.split(/\s+/).filter(Boolean).length;

    return {
      url: candidate.url,
      source: candidate.source,
      category: candidate.category,
      title: candidate.title,
      pubDateIso: candidate.pubDateIso,
      blocks,
      charCount,
      wordCount
    };
  } catch {
    return null;
  }
}

export async function fetchArticlesBatch(
  candidates: ArticleCandidate[],
  targetCount: number,
  concurrency = 6
): Promise<ExtractedArticle[]> {
  const collected: ExtractedArticle[] = [];
  const seenUrls = new Set<string>();
  const seenTitles = new Set<string>();

  const uniqueCandidates = candidates.filter((c) => {
    const urlKey = c.url.split('?')[0].toLowerCase();
    const titleKey = c.title.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    if (!urlKey || seenUrls.has(urlKey) || (titleKey && seenTitles.has(titleKey))) return false;
    seenUrls.add(urlKey);
    if (titleKey) seenTitles.add(titleKey);
    return true;
  });

  for (let i = 0; i < uniqueCandidates.length && collected.length < targetCount; i += concurrency) {
    const batch = uniqueCandidates.slice(i, i + concurrency);
    const results = await Promise.allSettled(batch.map((c) => fetchFullArticle(c)));
    for (const r of results) {
      if (r.status === 'fulfilled' && r.value) {
        collected.push(r.value);
        if (collected.length >= targetCount) break;
      }
    }
  }

  return collected;
}
