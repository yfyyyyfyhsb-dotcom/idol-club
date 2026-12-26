(async function biliPatchExport() {
  // 断点续抓：若中途触发风控停在第 N 个词，下次把 START_INDEX 改为 N 即可继续
  const START_INDEX = 0;
  const MAX_EXPAND_PER_KW = 3;
  const MIN_DELAY = 700;
  const MAX_DELAY = 1300;

  // 补漏 + 补断档专项关键词清单（覆盖未入库系列 + 明确缺集EP）
  const KEYWORDS = [
    // === 1. 未覆盖/漏网系列 ===
    "RE-PILOGUE ZEROBASEONE",
    "太阳的运动部 ZEROBASEONE",
    "ZEROBASEONE Pick",
    "ZEROBASEONE No.1 中字",
    "DAY 2WEEK ZEROBASEONE",
    "ZEROBASEONE 乡村度假 中字",
    "ZEROBASEONE All-Round Office",
    "韩文导航 ZEROBASEONE",
    "CORTIS 修学旅行 中字",
    "CORTIS 捉迷藏2",
    "TWS DOCUMENT 中字",
    "秘密基地TWS 中字",
    "TWS 一个屋檐下的关系",
    "TWS:NTARE 中字",
    "BOYNEXTDOOR Tomodachi Base 中字",
    "BOYNEXTDOOR 朋友基地 中字",
    "BOYNEXTDRAMA 中字",
    "RIIPLY RIIZE",
    "RIIZE VACATION 2 中字",
    "ON THE MAP NCT WISH",
    "PLAVE DIO 中字",
    "4SHOBOIZ SCENE DUMP LNGSHOT",
    "KickFlip 高中 中字",
    "KickFlip On Board",
    "Missing Boys CLOSE YOUR EYES",
    "CYECLE CLOSE YOUR EYES",
    "DICE CLOSE YOUR EYES",
    "CLOSE YOUR EYES DEBUT DOCUMENTARY",
    "Coocye CLOSE YOUR EYES",
    "偶像修炼会 完整版 中字",
    "ON YOUR ARTIST AHOF",
    "IDOL DKDK CLUB AHOF",
    "IDOL DKDK CLUB idntt",
    "EightOTwo EVNNE",
    "EVNNE TOUR 中字",
    "&TEAM CLUB EP 中字",
    "&AUDITION 中字",
    "D.U.N.K. &TEAM 中字",
    "&TEAM vs FANTASTICS 中字",
    "&DAY_OFF &TEAM",
    "ALD1ary ALPHA DRIVE ONE",
    "Behind the DRIVE ALPHA DRIVE ONE",
    "WHO IS THE BEAST ALPHA DRIVE ONE",
    "ALPHA DRIVE ONE ワンダフルデイズ",
    "Ditdit IDID",
    "DODO通信 IDID",
    "出差十五夜 Starship IDID",
    "MIIM AND2BLE",
    "AND2BLE 착한 어린이",
    "MiracleZ NEXZ 中字",
    "NEXZ カンパニー 中字",
    "NEXZ NOW 中字",
    "82MAJOR 캐치 온",
    "82LOG 82MAJOR",
    "S.S.M NO EXIT MODYSSEY",

    // === 2. 主力系列精准补断档 EP ===
    "TWS:CLUB EP.73",
    "WHAT DOOR BOYNEXTDOOR EP.15",
    "WHAT DOOR BOYNEXTDOOR EP.22",
    "WHAT DOOR BOYNEXTDOOR EP.51",
    "WITH BOYNEXTDOOR EP.6",
    "WITH BOYNEXTDOOR EP.7",
    "WITH BOYNEXTDOOR EP.14",
    "WE RIIZE EP.27",
    "WE RIIZE S2 EP.5",
    "WE RIIZE S2 EP.6",
    "WE RIIZE S2 EP.7",
    "WE RIIZE S2 EP.8",
    "Bucket RIIST EP.2",
    "RIIZE VACATION EP.2",
    "LASSGO PLAVE EP.12",
    "LASSGO PLAVE EP.13",
    "LASSGO PLAVE EP.24",
    "LASSGO PLAVE EP.25",
    "LASSGO PLAVE EP.26",
    "LASSGO PLAVE EP.27",
    "LASSGO PLAVE EP.28",
    "LASSGO PLAVE EP.30",
    "LASSGO PLAVE EP.32",
    "LASSGO PLAVE EP.33",
    "4SHOBOSHOW EP.22",
    "4SHOBOSHOW EP.25",
    "KickKick Original EP.7",
    "KickKick Original EP.8",
    "KickKick Original EP.9",
    "KickKick Original EP.10",
    "KickKick Original EP.11",
    "KickKick Original EP.12",
    "KickKick Original EP.13",
    "AHOF HOUR EP.9",
    "Go ONE &TEAM EP.8",
    "Go ONE &TEAM EP.13",
    "NALDID IDID EP.8",
    "REAL NEXZ EP.27",
    "REAL NEXZ EP.29",
    "REAL NEXZ EP.33",
    "REAL NEXZ EP.38",
    "REAL NEXZ EP.40",
    "REAL NEXZ EP.41",
    "REAL NEXZ EP.42",
    "REAL NEXZ EP.44",
    "REAL NEXZ EP.46",
    "REAL NEXZ EP.55",
    "REAL NEXZ EP.56",
    "REAL NEXZ EP.58",
    "REAL NEXZ EP.60",
    "CHICKEN.ZIP 82MAJOR EP.1",
    "ZBTVing EP.13"
  ];

  const EXCLUDE_RE = /预告|teaser|preview|highlight|切片|\bcut\b|二创|剪辑|react|反应|陪看|一起看|锐评|吐槽|饭拍|直拍|fancam|直播回放|live回放|练习室|dance practice|mv制作|fanchant|电台|radio|shorts|伪团综|粉丝自制|鬼畜|混剪|盘点|解说|解析|拉郎|安利|纯享|开箱|翻唱|翻跳|测评|入坑|考古/i;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const jitter = () => sleep(MIN_DELAY + Math.floor(Math.random() * (MAX_DELAY - MIN_DELAY)));
  const normCover = (p) => (!p ? "" : p.startsWith("//") ? "https:" + p : p.replace(/^http:\/\//, "https://"));
  const fmtDate = (ts) => (ts ? new Date(Number(ts) * 1000).toISOString().slice(0, 10) : "");
  const parseDur = (d) => {
    if (typeof d === "number") return d;
    const parts = String(d || "").split(":").map(Number);
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    return 0;
  };
  const extractEp = (t) => {
    const s = String(t || "");
    const m = s.match(/(?:\bep\.?\s*|第\s*|\be)(\d{1,3})\b/i) || s.match(/#(\d{1,3})\b/);
    return m ? Number(m[1]) : null;
  };

  async function api(url) {
    await jitter();
    const r = await fetch(url, { credentials: "include" });
    if (r.status === 403 || r.status === 412 || r.status === 429) {
      throw new Error("RISK_CONTROL: HTTP " + r.status);
    }
    const txt = await r.text();
    if (!txt.trim().startsWith("{")) {
      throw new Error("RISK_CONTROL: 非JSON响应");
    }
    const j = JSON.parse(txt);
    if (j.code === -352 || j.code === -412 || j.code === -401 || j.code === -403 || j.code === -799) {
      throw new Error("RISK_CONTROL: code " + j.code + " " + (j.message || ""));
    }
    return j;
  }

  const fetchedAt = new Date().toISOString();
  const results = [];
  const seenKey = new Set();
  const expandedSeasons = new Set();
  const expandedBvids = new Set();
  let stoppedAt = null;
  let riskStopped = false;

  function pushRow(row) {
    if (!row.bvid) return;
    if (EXCLUDE_RE.test((row.title || "") + " " + (row.page_title || ""))) return;
    if (row.duration > 0 && row.duration < 180) return;
    const pIdx = Number(row.page_index) || 1;
    const key = row.bvid + "#" + pIdx;
    if (seenKey.has(key)) return;
    seenKey.add(key);
    results.push({
      bvid: row.bvid,
      aid: Number(row.aid) || 0,
      cid: Number(row.cid) || 0,
      title: String(row.title || "").trim(),
      page_title: String(row.page_title || "").trim(),
      page_index: pIdx,
      episode_no: row.episode_no ?? extractEp(row.page_title || row.title),
      url: "https://www.bilibili.com/video/" + row.bvid + (pIdx > 1 ? "?p=" + pIdx : ""),
      up_name: String(row.up_name || "").trim(),
      up_mid: Number(row.up_mid) || 0,
      play_count: Number(row.play_count) || 0,
      cover_url: normCover(row.cover_url),
      collection_name: String(row.collection_name || "").trim(),
      duration: Number(row.duration) || 0,
      pubdate: row.pubdate || "",
      source_page_url: row.source_page_url || location.href,
      source_keyword: row.source_keyword || "",
      fetched_at: fetchedAt
    });
  }

  console.log(`[bili_export] 启动补漏+补断档搜索（共 ${KEYWORDS.length} 个词，从第 ${START_INDEX} 个开始）...`);

  for (let ki = START_INDEX; ki < KEYWORDS.length; ki++) {
    if (riskStopped) break;
    const kw = KEYWORDS[ki];
    const searchUrl = "https://search.bilibili.com/all?keyword=" + encodeURIComponent(kw);
    console.log(`[bili_export] (${ki + 1}/${KEYWORDS.length}) 搜索: ${kw}`);
    try {
      const sj = await api(`https://api.bilibili.com/x/web-interface/search/type?search_type=video&keyword=${encodeURIComponent(kw)}&order=click&page=1&page_size=15`);
      const hits = (sj?.data?.result || []).map((v) => ({
        bvid: v.bvid,
        aid: v.aid,
        title: (v.title || "").replace(/<[^>]+>/g, ""),
        up_name: v.author || "",
        up_mid: v.mid || 0,
        play_count: Number(v.play) || 0,
        cover_url: normCover(v.pic),
        duration: parseDur(v.duration),
        pubdate: fmtDate(v.pubdate)
      })).filter((v) => v.bvid && v.duration >= 180 && !EXCLUDE_RE.test(v.title));

      for (const h of hits) {
        pushRow({ ...h, page_index: 1, page_title: "", collection_name: "", source_page_url: searchUrl, source_keyword: kw });
      }

      let expanded = 0;
      for (const h of hits) {
        if (expanded >= MAX_EXPAND_PER_KW) break;
        if (expandedBvids.has(h.bvid)) continue;
        expandedBvids.add(h.bvid);
        expanded++;

        const vj = await api("https://api.bilibili.com/x/web-interface/view?bvid=" + encodeURIComponent(h.bvid));
        const d = vj?.data;
        if (!d) continue;
        const upName = d.owner?.name || h.up_name;
        const upMid = d.owner?.mid || h.up_mid;
        const colName = d.ugc_season?.title || "";

        if (Array.isArray(d.pages) && d.pages.length > 1) {
          for (const p of d.pages) {
            pushRow({
              bvid: d.bvid, aid: d.aid, cid: p.cid || 0, title: d.title,
              page_title: p.part || "", page_index: p.page,
              up_name: upName, up_mid: upMid, play_count: d.stat?.view || 0,
              cover_url: d.pic, collection_name: colName,
              duration: p.duration || 0, pubdate: fmtDate(d.pubdate),
              source_page_url: searchUrl, source_keyword: kw
            });
          }
        }

        const sid = d.ugc_season?.id;
        if (d.ugc_season?.sections && (!sid || !expandedSeasons.has(sid))) {
          if (sid) expandedSeasons.add(sid);
          for (const sec of d.ugc_season.sections) {
            for (const ep of (sec.episodes || [])) {
              const a = ep.arc || {};
              pushRow({
                bvid: ep.bvid, aid: ep.aid || a.aid || 0, cid: ep.cid || a.cid || 0,
                title: ep.title || a.title || "", page_title: "", page_index: 1,
                up_name: upName, up_mid: upMid, play_count: a.stat?.view || 0,
                cover_url: a.pic || d.pic, collection_name: colName,
                duration: a.duration || 0, pubdate: fmtDate(a.pubdate),
                source_page_url: searchUrl, source_keyword: kw
              });
            }
          }
        }
      }
    } catch (err) {
      if (String(err.message).startsWith("RISK_CONTROL")) {
        riskStopped = true;
        stoppedAt = ki;
        console.warn(`[bili_export] 第 ${ki} 个词(${kw})触发风控暂停 (${err.message})，下次把 START_INDEX 改为 ${ki}`);
        alert(`触发 B 站风控（停在第 ${ki} 个词：${kw}），即将导出已抓取的 ${results.length} 条记录。下次把 START_INDEX 改为 ${ki} 可续抓。`);
        break;
      }
      console.warn(`[bili_export] 跳过关键词 ${kw}:`, err.message);
    }
  }

  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const filename = `bilibili_export_patch_${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}.json`;
  const payload = {
    exported_at: now.toISOString(),
    mode: "patch_gap_search",
    start_index: START_INDEX,
    stopped_at: stoppedAt,
    risk_stopped: riskStopped,
    total_records: results.length,
    items: results
  };

  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);

  console.log("=== [bili_export] 补漏导出完成 ===", { filename, total_records: results.length, risk_stopped: riskStopped, stopped_at: stoppedAt });
})();
