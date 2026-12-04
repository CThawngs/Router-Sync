/**
 * packages/cli/src/verify/l3-scanner.ts
 *
 * Implements L3 upstream changelog/RSS/releases scanner according to registry/sources.yaml.
 * Runs at most once per day, cached by content hash.
 * Zero-token: pure public HTTP GET guarded by canonical outbound allowlist.
 * Extracts title/date/link and detects deprecation / release notices.
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findBundledRegistryFile } from '../registry/bundled.js';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
import {
  assertAllowedOutboundUrl,
  createGuardedFetch,
  OutboundGuardError,
} from '@routersync/core';
import type { L3NoticeItem, L3ScanState } from './types.js';

export interface L3ScannerOptions {
  sourcesFilePath?: string | undefined;
  stateDir?: string | undefined;
  nowMs?: number | undefined;
  minIntervalMs?: number | undefined;
  fetchFn?: typeof globalThis.fetch | undefined;
}

export interface UpstreamSourceEntry {
  id: string;
  url: string;
  loai: string;
  reliability?: number | undefined;
}

const DEFAULT_L3_MIN_INTERVAL_MS = 24 * 60 * 60 * 1000; // 24 hours

function walkUpForSourcesYaml(startDir: string): string | null {
  let dir = path.resolve(startDir);
  for (let i = 0; i < 10; i++) {
    const candidate = path.join(dir, 'registry', 'sources.yaml');
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

export function readRegistrySources(sourcesFilePath?: string): UpstreamSourceEntry[] {
  let p: string | undefined = sourcesFilePath;
  if (!p) {
    p =
      (walkUpForSourcesYaml(process.cwd()) ??
        walkUpForSourcesYaml(MODULE_DIR) ??
        findBundledRegistryFile(MODULE_DIR, 'sources.yaml')) ??
      undefined;
  }
  if (!p || !fs.existsSync(p)) return [];
  const text = fs.readFileSync(p, 'utf8');
  const out: UpstreamSourceEntry[] = [];
  let cur: Partial<UpstreamSourceEntry> | null = null;
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s+-\s+id:\s*(.+)$/);
    if (m) {
      if (cur && cur.id && cur.url) out.push(cur as UpstreamSourceEntry);
      cur = { id: m[1]!.trim() };
      continue;
    }
    if (cur) {
      const k = line.match(/^\s+(url|loai|reliability):\s*(.*)$/);
      if (k && k[1]) {
        const val = k[2]?.trim().replace(/^["']|["']$/g, '') ?? '';
        if (k[1] === 'reliability') cur.reliability = Number(val) || 0;
        else if (k[1] === 'url') cur.url = val;
        else if (k[1] === 'loai') cur.loai = val;
      }
    }
  }
  if (cur && cur.id && cur.url) out.push(cur as UpstreamSourceEntry);
  return out;
}

const MONTH_NUMBERS: Record<string, string> = {
  jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06',
  jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12',
};

const LIFECYCLE_WORDING = /deprecat|shut ?down|retir|decommission|discontinu|\beol\b|sunset|replacement/i;

function classifyNoticeType(title: string): L3NoticeItem['noticeType'] {
  const lower = title.toLowerCase();
  if (lower.includes('will be deprecated') || lower.includes('upcoming deprecation') || lower.includes('sunset planned')) {
    return 'upcoming_deprecation';
  }
  if (lower.includes('deprecat') || lower.includes('shut down') || lower.includes('retire') || lower.includes('discontinued') || lower.includes('eol')) {
    return 'deprecated';
  }
  if (lower.includes('new model') || lower.includes('introducing') || lower.includes('release') || lower.includes('launch')) {
    return 'release';
  }
  return 'info';
}

// A4: only a date that is actually written upstream, never today's date.
function extractNoticeDate(title: string): string | null {
  const isoDateMatch = title.match(/\b(20\d{2}-[01]\d-[0-3]\d)\b/);
  if (isoDateMatch?.[1]) return isoDateMatch[1];

  const slashDateMatch = title.match(/\b(20\d{2})\/([01]\d)\/([0-3]\d)\b/);
  if (slashDateMatch?.[1] && slashDateMatch[2] && slashDateMatch[3]) {
    return `${slashDateMatch[1]}-${slashDateMatch[2]}-${slashDateMatch[3]}`;
  }

  // Deprecation tables often print MM/DD/YY (e.g. 09/21/26).
  const shortSlashMatch = title.match(/\b([01]\d)\/([0-3]\d)\/(\d{2})\b/);
  if (shortSlashMatch?.[1] && shortSlashMatch[2] && shortSlashMatch[3]) {
    return `20${shortSlashMatch[3]}-${shortSlashMatch[1]}-${shortSlashMatch[2]}`;
  }

  const textDateMatch = title.match(
    /\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(20\d{2})\b/i
  );
  if (textDateMatch?.[1] && textDateMatch[2] && textDateMatch[3]) {
    const monthNum = MONTH_NUMBERS[textDateMatch[1].slice(0, 3).toLowerCase()] ?? '01';
    const dayNum = textDateMatch[2].padStart(2, '0');
    return `${textDateMatch[3]}-${monthNum}-${dayNum}`;
  }

  const dayFirstTextMatch = title.match(
    /\b(\d{1,2})(?:st|nd|rd|th)?\s+(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?,?\s+(20\d{2})\b/i
  );
  if (dayFirstTextMatch?.[1] && dayFirstTextMatch[2] && dayFirstTextMatch[3]) {
    const dayNum = dayFirstTextMatch[1].padStart(2, '0');
    const monthNum = MONTH_NUMBERS[dayFirstTextMatch[2].slice(0, 3).toLowerCase()] ?? '01';
    return `${dayFirstTextMatch[3]}-${monthNum}-${dayNum}`;
  }

  return null;
}

const MODEL_ID_HINT = /gemini|claude|gpt|deepseek|llama|mistral|qwen|pulse|davinci|babbage|curie|jamba|nova|command|mixtral/i;

// A4: a concrete model id carries a separator or a version digit; bare words like "gemini" do not.
function extractModelTokens(text: string): string[] {
  const tokens = text.match(/[a-zA-Z0-9]+(?:[-._:/@][a-zA-Z0-9]+)+/g) ?? [];
  return tokens.filter((token) => {
    const lower = token.toLowerCase();
    if (/^https?/i.test(lower)) return false;
    if (/^(http|https|github|api|models|version|release|notice|update)$/i.test(lower)) return false;
    // Dates and price/duration figures are not model ids.
    if (/^\d{4}-\d{2}-\d{2}$/.test(lower)) return false;
    if (/^\d{1,4}([/.:-]\d{1,4}){1,3}$/.test(lower)) return false;
    if (MODEL_ID_HINT.test(lower)) return true;
    if (/\d/.test(lower)) return true;
    return lower.includes('/') && lower.length > 3;
  });
}

function looksLikeModelId(value: string): boolean {
  const text = value.trim();
  if (text.length < 3 || text.length > 120) return false;
  if (/\s/.test(text)) return false;
  return /^[A-Za-z0-9][A-Za-z0-9._:@/-]*$/.test(text) && (/[/:]/.test(text) || /\d/.test(text));
}

function stripTags(html: string): string {
  return html
    .replace(/<[^>]+>/g, ' ')
    .replace(/[`*_~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseMarkdownTables(content: string): Array<{ headers: string[]; rows: string[][] }> {
  const lines = content.split(/\r?\n/);
  const tables: Array<{ headers: string[]; rows: string[][] }> = [];
  const sepRe = /^\s*\|?\s*:?-{2,}:?(?:\s*\|\s*:?-{2,}:?)+\s*\|?\s*$/;

  const splitPipeRow = (line: string): string[] => {
    const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
    return trimmed
      .split('|')
      .map((cell) => stripTags(cell))
      .filter((_, idx, arr) => arr.length > 0 && idx < arr.length);
  };

  for (let i = 0; i + 1 < lines.length && tables.length < 40; i++) {
    const hdrLine = lines[i] ?? '';
    const sepLine = lines[i + 1] ?? '';
    if (!hdrLine.includes('|') || !sepRe.test(sepLine)) continue;

    const headers = splitPipeRow(hdrLine).filter((c) => c.length > 0);
    if (headers.length < 2) continue;

    const rows: string[][] = [];
    let j = i + 2;
    while (j < lines.length && rows.length < 120) {
      const rowLine = lines[j] ?? '';
      if (!rowLine.includes('|') || sepRe.test(rowLine) || rowLine.trim().length === 0) break;
      const cells = splitPipeRow(rowLine).filter((c) => c.length > 0);
      if (cells.length >= 2) rows.push(cells);
      j++;
    }
    if (rows.length > 0) {
      tables.push({ headers, rows });
    }
    i = j - 1;
  }

  return tables;
}

const SHUTDOWN_HEADER_RE =
  /tentative\s+retirement|retirement\s+date|shutdown\s+date|shut\s*down|sunset\s+date|end[- ]of[- ]life|\beol\b|decommission|discontinu|\bretirement\b/i;
const DEPRECATED_HEADER_RE = /\bdeprecated\b|deprecation|announced|published/i;
const REPLACEMENT_HEADER_RE = /replace|migrat|alternat|instead|upgrade|successor/i;
const HEADING_SHUTDOWN_HINT_RE = /shut\s*down|retir|sunset|\beol\b|decommission|discontinu/i;

export function parseChangelogNotices(
  sourceId: string,
  url: string,
  content: string,
  nowIsoDate: string = new Date().toISOString().slice(0, 10)
): L3NoticeItem[] {
  const notices: L3NoticeItem[] = [];
  const seenTitles = new Set<string>();

  const push = (
    rawTitle: string,
    typeOverride?: L3NoticeItem['noticeType'],
    dateOverride?: string | null,
    modelMatchesOverride?: string[],
    shutdownDateOverride?: string | null
  ): void => {
    const title = rawTitle.trim();
    if (title.length < 4 || seenTitles.has(title) || notices.length >= 60) return;
    seenTitles.add(title);
    const extracted = extractNoticeDate(title);
    const date = dateOverride !== undefined ? dateOverride : extracted;
    const shutdownDate =
      shutdownDateOverride !== undefined
        ? shutdownDateOverride
        : HEADING_SHUTDOWN_HINT_RE.test(title)
          ? extracted
          : null;
    const resolvedMatches = modelMatchesOverride ?? extractModelTokens(title);
    notices.push({
      sourceId,
      url,
      title,
      date,
      shutdownDate,
      modelMatches: [...new Set(resolvedMatches)],
      noticeType: typeOverride ?? classifyNoticeType(title),
      snippet: title,
    });
  };

  const headingMatches = [
    ...content.matchAll(/<h[123][^>]*>(.*?)<\/h[123]>/gis),
    ...content.matchAll(/^[#]{1,3}\s+(.+)$/gm),
  ];
  for (const match of headingMatches.slice(0, 20)) {
    push(stripTags(match[1] ?? ''));
  }

  if (LIFECYCLE_WORDING.test(content)) {
    const processTable = (headerCells: string[], rows: string[][]): void => {
      const lifecycleTable =
        LIFECYCLE_WORDING.test(headerCells.join(' ')) ||
        rows.some((r) => LIFECYCLE_WORDING.test(r.join(' ')));
      const replacementCols = new Set<number>();
      const shutdownCols = new Set<number>();
      const deprecatedCols = new Set<number>();

      headerCells.forEach((hdr, idx) => {
        if (REPLACEMENT_HEADER_RE.test(hdr)) {
          replacementCols.add(idx);
          return;
        }
        if (SHUTDOWN_HEADER_RE.test(hdr)) {
          shutdownCols.add(idx);
          return;
        }
        if (DEPRECATED_HEADER_RE.test(hdr)) {
          deprecatedCols.add(idx);
        }
      });

      for (const cells of rows.slice(0, 120)) {
        if (cells.length < 2) continue;

        const nonReplacementCells =
          replacementCols.size > 0 && replacementCols.size < cells.length
            ? cells.filter((_, idx) => !replacementCols.has(idx))
            : cells;

        const carriesDate = cells.some((cell) => extractNoticeDate(cell) !== null);
        const carriesModelId = nonReplacementCells.some(
          (cell) => looksLikeModelId(cell) || extractModelTokens(cell).length > 0
        );
        if (!carriesDate && !carriesModelId) continue;

        const firstDateInCols = (colSet: Set<number>): string | null => {
          for (const idx of colSet) {
            if (idx < cells.length) {
              const parsed = extractNoticeDate(cells[idx] ?? '');
              if (parsed !== null) return parsed;
            }
          }
          return null;
        };

        let rowShutdownDate: string | null = null;
        if (shutdownCols.size > 0) {
          // Strict column binding: never fall back to the "Deprecated" column date!
          rowShutdownDate = firstDateInCols(shutdownCols);
        } else if (deprecatedCols.size === 0) {
          // Unlabeled/single-date lifecycle table without a separate Deprecated column
          for (let idx = 0; idx < cells.length; idx++) {
            if (replacementCols.has(idx)) continue;
            const parsed = extractNoticeDate(cells[idx] ?? '');
            if (parsed !== null) {
              rowShutdownDate = parsed;
              break;
            }
          }
        }

        const rowDeprecatedDate = firstDateInCols(deprecatedCols);
        const fallbackRowDate =
          cells
            .filter((_, idx) => !replacementCols.has(idx))
            .map((cell) => extractNoticeDate(cell))
            .find((value) => value !== null) ?? null;

        // Effective lifecycle date prefers retirement/shutdown date over announcement/deprecation date
        const effectiveDate = rowShutdownDate ?? rowDeprecatedDate ?? fallbackRowDate;
        const rowTitle = cells.join(' | ');
        const stillActive = cells.some((cell) => /^active$/i.test(cell.trim()));

        let typeOverride: L3NoticeItem['noticeType'] | undefined;
        if (lifecycleTable && !stillActive) {
          const classifyByDate = rowShutdownDate ?? effectiveDate;
          typeOverride =
            classifyByDate && classifyByDate > nowIsoDate ? 'upcoming_deprecation' : 'deprecated';
        }
        const scopedMatches =
          replacementCols.size > 0
            ? extractModelTokens(nonReplacementCells.join(' | '))
            : undefined;
        push(rowTitle, typeOverride, effectiveDate, scopedMatches, rowShutdownDate);
      }
    };

    // 1. HTML <table> blocks
    const tableMatches = [...content.matchAll(/<table[^>]*>([\s\S]*?)<\/table>/gi)];
    for (const table of tableMatches.slice(0, 40)) {
      const rowMatches = [...(table[1] ?? '').matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)];
      const readCells = (rowHtml: string): string[] =>
        [...rowHtml.matchAll(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/gi)]
          .map((cell) => stripTags(cell[1] ?? ''))
          .filter((cell) => cell.length > 0);

      const headerCells = rowMatches[0] ? readCells(rowMatches[0][1] ?? '') : [];
      const dataRows = rowMatches.slice(1, 121).map((r) => readCells(r[1] ?? ''));
      processTable(headerCells, dataRows);
    }

    // 2. Markdown |...| pipe tables
    for (const mdTable of parseMarkdownTables(content)) {
      processTable(mdTable.headers, mdTable.rows);
    }
  }

  return notices;
}

export function loadL3Cache(cachePath: string): L3ScanState {
  if (!fs.existsSync(cachePath)) {
    return { version: 1, updatedAt: new Date(0).toISOString(), sourceHashes: {}, notices: [] };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(cachePath, 'utf8')) as Partial<L3ScanState>;
    if (raw && typeof raw === 'object') {
      return {
        version: 1,
        updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date(0).toISOString(),
        sourceHashes: (raw.sourceHashes as Record<string, string>) ?? {},
        notices: Array.isArray(raw.notices)
          ? (raw.notices as L3NoticeItem[]).map((item) => ({
              ...item,
              shutdownDate: item.shutdownDate ?? null,
            }))
          : [],
      };
    }
  } catch {
    // Corrupted: start fresh
  }
  return { version: 1, updatedAt: new Date(0).toISOString(), sourceHashes: {}, notices: [] };
}

export async function runL3Scan(options: L3ScannerOptions = {}): Promise<{
  state: L3ScanState;
  fromCache: boolean;
  requests: number;
}> {
  const rawSources = readRegistrySources(options.sourcesFilePath);
  for (const s of rawSources) {
    assertAllowedOutboundUrl(s.url);
  }

  const nowMs = options.nowMs ?? Date.now();
  const minInterval = options.minIntervalMs ?? DEFAULT_L3_MIN_INTERVAL_MS;
  const sDir = options.stateDir ?? path.join(process.cwd(), '.routersync');
  if (!fs.existsSync(sDir)) fs.mkdirSync(sDir, { recursive: true });

  const cachePath = path.join(sDir, 'l3-cache.json');
  const cached = loadL3Cache(cachePath);
  const lastUpdatedMs = Date.parse(cached.updatedAt);

  if (
    Number.isFinite(lastUpdatedMs) &&
    lastUpdatedMs > 0 &&
    nowMs - lastUpdatedMs >= 0 &&
    nowMs - lastUpdatedMs < minInterval
  ) {
    return { state: cached, fromCache: true, requests: 0 };
  }

  const sources = rawSources.filter(
    (s) => !s.loai || s.loai === 'changelog' || s.loai === 'trang-trang-thai' || s.loai === 'deprecations'
  );
  const fetchFn = createGuardedFetch(options.fetchFn ?? globalThis.fetch);
  let requests = 0;
  const newHashes: Record<string, string> = { ...cached.sourceHashes };
  const allNotices: L3NoticeItem[] = [];

  for (const s of sources) {
    try {
      requests++;
      const res = await fetchFn(s.url, {
        headers: { 'User-Agent': 'routersync-verify/0.1' },
        signal: AbortSignal.timeout(15_000),
      });
      if (res.status === 200) {
        const text = await res.text();
        const hash = createHash('sha256').update(text).digest('hex').slice(0, 16);
        newHashes[s.id] = hash;
        const parsed = parseChangelogNotices(
          s.id,
          s.url,
          text,
          new Date(nowMs).toISOString().slice(0, 10)
        );
        allNotices.push(...parsed);
      }
    } catch (err) {
      if (err instanceof OutboundGuardError) throw err;
      // Non-fatal
    }
  }

  const newState: L3ScanState = {
    version: 1,
    updatedAt: new Date(nowMs).toISOString(),
    sourceHashes: newHashes,
    notices: allNotices.length > 0 ? allNotices : cached.notices,
  };

  fs.writeFileSync(cachePath, JSON.stringify(newState, null, 2), 'utf8');
  return { state: newState, fromCache: false, requests };
}
