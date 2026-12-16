(() => {
  const VALID_KINDS = new Set(["逐字稿", "审校笺", "备课笺"]);

  const state = {
    currentView: "search",
    prevView: "search",
    stats: null,
    browseGroup: "教材",
    browseVolume: "",
    compareItems: [],
    reportsCache: [],
    lastQuery: "",
    currentReport: null,
    reportRefTab: "t0",
    reportRefIdx: 0,
    reportCustomDoc: null,
    reportSingleCol: false,
  };

  // 独立异步请求版本号，防止慢响应覆盖新界面
  const seq = {
    search: 0,
    browse: 0,
    compareList: 0,
    comparePair: 0,
    reader: 0,
    refPane: 0,
    dict: 0,
    reports: 0,
  };

  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

  function escHtml(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function showToast(msg) {
    const el = $("#toast");
    el.textContent = msg;
    el.classList.add("show");
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => el.classList.remove("show"), 2400);
  }

  async function apiJson(url, options) {
    if (window.WenyanLocalDB) {
      return await window.WenyanLocalDB.handleApi(url, options);
    }
    let res;
    try {
      res = await fetch(url, options);
    } catch (err) {
      const e = new Error("网络请求失败，请检查服务是否运行");
      e.status = 0;
      throw e;
    }
    let data = null;
    try {
      data = await res.json();
    } catch (_) {
      data = null;
    }
    if (!res.ok) {
      const msg = (data && data.error) || `请求失败（HTTP ${res.status}）`;
      const e = new Error(msg);
      e.status = res.status;
      e.data = data;
      throw e;
    }
    if (data === null || typeof data !== "object") {
      const e = new Error("服务端返回了无效的 JSON 数据");
      e.status = res.status;
      throw e;
    }
    return data;
  }

  async function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return;
    }
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    if (!ok) throw new Error("浏览器拒绝访问剪贴板");
  }

  function tierBadge(tier, group) {
    if (tier === "T0" && group === "教材") return `<span class="tag tag-t0-textbook">T0 教材</span>`;
    if (tier === "T0" && group === "文选") return `<span class="tag tag-t0-wx">T0 文选</span>`;
    if (tier === "T0" && group === "古汉语字典") return `<span class="tag tag-t0-dict">T0 字典</span>`;
    if (tier === "T0" && group === "王力通论") return `<span class="tag tag-t0-wl">T0 通论</span>`;
    if (tier === "T1") return `<span class="tag tag-t1">T1 讲义</span>`;
    if (tier === "T2-PENDING") return `<span class="tag tag-t2">T2 待核</span>`;
    return `<span class="tag tag-match">${escHtml(tier || group)}</span>`;
  }

  function normalizeKind(kind) {
    const s = String(kind || "").trim();
    if (!s) return "审校笺";
    return VALID_KINDS.has(s) ? s : "审校笺";
  }

  function kindBadge(kind) {
    const k = normalizeKind(kind);
    if (k === "逐字稿") return `<span class="tag tag-t0-dict">逐字稿</span>`;
    if (k === "备课笺") return `<span class="tag tag-t1">备课笺</span>`;
    return `<span class="tag tag-t0-textbook">审校笺</span>`;
  }

  // 在原始纯文本上切分高亮区间，再逐段转义，避免破坏 &amp; 等实体
  function highlightQuery(text, q) {
    const raw = String(text == null ? "" : text);
    if (!q) return escHtml(raw);
    const parts = raw.split(q);
    if (parts.length === 1) return escHtml(raw);
    return parts.map((p) => escHtml(p)).join(`<mark>${escHtml(q)}</mark>`);
  }

  // 把文本中的汉字包成可点查字典的 span（跳过 HTML 标签）
  function wrapClickableChars(html) {
    return html.replace(/(<[^>]+>)|([\u3400-\u9fff])/g, (m, tag, ch) => {
      if (tag) return tag;
      return `<span class="cjk-char" data-ch="${ch}">${ch}</span>`;
    });
  }

  // 估算逐字稿口播台词字数
  function countSpokenScriptChars(md) {
    let text = String(md || "").replace(/\r\n/g, "\n");
    const exIdx = text.search(/^#{1,3}\s*.*课后练习|^---+\s*\n+#{1,3}\s*.*课后/m);
    if (exIdx >= 0) text = text.slice(0, exIdx);
    text = text.replace(/<callout[\s\S]*?<\/callout>/gi, "");
    const lines = text.split("\n").filter((l) => {
      const t = l.trim();
      if (!t || t.startsWith(">") || t.startsWith("#") || /^---+$/.test(t)) return false;
      return true;
    });
    let joined = lines.join("\n");
    joined = joined.replace(/<span[^>]*text-color[^>]*>[\s\S]*?<\/span>/gi, "");
    joined = joined.replace(/<[^>]+>/g, "");
    joined = joined.replace(/【[^】]*】/g, "");
    joined = joined.replace(/[（(][a-zA-Zāáǎàēéěèīíǐìōóǒòūúǔùǖǘǚǜ\s]+[）)]/g, "");
    const matches = joined.match(/[\u3400-\u9fff0-9]/g);
    return matches ? matches.length : 0;
  }

  // 轻量 Markdown 渲染：所有内联特殊元素先在原文阶段提取为安全占位符，避免二次 HTML 正则破坏属性
  function renderMarkdown(md, clickable = true, autoLinkKb = false, styleCues = false) {
    let src = String(md || "").replace(/\r\n/g, "\n");
    src = src.replace(/<callout[^>]*>([\s\S]*?)<\/callout>/gi, (_, inner) => {
      const clean = inner.trim().replace(/\n+/g, " ");
      return `\n@@CALLOUT@@${clean}\n`;
    });

    const lines = src.split("\n");
    const out = [];
    let inUl = false;
    let inOl = false;
    let inQuote = false;
    let tableRows = [];
    let para = [];

    const decorate = (s) => {
      const placeholders = [];
      const stash = (html) => {
        const idx = placeholders.length;
        placeholders.push(html);
        return `@@PH_${idx}@@`;
      };

      // 1. 飞书 <span>（灰色脚本 / 黄色底纹）
      let work = s.replace(/<span([^>]*)>([\s\S]*?)<\/span>/gi, (_, attrs, inner) => {
        const isBg = /background-color/i.test(attrs);
        const isGray = /text-color/i.test(attrs);
        let innerHtml = escHtml(inner);
        if (isBg) {
          if (clickable) innerHtml = wrapClickableChars(innerHtml);
          return stash(`<span class="script-emph">${innerHtml}</span>`);
        }
        if (isGray) {
          const isBoard = /释义板|词义板|主旨板|清板书/.test(inner);
          const cls = isBoard ? "script-cue script-cue-board" : "script-cue";
          return stash(`<span class="${cls}">${innerHtml}</span>`);
        }
        if (clickable) innerHtml = wrapClickableChars(innerHtml);
        return stash(innerHtml);
      });

      // 2. 库内路径引用（在原文阶段识别，单次转义，不受后续正则或 wrapClickableChars 干扰）
      if (autoLinkKb) {
        work = work.replace(
          /`?((?:T0\/[^\s`<>（）()，。；;]+?\.md|L[123]\/L[123]-\d+\.md)(?:#[^\s`<>（）()，。；;]+)?)`?/g,
          (_, full) => {
            const docPath = full.split("#")[0];
            return stash(
              `<button type="button" class="kb-cite-link" data-kb-path="${escHtml(docPath)}" title="点击检阅原文：${escHtml(docPath)}">${escHtml(full)}</button>`
            );
          }
        );
      }

      // 3. 行内代码
      work = work.replace(/`([^`]+)`/g, (_, code) => stash(`<code>${escHtml(code)}</code>`));

      // 4. 逐字稿舞台提示【...】
      if (styleCues) {
        work = work.replace(/【([^】]{1,180})】/g, (_, inner) => {
          const isBoard = /释义板|词义板|主旨板|清板书/.test(inner);
          const cls = isBoard ? "script-cue script-cue-board" : "script-cue";
          return stash(`<span class="${cls}">【${escHtml(inner)}】</span>`);
        });
      }

      // 5. 普通文本转义、加粗、换行、汉字点查
      let txt = escHtml(work);
      txt = txt.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
      txt = txt.replace(/\n/g, "<br/>");
      if (clickable) txt = wrapClickableChars(txt);

      // 6. 还原占位符
      txt = txt.replace(/@@PH_(\d+)@@/g, (_, idxStr) => placeholders[Number(idxStr)] || "");
      return txt;
    };

    const flushTable = () => {
      if (!tableRows.length) return;
      const parseCells = (row) =>
        row
          .replace(/^\|/, "")
          .replace(/\|$/, "")
          .split("|")
          .map((c) => c.trim());
      const rows = tableRows.filter((r) => !/^\|?[\s:\-|]+\|?$/.test(r));
      if (rows.length) {
        const head = parseCells(rows[0]);
        const body = rows.slice(1).map(parseCells);
        const thead = `<thead><tr>${head.map((c) => `<th>${decorate(c)}</th>`).join("")}</tr></thead>`;
        const tbody = body.length
          ? `<tbody>${body.map((r) => `<tr>${r.map((c) => `<td>${decorate(c)}</td>`).join("")}</tr>`).join("")}</tbody>`
          : "";
        out.push(`<div class="doc-table-wrap"><table class="doc-table">${thead}${tbody}</table></div>`);
      }
      tableRows = [];
    };

    const flushPara = () => {
      if (!para.length) return;
      out.push(`<p>${decorate(para.join("\n"))}</p>`);
      para = [];
    };

    const closeLists = () => {
      if (inUl) { out.push("</ul>"); inUl = false; }
      if (inOl) { out.push("</ol>"); inOl = false; }
      if (inQuote) { out.push("</blockquote>"); inQuote = false; }
      flushTable();
    };

    for (const rawLine of lines) {
      const line = rawLine.trimEnd();
      const trimmed = line.trim();

      if (!trimmed) {
        flushPara();
        closeLists();
        continue;
      }

      if (trimmed.startsWith("@@CALLOUT@@")) {
        flushPara();
        closeLists();
        out.push(`<div class="doc-callout">${decorate(trimmed.slice(11))}</div>`);
        continue;
      }

      if (trimmed.startsWith("|") && trimmed.includes("|", 1)) {
        flushPara();
        if (inUl) { out.push("</ul>"); inUl = false; }
        if (inOl) { out.push("</ol>"); inOl = false; }
        if (inQuote) { out.push("</blockquote>"); inQuote = false; }
        tableRows.push(trimmed);
        continue;
      } else if (tableRows.length) {
        flushTable();
      }

      if (/^---+$/.test(trimmed)) {
        flushPara();
        closeLists();
        out.push("<hr/>");
        continue;
      }

      const hm = trimmed.match(/^(#{1,4})\s+(.+)$/);
      if (hm) {
        flushPara();
        closeLists();
        const level = Math.min(3, hm[1].length);
        const htxt = escHtml(hm[2].trim());
        out.push(`<h${level}>${htxt}</h${level}>`);
        continue;
      }

      if (trimmed.startsWith(">")) {
        flushPara();
        if (inUl) { out.push("</ul>"); inUl = false; }
        if (inOl) { out.push("</ol>"); inOl = false; }
        if (!inQuote) {
          out.push("<blockquote>");
          inQuote = true;
        }
        out.push(`<div>${decorate(trimmed.replace(/^>\s?/, ""))}</div>`);
        continue;
      }

      if (/^[-*]\s+/.test(trimmed)) {
        flushPara();
        if (inQuote) { out.push("</blockquote>"); inQuote = false; }
        if (inOl) { out.push("</ol>"); inOl = false; }
        if (!inUl) {
          out.push("<ul>");
          inUl = true;
        }
        out.push(`<li>${decorate(trimmed.replace(/^[-*]\s+/, ""))}</li>`);
        continue;
      }

      // 要求有序列表标点后有空格（或全角顿号/点号），避免把 3.14 这类小数误判为列表
      if (/^\d+(?:\.\s+|．\s*)/.test(trimmed)) {
        flushPara();
        if (inQuote) { out.push("</blockquote>"); inQuote = false; }
        if (inUl) { out.push("</ul>"); inUl = false; }
        if (!inOl) {
          out.push("<ol>");
          inOl = true;
        }
        out.push(`<li>${decorate(trimmed.replace(/^\d+(?:\.\s+|．\s*)/, ""))}</li>`);
        continue;
      }

      closeLists();
      para.push(trimmed);
    }

    flushPara();
    closeLists();
    return out.join("\n");
  }

  function updateWideMode() {
    const frame = $(".page-frame");
    if (!frame) return;
    const isCompare = state.currentView === "compare";
    const isReportSplit =
      state.currentView === "reader" &&
      $("#reportSplit") &&
      $("#reportSplit").style.display !== "none" &&
      !state.reportSingleCol;
    frame.classList.toggle("wide-mode", isCompare || isReportSplit);
  }

  function clearReportHashIfNeeded() {
    if (/^#report\//.test(location.hash)) {
      history.replaceState(null, "", location.pathname + location.search);
    }
  }

  function switchView(name, opts = {}) {
    if (name !== "reader") {
      seq.reader += 1; // 离开阅读器时作废在途的文献/文笺加载
      seq.refPane += 1;
      state.prevView = name;
      clearReportHashIfNeeded();
    }
    state.currentView = name;
    $$(".view").forEach((v) => v.classList.toggle("active", v.id === `view-${name}`));
    $$(".nav-tab").forEach((t) => t.classList.toggle("active", t.dataset.view === name));
    updateWideMode();

    if (name === "browse" && !$("#browseList").dataset.loaded) {
      loadBrowse();
    }
    if (name === "compare" && !opts.skipAutoCompareLoad && !state.compareItems.length) {
      loadCompareList();
    }
    if (name === "reports") {
      loadReports();
    }
  }

  async function loadStats() {
    const bar = $("#statsBar");
    try {
      const data = await apiJson("/api/stats");
      state.stats = data;
      const g = data.by_group || {};
      bar.innerHTML = [
        `<span>统编教材<strong>${Number(g["教材"] || 0)}</strong> 篇</span>`,
        `<span>文选<strong>${Number(g["文选"] || 0)}</strong> 篇</span>`,
        `<span>古汉语字典<strong>${Number(g["古汉语字典"] || 0).toLocaleString()}</strong> 篇</span>`,
        `<span>王力通论<strong>${Number(g["王力通论"] || 0)}</strong> 节</span>`,
        `<span>L1–L3 讲义<strong>${Number(g["讲义"] || 0)}</strong> 篇（已配对 T0 <strong>${Number(data.matched_lessons || 0)}</strong> 篇）</span>`,
        `<span>索引时间 ${escHtml((data.meta && data.meta.built_at) || "")}</span>`,
      ].join("");

      ["教材", "文选", "讲义", "王力通论", "古汉语字典", "待核"].forEach((k) => {
        const el = $(`#cnt-${k}`);
        if (el) el.textContent = Number(g[k] || 0);
      });
      renderVolumeFilters();
    } catch (err) {
      bar.innerHTML = `<span class="muted">馆藏统计读取失败：${escHtml(err.message)}</span>`;
    }
  }

  function renderVolumeFilters() {
    const box = $("#volumeList");
    const block = $("#volumeFilterBlock");
    const vols = (state.stats && state.stats.volumes && state.stats.volumes[state.browseGroup]) || [];
    if (!vols.length) {
      block.style.display = "none";
      box.innerHTML = "";
      return;
    }
    block.style.display = "block";
    const items = [`<button class="vol-btn ${state.browseVolume === "" ? "active" : ""}" data-vol="">全部<span class="cnt"></span></button>`];
    for (const v of vols) {
      const active = state.browseVolume === v.volume ? "active" : "";
      items.push(
        `<button class="vol-btn ${active}" data-vol="${escHtml(v.volume)}"><span>${escHtml(v.volume)}</span><span class="cnt">${Number(v.count || 0)}</span></button>`
      );
    }
    box.innerHTML = items.join("");
  }

  async function doSearch(qOverride) {
    const mySeq = ++seq.search;
    const input = $("#searchInput");
    const q = (qOverride !== undefined ? qOverride : input.value).trim();
    if (qOverride !== undefined) input.value = q;
    state.lastQuery = q;

    const welcome = $("#searchWelcome");
    const status = $("#searchStatus");
    const list = $("#searchResults");

    if (!q) {
      welcome.style.display = "block";
      status.textContent = "";
      list.innerHTML = "";
      return;
    }

    welcome.style.display = "none";
    const tiers = $$('input[name="tier"]:checked').map((x) => x.value).join(",");
    const groups = $$('input[name="group"]:checked').map((x) => x.value).join(",");

    status.textContent = `正在检索「${q}」…`;
    list.innerHTML = "";

    try {
      const data = await apiJson(
        `/api/search?q=${encodeURIComponent(q)}&tiers=${encodeURIComponent(tiers)}&groups=${encodeURIComponent(groups)}&limit=50`
      );
      if (mySeq !== seq.search) return;

      const results = Array.isArray(data.results) ? data.results : [];
      if (!results.length) {
        status.textContent = `「${q}」在所选信源中逐字命中 0 条（资料里没有）。`;
        list.innerHTML = "";
        return;
      }

      const moreNote = data.has_more ? "（仅展示前 50 条）" : "";
      status.textContent = `「${q}」共逐字命中 ${results.length} 条${moreNote}（已按 T0 权威优先排序）：`;
      list.innerHTML = results
        .map((r) => {
          const headingText = r.heading ? `#${r.heading}` : "";
          const metaParts = [r.source_book || r.volume, r.page_range].filter(Boolean).join(" · ");
          const title = r.path.startsWith("T0/古代汉语词典/") && r.heading ? r.heading : r.title;
          return `
            <div class="result-item" data-path="${escHtml(r.path)}" data-heading="${escHtml(r.heading || "")}" role="button" tabindex="0">
              <div class="result-head">
                ${tierBadge(r.source_tier, r.group_type)}
                <span class="result-title">${highlightQuery(title, q)}</span>
                <span class="tag tag-match">${escHtml(r.match_kind)}</span>
                <span class="result-meta">${escHtml(metaParts)}</span>
              </div>
              <p class="result-snippet">${highlightQuery(r.snippet, q)}</p>
              <div class="result-path">${escHtml(r.path)}${escHtml(headingText)}</div>
            </div>
          `;
        })
        .join("");
    } catch (err) {
      if (mySeq !== seq.search) return;
      status.textContent = `检索失败：${err.message}`;
      list.innerHTML = "";
    }
  }

  function renderPageImagesHtml(imgs) {
    if (!imgs || !imgs.length) return "";
    return `<section class="page-images-panel" id="pageImagesPanel">
              <div class="page-images-head">
                <h2>原书影印页图（共 ${imgs.length} 页，点击放大核对）</h2>
                <span class="page-images-hint">用于与上方转录正文逐字互证</span>
              </div>
              <div class="page-img-grid">
                ${imgs
                  .map(
                    (img) => `
                  <figure class="page-img-card" data-url="${escHtml(img.url)}" data-name="${escHtml(img.name)}">
                    <img src="${escHtml(img.url)}" alt="${escHtml(img.name)}" loading="lazy" />
                    <figcaption>${escHtml(img.name)}</figcaption>
                  </figure>`
                  )
                  .join("")}
              </div>
            </section>`;
  }

  function bindPageImageCards(container) {
    if (!container) return;
    container.querySelectorAll(".page-img-card").forEach((card) => {
      card.addEventListener("click", () => {
        openImgLightbox(card.dataset.url, card.dataset.name);
      });
    });
  }

  async function openDocument(path, heading = "") {
    const mySeq = ++seq.reader;
    try {
      const doc = await apiJson(`/api/doc?path=${encodeURIComponent(path)}`);
      if (mySeq !== seq.reader) return;

      const sheet = $("#readerSheet");
      const actions = $("#readerActions");

      const cite = heading ? `${doc.path}#${heading}` : doc.path;
      const actionBtns = [
        `<button class="btn-ghost" id="btnCopyCite" data-cite="${escHtml(cite)}">复制路径引用</button>`,
      ];
      if (doc.page_images && doc.page_images.length) {
        actionBtns.unshift(
          `<button class="btn-ghost" id="btnJumpPageImgs">原书影印（${doc.page_images.length} 页）</button>`
        );
      }
      if (doc.counterparts && doc.counterparts.length) {
        const cp = doc.counterparts[0];
        const t1Path = doc.group_type === "讲义" ? doc.path : cp.path;
        const t0Path = (doc.group_type === "教材" || doc.group_type === "文选") ? doc.path : cp.path;
        const t0Group = (doc.group_type === "教材" || doc.group_type === "文选") ? doc.group_type : cp.group_type;
        const t0Label = t0Group === "教材" ? "T0 教材" : t0Group === "文选" ? "T0 文选" : "T0 底本";
        actionBtns.unshift(
          `<button class="btn-ghost" id="btnOpenCompare" data-t1="${escHtml(t1Path)}" data-t0="${escHtml(t0Path)}">讲义校对（T1 讲义 ↔ ${t0Label}）</button>`
        );
      }
      actions.innerHTML = actionBtns.join("");

      const colophon = [
        doc.source_book ? `底本：${doc.source_book}` : "",
        doc.source_publisher ? doc.source_publisher : "",
        doc.volume ? `部类：${doc.volume}` : "",
        doc.page_range ? doc.page_range : "",
      ]
        .filter(Boolean)
        .map((x) => `<span>${escHtml(x)}</span>`)
        .join("");

      const pageImgsHtml = renderPageImagesHtml(doc.page_images);

      sheet.innerHTML = `
        <div class="doc-header">
          <div class="doc-badges">
            ${tierBadge(doc.source_tier, doc.group_type)}
            <span class="tag tag-match">${escHtml(doc.group_type)}</span>
          </div>
          <h1 class="doc-title">${escHtml(doc.title)}</h1>
          <div class="doc-colophon">${colophon}</div>
          ${doc.group_type === "古汉语字典" ? "" : '<div class="doc-tip">提示：点击正文中的汉字，可在右侧字笺查字义</div>'}
        </div>
        <div class="doc-body">${renderMarkdown(doc.body, doc.group_type !== "古汉语字典")}</div>
        ${pageImgsHtml}
        <div class="doc-footer">
          <span>引用路径：${escHtml(cite)}</span>
          <span>信源等级：${escHtml(doc.source_tier)}</span>
        </div>
      `;

      const jumpBtn = $("#btnJumpPageImgs");
      if (jumpBtn) {
        jumpBtn.addEventListener("click", () => {
          const panel = $("#pageImagesPanel");
          if (panel) panel.scrollIntoView({ behavior: "smooth", block: "start" });
        });
      }
      bindPageImageCards(sheet);

      clearReportHashIfNeeded();
      $("#readerSheet").style.display = "";
      $("#reportSplit").style.display = "none";
      switchView("reader");
      const section = heading && [...sheet.querySelectorAll(".doc-body h1, .doc-body h2, .doc-body h3, .doc-body p > strong:only-child")]
        .find((el) => el.textContent === heading || el.parentElement.textContent === `【${heading}】`);
      if (section) section.scrollIntoView({ block: "start" });
      else window.scrollTo({ top: 0, behavior: "smooth" });
    } catch (err) {
      if (mySeq !== seq.reader) return;
      showToast(err.status === 404 ? "未找到该文献" : `载入失败：${err.message}`);
    }
  }

  let browseTimer = null;

  async function loadBrowse() {
    clearTimeout(browseTimer);
    const mySeq = ++seq.browse;
    const q = $("#browseFilterInput").value.trim();
    $("#browseTitle").textContent = state.browseVolume
      ? `${state.browseGroup} · ${state.browseVolume}`
      : state.browseGroup;

    const list = $("#browseList");
    list.innerHTML = `<div class="pane-placeholder">正在展开书目…</div>`;

    try {
      const data = await apiJson(
        `/api/browse?group=${encodeURIComponent(state.browseGroup)}&volume=${encodeURIComponent(state.browseVolume)}&q=${encodeURIComponent(q)}`
      );
      if (mySeq !== seq.browse) return;

      list.dataset.loaded = "1";
      const items = Array.isArray(data.items) ? data.items : [];
      if (!items.length) {
        list.innerHTML = `<div class="pane-placeholder">此筛选下暂无篇目。</div>`;
        return;
      }

      list.innerHTML = items
        .map((item) => {
          let extra = "";
          if (item.group_type === "讲义") {
            extra = item.matched_t0_path
              ? `<span class="tag tag-t0-textbook">已有 T0</span>`
              : `<span class="tag tag-t2">课外拓展</span>`;
          }
          return `
            <div class="catalog-row" data-path="${escHtml(item.path)}" role="button" tabindex="0">
              <div class="catalog-row-left">
                ${tierBadge(item.source_tier, item.group_type)}
                <span class="catalog-title">${escHtml(item.title)}</span>
              </div>
              <div class="catalog-right">
                ${extra}
                <span>${escHtml(item.volume || "")}</span>
                <span>${escHtml(item.page_range || "")}</span>
              </div>
            </div>
          `;
        })
        .join("");
    } catch (err) {
      if (mySeq !== seq.browse) return;
      delete list.dataset.loaded;
      list.innerHTML = `<div class="pane-placeholder">书目加载失败：${escHtml(err.message)} <button type="button" class="btn-ghost" id="btnRetryBrowse">重试</button></div>`;
    }
  }

  async function loadCompareList(preferT1Path = "") {
    const mySeq = ++seq.compareList;
    try {
      const data = await apiJson("/api/compare-list");
      if (mySeq !== seq.compareList) return;
      state.compareItems = Array.isArray(data.items) ? data.items : [];
      renderCompareOptions(preferT1Path);
    } catch (err) {
      if (mySeq !== seq.compareList) return;
      $("#compareLeft").innerHTML = `<div class="pane-placeholder">对账篇目加载失败：${escHtml(err.message)}</div>`;
      $("#compareRight").innerHTML = "";
    }
  }

  function renderCompareOptions(preferT1Path = "") {
    const mode = $("#compareFilter").value;
    const kw = (($("#compareSearchInput") && $("#compareSearchInput").value) || "").trim().toLowerCase();
    const sel = $("#compareSelect");
    const filtered = state.compareItems.filter((it) => {
      if (mode === "matched" && !it.t0_path) return false;
      if (mode === "unmatched" && it.t0_path) return false;
      if (kw) {
        const hay = `${it.title || ""} ${it.path || ""} ${it.lesson_title || ""} ${it.t0_title || ""} ${it.volume || ""}`.toLowerCase();
        if (!hay.includes(kw)) return false;
      }
      return true;
    });

    sel.innerHTML = filtered
      .map((it) => {
        const mark = it.t0_path ? `〔↔ ${it.t0_volume || "T0 底本"}〕` : "〔无 T0 底本〕";
        return `<option value="${escHtml(it.path)}" data-t0="${escHtml(it.t0_path || "")}">${escHtml(it.title)} ${escHtml(mark)}</option>`;
      })
      .join("");

    if (!filtered.length) {
      seq.comparePair += 1;
      $("#compareLeft").innerHTML = `<div class="pane-placeholder">${kw ? `未找到包含「${escHtml(kw)}」的讲义。` : "暂无可校对篇目。"}</div>`;
      $("#compareRight").innerHTML = "";
      return;
    }

    let target = filtered[0];
    if (preferT1Path) {
      const found = filtered.find((x) => x.path === preferT1Path);
      if (found) target = found;
    } else if (!kw) {
      const ailian = filtered.find((x) => x.path === "L2/L2-050.md" || (x.title && x.title.includes("爱莲说")));
      if (ailian) target = ailian;
    }

    sel.value = target.path;
    loadComparePair(target.path, target.t0_path || "");
  }

  async function loadComparePair(t1Path, t0Path) {
    const mySeq = ++seq.comparePair;
    const left = $("#compareLeft");
    const right = $("#compareRight");
    left.innerHTML = `<div class="pane-placeholder">正在载入讲义…</div>`;
    right.innerHTML = t0Path
      ? `<div class="pane-placeholder">正在载入对应 T0 底本…</div>`
      : `<div class="pane-placeholder">此篇属课外拓展，本地尚无 T0 底本。<br/>可点击左侧汉字查字义。</div>`;

    const pLeft = apiJson(`/api/doc?path=${encodeURIComponent(t1Path)}`)
      .then((d1) => {
        if (mySeq !== seq.comparePair) return;
        left.innerHTML = `
          <div class="doc-header">
            <div class="doc-badges">${tierBadge(d1.source_tier, d1.group_type)} <span class="tag tag-match">被审视对象</span></div>
            <h2 class="doc-title" style="font-size:20px">${escHtml(d1.title)}</h2>
            <div class="doc-colophon"><span>${escHtml(d1.volume || "")}</span><span>${escHtml(d1.page_range || "")}</span><span>${escHtml(d1.path)}</span></div>
          </div>
          <div class="doc-body">${renderMarkdown(d1.body, true)}</div>
        `;
      })
      .catch((err) => {
        if (mySeq !== seq.comparePair) return;
        left.innerHTML = `<div class="pane-placeholder">讲义载入失败：${escHtml(err.message)}</div>`;
      });

    const pRight = t0Path
      ? apiJson(`/api/doc?path=${encodeURIComponent(t0Path)}`)
          .then((d0) => {
            if (mySeq !== seq.comparePair) return;
            const rightBadge =
              d0.source_tier === "T1-REF" || d0.group_type === "待补占位"
                ? `<span class="tag" style="background:#fff3cd;color:#8a5a00;border:1px solid #e6c677">非 T0 · 占位参考</span>`
                : `<span class="tag tag-match">权威基准</span>`;
            right.innerHTML = `
              <div class="doc-header">
                <div class="doc-badges">${tierBadge(d0.source_tier, d0.group_type)} ${rightBadge}</div>
                <h2 class="doc-title" style="font-size:20px">${escHtml(d0.title)}</h2>
                <div class="doc-colophon"><span>${escHtml(d0.source_book || d0.volume || "")}</span><span>${escHtml(d0.page_range || "")}</span><span>${escHtml(d0.path)}</span></div>
              </div>
              <div class="doc-body">${renderMarkdown(d0.body, true)}</div>
              ${renderPageImagesHtml(d0.page_images)}
            `;
            bindPageImageCards(right);
          })
          .catch((err) => {
            if (mySeq !== seq.comparePair) return;
            right.innerHTML = `<div class="pane-placeholder">T0 底本载入失败：${escHtml(err.message)}</div>`;
          })
      : Promise.resolve();

    await Promise.all([pLeft, pRight]);
  }

  async function lookupDictChar(ch) {
    const mySeq = ++seq.dict;
    const drawer = $("#dictDrawer");
    const title = $("#dictCharTitle");
    const body = $("#dictDrawerBody");
    title.textContent = `字笺 · ${ch}`;
    body.innerHTML = `<p class="muted">正在检阅本地古汉语字典（优先《古汉语常用字字典》）…</p>`;
    drawer.inert = false;
    drawer.classList.add("open");
    drawer.setAttribute("aria-hidden", "false");

    try {
      const data = await apiJson(`/api/dict?char=${encodeURIComponent(ch)}`);
      if (mySeq !== seq.dict) return;

      const entries = Array.isArray(data.entries) ? data.entries : [];
      if (!entries.length) {
        body.innerHTML = `<p class="muted">本地古汉语字典未收录「${escHtml(ch)}」字条。</p>`;
        return;
      }

      body.innerHTML = entries
        .map(
          (e) => `
            <div class="dict-entry">
              <div class="dict-source">${escHtml(e.source_book || "古汉语字典")} · ${escHtml(e.path)}</div>
              <div class="doc-body">${renderMarkdown(e.body, false)}</div>
            </div>
          `
        )
        .join("");
    } catch (err) {
      if (mySeq !== seq.dict) return;
      body.innerHTML = `<p class="muted">字典查询失败：${escHtml(err.message)}</p>`;
    }
  }

  function closeDictDrawer() {
    const drawer = $("#dictDrawer");
    drawer.classList.remove("open");
    drawer.setAttribute("aria-hidden", "true");
    drawer.inert = true;
  }

  async function deleteReportById(rid, title = "") {
    const label = title ? `「${title}」` : rid;
    if (!window.confirm(`确定要删除历史记录 ${label} 吗？删除后无法恢复。`)) {
      return false;
    }
    try {
      await apiJson(`/api/reports/${encodeURIComponent(rid)}`, { method: "DELETE" });
      state.reportsCache = state.reportsCache.filter((x) => x.id !== rid);
      if (state.currentReport && state.currentReport.id === rid) {
        state.currentReport = null;
        clearReportHashIfNeeded();
        switchView("reports");
      } else {
        renderReportsList();
      }
      showToast("已删除该历史记录");
      return true;
    } catch (err) {
      showToast(`删除失败：${err.message}`);
      return false;
    }
  }

  function renderReportsList() {
    const list = $("#reportsList");
    const filter = ($("#reportKindFilter") && $("#reportKindFilter").value) || "all";
    const items = state.reportsCache.filter((x) => filter === "all" || normalizeKind(x.kind) === filter);
    if (!items.length) {
      list.innerHTML = `<div class="letter-sheet"><div class="pane-placeholder">此分类下暂无逐字稿记录。<br/>当同事的 Agent 写完逐字稿、备课稿或审校结果并推送至 <code>POST /api/reports</code> 后，将自动出现在此处。</div></div>`;
      return;
    }
    list.innerHTML = items
      .map(
        (r) => `
          <div class="result-item report-row" data-rid="${escHtml(r.id)}" role="button" tabindex="0">
            <div class="result-head">
              ${kindBadge(r.kind)}
              <span class="result-title">${escHtml(r.title)}</span>
              ${r.lesson ? `<span class="tag tag-match">${escHtml(r.lesson)}</span>` : ""}
              <span class="result-meta">${escHtml(r.author)} · ${escHtml(r.created_at)}</span>
              <button type="button" class="btn-delete-row" data-del-rid="${escHtml(r.id)}" data-del-title="${escHtml(r.title)}" title="删除此条历史记录">删除</button>
            </div>
            ${r.summary ? `<p class="result-snippet">${escHtml(r.summary)}</p>` : ""}
            <div class="result-path">直达链接：#report/${escHtml(r.id)}</div>
          </div>
        `
      )
      .join("");
  }

  async function loadReports() {
    const mySeq = ++seq.reports;
    const list = $("#reportsList");
    list.innerHTML = `<div class="pane-placeholder">正在读取逐字稿记录…</div>`;
    try {
      const data = await apiJson("/api/reports");
      if (mySeq !== seq.reports) return;
      state.reportsCache = Array.isArray(data.items) ? data.items : [];
      renderReportsList();
    } catch (err) {
      if (mySeq !== seq.reports) return;
      list.innerHTML = `<div class="letter-sheet"><div class="pane-placeholder">逐字稿列表加载失败：${escHtml(err.message)}</div></div>`;
    }
  }

  function renderRefDocHtml(doc) {
    if (!doc) return `<div class="pane-placeholder">暂无对应典籍。</div>`;
    const meta = [doc.source_book || doc.volume, doc.page_range, doc.path].filter(Boolean);
    return `
      <div class="doc-header">
        <div class="doc-badges">
          ${tierBadge(doc.source_tier, doc.group_type)}
          <span class="tag tag-match">${escHtml(doc.group_type || "")}</span>
        </div>
        <h2 class="doc-title">${escHtml(doc.title)}</h2>
        <div class="doc-colophon">${meta.map((x) => `<span>${escHtml(x)}</span>`).join("")}</div>
      </div>
      <div class="doc-body">${renderMarkdown(doc.body || "", doc.group_type !== "古汉语字典")}</div>
      ${renderPageImagesHtml(doc.page_images)}
    `;
  }

  function renderReportRefPane() {
    const r = state.currentReport;
    if (!r) return;
    const refs = r.refs || {};
    const t0List = Array.isArray(refs.t0_textbooks) ? refs.t0_textbooks : [];
    const t1List = Array.isArray(refs.t1_handouts) ? refs.t1_handouts : [];
    const citedList = Array.isArray(refs.cited_docs) ? refs.cited_docs : [];
    const keyDict = Array.isArray(refs.key_dict) ? refs.key_dict : [];
    const pageImgs = Array.isArray(refs.page_images) ? refs.page_images : [];

    const t0Groups = new Set(t0List.map((d) => d.group_type).filter(Boolean));
    const t0TabName = t0Groups.size === 1 && t0Groups.has("教材")
      ? "T0 教材"
      : t0Groups.size === 1 && t0Groups.has("文选")
        ? "T0 文选"
        : "T0 底本";

    const tabs = [];
    if (t0List.length) tabs.push({ id: "t0", label: `${t0TabName}${t0List.length > 1 ? ` (${t0List.length})` : ""}` });
    if (pageImgs.length) tabs.push({ id: "imgs", label: `原书影印 (${pageImgs.length})` });
    if (t1List.length) tabs.push({ id: "t1", label: `T1 讲义${t1List.length > 1 ? ` (${t1List.length})` : ""}` });
    if (keyDict.length) tabs.push({ id: "dict", label: `重点字词 (${keyDict.length})` });
    if (citedList.length) tabs.push({ id: "cited", label: `引用证据 (${citedList.length})` });
    if (state.reportCustomDoc) tabs.push({ id: "custom", label: "当前查阅" });
    tabs.push({ id: "search", label: "换底本" });

    if (!tabs.some((t) => t.id === state.reportRefTab)) {
      state.reportRefTab = tabs[0].id;
      state.reportRefIdx = 0;
    }

    $("#refTabs").innerHTML = tabs
      .map(
        (t) =>
          `<button type="button" class="ref-tab ${t.id === state.reportRefTab ? "active" : ""}" data-reftab="${t.id}">${escHtml(t.label)}</button>`
      )
      .join("");

    const subbar = $("#refSubbar");
    const body = $("#refPaneBody");
    subbar.innerHTML = "";

    const tab = state.reportRefTab;
    if (tab === "t0") {
      const idx = Math.min(state.reportRefIdx, t0List.length - 1);
      if (t0List.length > 1) {
        subbar.innerHTML = `<select class="select-ink" id="refDocSelect">${t0List
          .map((d, i) => `<option value="${i}" ${i === idx ? "selected" : ""}>${escHtml(d.title)}（${escHtml(d.volume || d.path)}）</option>`)
          .join("")}</select>`;
      }
      body.innerHTML = renderRefDocHtml(t0List[idx]);
    } else if (tab === "imgs") {
      body.innerHTML = renderPageImagesHtml(pageImgs);
    } else if (tab === "t1") {
      const idx = Math.min(state.reportRefIdx, t1List.length - 1);
      if (t1List.length > 1) {
        subbar.innerHTML = `<select class="select-ink" id="refDocSelect">${t1List
          .map((d, i) => `<option value="${i}" ${i === idx ? "selected" : ""}>${escHtml(d.title)}（${escHtml(d.path)}）</option>`)
          .join("")}</select>`;
      }
      body.innerHTML = renderRefDocHtml(t1List[idx]);
    } else if (tab === "cited") {
      const idx = Math.min(state.reportRefIdx, citedList.length - 1);
      if (citedList.length > 1) {
        subbar.innerHTML = `<select class="select-ink" id="refDocSelect">${citedList
          .map((d, i) => `<option value="${i}" ${i === idx ? "selected" : ""}>[${escHtml(d.source_tier)}] ${escHtml(d.title)} · ${escHtml(d.path)}</option>`)
          .join("")}</select>`;
      }
      body.innerHTML = renderRefDocHtml(citedList[idx]);
    } else if (tab === "dict") {
      body.innerHTML = keyDict
        .map(
          (item) => `
            <div class="ref-dict-card">
              <div class="ref-dict-char-head">
                <span class="ref-dict-char">${escHtml(item.char)}</span>
                <span class="tag tag-t0-dict">T0 字典</span>
              </div>
              ${(Array.isArray(item.entries) ? item.entries : [])
                .map(
                  (e) => `
                    <div class="dict-source">${escHtml(e.source_book || "古汉语字典")} · ${escHtml(e.path)}</div>
                    <div class="doc-body">${renderMarkdown(e.body, false)}</div>
                  `
                )
                .join("")}
            </div>
          `
        )
        .join("");
    } else if (tab === "custom") {
      body.innerHTML = renderRefDocHtml(state.reportCustomDoc);
    } else if (tab === "search") {
      subbar.innerHTML = `
        <input type="text" id="refSearchInput" class="ref-search-input" placeholder="搜篇名、字词或原句，如：爱莲说、蕃、判断句…" />
        <button type="button" id="btnRefSearch" class="btn-ghost">检索</button>
      `;
      body.innerHTML = `<div class="pane-placeholder">输入关键词，在右栏调出教材、字典、王力通论或讲义并排对账。</div>`;
    }
    bindPageImageCards(body);
    body.scrollTop = 0;
  }

  async function openPathInRightPane(docPath) {
    const mySeq = ++seq.refPane;
    const reportId = state.currentReport && state.currentReport.id;
    try {
      const doc = await apiJson(`/api/doc?path=${encodeURIComponent(docPath)}`);
      if (mySeq !== seq.refPane || !state.currentReport || state.currentReport.id !== reportId) return;

      state.reportCustomDoc = doc;
      state.reportRefTab = "custom";
      if (state.reportSingleCol) {
        state.reportSingleCol = false;
        $("#reportSplit").classList.remove("single-col");
        const tog = $("#btnToggleSplit");
        if (tog) tog.textContent = "切换单栏";
        updateWideMode();
      }
      renderReportRefPane();
    } catch (err) {
      if (mySeq !== seq.refPane) return;
      showToast(err.status === 404 ? "未找到该文献" : `载入底本失败：${err.message}`);
    }
  }

  async function doRefPaneSearch() {
    const inp = $("#refSearchInput");
    if (!inp) return;
    const q = inp.value.trim();
    if (!q) return;
    const mySeq = ++seq.refPane;
    const reportId = state.currentReport && state.currentReport.id;
    const body = $("#refPaneBody");
    body.innerHTML = `<div class="pane-placeholder">正在检索「${escHtml(q)}」…</div>`;

    try {
      const data = await apiJson(`/api/search?q=${encodeURIComponent(q)}&tiers=T0,T1&limit=20`);
      if (mySeq !== seq.refPane || state.reportRefTab !== "search" || (state.currentReport && state.currentReport.id) !== reportId) {
        return;
      }
      const results = Array.isArray(data.results) ? data.results : [];
      if (!results.length) {
        body.innerHTML = `<div class="pane-placeholder">库中逐字未找到「${escHtml(q)}」。</div>`;
        return;
      }
      body.innerHTML = `<div class="ref-pick-list">${results
        .map(
          (x) => `
            <div class="ref-pick-item" data-pick-path="${escHtml(x.path)}">
              <div class="ref-pick-title">${tierBadge(x.source_tier, x.group_type)} ${escHtml(x.title)}</div>
              <div class="ref-pick-meta">${escHtml(x.path)}${x.volume ? ` · ${escHtml(x.volume)}` : ""}</div>
            </div>
          `
        )
        .join("")}</div>`;
    } catch (err) {
      if (mySeq !== seq.refPane || state.reportRefTab !== "search") return;
      body.innerHTML = `<div class="pane-placeholder">检索失败：${escHtml(err.message)}</div>`;
    }
  }

  async function openReport(rid) {
    const mySeq = ++seq.reader;
    seq.refPane += 1;
    try {
      const r = await apiJson(`/api/reports/${encodeURIComponent(rid)}`);
      if (mySeq !== seq.reader) return;

      state.currentReport = r;
      state.reportCustomDoc = null;
      state.reportSingleCol = false;
      state.reportRefIdx = 0;

      const refs = r.refs || {};
      if ((refs.t0_textbooks || []).length) state.reportRefTab = "t0";
      else if ((refs.t1_handouts || []).length) state.reportRefTab = "t1";
      else if ((refs.cited_docs || []).length) state.reportRefTab = "cited";
      else if ((refs.key_dict || []).length) state.reportRefTab = "dict";
      else state.reportRefTab = "search";

      const kind = normalizeKind(r.kind);
      const leftSheet = $("#reportLeftSheet");
      const actions = $("#readerActions");

      const btns = [
        `<button class="btn-ghost" id="btnToggleSplit">切换单栏</button>`,
        `<button class="btn-ghost" id="btnPrintReport">打印 / 存 PDF</button>`,
        `<button class="btn-ghost" id="btnCopyReportMd">复制 Markdown</button>`,
        `<button class="btn-ghost btn-danger-ghost" id="btnDeleteReport" data-del-rid="${escHtml(r.id)}" data-del-title="${escHtml(r.title)}">删除此稿</button>`,
      ];
      if (r.source_url && /^https?:\/\//.test(r.source_url)) {
        btns.unshift(`<a class="btn-ghost" href="${escHtml(r.source_url)}" target="_blank" rel="noopener" style="text-decoration:none">打开原稿链接 ↗</a>`);
      }
      actions.innerHTML = btns.join("");
      actions.dataset.reportMd = r.body_md || "";

      const colophon = [
        r.lesson ? `篇目：${r.lesson}` : "",
        r.author ? `落款：${r.author}` : "",
        r.created_at ? `时间：${r.created_at}` : "",
      ]
        .filter(Boolean)
        .map((x) => `<span>${escHtml(x)}</span>`)
        .join("");

      let wordCountBadge = "";
      if (kind === "逐字稿") {
        const cnt = countSpokenScriptChars(r.body_md || "");
        const cls = cnt <= 1000 ? "word-count-ok" : "word-count-over";
        const label = cnt <= 1000 ? `口播约 ${cnt} 字（≤1000）` : `口播约 ${cnt} 字（超 1000 字）`;
        wordCountBadge = `<span class="tag ${cls}">${label}</span>`;
      }

      leftSheet.innerHTML = `
        <div class="doc-header">
          <div class="doc-badges">
            ${kindBadge(kind)}
            ${r.lesson ? `<span class="tag tag-t1">${escHtml(r.lesson)}</span>` : ""}
            ${wordCountBadge}
          </div>
          <h1 class="doc-title">${escHtml(r.title)}</h1>
          <div class="doc-colophon">${colophon}</div>
          <div class="doc-tip">左栏为待检文笺，右栏自动并排呈现知识库 T0/T1 底本与重点字词；点任意汉字亦可唤出字典</div>
        </div>
        ${r.summary ? `<div class="report-summary-box"><strong>提要：</strong>${escHtml(r.summary)}</div>` : ""}
        <div class="doc-body">${renderMarkdown(r.body_md || "", true, true, true)}</div>
        <div class="doc-footer">
          <span>文笺编号：${escHtml(r.id)}</span>
          <span>双栏对账模式</span>
        </div>
      `;

      state.prevView = "reports";
      $("#readerSheet").style.display = "none";
      const split = $("#reportSplit");
      split.style.display = "";
      split.classList.remove("single-col");
      renderReportRefPane();
      switchView("reader");
      window.scrollTo({ top: 0, behavior: "smooth" });
    } catch (err) {
      if (mySeq !== seq.reader) return;
      showToast(err.status === 404 ? "未找到该文笺" : `文笺载入失败：${err.message}`);
    }
  }

  function handleHashRoute() {
    const m = location.hash.match(/^#report\/([A-Za-z0-9_-]+)$/);
    if (m) {
      openReport(m[1]);
    } else if (state.currentView === "reader" && $("#reportSplit").style.display !== "none") {
      switchView("reports");
    }
  }

  // 事件绑定
  $("#brandHome").addEventListener("click", () => switchView("search"));
  $("#brandHome").addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      switchView("search");
    }
  });
  $$(".nav-tab").forEach((btn) => btn.addEventListener("click", () => switchView(btn.dataset.view)));

  $("#btnSearch").addEventListener("click", () => doSearch());
  $("#searchInput").addEventListener("keydown", (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === "Enter") doSearch();
  });

  // 信源 T2-PENDING 与 典籍 待核 联动，避免勾了待核信源却被分组过滤掉
  const tierT2 = $('input[name="tier"][value="T2-PENDING"]');
  const groupT2 = $('input[name="group"][value="待核"]');
  if (tierT2 && groupT2) {
    tierT2.addEventListener("change", () => {
      groupT2.checked = tierT2.checked;
    });
    groupT2.addEventListener("change", () => {
      if (groupT2.checked && !tierT2.checked) tierT2.checked = true;
    });
  }

  $$('input[name="tier"], input[name="group"]').forEach((cb) => {
    cb.addEventListener("change", () => {
      if (state.lastQuery) doSearch();
    });
  });

  $$(".hint-link").forEach((btn) => {
    btn.addEventListener("click", () => doSearch(btn.dataset.q));
  });

  $("#searchResults").addEventListener("click", (e) => {
    const item = e.target.closest(".result-item");
    if (item) openDocument(item.dataset.path, item.dataset.heading);
  });
  $("#searchResults").addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      const item = e.target.closest(".result-item");
      if (item) {
        e.preventDefault();
        openDocument(item.dataset.path, item.dataset.heading);
      }
    }
  });

  $("#btnBack").addEventListener("click", () => switchView(state.prevView || "search"));

  $("#readerActions").addEventListener("click", async (e) => {
    const copyBtn = e.target.closest("#btnCopyCite");
    if (copyBtn) {
      try {
        await copyText(copyBtn.dataset.cite);
        showToast(`已复制引用路径：${copyBtn.dataset.cite}`);
      } catch (err) {
        showToast(`复制失败：${err.message}`);
      }
      return;
    }
    const cmpBtn = e.target.closest("#btnOpenCompare");
    if (cmpBtn) {
      const t1 = cmpBtn.dataset.t1;
      switchView("compare", { skipAutoCompareLoad: true });
      $("#compareFilter").value = "all";
      if ($("#compareSearchInput")) $("#compareSearchInput").value = "";
      if (state.compareItems.length) {
        renderCompareOptions(t1);
      } else {
        loadCompareList(t1);
      }
      return;
    }
    if (e.target.closest("#btnToggleSplit")) {
      state.reportSingleCol = !state.reportSingleCol;
      $("#reportSplit").classList.toggle("single-col", state.reportSingleCol);
      e.target.closest("#btnToggleSplit").textContent = state.reportSingleCol ? "恢复双栏校对" : "切换单栏";
      updateWideMode();
      return;
    }
    const delDetailBtn = e.target.closest("#btnDeleteReport");
    if (delDetailBtn) {
      await deleteReportById(delDetailBtn.dataset.delRid, delDetailBtn.dataset.delTitle || "");
      return;
    }
    if (e.target.closest("#btnPrintReport")) {
      window.print();
      return;
    }
    if (e.target.closest("#btnCopyReportMd")) {
      const md = $("#readerActions").dataset.reportMd || "";
      try {
        await copyText(md);
        showToast("已复制文笺 Markdown");
      } catch (err) {
        showToast(`复制失败：${err.message}`);
      }
    }
  });

  // 文笺右栏对照面板交互
  $("#refTabs").addEventListener("click", (e) => {
    const btn = e.target.closest(".ref-tab");
    if (!btn) return;
    seq.refPane += 1;
    state.reportRefTab = btn.dataset.reftab;
    state.reportRefIdx = 0;
    renderReportRefPane();
  });

  $("#refSubbar").addEventListener("change", (e) => {
    if (e.target.id === "refDocSelect") {
      seq.refPane += 1;
      state.reportRefIdx = parseInt(e.target.value, 10) || 0;
      renderReportRefPane();
    }
  });

  $("#refSubbar").addEventListener("click", (e) => {
    if (e.target.closest("#btnRefSearch")) {
      doRefPaneSearch();
    }
  });

  $("#refSubbar").addEventListener("keydown", (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.target.id === "refSearchInput" && e.key === "Enter") {
      doRefPaneSearch();
    }
  });

  $("#refPaneBody").addEventListener("click", (e) => {
    const pick = e.target.closest(".ref-pick-item");
    if (pick && pick.dataset.pickPath) {
      openPathInRightPane(pick.dataset.pickPath);
    }
  });

  $("#btnRefreshReports").addEventListener("click", () => loadReports());
  $("#reportKindFilter").addEventListener("change", () => renderReportsList());

  function openReportRow(row) {
    if (!row || !row.dataset.rid) return;
    const targetHash = `#report/${row.dataset.rid}`;
    if (location.hash === targetHash) {
      openReport(row.dataset.rid);
    } else {
      location.hash = targetHash;
    }
  }

  $("#reportsList").addEventListener("click", (e) => {
    const delBtn = e.target.closest(".btn-delete-row");
    if (delBtn) {
      e.stopPropagation();
      deleteReportById(delBtn.dataset.delRid, delBtn.dataset.delTitle || "");
      return;
    }
    openReportRow(e.target.closest(".report-row"));
  });
  $("#reportsList").addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      const row = e.target.closest(".report-row");
      if (row) {
        e.preventDefault();
        openReportRow(row);
      }
    }
  });

  window.addEventListener("hashchange", handleHashRoute);

  // 书目侧栏与筛选
  $("#shelfSidebar").addEventListener("click", (e) => {
    const gBtn = e.target.closest(".shelf-btn");
    if (gBtn) {
      $$(".shelf-btn").forEach((x) => x.classList.remove("active"));
      gBtn.classList.add("active");
      state.browseGroup = gBtn.dataset.group;
      state.browseVolume = "";
      renderVolumeFilters();
      loadBrowse();
      return;
    }
    const vBtn = e.target.closest(".vol-btn");
    if (vBtn) {
      state.browseVolume = vBtn.dataset.vol;
      renderVolumeFilters();
      loadBrowse();
    }
  });

  $("#browseFilterInput").addEventListener("input", () => {
    clearTimeout(browseTimer);
    browseTimer = setTimeout(() => loadBrowse(), 180);
  });

  $("#browseList").addEventListener("click", (e) => {
    if (e.target.closest("#btnRetryBrowse")) {
      loadBrowse();
      return;
    }
    const row = e.target.closest(".catalog-row");
    if (row) openDocument(row.dataset.path);
  });
  $("#browseList").addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      const row = e.target.closest(".catalog-row");
      if (row) {
        e.preventDefault();
        openDocument(row.dataset.path);
      }
    }
  });

  // 讲义校对检索与切换
  let compareSearchTimer = null;
  if ($("#compareSearchInput")) {
    $("#compareSearchInput").addEventListener("input", () => {
      clearTimeout(compareSearchTimer);
      compareSearchTimer = setTimeout(() => renderCompareOptions(), 150);
    });
  }
  $("#compareFilter").addEventListener("change", () => renderCompareOptions());
  $("#compareSelect").addEventListener("change", (e) => {
    const opt = e.target.selectedOptions[0];
    if (opt) loadComparePair(opt.value, opt.dataset.t0 || "");
  });

  // 合并全局点击委托：库内引用链接优先，不再同时触发查字典抽屉
  document.addEventListener("click", (e) => {
    const link = e.target.closest(".kb-cite-link");
    if (link && link.dataset.kbPath) {
      if ($("#reportSplit") && $("#reportSplit").style.display !== "none") {
        openPathInRightPane(link.dataset.kbPath);
      } else {
        openDocument(link.dataset.kbPath);
      }
      return;
    }
    const span = e.target.closest(".cjk-char");
    if (span && span.dataset.ch) {
      lookupDictChar(span.dataset.ch);
    }
  });

  $("#btnCloseDict").addEventListener("click", closeDictDrawer);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeDictDrawer();
  });

  // 换数据包：弹出本地目录选择器，加载完成后刷新视图
  $("#btnReload").addEventListener("click", () => {
    if (window.WenyanLocalDB) {
      window.WenyanLocalDB.openPicker();
    }
  });

  window.addEventListener("wenyan:localdb-ready", async (ev) => {
    const info = ev.detail || {};
    showToast(`已载入本地数据包（${info.pngs || 0} 张原书页图）`);
    delete $("#browseList").dataset.loaded;
    state.compareItems = [];
    await loadStats();
    if (state.lastQuery) doSearch();
    if (state.currentView === "browse") loadBrowse();
    if (state.currentView === "compare") loadCompareList();
    if (state.currentView === "reports") loadReports();
  });

  function openImgLightbox(url, name) {
    const old = document.getElementById("imgLightbox");
    if (old) old.remove();
    const box = document.createElement("div");
    box.id = "imgLightbox";
    box.className = "img-lightbox";
    box.innerHTML = `
      <img src="${escHtml(url)}" alt="${escHtml(name)}" />
      <div class="img-lightbox-bar">
        <span>${escHtml(name)}</span>
        <a href="${escHtml(url)}" target="_blank" rel="noopener" style="color:#ffd98e;">新标签页打开</a>
        <button type="button" id="btnCloseLightbox">关闭 (ESC)</button>
      </div>
    `;
    const close = () => {
      box.remove();
      document.removeEventListener("keydown", onKey);
    };
    const onKey = (e) => {
      if (e.key === "Escape") close();
    };
    box.addEventListener("click", (e) => {
      if (e.target === box || e.target.id === "btnCloseLightbox") close();
    });
    document.addEventListener("keydown", onKey);
    document.body.appendChild(box);
  }

  // 初始化
  loadStats();
  handleHashRoute();
})();
