#!/usr/bin/env node
/**
 * tools/guard/scan-local-paths.mjs
 * Read-only local path audit & post-cleanup JSON verifier (#144). Never writes or enters .routersync/keep.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

export const SCANNABLE_EXTENSIONS = new Set(['.json', '.jsonl', '.md', '.txt', '.log', '.yaml', '.yml']);
const IGNORED_DIRS = new Set(['.git', 'node_modules', 'dist', 'coverage']);
const KEEP_PATH_RE = /(?:^|[\\/])\.routersync[\\/]keep(?:[\\/]|$)/i;
const SECRET_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{12,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{12,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\bBearer\s+[A-Za-z0-9_.\-~+/=]{16,}/gi,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
];
const WIN_USER_PATH_RE = /[A-Za-z]:(?:\\\\|[\\/])+Users(?:\\\\|[\\/])+(?![<\s])[A-Za-z0-9._-]+(?:(?:\\\\|[\\/])+[^\s"'`,;)\]}<>]+)*/gi;
const WIN_REPO_PATH_RE = /[A-Za-z]:(?:\\\\|[\\/])+(?:[^\s"'`,;)\]}<>]+(?:\\\\|[\\/])+)*Router-Sync(?:(?:\\\\|[\\/])+[^\s"'`,;)\]}<>]+)*/gi;
const POSIX_USER_PATH_RE = new RegExp(
  '(?<![A-Za-z0-9._-])(?:/' + 'Users|/' + 'home)/(?![<\\s])[A-Za-z0-9._-]+(?:/[^\\s"\'`,;)\\]}<>]+)*',
  'g'
);
const toPosix = (p) => String(p ?? '').replace(/\\\\/g, '/').replace(/\\/g, '/').replace(/\/+$/, '');

export function redactSecretTokens(text) {
  let out = String(text ?? '');
  for (const re of SECRET_PATTERNS) out = out.replace(re, '<REDACTED_SECRET>');
  return out;
}

export function proposePathReplacement(rawPath, context = {}) {
  const norm = toPosix(rawPath);
  for (const [placeholder, dir] of [
    ['<STATE_DIR>', context.stateDir], ['<REPO>', context.repoDir],
    ['<LOCALAPPDATA>', context.localAppDataDir], ['<APPDATA>', context.appDataDir], ['<HOME>', context.homeDir],
  ]) {
    if (!dir) continue;
    const rootNorm = toPosix(dir);
    if (rootNorm && (norm.toLowerCase() === rootNorm.toLowerCase() || norm.toLowerCase().startsWith(`${rootNorm.toLowerCase()}/`))) {
      return { placeholder, suggestedReplacement: redactSecretTokens(`${placeholder}${norm.slice(rootNorm.length)}`) };
    }
  }
  const rules = [
    ['<STATE_DIR>', /^(?:[A-Za-z]:\/Users\/[^/]+|(?:\/Users|\/home)\/[^/]+)\/(?:\.routersync(?:\/(?:state|control))?|\.local\/state\/routersync)(?=\/|$)/i],
    ['<REPO>', /^(?:[A-Za-z]:\/|(?:\/Users|\/home)\/)[^\s"'<>]*?\/Router-Sync(?=\/|$)/i],
    ['<LOCALAPPDATA>', /^[A-Za-z]:\/Users\/[^/]+\/AppData\/Local(?=\/|$)/i],
    ['<APPDATA>', /^[A-Za-z]:\/Users\/[^/]+\/AppData\/Roaming(?=\/|$)/i],
    ['<HOME>', /^(?:[A-Za-z]:\/Users\/[^/]+|(?:\/Users|\/home)\/[^/]+)(?=\/|$)/i],
  ];
  for (const [placeholder, re] of rules) {
    const m = norm.match(re);
    if (m) return { placeholder, suggestedReplacement: redactSecretTokens(`${placeholder}${norm.slice(m[0].length)}`) };
  }
  return { placeholder: '<HOME>', suggestedReplacement: '<HOME>' };
}

function collectMatchesInLine(line, context) {
  const spans = [];
  for (const re of [WIN_USER_PATH_RE, POSIX_USER_PATH_RE, WIN_REPO_PATH_RE]) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(line)) !== null) {
      const start = m.index, end = start + m[0].length;
      if (!spans.some((s) => start < s.end && end > s.start)) {
        spans.push({ start, end, raw: m[0], ...proposePathReplacement(m[0], context) });
      }
    }
  }
  return spans.sort((a, b) => a.start - b.start);
}

function buildRedactedPreview(line, spans, extraUser) {
  let out = '', cursor = 0;
  for (const s of spans) { out += line.slice(cursor, s.start) + s.suggestedReplacement; cursor = s.end; }
  out += line.slice(cursor);
  if (extraUser && extraUser.length >= 3) {
    out = out.replace(new RegExp(`\\b${extraUser.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'gi'), '<USER>');
  }
  return redactSecretTokens(out).trim().slice(0, 160);
}

export function scanLocalTargets(targets, options = {}) {
  const list = Array.isArray(targets) ? targets : [targets];
  const exts = options.extensions ?? SCANNABLE_EXTENSIONS;
  const extraUser = options.username ?? (options.detectOsUser ? os.userInfo().username : '');
  const findings = [], integrityErrors = [], skippedKeepPaths = [];
  let scannedFiles = 0;

  function visit(baseRoot, currentPath) {
    const rel = toPosix(path.relative(baseRoot, currentPath)) || path.basename(currentPath);
    if (KEEP_PATH_RE.test(currentPath)) { skippedKeepPaths.push(rel); return; }
    let st;
    try { st = fs.statSync(currentPath); } catch { return; }
    if (st.isDirectory()) {
      let entries;
      try { entries = fs.readdirSync(currentPath, { withFileTypes: true }); } catch { return; }
      for (const ent of entries) if (!IGNORED_DIRS.has(ent.name)) visit(baseRoot, path.join(currentPath, ent.name));
      return;
    }
    const ext = path.extname(currentPath).toLowerCase();
    if (!st.isFile() || !exts.has(ext)) return;
    let content;
    try { content = fs.readFileSync(currentPath, 'utf8'); } catch { return; }
    scannedFiles += 1;

    if (options.verifyClean) {
      if (ext === '.json') {
        try { JSON.parse(content); } catch { integrityErrors.push({ file: rel, error: 'INVALID_JSON' }); }
      } else if (ext === '.jsonl') {
        content.split(/\r?\n/).forEach((ln, idx) => {
          if (ln.trim()) { try { JSON.parse(ln); } catch { integrityErrors.push({ file: rel, line: idx + 1, error: 'INVALID_JSONL' }); } }
        });
      }
    }
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const spans = collectMatchesInLine(lines[i], options);
      if (!spans.length) continue;
      const preview = buildRedactedPreview(lines[i], spans, extraUser);
      for (const s of spans) {
        findings.push({ file: rel, line: i + 1, placeholder: s.placeholder, suggestedReplacement: s.suggestedReplacement, redactedPreview: preview });
      }
    }
  }

  for (const t of list) if (t) { const r = path.resolve(String(t)); visit(r, r); }
  return { ok: findings.length === 0 && integrityErrors.length === 0, scannedFiles, skippedKeepPaths, findings, integrityErrors };
}

export function runCli(argv = process.argv.slice(2), io = { stdout: (s) => console.log(s), stderr: (s) => console.error(s) }) {
  const targets = [], opts = { verifyClean: false, json: false, detectOsUser: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') opts.json = true;
    else if (arg === '--verify-clean') opts.verifyClean = true;
    else if (arg === '--detect-os-user') opts.detectOsUser = true;
    else if (arg === '--repo-dir' && argv[i + 1]) opts.repoDir = argv[++i];
    else if (arg === '--state-dir' && argv[i + 1]) opts.stateDir = argv[++i];
    else if (!arg.startsWith('-')) targets.push(arg);
  }
  if (!targets.length) {
    io.stderr('Usage: node tools/guard/scan-local-paths.mjs <dir-or-file...> [--verify-clean] [--json]');
    return 2;
  }
  const res = scanLocalTargets(targets, opts);
  if (opts.json) io.stdout(JSON.stringify(res, null, 2));
  else if (res.ok) io.stdout(`[CLEAN] Scanned ${res.scannedFiles} file(s); 0 real-path leaks, 0 integrity errors.`);
  else {
    for (const f of res.findings) io.stderr(`[LEAK-FOUND] ${f.file}:${f.line} -> use ${f.placeholder} (${f.suggestedReplacement})`);
    for (const e of res.integrityErrors) io.stderr(`[INTEGRITY-ERROR] ${e.file}${e.line ? `:${e.line}` : ''} [${e.error}]`);
  }
  return res.ok ? 0 : 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  process.exit(runCli());
}
