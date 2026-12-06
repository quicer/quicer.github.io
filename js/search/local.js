import { Solitude } from "../core/api.js";

(() => {
const SEARCH_MODE = { EMPTY: 'empty', RESULTS: 'results' };

class LocalSearch {
    constructor() {
        this.store = [];
        this.currentQuery = '';
        this.currentPage = 0;
        this.resultsPerPage = 10;
        this.currentResults = [];
        this.lastSearchTime = null;
        this.isLoading = false;
        this.searchTimeout = null;
        this.overflowLockTimer = null;
        this.boundElements = new WeakSet();
        this.keyboardBound = false;
        this.pjaxBound = false;
        // 搜索范围：all(综合) / post(文章) / link(友链) / comment(评论)
        const configuredScope = Solitude.config?.localsearch?.scope;
        this.postScopeList = (Array.isArray(configuredScope) && configuredScope.length)
            ? configuredScope
            : ['post', 'link', 'comment'];
        // 「综合」是聚合视图，永远排第一；其余按配置顺序
        this.scopeList = ['all', ...this.postScopeList];
        this.scope = 'all';
        // 友链懒加载 store（首次需要时拉 /links.json）——友链检索 & 推荐博主共用
        this.linkStore = null;
        this.linkLoading = null;
        // 评论是远端检索（Worker /api/comments/search），不预加载，带请求令牌防竞态
        this.commentToken = 0;
        // 热门文章（Worker）懒加载
        this.hotStore = null;
        this.hotLoading = null;
        // 空态推荐是否已渲染
        this.emptyRendered = false;
        this.fixSafariHeight = this.fixSafariHeight.bind(this);
        this.handleKeydown = this.handleKeydown.bind(this);
        this.handlePjaxComplete = this.handlePjaxComplete.bind(this);
        this.elements = this.cacheElements();
        this.init();
    }

    get lang() {
        return Solitude.config?.lang?.search || {};
    }

    get emptyRecommendEnabled() {
        return Solitude.config?.localsearch?.emptyRecommend !== false;
    }

    cacheElements() {
        return {
            searchMask: document.getElementById('search-mask'),
            searchDialog: document.querySelector('#local-search .search-dialog'),
            searchInput: document.getElementById('search-input'),
            searchClear: document.getElementById('search-clear'),
            searchScope: document.getElementById('search-scope'),
            searchEmpty: document.getElementById('search-empty'),
            searchSuggestions: document.getElementById('search-suggestions'),
            searchResults: document.getElementById('search-results'),
            searchPagination: document.getElementById('search-pagination'),
            searchTips: document.getElementById('search-tips'),
            searchButton: document.querySelector('#search-button > .search'),
            closeButton: document.querySelector('#local-search .search-close-button'),
            menuSearch: document.getElementById('menu-search')
        };
    }

    async init() {
        this.bindEvents();
        this.bindKeyboardShortcuts();
        this.bindPjaxEvents();
        this.syncScopeTabs();
        this.syncSearchState();
        Solitude.openSearch = () => this.openSearch();

        try {
            await this.loadSearchData();
            this.syncSearchState();
        } catch (error) {
            console.error('Search initialization failed:', error);
        }
    }

    async loadSearchData() {
        if (!Solitude.config?.localsearch?.path) {
            throw new Error('Search data path not configured');
        }

        this.isLoading = true;
        try {
            const response = await fetch(Solitude.config.localsearch.path);
            if (!response.ok) {
                throw new Error(`HTTP ${response.status}: ${response.statusText}`);
            }

            const data = await response.text();
            this.parseSearchData(data);
        } catch (error) {
            throw new Error(`Failed to load search data: ${error.message}`);
        } finally {
            this.isLoading = false;
        }
    }

    parseSearchData(xmlData) {
        try {
            const parser = new DOMParser();
            const xmlDoc = parser.parseFromString(xmlData, 'text/xml');
            const entries = xmlDoc.getElementsByTagName('entry');

            this.store = Array.from(entries).map(entry => {
                const getTextContent = (tagName) => {
                    const element = entry.getElementsByTagName(tagName)[0];
                    return element ? element.textContent.trim() : '';
                };

                return {
                    type: 'post',
                    title: getTextContent('title'),
                    link: getTextContent('url'),
                    content: getTextContent('content'),
                    cover: getTextContent('cover'),
                    categories: getTextContent('categories'),
                    date: getTextContent('date')
                };
            }).filter(item => item.title && item.link);
        } catch (error) {
            throw new Error(`Failed to parse search data: ${error.message}`);
        }
    }

    // ---------- 友链数据 ----------
    // 主题的 friend-links-data 生成器已输出 /links.json，这里直接复用，无需新增生成器。
    ensureLinkStore() {
        if (this.linkStore) return Promise.resolve(this.linkStore);
        if (this.linkLoading) return this.linkLoading;

        const path = Solitude.config?.localsearch?.linkPath || '/links.json';
        this.linkLoading = fetch(path)
            .then(res => {
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                return res.json();
            })
            .then(data => {
                const groups = Array.isArray(data?.links) ? data.links : [];
                const list = [];
                groups.forEach(group => {
                    (Array.isArray(group?.link_list) ? group.link_list : []).forEach(item => {
                        if (!item?.name || !item?.link) return;
                        list.push({
                            type: 'link',
                            title: item.name,
                            link: item.link,
                            avatar: item.avatar || '',
                            tag: item.tag || '',
                            descr: item.descr || '',
                            group: group.class_name || '',
                            content: [item.descr, item.tag, group.class_name].filter(Boolean).join(' ')
                        });
                    });
                });
                this.linkStore = list;
                return list;
            })
            .catch(error => {
                console.error('Friend links load failed:', error);
                this.linkStore = [];
                return this.linkStore;
            })
            .finally(() => {
                this.linkLoading = null;
            });

        return this.linkLoading;
    }

    // ---------- 热门文章（分层排序 + 懒加载） ----------
    // ★★ 分层规则（用户 2026-09-25 指定）：
    //   ① 优先「近一个月访问量」；
    //   ② 若不足 MIN_PER_LAYER(3) 篇 → 退到「近一年访问量」；
    //   ③ 若仍不足 3 篇 → 直接按**时间倒序**（取本地 search.xml，不再依赖 Worker）；
    //   ④ 最终最多显示 maxLimit(12) 篇。
    //   数据源复用侧边栏「今日热门」的同一 Worker（Umami），Worker 不可用时静默降级。
    ensureHotStore() {
        if (this.hotStore) return Promise.resolve(this.hotStore);
        if (this.hotLoading) return this.hotLoading;

        const cfg = Solitude.config?.localsearch || {};
        const api = cfg.hotApi;
        const maxLimit = cfg.hotLimit || 12;
        const MIN_PER_LAYER = cfg.hotMinPerLayer || 3;

        // 无 Worker 时直接走第 ③ 层（时间倒序）
        if (!api) {
            this.hotStore = this.fallbackByTime(maxLimit);
            return Promise.resolve(this.hotStore);
        }

        const monthDays = cfg.hotMonthDays || 30;
        const yearDays = cfg.hotYearDays || 365;

        // Worker 行 → 搜索结果同构对象
        const normalize = (raw) => {
            const rows = Array.isArray(raw) ? raw : (Array.isArray(raw?.data) ? raw.data : []);
            return rows.map(row => ({
                type: 'post',
                title: row.title || row.name || '',
                link: row.url || row.link || row.path || '',
                cover: row.cover || row.image || '',
                content: row.content || '',
                categories: row.category || row.categories || '',
                views: row.views || row.pv || 0
            })).filter(item => item.title && item.link);
        };

        // ★ 2026-10-01 改造：恒定 1 次请求拿「近一月 + 近一年」两个窗口。
        //   原来分两级：先 days=30，不足 3 篇再 days=365 —— 最坏 2 次往返；
        //   现在 Worker 支持 days=30,365 一次返回两份榜单，且经 HotStore 缓存
        //   10 分钟（会话级 30 分钟），PJAX 切页不再重复打 Worker。
        const fetchBoth = () => {
            if (window.HotStore) {
                return window.HotStore.rank([monthDays, yearDays], maxLimit).then(data => {
                    const obj = (data && !Array.isArray(data)) ? data : {};
                    return { month: normalize(obj[monthDays]), year: normalize(obj[yearDays]) };
                });
            }
            return fetch(`${api}?days=${monthDays},${yearDays}&limit=${maxLimit}`)
                .then(res => {
                    if (!res.ok) throw new Error(`HTTP ${res.status}`);
                    return res.json();
                })
                .then(data => {
                    const obj = (data && !Array.isArray(data)) ? data : {};
                    return { month: normalize(obj[monthDays]), year: normalize(obj[yearDays]) };
                })
                .catch(error => {
                    console.warn('Hot posts load failed:', error);
                    return { month: [], year: [] };
                });
        };

        this.hotLoading = fetchBoth()
            .then(({ month, year }) => {
                // 第 ① 层：近一个月够 MIN_PER_LAYER 篇就直接用
                if (month.length >= MIN_PER_LAYER) {
                    return month.slice(0, maxLimit);
                }
                // 第 ② 层：近一年够 MIN_PER_LAYER 篇就用
                if (year.length >= MIN_PER_LAYER) {
                    return year.slice(0, maxLimit);
                }
                // 第 ③ 层：都不够 → 按时间倒序取本地文章
                const byTime = this.fallbackByTime(maxLimit);
                // 本地时间序里若完全没数据（search.xml 未加载完），至少回退到已有的榜单
                if (!byTime.length) {
                    return (year.length ? year : month).slice(0, maxLimit);
                }
                return byTime;
            })
            .then(list => {
                this.hotStore = list;
                return list;
            })
            .finally(() => {
                this.hotLoading = null;
            });

        return this.hotLoading;
    }

    // 第 ③ 层兜底：直接按发布时间倒序（本地 search.xml，无需网络）
    fallbackByTime(limit) {
        const ts = (item) => {
            const raw = item?.date || '';
            const t = Date.parse(String(raw).replace(/\//g, '-'));
            return Number.isNaN(t) ? 0 : t;
        };
        return [...(this.store || [])]
            .filter(item => item.title && item.link)
            .sort((a, b) => ts(b) - ts(a))
            .slice(0, limit);
    }

    // ---------- 评论检索（远端 Worker） ----------
    async searchComments(query) {
        const api = Solitude.config?.localsearch?.commentApi;
        const token = ++this.commentToken;

        if (!api) {
            return { comments: [], error: 'comment api not configured' };
        }

        const limit = Solitude.config?.localsearch?.commentLimit || 30;
        const url = `${api}/api/comments/search?q=${encodeURIComponent(query)}&limit=${limit}`;

        try {
            const res = await fetch(url, { credentials: 'omit' });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const data = await res.json();
            if (token !== this.commentToken) return null; // 过期响应直接丢弃
            return { comments: Array.isArray(data?.comments) ? data.comments : [] };
        } catch (error) {
            if (token !== this.commentToken) return null;
            console.error('Comment search failed:', error);
            return { comments: [], error: error.message };
        }
    }

    bindOnce(element, eventName, handler) {
        if (!element || this.boundElements.has(element)) return;
        element.addEventListener(eventName, handler);
        this.boundElements.add(element);
    }

    bindEvents() {
        // 右侧搜索按钮已移除：改为「输入停顿 320ms 自动搜索」，回车立即搜索。
        this.debouncedInputSearch = this.debounce(
            (query) => this.handleSearchInput(query),
            320
        );

        this.bindOnce(this.elements.searchInput, 'input', (event) => {
            const query = (event.target.value || '').trim();
            clearTimeout(this.searchTimeout);
            this.searchTimeout = null;
            this.syncClearButton();

            if (!query) {
                // 清空输入 → 回到「空态推荐」
                this.handleSearchInput('');
                return;
            }
            if (query === this.currentQuery) return;
            this.debouncedInputSearch(query);
        });

        this.bindOnce(this.elements.searchInput, 'keydown', (event) => {
            if (event.key === 'Enter') {
                event.preventDefault();
                // 回车跳过防抖，立即搜索
                clearTimeout(this.searchTimeout);
                this.searchTimeout = null;
                this.submitSearch();
            }
        });

        this.bindOnce(this.elements.searchClear, 'click', () => {
            if (!this.elements.searchInput) return;
            this.elements.searchInput.value = '';
            this.syncClearButton();
            this.handleSearchInput('');
            this.elements.searchInput.focus();
        });

        this.bindOnce(this.elements.searchButton, 'click', () => this.openSearch());
        this.bindOnce(this.elements.closeButton, 'click', () => this.closeSearch());
        this.bindOnce(this.elements.searchMask, 'click', () => this.closeSearch());

        // 搜索范围 tab
        if (this.elements.searchScope) {
            this.elements.searchScope.querySelectorAll('.scope-tab').forEach(tab => {
                this.bindOnce(tab, 'click', () => {
                    const scope = tab.dataset.scope;
                    if (!scope || scope === this.scope) return;
                    this.scope = scope;
                    this.syncScopeTabs();
                    // 切 tab 后立刻按当前关键词重搜（有词才有结果）
                    const query = this.elements.searchInput?.value.trim() || '';
                    if (query) {
                        this.currentQuery = '';
                        this.handleSearchInput(query);
                    }
                });
            });
        }

        document.querySelectorAll('#local-search .tag-list').forEach(button => {
            this.bindOnce(button, 'click', () => {
                const query = button.dataset.query?.trim();
                if (!query || !this.elements.searchInput) return;
                this.elements.searchInput.value = query;
                this.syncClearButton();
                this.submitSearch();
                this.elements.searchInput.focus();
            });
        });

        if (Solitude.config.right_menu && this.elements.menuSearch) {
            this.bindOnce(this.elements.menuSearch, 'click', () => {
                Solitude.hideRightMenu?.();
                this.openSearch();
                if (Solitude.selectedText && this.elements.searchInput) {
                    this.elements.searchInput.value = Solitude.selectedText;
                    this.syncClearButton();
                    this.submitSearch();
                }
            });
        }

        // 空态推荐卡片是渲染时动态插入的，统一用事件委托（文档级）
        this.bindEmptyDelegation();
    }

    // 空态推荐区：卡片点击委托（动态元素 → 必须委托，否则 pjax@0.2.8 绑定不到）
    bindEmptyDelegation() {
        if (this.emptyDelegated) return;
        this.emptyDelegated = true;

        const handler = (event) => {
            if (!(event.target instanceof Element)) return;

            // ★ 空态分组的「更多」按钮（2026-09-25 修）：
            //   它原先只带 data-solitude-action="navigateTo" 交给全局委托跳转，
            //   而全局委托**不会关闭搜索弹窗** → PJAX 换页后弹窗还盖在页面上。
            //   这里拦下它：先 closeSearch()，再按站内/外链分别跳。
            const more = event.target.closest('[data-empty-more]');
            if (more) {
                event.preventDefault();
                event.stopPropagation();
                const url = more.dataset.emptyMore;
                const external = more.dataset.emptyExternal === 'true';
                this.closeSearch();
                if (external) {
                    window.open(url, '_blank', 'noopener');
                } else {
                    Solitude.navigate(url);
                }
                return;
            }

            const card = event.target.closest('[data-empty-link]');
            if (!card) return;
            event.preventDefault();
            const url = card.dataset.emptyLink;
            const external = card.dataset.emptyExternal === 'true';
            this.closeSearch();
            if (external) {
                window.open(url, '_blank', 'noopener');
            } else {
                Solitude.navigate(url);
            }
        };
        document.addEventListener('click', handler);
    }

    submitSearch() {
        const query = this.elements.searchInput?.value.trim() || '';
        this.handleSearchInput(query);
        this.elements.searchInput?.focus();
    }

    syncClearButton() {
        const clear = this.elements.searchClear;
        if (!clear || !this.elements.searchInput) return;
        clear.hidden = !this.elements.searchInput.value.trim();
    }

    syncScopeTabs() {
        if (!this.elements.searchScope) return;
        this.elements.searchScope.querySelectorAll('.scope-tab').forEach(tab => {
            const active = tab.dataset.scope === this.scope;
            tab.classList.toggle('is-active', active);
            tab.setAttribute('aria-selected', active ? 'true' : 'false');
        });
    }

    bindKeyboardShortcuts() {
        if (this.keyboardBound) return;
        document.addEventListener('keydown', this.handleKeydown);
        this.keyboardBound = true;
    }

    bindPjaxEvents() {
        if (this.pjaxBound) return;
        window.addEventListener('pjax:complete', this.handlePjaxComplete);
        this.pjaxBound = true;
    }

    handleKeydown(event) {
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
            event.preventDefault();
            this.openSearch();
            return;
        }

        if (event.code === 'Escape' && this.isSearchOpen()) {
            this.closeSearch();
        }
    }

    handlePjaxComplete() {
        // ★ PJAX 切页后强制复位搜索弹窗（2026-09-25 修）：
        //   搜索弹窗挂在 <body> 下，而 PJAX 只替换 #page 容器 → 弹窗与遮罩
        //   会**残留**在新页面上（表现为"点了更多跳过去，搜索框还盖着"）。
        //   这里直接无动画关掉（不播 close 动画，避免切页瞬间闪一下）。
        this.forceCloseSearch();

        this.elements = this.cacheElements();
        this.bindEvents();
        this.syncScopeTabs();
        this.syncClearButton();
        this.syncSearchState();
    }

    // 无动画立即关闭（供 PJAX 切页兜底；正常关闭请用 closeSearch()）
    forceCloseSearch() {
        const mask = document.getElementById('search-mask');
        const dialog = document.querySelector('#local-search .search-dialog');
        if (mask) {
            mask.style.display = 'none';
            mask.style.animation = '';
        }
        if (dialog) {
            dialog.style.display = 'none';
            dialog.style.animation = '';
        }
        document.documentElement.classList.remove('search-open');
    }

    openSearch() {
        if (!this.elements.searchMask || !this.elements.searchDialog) return;

        Solitude.animateIn(this.elements.searchMask, 'to_show 0.5s');
        this.elements.searchDialog.style.display = 'flex';
        document.documentElement.classList.add('search-open');
        this.syncScopeTabs();
        this.syncClearButton();
        this.syncSearchState();
        // 首次打开搜索框才去拉「热门文章」分组（首屏不再打热门 Worker）
        this.ensureHotEmptyBlock();
        this.fixSafariHeight();
        window.addEventListener('resize', this.fixSafariHeight);

        setTimeout(() => this.elements.searchInput?.focus(), 100);
    }

    closeSearch() {
        if (!this.elements.searchMask || !this.elements.searchDialog) return;

        Solitude.animateOut(this.elements.searchDialog, 'search_close .5s');
        Solitude.animateOut(this.elements.searchMask, 'to_hide 0.5s');
        document.documentElement.classList.remove('search-open');
        window.removeEventListener('resize', this.fixSafariHeight);
    }

    isSearchOpen() {
        return this.elements.searchDialog?.style.display === 'flex';
    }

    fixSafariHeight() {
        if (!this.elements.searchDialog) return;
        if (window.innerWidth < 768) {
            this.elements.searchDialog.style.setProperty('--search-height', `${window.innerHeight}px`);
        } else {
            this.elements.searchDialog.style.removeProperty('--search-height');
        }
    }

    // 统一驱动「空态 / 结果态」两套 UI 的显隐：
    //  - 有关键词 → 显示范围分类栏 + 结果列表；隐藏空态推荐区
    //  - 无关键词 → 隐藏范围分类栏（用户要求空态不显示分类条）+ 结果；显示空态推荐区
    setMode(mode) {
        const isResults = mode === SEARCH_MODE.RESULTS;

        if (this.elements.searchEmpty) {
            this.elements.searchEmpty.hidden = isResults;
        }
        if (this.elements.searchScope) {
            this.elements.searchScope.classList.toggle('is-idle', !isResults);
        }
        if (this.elements.searchSuggestions) {
            this.elements.searchSuggestions.hidden = true;
        }
        if (this.elements.searchResults) {
            this.elements.searchResults.hidden = !isResults;
        }
    }

    syncSearchState() {
        const query = this.elements.searchInput?.value.trim() || '';
        if (!query) {
            this.setMode(SEARCH_MODE.EMPTY);
            return;
        }
        this.setMode(SEARCH_MODE.RESULTS);
    }

    handleSearchInput(query) {
        this.currentQuery = query;
        this.currentPage = 0;

        if (!query) {
            this.commentToken++; // 作废在途请求
            this.clearSearchResults();
            return;
        }

        this.setMode(SEARCH_MODE.RESULTS);

        if (this.scope === 'comment') {
            this.runCommentSearch(query);
            return;
        }

        if (this.scope === 'link') {
            this.runLinkSearch(query);
            return;
        }

        if (this.scope === 'all') {
            this.runAllSearch(query);
            return;
        }

        this.runPostSearch(query);
    }

    runPostSearch(query) {
        if (this.isLoading) {
            this.showLoadingState(this.lang.loading || '正在搜索中...');
            return;
        }

        try {
            const startTime = performance.now();
            this.currentResults = this.performSearch(query);
            this.lastSearchTime = (performance.now() - startTime).toFixed(2);
            this.renderResults(this.currentResults, this.currentPage, this.lastSearchTime);
            this.renderPagination(this.currentResults.length);
        } catch (error) {
            console.error('Search error:', error);
            this.showErrorMessage('搜索失败，请重试');
        }
    }

    runLinkSearch(query) {
        this.showLoadingState(this.lang.loading || '正在搜索中...');
        this.ensureLinkStore().then(list => {
            if (this.scope !== 'link' || this.currentQuery !== query) return;
            const startTime = performance.now();
            this.currentResults = this.filterItems(list, query);
            this.lastSearchTime = (performance.now() - startTime).toFixed(2);
            this.renderResults(this.currentResults, this.currentPage, this.lastSearchTime);
            this.renderPagination(this.currentResults.length);
        });
    }

    // ---------- 综合：文章 + 友链 + 评论 三源聚合 ----------
    async runAllSearch(query) {
        this.showLoadingState(this.lang.loading || '正在搜索中...');
        const startTime = performance.now();

        const postResults = this.isLoading ? [] : this.performSearch(query);
        const linkResults = (await this.ensureLinkStore())
            ? this.filterItems(this.linkStore || [], query)
            : [];
        if (this.currentQuery !== query) return;
        const commentRaw = await this.searchComments(query);
        if (!commentRaw) return;
        if (this.currentQuery !== query) return;

        const commentResults = (commentRaw.comments || []).map(item =>
            this.normalizeComment(item)
        );

        // 综合排序：文章优先（正文命中权重最高），其次评论，最后友链。
        // 同一类型内保持各自已有的相关度排序。
        this.currentResults = [
            ...postResults.map(r => ({ ...r, type: 'post' })),
            ...commentResults,
            ...linkResults.map(r => ({ ...r, type: 'link' }))
        ];
        this.lastSearchTime = (performance.now() - startTime).toFixed(2);

        this.renderResults(this.currentResults, this.currentPage, this.lastSearchTime, true);
        this.renderPagination(this.currentResults.length);
    }

    async runCommentSearch(query) {
        this.showLoadingState(this.lang.loading || '正在搜索中...');
        const result = await this.searchComments(query);
        if (!result) return; // 已被更新的请求取代
        if (this.scope !== 'comment' || this.currentQuery !== query) return;

        this.currentResults = (result.comments || []).map(item => this.normalizeComment(item));
        this.lastSearchTime = '0.00';
        this.renderResults(this.currentResults, this.currentPage, this.lastSearchTime);
        this.renderPagination(this.currentResults.length);
    }

    normalizeComment(item) {
        return {
            type: 'comment',
            id: item.id,
            title: item.title || '',
            link: item.url || '/',
            content: item.content || '',
            displayName: item.displayName || '',
            avatar: item.avatar || '',
            createdAt: item.createdAt || ''
        };
    }

    performSearch(query) {
        return this.filterItems(this.store, query);
    }

    filterItems(list, query) {
        if (!query || !list || !list.length) return [];

        const keywords = query.toLowerCase().split(/\s+/).filter(Boolean);
        if (!keywords.length) return [];

        return list.filter(item => {
            const titleLower = (item.title || '').toLowerCase();
            const contentLower = (item.content || '').toLowerCase();
            return keywords.every(keyword =>
                titleLower.includes(keyword) || contentLower.includes(keyword)
            );
        }).sort((a, b) =>
            this.calculateRelevanceScore(b, keywords) - this.calculateRelevanceScore(a, keywords)
        );
    }

    calculateRelevanceScore(item, keywords) {
        const titleLower = (item.title || '').toLowerCase();
        const contentLower = (item.content || '').toLowerCase();

        return keywords.reduce((score, keyword) => {
            if (titleLower === keyword) return score + 10;
            if (titleLower.includes(keyword)) return score + 5;
            if (contentLower.includes(keyword)) return score + 1;
            return score;
        }, 0);
    }

    renderResults(results, page, searchTime = this.lastSearchTime, grouped = false) {
        if (!this.elements.searchResults || !this.elements.searchTips) return;

        this.elements.searchResults.innerHTML = '';
        this.elements.searchResults.removeAttribute('aria-busy');
        this.elements.searchTips.innerHTML = '';
        this.setMode(SEARCH_MODE.RESULTS);

        const start = page * this.resultsPerPage;
        const end = start + this.resultsPerPage;

        if (!results.length) {
            this.showEmptyMessage();
            return;
        }

        const fragment = document.createDocumentFragment();
        const slice = results.slice(start, end);

        if (grouped) {
            // 「综合」视图：按类型分组渲染（文章 / 评论 / 友链），每组带小标题
            const groups = [
                { type: 'post', label: '文章' },
                { type: 'comment', label: '评论' },
                { type: 'link', label: '友链' }
            ];
            let index = 0;
            groups.forEach(group => {
                const items = slice.filter(item => (item.type || 'post') === group.type);
                if (!items.length) return;
                const title = document.createElement('li');
                title.className = 'search-group-title';
                title.innerHTML = `${group.label}<span class="search-group-count">${items.length}</span>`;
                fragment.appendChild(title);
                items.forEach(item => {
                    fragment.appendChild(this.createResultElement(item, index++));
                });
            });
        } else {
            slice.forEach((result, index) => {
                fragment.appendChild(this.createResultElement(result, index));
            });
        }

        this.elements.searchResults.appendChild(fragment);
        this.showResultCount(results.length, searchTime);
        this.lockResultsOverflow(results.length - start);
    }

    // 搜索结果项错落入场动画期间（translateY 18px → 0）滚动容器内容会瞬时变高，
    // 导致滚动条闪一下。动画期间先隐藏溢出，动画跑完再交还给 overflow-y: auto，
    // 让滚动条只在「动画结束 && 结果确实超出可视高度」时出现。
    lockResultsOverflow(visibleCount) {
        const list = this.elements.searchResults;
        if (!list) return;

        clearTimeout(this.overflowLockTimer);
        list.classList.add('is-animating');

        const count = Math.max(1, Math.min(visibleCount, this.resultsPerPage));
        const duration = 400 + (count - 1) * 50 + 60;
        this.overflowLockTimer = setTimeout(() => {
            list.classList.remove('is-animating');
            this.overflowLockTimer = null;
        }, duration);
    }

    releaseResultsOverflow() {
        const list = this.elements.searchResults;
        if (!list) return;
        clearTimeout(this.overflowLockTimer);
        this.overflowLockTimer = null;
        list.classList.remove('is-animating');
    }

    escapeHtml(text) {
        return String(text == null ? '' : text)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    createResultElement(result, index = 0) {
        const resultItem = document.createElement('li');
        resultItem.className = 'search-result-item';
        resultItem.style.animationDelay = `${index * 0.05}s`;

        const type = result.type || 'post';
        resultItem.classList.add(`search-result-item--${type}`);

        if (type === 'link') {
            resultItem.appendChild(this.createLinkResult(result));
        } else if (type === 'comment') {
            resultItem.appendChild(this.createCommentResult(result));
        } else {
            resultItem.appendChild(this.createPostResult(result));
        }
        return resultItem;
    }

    // 文章结果：左侧封面缩略图 + 右侧标题/摘要/分类
    // 站内链接走 PJAX（动态创建的 <a> 必须用 data-solitude-* 委托，
    // 否则 pjax@0.2.8 的静态绑定不生效 → 退化成整页刷新）
    createPostResult(result) {
        const link = document.createElement('a');
        link.className = 'search-result-post';
        link.href = result.link;
        link.setAttribute('data-solitude-action', 'navigateTo');
        link.setAttribute('data-solitude-url', result.link);
        link.setAttribute('data-solitude-prevent', 'true');
        link.addEventListener('click', () => this.closeSearch());

        // 封面：无封面时用一个主题色占位块，保持卡片高度一致
        const cover = document.createElement('div');
        cover.className = 'search-result-cover';
        if (result.cover) {
            const img = document.createElement('img');
            img.src = result.cover;
            img.alt = '';
            img.loading = 'lazy';
            img.addEventListener('error', () => { img.style.display = 'none'; });
            cover.appendChild(img);
        } else {
            cover.classList.add('is-placeholder');
            const icon = document.createElement('i');
            icon.className = 'solitude fas fa-image';
            cover.appendChild(icon);
        }

        const main = document.createElement('div');
        main.className = 'search-result-main';

        const title = document.createElement('div');
        title.className = 'search-result-title';
        title.innerHTML = this.highlightKeywords(this.escapeHtml(result.title), this.currentQuery);

        main.appendChild(title);

        if (result.content) {
            const excerpt = document.createElement('div');
            excerpt.className = 'search-result-excerpt';
            excerpt.innerHTML = this.highlightKeywords(
                this.escapeHtml(this.truncate(result.content, 90)),
                this.currentQuery
            );
            main.appendChild(excerpt);
        }

        if (result.categories) {
            const cats = document.createElement('div');
            cats.className = 'search-result-cats';
            String(result.categories).split(/[,\s]+/).filter(Boolean).slice(0, 3).forEach(name => {
                const chip = document.createElement('span');
                chip.className = 'search-result-cat';
                chip.textContent = name;
                cats.appendChild(chip);
            });
            if (cats.childNodes.length) main.appendChild(cats);
        }

        link.appendChild(cover);
        link.appendChild(main);
        return link;
    }

    // 友链结果：头像 + 名称 + 标签 + 描述（外站 → 新标签页打开）
    createLinkResult(result) {
        const link = document.createElement('a');
        link.className = 'search-result-link';
        link.href = result.link;
        link.target = '_blank';
        link.rel = 'noopener';
        link.setAttribute('data-solitude-action', 'openExternal');
        link.setAttribute('data-solitude-url', result.link);
        link.setAttribute('data-solitude-prevent', 'true');

        const avatar = document.createElement('div');
        avatar.className = 'search-result-avatar';
        if (result.avatar) {
            const img = document.createElement('img');
            img.src = result.avatar;
            img.alt = '';
            img.loading = 'lazy';
            img.addEventListener('error', () => { img.style.display = 'none'; });
            avatar.appendChild(img);
        } else {
            const icon = document.createElement('i');
            icon.className = 'solitude fas fa-user';
            avatar.appendChild(icon);
        }

        const main = document.createElement('div');
        main.className = 'search-result-main';

        const head = document.createElement('div');
        head.className = 'search-result-link-head';

        const name = document.createElement('span');
        name.className = 'search-result-link-name';
        name.innerHTML = this.highlightKeywords(this.escapeHtml(result.title), this.currentQuery);
        head.appendChild(name);

        if (result.tag) {
            const tag = document.createElement('span');
            tag.className = 'search-result-link-tag';
            tag.innerHTML = this.highlightKeywords(this.escapeHtml(result.tag), this.currentQuery);
            head.appendChild(tag);
        }

        main.appendChild(head);

        if (result.descr) {
            const descr = document.createElement('div');
            descr.className = 'search-result-link-descr';
            descr.innerHTML = this.highlightKeywords(this.escapeHtml(result.descr), this.currentQuery);
            main.appendChild(descr);
        }

        link.appendChild(avatar);
        link.appendChild(main);
        link.addEventListener('click', () => this.closeSearch());
        return link;
    }

    // 评论结果：头像 + 昵称 + 相对时间 + 评论内容摘要
    // 点击 → 写入 sessionStorage 跳转标记 → PJAX 到文章页 → 评论脚本滚动+高亮该条
    createCommentResult(result) {
        const link = document.createElement('a');
        link.className = 'search-result-comment';
        link.href = result.link;
        link.setAttribute('data-solitude-action', 'navigateTo');
        link.setAttribute('data-solitude-url', result.link);
        link.setAttribute('data-solitude-prevent', 'true');

        const avatar = document.createElement('div');
        avatar.className = 'search-result-avatar';
        if (result.avatar) {
            const img = document.createElement('img');
            img.src = result.avatar;
            img.alt = '';
            img.loading = 'lazy';
            img.addEventListener('error', () => { img.style.display = 'none'; });
            avatar.appendChild(img);
        } else {
            const icon = document.createElement('i');
            icon.className = 'solitude fas fa-user';
            avatar.appendChild(icon);
        }

        const main = document.createElement('div');
        main.className = 'search-result-main';

        const meta = document.createElement('div');
        meta.className = 'search-result-comment-meta';

        const name = document.createElement('span');
        name.className = 'search-result-comment-name';
        name.innerHTML = this.highlightKeywords(this.escapeHtml(result.displayName || '匿名'), this.currentQuery);

        meta.appendChild(name);

        // 相对时间（评论系统返回 ISO 字符串）
        const timeText = this.relativeTime(result.createdAt);
        if (timeText) {
            const time = document.createElement('span');
            time.className = 'search-result-comment-time';
            time.textContent = timeText;
            meta.appendChild(time);
        }

        main.appendChild(meta);

        const content = document.createElement('div');
        content.className = 'search-result-comment-content';
        content.innerHTML = this.highlightKeywords(
            this.escapeHtml(this.truncate(result.content, 110)),
            this.currentQuery
        );
        main.appendChild(content);

        link.appendChild(avatar);
        link.appendChild(main);

        link.addEventListener('click', () => {
            if (result.id != null) {
                try {
                    sessionStorage.setItem('cs-jump-to', String(result.id));
                } catch (e) { /* 隐私模式忽略 */ }
            }
            this.closeSearch();
        });
        return link;
    }

    truncate(text, max) {
        const value = String(text || '').replace(/\s+/g, ' ').trim();
        if (value.length <= max) return value;
        return `${value.slice(0, max)}…`;
    }

    relativeTime(value) {
        if (!value) return '';
        const time = new Date(value);
        if (isNaN(time.getTime())) return '';
        const diff = Date.now() - time.getTime();
        const minute = 60 * 1000;
        const hour = 60 * minute;
        const day = 24 * hour;

        if (diff < minute) return '刚刚';
        if (diff < hour) return `${Math.floor(diff / minute)} 分钟前`;
        if (diff < day) return `${Math.floor(diff / hour)} 小时前`;
        if (diff < 30 * day) return `${Math.floor(diff / day)} 天前`;
        return `${time.getFullYear()}-${String(time.getMonth() + 1).padStart(2, '0')}-${String(time.getDate()).padStart(2, '0')}`;
    }

    highlightKeywords(text, query) {
        if (!query) return text;

        return query.split(/\s+/).filter(Boolean).reduce((highlightedText, keyword) => {
            const regex = new RegExp(`(${this.escapeRegExp(keyword)})`, 'gi');
            return highlightedText.replace(regex, '<em>$1</em>');
        }, text);
    }

    escapeRegExp(string) {
        return string.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }

    renderPagination(totalResults) {
        if (!this.elements.searchPagination) return;

        const totalPages = Math.ceil(totalResults / this.resultsPerPage);
        this.elements.searchPagination.innerHTML = '';
        if (totalPages <= 1) return;

        const paginationList = document.createElement('ul');
        paginationList.className = 'pagination-list';

        for (let page = 0; page < totalPages; page++) {
            paginationList.appendChild(this.createPaginationItem(page));
        }

        this.elements.searchPagination.appendChild(paginationList);
    }

    createPaginationItem(page) {
        const item = document.createElement('li');
        item.className = 'pagination-item';

        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'pagination-button';
        button.textContent = page + 1;
        button.setAttribute('aria-label', `${page + 1}`);

        if (page === this.currentPage) {
            button.classList.add('select');
            button.setAttribute('aria-current', 'page');
        } else {
            button.addEventListener('click', () => this.goToPage(page));
        }

        item.appendChild(button);
        return item;
    }

    goToPage(page) {
        this.currentPage = page;
        this.renderResults(this.currentResults, page, this.lastSearchTime, this.scope === 'all');
        this.renderPagination(this.currentResults.length);
        if (this.elements.searchResults) this.elements.searchResults.scrollTop = 0;
    }

    showEmptyMessage() {
        const empty = document.createElement('span');
        empty.className = 'search-result-empty';
        const scopeEmpty = {
            all: this.lang.empty,
            post: this.lang.post_empty,
            link: this.lang.link_empty,
            comment: this.lang.comment_empty
        }[this.scope];
        // ★ 必须「先取模板、再替换」（2026-09-25 修）：原写法
        //   `scopeEmpty || (this.lang.empty || '...').replace(...)` 有短路缺陷 ——
        //   任一左值命中就直接返回原文，`.replace(/\$\{query}/g, ...)` 被整段跳过，
        //   页面上会原样漏出 `${query}`。
        const template = scopeEmpty || this.lang.empty || '没有找到与 "${query}" 相关的内容';
        empty.textContent = template.replace(/\$\{query}/g, this.currentQuery || '');
        this.elements.searchResults.appendChild(empty);
    }

    showResultCount(count, time) {
        const countElement = document.createElement('span');
        countElement.className = 'search-result-count';
        const template = this.lang.hit || 'Found ${hits} results in ${time} ms';
        countElement.innerHTML = template
            .replace(/\$\{hits}/g, count)
            .replace(/\$\{query}/g, count)
            .replace(/\$\{time}/g, time || '0.00');
        this.elements.searchTips.appendChild(countElement);
    }

    showStatusMessage(message, className) {
        if (!this.elements.searchResults) return;
        this.elements.searchResults.innerHTML = '';
        this.elements.searchResults.removeAttribute('aria-busy');
        this.elements.searchTips.innerHTML = '';
        if (this.elements.searchPagination) this.elements.searchPagination.innerHTML = '';

        this.setMode(SEARCH_MODE.RESULTS);

        const status = document.createElement('span');
        status.className = className;
        status.textContent = message;
        this.elements.searchResults.appendChild(status);
    }

    // ---------- 加载态（骨架屏动画） ----------
    // ★ 2026-10-01（用户：「给搜索弹窗里的内容加入加载动画」）：
    //   此前加载期间只往结果区塞一行灰字「正在搜索中...」——看起来像卡死，
    //   而且文字→结果的瞬间布局会跳。现在换成 **3 行骨架卡片**（封面块 + 两条文字条）
    //   持续扫光，结构与真实结果行（封面 104px + 标题 + 摘要）同构 ⇒ 数据到达时零跳动。
    //   · 仅视觉块 aria-hidden，另外留一句 sr-only 文案给读屏；
    //   · 容器打 aria-busy，数据渲染时统一摘掉（见 renderResults / showStatusMessage）。
    showLoadingState(message) {
        const list = this.elements.searchResults;
        if (!list) return;

        // 已在加载态就不再重建：连续输入时避免骨架反复重建导致的闪烁
        if (list.querySelector('.search-skeleton')) return;

        list.innerHTML = '';
        if (this.elements.searchTips) this.elements.searchTips.innerHTML = '';
        if (this.elements.searchPagination) this.elements.searchPagination.innerHTML = '';
        this.setMode(SEARCH_MODE.RESULTS);

        list.setAttribute('aria-busy', 'true');
        // 骨架自带扫光动画，不参与「错落入场」的 overflow 锁定，否则滚动条会闪
        this.releaseResultsOverflow();

        const fragment = document.createDocumentFragment();
        for (let i = 0; i < 3; i++) {
            const row = document.createElement('li');
            row.className = 'search-skeleton';
            row.setAttribute('aria-hidden', 'true');
            row.innerHTML =
                '<div class="search-skeleton-cover"></div>' +
                '<div class="search-skeleton-main">' +
                '<div class="search-skeleton-line is-title"></div>' +
                '<div class="search-skeleton-line is-excerpt"></div>' +
                '</div>';
            fragment.appendChild(row);
        }
        list.appendChild(fragment);

        const sr = document.createElement('span');
        sr.className = 'search-result-loading sr-only';
        sr.textContent = message || this.lang.loading || '正在搜索中...';
        list.appendChild(sr);
    }

    showErrorMessage(message) {
        this.showStatusMessage(message, 'search-result-error');
    }

    clearSearchResults() {
        this.releaseResultsOverflow();
        if (this.elements.searchResults) {
            this.elements.searchResults.innerHTML = '';
            this.elements.searchResults.removeAttribute('aria-busy');
        }
        if (this.elements.searchPagination) this.elements.searchPagination.innerHTML = '';
        if (this.elements.searchTips) this.elements.searchTips.innerHTML = '';

        this.currentResults = [];
        this.currentPage = 0;
        this.lastSearchTime = null;
        this.setMode(SEARCH_MODE.EMPTY);
    }

    debounce(func, wait) {
        return (...args) => {
            clearTimeout(this.searchTimeout);
            this.searchTimeout = setTimeout(() => func.apply(this, args), wait);
        };
    }

    // ============================================================
    //  空态推荐区（随机推荐 / 热门文章 / 推荐博主）
    // ============================================================
    async renderEmptyState() {
        if (!this.emptyRecommendEnabled) return;
        if (this.emptyRendered) return;
        this.emptyRendered = true;

        // 本地数据（随机推荐 / 推荐博主）随时可渲染，零网络开销
        this.renderRandomPicks();
        // ★ 推荐博主要**逐个预加载头像**（最长 4s 超时）才有内容，
        //   这段时间先给骨架，避免「弹窗里少了一整块、过一会儿突然长出来」。
        this.renderEmptySkeleton('search-empty-author', 'author', Solitude.config?.localsearch?.authorLimit || 6);
        this.renderAuthorPicks();

        // ★ 2026-10-01：热门分组是**远端请求**，不再在首屏触发。
        //   原来 initializeLocalSearch() 一进页面就调本方法 ⇒「用户从没打开过搜索框」
        //   也会打一次热门 Worker；现在改到首次 openSearch() 时再拉（见 ensureHotEmptyBlock）。
    }

    // 首次打开搜索框时补齐「热门文章」分组（整个会话只拉一次）
    ensureHotEmptyBlock() {
        if (this.hotEmptyDone) return;
        this.hotEmptyDone = true;
        // ★ 先铺骨架：热门要打 Worker，几百 ms ~ 数秒不等。
        //   以前这段时间该分组是**一片空白**，数据到了才整块冒出来。
        this.renderEmptySkeleton('search-empty-hot', 'hot', 6);
        // 热门是远端请求，失败静默隐藏该分组
        this.ensureHotStore().then(list => {
            if (!list.length) {
                this.hideEmptyBlock('hot');
                return;
            }
            this.renderHotPicks(list);
        });
    }

    hideEmptyBlock(name) {
        const block = this.elements.searchEmpty?.querySelector(`[data-block="${name}"]`);
        if (block) block.hidden = true;
    }

    // ---------- 空态推荐区的骨架屏 ----------
    // 与真实卡片**同构**（外壳、aspect-ratio、内距都一样）⇒ 数据到达时零跳动。
    // kind: 'hot' | 'author'
    renderEmptySkeleton(containerId, kind, count) {
        const container = document.getElementById(containerId);
        if (!container) return;
        container.classList.add(kind === 'author' ? 'is-author-grid' : 'is-cover-grid');
        container.innerHTML = '';
        const n = count || 6;
        for (let i = 0; i < n; i++) {
            container.appendChild(this.createEmptySkeletonCard(kind));
        }
    }

    createEmptySkeletonCard(kind) {
        const node = document.createElement('div');
        if (kind === 'author') {
            node.className = 'search-empty-author is-skeleton';
            node.setAttribute('aria-hidden', 'true');
            node.innerHTML =
                '<div class="search-empty-author-avatar"></div>' +
                '<div class="search-empty-author-info">' +
                '<span class="search-empty-sk-line is-name"></span>' +
                '<span class="search-empty-sk-line is-desc"></span>' +
                '</div>';
            return node;
        }
        node.className = 'search-empty-card is-skeleton';
        node.setAttribute('aria-hidden', 'true');
        node.innerHTML =
            '<div class="search-empty-card-cover"></div>' +
            '<div class="search-empty-card-meta">' +
            '<span class="search-empty-sk-line is-title"></span>' +
            '<span class="search-empty-sk-line is-cat"></span>' +
            '</div>';
        return node;
    }

    // 随机推荐：从本地文章库（search.xml）随机抽 N 篇
    renderRandomPicks() {
        const container = document.getElementById('search-empty-random');
        if (!container) return;
        const limit = Solitude.config?.localsearch?.randomLimit || 6;
        const pool = this.store.filter(item => item.cover);
        const source = pool.length ? pool : this.store;
        if (!source.length) {
            this.hideEmptyBlock('random');
            return;
        }
        const picked = this.shuffle([...source]).slice(0, limit);
        container.classList.add('is-cover-grid');
        container.innerHTML = '';
        picked.forEach(item => {
            container.appendChild(this.createEmptyCoverCard(item, false));
        });
    }

    // 热门文章：来自 Worker
    renderHotPicks(list) {
        const container = document.getElementById('search-empty-hot');
        if (!container) return;
        container.classList.add('is-cover-grid');
        container.innerHTML = '';
        list.forEach(item => {
            container.appendChild(this.createEmptyCoverCard(item, false));
        });
    }

    // 推荐博主：来自 links.json
    // ★★ 用户要求（2026-09-25）：**随机显示 6 个，且头像加载不出来的要排除**。
    //   实现要点：
    //     ① 先 shuffle 打乱整个名单（随机）；
    //     ② 逐个**预加载头像**（new Image()），只有 onload 成功的才留下；
    //     ③ 边测边补，凑满 limit 就停 —— 避免「前 6 个恰好有 3 个头像挂了」导致只显示 3 个；
    //     ④ 无头像字段（avatar 为空）的条目直接跳过（用户明确「头像无法加载的除外」）；
    //     ⑤ 预加载带超时（默认 4s），防止慢域名把整个推荐区卡住；
    //     ⑥ 全部失败时隐藏该分组（不显示空壳）。
    renderAuthorPicks() {
        const container = document.getElementById('search-empty-author');
        if (!container) return;
        const cfg = Solitude.config?.localsearch || {};
        const limit = cfg.authorLimit || 6;
        const timeout = cfg.authorAvatarTimeout || 4000;

        this.ensureLinkStore().then(list => {
            if (!list.length) {
                this.hideEmptyBlock('author');
                return;
            }
            // 随机打乱，并先剔除没有头像字段的
            const shuffled = this.shuffle([...list]).filter(item => item.avatar);
            const picked = [];
            let settled = 0;

            const finish = () => {
                if (!picked.length) {
                    this.hideEmptyBlock('author');
                    return;
                }
                container.classList.add('is-author-grid');
                container.innerHTML = '';
                // 保持随机顺序
                picked.forEach(item => container.appendChild(this.createAuthorCard(item)));
            };

            if (!shuffled.length) {
                this.hideEmptyBlock('author');
                return;
            }

            shuffled.forEach((item) => {
                const img = new Image();
                let done = false;
                let timer = null;
                const settle = (ok) => {
                    if (done) return;
                    done = true;
                    if (timer) clearTimeout(timer);
                    settled++;
                    if (ok && picked.length < limit) picked.push(item);
                    // 全部探测完，或已凑满 limit，就渲染
                    if (settled === shuffled.length || picked.length >= limit) finish();
                };
                timer = setTimeout(() => settle(false), timeout);
                img.onload = () => settle(img.naturalWidth > 0 && img.naturalHeight > 0);
                img.onerror = () => settle(false);
                img.src = item.avatar;
            });
        });
    }

    // 封面卡片（随机推荐 / 热门共用）
    createEmptyCoverCard(item, external = false) {
        const card = document.createElement('a');
        card.className = 'search-empty-card';
        card.href = item.link;
        card.title = item.title;
        card.dataset.emptyLink = item.link;
        if (external) card.dataset.emptyExternal = 'true';

        const cover = document.createElement('div');
        cover.className = 'search-empty-card-cover';
        if (item.cover) {
            const img = document.createElement('img');
            img.src = item.cover;
            img.alt = '';
            img.loading = 'lazy';
            img.addEventListener('error', () => { img.style.display = 'none'; });
            cover.appendChild(img);
        } else {
            cover.classList.add('is-placeholder');
            const icon = document.createElement('i');
            icon.className = 'solitude fas fa-image';
            cover.appendChild(icon);
        }

        const meta = document.createElement('div');
        meta.className = 'search-empty-card-meta';

        const title = document.createElement('div');
        title.className = 'search-empty-card-title';
        title.textContent = item.title;
        meta.appendChild(title);

        if (item.categories) {
            const cat = document.createElement('div');
            cat.className = 'search-empty-card-cat';
            cat.textContent = String(item.categories).split(/[,\s]+/)[0];
            meta.appendChild(cat);
        }

        card.appendChild(cover);
        card.appendChild(meta);
        return card;
    }

    // 博主卡片：头像 + 名称 + 标签 + 描述
    createAuthorCard(item) {
        const card = document.createElement('a');
        card.className = 'search-empty-author';
        card.href = item.link;
        card.title = item.title;
        card.dataset.emptyLink = item.link;
        card.dataset.emptyExternal = 'true';

        const avatar = document.createElement('div');
        avatar.className = 'search-empty-author-avatar';
        if (item.avatar) {
            const img = document.createElement('img');
            img.src = item.avatar;
            img.alt = '';
            img.loading = 'lazy';
            img.addEventListener('error', () => { img.style.display = 'none'; });
            avatar.appendChild(img);
        } else {
            const icon = document.createElement('i');
            icon.className = 'solitude fas fa-user';
            avatar.appendChild(icon);
        }

        const info = document.createElement('div');
        info.className = 'search-empty-author-info';

        const head = document.createElement('div');
        head.className = 'search-empty-author-head';

        const name = document.createElement('span');
        name.className = 'search-empty-author-name';
        name.textContent = item.title;
        head.appendChild(name);

        if (item.tag) {
            const tag = document.createElement('span');
            tag.className = 'search-empty-author-tag';
            tag.textContent = item.tag;
            head.appendChild(tag);
        }

        info.appendChild(head);

        if (item.descr) {
            const descr = document.createElement('div');
            descr.className = 'search-empty-author-descr';
            descr.textContent = item.descr;
            info.appendChild(descr);
        }

        card.appendChild(avatar);
        card.appendChild(info);
        return card;
    }

    shuffle(array) {
        for (let i = array.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [array[i], array[j]] = [array[j], array[i]];
        }
        return array;
    }
}

const initializeLocalSearch = () => {
    if (!Solitude.localSearch) {
        Solitude.localSearch = new LocalSearch();
        // 首屏就预渲染空态推荐，打开搜索框时无需等待
        Solitude.localSearch.renderEmptyState();
    }
};

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initializeLocalSearch, { once: true });
} else {
    initializeLocalSearch();
}
})();
