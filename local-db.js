/* 文言备课典籍库 · 纯前端本地数据包引擎（sql.js + 本地目录读取，零后端依赖） */
(function () {
  "use strict";

  const GHCD_PATH = "T0/古代汉语词典/";
  const DICT_ORDER_SQL =
    "CASE volume WHEN '古汉语常用字字典' THEN 0 WHEN '古代汉语词典（第2版）' THEN 1 WHEN '王力古汉语字典' THEN 2 ELSE 3 END";
  const DICT_HEADWORD_SQL =
    "(dict_word=? OR dict_word_simp=? OR (dict_aliases != '' AND INSTR(dict_aliases, '|' || ? || '|') > 0))";
  const DICT_EXACT_LABELS = ["词头精确命中", "原库跳转命中", "关联词命中"];
  const T0_PAIR_SQL =
    "d.norm_title != '' AND t.norm_title = d.norm_title AND t.group_type IN ('文选', '教材', '待补占位')";
  const T0_PAIR_ORDER =
    "CASE t.group_type WHEN '文选' THEN 0 WHEN '教材' THEN 1 ELSE 2 END, t.path";
  const LESSON_ID_RE = /(L[123]-\d{3})/;
  const REPORTS_STORAGE_KEY = "wenyan_local_reports_v1";
  const IDB_NAME = "wenyan_static_store";
  const IDB_STORE = "handles";

  let sqlInitPromise = null;
  let db = null;
  let pngMap = new Map(); // filename -> File or FileSystemFileHandle
  let blobUrlCache = new Map(); // filename -> objectURL
  let folderReports = []; // read-only reports loaded from local folder/reports/*.json
  let currentDirName = "";
  let savedDirHandle = null;
  let onReadyCallbacks = [];

  function initSql() {
    if (!sqlInitPromise) {
      sqlInitPromise = window.initSqlJs({
        locateFile: (file) => `./vendor/${file}`,
      });
    }
    return sqlInitPromise;
  }

  // ---- IndexedDB persistence for FileSystemDirectoryHandle ----
  function openIdb() {
    return new Promise((resolve, reject) => {
      if (!window.indexedDB) return resolve(null);
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(IDB_STORE)) {
          req.result.createObjectStore(IDB_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    });
  }

  async function saveDirHandle(handle) {
    try {
      const idb = await openIdb();
      if (!idb) return;
      await new Promise((resolve) => {
        const tx = idb.transaction(IDB_STORE, "readwrite");
        tx.objectStore(IDB_STORE).put(handle, "dataDir");
        tx.oncomplete = resolve;
        tx.onerror = resolve;
      });
    } catch (_) {}
  }

  async function loadSavedDirHandle() {
    try {
      const idb = await openIdb();
      if (!idb) return null;
      return await new Promise((resolve) => {
        const tx = idb.transaction(IDB_STORE, "readonly");
        const req = tx.objectStore(IDB_STORE).get("dataDir");
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => resolve(null);
      });
    } catch (_) {
      return null;
    }
  }

  function revokeOldBlobs() {
    for (const u of blobUrlCache.values()) {
      try {
        URL.revokeObjectURL(u);
      } catch (_) {}
    }
    blobUrlCache.clear();
  }

  async function getPngBlobUrl(name) {
    if (blobUrlCache.has(name)) return blobUrlCache.get(name);
    const entry = pngMap.get(name);
    if (!entry) return "";
    const file = entry.getFile ? await entry.getFile() : entry;
    const url = URL.createObjectURL(file);
    blobUrlCache.set(name, url);
    return url;
  }

  // ---- Load from FileSystemDirectoryHandle ----
  async function loadFromDirectoryHandle(dirHandle) {
    setGateStatus("正在读取本地数据包（cache_index.db）…", true);
    let dbFile = null;
    const nextPngs = new Map();
    const nextReports = [];

    async function scanDir(handle, depth) {
      for await (const [name, entry] of handle.entries()) {
        if (entry.kind === "file") {
          const lower = name.toLowerCase();
          if (depth === 0 && (lower === "cache_index.db" || lower === ".cache_index.db")) {
            dbFile = await entry.getFile();
          } else if (depth === 1 && handle.name === "课页图" && lower.endsWith(".png") && LESSON_ID_RE.test(name)) {
            nextPngs.set(name, entry);
          } else if (depth === 1 && handle.name === "reports" && lower.endsWith(".json")) {
            try {
              const f = await entry.getFile();
              const parsed = JSON.parse(await f.text());
              if (parsed && typeof parsed === "object") {
                nextReports.push(parsed);
              }
            } catch (_) {}
          }
        } else if (entry.kind === "directory" && depth === 0) {
          if (name === "课页图" || name === "reports" || name === "web" || name === "T0底本") {
            await scanDir(entry, depth + 1);
          }
        }
      }
    }

    await scanDir(dirHandle, 0);
    if (!dbFile) {
      throw new Error("所选文件夹中未找到 cache_index.db（或 .cache_index.db），请确认选择了正确的本地数据包目录。");
    }

    const buf = new Uint8Array(await dbFile.arrayBuffer());
    const SQL = await initSql();
    let nextDb;
    try {
      nextDb = new SQL.Database(buf);
      nextDb.exec("SELECT COUNT(*) FROM docs");
    } catch (err) {
      try { if (nextDb) nextDb.close(); } catch (_) {}
      throw new Error(`新数据库校验失败，请重新选择数据包：${err.message || err}`);
    }
    if (db) { try { db.close(); } catch (_) {} }
    revokeOldBlobs();
    db = nextDb;
    pngMap = nextPngs;
    folderReports = nextReports;
    currentDirName = dirHandle.name || "本地数据包";
    await saveDirHandle(dirHandle);
    savedDirHandle = dirHandle;
    markReady();
  }

  // ---- Load from <input type="file" webkitdirectory> fallback ----
  async function loadFromFileList(fileList) {
    setGateStatus("正在读取本地数据包（cache_index.db）…", true);
    let dbFile = null;
    const nextPngs = new Map();
    const nextReports = [];

    for (const file of Array.from(fileList)) {
      const name = file.name;
      const lower = name.toLowerCase();
      const rel = (file.webkitRelativePath || name).replace(/\\/g, "/");
      const parts = rel.split("/");
      if (parts.length === 2 && (lower === "cache_index.db" || lower === ".cache_index.db")) {
        dbFile = file;
      } else if (parts.length === 3 && parts[1] === "课页图" && lower.endsWith(".png") && LESSON_ID_RE.test(name) && !rel.includes("_work_")) {
        nextPngs.set(name, file);
      } else if (parts.length === 3 && parts[1] === "reports" && lower.endsWith(".json")) {
        try {
          const parsed = JSON.parse(await file.text());
          if (parsed && typeof parsed === "object") nextReports.push(parsed);
        } catch (_) {}
      }
    }

    if (!dbFile) {
      throw new Error("所选文件夹中未找到 cache_index.db，请确认选择了正确的本地数据包目录。");
    }

    const buf = new Uint8Array(await dbFile.arrayBuffer());
    const SQL = await initSql();
    let nextDb;
    try {
      nextDb = new SQL.Database(buf);
      nextDb.exec("SELECT COUNT(*) FROM docs");
    } catch (err) {
      try { if (nextDb) nextDb.close(); } catch (_) {}
      throw new Error(`新数据库校验失败，请重新选择数据包：${err.message || err}`);
    }
    if (db) { try { db.close(); } catch (_) {} }
    revokeOldBlobs();
    db = nextDb;
    pngMap = nextPngs;
    folderReports = nextReports;
    currentDirName = "本地数据包";
    markReady();
  }

  function markReady() {
    hideGate();
    const cbs = onReadyCallbacks.slice();
    onReadyCallbacks = [];
    for (const fn of cbs) {
      try { fn(); } catch (_) {}
    }
    window.dispatchEvent(new CustomEvent("wenyan:localdb-ready", { detail: { dir: currentDirName, pngs: pngMap.size } }));
  }

  // ---- SQLite query helpers ----
  function queryAll(sql, params = []) {
    if (!db) throw new Error("请先选择本地数据包文件夹");
    const stmt = db.prepare(sql);
    try {
      stmt.bind(params);
      const rows = [];
      while (stmt.step()) {
        rows.push(stmt.getAsObject());
      }
      return rows;
    } finally {
      stmt.free();
    }
  }

  function queryOne(sql, params = []) {
    const rows = queryAll(sql, params);
    return rows.length ? rows[0] : null;
  }

  function escapeLike(val) {
    return val.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
  }

  function findSectionHeading(body, idx, groupedDict) {
    const prefix = body.slice(0, idx);
    let heading = "";
    if (groupedDict) {
      const re = /^\*\*【([^\n]+)】\*\*$/gm;
      let m;
      while ((m = re.exec(prefix)) !== null) heading = m[1].trim();
      if (heading) return heading;
    }
    const re2 = /^#{1,3}[ \t]+(.+)$/gm;
    let m2;
    while ((m2 = re2.exec(prefix)) !== null) heading = m2[1].trim();
    return heading;
  }

  function makeSnippet(body, q, opts = {}) {
    const radius = opts.radius || 85;
    const idx = opts.position !== undefined && opts.position !== null ? opts.position : body.indexOf(q);
    if (idx < 0) {
      return ["", body.replace(/\s+/g, " ").trim().slice(0, radius * 2)];
    }
    const heading = opts.heading || findSectionHeading(body, idx, !!opts.groupedDict);
    const start = Math.max(0, idx - radius);
    const end = Math.min(body.length, idx + q.length + radius);
    let frag = body.slice(start, end).replace(/\r/g, "").replace(/\n/g, " ").replace(/\s+/g, " ").trim();
    if (start > 0) frag = "…" + frag;
    if (end < body.length) frag = frag + "…";
    return [heading, frag];
  }

  function formatSearchRow(r, heading, snippet, matchKind) {
    return {
      path: r.path,
      title: r.title,
      source_tier: r.source_tier,
      group_type: r.group_type,
      volume: r.volume,
      page_range: r.page_range,
      source_book: r.source_book,
      dict_word: r.dict_word,
      dict_word_simp: r.dict_word_simp,
      heading,
      snippet,
      match_kind: matchKind,
    };
  }

  // ---- API implementations ----
  function apiStats() {
    const by_group = {};
    for (const r of queryAll("SELECT group_type, COUNT(*) AS c FROM docs GROUP BY group_type")) {
      by_group[r.group_type] = r.c;
    }
    const by_tier = {};
    for (const r of queryAll("SELECT source_tier, COUNT(*) AS c FROM docs GROUP BY source_tier")) {
      by_tier[r.source_tier] = r.c;
    }
    const meta = {};
    for (const r of queryAll("SELECT k, v FROM meta_info")) {
      meta[r.k] = r.v;
    }
    const volumes = {};
    for (const r of queryAll(`
      SELECT group_type, stage, volume, COUNT(*) AS c
      FROM docs
      WHERE group_type IN ('教材', '文选', '讲义', '王力通论', '古汉语字典', '待核')
      GROUP BY group_type, stage, volume
      ORDER BY group_type, stage, ${DICT_ORDER_SQL}, volume
    `)) {
      if (!volumes[r.group_type]) volumes[r.group_type] = [];
      volumes[r.group_type].push({ stage: r.stage, volume: r.volume, count: r.c });
    }
    const mRow = queryOne(`
      SELECT COUNT(DISTINCT j.path) AS c
      FROM docs j
      INNER JOIN docs t ON j.norm_title != '' AND j.norm_title = t.norm_title AND t.group_type IN ('教材', '文选', '待补占位')
      WHERE j.group_type = '讲义'
    `);
    return {
      by_group,
      by_tier,
      volumes,
      matched_lessons: mRow ? mRow.c : 0,
      meta,
    };
  }

  function apiSearch(q, tiers, groups, limit = 40) {
    q = (q || "").trim();
    if (!q) return { query: q, results: [], total: 0, has_more: false };

    const effectiveGroups = groups.slice();
    if (tiers.includes("T2-PENDING") && effectiveGroups.length && !effectiveGroups.includes("待核")) {
      effectiveGroups.push("待核");
    }

    const where = [];
    const params = [];
    if (tiers.length) {
      where.push(`source_tier IN (${tiers.map(() => "?").join(",")})`);
      params.push(...tiers);
    }
    if (effectiveGroups.length) {
      where.push(`group_type IN (${effectiveGroups.map(() => "?").join(",")})`);
      params.push(...effectiveGroups);
    }
    const baseFilter = where.length ? where.join(" AND ") : "1=1";
    const likeQ = `%${escapeLike(q)}%`;

    const results = [];
    const seen = new Set();
    let hasMore = false;

    if (!effectiveGroups.length || effectiveGroups.includes("古汉语字典")) {
      const dictLimit = Math.min(6, limit);
      const exactParams = [q];
      let legacy = "";
      if (q.length === 1) {
        legacy = `UNION ALL SELECT path, '', -1, 0 FROM docs WHERE group_type='古汉语字典' AND volume != ? AND ${DICT_HEADWORD_SQL}`;
        exactParams.push("古代汉语词典（第2版）", q, q, q);
      }
      const rows = queryAll(
        `WITH matches AS (
           SELECT path, heading, position, match_rank FROM dict_terms WHERE term=?
           ${legacy}
         )
         SELECT docs.*, matches.heading AS m_heading, matches.position AS m_pos, matches.match_rank AS m_rank
         FROM matches JOIN docs ON docs.path=matches.path
         WHERE ${baseFilter}
         ORDER BY ${DICT_ORDER_SQL}, m_rank, docs.path, m_pos`,
        [...exactParams, ...params]
      );
      for (const r of rows) {
        if (seen.has(r.path)) continue;
        if (results.length >= dictLimit) {
          hasMore = results.length >= limit;
          break;
        }
        seen.add(r.path);
        let heading, snippet, kind;
        if (r.m_pos < 0) {
          [heading, snippet] = makeSnippet(r.body, q);
          kind = "字头精确命中";
        } else {
          [heading, snippet] = makeSnippet(r.body, q, { position: r.m_pos, heading: r.m_heading });
          kind = DICT_EXACT_LABELS[r.m_rank] || "词头精确命中";
          if (r.m_rank === 0 && q.length === 1) kind = "字头精确命中";
        }
        results.push(formatSearchRow(r, heading, snippet, kind));
      }
    }

    if (results.length < limit) {
      const need = limit - results.length;
      const rows = queryAll(
        `SELECT * FROM docs
         WHERE ${baseFilter} AND (title LIKE ? ESCAPE '\\' OR lesson_title LIKE ? ESCAPE '\\')
         ORDER BY
           CASE source_tier WHEN 'T0' THEN 0 WHEN 'T1' THEN 1 ELSE 2 END,
           CASE group_type WHEN '教材' THEN 0 WHEN '文选' THEN 0 WHEN '古汉语字典' THEN 1 WHEN '王力通论' THEN 2 WHEN '讲义' THEN 3 ELSE 4 END,
           ${DICT_ORDER_SQL}, path
         LIMIT ?`,
        [...params, likeQ, likeQ, need + seen.size + 1]
      );
      for (const r of rows) {
        if (seen.has(r.path)) continue;
        if (results.length >= limit) {
          hasMore = true;
          break;
        }
        seen.add(r.path);
        const [heading, snippet] = makeSnippet(r.body, q, { groupedDict: r.path.startsWith(GHCD_PATH) });
        results.push(formatSearchRow(r, heading, snippet, "篇名命中"));
      }
    }

    if (results.length < limit) {
      const need = limit - results.length;
      const rows = queryAll(
        `SELECT * FROM docs
         WHERE ${baseFilter} AND instr(body, ?) > 0
         ORDER BY
           CASE source_tier WHEN 'T0' THEN 0 WHEN 'T1' THEN 1 ELSE 2 END,
           CASE group_type WHEN '教材' THEN 0 WHEN '文选' THEN 0 WHEN '王力通论' THEN 1 WHEN '讲义' THEN 2 WHEN '古汉语字典' THEN 3 ELSE 4 END,
           ${DICT_ORDER_SQL}, path
         LIMIT ?`,
        [...params, q, need + seen.size + 1]
      );
      for (const r of rows) {
        if (seen.has(r.path)) continue;
        if (results.length >= limit) {
          hasMore = true;
          break;
        }
        seen.add(r.path);
        const [heading, snippet] = makeSnippet(r.body, q, { groupedDict: r.path.startsWith(GHCD_PATH) });
        results.push(formatSearchRow(r, heading, snippet, "正文逐字命中"));
      }
    }

    return { query: q, results, total: results.length, has_more: hasMore };
  }

  async function findPageImages(relPath, counterparts) {
    let m = LESSON_ID_RE.exec(relPath || "");
    if (!m && counterparts) {
      for (const cp of counterparts) {
        m = LESSON_ID_RE.exec(cp.path || "");
        if (m) break;
      }
    }
    if (!m) return [];
    const prefix = `${m[1]}_`;
    const names = Array.from(pngMap.keys())
      .filter((n) => n.startsWith(prefix))
      .sort();
    const out = [];
    for (const name of names) {
      const url = await getPngBlobUrl(name);
      if (url) out.push({ name, url });
    }
    return out;
  }

  async function apiDoc(docPath) {
    const r = queryOne("SELECT * FROM docs WHERE path = ?", [docPath]);
    if (!r) {
      const e = new Error("未找到该文献");
      e.status = 404;
      throw e;
    }
    let counterparts = [];
    if (r.norm_title) {
      if (r.group_type === "讲义") {
        counterparts = queryAll(
          `SELECT path, title, source_tier, group_type, volume, page_range, source_book FROM docs
           WHERE group_type IN ('文选', '教材', '待补占位') AND norm_title = ?
           ORDER BY CASE group_type WHEN '文选' THEN 0 WHEN '教材' THEN 1 ELSE 2 END, path`,
          [r.norm_title]
        );
      } else if (["教材", "文选", "待补占位"].includes(r.group_type)) {
        counterparts = queryAll(
          `SELECT path, title, source_tier, group_type, volume, page_range, source_book FROM docs
           WHERE group_type = '讲义' AND norm_title = ? ORDER BY path`,
          [r.norm_title]
        );
      }
    }
    const page_images = await findPageImages(r.path, counterparts);
    return {
      path: r.path,
      title: r.title,
      source_tier: r.source_tier,
      group_type: r.group_type,
      stage: r.stage,
      volume: r.volume,
      lesson_no: r.lesson_no,
      lesson_title: r.lesson_title,
      page_range: r.page_range,
      source_book: r.source_book,
      source_publisher: r.source_publisher,
      dict_word: r.dict_word,
      dict_word_simp: r.dict_word_simp,
      body: r.body,
      counterparts,
      page_images,
    };
  }

  function apiBrowse(group, volume, stage, q, limit = 300) {
    const where = ["group_type = ?"];
    const params = [group];
    if (volume) {
      where.push("volume = ?");
      params.push(volume);
    }
    if (stage) {
      where.push("stage = ?");
      params.push(stage);
    }
    if (q) {
      let tm = "title LIKE ? ESCAPE '\\' OR dict_word = ? OR dict_word_simp = ?";
      params.push(`%${escapeLike(q)}%`, q, q);
      if (group === "古汉语字典") {
        tm += " OR path IN (SELECT path FROM dict_terms WHERE term = ?)";
        params.push(q);
      }
      where.push(`(${tm})`);
    }
    const rows = queryAll(
      `SELECT d.path, d.title, d.source_tier, d.group_type, d.stage, d.volume,
              d.lesson_no, d.lesson_title, d.page_range, d.source_book, d.norm_title,
              (SELECT t.path FROM docs t WHERE d.group_type='讲义' AND ${T0_PAIR_SQL} ORDER BY ${T0_PAIR_ORDER} LIMIT 1) AS matched_t0_path,
              (SELECT t.title FROM docs t WHERE d.group_type='讲义' AND ${T0_PAIR_SQL} ORDER BY ${T0_PAIR_ORDER} LIMIT 1) AS matched_t0_title
       FROM docs d
       WHERE ${where.join(" AND ")}
       ORDER BY ${DICT_ORDER_SQL}, d.path
       LIMIT ?`,
      [...params, limit + 1]
    );
    return { items: rows.slice(0, limit), has_more: rows.length > limit };
  }

  function apiDict(ch) {
    ch = (ch || "").trim().slice(0, 1);
    if (!ch) return { char: "", entries: [] };
    const rows = queryAll(
      `SELECT path, title, source_tier, source_book, source_publisher, dict_word, dict_word_simp, body
       FROM docs
       WHERE group_type = '古汉语字典' AND ${DICT_HEADWORD_SQL}
       ORDER BY ${DICT_ORDER_SQL}, path
       LIMIT 5`,
      [ch, ch, ch]
    );
    return { char: ch, entries: rows };
  }

  function apiCompareList() {
    const rows = queryAll(
      `SELECT d.path, d.title, d.stage, d.volume, d.lesson_no, d.lesson_title, d.page_range,
              (SELECT t.path FROM docs t WHERE ${T0_PAIR_SQL} ORDER BY ${T0_PAIR_ORDER} LIMIT 1) AS t0_path,
              (SELECT t.title FROM docs t WHERE ${T0_PAIR_SQL} ORDER BY ${T0_PAIR_ORDER} LIMIT 1) AS t0_title,
              (SELECT t.volume FROM docs t WHERE ${T0_PAIR_SQL} ORDER BY ${T0_PAIR_ORDER} LIMIT 1) AS t0_volume
       FROM docs d
       WHERE d.group_type = '讲义'
       ORDER BY d.path`
    );
    return { items: rows };
  }

  // ---- Local-only reports (isolated per user's own browser + local folder/reports) ----
  function readLocalReports() {
    try {
      const raw = localStorage.getItem(REPORTS_STORAGE_KEY);
      const arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr) ? arr : [];
    } catch (_) {
      return [];
    }
  }

  function writeLocalReports(arr) {
    try {
      localStorage.setItem(REPORTS_STORAGE_KEY, JSON.stringify(arr));
    } catch (_) {}
  }

  function allReports() {
    const byId = new Map();
    for (const r of folderReports) {
      if (r && r.id) byId.set(String(r.id), r);
    }
    for (const r of readLocalReports()) {
      if (r && r.id) byId.set(String(r.id), r);
    }
    return Array.from(byId.values()).sort((a, b) =>
      String(b.created_at || "").localeCompare(String(a.created_at || ""))
    );
  }

  function apiReportsList() {
    return {
      items: allReports().map((r) => ({
        id: String(r.id || ""),
        kind: String(r.kind || "审校笺"),
        title: String(r.title || "未命名文笺"),
        lesson: String(r.lesson || ""),
        author: String(r.author || ""),
        source_url: String(r.source_url || ""),
        summary: String(r.summary || ""),
        created_at: String(r.created_at || ""),
      })),
    };
  }

  function apiReportGet(rid) {
    const rec = allReports().find((r) => String(r.id) === rid);
    if (!rec) {
      const e = new Error("未找到该文笺");
      e.status = 404;
      throw e;
    }
    return rec;
  }

  function apiReportDelete(rid) {
    const local = readLocalReports().filter((r) => String(r.id) !== rid);
    writeLocalReports(local);
    folderReports = folderReports.filter((r) => String(r.id) !== rid);
    return { ok: true, id: rid };
  }

  // ---- Unified API router ----
  async function handleApi(urlStr, options = {}) {
    if (!db) {
      await new Promise((resolve) => onReadyCallbacks.push(resolve));
    }
    const u = new URL(urlStr, window.location.origin);
    const p = u.pathname;
    const qs = u.searchParams;
    const method = (options.method || "GET").toUpperCase();

    if (p === "/api/stats") return apiStats();
    if (p === "/api/search") {
      const q = qs.get("q") || "";
      const tiers = (qs.get("tiers") || "").split(",").filter(Boolean);
      const groups = (qs.get("groups") || "").split(",").filter(Boolean);
      const limit = Math.min(80, Math.max(1, parseInt(qs.get("limit") || "40", 10) || 40));
      return apiSearch(q, tiers, groups, limit);
    }
    if (p === "/api/doc") return await apiDoc(qs.get("path") || "");
    if (p === "/api/browse") {
      return apiBrowse(
        qs.get("group") || "教材",
        qs.get("volume") || "",
        qs.get("stage") || "",
        qs.get("q") || "",
        Math.min(1000, Math.max(1, parseInt(qs.get("limit") || "300", 10) || 300))
      );
    }
    if (p === "/api/dict") return apiDict(qs.get("char") || "");
    if (p === "/api/compare-list") return apiCompareList();
    if (p === "/api/reports" && method === "GET") return apiReportsList();
    if (p.startsWith("/api/reports/")) {
      const rid = decodeURIComponent(p.slice("/api/reports/".length).replace(/\/+$/, ""));
      if (method === "DELETE") return apiReportDelete(rid);
      return apiReportGet(rid);
    }
    if (p === "/api/reload") {
      showGate();
      return { ok: true, total_docs: 0, elapsed_sec: 0 };
    }
    const e = new Error(`不支持的接口：${p}`);
    e.status = 404;
    throw e;
  }

  // ---- Onboarding Gate UI ----
  function setGateStatus(msg, busy) {
    const el = document.getElementById("localGateStatus");
    if (el) el.textContent = msg;
    const btn1 = document.getElementById("btnPickLocalDir");
    const btn2 = document.getElementById("btnRestoreLocalDir");
    if (btn1) btn1.disabled = !!busy;
    if (btn2) btn2.disabled = !!busy;
  }

  function showGate() {
    const gate = document.getElementById("localDataGate");
    if (gate) gate.style.display = "flex";
  }

  function hideGate() {
    const gate = document.getElementById("localDataGate");
    if (gate) gate.style.display = "none";
  }

  async function pickDirectory() {
    try {
      if (window.showDirectoryPicker) {
        const handle = await window.showDirectoryPicker({ mode: "read" });
        await loadFromDirectoryHandle(handle);
      } else {
        const inp = document.getElementById("fallbackDirInput");
        if (inp) inp.click();
      }
    } catch (err) {
      if (err && err.name === "AbortError") {
        setGateStatus("已取消选择，可重新点击选择本地数据包文件夹。", false);
      } else {
        setGateStatus(`载入失败：${err.message || err}`, false);
      }
    }
  }

  async function restoreDirectory() {
    if (!savedDirHandle) return pickDirectory();
    try {
      const perm = await savedDirHandle.requestPermission({ mode: "read" });
      if (perm === "granted") {
        await loadFromDirectoryHandle(savedDirHandle);
      } else {
        setGateStatus("未授予读取权限，请重新点击选择本地数据包文件夹。", false);
      }
    } catch (err) {
      setGateStatus(`恢复失败：${err.message || err}`, false);
    }
  }

  function mountGate() {
    const gate = document.createElement("div");
    gate.id = "localDataGate";
    gate.className = "local-gate-backdrop";
    gate.innerHTML = `
      <div class="local-gate-card">
        <div class="local-gate-badge">纯静态云端版 · 数据仅留本机</div>
        <h2>打开本地「文言备课数据包」</h2>
        <p class="local-gate-desc">
          本网页为纯静态前端，所有教材、词典与原书影印图均保存在你自己的电脑中，不上传云端、不依赖他人开机。
          请选择解压后的本地数据包文件夹（内含 <code>cache_index.db</code> 与 <code>课页图/</code>）：
        </p>
        <div class="local-gate-actions">
          <button type="button" class="btn-ink" id="btnPickLocalDir">选择本地数据包文件夹</button>
          <button type="button" class="btn-ghost" id="btnRestoreLocalDir" style="display:none">继续使用上次文件夹</button>
        </div>
        <input type="file" id="fallbackDirInput" webkitdirectory directory multiple style="display:none" />
        <p class="local-gate-status" id="localGateStatus">建议使用 Chrome / Edge 浏览器，首次载入约 1–2 秒。</p>
      </div>
    `;
    document.body.appendChild(gate);

    document.getElementById("btnPickLocalDir").addEventListener("click", pickDirectory);
    document.getElementById("btnRestoreLocalDir").addEventListener("click", restoreDirectory);
    document.getElementById("fallbackDirInput").addEventListener("change", async (e) => {
      const files = e.target.files;
      if (!files || !files.length) return;
      try {
        await loadFromFileList(files);
      } catch (err) {
        setGateStatus(`载入失败：${err.message || err}`, false);
      }
    });

    loadSavedDirHandle().then(async (handle) => {
      if (!handle) return;
      savedDirHandle = handle;
      const btn = document.getElementById("btnRestoreLocalDir");
      if (btn) {
        btn.style.display = "";
        btn.textContent = `继续使用「${handle.name}」`;
      }
      try {
        const q = await handle.queryPermission({ mode: "read" });
        if (q === "granted") {
          await loadFromDirectoryHandle(handle);
        }
      } catch (_) {}
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", mountGate);
  } else {
    mountGate();
  }

  window.WenyanLocalDB = {
    isReady: () => !!db,
    openPicker: pickDirectory,
    handleApi,
  };
})();
