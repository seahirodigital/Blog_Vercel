(() => {
  const body = document.body;
  const pageKind = body.dataset.pageKind || "list";
  const articleDataNode = document.getElementById("viewer-data");
  const articles = articleDataNode ? JSON.parse(articleDataNode.textContent || "[]") : [];
  const rootPath = "/";
  const indexVersion = body.dataset.indexVersion || "1";
  const adminSecretStorageKey = "info-viewer.admin-secret.v1";
  const state = {
    channel: "all",
    person: "",
    query: "",
    sort: "newest",
    searchIndex: null,
    searchPromise: null,
  };

  const getQueryParams = () => new URLSearchParams(window.location.search);
  const normalize = (value) => String(value || "").toLocaleLowerCase("ja-JP").replace(/\s+/g, " ").trim();
  const escapeHtml = (value) => String(value || "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");

  function articleTimestamp(article, sortMode = state.sort) {
    const candidates = sortMode === "date"
      ? [article.publishedAt, article.recordedAt, article.lastModified]
      : [article.recordedAt, article.lastModified, article.publishedAt];
    for (const value of candidates) {
      const parsed = Date.parse(String(value || ""));
      if (Number.isFinite(parsed)) return parsed;
    }
    return 0;
  }

  function compareArticles(left, right) {
    const timeDifference = articleTimestamp(right) - articleTimestamp(left);
    if (timeDifference) return timeDifference;
    const modifiedDifference = articleTimestamp(right, "newest") - articleTimestamp(left, "newest");
    if (modifiedDifference) return modifiedDifference;
    return normalize(left.title).localeCompare(normalize(right.title), "ja");
  }

  function sortedArticles(items) {
    return [...items].sort(compareArticles);
  }

  const toolSheet = document.getElementById("tool-sheet");
  const toolBackdrop = document.querySelector(".tool-backdrop");
  const toolTitle = document.getElementById("tool-title");
  const toolButtons = [...document.querySelectorAll("[data-tool]")];
  const toolPanels = [...document.querySelectorAll("[data-tool-panel]")];
  const searchInput = document.getElementById("search-input");
  const searchStatus = document.getElementById("search-status");
  const searchResults = document.getElementById("search-results");
  const personTags = document.getElementById("person-tags");
  const titleByTool = { settings: "設定", search: "検索", people: "人物タグ", submit: "即時URL" };

  function currentListParams(includeDefaults = false) {
    const params = new URLSearchParams();
    if (includeDefaults || state.channel !== "all") params.set("channel", state.channel);
    if (includeDefaults || state.sort !== "newest") params.set("sort", state.sort);
    if (state.person) params.set("person", state.person);
    if (state.query) params.set("q", state.query);
    return params;
  }

  function listUrl() {
    const params = currentListParams();
    return `${rootPath}${params.toString() ? `?${params.toString()}` : ""}`;
  }

  function articleUrl(rawUrl) {
    const params = currentListParams(true);
    return `${rawUrl}${rawUrl.includes("?") ? "&" : "?"}${params.toString()}`;
  }

  function syncToolButtons() {
    toolButtons.forEach((button) => {
      button.classList.toggle("has-filter", button.dataset.tool === "people" && Boolean(state.person));
    });
  }

  function closeTool() {
    if (!toolSheet || !toolBackdrop) return;
    toolSheet.hidden = true;
    toolBackdrop.hidden = true;
    toolButtons.forEach((button) => button.classList.remove("is-active"));
    syncToolButtons();
  }

  function openTool(name) {
    if (!toolSheet || !toolBackdrop) return;
    toolSheet.hidden = false;
    toolBackdrop.hidden = false;
    toolTitle.textContent = titleByTool[name] || "操作";
    toolPanels.forEach((panel) => {
      panel.hidden = panel.dataset.toolPanel !== name;
    });
    toolButtons.forEach((button) => button.classList.toggle("is-active", button.dataset.tool === name));
    syncToolButtons();
    if (name === "people") renderPeopleTags();
    if (name === "search") {
      ensureSearchIndex().then(renderSearchResults);
      window.setTimeout(() => searchInput?.focus(), 30);
    }
    if (name === "settings" || name === "submit") restoreAdminSecret();
    if (name === "settings") loadSpreadsheetSettings();
  }

  toolButtons.forEach((button) => {
    button.addEventListener("click", () => openTool(button.dataset.tool));
  });
  document.querySelectorAll("[data-close-tool]").forEach((button) => button.addEventListener("click", closeTool));

  function activeCards() {
    return [...document.querySelectorAll(".article-card")];
  }

  function cardAsArticle(card) {
    return {
      title: card.dataset.title || "",
      publishedAt: card.dataset.publishedAt || "",
      recordedAt: card.dataset.recordedAt || "",
      lastModified: card.dataset.lastModified || "",
    };
  }

  function applyCardOrder() {
    const list = document.getElementById("article-list");
    if (!list) return;
    activeCards()
      .sort((left, right) => compareArticles(cardAsArticle(left), cardAsArticle(right)))
      .forEach((card) => list.appendChild(card));
  }

  function updateArticleLinks() {
    if (pageKind !== "list") return;
    activeCards().forEach((card) => {
      const baseUrl = card.dataset.baseUrl || card.getAttribute("href") || "";
      card.dataset.baseUrl = baseUrl;
      card.setAttribute("href", articleUrl(baseUrl));
    });
  }

  function baseMatches(card) {
    const channelMatches = state.channel === "all" || card.dataset.channel === state.channel;
    const people = (card.dataset.persons || "").split(",").filter(Boolean);
    const personMatches = !state.person || people.includes(state.person);
    return channelMatches && personMatches;
  }

  function searchText(item) {
    return normalize([item.title, item.channelName, item.channelTab, item.duration, item.timeLabel, ...(item.persons || []), item.text].join(" "));
  }

  function matchedSearchIds() {
    const query = normalize(state.query);
    if (!query || !state.searchIndex) return null;
    return new Set(state.searchIndex.filter((item) => searchText(item).includes(query)).map((item) => item.id));
  }

  function updateListFilters() {
    if (pageKind !== "list") return;
    applyCardOrder();
    const query = normalize(state.query);
    const resultIds = matchedSearchIds();
    let visible = 0;
    activeCards().forEach((card) => {
      const queryMatches = !query || (resultIds
        ? resultIds.has(card.dataset.articleId)
        : normalize(`${card.dataset.title} ${card.dataset.persons}`).includes(query));
      const show = baseMatches(card) && queryMatches;
      card.hidden = !show;
      if (show) visible += 1;
    });
    const empty = document.getElementById("empty-state");
    if (empty) empty.hidden = visible !== 0;
    updateArticleLinks();
    syncToolButtons();
    syncPreview();
  }

  const desktopView = window.matchMedia("(min-width: 768px)");
  const preview = document.getElementById("article-preview");
  const previewEmpty = document.getElementById("preview-empty");
  let selectedCard = null;
  let previewRequest = 0;

  async function selectPreview(card) {
    if (!preview || !card) return;
    selectedCard?.classList.remove("is-selected");
    selectedCard?.removeAttribute("aria-current");
    selectedCard = card;
    card.classList.add("is-selected");
    card.setAttribute("aria-current", "true");
    const request = ++previewRequest;
    preview.hidden = true;
    if (previewEmpty) {
      previewEmpty.hidden = false;
      previewEmpty.textContent = "記事を読み込んでいます…";
    }
    try {
      const response = await fetch(card.href);
      if (!response.ok) throw new Error("記事を取得できませんでした");
      const html = await response.text();
      if (request !== previewRequest) return;
      const page = new DOMParser().parseFromString(html, "text/html");
      const content = page.querySelector(".article-page");
      if (!content) throw new Error("記事本文が見つかりませんでした");
      preview.replaceChildren(...content.childNodes);
      preview.hidden = false;
      if (previewEmpty) previewEmpty.hidden = true;
      preview.parentElement.scrollTop = 0;
    } catch (error) {
      if (request !== previewRequest) return;
      if (previewEmpty) {
        previewEmpty.textContent = "記事を読み込めませんでした。タイトルを新しいタブで開いてください。";
      }
    }
  }

  function syncPreview() {
    if (!preview || !desktopView.matches) return;
    if (selectedCard && !selectedCard.hidden) return;
    const first = activeCards().find((card) => !card.hidden);
    if (first) selectPreview(first);
    else {
      previewRequest += 1;
      selectedCard?.classList.remove("is-selected");
      selectedCard?.removeAttribute("aria-current");
      selectedCard = null;
      preview.hidden = true;
      if (previewEmpty) previewEmpty.hidden = false;
    }
  }

  document.getElementById("article-list")?.addEventListener("click", (event) => {
    const card = event.target.closest(".article-card");
    if (!card || !desktopView.matches || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    selectPreview(card);
  });
  desktopView.addEventListener("change", syncPreview);

  function initializeColumnResizing() {
    const container = document.querySelector(".viewer-columns");
    if (!container) return;
    const root = document.documentElement;
    let widths = { thumbnail: 160, list: Math.round(window.innerWidth * 0.42) };
    try { widths = { ...widths, ...JSON.parse(localStorage.getItem("info-viewer.column-widths.v1") || "{}") }; } catch {}
    const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
    function apply() {
      if (!desktopView.matches) return;
      const total = container.clientWidth;
      widths.list = clamp(Number(widths.list) || total * 0.42, 330, Math.max(330, total - 280));
      widths.thumbnail = clamp(Number(widths.thumbnail) || 160, 90, Math.max(90, widths.list - 180));
      root.style.setProperty("--viewer-list-width", `${widths.list}px`);
      root.style.setProperty("--viewer-thumbnail-width", `${widths.thumbnail}px`);
    }
    function save() { try { localStorage.setItem("info-viewer.column-widths.v1", JSON.stringify(widths)); } catch {} }
    document.querySelectorAll(".column-resizer").forEach((handle) => {
      const key = handle.classList.contains("column-resizer--thumbnail") ? "thumbnail" : "list";
      handle.addEventListener("pointerdown", (event) => {
        event.preventDefault();
        handle.setPointerCapture(event.pointerId);
        handle.classList.add("is-dragging");
      });
      handle.addEventListener("pointermove", (event) => {
        if (!handle.hasPointerCapture(event.pointerId)) return;
        widths[key] = event.clientX - container.getBoundingClientRect().left;
        apply();
      });
      const finish = () => { handle.classList.remove("is-dragging"); save(); };
      handle.addEventListener("pointerup", finish);
      handle.addEventListener("pointercancel", finish);
      handle.addEventListener("keydown", (event) => {
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        event.preventDefault();
        widths[key] += event.key === "ArrowLeft" ? -10 : 10;
        apply();
        save();
      });
    });
    window.addEventListener("resize", apply);
    apply();
  }
  initializeColumnResizing();

  function syncListUrl() {
    if (pageKind === "list") window.history.replaceState({}, "", listUrl());
  }

  function setChannel(channel) {
    state.channel = channel || "all";
    document.querySelectorAll(".channel-tab").forEach((button) => {
      button.classList.toggle("is-active", button.dataset.channel === state.channel);
    });
    updateListFilters();
    syncListUrl();
  }

  document.querySelectorAll(".channel-tab").forEach((button) => {
    button.addEventListener("click", () => setChannel(button.dataset.channel));
  });

  function setSort(sortMode) {
    state.sort = sortMode === "date" ? "date" : "newest";
    document.querySelectorAll("[data-sort]").forEach((button) => {
      const active = button.dataset.sort === state.sort;
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-pressed", String(active));
    });
    updateListFilters();
    renderSearchResults();
    syncListUrl();
  }

  document.querySelectorAll("[data-sort]").forEach((button) => {
    button.addEventListener("click", () => setSort(button.dataset.sort));
  });

  function setPerson(person) {
    state.person = person;
    if (pageKind !== "list") {
      window.location.assign(listUrl());
      return;
    }
    renderPeopleTags();
    updateListFilters();
    syncListUrl();
    closeTool();
  }

  function renderPeopleTags() {
    if (!personTags) return;
    const people = [...new Set(articles.flatMap((article) => article.persons || []))].sort((left, right) => left.localeCompare(right, "ja"));
    if (!people.length) {
      personTags.innerHTML = '<p class="tool-help">人物タグ付きの記事はまだありません。</p>';
      return;
    }
    personTags.innerHTML = people.map((person) => `<button class="person-tag${person === state.person ? " is-active" : ""}" type="button" data-person="${escapeHtml(person)}">${escapeHtml(person)}</button>`).join("");
    personTags.querySelectorAll("[data-person]").forEach((button) => {
      button.addEventListener("click", () => {
        setPerson(state.person === button.dataset.person ? "" : button.dataset.person);
      });
    });
  }

  async function ensureSearchIndex() {
    if (state.searchIndex) return state.searchIndex;
    if (!state.searchPromise) {
      if (searchStatus) searchStatus.textContent = "タイトル・人物・本文を読み込んでいます。";
      state.searchPromise = fetch(`${rootPath}search.json?v=${encodeURIComponent(indexVersion)}`, { cache: "no-cache" })
        .then((response) => {
          if (!response.ok) throw new Error(`検索インデックスを取得できません (${response.status})`);
          return response.json();
        })
        .then(async (index) => {
          if (Array.isArray(index)) return index;
          if (!index || !Array.isArray(index.parts)) throw new Error("検索索引の形式が不正です");
          const shards = await Promise.all(index.parts.map(async (path) => {
            if (!/^search\/part-\d{2}\.json$/.test(path)) throw new Error("検索索引のパスが不正です");
            const response = await fetch(`${rootPath}${path}?v=${encodeURIComponent(indexVersion)}`, { cache: "no-cache" });
            if (!response.ok) throw new Error(`検索索引を取得できません (${response.status})`);
            const shard = await response.json();
            if (!Array.isArray(shard)) throw new Error("検索索引の形式が不正です");
            return shard;
          }));
          return shards.flat();
        })
        .then((index) => {
          state.searchIndex = index;
          return state.searchIndex;
        })
        .catch(() => {
          state.searchIndex = [];
          if (searchStatus) searchStatus.textContent = "本文検索を読み込めませんでした。タイトル・人物タグで検索します。";
          return state.searchIndex;
        });
    }
    return state.searchPromise;
  }

  function renderSearchResults() {
    if (!searchResults) return;
    const query = normalize(state.query);
    if (!query) {
      searchResults.innerHTML = "";
      if (searchStatus) searchStatus.textContent = "タイトル・チャンネル名・人物・本文を検索できます。";
      return;
    }
    if (!state.searchIndex) {
      if (searchStatus) searchStatus.textContent = "検索インデックスを読み込んでいます。";
      return;
    }
    const matches = sortedArticles(state.searchIndex.filter((item) => searchText(item).includes(query)));
    if (searchStatus) searchStatus.textContent = `タイトル・人物・本文から ${matches.length}件見つかりました。`;
    if (!matches.length) {
      searchResults.innerHTML = '<p class="tool-help">一致する記事はありません。</p>';
      return;
    }
    searchResults.innerHTML = matches.slice(0, 50).map((item) => `<a class="search-result" href="${escapeHtml(articleUrl(item.url))}"><span>${escapeHtml(item.channelName || item.channelTab)}</span><strong>${escapeHtml(item.title)}</strong></a>`).join("");
  }

  searchInput?.addEventListener("input", async () => {
    state.query = searchInput.value.trim();
    if (state.query) await ensureSearchIndex();
    updateListFilters();
    renderSearchResults();
    syncListUrl();
  });

  function storedAdminSecret() {
    try {
      return window.localStorage.getItem(adminSecretStorageKey) || "";
    } catch {
      return "";
    }
  }

  function restoreAdminSecret() {
    const secret = document.getElementById("admin-secret");
    const status = document.getElementById("settings-secret-status");
    const saved = storedAdminSecret();
    if (secret && saved && !secret.value) secret.value = saved;
    if (status && saved) status.textContent = "この端末に保存済みの管理シークレットを使います。";
  }

  function saveAdminSecret(secret) {
    try {
      window.localStorage.setItem(adminSecretStorageKey, secret);
      return true;
    } catch {
      return false;
    }
  }

  function spreadsheetSettingsEndpoint() {
    const endpoint = new URL(body.dataset.triggerEndpoint);
    endpoint.searchParams.set("resource", "spreadsheet-settings");
    return endpoint.href;
  }

  async function loadSpreadsheetSettings() {
    const input = document.getElementById("spreadsheet-url");
    const status = document.getElementById("spreadsheet-status");
    const secret = document.getElementById("admin-secret")?.value.trim() || storedAdminSecret();
    if (!input || !secret) return;
    try {
      const response = await fetch(spreadsheetSettingsEndpoint(), { headers: { "x-info-viewer-admin-secret": secret } });
      const payload = await response.json();
      if (!response.ok || !payload.success) throw new Error(payload.error || "取得先を読み込めませんでした。");
      input.value = `https://docs.google.com/spreadsheets/d/${payload.spreadsheetId}/edit`;
      status.textContent = payload.configured
        ? "保存済みの取得先です。変更は次回の取得処理から反映されます。"
        : "候補のURLです。現在の取得先は既存のサーバー設定を使用しています。";
    } catch (error) {
      status.textContent = error.message || "取得先を読み込めませんでした。";
    }
  }

  async function saveSpreadsheetSettings() {
    const input = document.getElementById("spreadsheet-url");
    const status = document.getElementById("spreadsheet-status");
    const button = document.getElementById("save-spreadsheet");
    const secret = document.getElementById("admin-secret")?.value.trim() || storedAdminSecret();
    if (!secret) { status.textContent = "管理シークレットを入力してください。"; return; }
    button.disabled = true;
    status.textContent = "取得先を保存しています…";
    try {
      const response = await fetch(spreadsheetSettingsEndpoint(), {
        method: "PUT",
        headers: { "Content-Type": "application/json", "x-info-viewer-admin-secret": secret },
        body: JSON.stringify({ url: input.value.trim() }),
      });
      const payload = await response.json();
      if (!response.ok || !payload.success) throw new Error(payload.error || "取得先を保存できませんでした。");
      input.value = `https://docs.google.com/spreadsheets/d/${payload.spreadsheetId}/edit`;
      saveAdminSecret(secret);
      status.textContent = "保存しました。次回の取得処理から新しい取得先を使用します。";
    } catch (error) {
      status.textContent = error.message || "取得先を保存できませんでした。";
    } finally { button.disabled = false; }
  }

  document.getElementById("save-spreadsheet")?.addEventListener("click", saveSpreadsheetSettings);
  document.getElementById("admin-secret")?.addEventListener("change", loadSpreadsheetSettings);

  async function submitVideo() {
    const input = document.getElementById("video-url");
    const secret = document.getElementById("admin-secret");
    const status = document.getElementById("submit-status");
    const button = document.getElementById("submit-video");
    const endpoint = body.dataset.triggerEndpoint || "";
    const videoUrl = input?.value.trim() || "";
    const adminSecret = secret?.value.trim() || storedAdminSecret();
    let parsedUrl;
    try {
      parsedUrl = new URL(videoUrl);
    } catch {
      if (status) status.textContent = "YouTube URLを正しく入力してください。";
      return;
    }
    if (!/(^|\.)youtube\.com$|(^|\.)youtu\.be$/i.test(parsedUrl.hostname)) {
      if (status) status.textContent = "YouTubeの動画URLだけを受け付けます。";
      return;
    }
    if (!adminSecret) {
      if (status) status.textContent = "歯車の設定で管理シークレットを入力してください。";
      return;
    }
    if (!endpoint) {
      if (status) status.textContent = "起動エンドポイントが設定されていません。";
      return;
    }
    button.disabled = true;
    if (status) status.textContent = "送信を確認中です。";
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-info-viewer-admin-secret": adminSecret,
        },
        body: JSON.stringify({ video_url: videoUrl }),
      });
      const payload = await response.json().catch(() => ({}));
      if (response.status === 401) {
        throw new Error("管理シークレットがVercelの INFO_VIEWER_ADMIN_SECRET と一致しません。");
      }
      if (!response.ok || !payload.success) throw new Error(payload.error || `起動に失敗しました (${response.status})`);
      const stored = saveAdminSecret(adminSecret);
      if (status) status.textContent = stored
        ? "起動しました。管理シークレットをこの端末に保存しました。完了後、新しい記事が自動公開されます。"
        : "起動しました。完了後、新しい記事が自動公開されます。";
      if (input) input.value = "";
    } catch (error) {
      if (status) status.textContent = error.message || "起動に失敗しました。";
    } finally {
      button.disabled = false;
    }
  }

  document.getElementById("submit-video")?.addEventListener("click", submitVideo);

  function initializeArticleNavigation() {
    if (pageKind !== "article") return;
    const params = getQueryParams();
    state.channel = params.get("channel") || "all";
    state.person = params.get("person") || "";
    state.query = params.get("q") || "";
    state.sort = params.get("sort") === "date" ? "date" : "newest";
    const backLink = document.querySelector(".back-link");
    if (backLink) backLink.setAttribute("href", listUrl());
    syncToolButtons();
  }

  function bindArticleSwipe() {
    if (pageKind !== "article") return;
    const articleId = body.dataset.articleId || "";
    const requestedChannel = state.channel;
    const currentIndex = articles.findIndex((article) => article.id === articleId);
    if (currentIndex < 0) return;
    const scoped = sortedArticles(requestedChannel === "all"
      ? articles
      : articles.filter((article) => article.channelTab === requestedChannel));
    const position = scoped.findIndex((article) => article.id === articleId);
    if (position < 0 || scoped.length < 2) return;
    const hint = document.getElementById("swipe-hint");
    if (hint) hint.textContent = requestedChannel === "all"
      ? "左右スワイプで全記事を移動"
      : `左右スワイプで「${requestedChannel}」内を移動`;
    let startX = 0;
    let startY = 0;
    const surface = document.querySelector(".article-page");
    surface?.addEventListener("touchstart", (event) => {
      const touch = event.changedTouches[0];
      startX = touch.clientX;
      startY = touch.clientY;
    }, { passive: true });
    surface?.addEventListener("touchend", (event) => {
      const touch = event.changedTouches[0];
      const diffX = touch.clientX - startX;
      const diffY = touch.clientY - startY;
      if (Math.abs(diffX) < 72 || Math.abs(diffY) > 56) return;
      const nextPosition = diffX < 0 ? position + 1 : position - 1;
      const next = scoped[nextPosition];
      if (next?.url) window.location.assign(articleUrl(next.url));
    }, { passive: true });
  }

  function isMobileTouchDevice() {
    return window.matchMedia?.("(pointer: coarse)")?.matches || navigator.maxTouchPoints > 0;
  }

  function bindPullToRefresh() {
    if (!isMobileTouchDevice()) return;
    const threshold = 78;
    const indicator = document.createElement("div");
    indicator.className = "pull-refresh-indicator";
    indicator.setAttribute("aria-live", "polite");
    document.body.append(indicator);

    let startX = 0;
    let startY = 0;
    let pullDistance = 0;
    let tracking = false;
    let refreshing = false;

    const reset = () => {
      pullDistance = 0;
      indicator.classList.remove("is-visible", "is-ready");
      indicator.style.transform = "translate(-50%, -52px)";
    };

    document.addEventListener("touchstart", (event) => {
      if (refreshing || window.scrollY > 0 || event.touches.length !== 1) return;
      const touch = event.touches[0];
      startX = touch.clientX;
      startY = touch.clientY;
      tracking = true;
    }, { passive: true });

    document.addEventListener("touchmove", (event) => {
      if (!tracking || refreshing) return;
      const touch = event.touches[0];
      const distanceY = touch.clientY - startY;
      const distanceX = touch.clientX - startX;
      if (Math.abs(distanceX) > Math.abs(distanceY)) {
        tracking = false;
        reset();
        return;
      }
      if (distanceY <= 0 || window.scrollY > 0) {
        reset();
        return;
      }
      pullDistance = Math.min(112, distanceY * 0.55);
      indicator.textContent = pullDistance >= threshold ? "離して更新" : "引っ張って更新";
      indicator.classList.toggle("is-ready", pullDistance >= threshold);
      indicator.classList.add("is-visible");
      indicator.style.transform = `translate(-50%, ${Math.round(pullDistance - 44)}px)`;
      event.preventDefault();
    }, { passive: false });

    document.addEventListener("touchend", () => {
      if (!tracking || refreshing) return;
      tracking = false;
      if (pullDistance < threshold) {
        reset();
        return;
      }
      refreshing = true;
      indicator.textContent = "更新しています…";
      indicator.classList.remove("is-ready");
      indicator.classList.add("is-visible");
      indicator.style.transform = "translate(-50%, 0)";
      window.location.reload();
    }, { passive: true });
  }

  function initializeList() {
    if (pageKind !== "list") return;
    const params = getQueryParams();
    const requestedChannel = params.get("channel") || "all";
    const requestedPerson = params.get("person") || "";
    const requestedQuery = params.get("q") || "";
    const requestedSort = params.get("sort") === "date" ? "date" : "newest";
    if ([...document.querySelectorAll(".channel-tab")].some((button) => button.dataset.channel === requestedChannel)) {
      state.channel = requestedChannel;
    }
    state.person = requestedPerson;
    state.query = requestedQuery;
    state.sort = requestedSort;
    if (searchInput) searchInput.value = requestedQuery;
    document.querySelectorAll(".channel-tab").forEach((button) => {
      button.classList.toggle("is-active", button.dataset.channel === state.channel);
    });
    document.querySelectorAll("[data-sort]").forEach((button) => {
      const active = button.dataset.sort === state.sort;
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-pressed", String(active));
    });
    updateListFilters();
    if (requestedQuery) {
      ensureSearchIndex().then(() => {
        updateListFilters();
        renderSearchResults();
      });
    }
  }

  initializeList();
  initializeArticleNavigation();
  bindArticleSwipe();
  bindPullToRefresh();
  restoreAdminSecret();
})();
