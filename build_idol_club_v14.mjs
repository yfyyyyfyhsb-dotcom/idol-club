import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const WORKSPACE = "C:\\Users\\HJS\\.gemini\\antigravity\\scratch\\kpop-variety-21";
const DATA_PATH = path.join(WORKSPACE, "data.json");
const INDEX_PATH = path.join(WORKSPACE, "index.html");
const AUDIT_ONLY = process.argv.includes("--audit-only");

const FORBIDDEN_LABELS = [
  "抽卡池",
  "仅直链可抽",
  "数据审计",
  "数据自检",
  "连载中",
  "可能断更",
  "已完结",
  "待核实直链",
  "eligible_for_draw",
  "link_status",
  "简介",
  "糖点合计"
];

function normalizeCover(url) {
  let cov = String(url || "").trim();
  if (cov.startsWith("//")) cov = "https:" + cov;
  cov = cov.replace(/^https?:\/\/i[12]\.hdslb\.com\//i, "https://i0.hdslb.com/");
  cov = cov.replace(/^http:\/\/i0\.hdslb\.com\//i, "https://i0.hdslb.com/");
  return cov;
}

function normalizeWatchUrl(ep) {
  let url = String(ep.best_watch_url || ep.bilibili_url || "").trim();
  if (!url && ep.bvid) {
    url = "https://www.bilibili.com/video/" + ep.bvid + (ep.page > 1 ? "?p=" + ep.page : "");
  }
  if (url.startsWith("//")) url = "https:" + url;
  return url;
}

function inspectDataset(data) {
  const srcCode = { official: 0, fansub: 1, other: 2 };
  let seriesCount = 0;
  let totalEpisodesCount = 0;
  let directOkCount = 0;
  let drawPoolCount = 0;
  let shortVideoCount = 0;
  let missingCoverCount = 0;
  let nonHdslbCoverCount = 0;
  let missingWatchUrlCount = 0;
  let youtubeUrlCount = 0;
  let epMismatchCount = 0;
  const drawSeen = new Set();

  const groups = (data.groups || []).map(g => ({
    id: g.group_id,
    n: g.group_name,
    s: (g.series || []).map(s => {
      seriesCount++;
      const eps = [];
      for (const e of (s.episodes || [])) {
        const dur = Number(e.duration || 0);
        // Preserve duration === 0 (unpopulated metadata); exclude only 0 < duration < 120
        if (dur > 0 && dur < 120) {
          shortVideoCount++;
          continue;
        }
        totalEpisodesCount++;
        const watchUrl = normalizeWatchUrl(e);
        if (watchUrl && e.link_status === "direct_ok") directOkCount++;
        if (!watchUrl) missingWatchUrlCount++;
        if (/youtu\.?be/i.test(watchUrl) || /youtu\.?be/i.test(e.bilibili_url || "")) youtubeUrlCount++;

        const sc = srcCode[e.source_type] ?? 2;
        if (e.link_status === "direct_ok" && e.preferred && e.confidence !== "低" && e.eligible_for_draw && e.best_watch_url) {
          const dk = `${s.series_key}::${e.episode_no != null ? e.episode_no : e.bvid}`;
          if (!drawSeen.has(dk)) {
            drawSeen.add(dk);
            drawPoolCount++;
          }
        }
        if (e.episode_type === "regular" && e.episode_no != null) {
          const str = String(e.episode_no);
          const re = new RegExp(`(?:ep|episode|e|第|day|untitled_)\\.?\\s*0*${str.replace("-", "\\s*-\\s*")}(?!\\d)`, "i");
          if (!re.test(e.episode_title || "")) epMismatchCount++;
        }

        let cov = normalizeCover(e.cover_url);
        if (!cov) missingCoverCount++;
        else if (!cov.startsWith("https://i0.hdslb.com/")) nonHdslbCoverCount++;

        if (cov.startsWith("https://i0.hdslb.com/bfs/archive/")) cov = "A:" + cov.slice(33);
        const cleanT = String(e.episode_title || "").replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "");
        eps.push([
          e.episode_no == null ? "" : e.episode_no,
          cleanT,
          e.episode_type === "special" ? 1 : 0,
          e.release_date || "",
          e.bvid || "",
          e.page > 1 ? e.page : 0,
          cov,
          e.uploader || "",
          sc,
          e.play_count || 0,
          dur
        ]);
      }
      return {
        k: s.series_key,
        n: s.series_name,
        se: s.season || "",
        sh: s.shared ? 1 : 0,
        sg: s.shared ? (s.shared_groups || []) : undefined,
        fd: s.first_episode_date || "",
        ld: s.last_episode_date || "",
        e: eps
      };
    })
  }));

  const compact = {
    v: data.schemaVersion || "13.0.0",
    d: data.generatedAt || "2026-12-26",
    g: groups
  };

  const groupCoverageCount = (data.groups || []).length;
  const groupsWithSeriesCount = (data.groups || []).filter(g => (g.series || []).length > 0).length;

  return {
    compact,
    metrics: {
      groupCoverageCount,
      groupsWithSeriesCount,
      seriesCount,
      totalEpisodesCount,
      directOkCount,
      drawPoolCount,
      shortVideoCount,
      missingCoverCount,
      nonHdslbCoverCount,
      missingWatchUrlCount,
      youtubeUrlCount,
      epMismatchCount
    }
  };
}

function auditHtml(html, expectedMetrics) {
  const headMatch = html.match(/<head[^>]*>([\s\S]*?)<\/head>/i);
  const headHtml = headMatch ? headMatch[1] : "";
  const hasNoReferrerMeta = /<meta\s+name=["']referrer["']\s+content=["']no-referrer["']\s*\/?>/i.test(headHtml);

  const styleMatches = [...html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi)].map(m => m[1]).join("\n");
  const inlineStyles = [...html.matchAll(/style=["']([^"']*)["']/gi)].map(m => m[1]).join("\n");
  const cssCorpus = styleMatches + "\n" + inlineStyles;
  const bgImgHits = [...cssCorpus.matchAll(/background(?:-image)?\s*:[^;]*(?:hdslb\.com|bilibili)[^;]*/gi)];
  const cssBilibiliBgCount = bgImgHits.length;

  const forbiddenHits = [];
  for (const label of FORBIDDEN_LABELS) {
    if (html.includes(label)) forbiddenHits.push(label);
  }

  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>\s*<\/body>/i);
  if (!scriptMatch) throw new Error("Missing <script> block in index.html");
  const scriptCode = scriptMatch[1];

  // Parse full JS syntax cleanly
  new vm.Script(scriptCode);

  // Run hydration portion and check hydrated dataset
  const hydrateEnd = scriptCode.indexOf("(function () {");
  if (hydrateEnd < 0) throw new Error("Cannot locate IIFE boundary in <script>");
  const hydratePart = scriptCode.slice(0, hydrateEnd);
  const ctx = {};
  vm.runInNewContext(
    hydratePart + `; this._groups = DATA.groups.length; this._series = DATA.groups.reduce((a, g) => a + g.series.length, 0); this._eps = DATA.groups.reduce((a, g) => a + g.series.reduce((b, s) => b + s.episodes.length, 0), 0); this._badCovers = DATA.groups.reduce((a, g) => a + g.series.reduce((b, s) => b + s.episodes.filter(e => !e.cover_url.startsWith("https://i0.hdslb.com/")).length, 0), 0);`,
    ctx
  );

  // Check static HTML + JS UI chrome outside RAW_C for emojis
  const rawCIdx = scriptCode.indexOf("const RAW_C =");
  const iifePart = scriptCode.slice(hydrateEnd);
  const staticUiCorpus = html.slice(0, html.indexOf("<script>")) + "\n" + scriptCode.slice(0, rawCIdx) + "\n" + iifePart;
  const emojiMatches = staticUiCorpus.match(/[\p{Extended_Pictographic}]/gu) || [];

  const pass =
    expectedMetrics.groupCoverageCount === 21 &&
    expectedMetrics.groupsWithSeriesCount === 21 &&
    expectedMetrics.seriesCount === 151 &&
    expectedMetrics.totalEpisodesCount === 2339 &&
    expectedMetrics.directOkCount === 2339 &&
    expectedMetrics.drawPoolCount === 2289 &&
    expectedMetrics.shortVideoCount === 0 &&
    expectedMetrics.missingCoverCount === 0 &&
    expectedMetrics.nonHdslbCoverCount === 0 &&
    expectedMetrics.missingWatchUrlCount === 0 &&
    expectedMetrics.youtubeUrlCount === 0 &&
    expectedMetrics.epMismatchCount === 0 &&
    cssBilibiliBgCount === 0 &&
    hasNoReferrerMeta &&
    forbiddenHits.length === 0 &&
    emojiMatches.length === 0 &&
    ctx._groups === 21 &&
    ctx._series === 151 &&
    ctx._eps === 2339 &&
    ctx._badCovers === 0;

  return {
    ...expectedMetrics,
    cssBilibiliBgCount,
    hasNoReferrerMeta,
    forbiddenHits,
    staticUiEmojiCount: emojiMatches.length,
    hydratedGroups: ctx._groups,
    hydratedSeries: ctx._series,
    hydratedEpisodes: ctx._eps,
    hydratedBadCovers: ctx._badCovers,
    auditPass: pass
  };
}

const data = JSON.parse(fs.readFileSync(DATA_PATH, "utf8"));
const { compact, metrics } = inspectDataset(data);

if (AUDIT_ONLY) {
  const existingHtml = fs.readFileSync(INDEX_PATH, "utf8");
  const report = auditHtml(existingHtml, metrics);
  console.log("AUDIT_ONLY_REPORT:", JSON.stringify(report, null, 2));
  if (!report.auditPass) {
    process.exit(1);
  }
  process.exit(0);
}

const CSS = `
:root {
  --bg: #F6F6F9;
  --bg-glow-1: rgba(214, 224, 246, 0.48);
  --bg-glow-2: rgba(240, 226, 246, 0.4);
  --surface: rgba(255, 255, 255, 0.86);
  --surface-strong: rgba(255, 255, 255, 0.96);
  --surface-elevated: #FFFFFF;
  --surface-subtle: rgba(16, 20, 34, 0.048);
  --surface-hover: rgba(16, 20, 34, 0.082);
  --ink: #121318;
  --ink-2: #515564;
  --ink-3: #838899;
  --border: rgba(16, 20, 34, 0.065);
  --border-strong: rgba(16, 20, 34, 0.13);
  --specular: inset 0 1px 0 rgba(255, 255, 255, 0.95);
  --card-shadow: 0 2px 12px rgba(16, 20, 34, 0.05), 0 0 0 0.5px rgba(16, 20, 34, 0.055);
  --card-shadow-hover: 0 12px 28px rgba(16, 20, 34, 0.095), 0 0 0 0.5px rgba(16, 20, 34, 0.085);
  --shadow-xs: 0 1px 2px rgba(16, 20, 34, 0.04);
  --shadow-sm: 0 4px 16px rgba(16, 20, 34, 0.055);
  --shadow-md: 0 14px 34px rgba(16, 20, 34, 0.09);
  --shadow-lg: 0 24px 56px rgba(16, 20, 34, 0.14);
  --accent: #14151B;
  --accent-ink: #FFFFFF;
  --accent-soft: rgba(20, 21, 27, 0.075);
  --tint-blue: #2258BF;
  --tint-blue-bg: rgba(34, 88, 191, 0.1);
  --danger: #E03E52;
  --danger-bg: rgba(224, 62, 82, 0.1);
  --gold: #C48710;
  --gold-bg: rgba(196, 135, 16, 0.12);
  --nav-glass: rgba(246, 246, 249, 0.86);
  --dock-glass: rgba(255, 255, 255, 0.9);
  --cover-bg: #E8E9F1;
  --cover-shimmer: rgba(255, 255, 255, 0.62);
  --splash-bg: #F5F5F9;
  --card-back-a: #FFFFFF;
  --card-back-b: #EEF0F8;
  --radius-xl: 24px;
  --radius-lg: 18px;
  --radius-md: 15px;
  --radius-sm: 10px;
  --ease-spring-snappy: cubic-bezier(0.32, 1.24, 0.56, 1);
  --ease-decelerate: cubic-bezier(0.22, 1, 0.36, 1);
  --ease-utility: cubic-bezier(0.4, 0, 0.2, 1);
}

[data-theme="dark"] {
  --bg: #0A0B0F;
  --bg-glow-1: rgba(54, 74, 126, 0.2);
  --bg-glow-2: rgba(96, 64, 134, 0.15);
  --surface: rgba(22, 24, 32, 0.86);
  --surface-strong: rgba(27, 29, 39, 0.94);
  --surface-elevated: #171922;
  --surface-subtle: rgba(255, 255, 255, 0.068);
  --surface-hover: rgba(255, 255, 255, 0.115);
  --ink: #F3F4F8;
  --ink-2: #A6ACBC;
  --ink-3: #7A8094;
  --border: rgba(255, 255, 255, 0.085);
  --border-strong: rgba(255, 255, 255, 0.16);
  --specular: inset 0 1px 0 rgba(255, 255, 255, 0.08);
  --card-shadow: 0 3px 16px rgba(0, 0, 0, 0.34), 0 0 0 0.5px rgba(255, 255, 255, 0.08);
  --card-shadow-hover: 0 14px 36px rgba(0, 0, 0, 0.52), 0 0 0 0.5px rgba(255, 255, 255, 0.15);
  --shadow-xs: 0 1px 2px rgba(0, 0, 0, 0.3);
  --shadow-sm: 0 6px 20px rgba(0, 0, 0, 0.3);
  --shadow-md: 0 16px 38px rgba(0, 0, 0, 0.44);
  --shadow-lg: 0 26px 64px rgba(0, 0, 0, 0.58);
  --accent: #F4F5F9;
  --accent-ink: #0F1015;
  --accent-soft: rgba(255, 255, 255, 0.11);
  --tint-blue: #7DAAFF;
  --tint-blue-bg: rgba(125, 170, 255, 0.16);
  --danger: #F26375;
  --danger-bg: rgba(242, 99, 117, 0.16);
  --gold: #F2BA42;
  --gold-bg: rgba(242, 186, 66, 0.16);
  --nav-glass: rgba(12, 13, 18, 0.86);
  --dock-glass: rgba(24, 26, 35, 0.92);
  --cover-bg: #181A23;
  --cover-shimmer: rgba(255, 255, 255, 0.065);
  --splash-bg: #0A0B0F;
  --card-back-a: #222531;
  --card-back-b: #161822;
}

* { box-sizing: border-box; margin: 0; padding: 0; -webkit-tap-highlight-color: transparent; }
html { font-size: 16px; scroll-behavior: smooth; overflow-x: clip; max-width: 100%; }
body {
  font-family: -apple-system, BlinkMacSystemFont, "SF Pro Display", "SF Pro Text", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
  color: var(--ink);
  -webkit-font-smoothing: antialiased;
  -moz-osx-font-smoothing: grayscale;
  background-color: var(--bg);
  background-image:
    radial-gradient(72% 38% at 15% 0%, var(--bg-glow-1) 0%, transparent 70%),
    radial-gradient(60% 34% at 86% 2%, var(--bg-glow-2) 0%, transparent 68%);
  min-height: 100vh;
  overflow-x: clip;
  max-width: 100%;
}
a { color: inherit; text-decoration: none; }
button { font-family: inherit; font-size: inherit; color: inherit; background: none; border: none; cursor: pointer; padding: 0; }
input, textarea { font-family: inherit; }
.num { font-variant-numeric: tabular-nums; }

@keyframes shimmer { 0% { background-position: 100% 0; } 100% { background-position: -100% 0; } }
@keyframes viewIn { from { opacity: 0; transform: translate3d(0, 6px, 0); } to { opacity: 1; transform: translate3d(0, 0, 0); } }
@keyframes popIn { from { opacity: 0; transform: translate3d(0, 8px, 0) scale(0.97); } to { opacity: 1; transform: translate3d(0, 0, 0) scale(1); } }
@keyframes sheetUp { from { transform: translate3d(0, 100%, 0); } to { transform: translate3d(0, 0, 0); } }

/* ========== Reconstructed Opaque Safe-Halo Splash ========== */
#splash {
  position: fixed; inset: 0; width: 100%; height: 100dvh; min-height: 100vh; z-index: 9999;
  display: flex; align-items: center; justify-content: center; overflow: hidden;
  background-color: var(--splash-bg);
  overscroll-behavior: none; touch-action: none;
  opacity: 1; visibility: visible;
  transition: none;
}
#splash.hidden {
  opacity: 0; visibility: hidden; pointer-events: none;
  transition: opacity 0.36s var(--ease-decelerate), visibility 0.36s var(--ease-utility);
}
.splash-cloud { position: absolute; inset: 0; pointer-events: none; overflow: hidden; }
.splash-word {
  position: absolute; white-space: nowrap; color: var(--ink); font-weight: 550; letter-spacing: -0.012em;
  line-height: 1.25; user-select: none; will-change: transform, opacity;
  animation: wordFloat var(--dur, 4.6s) var(--ease-utility) var(--delay, 0s) infinite alternate;
}
.splash-word.depth-back { opacity: 0.24; }
@keyframes wordFloat {
  0% { transform: translate3d(0, 3px, 0); }
  100% { transform: translate3d(0, -3px, 0); }
}
.splash-orb-wrap {
  position: relative; width: 224px; height: 224px; display: flex; align-items: center; justify-content: center;
  animation: popIn 0.52s var(--ease-decelerate) both;
}
@media (min-width: 720px) { .splash-orb-wrap { width: 256px; height: 256px; } }
.splash-halo {
  position: absolute; left: 50%; top: 50%; transform: translate(-50%, -50%);
  width: 248px; height: 248px; border-radius: 50%;
  background: radial-gradient(circle, var(--splash-bg) 56%, transparent 100%);
  pointer-events: none;
}
@media (min-width: 720px) { .splash-halo { width: 292px; height: 292px; } }
.orb-ring {
  position: absolute; width: 168px; height: 168px; border-radius: 50%;
  border: 1px solid var(--border-strong); opacity: 0.52; pointer-events: none;
  animation: ringRotate 18s linear infinite;
}
.orb-ring::after {
  content: ""; position: absolute; top: -2.5px; left: 50%; width: 5px; height: 5px;
  border-radius: 50%; background: var(--ink); opacity: 0.36; transform: translateX(-50%);
}
@keyframes ringRotate { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
.orb-core {
  position: relative; z-index: 2; width: 134px; height: 134px; border-radius: 50%;
  background: var(--surface-elevated);
  border: 1px solid var(--border-strong);
  box-shadow: var(--shadow-lg), var(--specular);
  display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 3px;
}
.orb-brand-top { font-size: 13px; font-weight: 700; letter-spacing: 0.28em; text-indent: 0.28em; color: var(--ink); }
.orb-brand-bot { font-size: 10px; font-weight: 500; letter-spacing: 0.36em; text-indent: 0.36em; color: var(--ink-3); }
.splash-skip {
  position: absolute; left: 50%; transform: translateX(-50%);
  bottom: max(48px, calc(32px + env(safe-area-inset-bottom))); z-index: 5;
  padding: 8px 20px; border-radius: 999px; font-size: 12.5px; font-weight: 550; color: var(--ink-2);
  background: var(--surface-elevated); border: 1px solid var(--border-strong); box-shadow: var(--shadow-sm), var(--specular);
  transition: transform 0.18s var(--ease-spring-snappy), opacity 0.18s var(--ease-utility);
}
.splash-skip:active { transform: translateX(-50%) scale(0.95); }
@media (prefers-reduced-motion: reduce) {
  #splash, .splash-word, .splash-orb-wrap, .orb-ring, .draw-slot, .wf-cover, .spotlight-cover img, .flip-inner {
    animation: none !important; transition: none !important;
  }
}

/* ========== Desktop Floating Top Nav (Liquid Glass) ========== */
.global-nav {
  display: none; position: sticky; top: 0; z-index: 60; padding: 12px 24px 8px;
  background: linear-gradient(to bottom, var(--nav-glass) 74%, transparent 100%);
  backdrop-filter: blur(18px); -webkit-backdrop-filter: blur(18px);
}
@media (min-width: 900px) { .global-nav { display: block; } }
.global-nav-inner { max-width: 1320px; margin: 0 auto; display: grid; grid-template-columns: 1fr auto 1fr; align-items: center; }
.desk-nav {
  grid-column: 2; justify-self: center; display: inline-flex; align-items: center; gap: 4px; padding: 4px;
  background: var(--surface); border: 1px solid var(--border); border-radius: 999px;
  box-shadow: var(--shadow-sm), var(--specular); backdrop-filter: blur(26px) saturate(185%); -webkit-backdrop-filter: blur(26px) saturate(185%);
}
.desk-nav-btn {
  display: inline-flex; align-items: center; gap: 6px; height: 34px; padding: 0 18px; border-radius: 999px;
  font-size: 13px; font-weight: 500; color: var(--ink-2);
  transition: transform 0.18s var(--ease-spring-snappy), opacity 0.18s var(--ease-utility);
}
.desk-nav-btn svg { width: 15px; height: 15px; stroke-width: 1.85; }
.desk-nav-btn:hover { color: var(--ink); }
.desk-nav-btn.active { background: var(--accent); color: var(--accent-ink); font-weight: 600; box-shadow: 0 4px 12px rgba(0, 0, 0, 0.14); }
.nav-right { grid-column: 3; justify-self: end; display: flex; align-items: center; gap: 8px; }
.theme-btn {
  width: 38px; height: 38px; border-radius: 999px; display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0;
  background: var(--surface-elevated); border: 1px solid var(--border); color: var(--ink-2);
  box-shadow: var(--shadow-xs), var(--specular);
  transition: transform 0.2s var(--ease-spring-snappy);
}
.theme-btn:hover { color: var(--ink); border-color: var(--border-strong); transform: translate3d(0, -1px, 0); }
.theme-btn:active { transform: scale(0.94); }
.theme-btn svg { width: 16px; height: 16px; stroke-width: 1.8; }

.app-shell {
  max-width: 1320px; margin: 0 auto; min-height: 100vh;
  padding: 0 0 calc(92px + env(safe-area-inset-bottom));
}
@media (min-width: 900px) { .app-shell { min-height: calc(100vh - 64px); padding-bottom: 64px; } }
.view-wrap { animation: viewIn 0.2s var(--ease-decelerate); }

/* ========== 2-Row Compact Top Bar ========== */
.top-toolbar {
  padding: max(10px, env(safe-area-inset-top)) 10px 8px;
  display: flex; flex-direction: column; gap: 8px;
}
@media (min-width: 640px) { .top-toolbar { padding: 12px 16px 8px; } }
@media (min-width: 900px) { .top-toolbar { padding: 8px 24px 10px; gap: 10px; } }

.tb-row-1 { display: flex; align-items: center; gap: 7px; width: 100%; min-width: 0; }
.search-box {
  flex: 1 1 auto; min-width: 0; display: flex; align-items: center; gap: 7px; height: 38px;
  background: var(--surface-elevated); border: 1px solid var(--border); box-shadow: var(--shadow-xs), var(--specular);
  border-radius: 999px; padding: 0 12px;
}
@media (min-width: 900px) { .search-box { height: 40px; padding: 0 14px; } }
.search-box:focus-within { border-color: var(--border-strong); box-shadow: 0 0 0 3px var(--accent-soft); }
.search-icon { width: 14.5px; height: 14.5px; color: var(--ink-3); flex-shrink: 0; }
.search-box input { flex: 1; border: none; outline: none; background: transparent; font-size: 16px; color: var(--ink); min-width: 0; }
@media (min-width: 900px) { .search-box input { font-size: 13.5px; } }
.search-box input::-webkit-search-cancel-button { -webkit-appearance: none; appearance: none; display: none; }
.search-box input::placeholder { color: var(--ink-3); font-size: 13px; }
.search-clear { color: var(--ink-2); font-size: 11px; padding: 3px 8px; border-radius: 999px; background: var(--surface-subtle); flex-shrink: 0; }
.search-kbd { display: none; font-size: 10.5px; color: var(--ink-3); padding: 2px 6px; border-radius: 6px; border: 1px solid var(--border); background: var(--surface-subtle); }
@media (min-width: 900px) { .search-kbd { display: inline-flex; } }

.picker-trigger {
  display: inline-flex; align-items: center; gap: 5px; height: 38px; padding: 0 12px;
  border-radius: 999px; font-size: 12.5px; font-weight: 600; flex-shrink: 0; max-width: 42vw;
  background: var(--surface-elevated); border: 1px solid var(--border); color: var(--ink);
  box-shadow: var(--shadow-xs), var(--specular);
  transition: transform 0.16s var(--ease-spring-snappy);
}
@media (min-width: 900px) { .picker-trigger { height: 40px; padding: 0 15px; max-width: 240px; } }
.picker-trigger span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.picker-trigger svg { width: 13px; height: 13px; flex-shrink: 0; opacity: 0.72; }
.picker-trigger.has-sel { background: var(--accent); color: var(--accent-ink); border-color: var(--accent); }
.picker-trigger:active { transform: scale(0.96); }

.mobile-theme-btn { display: inline-flex; }
@media (min-width: 900px) { .mobile-theme-btn { display: none; } }

.tb-row-2 { display: flex; align-items: center; justify-content: space-between; gap: 6px; width: 100%; min-width: 0; flex-wrap: nowrap; }
.tb-row-2-right { display: flex; align-items: center; gap: 5px; flex-shrink: 0; min-width: 0; }

.seg-group {
  display: inline-flex; height: 30px; align-items: center; gap: 2px;
  background: var(--surface-subtle); border: 1px solid var(--border); border-radius: 999px; padding: 2px; flex-shrink: 0;
}
.seg-btn {
  height: 24px; padding: 0 8px; border-radius: 999px; font-size: 11.5px; font-weight: 500;
  color: var(--ink-2); white-space: nowrap;
  transition: transform 0.16s var(--ease-utility), opacity 0.16s var(--ease-utility);
}
@media (min-width: 400px) { .seg-btn { padding: 0 10px; font-size: 12px; } }
@media (min-width: 900px) { .seg-group { height: 34px; padding: 2.5px; } .seg-btn { height: 27px; padding: 0 13px; font-size: 12.5px; } }
.seg-btn:hover { color: var(--ink); }
.seg-btn.active { background: var(--surface-elevated); color: var(--ink); font-weight: 600; box-shadow: var(--shadow-xs); }

.chip-toggle {
  height: 30px; padding: 0 8px; border-radius: 999px; font-size: 11.5px; font-weight: 500;
  display: inline-flex; align-items: center; gap: 4px; flex-shrink: 0;
  background: var(--surface-elevated); border: 1px solid var(--border); color: var(--ink-2);
  box-shadow: var(--shadow-xs); white-space: nowrap;
  transition: transform 0.16s var(--ease-spring-snappy);
}
@media (min-width: 400px) { .chip-toggle { padding: 0 10px; font-size: 12px; gap: 5px; } }
@media (min-width: 900px) { .chip-toggle { height: 34px; padding: 0 13px; font-size: 12.5px; } }
.chip-toggle.active { background: var(--accent); color: var(--accent-ink); border-color: var(--accent); }
.chip-toggle:active { transform: scale(0.96); }
.chip-dot { width: 5.5px; height: 5.5px; border-radius: 50%; background: currentColor; opacity: 0.72; }

.feedback-icon-btn {
  width: 30px; height: 30px; border-radius: 999px; flex-shrink: 0;
  display: inline-flex; align-items: center; justify-content: center;
  background: var(--surface-elevated); border: 1px solid var(--border); color: var(--ink-2);
  box-shadow: var(--shadow-xs);
  transition: transform 0.16s var(--ease-spring-snappy);
}
@media (min-width: 900px) { .feedback-icon-btn { width: 32px; height: 32px; } }
.feedback-icon-btn:hover { color: var(--ink); border-color: var(--border-strong); }
.feedback-icon-btn:active { transform: scale(0.93); }
.feedback-icon-btn svg { width: 14px; height: 14px; stroke-width: 1.85; }

/* ========== One-Line Homepage Announcement Capsule (<= 36px) ========== */
.home-sub-strip { padding: 0 10px 8px; display: flex; flex-direction: column; gap: 8px; }
@media (min-width: 640px) { .home-sub-strip { padding: 0 16px 8px; } }
@media (min-width: 900px) { .home-sub-strip { padding: 0 24px 10px; } }

.home-announcement {
  height: 34px; max-height: 36px; border-radius: 999px;
  padding: 0 6px 0 12px; display: flex; align-items: center; gap: 6px; white-space: nowrap;
  background: var(--surface-elevated); border: 1px solid var(--border); box-shadow: var(--shadow-xs);
}
.ha-text {
  flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis;
  font-size: 12px; color: var(--ink-2); line-height: 1;
}
.ha-action {
  flex-shrink: 0; height: 24px; padding: 0 8px; border-radius: 999px;
  font-size: 11.5px; font-weight: 600; color: var(--tint-blue); background: var(--tint-blue-bg);
  display: inline-flex; align-items: center;
  transition: transform 0.16s var(--ease-spring-snappy);
}
.ha-action:active { transform: scale(0.95); }
.ha-dismiss {
  flex-shrink: 0; width: 24px; height: 24px; border-radius: 50%;
  display: inline-flex; align-items: center; justify-content: center;
  font-size: 14px; line-height: 1; color: var(--ink-3);
}
.ha-dismiss:hover { color: var(--ink); background: var(--surface-subtle); }

/* Active Group Sub-bar */
.active-group-bar {
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  padding: 2px 2px 0;
}
.ag-left { display: flex; align-items: center; gap: 8px; min-width: 0; }
.back-chip {
  display: inline-flex; align-items: center; gap: 4px; height: 28px; padding: 0 10px; border-radius: 999px;
  font-size: 11.5px; font-weight: 550; color: var(--ink-2); background: var(--surface-elevated);
  border: 1px solid var(--border); box-shadow: var(--shadow-xs); flex-shrink: 0;
}
.back-chip svg { width: 12.5px; height: 12.5px; stroke-width: 2.2; }
.ag-name { font-size: 15px; font-weight: 650; letter-spacing: -0.02em; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

.page-body { padding: 4px 10px 20px; }
@media (min-width: 640px) { .page-body { padding: 6px 16px 24px; } }
@media (min-width: 900px) { .page-body { padding: 4px 24px 36px; } }
.page-body.sub-page { padding-top: max(12px, env(safe-area-inset-top)); }
@media (min-width: 900px) { .page-body.sub-page { padding-top: 10px; } }
.page-head { display: flex; align-items: baseline; justify-content: space-between; margin: 2px 4px 14px; }
.page-title { font-size: 22px; font-weight: 650; letter-spacing: -0.03em; }
@media (min-width: 900px) { .page-title { font-size: 25px; } }
.page-sub { font-size: 12.5px; color: var(--ink-3); }

/* ========== Compact Solid Spotlight Banner ========== */
.spotlight {
  position: relative; border-radius: 16px; overflow: hidden; margin-bottom: 12px;
  background: var(--surface-elevated); box-shadow: var(--card-shadow);
}
@media (min-width: 900px) { .spotlight { border-radius: 20px; margin-bottom: 18px; } }
.spotlight-inner {
  position: relative; z-index: 1; padding: 10px;
  display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; align-items: center;
}
@media (min-width: 780px) {
  .spotlight-inner { grid-template-columns: minmax(0, 1.05fr) minmax(0, 1fr); gap: 20px; padding: 14px 18px 14px 14px; }
}
.spotlight-cover {
  position: relative; display: block; width: 100%; aspect-ratio: 16 / 9; border-radius: 12px; overflow: hidden;
  background: linear-gradient(110deg, var(--cover-bg) 30%, var(--cover-shimmer) 50%, var(--cover-bg) 70%);
  background-size: 200% 100%; animation: shimmer 1.8s linear infinite;
  box-shadow: var(--shadow-xs);
}
.spotlight-cover::after { content: ""; position: absolute; inset: 0; background: linear-gradient(to top, rgba(0, 0, 0, 0.34), transparent 44%); pointer-events: none; }
.spotlight-cover img { width: 100%; height: 100%; object-fit: cover; display: block; transition: transform 0.42s var(--ease-decelerate); }
.spotlight-cover:hover img { transform: scale(1.03); }
.spotlight-info { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.spotlight-kicker { display: flex; align-items: center; gap: 6px; min-width: 0; white-space: nowrap; }
.spotlight-group-pill { padding: 2px 8px; border-radius: 999px; font-size: 10.5px; font-weight: 650; background: var(--accent); color: var(--accent-ink); flex-shrink: 0; }
.spotlight-series { font-size: 12px; font-weight: 600; color: var(--ink-2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.spotlight-title {
  font-size: 15px; font-weight: 650; letter-spacing: -0.018em; line-height: 1.36; color: var(--ink);
  display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden;
}
@media (min-width: 900px) { .spotlight-title { font-size: 18.5px; } }
.spotlight-meta {
  font-size: 11.5px; color: var(--ink-2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.spotlight-actions { display: flex; align-items: center; gap: 6px; flex-wrap: nowrap; padding-top: 2px; min-width: 0; }
.spotlight-watch {
  flex: 1 1 auto; min-width: 0; display: inline-flex; align-items: center; justify-content: center; gap: 5px;
  height: 34px; padding: 0 12px; border-radius: 999px; white-space: nowrap;
  font-size: 12.5px; font-weight: 600; background: var(--accent); color: var(--accent-ink);
  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.12);
  transition: transform 0.16s var(--ease-spring-snappy);
}
.spotlight-watch:active { transform: scale(0.97); }
.spotlight-watch svg { width: 11px; height: 11px; flex-shrink: 0; }
.spotlight-rate {
  flex-shrink: 0; white-space: nowrap; display: inline-flex; align-items: center; justify-content: center; gap: 4px;
  height: 34px; padding: 0 10px; border-radius: 999px; font-size: 12px; font-weight: 550;
  background: var(--surface-subtle); color: var(--ink-2); border: 1px solid var(--border);
  transition: transform 0.16s var(--ease-spring-snappy);
}
.spotlight-rate svg { width: 13px; height: 13px; stroke-width: 1.85; }
.spotlight-rate.active { color: var(--gold); border-color: rgba(196, 135, 16, 0.34); background: var(--gold-bg); font-weight: 650; }
.spotlight-rate.active svg { fill: currentColor; }

/* ========== Balanced Multi-Column Waterfall ========== */
.waterfall { display: flex; align-items: flex-start; gap: 10px; width: 100%; }
@media (min-width: 640px) { .waterfall { gap: 14px; } }
@media (min-width: 1000px) { .waterfall { gap: 16px; } }
.wf-col { flex: 1 1 0; min-width: 0; display: flex; flex-direction: column; gap: 10px; }
@media (min-width: 640px) { .wf-col { gap: 14px; } }
@media (min-width: 1000px) { .wf-col { gap: 16px; } }

.wf-card {
  background: var(--surface-elevated); border-radius: 14px; overflow: hidden;
  box-shadow: var(--card-shadow); display: flex; flex-direction: column; min-width: 0;
  transition: transform 0.24s var(--ease-decelerate);
}
@media (min-width: 640px) { .wf-card { border-radius: 16px; } }
.wf-card:hover { transform: translate3d(0, -2.5px, 0); box-shadow: var(--card-shadow-hover); }

.wf-cover-link {
  position: relative; display: block; width: 100%; overflow: hidden;
  background: linear-gradient(110deg, var(--cover-bg) 30%, var(--cover-shimmer) 50%, var(--cover-bg) 70%);
  background-size: 200% 100%; animation: shimmer 1.8s linear infinite;
}
.wf-cover-link.ar-wide { aspect-ratio: 16 / 9; }
.wf-cover-link.ar-editorial { aspect-ratio: 16 / 11; }
.wf-cover-link.ar-tall { aspect-ratio: 4 / 3; }
.wf-cover-link::after {
  content: ""; position: absolute; inset: 0; pointer-events: none;
  background: linear-gradient(to top, rgba(0, 0, 0, 0.34) 0%, rgba(0, 0, 0, 0) 44%);
}
.wf-cover { width: 100%; height: 100%; object-fit: cover; display: block; transition: transform 0.42s var(--ease-decelerate); }
.wf-card:hover .wf-cover { transform: scale(1.04); }

.v-play-hover {
  position: absolute; left: 50%; top: 50%; z-index: 3; width: 42px; height: 42px; border-radius: 50%;
  display: flex; align-items: center; justify-content: center;
  background: rgba(255, 255, 255, 0.9); color: #111216;
  backdrop-filter: blur(12px); -webkit-backdrop-filter: blur(12px);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.24);
  transform: translate3d(-50%, -50%, 0) scale(0.84); opacity: 0;
  transition: opacity 0.2s var(--ease-utility), transform 0.24s var(--ease-spring-snappy); pointer-events: none;
}
.v-play-hover svg { width: 14px; height: 14px; margin-left: 2px; }
.wf-card:hover .v-play-hover { opacity: 1; transform: translate3d(-50%, -50%, 0) scale(1); }

.v-ep-badge {
  position: absolute; left: 7px; top: 7px; z-index: 2; padding: 2.5px 6.5px; border-radius: 6px;
  max-width: calc(100% - 16px); overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  font-size: 10px; font-weight: 650; letter-spacing: 0.02em;
  background: rgba(15, 16, 20, 0.64); color: #FFFFFF; backdrop-filter: blur(10px); -webkit-backdrop-filter: blur(10px);
}
.v-dur-pill {
  position: absolute; right: 7px; bottom: 7px; z-index: 2; padding: 2px 6px; border-radius: 5.5px;
  font-size: 10px; font-weight: 600; color: rgba(255, 255, 255, 0.96);
  background: rgba(15, 16, 20, 0.62); backdrop-filter: blur(8px); -webkit-backdrop-filter: blur(8px);
}
.v-ep-bottom {
  position: absolute; left: 7px; bottom: 7px; z-index: 2; padding: 2px 6px; border-radius: 5.5px;
  font-size: 10px; font-weight: 600; color: rgba(255, 255, 255, 0.96);
  background: rgba(15, 16, 20, 0.62); backdrop-filter: blur(8px); -webkit-backdrop-filter: blur(8px);
}

.wf-body { padding: 8px 9px 9px; display: flex; flex-direction: column; gap: 5px; min-width: 0; }
@media (min-width: 640px) { .wf-body { padding: 11px 12px 11px; gap: 6px; } }

.wf-kicker {
  display: inline-flex; align-items: center; gap: 4px; max-width: 100%;
  font-size: 10.5px; font-weight: 600; color: var(--ink-3); text-align: left;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.wf-kicker:hover { color: var(--ink); }
.wf-title {
  font-size: 12.8px; font-weight: 560; letter-spacing: -0.012em; color: var(--ink); line-height: 1.4;
  display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden;
}
.wf-card.is-tall-title .wf-title { -webkit-line-clamp: 3; }
@media (min-width: 640px) { .wf-title { font-size: 13.5px; line-height: 1.44; } }

.wf-meta-row { display: flex; align-items: center; gap: 4px; min-width: 0; font-size: 10.5px; color: var(--ink-3); }
@media (min-width: 640px) { .wf-meta-row { font-size: 11.5px; gap: 5px; } }
.wf-up { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; }
.wf-views { flex-shrink: 0; }
.src-badge {
  flex-shrink: 0; display: inline-flex; align-items: center; gap: 2px; height: 16px; padding: 0 5px;
  border-radius: 5px; font-size: 9.5px; font-weight: 650; background: var(--surface-subtle); color: var(--ink-2);
}
.src-badge svg { width: 9px; height: 9px; stroke-width: 2.8; }
.src-badge.official { background: var(--tint-blue-bg); color: var(--tint-blue); }

.wf-footer {
  display: flex; align-items: center; justify-content: space-between; gap: 4px;
  padding-top: 6px; margin-top: 1px; border-top: 1px solid var(--border);
}
.wf-watch-mini {
  display: inline-flex; align-items: center; gap: 3.5px; height: 26px; padding: 0 9px; border-radius: 999px;
  font-size: 11px; font-weight: 600; background: var(--surface-subtle); color: var(--ink);
  flex-shrink: 0; transition: transform 0.16s var(--ease-spring-snappy);
}
.wf-watch-mini svg { width: 9px; height: 9px; }
.wf-watch-mini:hover { background: var(--accent); color: var(--accent-ink); }
@media (min-width: 640px) { .wf-watch-mini { height: 29px; padding: 0 11px; font-size: 11.5px; } }

.wf-footer-right { display: flex; align-items: center; gap: 4px; }
.wf-rate-btn {
  display: inline-flex; align-items: center; gap: 3px; height: 26px; padding: 0 7.5px; border-radius: 999px;
  font-size: 11px; font-weight: 550; background: var(--surface-subtle); color: var(--ink-2);
  white-space: nowrap; transition: transform 0.16s var(--ease-spring-snappy);
}
.wf-rate-btn svg { width: 11.5px; height: 11.5px; stroke-width: 1.9; }
.wf-rate-btn:hover, .wf-rate-btn.active { color: var(--gold); background: var(--gold-bg); font-weight: 650; }
.wf-rate-btn.active svg { fill: currentColor; }
@media (min-width: 640px) { .wf-rate-btn { height: 29px; padding: 0 10px; font-size: 11.5px; } }

.wf-fav-btn {
  display: inline-flex; align-items: center; justify-content: center; width: 26px; height: 26px; border-radius: 50%;
  background: var(--surface-subtle); color: var(--ink-2); flex-shrink: 0;
  transition: transform 0.18s var(--ease-spring-snappy);
}
.wf-fav-btn svg { width: 12.5px; height: 12.5px; stroke-width: 1.9; }
.wf-fav-btn.active { color: var(--danger); background: var(--danger-bg); }
.wf-fav-btn.active svg { fill: currentColor; }
.wf-fav-btn:active { transform: scale(0.9); }
@media (min-width: 640px) { .wf-fav-btn { width: 29px; height: 29px; } }

/* ========== Series Directory Mode ========== */
.group-section { margin-bottom: 24px; }
.group-header { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; margin: 0 4px 10px; }
.group-title { font-size: 16.5px; font-weight: 650; letter-spacing: -0.022em; }
.group-meta { font-size: 11.5px; color: var(--ink-3); }
.series-list { display: grid; grid-template-columns: minmax(0, 1fr); gap: 9px; }
@media (min-width: 780px) { .series-list { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; } }
.series-card {
  min-width: 0; background: var(--surface-elevated); border-radius: 16px;
  box-shadow: var(--card-shadow); overflow: hidden;
  transition: transform 0.2s var(--ease-decelerate);
}
.series-card.open { grid-column: 1 / -1; box-shadow: var(--shadow-md); }
.series-head { width: 100%; display: flex; align-items: center; gap: 11px; padding: 9px 12px 9px 9px; text-align: left; cursor: pointer; }
.series-poster {
  width: 82px; height: 48px; border-radius: 10px; overflow: hidden; flex-shrink: 0;
  background: linear-gradient(110deg, var(--cover-bg) 30%, var(--cover-shimmer) 50%, var(--cover-bg) 70%);
  background-size: 200% 100%; animation: shimmer 1.8s linear infinite;
}
@media (min-width: 780px) { .series-poster { width: 110px; height: 62px; border-radius: 11px; } }
.series-poster img { width: 100%; height: 100%; object-fit: cover; display: block; }
.series-head-mid { min-width: 0; flex: 1; }
.series-name-row { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; }
.series-name { font-size: 14px; font-weight: 600; color: var(--ink); line-height: 1.3; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.tag { display: inline-flex; align-items: center; padding: 1.5px 7px; border-radius: 999px; font-size: 10px; font-weight: 550; background: var(--surface-subtle); color: var(--ink-2); }
.tag-shared { background: var(--tint-blue-bg); color: var(--tint-blue); }
.series-sub { font-size: 11.5px; color: var(--ink-3); margin-top: 3px; }
.series-chevron {
  width: 28px; height: 28px; border-radius: 50%; display: inline-flex; align-items: center; justify-content: center;
  background: var(--surface-subtle); color: var(--ink-2); flex-shrink: 0;
  transition: transform 0.24s var(--ease-decelerate);
}
.series-chevron svg { width: 13px; height: 13px; stroke-width: 2.1; }
.series-card.open .series-chevron { transform: rotate(180deg); background: var(--accent); color: var(--accent-ink); }
.series-body { padding: 12px 10px 14px; border-top: 1px solid var(--border); background: var(--bg); }
@media (min-width: 780px) { .series-body { padding: 14px 16px 18px; } }

/* ========== Bottom Sheets: 21-Group / Series & Feedback (Liquid Glass) ========== */
.drawer-mask, .feedback-mask {
  position: fixed; inset: 0; z-index: 130; background: rgba(10, 12, 18, 0.44);
  display: flex; align-items: flex-end; justify-content: center;
}
.feedback-mask { z-index: 135; }
@media (min-width: 720px) {
  .drawer-mask, .feedback-mask { align-items: center; padding: 24px; }
}
.drawer-mask.hidden, .feedback-mask.hidden { display: none; }

.drawer-panel {
  width: 100%; max-width: 720px; max-height: 82dvh; display: flex; flex-direction: column;
  background: var(--surface-strong); backdrop-filter: blur(24px) saturate(180%); -webkit-backdrop-filter: blur(24px) saturate(180%);
  border-radius: 22px 22px 0 0; border: 1px solid var(--border-strong); border-bottom: none;
  box-shadow: var(--shadow-lg), var(--specular); overflow: hidden;
  animation: sheetUp 0.28s var(--ease-decelerate);
  will-change: transform;
}
@media (min-width: 720px) {
  .drawer-panel { border-radius: 22px; border-bottom: 1px solid var(--border-strong); max-height: 80vh; animation: popIn 0.22s var(--ease-decelerate); }
}
.drawer-handle { width: 38px; height: 4px; border-radius: 2px; background: var(--border-strong); margin: 10px auto 2px; flex-shrink: 0; cursor: grab; touch-action: none; }
@media (min-width: 720px) { .drawer-handle { display: none; } }
.drawer-head {
  display: flex; align-items: center; justify-content: space-between;
  padding: 8px 16px 9px; border-bottom: 1px solid var(--border); flex-shrink: 0; touch-action: none;
}
.drawer-title { font-size: 15.5px; font-weight: 650; }
.drawer-close {
  width: 30px; height: 30px; border-radius: 50%; display: inline-flex; align-items: center; justify-content: center;
  background: var(--surface-subtle); color: var(--ink-2);
}
.drawer-close svg { width: 14px; height: 14px; }
.drawer-scroll { overflow-y: auto; padding: 10px 12px calc(14px + env(safe-area-inset-bottom)); -webkit-overflow-scrolling: touch; overscroll-behavior: contain; }
.drawer-all-btn {
  width: 100%; height: 34px; border-radius: 10px; margin-bottom: 8px;
  font-size: 12.5px; font-weight: 600; display: flex; align-items: center; justify-content: center; gap: 6px;
  background: var(--surface-subtle); color: var(--ink); border: 1px solid var(--border);
}
.drawer-all-btn.active { background: var(--accent); color: var(--accent-ink); border-color: var(--accent); }
.drawer-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 6px; }
.drawer-tile {
  text-align: left; border-radius: 10px; overflow: hidden; background: var(--surface-subtle);
  border: 1.5px solid transparent; display: flex; flex-direction: row; align-items: center;
  gap: 6px; padding: 4px 6px; height: 46px; min-width: 0;
  transition: transform 0.16s var(--ease-spring-snappy);
}
.drawer-tile.active { border-color: var(--accent); background: var(--accent-soft); }
.drawer-tile:active { transform: scale(0.97); }
.drawer-tile-img { width: 34px; height: 34px; border-radius: 7px; background: var(--cover-bg); overflow: hidden; flex-shrink: 0; }
.drawer-tile-img img { width: 100%; height: 100%; object-fit: cover; display: block; }
.drawer-tile-info { min-width: 0; flex: 1; }
.drawer-tile-name { font-size: 11px; font-weight: 650; color: var(--ink); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.drawer-tile-sub { font-size: 9.5px; color: var(--ink-3); margin-top: 1px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
@media (min-width: 600px) {
  .drawer-scroll { padding: 12px 16px 18px; }
  .drawer-all-btn { height: 40px; margin-bottom: 10px; font-size: 13px; border-radius: 12px; }
  .drawer-grid { grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; }
  .drawer-tile { flex-direction: column; align-items: stretch; height: auto; padding: 0; gap: 0; border-radius: 12px; }
  .drawer-tile-img { width: 100%; height: auto; aspect-ratio: 16 / 10; border-radius: 0; }
  .drawer-tile-info { padding: 7px 8px 8px; }
  .drawer-tile-name { font-size: 12px; }
  .drawer-tile-sub { font-size: 10.5px; }
}

.series-chip-grid { display: flex; flex-wrap: wrap; gap: 7px; }
.series-chip-item {
  padding: 8px 12px; border-radius: 11px; font-size: 12.5px; font-weight: 550;
  background: var(--surface-subtle); color: var(--ink); border: 1px solid var(--border);
}
.series-chip-item.active { background: var(--accent); color: var(--accent-ink); border-color: var(--accent); }

/* Half-Screen Feedback Sheet */
.feedback-sheet {
  width: 100%; max-width: 460px; max-height: 62dvh; display: flex; flex-direction: column;
  background: var(--surface-strong); backdrop-filter: blur(24px) saturate(180%); -webkit-backdrop-filter: blur(24px) saturate(180%);
  border-radius: 22px 22px 0 0; border: 1px solid var(--border-strong); border-bottom: none;
  box-shadow: var(--shadow-lg), var(--specular); overflow: hidden;
  animation: sheetUp 0.28s var(--ease-decelerate);
  will-change: transform;
}
@media (min-width: 720px) {
  .feedback-sheet { border-radius: 22px; border-bottom: 1px solid var(--border-strong); max-height: 80vh; animation: popIn 0.22s var(--ease-decelerate); }
}
.feedback-scroll { overflow-y: auto; padding: 12px 16px calc(18px + env(safe-area-inset-bottom)); -webkit-overflow-scrolling: touch; overscroll-behavior: contain; display: flex; flex-direction: column; gap: 10px; }
.feedback-tags { display: flex; flex-wrap: wrap; gap: 6px; }
.feedback-tag {
  height: 30px; padding: 0 12px; border-radius: 999px; font-size: 12px; font-weight: 550;
  background: var(--surface-subtle); color: var(--ink-2); border: 1px solid var(--border);
  transition: transform 0.16s var(--ease-spring-snappy);
}
.feedback-tag.active { background: var(--accent); color: var(--accent-ink); border-color: var(--accent); }
.feedback-tag:active { transform: scale(0.95); }
.feedback-textarea {
  width: 100%; min-height: 96px; resize: vertical; padding: 11px 13px; border-radius: 13px;
  border: 1px solid var(--border-strong); background: var(--surface-elevated);
  font-size: 16px; line-height: 1.45; color: var(--ink); outline: none;
}
.feedback-textarea:focus, .feedback-input:focus { border-color: var(--ink); }
.feedback-input {
  width: 100%; height: 42px; padding: 0 13px; border-radius: 12px;
  border: 1px solid var(--border-strong); background: var(--surface-elevated);
  font-size: 16px; color: var(--ink); outline: none;
}
.feedback-actions { display: flex; gap: 8px; margin-top: 2px; }
.feedback-actions .btn { flex: 1; height: 42px; font-size: 14px; }

/* ========== Buttons & Icons ========== */
.btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 5px;
  height: 36px; padding: 0 14px; border-radius: 11px; font-size: 12.5px; font-weight: 550;
  border: 1px solid var(--border); background: var(--surface-subtle); color: var(--ink);
  transition: transform 0.16s var(--ease-spring-snappy), opacity 0.16s var(--ease-utility);
}
.btn:hover { background: var(--surface-hover); border-color: var(--border-strong); }
.btn:active { transform: scale(0.96); }
.btn:disabled { opacity: 0.55; cursor: not-allowed; }
.btn svg { width: 13.5px; height: 13.5px; }
.btn-primary { background: var(--accent); color: var(--accent-ink); border-color: var(--accent); }
.btn-ghost { background: var(--surface-elevated); box-shadow: var(--shadow-xs), var(--specular); }
.btn-rate {
  display: inline-flex; align-items: center; justify-content: center; gap: 4px;
  height: 32px; padding: 0 11px; border-radius: 999px; font-size: 12px; font-weight: 550;
  background: var(--surface-elevated); color: var(--ink-2); border: 1px solid var(--border);
}
.btn-rate svg { width: 13px; height: 13px; stroke-width: 1.85; }
.btn-rate.active { color: var(--gold); border-color: rgba(196, 135, 16, 0.34); background: var(--gold-bg); font-weight: 650; }
.btn-rate.active svg { fill: currentColor; }
.icon-btn {
  display: inline-flex; align-items: center; justify-content: center;
  width: 32px; height: 32px; border-radius: 999px; flex-shrink: 0;
  border: 1px solid var(--border); background: var(--surface-elevated); color: var(--ink-2);
  box-shadow: var(--shadow-xs);
  transition: transform 0.18s var(--ease-spring-snappy);
}
.icon-btn:active { transform: scale(0.92); }
.icon-btn svg { width: 14.5px; height: 14.5px; stroke-width: 1.8; }
.icon-btn.fav.active { color: var(--danger); border-color: rgba(224, 62, 82, 0.28); background: var(--danger-bg); }
.icon-btn.fav.active svg { fill: currentColor; }
.icon-btn.rate.active { color: var(--gold); border-color: rgba(196, 135, 16, 0.3); background: var(--gold-bg); width: auto; padding: 0 9px; gap: 3px; font-size: 11.5px; font-weight: 650; }
.icon-btn.play { background: var(--accent); color: var(--accent-ink); border-color: var(--accent); }
.icon-btn.dislike:hover { color: var(--danger); border-color: rgba(224, 62, 82, 0.28); background: var(--danger-bg); }
.load-more-row { display: flex; justify-content: center; gap: 8px; padding: 18px 0 6px; }

/* ========== Studio 3D Card Draw Table + Thumb-Zone Controls ========== */
.random-stage { max-width: 980px; margin: 0 auto; }
.random-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin: 2px 2px 14px; }
.random-controls { display: flex; align-items: center; gap: 8px; width: 100%; margin-top: 12px; }
.random-controls .btn { flex: 1 1 0; height: 42px; border-radius: 999px; font-size: 13.5px; }
@media (min-width: 600px) {
  .random-controls { justify-content: center; margin-top: 18px; }
  .random-controls .btn { flex: 0 0 auto; min-width: 148px; height: 40px; }
}

.card-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; align-items: stretch; }
@media (min-width: 900px) { .card-grid { grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 18px; } }
.deck-dots { display: none; }
@media (max-width: 579px) {
  .card-grid {
    display: flex; overflow-x: auto; scroll-snap-type: x mandatory; gap: 12px; align-items: stretch;
    margin: 0 -10px; padding: 4px 24px 12px; scrollbar-width: none; -webkit-overflow-scrolling: touch;
  }
  .card-grid::-webkit-scrollbar { display: none; }
  .draw-slot { flex: 0 0 calc(100vw - 48px); scroll-snap-align: center; }
  .deck-dots { display: flex; justify-content: center; align-items: center; gap: 6px; padding: 4px 0 4px; }
  .deck-dots span {
    width: 14px; height: 5px; border-radius: 999px; background: var(--ink);
    opacity: 0.24; transform: scaleX(0.42);
    transition: transform 0.24s var(--ease-decelerate), opacity 0.24s var(--ease-utility);
  }
  .deck-dots span.active { opacity: 1; transform: scaleX(1); }
}

.draw-slot { position: relative; perspective: 1400px; min-width: 0; display: flex; animation: dealIn 0.36s var(--ease-decelerate) calc(var(--idx, 0) * 44ms) both; }
@keyframes dealIn { 0% { opacity: 0; transform: translate3d(0, 14px, 0) scale(0.96); } 100% { opacity: 1; transform: translate3d(0, 0, 0) scale(1); } }
.draw-slot.is-discarding { opacity: 0; transform: scale(0.86) translate3d(0, -10px, 0); transition: transform 0.26s var(--ease-decelerate), opacity 0.26s var(--ease-utility); pointer-events: none; }
.flip-inner { display: grid; align-items: stretch; position: relative; width: 100%; transform-style: preserve-3d; -webkit-transform-style: preserve-3d; transition: transform 420ms var(--ease-decelerate); }
.draw-slot.is-flipped .flip-inner { transform: rotateY(180deg); }
.flip-face { grid-area: 1 / 1; position: relative; width: 100%; min-width: 0; backface-visibility: hidden; -webkit-backface-visibility: hidden; border-radius: 18px; overflow: hidden; }
.flip-back {
  min-height: 290px; height: 100%; transform: rotateY(0deg) translateZ(1px);
  background: linear-gradient(155deg, var(--card-back-a) 0%, var(--card-back-b) 100%);
  border: 1px solid var(--border-strong); box-shadow: var(--shadow-md), var(--specular);
  display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 14px;
}
.flip-back::before { content: ""; position: absolute; inset: 10px; border-radius: 13px; border: 1px solid var(--border); pointer-events: none; }
.card-back-mark { position: relative; z-index: 2; width: 54px; height: 54px; border-radius: 50%; display: flex; align-items: center; justify-content: center; background: var(--surface-elevated); border: 1px solid var(--border-strong); box-shadow: var(--shadow-sm), var(--specular); font-size: 13px; font-weight: 650; letter-spacing: 0.08em; color: var(--ink); }
.card-back-label { position: relative; z-index: 2; font-size: 10.5px; letter-spacing: 0.22em; text-indent: 0.22em; color: var(--ink-3); font-weight: 600; }
.flip-front { transform: rotateY(180deg) translateZ(1px); background: var(--surface-elevated); box-shadow: var(--card-shadow); display: flex; flex-direction: column; height: 100%; }
.flip-front .wf-cover-link { aspect-ratio: 16 / 9; flex-shrink: 0; }
.flip-front .wf-body { padding: 12px 13px 13px; gap: 6px; flex: 1; }
.flip-front .wf-title { font-size: 13.5px; min-height: 38px; }
.draw-actions { display: flex; flex-wrap: nowrap; align-items: center; justify-content: space-between; gap: 6px; margin-top: auto; padding-top: 10px; border-top: 1px solid var(--border); }
.draw-actions .icon-btn { width: 36px; height: 36px; flex-shrink: 0; }
.draw-actions .icon-btn.rate { width: 36px; height: 36px; padding: 0; }
.draw-actions .icon-btn.rate.active { width: auto; min-width: 36px; padding: 0 9px; }
@media (min-width: 580px) {
  .draw-actions .icon-btn { width: 32px; height: 32px; }
  .draw-actions .icon-btn.rate { width: 32px; height: 32px; }
  .draw-actions .icon-btn.rate.active { min-width: 32px; padding: 0 8px; }
}

/* ========== Mine Bento Dashboard ========== */
.mine-shell { max-width: 920px; margin: 0 auto; }
.stats-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 9px; margin-bottom: 14px; }
.stat-box { background: var(--surface-elevated); border-radius: 16px; padding: 14px 8px; text-align: center; box-shadow: var(--card-shadow); }
.stat-num { font-size: 22px; font-weight: 650; letter-spacing: -0.03em; color: var(--ink); }
.stat-label { font-size: 11.5px; color: var(--ink-3); margin-top: 3px; }
.mine-card { background: var(--surface-elevated); border-radius: 16px; padding: 14px; margin-bottom: 12px; box-shadow: var(--card-shadow); }
.mine-card-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 11px; }
.mine-card-title { font-size: 15px; font-weight: 650; }
.seg-tabs { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 4px; background: var(--surface-subtle); padding: 4px; border-radius: 12px; margin-bottom: 12px; }
@media (min-width: 560px) { .seg-tabs { grid-template-columns: repeat(4, minmax(0, 1fr)); } }
.seg-tab { height: 32px; border-radius: 9px; font-size: 12px; font-weight: 500; color: var(--ink-2); white-space: nowrap; }
.seg-tab.active { background: var(--surface-elevated); color: var(--ink); font-weight: 600; box-shadow: var(--shadow-xs); }
.list-row { display: flex; flex-direction: column; align-items: stretch; gap: 8px; padding: 11px 0; border-bottom: 1px solid var(--border); }
@media (min-width: 580px) { .list-row { flex-direction: row; align-items: center; justify-content: space-between; gap: 12px; } }
.list-row:last-child { border-bottom: none; }
.list-main { min-width: 0; flex: 1; }
.list-title { font-size: 13.5px; font-weight: 550; color: var(--ink); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.list-sub { font-size: 11.5px; color: var(--ink-3); margin-top: 3px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.list-actions { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }
.rating-card { padding: 12px 14px; border-radius: 13px; background: var(--surface-subtle); margin-bottom: 8px; }
.rating-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 12.5px; font-weight: 600; }
.rating-stars { display: inline-flex; align-items: center; gap: 2px; color: var(--gold); flex-shrink: 0; }
.rating-stars svg { width: 13px; height: 13px; stroke-width: 1.8; }
.rating-stars svg.on { fill: currentColor; }
.rating-stars svg.off { color: var(--border-strong); }
.rating-comment { font-size: 13px; color: var(--ink-2); margin-top: 6px; line-height: 1.48; word-break: break-word; }

/* Strictly Centered Floating Bottom Pill & Back-to-Top */
.bottom-dock-wrap {
  position: fixed; left: 50%; transform: translateX(-50%);
  width: min(calc(100vw - 28px), 390px);
  bottom: max(12px, env(safe-area-inset-bottom));
  z-index: 50; display: flex; justify-content: center; pointer-events: none;
}
@media (min-width: 900px) { .bottom-dock-wrap { display: none; } }
.bottom-dock {
  pointer-events: auto; width: 100%; height: 56px; padding: 4px;
  display: grid; grid-template-columns: repeat(4, 1fr); gap: 4px;
  background: var(--dock-glass); backdrop-filter: blur(28px) saturate(200%); -webkit-backdrop-filter: blur(28px) saturate(200%);
  border: 1px solid var(--border-strong); border-radius: 999px; box-shadow: var(--shadow-lg), var(--specular);
}
.nav-btn {
  display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 2px;
  border-radius: 999px; color: var(--ink-3); font-size: 10.5px; font-weight: 500;
  transition: transform 0.16s var(--ease-spring-snappy), opacity 0.16s var(--ease-utility);
}
.nav-btn:active { transform: scale(0.93); }
.nav-btn svg { width: 19px; height: 19px; stroke-width: 1.85; }
.nav-btn.active { background: var(--surface-subtle); color: var(--ink); font-weight: 650; }

.btt-btn {
  position: fixed; right: 14px; bottom: calc(82px + env(safe-area-inset-bottom)); z-index: 48;
  width: 38px; height: 38px; border-radius: 50%; display: flex; align-items: center; justify-content: center;
  background: var(--dock-glass); backdrop-filter: blur(20px); -webkit-backdrop-filter: blur(20px);
  border: 1px solid var(--border-strong); color: var(--ink); box-shadow: var(--shadow-md), var(--specular);
  opacity: 0; transform: translate3d(0, 10px, 0) scale(0.9); pointer-events: none;
  transition: transform 0.22s var(--ease-decelerate), opacity 0.22s var(--ease-utility);
}
@media (min-width: 900px) { .btt-btn { right: 26px; bottom: 26px; width: 40px; height: 40px; } }
.btt-btn.show { opacity: 1; transform: translate3d(0, 0, 0) scale(1); pointer-events: auto; }
.btt-btn svg { width: 15px; height: 15px; stroke-width: 2.2; }

/* Rating Modal (Liquid Glass Sheet/Card) */
.modal-mask { position: fixed; inset: 0; z-index: 140; background: rgba(10, 12, 18, 0.44); display: flex; align-items: center; justify-content: center; padding: 18px; }
.modal-mask.hidden { display: none; }
.modal-card {
  width: 100%; max-width: 390px; background: var(--surface-strong);
  backdrop-filter: blur(24px) saturate(180%); -webkit-backdrop-filter: blur(24px) saturate(180%);
  border: 1px solid var(--border-strong); border-radius: var(--radius-xl); padding: 20px;
  box-shadow: var(--shadow-lg), var(--specular); animation: popIn 0.24s var(--ease-decelerate);
}
.modal-title { font-size: 16.5px; font-weight: 650; }
.modal-sub { font-size: 12.5px; color: var(--ink-3); margin-top: 4px; line-height: 1.4; }
.star-picker { display: flex; gap: 8px; justify-content: center; padding: 18px 0 14px; }
.star-btn { display: inline-flex; align-items: center; justify-content: center; width: 38px; height: 38px; color: var(--border-strong); transition: transform 0.16s var(--ease-spring-snappy); }
.star-btn svg { width: 28px; height: 28px; stroke-width: 1.7; }
.star-btn.on { color: var(--gold); }
.star-btn.on svg { fill: currentColor; }
.star-btn:active { transform: scale(1.15); }
.modal-input { width: 100%; padding: 11px 13px; border-radius: 12px; border: 1px solid var(--border-strong); background: var(--surface-elevated); font-size: 16px; color: var(--ink); outline: none; }
@media (min-width: 900px) { .modal-input { font-size: 13.5px; } }
.modal-input:focus { border-color: var(--ink); }
.modal-actions { display: flex; gap: 8px; margin-top: 15px; }
.modal-actions .btn { flex: 1; }
@media (max-width: 599px) {
  .modal-mask { align-items: flex-end; padding: 0; }
  .modal-card { max-width: none; border-radius: 22px 22px 0 0; border-bottom: none; padding: 14px 18px calc(18px + env(safe-area-inset-bottom)); animation: sheetUp 0.28s var(--ease-decelerate); }
  .modal-card::before { content: ""; display: block; width: 38px; height: 4px; border-radius: 2px; background: var(--border-strong); margin: 0 auto 14px; }
  .star-btn { width: 42px; height: 42px; }
  .star-btn svg { width: 32px; height: 32px; }
  .modal-actions .btn { height: 44px; font-size: 14px; }
}

@media (hover: none) {
  .wf-card:hover, .series-card:not(.open):hover, .flip-back:hover, .icon-btn:hover, .theme-btn:hover { transform: none; }
  .wf-card:hover .wf-cover, .spotlight-cover:hover img { transform: none; }
  .v-play-hover { display: none; }
}

.empty-state { text-align: center; padding: 52px 16px; color: var(--ink-3); font-size: 13.5px; }
.toast {
  position: fixed; left: 50%; bottom: calc(82px + env(safe-area-inset-bottom)); z-index: 200;
  transform: translate3d(-50%, 10px, 0); opacity: 0; pointer-events: none;
  padding: 9px 17px; border-radius: 999px; background: var(--accent); color: var(--accent-ink);
  backdrop-filter: blur(16px); -webkit-backdrop-filter: blur(16px);
  font-size: 12.5px; font-weight: 500; box-shadow: var(--shadow-md);
  transition: transform 0.22s var(--ease-decelerate), opacity 0.22s var(--ease-utility); white-space: nowrap;
}
@media (min-width: 900px) { .toast { bottom: 28px; } }
.toast.show { opacity: 1; transform: translate3d(-50%, 0, 0); }
`;

const JS = `
const RAW_C = ${JSON.stringify(compact)};

const DATA = (function hydrate(C) {
  const srcNames = ["official", "fansub", "other"];
  const confNames = ["高", "中", "低"];
  function hId(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
    return "ep_" + (h >>> 0).toString(16).padStart(8, "0");
  }
  const groups = (C.g || []).map(g => {
    const series = (g.s || []).map(s => {
      const episodes = (s.e || []).map(row => {
        const epNo = row[0] === "" ? null : row[0];
        const title = row[1] || "";
        const type = row[2] === 1 ? "special" : "regular";
        const date = row[3] || "";
        const bvid = row[4] || "";
        const page = row[5] || 1;
        let cov = row[6] || "";
        const uploader = row[7] || "";
        const sc = row[8] ?? 2;
        const plays = row[9] || 0;
        const dur = row[10] || 0;
        const src = srcNames[sc] || "other";
        let cover = cov ? (cov.startsWith("A:") ? "https://i0.hdslb.com/bfs/archive/" + cov.slice(2) : cov) : "";
        if (cover.startsWith("//")) cover = "https:" + cover;
        cover = cover.replace(/^https?:\\/\\/i[12]\\.hdslb\\.com\\//i, "https://i0.hdslb.com/");
        const directUrl = bvid ? ("https://www.bilibili.com/video/" + bvid + (page > 1 ? "?p=" + page : "")) : "";
        const safeSlice = Array.from(title).slice(0, 18).join("").replace(/[\\uD800-\\uDFFF]/g, "");
        const kw = (g.n + " " + s.n + " " + (epNo !== null ? "EP" + epNo : safeSlice)).trim();
        let fallbackUrl = "https://search.bilibili.com/all?keyword=";
        try { fallbackUrl += encodeURIComponent(kw); } catch { fallbackUrl += encodeURIComponent(g.n + " " + s.n); }
        return {
          id: hId(g.n + "|" + s.k + "|" + bvid + "|" + page),
          episode_no: epNo,
          episode_title: title,
          episode_type: type,
          release_date: date,
          cover_url: cover,
          uploader: uploader || "B站",
          source_type: src,
          play_count: plays > 0 ? plays : null,
          duration: dur > 0 ? dur : 0,
          preferred: sc !== 2,
          confidence: confNames[sc] || "低",
          best_watch_url: directUrl,
          bilibili_url: directUrl,
          fallback_search_url: fallbackUrl,
          watch_platform: "B站",
          bvid: bvid || "",
          hasDirect: Boolean(directUrl),
          canDraw: Boolean(directUrl) && sc !== 2
        };
      });
      return {
        series_key: s.k,
        series_name: s.n,
        season: s.se || "",
        shared: Boolean(s.sh),
        shared_groups: s.sg || [g.n],
        first_date: s.fd || "",
        last_date: s.ld || "",
        episodes
      };
    });
    return { group_id: g.id, group_name: g.n, series };
  });
  return { schemaVersion: C.v, generatedAt: C.d, groups };
})(RAW_C);

(function () {
  "use strict";
  const STORAGE_KEY = "idol_club_state_v13";
  const PLACEHOLDER_SVG = "data:image/svg+xml;charset=UTF-8," + encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 180"><rect width="320" height="180" fill="#E6E7EE"/><rect x="136" y="72" width="48" height="36" rx="9" fill="#CFCFD9"/><polygon points="156,82 156,98 169,90" fill="#FFFFFF"/></svg>'
  );

  function stripEmoji(str) {
    return String(str == null ? "" : str)
      .replace(/[\\p{Extended_Pictographic}\\uFE0F\\u200D\\u20E3]+/gu, "")
      .replace(/\\s{2,}/g, " ")
      .trim();
  }

  function haptic() {
    try { if (navigator && typeof navigator.vibrate === "function") navigator.vibrate(8); } catch {}
  }

  const epIndex = new Map();
  const allGroups = Array.isArray(DATA.groups) ? DATA.groups : [];
  const ALL_FLAT = [];
  const GROUP_META = [];

  for (const g of allGroups) {
    let epsCount = 0, bestCov = "", bestPlays = -1;
    for (const s of (g.series || [])) {
      for (const ep of (s.episodes || [])) {
        epsCount++;
        const entry = { ep, series: s, group: g.group_name };
        epIndex.set(ep.id, entry);
        ALL_FLAT.push(entry);
        if (ep.cover_url && (ep.play_count || 0) > bestPlays) {
          bestPlays = ep.play_count || 0;
          bestCov = ep.cover_url;
        }
      }
    }
    GROUP_META.push({ name: g.group_name, seriesCount: g.series.length, epsCount, cover: bestCov });
  }

  const DRAW_POOL = (function () {
    const seen = new Set();
    const pool = [];
    for (const entry of ALL_FLAT) {
      const { ep, series } = entry;
      if (!ep.hasDirect || !ep.preferred || ep.confidence === "低" || !ep.canDraw || !ep.best_watch_url) continue;
      if (ep.episode_type !== "regular" && ep.episode_type !== "special") continue;
      const dk = series.series_key + "::" + (ep.episode_no != null ? ep.episode_no : ep.bvid);
      if (seen.has(dk)) continue;
      seen.add(dk);
      pool.push({ id: ep.id, ...entry });
    }
    return pool;
  })();

  const SPOTLIGHT_POOL = DRAW_POOL
    .filter(x => x.ep.source_type === "official" && x.ep.cover_url && x.ep.duration >= 600 && (x.ep.play_count || 0) >= 30000)
    .sort((a, b) => (b.ep.play_count || 0) - (a.ep.play_count || 0))
    .slice(0, 48);
  let spotlightIdx = Math.floor(Math.random() * Math.max(1, SPOTLIGHT_POOL.length));

  function defaultState() {
    return {
      schemaVersion: DATA.schemaVersion || "13.0.0",
      splashSeen: false,
      theme: "light",
      favorites: [],
      ratings: {},
      draws: [],
      viewed: [],
      discarded: [],
      groupInterest: {},
      uiState: {
        activeRoute: "home",
        selectedGroup: "ALL",
        selectedSeries: "ALL",
        homeViewMode: "waterfall",
        expandedSeries: {},
        seriesLimit: {},
        feedLimit: 36,
        sortBy: "views",
        officialOnly: false,
        searchQuery: "",
        announcementDismissed: false,
        mineTab: "draws",
        randomGroupScope: "ALL",
        randomHand: [],
        lastRoundFlipped: []
      }
    };
  }

  function loadState() {
    const def = defaultState();
    try {
      const raw = localStorage.getItem(STORAGE_KEY)
        || localStorage.getItem("idol_club_state_v12")
        || localStorage.getItem("idol_club_state_v11")
        || localStorage.getItem("kpop_variety_21_state_v6");
      if (!raw) return def;
      const p = JSON.parse(raw);
      if (!p || typeof p !== "object") return def;
      const rawUi = (p.uiState && typeof p.uiState === "object") ? p.uiState : {};
      const prunedHand = Array.isArray(rawUi.randomHand)
        ? rawUi.randomHand.filter(c => c && typeof c.id === "string" && epIndex.has(c.id))
        : [];
      return {
        ...def,
        ...p,
        theme: p.theme === "dark" ? "dark" : "light",
        favorites: Array.isArray(p.favorites) ? p.favorites : [],
        ratings: p.ratings && typeof p.ratings === "object" ? p.ratings : {},
        draws: Array.isArray(p.draws) ? p.draws : [],
        viewed: Array.isArray(p.viewed) ? p.viewed : [],
        discarded: Array.isArray(p.discarded) ? p.discarded : [],
        groupInterest: p.groupInterest && typeof p.groupInterest === "object" ? p.groupInterest : {},
        uiState: {
          ...def.uiState,
          ...rawUi,
          homeViewMode: rawUi.homeViewMode === "series" ? "series" : "waterfall",
          announcementDismissed: Boolean(rawUi.announcementDismissed),
          randomHand: prunedHand
        }
      };
    } catch { return def; }
  }

  let state = loadState();
  function saveState() { try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); } catch {} }
  function applyTheme() { document.documentElement.setAttribute("data-theme", state.theme === "dark" ? "dark" : "light"); }
  applyTheme();

  function syncScrollLock() {
    const locked = ["#splash", "#drawerMask", "#feedbackMask", "#rateModal"].some(sel => {
      const el = document.querySelector(sel);
      return el && !el.classList.contains("hidden");
    });
    if (locked) {
      document.documentElement.style.overflow = "hidden";
      document.body.style.overflow = "hidden";
      document.body.style.touchAction = "none";
    } else {
      document.documentElement.style.overflow = "";
      document.body.style.overflow = "";
      document.body.style.touchAction = "";
    }
  }

  function esc(str) {
    return String(str == null ? "" : str)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }
  function disp(str) {
    return esc(stripEmoji(str));
  }
  function fmtViews(v) {
    if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) return "";
    if (v >= 100000000) return (v / 100000000).toFixed(1) + "亿";
    if (v >= 10000) return (v / 10000).toFixed(1) + "万";
    return String(v);
  }
  function fmtDur(sec) {
    if (!sec || sec <= 0) return "";
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = Math.floor(sec % 60);
    if (h > 0) return h + ":" + String(m).padStart(2, "0") + ":" + String(s).padStart(2, "0");
    return m + ":" + String(s).padStart(2, "0");
  }
  function fmtDateSpan(fd, ld) {
    if (!fd && !ld) return "";
    const a = (fd || "").slice(0, 7).replace("-", ".");
    const b = (ld || "").slice(0, 7).replace("-", ".");
    return (a && b && a !== b) ? (a + " – " + b) : (a || b);
  }
  function epLabel(ep) {
    if (ep.episode_type === "special") {
      if (ep.episode_no != null && ep.episode_no !== "") return "SP." + String(ep.episode_no).replace(/^SP\\.?/i, "");
      return "SP";
    }
    if (ep.episode_no != null && ep.episode_no !== "") return "EP." + String(ep.episode_no);
    if (ep.release_date && ep.release_date.length >= 10) return ep.release_date.slice(2).replace(/-/g, ".");
    return "正片";
  }
  function resolveWatchUrl(ep) {
    let url = (ep.best_watch_url || ep.bilibili_url || "").trim();
    if (!url && ep.bvid) url = "https://www.bilibili.com/video/" + ep.bvid;
    if (url.startsWith("//")) url = "https:" + url;
    if (!url && ep.fallback_search_url) url = ep.fallback_search_url;
    if (!url || !/^https?:\\/\\//i.test(url)) return "";
    return url;
  }
  function parseEpSortVal(v) {
    if (v == null || v === "") return null;
    const s = String(v);
    const m = s.match(/^(\\d+)(?:-(\\d+))?$/);
    if (m) return Number(m[1]) + (m[2] ? Number(m[2]) / 100 : 0);
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
  }

  let toastTimer = null;
  function showToast(msg) {
    const el = document.getElementById("toast");
    if (!el) return;
    el.textContent = stripEmoji(msg);
    el.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove("show"), 2200);
  }

  const ICONS = {
    home: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><path d="M3 10.5L12 3l9 7.5"/><path d="M5.5 9.5V20h13V9.5"/></svg>',
    heart: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20.5s-7.5-4.7-9.2-9.2C1.6 8.1 3.7 5 6.8 5c2 0 3.5 1.1 5.2 2.9C13.7 6.1 15.2 5 17.2 5c3.1 0 5.2 3.1 4 6.3-1.7 4.5-9.2 9.2-9.2 9.2z"/></svg>',
    cards: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="4" width="16" height="16" rx="3.5"/><circle cx="9" cy="9" r="1.2" fill="currentColor"/><circle cx="15" cy="9" r="1.2" fill="currentColor"/><circle cx="9" cy="15" r="1.2" fill="currentColor"/><circle cx="15" cy="15" r="1.2" fill="currentColor"/></svg>',
    user: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="8.5" r="3.5"/><path d="M5 19.5c1.5-3.3 4.2-4.8 7-4.8s5.5 1.5 7 4.8"/></svg>',
    search: '<svg class="search-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.8-3.8"/></svg>',
    play: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M7.5 5.6v12.8c0 .8.9 1.3 1.6.9l10.2-6.4c.6-.4.6-1.3 0-1.7L9.1 4.7c-.7-.4-1.6.1-1.6.9z"/></svg>',
    star: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3.5l2.7 5.5 6.1.9-4.4 4.3 1 6.1L12 17.4 6.6 20.3l1-6.1-4.4-4.3 6.1-.9L12 3.5z"/></svg>',
    close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round"><path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/></svg>',
    minusCircle: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round"><circle cx="12" cy="12" r="8.5"/><path d="M8.5 12h7"/></svg>',
    chevron: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>',
    arrowLeft: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><path d="M15 18l-6-6 6-6"/></svg>',
    shuffle: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="M16 3h5v5M4 20L21 3M21 16v5h-5M15 15l6 6M4 4l5 5"/></svg>',
    sun: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>',
    moon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><path d="M20.5 14.5A8.5 8.5 0 0 1 9.5 3.5a8.5 8.5 0 1 0 11 11z"/></svg>',
    check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',
    grid: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1.8"/><rect x="14" y="3" width="7" height="7" rx="1.8"/><rect x="3" y="14" width="7" height="7" rx="1.8"/><rect x="14" y="14" width="7" height="7" rx="1.8"/></svg>',
    chat: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/></svg>'
  };

  function srcBadge(s) {
    if (s === "official") return '<span class="src-badge official">' + ICONS.check + '<span>官方</span></span>';
    if (s === "fansub") return '<span class="src-badge">字幕组</span>';
    return '<span class="src-badge">B站</span>';
  }

  function getWaterfallCols() {
    const w = window.innerWidth || 375;
    if (w >= 1120) return 4;
    if (w >= 680) return 3;
    return 2;
  }

  function cardAspectInfo(entry, idx) {
    const h = (entry.ep.id.charCodeAt(4) + idx * 7) % 10;
    if (h === 0 || h === 5) return { cls: "ar-tall", ratioH: 0.75, tallTitle: true };
    if (h === 2 || h === 7) return { cls: "ar-editorial", ratioH: 0.6875, tallTitle: false };
    return { cls: "ar-wide", ratioH: 0.5625, tallTitle: (stripEmoji(entry.ep.episode_title).length > 34) };
  }

  function renderWaterfallCard(entry, idx) {
    const { ep, series, group } = entry;
    const isFav = state.favorites.includes(ep.id);
    const rating = state.ratings[ep.id];
    const cover = ep.cover_url || PLACEHOLDER_SVG;
    const views = fmtViews(ep.play_count);
    const dur = fmtDur(ep.duration);
    const watchUrl = resolveWatchUrl(ep);
    const badge = epLabel(ep);
    const ar = cardAspectInfo(entry, idx);
    const titleSafe = disp(ep.episode_title);
    const groupSafe = disp(group);
    const seriesSafe = disp(series.series_name);
    const uploaderSafe = disp(ep.uploader);

    const coverInner =
      '<img class="wf-cover" src="' + esc(cover) + '" alt="' + titleSafe + '" loading="lazy" referrerpolicy="no-referrer" onerror="this.onerror=null;this.src=\\'' + PLACEHOLDER_SVG + '\\'">' +
      '<span class="v-ep-badge num">' + esc(badge) + '</span>' +
      (dur ? '<span class="v-dur-pill num">' + esc(dur) + '</span>' : (views ? '<span class="v-dur-pill num">' + esc(views) + '</span>' : '')) +
      (watchUrl ? '<span class="v-play-hover">' + ICONS.play + '</span>' : '');

    const coverEl = watchUrl
      ? '<a class="wf-cover-link ' + ar.cls + '" href="' + esc(watchUrl) + '" target="_blank" rel="noopener noreferrer" data-watch-id="' + esc(ep.id) + '">' + coverInner + '</a>'
      : '<div class="wf-cover-link ' + ar.cls + '">' + coverInner + '</div>';

    const titleEl = watchUrl
      ? '<a class="wf-title" href="' + esc(watchUrl) + '" target="_blank" rel="noopener noreferrer" data-watch-id="' + esc(ep.id) + '">' + titleSafe + '</a>'
      : '<div class="wf-title">' + titleSafe + '</div>';

    const watchMini = watchUrl
      ? '<a class="wf-watch-mini" href="' + esc(watchUrl) + '" target="_blank" rel="noopener noreferrer" data-watch-id="' + esc(ep.id) + '">' + ICONS.play + '<span>看</span></a>'
      : '<span></span>';

    return '<article class="wf-card' + (ar.tallTitle ? " is-tall-title" : "") + '">' +
      coverEl +
      '<div class="wf-body">' +
        '<button class="wf-kicker" type="button" data-pick-group="' + esc(group) + '">' + groupSafe + ' · ' + seriesSafe + '</button>' +
        titleEl +
        '<div class="wf-meta-row">' +
          srcBadge(ep.source_type) +
          '<span class="wf-up">' + uploaderSafe + '</span>' +
          (views ? '<span class="wf-views num">' + esc(views) + '</span>' : '') +
        '</div>' +
        '<div class="wf-footer">' +
          watchMini +
          '<div class="wf-footer-right">' +
            '<button class="wf-rate-btn' + (rating ? " active" : "") + '" type="button" data-rate-id="' + esc(ep.id) + '" aria-label="评分">' + ICONS.star + '<span class="num">' + (rating ? rating.stars : '评') + '</span></button>' +
            '<button class="wf-fav-btn' + (isFav ? " active" : "") + '" type="button" data-fav-id="' + esc(ep.id) + '" aria-label="' + (isFav ? "取消收藏" : "收藏") + '">' + ICONS.heart + '</button>' +
          '</div>' +
        '</div>' +
      '</div>' +
    '</article>';
  }

  function renderWaterfall(entries) {
    const colCount = getWaterfallCols();
    const cols = Array.from({ length: colCount }, () => []);
    const heights = new Array(colCount).fill(0);

    entries.forEach((entry, idx) => {
      let minI = 0;
      for (let i = 1; i < colCount; i++) {
        if (heights[i] < heights[minI]) minI = i;
      }
      const ar = cardAspectInfo(entry, idx);
      const tLen = stripEmoji(entry.ep.episode_title).length;
      const titleLines = Math.min(ar.tallTitle ? 3 : 2, Math.max(1, Math.ceil(tLen / (colCount === 2 ? 14 : 20))));
      const estH = ar.ratioH * 100 + titleLines * 14 + 46;
      cols[minI].push(renderWaterfallCard(entry, idx));
      heights[minI] += estH;
    });

    return '<div class="waterfall">' + cols.map(c => '<div class="wf-col">' + c.join("") + '</div>').join("") + '</div>';
  }

  function renderSpotlight() {
    if (!SPOTLIGHT_POOL.length) return "";
    const item = SPOTLIGHT_POOL[spotlightIdx % SPOTLIGHT_POOL.length];
    if (!item) return "";
    const { ep, series, group } = item;
    const isFav = state.favorites.includes(ep.id);
    const rating = state.ratings[ep.id];
    const url = resolveWatchUrl(ep);
    const cover = ep.cover_url || PLACEHOLDER_SVG;
    const views = fmtViews(ep.play_count);
    const dur = fmtDur(ep.duration);
    const titleSafe = disp(ep.episode_title);
    const groupSafe = disp(group);
    const seriesSafe = disp(series.series_name);
    const uploaderSafe = disp(ep.uploader);

    const metaParts = [uploaderSafe];
    if (views) metaParts.push(views + " 播放");
    if (ep.release_date) metaParts.push(ep.release_date);

    return '<section class="spotlight">' +
      '<div class="spotlight-inner">' +
        '<a class="spotlight-cover" href="' + esc(url) + '" target="_blank" rel="noopener noreferrer" data-watch-id="' + esc(ep.id) + '">' +
          '<img src="' + esc(cover) + '" alt="' + titleSafe + '" referrerpolicy="no-referrer" onerror="this.onerror=null;this.src=\\'' + PLACEHOLDER_SVG + '\\'">' +
          '<span class="v-ep-badge num">' + esc(epLabel(ep)) + '</span>' +
          (dur ? '<span class="v-dur-pill num">' + esc(dur) + '</span>' : '') +
        '</a>' +
        '<div class="spotlight-info">' +
          '<div class="spotlight-kicker">' +
            '<button class="spotlight-group-pill" type="button" data-pick-group="' + esc(group) + '">' + groupSafe + '</button>' +
            '<span class="spotlight-series">' + seriesSafe + '</span>' +
            srcBadge(ep.source_type) +
          '</div>' +
          '<a class="spotlight-title" href="' + esc(url) + '" target="_blank" rel="noopener noreferrer" data-watch-id="' + esc(ep.id) + '">' + titleSafe + '</a>' +
          '<div class="spotlight-meta num">' + esc(metaParts.join(" · ")) + '</div>' +
          '<div class="spotlight-actions">' +
            '<a class="spotlight-watch" href="' + esc(url) + '" target="_blank" rel="noopener noreferrer" data-watch-id="' + esc(ep.id) + '">' + ICONS.play + '<span>立即观看</span></a>' +
            '<button class="spotlight-rate' + (rating ? " active" : "") + '" type="button" data-rate-id="' + esc(ep.id) + '">' + ICONS.star + '<span class="num">' + (rating ? (rating.stars + ' 星') : '评') + '</span></button>' +
            '<button class="icon-btn fav' + (isFav ? " active" : "") + '" style="width:34px;height:34px" type="button" data-fav-id="' + esc(ep.id) + '" aria-label="收藏">' + ICONS.heart + '</button>' +
            '<button class="icon-btn" style="width:34px;height:34px" type="button" id="nextSpotlightBtn" aria-label="换一条" title="换一条">' + ICONS.shuffle + '</button>' +
          '</div>' +
        '</div>' +
      '</div>' +
    '</section>';
  }

  function sortEpisodes(list) {
    const arr = list.slice();
    if (state.uiState.sortBy === "views") {
      arr.sort((a, b) => (typeof b.play_count === "number" ? b.play_count : -1) - (typeof a.play_count === "number" ? a.play_count : -1));
      return arr;
    }
    arr.sort((a, b) => {
      if (a.episode_type !== b.episode_type) return a.episode_type === "regular" ? -1 : 1;
      const na = parseEpSortVal(a.episode_no), nb = parseEpSortVal(b.episode_no);
      if (na !== null && nb !== null && na !== nb) return na - nb;
      if ((na !== null) !== (nb !== null)) return na !== null ? -1 : 1;
      return (a.release_date || "9999").localeCompare(b.release_date || "9999");
    });
    return arr;
  }

  function renderSeriesBlocks(targetGroups, officialOnly, selSeries) {
    const blocks = [];
    for (const g of targetGroups) {
      let gTotalEps = 0;
      const seriesCards = [];
      for (const s of g.series) {
        if (selSeries && selSeries !== "ALL" && s.series_key !== selSeries) continue;
        const eps = officialOnly ? s.episodes.filter(e => e.source_type === "official") : s.episodes;
        if (eps.length === 0) continue;
        gTotalEps += eps.length;
        const isOpen = Boolean(state.uiState.expandedSeries[s.series_key]) || (selSeries && selSeries !== "ALL" && s.series_key === selSeries);
        const limit = state.uiState.seriesLimit[s.series_key] || 24;
        const poster = (eps.find(e => e.cover_url)?.cover_url) || PLACEHOLDER_SVG;
        const dateSpan = fmtDateSpan(s.first_date, s.last_date);
        const sNameSafe = disp(s.series_name);
        const seasonSafe = s.season ? disp(s.season) : "";
        let inner = "";
        if (isOpen) {
          const sorted = sortEpisodes(eps);
          const slice = sorted.slice(0, limit).map(ep => ({ ep, series: s, group: g.group_name }));
          inner = '<div class="series-body">' +
            renderWaterfall(slice) +
            (sorted.length > limit
              ? '<div class="load-more-row"><button class="btn btn-ghost" type="button" data-more-series="' + esc(s.series_key) + '">加载更多 (' + slice.length + '/' + sorted.length + ')</button><button class="btn" type="button" data-all-series="' + esc(s.series_key) + '">展开全部</button></div>'
              : '') +
          '</div>';
        }
        seriesCards.push(
          '<section class="series-card' + (isOpen ? " open" : "") + '" id="sec-' + esc(s.series_key) + '">' +
            '<button class="series-head" type="button" data-toggle-series="' + esc(s.series_key) + '" aria-expanded="' + (isOpen ? "true" : "false") + '">' +
              '<div class="series-poster"><img src="' + esc(poster) + '" alt="' + sNameSafe + '" loading="lazy" referrerpolicy="no-referrer" onerror="this.onerror=null;this.src=\\'' + PLACEHOLDER_SVG + '\\'"></div>' +
              '<div class="series-head-mid">' +
                '<div class="series-name-row">' +
                  '<span class="series-name">' + sNameSafe + '</span>' +
                  (seasonSafe ? '<span class="tag">' + seasonSafe + '</span>' : '') +
                  (s.shared ? '<span class="tag tag-shared">联合</span>' : '') +
                '</div>' +
                '<div class="series-sub num">' + eps.length + ' 集' + (dateSpan ? ' · ' + esc(dateSpan) : '') + '</div>' +
              '</div>' +
              '<span class="series-chevron">' + ICONS.chevron + '</span>' +
            '</button>' +
            inner +
          '</section>'
        );
      }
      if (seriesCards.length === 0) continue;
      blocks.push(
        '<div class="group-section">' +
          '<div class="group-header"><h2 class="group-title">' + disp(g.group_name) + '</h2><span class="group-meta num">' + seriesCards.length + ' 系列 · ' + gTotalEps + ' 集</span></div>' +
          '<div class="series-list">' + seriesCards.join("") + '</div>' +
        '</div>'
      );
    }
    return blocks.length ? blocks.join("") : '<div class="empty-state">当前筛选下暂无内容</div>';
  }

  function renderHome() {
    const q = (state.uiState.searchQuery || "").trim().toLowerCase();
    const selGroup = state.uiState.selectedGroup || "ALL";
    const selSeries = state.uiState.selectedSeries || "ALL";
    const officialOnly = Boolean(state.uiState.officialOnly);
    const viewMode = state.uiState.homeViewMode === "series" ? "series" : "waterfall";
    const dismissed = Boolean(state.uiState.announcementDismissed);
    const themeIcon = state.theme === "dark" ? ICONS.sun : ICONS.moon;
    const themeLabel = state.theme === "dark" ? "切换浅色模式" : "切换深色模式";

    const activeGroupObj = selGroup !== "ALL" ? allGroups.find(g => g.group_name === selGroup) : null;
    const activeSeriesObj = (activeGroupObj && selSeries !== "ALL") ? activeGroupObj.series.find(s => s.series_key === selSeries) : null;

    const announcementHtml = !dismissed
      ? '<div id="homeAnnouncement" class="home-announcement">' +
          '<span class="ha-text">有想看的团综或改进建议，欢迎随时留言</span>' +
          '<button id="openFeedbackFromBanner" class="ha-action" type="button">反馈 ›</button>' +
          '<button id="dismissAnnouncementBtn" class="ha-dismiss" type="button" aria-label="关闭公告">×</button>' +
        '</div>'
      : '';

    let activeBarHtml = "";
    if (activeGroupObj) {
      activeBarHtml = '<div class="active-group-bar">' +
        '<div class="ag-left">' +
          '<button class="back-chip" type="button" data-pick-group="ALL">' + ICONS.arrowLeft + '<span>全部</span></button>' +
          '<span class="ag-name">' + disp(activeGroupObj.group_name) + '</span>' +
        '</div>' +
        (activeGroupObj.series.length > 1
          ? '<button class="chip-toggle' + (selSeries !== "ALL" ? " active" : "") + '" type="button" id="openSeriesDrawer">' +
              '<span>' + (activeSeriesObj ? disp(activeSeriesObj.series_name) : "筛选系列") + '</span>' + ICONS.chevron +
            '</button>'
          : '') +
      '</div>';
    }

    const subStripHtml = (announcementHtml || activeBarHtml)
      ? '<div class="home-sub-strip">' + announcementHtml + activeBarHtml + '</div>'
      : '';

    let bodyHtml = "";
    if (q) {
      const matches = ALL_FLAT.filter(({ ep, series, group }) => {
        if (selGroup !== "ALL" && group !== selGroup) return false;
        if (officialOnly && ep.source_type !== "official") return false;
        const hayRaw = (group + " " + series.series_name + " " + series.season + " " + ep.episode_title + " " + ep.uploader + " " + epLabel(ep)).toLowerCase();
        if (hayRaw.includes(q)) return true;
        const hayClean = stripEmoji(hayRaw).toLowerCase();
        return hayClean.includes(q);
      });
      if (!matches.length) {
        bodyHtml = '<div class="empty-state">没有找到匹配内容</div>';
      } else {
        matches.sort((a, b) => state.uiState.sortBy === "views"
          ? ((b.ep.play_count || 0) - (a.ep.play_count || 0))
          : (b.ep.release_date || "").localeCompare(a.ep.release_date || ""));
        bodyHtml = renderWaterfall(matches.slice(0, 60));
      }
    } else if (viewMode === "series") {
      const targetGroups = selGroup === "ALL" ? allGroups : allGroups.filter(g => g.group_name === selGroup);
      bodyHtml = renderSeriesBlocks(targetGroups, officialOnly, selSeries);
    } else {
      let feed = ALL_FLAT.filter(({ ep, series, group }) => {
        if (selGroup !== "ALL" && group !== selGroup) return false;
        if (selSeries !== "ALL" && series.series_key !== selSeries) return false;
        if (officialOnly && ep.source_type !== "official") return false;
        return true;
      });
      if (state.uiState.sortBy === "views") {
        if (selGroup === "ALL") {
          feed = feed.slice().sort((a, b) => (b.ep.play_count || 0) - (a.ep.play_count || 0));
          const buckets = new Map();
          for (const it of feed) {
            if (!buckets.has(it.group)) buckets.set(it.group, []);
            buckets.get(it.group).push(it);
          }
          const mixed = [];
          const keys = [...buckets.keys()];
          let round = 0;
          while (mixed.length < feed.length) {
            let added = 0;
            for (const k of keys) {
              const arr = buckets.get(k);
              if (round < arr.length) { mixed.push(arr[round]); added++; }
            }
            if (!added) break;
            round++;
          }
          feed = mixed;
        } else {
          feed = feed.slice().sort((a, b) => (b.ep.play_count || 0) - (a.ep.play_count || 0));
        }
      } else {
        if (selSeries !== "ALL") {
          feed = feed.slice().sort((a, b) => {
            if (a.ep.episode_type !== b.ep.episode_type) return a.ep.episode_type === "regular" ? -1 : 1;
            const na = parseEpSortVal(a.ep.episode_no), nb = parseEpSortVal(b.ep.episode_no);
            if (na !== null && nb !== null && na !== nb) return na - nb;
            return (a.ep.release_date || "9999").localeCompare(b.ep.release_date || "9999");
          });
        } else {
          feed = feed.slice().sort((a, b) => (b.ep.release_date || "").localeCompare(a.ep.release_date || ""));
        }
      }
      const limit = state.uiState.feedLimit || 36;
      const slice = feed.slice(0, limit);
      const spot = selGroup === "ALL" ? renderSpotlight() : "";
      bodyHtml = spot + (slice.length ? renderWaterfall(slice) : '<div class="empty-state">当前筛选下暂无内容</div>') +
        (feed.length > limit
          ? '<div class="load-more-row"><button class="btn btn-ghost" type="button" id="loadMoreFeedBtn">加载更多 (' + slice.length + '/' + feed.length + ')</button></div>'
          : '');
    }

    const groupBtnText = selGroup === "ALL" ? "21 团" : stripEmoji(selGroup);

    return '<div class="view-wrap"><section class="top-toolbar">' +
      '<div class="tb-row-1">' +
        '<div class="search-box">' +
          ICONS.search +
          '<input id="searchInput" type="search" value="' + esc(state.uiState.searchQuery || "") + '" placeholder="搜索团名、系列、集数">' +
          (state.uiState.searchQuery ? '<button class="search-clear" id="searchClear" type="button">清除</button>' : '<span class="search-kbd">⌘K</span>') +
        '</div>' +
        '<button class="picker-trigger' + (selGroup !== "ALL" ? " has-sel" : "") + '" type="button" id="openGroupDrawer">' +
          ICONS.grid + '<span>' + esc(groupBtnText) + '</span>' + ICONS.chevron +
        '</button>' +
        '<button class="theme-btn mobile-theme-btn" type="button" data-theme-toggle aria-label="' + themeLabel + '" title="' + themeLabel + '">' + themeIcon + '</button>' +
      '</div>' +
      '<div class="tb-row-2">' +
        '<div class="seg-group">' +
          '<button class="seg-btn' + (viewMode === "waterfall" ? " active" : "") + '" type="button" data-home-mode="waterfall">瀑布流</button>' +
          '<button class="seg-btn' + (viewMode === "series" ? " active" : "") + '" type="button" data-home-mode="series">系列</button>' +
        '</div>' +
        '<div class="tb-row-2-right">' +
          '<div class="seg-group">' +
            '<button class="seg-btn' + (state.uiState.sortBy === "views" ? " active" : "") + '" type="button" data-sort="views">热门</button>' +
            '<button class="seg-btn' + (state.uiState.sortBy === "time" ? " active" : "") + '" type="button" data-sort="time">' + (viewMode === "series" || selSeries !== "ALL" ? "按集数" : "最新") + '</button>' +
          '</div>' +
          '<button class="chip-toggle' + (officialOnly ? " active" : "") + '" type="button" id="officialToggle"><span class="chip-dot"></span><span>官号</span></button>' +
          (dismissed ? '<button id="feedbackEntryBtn" class="feedback-icon-btn" type="button" aria-label="意见反馈" title="意见反馈">' + ICONS.chat + '</button>' : '') +
        '</div>' +
      '</div>' +
    '</section>' +
    subStripHtml +
    '<main class="page-body">' + bodyHtml + '</main></div>';
  }

  function renderFavorites() {
    const items = state.favorites.map(id => epIndex.get(id)).filter(Boolean);
    const content = items.length === 0 ? '<div class="empty-state">暂无收藏</div>' : renderWaterfall(items);
    return '<div class="view-wrap"><main class="page-body sub-page"><div class="page-head"><h1 class="page-title">收藏</h1><span class="page-sub num">' + items.length + ' 集</span></div>' + content + '</main></div>';
  }

  function getGroupWeight(groupName) {
    const w = state.groupInterest[groupName];
    return typeof w === "number" && w > 0 ? Math.max(0.1, w) : 1;
  }

  let handDealNonce = 0;
  function buildNewHand() {
    handDealNonce++;
    const scope = state.uiState.randomGroupScope || "ALL";
    const basePool = scope === "ALL" ? DRAW_POOL : DRAW_POOL.filter(x => x.group === scope);
    if (basePool.length === 0) return [];
    const prevFlipped = new Set(state.uiState.lastRoundFlipped || []);
    const targetCount = Math.min(6, basePool.length);
    const primary = basePool.filter(item => !prevFlipped.has(item.id));
    const secondary = basePool.filter(item => prevFlipped.has(item.id));
    const chosen = [];
    const chosenKeys = new Set();

    function pickFrom(list) {
      const avail = list.filter(x => !chosenKeys.has(x.series.series_key + "::" + (x.ep.episode_no != null ? x.ep.episode_no : x.ep.bvid)));
      while (chosen.length < targetCount && avail.length > 0) {
        let totalW = 0;
        for (const item of avail) totalW += getGroupWeight(item.group);
        let r = Math.random() * totalW;
        let pickIdx = 0;
        for (let i = 0; i < avail.length; i++) {
          r -= getGroupWeight(avail[i].group);
          if (r <= 0) { pickIdx = i; break; }
        }
        const picked = avail.splice(pickIdx, 1)[0];
        const dk = picked.series.series_key + "::" + (picked.ep.episode_no != null ? picked.ep.episode_no : picked.ep.bvid);
        if (!chosenKeys.has(dk)) {
          chosenKeys.add(dk);
          chosen.push({ id: picked.id, flipped: false, discarded: false });
        }
      }
    }
    pickFrom(primary);
    if (chosen.length < targetCount) pickFrom(secondary);
    return chosen;
  }

  function ensureHand() {
    const hand = state.uiState.randomHand;
    if (!Array.isArray(hand) || hand.length === 0 || !hand.some(c => !c.discarded && epIndex.has(c.id))) {
      state.uiState.randomHand = buildNewHand();
      saveState();
    }
  }

  function renderRandom() {
    ensureHand();
    const hand = (state.uiState.randomHand || []).filter(c => !c.discarded && epIndex.has(c.id));
    const hasUnflipped = hand.some(c => !c.flipped);
    const scope = state.uiState.randomGroupScope || "ALL";
    const deckDots = hand.length > 1 ? '<div class="deck-dots">' + hand.map((_, i) => '<span' + (i === 0 ? ' class="active"' : '') + '></span>').join("") + '</div>' : '';

    let gridHtml = "";
    if (DRAW_POOL.length === 0) {
      gridHtml = '<div class="empty-state">暂无可抽内容</div>';
    } else if (hand.length === 0) {
      gridHtml = '<div class="empty-state">点击“再来一次”重新发牌</div>';
    } else {
      gridHtml = '<div class="card-grid" data-nonce="' + handDealNonce + '">' + hand.map((card, idx) => {
        const entry = epIndex.get(card.id);
        if (!entry) return "";
        const { ep, group } = entry;
        const isFav = state.favorites.includes(ep.id);
        const rating = state.ratings[ep.id];
        const cover = ep.cover_url || PLACEHOLDER_SVG;
        const views = fmtViews(ep.play_count);
        const dur = fmtDur(ep.duration);
        const epTag = epLabel(ep);
        const watchUrl = resolveWatchUrl(ep);
        const titleSafe = disp(ep.episode_title);
        const groupSafe = disp(group);
        const uploaderSafe = disp(ep.uploader);

        const playIcon = watchUrl ? '<a class="icon-btn play" href="' + esc(watchUrl) + '" target="_blank" rel="noopener noreferrer" data-watch-id="' + esc(ep.id) + '" aria-label="观看" title="观看">' + ICONS.play + '</a>' : '';
        const favIcon = '<button class="icon-btn fav' + (isFav ? " active" : "") + '" type="button" data-fav-id="' + esc(ep.id) + '" aria-label="' + (isFav ? "取消收藏" : "收藏") + '">' + ICONS.heart + '</button>';
        const rateIcon = '<button class="icon-btn rate' + (rating ? " active" : "") + '" type="button" data-rate-id="' + esc(ep.id) + '" aria-label="评分">' + ICONS.star + (rating ? '<span class="num">' + rating.stars + '</span>' : '') + '</button>';
        const discardIcon = '<button class="icon-btn" type="button" data-discard-id="' + esc(ep.id) + '" aria-label="叉掉">' + ICONS.close + '</button>';
        const dislikeIcon = '<button class="icon-btn dislike" type="button" data-dislike-group="' + esc(group) + '" aria-label="不感兴趣">' + ICONS.minusCircle + '</button>';

        const coverInner =
          '<img class="wf-cover" src="' + esc(cover) + '" alt="' + titleSafe + '" loading="lazy" referrerpolicy="no-referrer" onerror="this.onerror=null;this.src=\\'' + PLACEHOLDER_SVG + '\\'">' +
          '<span class="v-ep-badge">' + groupSafe + '</span>' +
          (epTag ? '<span class="v-ep-bottom num">' + esc(epTag) + '</span>' : '') +
          (dur ? '<span class="v-dur-pill num">' + esc(dur) + '</span>' : (views ? '<span class="v-dur-pill num">' + esc(views) + '</span>' : ''));

        return '<div class="draw-slot' + (card.flipped ? " is-flipped" : "") + '" style="--idx:' + idx + '" data-slot-id="' + esc(card.id) + '">' +
          '<div class="flip-inner">' +
            '<button class="flip-face flip-back" type="button" data-flip-id="' + esc(card.id) + '" aria-label="翻牌 ' + (idx + 1) + '">' +
              '<div class="card-back-mark num">' + String(idx + 1).padStart(2, "0") + '</div>' +
              '<div class="card-back-label">IDOL CLUB</div>' +
            '</button>' +
            '<article class="flip-face flip-front">' +
              (watchUrl
                ? '<a class="wf-cover-link ar-wide" href="' + esc(watchUrl) + '" target="_blank" rel="noopener noreferrer" data-watch-id="' + esc(ep.id) + '">' + coverInner + '</a>'
                : '<div class="wf-cover-link ar-wide">' + coverInner + '</div>') +
              '<div class="wf-body">' +
                (watchUrl
                  ? '<a class="wf-title" href="' + esc(watchUrl) + '" target="_blank" rel="noopener noreferrer" data-watch-id="' + esc(ep.id) + '">' + titleSafe + '</a>'
                  : '<div class="wf-title">' + titleSafe + '</div>') +
                '<div class="wf-meta-row">' + srcBadge(ep.source_type) + '<span class="wf-up">' + uploaderSafe + '</span>' + (views ? '<span class="wf-views num">' + esc(views) + '</span>' : '') + '</div>' +
                '<div class="draw-actions">' + playIcon + favIcon + rateIcon + discardIcon + dislikeIcon + '</div>' +
              '</div>' +
            '</article>' +
          '</div>' +
        '</div>';
      }).join("") + '</div>';
    }

    const controlsHtml = '<div class="random-controls">' +
      (hasUnflipped ? '<button class="btn btn-ghost" id="flipAllBtn" type="button">全部翻开</button>' : '') +
      '<button class="btn btn-primary" id="redealBtn" type="button">' + ICONS.shuffle + '<span>再来一次</span></button>' +
    '</div>';

    return '<div class="view-wrap"><main class="page-body sub-page"><div class="random-stage">' +
      '<div class="random-head">' +
        '<h1 class="page-title">随机</h1>' +
        '<button class="picker-trigger' + (scope !== "ALL" ? " has-sel" : "") + '" style="height:34px" type="button" id="openRandomScopeDrawer">' +
          ICONS.grid + '<span>' + (scope === "ALL" ? "全部 21 团" : disp(scope)) + '</span>' + ICONS.chevron +
        '</button>' +
      '</div>' +
      gridHtml + deckDots + controlsHtml +
    '</div></main></div>';
  }

  function renderMine() {
    const ratingList = Object.entries(state.ratings || {});
    const tab = state.uiState.mineTab || "draws";
    const listMap = {
      draws: state.draws || [],
      viewed: state.viewed || [],
      favorites: state.favorites || [],
      discarded: state.discarded || []
    };
    const activeIds = listMap[tab] || [];

    const recordsHtml = activeIds.length === 0
      ? '<div class="empty-state" style="padding:24px 0">暂无记录</div>'
      : activeIds.slice().reverse().slice(0, 60).map(id => {
          const entry = epIndex.get(id);
          if (!entry) return "";
          const { ep, series, group } = entry;
          const url = resolveWatchUrl(ep);
          return '<div class="list-row">' +
            '<div class="list-main">' +
              '<div class="list-title">' + disp(ep.episode_title) + '</div>' +
              '<div class="list-sub">' + disp(group) + ' · ' + disp(series.series_name) + ' · ' + esc(epLabel(ep)) + '</div>' +
            '</div>' +
            '<div class="list-actions">' +
              (url ? '<a class="btn btn-ghost" style="height:30px;padding:0 11px;font-size:12px" href="' + esc(url) + '" target="_blank" rel="noopener noreferrer">观看</a>' : '') +
              '<button class="btn-rate' + (state.ratings[id] ? " active" : "") + '" style="height:30px;padding:0 10px" type="button" data-rate-id="' + esc(id) + '">' + ICONS.star + '<span>' + (state.ratings[id] ? (state.ratings[id].stars + '星') : '评分') + '</span></button>' +
              '<button class="btn" style="height:30px;padding:0 10px;font-size:12px" type="button" data-del-rec="' + tab + ':' + esc(id) + '">删除</button>' +
            '</div>' +
          '</div>';
        }).join("");

    const ratingCardsHtml = ratingList.length === 0
      ? '<div class="empty-state" style="padding:18px 0">暂无评分</div>'
      : ratingList.map(([id, r]) => {
          const starSvg = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" class="on"><path d="M12 3.5l2.7 5.5 6.1.9-4.4 4.3 1 6.1L12 17.4 6.6 20.3l1-6.1-4.4-4.3 6.1-.9L12 3.5z"/></svg>';
          const starOffSvg = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" class="off"><path d="M12 3.5l2.7 5.5 6.1.9-4.4 4.3 1 6.1L12 17.4 6.6 20.3l1-6.1-4.4-4.3 6.1-.9L12 3.5z"/></svg>';
          const stars = starSvg.repeat(r.stars) + starOffSvg.repeat(5 - r.stars);
          const sName = disp(r.seriesName || "");
          const epNo = disp(r.episodeNo || "");
          const cmt = r.comment ? disp(r.comment) : "";
          return '<div class="rating-card">' +
            '<div class="rating-head"><span>' + sName + ' · ' + epNo + '</span><span class="rating-stars" aria-label="' + r.stars + '星">' + stars + '</span></div>' +
            (cmt ? '<div class="rating-comment">' + cmt + '</div>' : '') +
            '<div style="text-align:right;margin-top:6px"><button class="btn" style="height:26px;padding:0 10px;font-size:11.5px" type="button" data-del-rating="' + esc(id) + '">删除</button></div>' +
          '</div>';
        }).join("");

    const disliked = Object.entries(state.groupInterest || {}).filter(([, w]) => typeof w === "number" && w < 1);
    const interestHtml = disliked.length === 0
      ? '<div class="empty-state" style="padding:14px 0">暂无</div>'
      : disliked.map(([gName, w]) =>
          '<div class="list-row"><div class="list-main"><div class="list-title">' + disp(gName) + '</div><div class="list-sub num">权重 ' + w.toFixed(2) + '</div></div><div class="list-actions"><button class="btn btn-ghost" style="height:30px;padding:0 12px;font-size:12px" type="button" data-restore-group="' + esc(gName) + '">恢复</button></div></div>'
        ).join("");

    return '<div class="view-wrap"><main class="page-body sub-page"><div class="mine-shell">' +
      '<div class="page-head"><h1 class="page-title">我的</h1></div>' +
      '<div class="stats-grid">' +
        '<div class="stat-box"><div class="stat-num num">' + (state.draws || []).length + '</div><div class="stat-label">抽卡次数</div></div>' +
        '<div class="stat-box"><div class="stat-num num">' + (state.favorites || []).length + '</div><div class="stat-label">收藏数</div></div>' +
        '<div class="stat-box"><div class="stat-num num">' + ratingList.length + '</div><div class="stat-label">已评分</div></div>' +
      '</div>' +
      '<section class="mine-card">' +
        '<div class="mine-card-head"><span class="mine-card-title">记录</span></div>' +
        '<div class="seg-tabs">' +
          '<button class="seg-tab' + (tab === "draws" ? " active" : "") + '" type="button" data-mine-tab="draws">抽到过 ' + (state.draws || []).length + '</button>' +
          '<button class="seg-tab' + (tab === "viewed" ? " active" : "") + '" type="button" data-mine-tab="viewed">观看过 ' + (state.viewed || []).length + '</button>' +
          '<button class="seg-tab' + (tab === "favorites" ? " active" : "") + '" type="button" data-mine-tab="favorites">收藏过 ' + (state.favorites || []).length + '</button>' +
          '<button class="seg-tab' + (tab === "discarded" ? " active" : "") + '" type="button" data-mine-tab="discarded">叉掉过 ' + (state.discarded || []).length + '</button>' +
        '</div>' +
        recordsHtml +
      '</section>' +
      '<section class="mine-card">' +
        '<div class="mine-card-head"><span class="mine-card-title">评分短评</span></div>' +
        ratingCardsHtml +
      '</section>' +
      '<section class="mine-card">' +
        '<div class="mine-card-head"><span class="mine-card-title">不感兴趣团体</span>' +
          (disliked.length ? '<button class="btn" style="height:28px;padding:0 11px;font-size:12px" type="button" id="resetWeightsBtn">重置权重</button>' : '') +
        '</div>' +
        interestHtml +
      '</section>' +
      '<section class="mine-card">' +
        '<div class="mine-card-head" style="margin-bottom:0"><span class="mine-card-title">开屏动画</span><button class="btn btn-ghost" style="height:32px;padding:0 13px" type="button" id="replaySplashBtn">重看开屏</button></div>' +
      '</section>' +
    '</div></main></div>';
  }

  // ===== Damped Pull-Down Bottom Sheet Gesture Helper =====
  function attachSheetDrag(panel, scrollEl, onClose) {
    if (!panel) return;
    let dragging = false;
    let startY = 0;
    let startTime = 0;
    let curDy = 0;
    let allowFromScroll = false;

    function getClientY(ev) {
      if (ev.touches && ev.touches[0]) return ev.touches[0].clientY;
      if (ev.changedTouches && ev.changedTouches[0]) return ev.changedTouches[0].clientY;
      return ev.clientY;
    }

    function onStart(ev) {
      if (window.innerWidth >= 720) return;
      const inScroll = scrollEl && scrollEl.contains(ev.target);
      if (inScroll) {
        if (scrollEl.scrollTop > 0) return;
        allowFromScroll = true;
      } else {
        allowFromScroll = false;
      }
      startY = getClientY(ev);
      startTime = Date.now();
      curDy = 0;
      dragging = true;
      panel.style.transition = "none";
    }

    function onMove(ev) {
      if (!dragging) return;
      const y = getClientY(ev);
      const rawDy = y - startY;
      if (allowFromScroll) {
        if (scrollEl && scrollEl.scrollTop > 0) {
          dragging = false;
          panel.style.transform = "";
          panel.style.transition = "";
          return;
        }
        if (rawDy <= 0) {
          curDy = 0;
          panel.style.transform = "";
          return;
        }
      }
      if (rawDy > 0) {
        curDy = rawDy;
        panel.style.transform = "translate3d(0, " + rawDy.toFixed(1) + "px, 0)";
        if (ev.cancelable) ev.preventDefault();
      } else {
        curDy = rawDy * 0.22;
        panel.style.transform = "translate3d(0, " + curDy.toFixed(1) + "px, 0)";
      }
    }

    function onEnd() {
      if (!dragging) return;
      dragging = false;
      const elapsed = Math.max(1, Date.now() - startTime);
      const velocity = curDy / elapsed;
      if (curDy > 88 || (curDy > 24 && velocity > 0.5)) {
        haptic();
        panel.style.transform = "";
        panel.style.transition = "";
        onClose();
      } else {
        panel.style.transition = "transform 0.26s var(--ease-spring-snappy)";
        panel.style.transform = "translate3d(0, 0, 0)";
        setTimeout(() => {
          if (!dragging) {
            panel.style.transform = "";
            panel.style.transition = "";
          }
        }, 270);
      }
      curDy = 0;
    }

    panel.addEventListener("touchstart", onStart, { passive: true });
    panel.addEventListener("touchmove", onMove, { passive: false });
    panel.addEventListener("touchend", onEnd, { passive: true });
    panel.addEventListener("touchcancel", onEnd, { passive: true });
  }

  // ===== Group & Series Drawer Engine =====
  let drawerMode = null;
  function openDrawer(mode) {
    drawerMode = mode;
    const mask = document.getElementById("drawerMask");
    const panel = mask ? mask.querySelector(".drawer-panel") : null;
    const titleEl = document.getElementById("drawerTitle");
    const bodyEl = document.getElementById("drawerScroll");
    if (!mask || !titleEl || !bodyEl) return;
    if (panel) { panel.style.transform = ""; panel.style.transition = ""; }

    if (mode === "homeGroup" || mode === "randomGroup") {
      const cur = mode === "homeGroup" ? (state.uiState.selectedGroup || "ALL") : (state.uiState.randomGroupScope || "ALL");
      const attr = mode === "homeGroup" ? "data-pick-group" : "data-pick-scope";
      titleEl.textContent = "选择团体";
      bodyEl.innerHTML =
        '<button class="drawer-all-btn' + (cur === "ALL" ? " active" : "") + '" type="button" ' + attr + '="ALL">全部 21 团</button>' +
        '<div class="drawer-grid">' + GROUP_META.map(gm =>
          '<button class="drawer-tile' + (cur === gm.name ? " active" : "") + '" type="button" ' + attr + '="' + esc(gm.name) + '">' +
            '<div class="drawer-tile-img"><img src="' + esc(gm.cover || PLACEHOLDER_SVG) + '" alt="' + disp(gm.name) + '" loading="lazy" referrerpolicy="no-referrer" onerror="this.onerror=null;this.src=\\'' + PLACEHOLDER_SVG + '\\'"></div>' +
            '<div class="drawer-tile-info">' +
              '<div class="drawer-tile-name">' + disp(gm.name) + '</div>' +
              '<div class="drawer-tile-sub num">' + gm.seriesCount + '系列 · ' + gm.epsCount + '集</div>' +
            '</div>' +
          '</button>'
        ).join("") + '</div>';
    } else if (mode === "series") {
      const gObj = allGroups.find(g => g.group_name === state.uiState.selectedGroup);
      if (!gObj) return;
      const curS = state.uiState.selectedSeries || "ALL";
      titleEl.textContent = stripEmoji(gObj.group_name) + " · 系列";
      bodyEl.innerHTML =
        '<div class="series-chip-grid">' +
          '<button class="series-chip-item' + (curS === "ALL" ? " active" : "") + '" type="button" data-pick-series="ALL">全部系列</button>' +
          gObj.series.map(s => {
            const lbl = stripEmoji(s.series_name) + (s.season ? " · " + stripEmoji(s.season).replace("Season ", "S") : "") + " (" + s.episodes.length + ")";
            return '<button class="series-chip-item' + (curS === s.series_key ? " active" : "") + '" type="button" data-pick-series="' + esc(s.series_key) + '">' + esc(lbl) + '</button>';
          }).join("") +
        '</div>';
    }
    bodyEl.scrollTop = 0;
    mask.classList.remove("hidden");
    syncScrollLock();
  }
  function closeDrawer() {
    const mask = document.getElementById("drawerMask");
    const panel = mask ? mask.querySelector(".drawer-panel") : null;
    if (panel) { panel.style.transform = ""; panel.style.transition = ""; }
    if (mask) mask.classList.add("hidden");
    drawerMode = null;
    syncScrollLock();
  }

  // ===== Feedback Bottom Sheet =====
  let feedbackCategory = "补充团综";
  let feedbackSubmitting = false;
  function openFeedbackSheet() {
    const mask = document.getElementById("feedbackMask");
    const sheet = mask ? mask.querySelector(".feedback-sheet") : null;
    const scrollEl = document.getElementById("feedbackScroll");
    if (!mask) return;
    if (sheet) { sheet.style.transform = ""; sheet.style.transition = ""; }
    if (scrollEl) scrollEl.scrollTop = 0;
    document.querySelectorAll("#feedbackTags .feedback-tag").forEach(btn => {
      btn.classList.toggle("active", btn.getAttribute("data-fb-cat") === feedbackCategory);
    });
    mask.classList.remove("hidden");
    syncScrollLock();
  }
  function closeFeedbackSheet() {
    const mask = document.getElementById("feedbackMask");
    const sheet = mask ? mask.querySelector(".feedback-sheet") : null;
    if (sheet) { sheet.style.transform = ""; sheet.style.transition = ""; }
    if (mask) mask.classList.add("hidden");
    syncScrollLock();
  }
  async function submitFeedback() {
    if (feedbackSubmitting) return;
    const msgEl = document.getElementById("feedbackMessage");
    const contactEl = document.getElementById("feedbackContact");
    const btnEl = document.getElementById("feedbackSubmitBtn");
    if (!msgEl || !btnEl) return;
    const message = msgEl.value.trim();
    const contact = contactEl ? contactEl.value.trim() : "";
    if (message.length < 2) {
      showToast("请至少输入 2 个字");
      msgEl.focus();
      return;
    }
    feedbackSubmitting = true;
    btnEl.disabled = true;
    btnEl.textContent = "提交中...";
    try {
      const res = await fetch("/api/feedback", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          category: feedbackCategory,
          message,
          contact,
          pageRoute: state.uiState.activeRoute || "home"
        })
      });
      if (!res.ok) {
        let errText = "提交失败，请稍后重试";
        try {
          const j = await res.json();
          if (res.status === 429) errText = "提交过于频繁，请稍后再试";
          else if (j && j.error && typeof j.error === "string") errText = "提交失败：" + j.error;
        } catch {}
        showToast(errText);
        return;
      }
      msgEl.value = "";
      if (contactEl) contactEl.value = "";
      haptic();
      closeFeedbackSheet();
      showToast("感谢反馈，已收到");
    } catch {
      showToast("网络异常，请稍后重试");
    } finally {
      feedbackSubmitting = false;
      btnEl.disabled = false;
      btnEl.textContent = "提交反馈";
    }
  }

  function renderNav() {
    const r = state.uiState.activeRoute || "home";
    const items = [
      { id: "home", label: "主页", icon: ICONS.home },
      { id: "favorites", label: "收藏", icon: ICONS.heart },
      { id: "random", label: "随机", icon: ICONS.cards },
      { id: "mine", label: "我的", icon: ICONS.user }
    ];
    const deskEl = document.getElementById("deskNav");
    if (deskEl) deskEl.innerHTML = items.map(it => '<button class="desk-nav-btn' + (r === it.id ? " active" : "") + '" type="button" data-route="' + it.id + '">' + it.icon + '<span>' + it.label + '</span></button>').join("");
    const dockEl = document.getElementById("bottomDock");
    if (dockEl) dockEl.innerHTML = items.map(it => '<button class="nav-btn' + (r === it.id ? " active" : "") + '" type="button" data-route="' + it.id + '">' + it.icon + '<span>' + it.label + '</span></button>').join("");
    document.querySelectorAll("[data-theme-toggle]").forEach(btn => {
      btn.innerHTML = state.theme === "dark" ? ICONS.sun : ICONS.moon;
      btn.setAttribute("aria-label", state.theme === "dark" ? "切换浅色模式" : "切换深色模式");
    });
  }

  let lastColCount = getWaterfallCols();
  function render() {
    const app = document.getElementById("app");
    if (!app) return;
    const r = state.uiState.activeRoute || "home";
    if (r === "home") app.innerHTML = renderHome();
    else if (r === "favorites") app.innerHTML = renderFavorites();
    else if (r === "random") app.innerHTML = renderRandom();
    else app.innerHTML = renderMine();
    renderNav();
  }

  let ratingEpId = null, ratingStars = 5;
  function openRatingModal(epId) {
    const entry = epIndex.get(epId);
    if (!entry) return;
    ratingEpId = epId;
    const prev = state.ratings[epId];
    ratingStars = prev ? prev.stars : 5;
    document.getElementById("rateModalSub").textContent = stripEmoji(entry.series.series_name) + " · " + epLabel(entry.ep);
    document.getElementById("rateCommentInput").value = prev ? (prev.comment || "") : "";
    updateStarPicker();
    document.getElementById("rateModal").classList.remove("hidden");
    syncScrollLock();
  }
  function closeRatingModal() {
    const m = document.getElementById("rateModal");
    if (m) m.classList.add("hidden");
    ratingEpId = null;
    syncScrollLock();
  }
  function updateStarPicker() {
    document.querySelectorAll("#starPicker .star-btn").forEach(btn => btn.classList.toggle("on", Number(btn.getAttribute("data-star")) <= ratingStars));
  }

  // ===== Safe-Halo Zero-Overlap Splash Word Layout =====
  let splashTimer = null;
  let lastSplashSize = "";

  function boxIntersects(a, b, pad) {
    return !(a.right + pad <= b.left || a.left - pad >= b.right || a.bottom + pad <= b.top || a.top - pad >= b.bottom);
  }

  function buildSplashCloud(forceRebuild) {
    const cloud = document.getElementById("splashCloud");
    if (!cloud) return;
    const vw = window.innerWidth || 375;
    const vh = window.innerHeight || 812;
    const key = vw + "x" + vh;
    if (!forceRebuild && cloud.childElementCount > 0 && lastSplashSize === key) return;
    lastSplashSize = key;
    cloud.innerHTML = "";

    const isMobile = vw < 640;
    const cx = vw / 2;
    const cy = vh / 2;
    const haloSize = isMobile ? 244 : 292;
    const haloBox = {
      left: cx - haloSize / 2,
      right: cx + haloSize / 2,
      top: cy - haloSize / 2,
      bottom: cy + haloSize / 2
    };
    const skipBox = {
      left: cx - 120,
      right: cx + 120,
      top: vh - 110,
      bottom: vh
    };

    const groupWords = allGroups.map(g => stripEmoji(g.group_name));
    const placed = [];

    if (isMobile) {
      // Measure all 21 group spans cleanly inside cloud first
      const nodes = groupWords.map((word, i) => {
        const span = document.createElement("span");
        span.className = "splash-word" + (i % 3 === 2 ? " depth-back" : "");
        span.textContent = word;
        span.style.fontSize = (i % 3 === 0 ? 11.5 : (i % 3 === 1 ? 11 : 10.5)) + "px";
        span.style.opacity = (i % 3 === 0 ? 0.44 : (i % 3 === 1 ? 0.34 : 0.24)).toString();
        span.style.maxWidth = Math.min(138, vw - 24) + "px";
        span.style.overflow = "hidden";
        span.style.textOverflow = "ellipsis";
        span.style.left = "0px";
        span.style.top = "-200px";
        span.style.setProperty("--dur", (4.0 + (i % 4) * 0.65) + "s");
        span.style.setProperty("--delay", ((i % 5) * -0.45) + "s");
        cloud.appendChild(span);
        return { span, w: Math.ceil(span.offsetWidth), h: Math.ceil(span.offsetHeight), word };
      });

      // Pairwise interleave long & short words so every band fits cleanly within [8, vw - 8]
      const sorted = nodes.slice().sort((a, b) => b.w - a.w);
      const upperTopMin = 24;
      const upperBotMax = Math.max(upperTopMin + 130, haloBox.top - 12);
      const lowerTopMin = Math.min(vh - 150, haloBox.bottom + 12);
      const lowerBotMax = vh - 114;

      const bands = [];
      const upperRows = 5;
      const lowerRows = 4;
      for (let r = 0; r < upperRows; r++) {
        const y = Math.round(upperTopMin + (r / Math.max(1, upperRows - 1)) * (upperBotMax - upperTopMin - 18));
        bands.push({ y, items: [], usedW: 0 });
      }
      for (let r = 0; r < lowerRows; r++) {
        const y = Math.round(lowerTopMin + (r / Math.max(1, lowerRows - 1)) * (lowerBotMax - lowerTopMin - 18));
        bands.push({ y, items: [], usedW: 0 });
      }

      // Greedy balanced bin-packing into the 9 horizontal bands
      for (const item of sorted) {
        let bestBand = null;
        let bestScore = Infinity;
        for (let bIdx = 0; bIdx < bands.length; bIdx++) {
          const b = bands[bIdx];
          if (b.items.length >= 3) continue;
          const nextW = b.usedW + item.w + (b.items.length ? 16 : 0);
          if (nextW > vw - 20) continue;
          const score = b.items.length * 100 + b.usedW;
          if (score < bestScore) { bestScore = score; bestBand = b; }
        }
        if (!bestBand) bestBand = bands.slice().sort((a, b) => a.usedW - b.usedW)[0];
        bestBand.items.push(item);
        bestBand.usedW += item.w + (bestBand.items.length > 1 ? 16 : 0);
      }

      // Position each band with staggered horizontal rhythm & verify zero overlap
      bands.forEach((b, bIdx) => {
        if (!b.items.length) return;
        const n = b.items.length;
        const totalItemW = b.items.reduce((acc, it) => acc + it.w, 0);
        const availW = vw - 20;
        const gap = n > 1 ? Math.max(12, Math.min(28, Math.floor((availW - totalItemW) / (n + 1)))) : 0;
        const groupW = totalItemW + gap * Math.max(0, n - 1);
        const stagger = (bIdx % 2 === 0 ? -10 : 10);
        let x = Math.round((vw - groupW) / 2 + stagger);
        x = Math.max(10, Math.min(vw - 10 - groupW, x));

        for (const it of b.items) {
          let fx = Math.max(10, Math.min(vw - 10 - it.w, x));
          let fy = b.y + ((bIdx + fx) % 2 === 0 ? -2 : 2);
          let box = { left: fx, right: fx + it.w, top: fy, bottom: fy + it.h };
          if (boxIntersects(box, haloBox, 8) || boxIntersects(box, skipBox, 8) || placed.some(p => boxIntersects(box, p, 8))) {
            // Find nearest non-colliding horizontal slot in same band
            for (let tryX = 10; tryX <= vw - 10 - it.w; tryX += 8) {
              const cand = { left: tryX, right: tryX + it.w, top: fy, bottom: fy + it.h };
              if (!boxIntersects(cand, haloBox, 8) && !boxIntersects(cand, skipBox, 8) && !placed.some(p => boxIntersects(cand, p, 8))) {
                box = cand;
                fx = tryX;
                break;
              }
            }
          }
          it.span.style.left = fx + "px";
          it.span.style.top = fy + "px";
          placed.push(box);
          x = fx + it.w + gap;
        }
      });
    } else {
      // Desktop / Tablet: concentric staggered safe tracks around central Safe Halo
      const featuredSeries = ["WHAT? DOOR!", "WE RIIZE", "TWS:CLUB", "LASSGO PLAVE", "ZBTV", "Go ONE!!!", "REAL NEXZ", "WISH BAKERY"];
      const allWords = groupWords.concat(vw >= 1000 ? featuredSeries : []);
      allWords.forEach((word, i) => {
        const isBack = i >= groupWords.length;
        const span = document.createElement("span");
        span.className = "splash-word" + (isBack ? " depth-back" : "");
        span.textContent = word;
        span.style.fontSize = (isBack ? (11 + (i % 3)) : (12 + (i % 4) * 1.1)) + "px";
        span.style.opacity = (isBack ? (0.18 + (i % 3) * 0.04) : (0.28 + (i % 4) * 0.07)).toFixed(2);
        span.style.left = "0px";
        span.style.top = "-200px";
        span.style.setProperty("--dur", (4.0 + (i % 4) * 0.7) + "s");
        span.style.setProperty("--delay", ((i % 5) * -0.45) + "s");
        cloud.appendChild(span);

        const w = Math.ceil(span.offsetWidth);
        const h = Math.ceil(span.offsetHeight);
        const ring = i % 3;
        const baseAngle = (i / allWords.length) * Math.PI * 2 + (ring * 0.35);
        let placedBox = null;

        for (let rStep = 0; rStep < 10 && !placedBox; rStep++) {
          for (let aStep = 0; aStep < 12 && !placedBox; aStep++) {
            const angle = baseAngle + (aStep % 2 === 0 ? aStep * 0.14 : -aStep * 0.14);
            const rx = Math.min(vw * 0.42, (haloSize * 0.68) + ring * 88 + rStep * 36);
            const ry = Math.min(vh * 0.42, (haloSize * 0.64) + ring * 64 + rStep * 28);
            const px = Math.round(Math.max(16, Math.min(vw - 16 - w, cx + Math.cos(angle) * rx - w / 2)));
            const py = Math.round(Math.max(20, Math.min(vh - 24 - h, cy + Math.sin(angle) * ry - h / 2)));
            const cand = { left: px, right: px + w, top: py, bottom: py + h };
            if (!boxIntersects(cand, haloBox, 12) && !boxIntersects(cand, skipBox, 12) && !placed.some(p => boxIntersects(cand, p, 12))) {
              placedBox = cand;
            }
          }
        }
        if (placedBox) {
          span.style.left = placedBox.left + "px";
          span.style.top = placedBox.top + "px";
          placed.push(placedBox);
        } else {
          span.remove();
        }
      });
    }
  }

  function hideSplash() {
    clearTimeout(splashTimer);
    splashTimer = null;
    const el = document.getElementById("splash");
    if (el) el.classList.add("hidden");
    if (!state.splashSeen) { state.splashSeen = true; saveState(); }
    syncScrollLock();
  }
  function showSplash(force) {
    const el = document.getElementById("splash");
    if (!el) return;
    if (!force && state.splashSeen) {
      el.classList.add("hidden");
      syncScrollLock();
      return;
    }
    el.classList.remove("hidden");
    syncScrollLock();
    buildSplashCloud(true);
    clearTimeout(splashTimer);
    const reduced = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    splashTimer = setTimeout(hideSplash, reduced && !force ? 600 : 2200);
  }

  window.addEventListener("resize", () => {
    const c = getWaterfallCols();
    if (c !== lastColCount) {
      lastColCount = c;
      if (state.uiState.activeRoute === "home" || state.uiState.activeRoute === "favorites") render();
    }
    const splashEl = document.getElementById("splash");
    if (splashEl && !splashEl.classList.contains("hidden")) {
      buildSplashCloud(true);
    }
  });

  window.addEventListener("scroll", () => {
    const btt = document.getElementById("bttBtn");
    if (btt) btt.classList.toggle("show", window.scrollY > 560);
  }, { passive: true });

  document.addEventListener("scroll", (e) => {
    const el = e.target;
    if (!el || !el.classList || !el.classList.contains("card-grid")) return;
    const slot = el.querySelector(".draw-slot");
    if (!slot) return;
    const dots = document.querySelectorAll(".deck-dots span");
    if (!dots.length) return;
    const idx = Math.max(0, Math.min(dots.length - 1, Math.round(el.scrollLeft / (slot.offsetWidth + 12))));
    dots.forEach((d, i) => d.classList.toggle("active", i === idx));
  }, true);

  document.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      if (state.uiState.activeRoute !== "home") { state.uiState.activeRoute = "home"; saveState(); render(); }
      const inp = document.getElementById("searchInput");
      if (inp) { inp.focus(); inp.select(); }
    } else if (e.key === "Escape") {
      closeRatingModal();
      closeDrawer();
      closeFeedbackSheet();
    }
  });

  // Swipe-up dismissal on #splash
  (function bindSplashSwipe() {
    const splashEl = document.getElementById("splash");
    if (!splashEl) return;
    let startY = null;
    splashEl.addEventListener("touchstart", (e) => {
      if (e.touches && e.touches[0]) startY = e.touches[0].clientY;
    }, { passive: true });
    splashEl.addEventListener("touchend", (e) => {
      if (startY !== null && e.changedTouches && e.changedTouches[0]) {
        const dy = e.changedTouches[0].clientY - startY;
        startY = null;
        if (dy <= -36) hideSplash();
      }
    }, { passive: true });
  })();

  // Attach damped pull-down gestures to both sheets
  attachSheetDrag(
    document.querySelector("#drawerMask .drawer-panel"),
    document.getElementById("drawerScroll"),
    closeDrawer
  );
  attachSheetDrag(
    document.querySelector("#feedbackMask .feedback-sheet"),
    document.getElementById("feedbackScroll"),
    closeFeedbackSheet
  );

  document.addEventListener("click", (e) => {
    const t = e.target;

    if (t.closest("#bttBtn")) { window.scrollTo({ top: 0, behavior: "smooth" }); return; }
    if (t.closest("[data-theme-toggle]")) { state.theme = state.theme === "dark" ? "light" : "dark"; applyTheme(); saveState(); renderNav(); return; }
    if (t.closest("#splashSkip") || t.closest("#splash")) { hideSplash(); return; }
    if (t.closest("#nextSpotlightBtn")) { spotlightIdx = (spotlightIdx + 1) % Math.max(1, SPOTLIGHT_POOL.length); render(); return; }

    if (t.closest("#openGroupDrawer")) { openDrawer("homeGroup"); return; }
    if (t.closest("#openRandomScopeDrawer")) { openDrawer("randomGroup"); return; }
    if (t.closest("#openSeriesDrawer")) { openDrawer("series"); return; }
    if (t.closest("#drawerClose") || t.id === "drawerMask") { closeDrawer(); return; }

    if (t.closest("#openFeedbackFromBanner") || t.closest("#feedbackEntryBtn")) { openFeedbackSheet(); return; }
    if (t.closest("#dismissAnnouncementBtn")) {
      state.uiState.announcementDismissed = true;
      saveState(); render(); return;
    }
    if (t.closest("#feedbackClose") || t.closest("#feedbackCancelBtn") || t.id === "feedbackMask") { closeFeedbackSheet(); return; }
    const fbTag = t.closest("[data-fb-cat]");
    if (fbTag) {
      feedbackCategory = fbTag.getAttribute("data-fb-cat") || "其他";
      document.querySelectorAll("#feedbackTags .feedback-tag").forEach(btn => {
        btn.classList.toggle("active", btn.getAttribute("data-fb-cat") === feedbackCategory);
      });
      return;
    }
    if (t.closest("#feedbackSubmitBtn")) { submitFeedback(); return; }

    const pickGroup = t.closest("[data-pick-group]");
    if (pickGroup) {
      state.uiState.selectedGroup = pickGroup.getAttribute("data-pick-group") || "ALL";
      state.uiState.selectedSeries = "ALL";
      state.uiState.feedLimit = 36;
      closeDrawer(); saveState(); render(); window.scrollTo({ top: 0, behavior: "smooth" }); return;
    }
    const pickSeries = t.closest("[data-pick-series]");
    if (pickSeries) {
      const sk = pickSeries.getAttribute("data-pick-series") || "ALL";
      state.uiState.selectedSeries = sk;
      if (sk !== "ALL") state.uiState.expandedSeries[sk] = true;
      state.uiState.feedLimit = 48;
      closeDrawer(); saveState(); render();
      if (sk !== "ALL" && state.uiState.homeViewMode === "series") {
        const sec = document.getElementById("sec-" + sk);
        if (sec) sec.scrollIntoView({ behavior: "smooth", block: "start" });
      }
      return;
    }
    const pickScope = t.closest("[data-pick-scope]");
    if (pickScope) {
      state.uiState.randomGroupScope = pickScope.getAttribute("data-pick-scope") || "ALL";
      state.uiState.randomHand = buildNewHand();
      closeDrawer(); saveState(); render(); return;
    }

    const homeModeBtn = t.closest("[data-home-mode]");
    if (homeModeBtn) { state.uiState.homeViewMode = homeModeBtn.getAttribute("data-home-mode"); saveState(); render(); return; }

    const routeBtn = t.closest("[data-route]");
    if (routeBtn) { state.uiState.activeRoute = routeBtn.getAttribute("data-route"); saveState(); render(); window.scrollTo({ top: 0, behavior: "instant" }); return; }

    const sortBtn = t.closest("[data-sort]");
    if (sortBtn) { state.uiState.sortBy = sortBtn.getAttribute("data-sort"); saveState(); render(); return; }

    if (t.closest("#officialToggle")) { state.uiState.officialOnly = !state.uiState.officialOnly; saveState(); render(); return; }
    if (t.closest("#searchClear")) { state.uiState.searchQuery = ""; saveState(); render(); return; }
    if (t.closest("#loadMoreFeedBtn")) { state.uiState.feedLimit = (state.uiState.feedLimit || 36) + 36; saveState(); render(); return; }

    const togSeries = t.closest("[data-toggle-series]");
    if (togSeries) { const k = togSeries.getAttribute("data-toggle-series"); state.uiState.expandedSeries[k] = !state.uiState.expandedSeries[k]; saveState(); render(); return; }
    const moreBtn = t.closest("[data-more-series]");
    if (moreBtn) { const k = moreBtn.getAttribute("data-more-series"); state.uiState.seriesLimit[k] = (state.uiState.seriesLimit[k] || 24) + 24; saveState(); render(); return; }
    const allBtn = t.closest("[data-all-series]");
    if (allBtn) { const k = allBtn.getAttribute("data-all-series"); state.uiState.seriesLimit[k] = 9999; saveState(); render(); return; }

    const watchLink = t.closest("[data-watch-id]");
    if (watchLink) {
      const id = watchLink.getAttribute("data-watch-id");
      if (id) { state.viewed = (state.viewed || []).filter(x => x !== id); state.viewed.push(id); saveState(); }
      return;
    }

    const favBtn = t.closest("[data-fav-id]");
    if (favBtn) {
      const id = favBtn.getAttribute("data-fav-id");
      const idx = state.favorites.indexOf(id);
      if (idx >= 0) { state.favorites.splice(idx, 1); showToast("已取消收藏"); }
      else { state.favorites.push(id); showToast("已加入收藏"); }
      haptic();
      saveState();
      if (state.uiState.activeRoute === "random" || state.uiState.activeRoute === "home") {
        favBtn.classList.toggle("active", idx < 0);
      } else { render(); }
      return;
    }

    const rateBtn = t.closest("[data-rate-id]");
    if (rateBtn) { openRatingModal(rateBtn.getAttribute("data-rate-id")); return; }
    const starBtn = t.closest("#starPicker .star-btn");
    if (starBtn) { ratingStars = Number(starBtn.getAttribute("data-star")); updateStarPicker(); return; }
    if (t.closest("#rateCancelBtn") || t.id === "rateModal") { closeRatingModal(); return; }
    if (t.closest("#rateSaveBtn")) {
      if (ratingEpId) {
        const entry = epIndex.get(ratingEpId);
        if (entry) {
          state.ratings[ratingEpId] = {
            stars: ratingStars,
            comment: document.getElementById("rateCommentInput").value.trim(),
            seriesName: stripEmoji(entry.series.series_name),
            episodeNo: epLabel(entry.ep),
            updatedAt: new Date().toISOString()
          };
          haptic();
          saveState(); showToast("已保存评分");
        }
      }
      closeRatingModal(); render(); return;
    }

    const flipBtn = t.closest("[data-flip-id]");
    if (flipBtn) {
      const id = flipBtn.getAttribute("data-flip-id");
      const card = (state.uiState.randomHand || []).find(c => c.id === id);
      if (card && !card.flipped) {
        card.flipped = true;
        if (!state.draws.includes(id)) state.draws.push(id);
        haptic();
        saveState();
        const slot = flipBtn.closest(".draw-slot");
        if (slot) slot.classList.add("is-flipped");
        const hasMore = (state.uiState.randomHand || []).some(c => !c.discarded && !c.flipped);
        if (!hasMore) {
          const fb = document.getElementById("flipAllBtn");
          if (fb) fb.style.display = "none";
        }
      }
      return;
    }
    if (t.closest("#flipAllBtn")) {
      for (const c of (state.uiState.randomHand || [])) {
        if (!c.discarded && !c.flipped) { c.flipped = true; if (!state.draws.includes(c.id)) state.draws.push(c.id); }
      }
      haptic();
      saveState();
      document.querySelectorAll(".draw-slot:not(.is-flipped)").forEach(el => el.classList.add("is-flipped"));
      const btn = document.getElementById("flipAllBtn");
      if (btn) btn.style.display = "none";
      return;
    }
    if (t.closest("#redealBtn")) {
      const prev = (state.uiState.randomHand || []).filter(c => c.flipped).map(c => c.id);
      if (prev.length) state.uiState.lastRoundFlipped = prev;
      state.uiState.randomHand = buildNewHand();
      haptic();
      saveState(); render(); return;
    }

    const discardBtn = t.closest("[data-discard-id]");
    if (discardBtn) {
      const id = discardBtn.getAttribute("data-discard-id");
      const card = (state.uiState.randomHand || []).find(c => c.id === id);
      if (card) card.discarded = true;
      if (!state.discarded.includes(id)) state.discarded.push(id);
      haptic();
      saveState();
      const slot = discardBtn.closest(".draw-slot");
      if (slot) {
        slot.classList.add("is-discarding");
        const dots = document.querySelector(".deck-dots");
        if (dots && dots.lastElementChild) dots.lastElementChild.remove();
        setTimeout(() => { slot.remove(); if (!document.querySelector(".draw-slot")) render(); }, 270);
      }
      return;
    }
    const dislikeBtn = t.closest("[data-dislike-group]");
    if (dislikeBtn) {
      const gName = dislikeBtn.getAttribute("data-dislike-group");
      state.groupInterest[gName] = Math.max(0.1, Number((getGroupWeight(gName) * 0.5).toFixed(3)));
      haptic();
      saveState(); showToast("已减少推荐 " + stripEmoji(gName)); return;
    }

    const mineTab = t.closest("[data-mine-tab]");
    if (mineTab) { state.uiState.mineTab = mineTab.getAttribute("data-mine-tab"); saveState(); render(); return; }
    const delRec = t.closest("[data-del-rec]");
    if (delRec) {
      const [tabName, id] = delRec.getAttribute("data-del-rec").split(":");
      if (Array.isArray(state[tabName])) { state[tabName] = state[tabName].filter(x => x !== id); saveState(); render(); }
      return;
    }
    const delRating = t.closest("[data-del-rating]");
    if (delRating) { delete state.ratings[delRating.getAttribute("data-del-rating")]; saveState(); render(); return; }
    const restoreBtn = t.closest("[data-restore-group]");
    if (restoreBtn) { delete state.groupInterest[restoreBtn.getAttribute("data-restore-group")]; saveState(); render(); showToast("已恢复推荐权重"); return; }
    if (t.closest("#resetWeightsBtn")) { state.groupInterest = {}; saveState(); render(); showToast("已重置全部权重"); return; }
    if (t.closest("#replaySplashBtn")) { state.splashSeen = false; saveState(); showSplash(true); return; }
  });

  let searchTimer = null;
  document.addEventListener("input", (e) => {
    if (e.target && e.target.id === "searchInput") {
      const val = e.target.value;
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        state.uiState.searchQuery = val;
        saveState(); render();
        const inp = document.getElementById("searchInput");
        if (inp) { inp.focus(); inp.setSelectionRange(val.length, val.length); }
      }, 140);
    }
  });

  render();
  showSplash(false);
})();
`;

const HTML = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="referrer" content="no-referrer">
<title>IDOL CLUB</title>
<style>${CSS}</style>
</head>
<body>
<div id="splash" class="hidden" aria-label="开屏动画">
  <div id="splashCloud" class="splash-cloud"></div>
  <div class="splash-halo"></div>
  <div class="splash-orb-wrap">
    <div class="orb-ring"></div>
    <div class="orb-core">
      <span class="orb-brand-top">IDOL</span>
      <span class="orb-brand-bot">CLUB</span>
    </div>
  </div>
  <button id="splashSkip" class="splash-skip" type="button">跳过</button>
</div>

<header class="global-nav">
  <div class="global-nav-inner">
    <nav id="deskNav" class="desk-nav" aria-label="主导航"></nav>
    <div class="nav-right">
      <button id="themeToggle" class="theme-btn" type="button" data-theme-toggle aria-label="切换主题"></button>
    </div>
  </div>
</header>

<div id="app" class="app-shell"></div>

<button id="bttBtn" class="btt-btn" type="button" aria-label="返回顶部" title="返回顶部"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5M5 12l7-7 7 7"/></svg></button>

<div class="bottom-dock-wrap">
  <nav id="bottomDock" class="bottom-dock" aria-label="移动导航"></nav>
</div>

<div id="drawerMask" class="drawer-mask hidden" role="dialog" aria-modal="true" aria-label="选择筛选">
  <div class="drawer-panel">
    <div class="drawer-handle"></div>
    <div class="drawer-head">
      <span id="drawerTitle" class="drawer-title">选择团体</span>
      <button id="drawerClose" class="drawer-close" type="button" aria-label="关闭"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/></svg></button>
    </div>
    <div id="drawerScroll" class="drawer-scroll"></div>
  </div>
</div>

<div id="feedbackMask" class="feedback-mask hidden" role="dialog" aria-modal="true" aria-label="意见反馈">
  <div class="feedback-sheet">
    <div class="drawer-handle"></div>
    <div class="drawer-head">
      <span class="drawer-title">意见反馈</span>
      <button id="feedbackClose" class="drawer-close" type="button" aria-label="关闭"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/></svg></button>
    </div>
    <div id="feedbackScroll" class="feedback-scroll">
      <div id="feedbackTags" class="feedback-tags">
        <button class="feedback-tag active" type="button" data-fb-cat="补充团综">补充团综</button>
        <button class="feedback-tag" type="button" data-fb-cat="链接异常">链接异常</button>
        <button class="feedback-tag" type="button" data-fb-cat="界面建议">界面建议</button>
        <button class="feedback-tag" type="button" data-fb-cat="其他">其他</button>
      </div>
      <textarea id="feedbackMessage" class="feedback-textarea" maxlength="500" placeholder="写下你想看的团综或改进建议..."></textarea>
      <input id="feedbackContact" class="feedback-input" type="text" maxlength="80" placeholder="联系方式（选填）">
      <div class="feedback-actions">
        <button id="feedbackCancelBtn" class="btn" type="button">取消</button>
        <button id="feedbackSubmitBtn" class="btn btn-primary" type="button">提交反馈</button>
      </div>
    </div>
  </div>
</div>

<div id="rateModal" class="modal-mask hidden" role="dialog" aria-modal="true" aria-label="评分">
  <div class="modal-card">
    <div class="modal-title">评分与短评</div>
    <div id="rateModalSub" class="modal-sub"></div>
    <div id="starPicker" class="star-picker">
      <button class="star-btn" type="button" data-star="1" aria-label="1星"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3.5l2.7 5.5 6.1.9-4.4 4.3 1 6.1L12 17.4 6.6 20.3l1-6.1-4.4-4.3 6.1-.9L12 3.5z"/></svg></button>
      <button class="star-btn" type="button" data-star="2" aria-label="2星"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3.5l2.7 5.5 6.1.9-4.4 4.3 1 6.1L12 17.4 6.6 20.3l1-6.1-4.4-4.3 6.1-.9L12 3.5z"/></svg></button>
      <button class="star-btn" type="button" data-star="3" aria-label="3星"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3.5l2.7 5.5 6.1.9-4.4 4.3 1 6.1L12 17.4 6.6 20.3l1-6.1-4.4-4.3 6.1-.9L12 3.5z"/></svg></button>
      <button class="star-btn" type="button" data-star="4" aria-label="4星"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3.5l2.7 5.5 6.1.9-4.4 4.3 1 6.1L12 17.4 6.6 20.3l1-6.1-4.4-4.3 6.1-.9L12 3.5z"/></svg></button>
      <button class="star-btn" type="button" data-star="5" aria-label="5星"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3.5l2.7 5.5 6.1.9-4.4 4.3 1 6.1L12 17.4 6.6 20.3l1-6.1-4.4-4.3 6.1-.9L12 3.5z"/></svg></button>
    </div>
    <input id="rateCommentInput" class="modal-input" type="text" maxlength="120" placeholder="写一句短评（选填）">
    <div class="modal-actions">
      <button id="rateCancelBtn" class="btn" type="button">取消</button>
      <button id="rateSaveBtn" class="btn btn-primary" type="button">保存</button>
    </div>
  </div>
</div>

<div id="toast" class="toast" role="status" aria-live="polite"></div>

<script>${JS}</script>
</body>
</html>`;

const report = auditHtml(HTML, metrics);
if (!report.auditPass) {
  console.error("AUDIT_FAILED:", JSON.stringify(report, null, 2));
  process.exit(1);
}

fs.writeFileSync(INDEX_PATH, HTML, "utf8");
console.log("IDOL CLUB V14 BUILT:", INDEX_PATH, "bytes:", Buffer.byteLength(HTML, "utf8"));
console.log("AUDIT:", JSON.stringify(report, null, 2));
