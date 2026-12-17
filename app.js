/* ==========================================================================
   ZPD 晨读 — Private Client-Side GitHub Reader
   Zero backend. Token stays in localStorage and talks directly to api.github.com.
   ========================================================================== */

(() => {
  'use strict';

  const STORAGE_KEYS = {
    config: 'zpd_reader_config_v1',
    prefs: 'zpd_reader_prefs_v1',
    cache: 'zpd_reader_cache_v1',
    draftPrefix: 'zpd_reader_draft_',
  };

  const THEME_META_COLORS = {
    paper: '#FAF8F4',
    sepia: '#F4ECD8',
    night: '#141413',
  };

  const state = {
    config: null,       // { owner, repo, branch, token }
    prefs: { theme: 'paper', font: 'serif', size: 'md' },
    articles: [],       // [{ path, filename, day, date, title, quadrant, concept, anchors, level, status }]
    ledgerMeta: { level: '', count: '' },
    currentView: null,  // { kind: 'article' | 'doc', path: string }
    filterQuad: 'all',
    searchQuery: '',
  };

  const $ = (id) => document.getElementById(id);

  // --------------------------------------------------------------------------
  // Persistence Helpers
  // --------------------------------------------------------------------------

  function loadConfig() {
    try {
      const raw = localStorage.getItem(STORAGE_KEYS.config);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (parsed && parsed.owner && parsed.repo && parsed.token) return parsed;
    } catch (_) {}
    return null;
  }

  function saveConfig(cfg) {
    localStorage.setItem(STORAGE_KEYS.config, JSON.stringify(cfg));
  }

  function loadPrefs() {
    try {
      const raw = localStorage.getItem(STORAGE_KEYS.prefs);
      if (raw) return { ...state.prefs, ...JSON.parse(raw) };
    } catch (_) {}
    return state.prefs;
  }

  function savePrefs() {
    localStorage.setItem(STORAGE_KEYS.prefs, JSON.stringify(state.prefs));
  }

  function loadCache() {
    try {
      const raw = localStorage.getItem(STORAGE_KEYS.cache);
      return raw ? JSON.parse(raw) : { files: {}, index: null };
    } catch (_) {
      return { files: {}, index: null };
    }
  }

  function saveCache(cacheObj) {
    try {
      localStorage.setItem(STORAGE_KEYS.cache, JSON.stringify(cacheObj));
    } catch (_) {
      // Ignore quota exceeded on very large archives
    }
  }

  function clearCache() {
    localStorage.removeItem(STORAGE_KEYS.cache);
  }

  // --------------------------------------------------------------------------
  // Preferences / Theme Application
  // --------------------------------------------------------------------------

  function applyPrefs() {
    const { theme, font, size } = state.prefs;
    document.documentElement.dataset.theme = theme;
    document.documentElement.dataset.font = font;
    document.documentElement.dataset.size = size;

    const metaTheme = $('meta-theme-color');
    if (metaTheme) metaTheme.content = THEME_META_COLORS[theme] || '#FAF8F4';

    document.querySelectorAll('#theme-controls .seg-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.themeVal === theme);
    });
    document.querySelectorAll('#font-controls .seg-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.fontVal === font);
    });
    document.querySelectorAll('#size-controls .seg-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.sizeVal === size);
    });
  }

  // --------------------------------------------------------------------------
  // GitHub REST API Client (Direct Browser -> api.github.com)
  // --------------------------------------------------------------------------

  function encodeRepoPath(path) {
    return path.split('/').map(encodeURIComponent).join('/');
  }

  async function ghFetchJson(cfg, apiPath) {
    const url = `https://api.github.com${apiPath}`;
    const res = await fetch(url, {
      cache: 'no-store',
      headers: {
        Authorization: `Bearer ${cfg.token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
    });
    if (!res.ok) {
      const err = new Error(`GitHub API ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return res.json();
  }

  async function ghFetchRaw(cfg, filePath) {
    const encoded = encodeRepoPath(filePath);
    const url = `https://api.github.com/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/contents/${encoded}?ref=${encodeURIComponent(cfg.branch)}`;
    const res = await fetch(url, {
      cache: 'no-store',
      headers: {
        Authorization: `Bearer ${cfg.token}`,
        Accept: 'application/vnd.github.raw+json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
    });
    if (!res.ok) {
      const err = new Error(`GitHub Raw ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return res.text();
  }

  // --------------------------------------------------------------------------
  // Ledger Parser & Article Index Builder
  // --------------------------------------------------------------------------

  function parseLedger(markdown) {
    const byPath = new Map();
    const meta = { level: '', count: '' };

    const levelMatch = markdown.match(/当前难度水位[：:]\s*`?([^`\n（(]+)/);
    if (levelMatch) meta.level = levelMatch[1].trim();

    const countMatch = markdown.match(/累计生成篇数[：:]\s*`?(\d+)/);
    if (countMatch) meta.count = countMatch[1].trim();

    const lines = markdown.split(/\r?\n/);
    for (const line of lines) {
      if (!line.trim().startsWith('|')) continue;
      const cells = line.split('|').slice(1, -1).map((c) => c.trim());
      if (cells.length < 7) continue;
      if (/^:?-+:?$/.test(cells[0]) || cells[0] === '期数') continue;

      const day = cells[0];
      const date = cells[1];
      const rawTitle = cells[2];
      const quadrant = cells[3] || '';
      const concept = cells[4] || '';
      const anchors = cells[5] || '';
      const level = cells[6] || '';
      const status = cells[7] || '';

      let title = rawTitle;
      let linkPath = '';
      const linkMatch = rawTitle.match(/^\[(.+?)\]\((.+?)\)$/);
      if (linkMatch) {
        title = linkMatch[1].trim();
        linkPath = linkMatch[2].trim().replace(/^\.\//, '');
      }

      if (linkPath) {
        byPath.set(linkPath, { day, date, title, quadrant, concept, anchors, level, status });
      }
    }

    return { byPath, meta };
  }

  function extractDayNumber(str) {
    const m = (str || '').match(/day\s*0*(\d+)/i);
    return m ? parseInt(m[1], 10) : 0;
  }

  function inferTitleFromFilename(name) {
    return name
      .replace(/\.md$/i, '')
      .replace(/^\d{4}-\d{2}-\d{2}-/, '')
      .replace(/^day\d+-/i, '')
      .replace(/[-_]+/g, ' ');
  }

  function inferDateFromFilename(name) {
    const m = name.match(/^(\d{4}-\d{2}-\d{2})/);
    return m ? m[1] : '';
  }

  async function syncRepositoryIndex({ force = false } = {}) {
    const cfg = state.config;
    const cache = loadCache();

    if (!force && cache.index && Array.isArray(cache.index.articles)) {
      state.articles = cache.index.articles;
      state.ledgerMeta = cache.index.ledgerMeta || { level: '', count: '' };
      renderArchiveList();
      updateDrawerStats();
    }

    let ledgerMd = '';
    try {
      ledgerMd = await ghFetchRaw(cfg, 'ledger.md');
      cache.files['ledger.md'] = ledgerMd;
    } catch (_) {}

    const { byPath, meta } = parseLedger(ledgerMd);
    state.ledgerMeta = meta;

    let dirEntries = [];
    try {
      const encoded = encodeRepoPath('articles');
      dirEntries = await ghFetchJson(
        cfg,
        `/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/contents/${encoded}?ref=${encodeURIComponent(cfg.branch)}`
      );
      if (!Array.isArray(dirEntries)) dirEntries = [];
    } catch (err) {
      if (err.status !== 404) throw err;
    }

    const mdFiles = dirEntries.filter(
      (item) => item.type === 'file' && /\.md$/i.test(item.name)
    );

    const articles = mdFiles.map((file) => {
      const ledgerInfo = byPath.get(file.path) || {};
      const dayNum = extractDayNumber(ledgerInfo.day || file.name);
      return {
        path: file.path,
        filename: file.name,
        sha: file.sha,
        dayNum,
        day: ledgerInfo.day || (dayNum ? `Day ${String(dayNum).padStart(3, '0')}` : '早读'),
        date: ledgerInfo.date || inferDateFromFilename(file.name),
        title: ledgerInfo.title || inferTitleFromFilename(file.name),
        quadrant: ledgerInfo.quadrant || '',
        concept: ledgerInfo.concept || '',
        anchors: ledgerInfo.anchors || '',
        level: ledgerInfo.level || meta.level || 'L3.5',
        status: ledgerInfo.status || '',
      };
    });

    // Sort newest first: higher dayNum, then date desc, then filename desc
    articles.sort((a, b) => {
      if (b.dayNum !== a.dayNum) return b.dayNum - a.dayNum;
      if (b.date !== a.date) return b.date.localeCompare(a.date);
      return b.filename.localeCompare(a.filename);
    });

    state.articles = articles;
    cache.index = { articles, ledgerMeta: meta, updatedAt: Date.now() };
    saveCache(cache);

    renderArchiveList();
    updateDrawerStats();
    return articles;
  }

  async function fetchMarkdownFile(filePath, { force = false } = {}) {
    const cache = loadCache();
    if (!force && cache.files && typeof cache.files[filePath] === 'string') {
      return cache.files[filePath];
    }
    const content = await ghFetchRaw(state.config, filePath);
    cache.files = cache.files || {};
    cache.files[filePath] = content;
    saveCache(cache);
    return content;
  }

  // --------------------------------------------------------------------------
  // Markdown + KaTeX Renderer (Math-safe + DOMPurify-sanitized)
  // --------------------------------------------------------------------------

  function escapeHtml(str) {
    return str
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  function renderMarkdownWithMath(rawMd, { stripFirstH1 = false } = {}) {
    let md = rawMd.replace(/^\uFEFF/, '');
    let extractedTitle = '';

    if (stripFirstH1) {
      const h1Match = md.match(/^\s*#\s+(.+?)\s*(?:\r?\n|$)/);
      if (h1Match) {
        extractedTitle = h1Match[1].trim();
        md = md.slice(h1Match[0].length);
      }
    }

    // Step 1: Protect fenced code blocks & inline code from math extraction
    const codeTokens = [];
    md = md.replace(/```[\s\S]*?```/g, (m) => {
      const idx = codeTokens.push(m) - 1;
      return `@@CODE_BLOCK_${idx}@@`;
    });
    md = md.replace(/`[^`\n]+`/g, (m) => {
      const idx = codeTokens.push(m) - 1;
      return `@@CODE_INLINE_${idx}@@`;
    });

    // Step 2: Extract display and inline LaTeX math into safe placeholders
    const mathTokens = [];
    const pushMath = (expr, displayMode) => {
      const idx = mathTokens.push({ expr: expr.trim(), displayMode }) - 1;
      return `@@MATH_TOKEN_${idx}@@`;
    };

    // Display math: $$...$$ and \[...\]
    md = md.replace(/\$\$([\s\S]+?)\$\$/g, (_, expr) => pushMath(expr, true));
    md = md.replace(/\\\[([\s\S]+?)\\\]/g, (_, expr) => pushMath(expr, true));

    // Inline math: \(...\) and $...$ (avoiding escaped \$ and currency like $100; no lookbehind for universal Safari compatibility)
    md = md.replace(/\\\((.+?)\\\)/g, (_, expr) => pushMath(expr, false));
    md = md.replace(/(^|[^\\])\$([^\s$](?:[^$\n]*?[^\s$])?)\$(?!\d)/g, (_, lead, expr) => `${lead}${pushMath(expr, false)}`);

    // Restore code tokens before marked parses Markdown
    md = md.replace(/@@CODE_(?:BLOCK|INLINE)_(\d+)@@/g, (_, idx) => codeTokens[Number(idx)]);

    // Step 3: Render Markdown
    let html = '';
    if (window.marked && typeof window.marked.parse === 'function') {
      html = window.marked.parse(md, { gfm: true, breaks: false });
    } else {
      html = `<pre>${escapeHtml(md)}</pre>`;
    }

    // Step 4: Sanitize HTML
    if (window.DOMPurify && typeof window.DOMPurify.sanitize === 'function') {
      html = window.DOMPurify.sanitize(html, { USE_PROFILES: { html: true } });
    }

    // Step 5: Restore math placeholders with KaTeX rendered HTML
    html = html.replace(/@@MATH_TOKEN_(\d+)@@/g, (_, idx) => {
      const item = mathTokens[Number(idx)];
      if (!item) return '';
      if (window.katex && typeof window.katex.renderToString === 'function') {
        try {
          return window.katex.renderToString(item.expr, {
            displayMode: item.displayMode,
            throwOnError: false,
            strict: 'ignore',
          });
        } catch (_) {}
      }
      return `<code>${escapeHtml(item.expr)}</code>`;
    });

    return { html, extractedTitle };
  }

  function enhanceRenderedArticle(container) {
    // Wrap tables in horizontally scrollable container for iPhone
    container.querySelectorAll('table').forEach((table) => {
      if (table.parentElement && table.parentElement.classList.contains('table-wrap')) return;
      const wrap = document.createElement('div');
      wrap.className = 'table-wrap';
      table.parentNode.insertBefore(wrap, table);
      wrap.appendChild(table);
    });

    // Intercept relative links to articles/*.md so clicking inside ledger.md opens inside the reader!
    container.querySelectorAll('a[href]').forEach((a) => {
      const href = a.getAttribute('href') || '';
      if (/^https?:\/\//i.test(href)) {
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
      } else if (/\.md$/i.test(href)) {
        a.addEventListener('click', (e) => {
          e.preventDefault();
          const normalized = href.replace(/^\.\//, '');
          if (normalized.startsWith('articles/')) {
            const exists = state.articles.some((item) => item.path === normalized);
            if (exists) {
              openArticle(normalized);
            } else {
              showToast('该篇文章尚未同步至 GitHub 私有库 articles/ 目录');
            }
          } else {
            openDoc(normalized);
          }
        });
      }
    });
  }

  function estimateReadMinutes(text) {
    const cjk = (text.match(/[\u4e00-\u9fff]/g) || []).length;
    const words = (text.replace(/[\u4e00-\u9fff]/g, ' ').match(/[A-Za-z0-9]+/g) || []).length;
    const total = cjk + words * 1.4;
    return Math.max(1, Math.round(total / 320));
  }

  // --------------------------------------------------------------------------
  // View Rendering: Article, Reference Docs, Empty State
  // --------------------------------------------------------------------------

  function showToast(msg, durationMs = 2600) {
    const el = $('sync-toast');
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(showToast._timer);
    showToast._timer = setTimeout(() => {
      el.hidden = true;
    }, durationMs);
  }

  function setLoading(isLoading) {
    $('loading-state').hidden = !isLoading;
    if (isLoading) {
      $('article-view').hidden = true;
      $('empty-state').hidden = true;
    }
  }

  async function openArticle(articlePath, { force = false } = {}) {
    closeDrawer();
    const meta = state.articles.find((a) => a.path === articlePath);
    if (!meta) return;

    state.currentView = { kind: 'article', path: articlePath };
    highlightActiveNav();
    setLoading(true);
    window.scrollTo({ top: 0, behavior: 'instant' });

    try {
      const md = await fetchMarkdownFile(articlePath, { force });
      const { html, extractedTitle } = renderMarkdownWithMath(md, { stripFirstH1: true });
      const title = extractedTitle || meta.title;
      const readMins = estimateReadMinutes(md);

      $('topbar-kicker').textContent = `${meta.day}${meta.date ? ' · ' + meta.date : ''}`;
      $('topbar-title').textContent = title;
      document.title = `${meta.day} · ${title}`;

      // Header badges
      const metaRow = $('article-meta-row');
      metaRow.innerHTML = '';
      const addBadge = (text, cls) => {
        if (!text) return;
        const span = document.createElement('span');
        span.className = cls;
        span.textContent = text;
        metaRow.appendChild(span);
      };
      addBadge(meta.day, 'meta-tag');
      if (meta.quadrant) addBadge(meta.quadrant, 'meta-neutral');
      if (meta.level) addBadge(meta.level, 'meta-neutral');

      $('article-title').textContent = title;

      const submetaParts = [];
      if (meta.date) submetaParts.push(meta.date);
      submetaParts.push(`预计阅读 ${readMins} 分钟`);
      if (meta.status) submetaParts.push(`状态：${meta.status}`);
      $('article-submeta').textContent = submetaParts.join('  ·  ');

      const body = $('article-body');
      body.innerHTML = html;
      enhanceRenderedArticle(body);

      // Feynman Scratchpad bound to this article
      const draftKey = STORAGE_KEYS.draftPrefix + articlePath;
      $('feynman-input').value = localStorage.getItem(draftKey) || '';
      $('feynman-saved').textContent = '已自动保存在本机';
      $('feynman-box').hidden = false;

      // Prev / Next Pager
      updatePager(articlePath);

      setLoading(false);
      $('article-view').hidden = false;
      $('empty-state').hidden = true;
      updateScrollProgress();

      // Update URL hash cleanly for refresh/bookmark
      history.replaceState(null, '', `#article=${encodeURIComponent(articlePath)}`);
    } catch (err) {
      setLoading(false);
      showToast(`加载文章失败（${err.message}），请检查网络或 Token`);
    }
  }

  async function openDoc(docPath, { force = false } = {}) {
    closeDrawer();
    const docTitles = {
      'ledger.md': '学习台账 · Ledger',
      'curriculum.md': '认知拓展星图 · Curriculum',
      'profile.md': '认知基线档案 · Profile',
    };
    const fallbackTitle = docTitles[docPath] || docPath;

    state.currentView = { kind: 'doc', path: docPath };
    highlightActiveNav();
    setLoading(true);
    window.scrollTo({ top: 0, behavior: 'instant' });

    try {
      const md = await fetchMarkdownFile(docPath, { force });
      const { html, extractedTitle } = renderMarkdownWithMath(md, { stripFirstH1: true });
      const title = extractedTitle || fallbackTitle;

      $('topbar-kicker').textContent = '档案与星图';
      $('topbar-title').textContent = title;
      document.title = `${title} · ZPD 晨读`;

      $('article-meta-row').innerHTML = `<span class="meta-neutral">${escapeHtml(docPath)}</span>`;
      $('article-title').textContent = title;
      $('article-submeta').textContent = `来自私有库 ${state.config.owner}/${state.config.repo}`;

      const body = $('article-body');
      body.innerHTML = html;
      enhanceRenderedArticle(body);

      $('feynman-box').hidden = true;
      $('article-pager').hidden = true;

      setLoading(false);
      $('article-view').hidden = false;
      $('empty-state').hidden = true;
      updateScrollProgress();

      history.replaceState(null, '', `#doc=${encodeURIComponent(docPath)}`);
    } catch (err) {
      setLoading(false);
      showToast(`加载档案失败（${err.message}）`);
    }
  }

  function showEmptyState() {
    state.currentView = null;
    $('topbar-kicker').textContent = 'ZPD 晨读';
    $('topbar-title').textContent = '等待明日 06:30 送达';
    $('loading-state').hidden = true;
    $('article-view').hidden = true;
    $('empty-state').hidden = false;
    updateScrollProgress();
  }

  function updatePager(currentPath) {
    // state.articles is newest-first: index+1 is older (上一期), index-1 is newer (下一期)
    const idx = state.articles.findIndex((a) => a.path === currentPath);
    const prevOlder = idx >= 0 && idx < state.articles.length - 1 ? state.articles[idx + 1] : null;
    const nextNewer = idx > 0 ? state.articles[idx - 1] : null;

    const pager = $('article-pager');
    const prevBtn = $('btn-prev-article');
    const nextBtn = $('btn-next-article');

    if (!prevOlder && !nextNewer) {
      pager.hidden = true;
      return;
    }

    pager.hidden = false;
    if (prevOlder) {
      prevBtn.hidden = false;
      $('prev-article-title').textContent = `${prevOlder.day} · ${prevOlder.title}`;
      prevBtn.onclick = () => openArticle(prevOlder.path);
    } else {
      prevBtn.hidden = true;
    }

    if (nextNewer) {
      nextBtn.hidden = false;
      $('next-article-title').textContent = `${nextNewer.day} · ${nextNewer.title}`;
      nextBtn.onclick = () => openArticle(nextNewer.path);
    } else {
      nextBtn.hidden = true;
    }
  }

  // --------------------------------------------------------------------------
  // Drawer Rendering & Filtering
  // --------------------------------------------------------------------------

  function updateDrawerStats() {
    const parts = [];
    parts.push(`${state.articles.length} 篇已同步早读`);
    if (state.ledgerMeta.level) parts.push(`当前水位 ${state.ledgerMeta.level}`);
    $('drawer-stats').textContent = parts.join(' · ');
  }

  function renderArchiveList() {
    const list = $('article-list');
    list.innerHTML = '';

    const q = state.searchQuery.trim().toLowerCase();
    const filtered = state.articles.filter((a) => {
      if (state.filterQuad !== 'all' && !a.quadrant.includes(state.filterQuad)) return false;
      if (!q) return true;
      return (
        a.title.toLowerCase().includes(q) ||
        a.concept.toLowerCase().includes(q) ||
        a.day.toLowerCase().includes(q) ||
        a.date.toLowerCase().includes(q)
      );
    });

    if (filtered.length === 0) {
      const li = document.createElement('li');
      li.className = 'list-empty';
      li.textContent =
        state.articles.length === 0
          ? 'articles/ 暂无已推送的文章。明天 06:30 生成后点右上角刷新即可查看；可先切到「档案与星图」浏览。'
          : '没有匹配筛选条件的文章。';
      list.appendChild(li);
      return;
    }

    filtered.forEach((a) => {
      const li = document.createElement('li');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'article-item';
      btn.dataset.path = a.path;

      const top = document.createElement('div');
      top.className = 'article-item-top';
      top.innerHTML = `<span>${escapeHtml(a.day)}${a.level ? ' · ' + escapeHtml(a.level) : ''}</span><span class="article-item-date">${escapeHtml(a.date)}</span>`;

      const title = document.createElement('div');
      title.className = 'article-item-title';
      title.textContent = a.title;

      btn.appendChild(top);
      btn.appendChild(title);

      if (a.concept) {
        const concept = document.createElement('div');
        concept.className = 'article-item-concept';
        concept.textContent = a.concept;
        btn.appendChild(concept);
      }

      btn.addEventListener('click', () => openArticle(a.path));
      li.appendChild(btn);
      list.appendChild(li);
    });

    highlightActiveNav();
  }

  function highlightActiveNav() {
    const cur = state.currentView;
    document.querySelectorAll('.article-item').forEach((el) => {
      el.classList.toggle('active', cur?.kind === 'article' && el.dataset.path === cur.path);
    });
    document.querySelectorAll('.doc-item').forEach((el) => {
      el.classList.toggle('active', cur?.kind === 'doc' && el.dataset.doc === cur.path);
    });
  }

  // --------------------------------------------------------------------------
  // Drawer & Bottom Sheet Controls
  // --------------------------------------------------------------------------

  function openDrawer() {
    $('drawer-backdrop').hidden = false;
    $('drawer').classList.add('open');
    $('drawer').setAttribute('aria-hidden', 'false');
  }

  function closeDrawer() {
    $('drawer').classList.remove('open');
    $('drawer').setAttribute('aria-hidden', 'true');
    $('drawer-backdrop').hidden = true;
  }

  function openSheet() {
    $('sheet-backdrop').hidden = false;
    $('appearance-sheet').classList.add('open');
    $('appearance-sheet').setAttribute('aria-hidden', 'false');
  }

  function closeSheet() {
    $('appearance-sheet').classList.remove('open');
    $('appearance-sheet').setAttribute('aria-hidden', 'true');
    $('sheet-backdrop').hidden = true;
  }

  function updateScrollProgress() {
    const bar = $('progress-bar');
    const scrollable = document.documentElement.scrollHeight - window.innerHeight;
    if (scrollable <= 10 || $('article-view').hidden) {
      bar.style.width = '0%';
      return;
    }
    const pct = Math.min(100, Math.max(0, (window.scrollY / scrollable) * 100));
    bar.style.width = `${pct.toFixed(1)}%`;
  }

  // --------------------------------------------------------------------------
  // Boot & Event Wiring
  // --------------------------------------------------------------------------

  async function launchReader({ forceSync = false } = {}) {
    $('setup-screen').hidden = true;
    $('app-shell').hidden = false;
    $('account-repo-display').textContent = `${state.config.owner}/${state.config.repo}`;

    setLoading(true);
    try {
      await syncRepositoryIndex({ force: forceSync });

      // Respect URL hash if present
      const hash = window.location.hash || '';
      if (hash.startsWith('#article=')) {
        const target = decodeURIComponent(hash.slice('#article='.length));
        if (state.articles.some((a) => a.path === target)) {
          await openArticle(target, { force: forceSync });
          return;
        }
      } else if (hash.startsWith('#doc=')) {
        const target = decodeURIComponent(hash.slice('#doc='.length));
        await openDoc(target, { force: forceSync });
        return;
      }

      if (state.articles.length > 0) {
        await openArticle(state.articles[0].path, { force: forceSync });
      } else {
        showEmptyState();
      }
    } catch (err) {
      setLoading(false);
      if (err.status === 401 || err.status === 403 || err.status === 404) {
        showToast('Token 无效、已过期或无权访问该私有库，请在右上角 Aa 设置中重新配置', 5000);
      } else {
        showToast(`同步失败：${err.message}`, 4000);
      }
      if (state.articles.length === 0) showEmptyState();
    }
  }

  function wireEvents() {
    // Setup form submit
    $('setup-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const repoVal = $('input-repo').value.trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '');
      const branch = $('input-branch').value.trim() || 'main';
      const token = $('input-token').value.trim();
      const errBox = $('setup-error');
      const btn = $('setup-submit');

      const parts = repoVal.split('/').filter(Boolean);
      if (parts.length !== 2) {
        errBox.textContent = '仓库格式应为 owner/repo，例如 Zaoyuan-AI/zpd-lab';
        errBox.hidden = false;
        return;
      }

      const candidate = { owner: parts[0], repo: parts[1], branch, token };
      errBox.hidden = true;
      btn.disabled = true;
      btn.textContent = '正在验证权限…';

      try {
        await ghFetchJson(candidate, `/repos/${encodeURIComponent(candidate.owner)}/${encodeURIComponent(candidate.repo)}`);
        state.config = candidate;
        saveConfig(candidate);
        $('input-token').value = '';
        await launchReader({ forceSync: true });
      } catch (err) {
        if (err.status === 401) {
          errBox.textContent = 'Token 验证失败（401），请检查是否复制完整。';
        } else if (err.status === 403 || err.status === 404) {
          errBox.textContent = `无法读取 ${candidate.owner}/${candidate.repo}（${err.status}），请确认该 Fine-grained Token 已勾选此仓库且赋予 Contents: Read-only 权限。`;
        } else {
          errBox.textContent = `连接失败：${err.message}`;
        }
        errBox.hidden = false;
      } finally {
        btn.disabled = false;
        btn.textContent = '验证并开启晨读';
      }
    });

    // Topbar
    $('btn-drawer').addEventListener('click', openDrawer);
    $('btn-close-drawer').addEventListener('click', closeDrawer);
    $('drawer-backdrop').addEventListener('click', closeDrawer);

    $('btn-appearance').addEventListener('click', openSheet);
    $('btn-close-sheet').addEventListener('click', closeSheet);
    $('sheet-backdrop').addEventListener('click', closeSheet);

    $('btn-scroll-top').addEventListener('click', () => {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });

    $('btn-refresh').addEventListener('click', async () => {
      const btn = $('btn-refresh');
      btn.classList.add('spinning');
      try {
        await syncRepositoryIndex({ force: true });
        if (state.currentView?.kind === 'article') {
          await openArticle(state.currentView.path, { force: true });
        } else if (state.currentView?.kind === 'doc') {
          await openDoc(state.currentView.path, { force: true });
        } else if (state.articles.length > 0) {
          await openArticle(state.articles[0].path, { force: true });
        }
        showToast('已同步私有库最新内容');
      } catch (err) {
        showToast(`刷新失败：${err.message}`);
      } finally {
        btn.classList.remove('spinning');
      }
    });

    // Drawer tabs
    document.querySelectorAll('.drawer-tab').forEach((tab) => {
      tab.addEventListener('click', () => {
        const target = tab.dataset.tab;
        document.querySelectorAll('.drawer-tab').forEach((t) => {
          const isActive = t.dataset.tab === target;
          t.classList.toggle('active', isActive);
          t.setAttribute('aria-selected', String(isActive));
        });
        $('panel-articles').hidden = target !== 'articles';
        $('panel-docs').hidden = target !== 'docs';
      });
    });

    // Archive search & quadrant filters
    $('archive-search').addEventListener('input', (e) => {
      state.searchQuery = e.target.value;
      renderArchiveList();
    });

    document.querySelectorAll('#quadrant-filters .filter-chip').forEach((chip) => {
      chip.addEventListener('click', () => {
        state.filterQuad = chip.dataset.quad;
        document.querySelectorAll('#quadrant-filters .filter-chip').forEach((c) => {
          c.classList.toggle('active', c.dataset.quad === state.filterQuad);
        });
        renderArchiveList();
      });
    });

    // Docs list items & empty-state shortcuts
    document.querySelectorAll('.doc-item').forEach((btn) => {
      btn.addEventListener('click', () => openDoc(btn.dataset.doc));
    });
    $('btn-open-ledger-empty').addEventListener('click', () => openDoc('ledger.md'));
    $('btn-open-curriculum-empty').addEventListener('click', () => openDoc('curriculum.md'));
    $('btn-open-profile-empty').addEventListener('click', () => openDoc('profile.md'));

    // Feynman scratchpad auto-save & copy
    $('feynman-input').addEventListener('input', (e) => {
      if (state.currentView?.kind !== 'article') return;
      const key = STORAGE_KEYS.draftPrefix + state.currentView.path;
      localStorage.setItem(key, e.target.value);
      $('feynman-saved').textContent = '已自动保存在本机';
    });

    $('btn-copy-feynman').addEventListener('click', async () => {
      const text = $('feynman-input').value.trim();
      if (!text) {
        showToast('请先写下你的 2~3 句思考再复制');
        return;
      }
      const meta = state.articles.find((a) => a.path === state.currentView?.path);
      const prefix = meta ? `【${meta.day} 微输出作答】\n` : '';
      try {
        await navigator.clipboard.writeText(prefix + text);
        showToast('已复制到剪贴板，去 Antigravity 粘贴即可');
      } catch (_) {
        $('feynman-input').select();
        document.execCommand('copy');
        showToast('已复制');
      }
    });

    // Appearance controls
    document.querySelectorAll('#theme-controls .seg-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.prefs.theme = btn.dataset.themeVal;
        savePrefs();
        applyPrefs();
      });
    });
    document.querySelectorAll('#font-controls .seg-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.prefs.font = btn.dataset.fontVal;
        savePrefs();
        applyPrefs();
      });
    });
    document.querySelectorAll('#size-controls .seg-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.prefs.size = btn.dataset.sizeVal;
        savePrefs();
        applyPrefs();
      });
    });

    // Cache clear & Logout
    $('btn-clear-cache').addEventListener('click', () => {
      clearCache();
      closeSheet();
      showToast('已清除本地文章缓存，正在重新拉取…');
      launchReader({ forceSync: true });
    });

    $('btn-logout').addEventListener('click', () => {
      localStorage.removeItem(STORAGE_KEYS.config);
      clearCache();
      state.config = null;
      state.articles = [];
      state.currentView = null;
      closeSheet();
      $('app-shell').hidden = true;
      $('setup-screen').hidden = false;
      history.replaceState(null, '', window.location.pathname);
    });

    // Scroll progress
    window.addEventListener('scroll', updateScrollProgress, { passive: true });
    window.addEventListener('resize', updateScrollProgress, { passive: true });

    // Esc key closes drawers/sheets
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        closeDrawer();
        closeSheet();
      }
    });
  }

  function init() {
    state.prefs = loadPrefs();
    applyPrefs();
    wireEvents();

    const cfg = loadConfig();
    if (cfg) {
      state.config = cfg;
      launchReader({ forceSync: false });
    } else {
      $('setup-screen').hidden = false;
      $('app-shell').hidden = true;
    }
  }

  init();
})();
