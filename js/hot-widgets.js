/*!
 * hot-widgets.js —— 热门数据域站内脚本合并包
 * ============================================================================
 * ★ 2026-10-01 由 5 个独立脚本合并而成（清单⑤「减小请求量」）。
 *   合并前：一次页面访问要发 5 个同源 JS 请求，PJAX 每切一次页再各发一次；
 *   合并后：1 个请求，PJAX 也只重载这一个包。
 *
 * 包含（严格按此顺序，HotStore 必须最先，后面的模块运行时才取 window.HotStore）：
 *   1. hot-store.js      — HotStore 统一数据层（多窗口合并 / 双级缓存 / 并发去重）
 *   2. site-stats.js     — 站点 PV / UV 卡片
 *   3. tag-rank.js       — 侧边栏「标签」按近 30 天阅读量排序
 *   4. umami-page-pv.js  — 文章页浏览量
 *   5. home-hot.js       — /hot/ 热门文章页（客户端分页）
 *
 * 安全性：5 个源文件都是独立 IIFE，没有顶层 const/let 泄漏，
 *   直接顺序拼接与「5 个 <script defer>」在语义上完全等价
 *   （defer 脚本本来就按文档顺序、在 DOMContentLoaded 之前依次执行）。
 *
 * 回退：把 body.pug 里这一行换回原来那 5 行即可（5 个源文件都原样保留在仓库里）。
 *   注意各个源文件自带的 __xxxPjaxBound 之类的防重复绑定守卫仍然有效。
 *
 * 改这里的代码 = 改源文件，两边都要同步（或者直接改源文件后重新生成）。
 * ============================================================================
 */

/* ==================== HotStore 统一数据层（热门 Worker 唯一出口） <themes/Aether/source/js/hot-store.js> ==================== */

/**
 * HotStore —— 热门数据统一层（hot.worker.quicer.top 的唯一出口）
 * ------------------------------------------------------------
 * 背景：博客里「今日热门」「搜索空态热门」「侧边栏标签排序」「站点 PV/UV」四个模块
 *       各自直连热门 Worker，一次页面访问会**并发打 5 次**
 *       （含 search 的 30 天 → 365 天两级降级），PJAX 每切一次页再全量重打一遍。
 *
 * 本模块负责四件事：
 *   1) 打包：首页需要的三份数据（站点 PV/UV + 今日热门 + 近 30 天阅读量）
 *      由 Worker 的 `/bundle` 一次性返回 ⇒ 首屏 Worker 请求 3 → 1；
 *   2) 合并请求窗口：days 支持数组，一次请求拿多份榜单（Worker 侧已支持 days=1,30,365）；
 *   3) 缓存：内存 + sessionStorage 双级 TTL（内存 10 分钟 / sessionStorage 30 分钟），
 *      PJAX 切页、来回跳转都不再重复发请求；
 *   4) 并发去重：同一 key 的在途请求只发一次，多个模块同时要数据时共享同一个 Promise。
 *
 * 用法：
 *   HotStore.rank(1, 5)            -> [{url,title,views,cover}]      今日热门
 *   HotStore.rank([30, 365], 12)   -> {30:[...], 365:[...]}          一次拿两个窗口
 *   HotStore.views(30)             -> {"/posts/x.html": 12, ...}     纯阅读量（Worker 不抓页面）
 *   HotStore.stats()               -> {pv, uv}
 *
 * ★ /bundle 覆盖范围（超出范围自动回退到独立接口，行为对外完全一致）：
 *     stats()          —— 总是走 bundle（bundle 没带上 stats 时才单独打 /stats）
 *     rank([1], n)     —— n ≤ 8 走 bundle
 *     views([30], n)   —— n ≤ 100 走 bundle
 *   其余（rank 的 30/365 窗口、n 更大的榜单、/page-views）仍然各自发独立请求。
 *
 * 任何一步失败都**不抛错**，返回空结果（[] / {} / null），由调用方决定降级表现。
 */
(function (global) {
    "use strict";

    var WORKER = "https://hot.worker.quicer.top";
    var MEM_TTL = 10 * 60 * 1000;   // 内存缓存：10 分钟
    var SS_TTL = 30 * 60 * 1000;    // sessionStorage：30 分钟（跨 PJAX / 同标签页刷新）
    var SS_KEY = "hot_store_cache_v1";

    // ---- /bundle 打包接口的覆盖范围（必须与 umami-worker.js 的 /bundle 分支一致）----
    var BUNDLE_URL = WORKER + "/bundle";
    var BUNDLE_RANK_DAYS = [1];
    var BUNDLE_RANK_LIMIT = 8;
    var BUNDLE_VIEWS_DAYS = [30];
    var BUNDLE_VIEWS_LIMIT = 100;
    var bundlePromise = null;       // 整个会话只构造一次（含在途去重）

    var mem = {};        // key -> { t, v }
    var inflight = {};   // key -> Promise

    function now() { return Date.now(); }

    // ---------- sessionStorage 层 ----------
    function ssRead() {
        try {
            var raw = sessionStorage.getItem(SS_KEY);
            var obj = raw ? JSON.parse(raw) : null;
            return (obj && typeof obj === "object") ? obj : {};
        } catch (e) {
            return {};
        }
    }

    function ssWrite(all) {
        try {
            sessionStorage.setItem(SS_KEY, JSON.stringify(all));
        } catch (e) {
            /* 隐私模式 / 配额超限：忽略，退化成纯内存缓存 */
        }
    }

    function ssGet(key) {
        var item = ssRead()[key];
        if (!item || !item.t) return null;
        if (now() - item.t > SS_TTL) return null;
        return item.v;
    }

    function ssSet(key, value) {
        var all = ssRead();
        all[key] = { t: now(), v: value };
        // 顺手清理过期项，避免无限增长
        Object.keys(all).forEach(function (k) {
            if (!all[k] || !all[k].t || now() - all[k].t > SS_TTL) delete all[k];
        });
        ssWrite(all);
    }

    // ---------- 统一取数（带缓存 + 并发去重） ----------
    function request(key, url, pick) {
        var hit = mem[key];
        if (hit && now() - hit.t <= MEM_TTL) return Promise.resolve(hit.v);

        var ssHit = ssGet(key);
        if (ssHit !== null) {
            mem[key] = { t: now(), v: ssHit };
            return Promise.resolve(ssHit);
        }

        if (inflight[key]) return inflight[key];

        inflight[key] = fetch(url)
            .then(function (r) {
                if (!r.ok) throw new Error("HTTP " + r.status);
                return r.json();
            })
            .then(function (data) {
                var value = pick ? pick(data) : data;
                // 只缓存有效结果，失败/空响应下次仍然重试
                if (value !== null && value !== undefined) {
                    mem[key] = { t: now(), v: value };
                    ssSet(key, value);
                }
                return value;
            })
            .catch(function (err) {
                console.warn("[HotStore] 取数失败 " + url + "：", err);
                return null;
            })
            .then(function (value) {
                delete inflight[key];
                return value;
            });

        return inflight[key];
    }

    function normDays(days) {
        var list = Array.isArray(days) ? days : [days];
        var out = [];
        list.forEach(function (d) {
            var n = parseInt(d, 10);
            if (Number.isFinite(n) && n > 0 && out.indexOf(n) === -1) out.push(n);
        });
        return out.length ? out : [1];
    }

    function toPath(u) {
        if (!u) return "";
        try {
            return new URL(u, location.origin).pathname;
        } catch (e) {
            return String(u).split("#")[0].split("?")[0];
        }
    }

    // 把 [{url,views}] / {1:[...], 30:[...]} 统一折叠成 { path: views }
    function indexByPath(data, list) {
        var fold = function (rows) {
            var out = {};
            (Array.isArray(rows) ? rows : []).forEach(function (item) {
                if (!item || !item.url) return;
                var key = toPath(item.url);
                out[key] = (out[key] || 0) + (Number(item.views) || 0);
            });
            return out;
        };
        if (Array.isArray(data)) return fold(data);
        if (data && typeof data === "object") {
            var out = {};
            list.forEach(function (d) { out[d] = fold(data[d]); });
            return list.length > 1 ? out : (out[list[0]] || {});
        }
        return {};
    }

    // ------------------------------------------------------------------
    //  /bundle 打包接口：整个会话只发一次，三个模块共享同一个 Promise
    // ------------------------------------------------------------------
    function ensureBundle() {
        if (bundlePromise) return bundlePromise;
        bundlePromise = request("bundle", BUNDLE_URL, function (data) {
            return (data && typeof data === "object") ? data : null;
        }).then(function (v) {
            // 失败不记住：下次调用允许重试（否则 Worker 抖动一次就整会话失效）
            if (v === null || v === undefined) bundlePromise = null;
            return v;
        });
        return bundlePromise;
    }

    function bundleRankCovers(list, n) {
        return list.length === 1 && BUNDLE_RANK_DAYS.indexOf(list[0]) !== -1 && n <= BUNDLE_RANK_LIMIT;
    }

    function bundleViewsCovers(list, n) {
        return list.length === 1 && BUNDLE_VIEWS_DAYS.indexOf(list[0]) !== -1 && n <= BUNDLE_VIEWS_LIMIT;
    }

    global.HotStore = {
        /**
         * 榜单（带标题 / 封面）
         * @param {number|number[]} days 统计窗口；数组 → 一次请求拿多窗口
         * @param {number} limit         每个窗口最多几条（1~200）
         * @returns {Promise<Array|Object>} 单窗口 → 数组；多窗口 → { <days>: 数组 }
         */
        rank: function (days, limit) {
            var list = normDays(days);
            var n = Math.min(Math.max(parseInt(limit, 10) || 8, 1), 200);
            var multi = list.length > 1;

            var direct = function () {
                var url = WORKER + "?days=" + list.join(",") + "&limit=" + n;
                return request("rank:" + list.join(",") + ":" + n, url, function (data) {
                    if (Array.isArray(data)) return data;
                    if (data && typeof data === "object") return data;
                    return null;
                });
            };

            // 首页「今日热门」要的 days=1&limit=5 正落在 /bundle 里 ⇒ 不再单独发请求
            var p = bundleRankCovers(list, n)
                ? ensureBundle().then(function (b) {
                    var hit = b && b.rank && b.rank[list[0]];
                    if (Array.isArray(hit)) return hit.slice(0, n);
                    return direct();      // bundle 没带这一项（上游失败）→ 回退
                })
                : direct();

            return p.then(function (v) {
                if (v === null || v === undefined) return multi ? {} : [];
                return v;
            });
        },

        /**
         * 纯阅读量（Worker 侧不抓文章页，最轻的接口）
         * @param {number|number[]} days
         * @param {number} limit
         * @returns {Promise<Object>} { "/posts/xxx.html": 12, ... }
         *                            多窗口时 → { <days>: { path: views } }
         */
        views: function (days, limit) {
            var list = normDays(days);
            var n = Math.min(Math.max(parseInt(limit, 10) || 100, 1), 200);

            var direct = function () {
                var url = WORKER + "?days=" + list.join(",") + "&limit=" + n + "&fields=views";
                return request("views:" + list.join(",") + ":" + n, url, function (data) {
                    return indexByPath(data, list);
                });
            };

            // 侧边栏「标签」排序要的 days=30&limit=100 落在 /bundle 里 ⇒ 不再单独发请求
            var p = bundleViewsCovers(list, n)
                ? ensureBundle().then(function (b) {
                    var raw = b && b.views;
                    if (raw && raw[list[0]]) return indexByPath(raw, list);
                    return direct();
                })
                : direct();

            return p.then(function (v) {
                if (v === null || v === undefined) return {};
                return v;
            });
        },

        /** 站点累计 PV / UV（失败时 reject，交给调用方兜底） */
        stats: function () {
            // /bundle 里已经带了 stats ⇒ 默认不再单独打 /stats；
            // 只有 bundle 整体失败或上游 stats 缺失时才回退到独立接口。
            var direct = function () {
                return request("stats", WORKER + "/stats", function (data) {
                    if (!data || typeof data.pv !== "number" || typeof data.uv !== "number") return null;
                    return data;
                });
            };
            return ensureBundle().then(function (b) {
                if (b && b.stats && typeof b.stats.pv === "number" && typeof b.stats.uv === "number") {
                    return b.stats;
                }
                return direct();
            }).then(function (v) {
                if (v === null || v === undefined) throw new Error("invalid stats payload");
                return v;
            });
        },

        /**
         * 单篇文章累计浏览量（文章页 meta 用）
         * Worker 的 /page-views 每次都要拉全站 path 榜单再查找，比较重；
         * 缓存后「来回切同一篇文章」「PJAX 回退」都不会重复打 Worker。
         */
        pageViews: function (path) {
            var p = String(path || "");
            if (!p) return Promise.resolve(null);
            var url = WORKER + "/page-views?path=" + encodeURIComponent(p);
            return request("pv:" + p, url, function (data) {
                if (!data || typeof data.views !== "number") return null;
                return data;
            }).then(function (v) {
                if (v === null || v === undefined) throw new Error("invalid page-views payload");
                return v;
            });
        },

        /** 手动清空缓存（调试用） */
        clear: function () {
            mem = {};
            try { sessionStorage.removeItem(SS_KEY); } catch (e) { /* ignore */ }
        }
    };
})(window);

/* ==================== 站点 PV / UV 卡片 <themes/Aether/source/js/site-stats.js> ==================== */

/*
 * 站点访问量 / 访客数填充
 * ------------------------------------------------------------
 * 数据源：用户自有的 Umami Worker（Cloudflare 域名，稳定可达）
 *   https://hot.worker.quicer.top/stats  ->  { pv, uv }
 *
 * 设计要点：
 *  1) 优先用 localStorage 缓存立即显示，避免每次都从转圈开始；
 *  2) 异步拉取 Worker 真实数据，成功后写入并刷新缓存；
 *  3) 6 秒超时兜底：若 Worker 未部署 / 网络异常，仍显示缓存值或 "—"，
 *     绝不出现永久转圈的 spinner；
 *  4) 监听 pjax:complete，侧边栏被局部刷新后也能重新填充。
 */
(function () {
  var WORKER = "https://hot.worker.quicer.top/stats";
  // ★ 2026-10-01：6s → 9s。
  //   改走 /bundle 后，这一个请求同时承担 stats + 今日热门 + 近 30 天阅读量，
  //   服务端要跑 3 个上游查询 + 最多 8 篇文章页解析，比单独取 stats 慢。
  //   超时兜底本身的语义没变（仍然会显示缓存值或 "—"），只是给它更宽裕的窗口，
  //   避免「bundle 其实成功了、但 6s 兜底先把数字写成 —」的误伤。
  var TIMEOUT = 9000;
  var IDS = ["site-stat-pv", "site-stat-uv"];

  function cacheKey(id) { return "site_stat_" + id; }
  function getCache(id) {
    try { return localStorage.getItem(cacheKey(id)); } catch (e) { return null; }
  }
  function setCache(id, v) {
    try { localStorage.setItem(cacheKey(id), v); } catch (e) {}
  }

  // 同一 id 可能同时出现在「桌面侧边栏」和「窄屏抽屉菜单」两处（DOM 里都存在），
  // 用 getAllById 让两处都能被填充，避免窄屏菜单里的数字永远转圈。
  function els(id) {
    return document.querySelectorAll('[id="' + id + '"]');
  }

  function fill(id, value) {
    els(id).forEach(function (el) { el.textContent = value; });
  }

  // 已填过真实数据则缓存；否则（还在转圈）用缓存或占位兜底
  function showFallback(id) {
    els(id).forEach(function (el) {
      if (el.querySelector("i.fa-spin")) {
        var c = getCache(id);
        el.textContent = c ? c : "—";
      } else {
        setCache(id, el.textContent);
      }
    });
  }

  function load() {
    // 先用缓存即时显示（仅当还是 spinner 时）
    IDS.forEach(function (id) {
      var c = getCache(id);
      if (!c) return;
      els(id).forEach(function (el) {
        if (el.querySelector("i.fa-spin")) el.textContent = c;
      });
    });

    var done = false;
    var timer = setTimeout(function () {
      if (done) return;
      IDS.forEach(showFallback);
    }, TIMEOUT);

    // ★ 2026-10-01：改走 HotStore 统一数据层。
    //   原实现每次都带 `cache: "no-store"` 直连 Worker，PJAX 每切一次页就重打一次；
    //   现在由 HotStore 做 10 分钟内存 / 30 分钟会话级缓存，同一次浏览只请求一次。
    //   HotStore 未加载时退回原来的直连行为，兜底逻辑（超时 / 显示缓存值 / "—"）完全不变。
    var source = window.HotStore
      ? window.HotStore.stats()
      : fetch(WORKER, { cache: "no-store" }).then(function (r) {
          if (!r.ok) throw new Error("HTTP " + r.status);
          return r.json();
        });

    source
      .then(function (data) {
        if (typeof data.pv !== "number" || typeof data.uv !== "number") {
          throw new Error("invalid payload");
        }
        done = true;
        clearTimeout(timer);
        var pv = data.pv.toLocaleString();
        var uv = data.uv.toLocaleString();
        fill("site-stat-pv", pv);
        fill("site-stat-uv", uv);
        setCache("site-stat-pv", pv);
        setCache("site-stat-uv", uv);
      })
      .catch(function () {
        // 拉取失败：交给上面的超时兜底处理
      });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", load);
  } else {
    load();
  }

  // 避免重复绑定
  if (!window.__siteStatsPjaxBound) {
    window.__siteStatsPjaxBound = true;
    document.addEventListener("pjax:complete", function () {
      setTimeout(load, 200);
    });
  }
})();

/* ==================== 侧边栏标签按阅读量排序 <themes/Aether/source/js/tag-rank.js> ==================== */

/**
 * 侧边栏「标签」卡片排序
 * ------------------------------------------------------------
 * 需求：仅展示 5 行（2 列 × 5 行 = 10 个），排序依据「近一个月阅读量」从多到少。
 *
 * 实现思路：
 *   1) 文章侧（asideTag.pug）服务端渲染全部标签，并把「标签 → 文章路径」映射
 *      注入到 window.__TAG_POST_MAP__；
 *   2) 这里向热门 Worker 拉取近 30 天各文章 views（Worker 只存 Umami Token，前端不接触密钥）；
 *   3) 把每个标签下所有文章的 views 求和，按分数从大到小在 DOM 层重排标签；
 *   4) CSS 用 a:nth-child(n+11) 隐藏第 11 个之后，于是可见的正好是前 10 名。
 *
 * 兜底：Worker 不可用 / 无数据 / 标签不足 10 个时，保留服务端默认顺序，不报错、不空白。
 */
(function () {
    var WORKER_URL = "https://hot.worker.quicer.top";
    var RANK_DAYS = 30; // 近 30 天
    var TOP_N = 10; // 2 列 × 5 行

    function toPath(url) {
        if (!url) return "";
        try {
            return new URL(url, location.origin).pathname;
        } catch (e) {
            return String(url).split("#")[0].split("?")[0];
        }
    }

    function reorder(cloud, links, views) {
        var map = window.__TAG_POST_MAP__ || {};
        var scored = links.map(function (a) {
            var name = a.getAttribute("data-tag") || "";
            var paths = map[name] || [];
            var total = 0;
            for (var i = 0; i < paths.length; i++) total += views[toPath(paths[i])] || 0;
            return { a: a, score: total };
        });
        // 分数相同时保持服务端原有顺序（稳定排序）
        scored.sort(function (x, y) {
            return y.score - x.score;
        });
        scored.forEach(function (item) {
            cloud.appendChild(item.a);
        });
        // 「更多」按钮始终留在末尾，避免被 appendChild 顶到标签前面影响 nth-child 计数
        var more = cloud.querySelector("#more-tags-btn");
        if (more) cloud.appendChild(more);
    }

    // 侧边栏标签卡基本都在首屏之下 → 等它接近视口再发请求（首屏 0 请求，滚动到才拉）
    function whenNear(el, cb) {
        if (typeof IntersectionObserver !== "function") {
            cb();
            return;
        }
        var io = new IntersectionObserver(function (entries) {
            for (var i = 0; i < entries.length; i++) {
                if (!entries[i].isIntersecting) continue;
                io.disconnect();
                cb();
                return;
            }
        }, { rootMargin: "300px" });
        io.observe(el);
    }

    function run() {
        var cloud = document.querySelector("#aside-content .card-tag-cloud");
        if (!cloud) return;

        var links = [].slice.call(cloud.querySelectorAll("a[data-tag]"));
        // 标签不足一屏时无需排序
        if (!window.__TAG_POST_MAP__ || links.length <= TOP_N) return;
        // 同一份 DOM 只排一次（PJAX 换页后 aside 被替换，dataset 自然重置）
        if (cloud.dataset.tagRanked === "1") return;
        cloud.dataset.tagRanked = "1";

        whenNear(cloud, function () {
            load(cloud, links);
        });
    }

    function load(cloud, links) {
        // ★ 2026-10-01 改造：
        //   ① 改走 HotStore.views()（Worker 的 fields=views 轻量分支）—— 这里只需要阅读量，
        //      原来走默认榜单接口 + limit=500，会让 Worker **每次并发抓几十个文章页解析标题**，
        //      纯属白干活，还容易撞 Cloudflare 的子请求上限；
        //   ② 请求时机从「页面加载即发」改为「标签卡接近视口才发」（上面 whenNear）；
        //   ③ 顺带享受 HotStore 的 10 分钟缓存，PJAX 切页不再重复请求。
        var direct = function () {
            return fetch(WORKER_URL + "?days=" + RANK_DAYS + "&limit=200&fields=views").then(function (r) {
                if (!r.ok) throw new Error("HTTP " + r.status);
                return r.json();
            });
        };
        var source = window.HotStore ? window.HotStore.views(RANK_DAYS) : direct();

        source
            .then(function (data) {
                // HotStore 返回 { path: views }；直连兜底返回 [{url, views}]
                var views = {};
                if (Array.isArray(data)) {
                    data.forEach(function (item) {
                        if (!item || !item.url) return;
                        var key = toPath(item.url);
                        views[key] = (views[key] || 0) + (Number(item.views) || 0);
                    });
                } else if (data && typeof data === "object") {
                    views = data;
                }
                if (!Object.keys(views).length) return;
                reorder(cloud, links, views);
            })
            .catch(function (err) {
                // 取不到阅读量：保留默认顺序（不做任何视觉改动）
                console.warn("[标签排序] 获取阅读量失败，保留默认顺序：", err);
            });
    }

    document.addEventListener("DOMContentLoaded", run);
    document.addEventListener("pjax:complete", run);
})();

/* ==================== 文章页浏览量 <source/js/umami-page-pv.js> ==================== */

/*
 * 文章页浏览量填充（Umami 版）
 * ------------------------------------------------------------
 * 数据源：用户自有的 Umami Worker（Cloudflare 域名）
 *   https://hot.worker.quicer.top/page-views?path=/posts/xxx.html
 *
 * 设计要点：
 *  1) 从当前文章的 #umami-page-pv 元素读取 data-path；
 *  2) 优先用 localStorage 缓存立即显示，避免每次从转圈开始；
 *  3) 异步拉取 Worker 真实数据，成功后写入并刷新缓存；
 *  4) 6 秒超时兜底：若 Worker 未部署 / 网络异常，仍显示缓存值或 "—"；
 *  5) 监听 pjax:complete，文章切换后自动重新填充。
 */
(function () {
  var WORKER = "https://hot.worker.quicer.top/page-views";
  var TIMEOUT = 6000;

  function cacheKey(path) { return "umami_pv_" + path; }
  function getCache(path) {
    try { return localStorage.getItem(cacheKey(path)); } catch (e) { return null; }
  }
  function setCache(path, v) {
    try { localStorage.setItem(cacheKey(path), v); } catch (e) {}
  }

  function formatNumber(n) {
    if (typeof n !== "number") return n;
    if (n >= 10000) return (n / 10000).toFixed(1) + "w";
    if (n >= 1000) return (n / 1000).toFixed(1) + "k";
    return n.toString();
  }

  function load() {
    var el = document.getElementById("umami-page-pv");
    if (!el) return;
    var path = el.getAttribute("data-path");
    if (!path) return;

    // 先用缓存即时显示（仅当还是 spinner 时）
    var c = getCache(path);
    if (c && el.querySelector("i.fa-spin")) el.textContent = c;

    var done = false;
    var timer = setTimeout(function () {
      if (done) return;
      if (el.querySelector("i.fa-spin")) el.textContent = c ? c : "—";
    }, TIMEOUT);

    // ★ 2026-10-01：接入 HotStore —— 同一篇文章 10 分钟内只请求一次；
    //   Worker 的 /page-views 每次都要拉全站 path 榜单再查找，比较重，
    //   「点开 → 返回 → 再点开」的来回切换不该重复打它。
    var source = window.HotStore
      ? window.HotStore.pageViews(path)
      : fetch(WORKER + "?path=" + encodeURIComponent(path), { cache: "no-store" })
          .then(function (r) {
            if (!r.ok) throw new Error("HTTP " + r.status);
            return r.json();
          });

    source
      .then(function (data) {
        if (typeof data.views !== "number") throw new Error("invalid payload");
        done = true;
        clearTimeout(timer);
        var text = formatNumber(data.views);
        el.textContent = text;
        setCache(path, text);
      })
      .catch(function () {
        // 拉取失败：交给超时兜底处理
      });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", load);
  } else {
    load();
  }

  if (!window.__umamiPagePvPjaxBound) {
    window.__umamiPagePvPjaxBound = true;
    document.addEventListener("pjax:complete", function () {
      setTimeout(load, 200);
    });
  }
})();

/* ==================== /hot/ 热门文章页 <source/js/home-hot.js> ==================== */

/*
 * 热门文章页 /hot/ 脚本
 * ------------------------------------------------------------
 * 排版复刻 /archives/：使用 .archive-page-item / .archive-page-number /
 * .archive-page-extend 等类名，仅 meta 文字由"日期"改为"浏览量"。
 * 数据源：用户自有的 Umami Worker（Cloudflare 域名）
 *   https://hot.worker.quicer.top?days=N&limit=20
 *   返回 [{ url, title, views, cover }]，已按浏览量降序。
 */
(function () {
  var shell = null;
  var list = null;
  var pagination = null;
  var paginationSection = null;
  var countEl = null;
  var cache = {};
  var state = { days: '30', page: 1, items: [] };

  function $(sel, ctx) { return (ctx || document).querySelector(sel); }
  function $$(sel, ctx) { return Array.from((ctx || document).querySelectorAll(sel)); }

  function formatNumber(n) {
    if (typeof n !== 'number') return n;
    if (n >= 10000) return (n / 10000).toFixed(1) + 'w';
    if (n >= 1000) return (n / 1000).toFixed(1) + 'k';
    return n.toString();
  }

  function escapeHtml(str) {
    return String(str).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function isHotPage() {
    return document.body.getAttribute('data-type') === 'hot';
  }

  function getShell() {
    if (!shell) shell = document.getElementById('hot-page');
    return shell;
  }

  function bindRefs() {
    var s = getShell();
    if (!s) return;
    list = s.querySelector('#hot-posts-list');
    pagination = s.querySelector('#hot-pagination .pagination');
    paginationSection = s.querySelector('.archive-page-section-pagination');
    countEl = s.querySelector('.hot-posts-count');
  }

  function renderItem(item, index) {
    var rank = index + 1;
    var hasCover = !!item.cover;
    var thumbClass = hasCover ? 'archive-page-thumb' : 'archive-page-thumb is-fallback';
    var thumbInner = hasCover
      ? '<img src="' + escapeHtml(item.cover) + '" alt="' + escapeHtml(item.title) + '" loading="lazy">'
      : '';
    var fallbackInner = hasCover ? '' : '<span class="archive-page-thumb-fallback">' + rank + '</span>';

    return '<a class="archive-page-item" href="' + escapeHtml(item.url) + '" title="' + escapeHtml(item.title) + '">'
      + '<div class="' + thumbClass + '">' + thumbInner + fallbackInner + '</div>'
      + '<div class="archive-page-item-main">'
      + '<div class="archive-page-item-title">' + escapeHtml(item.title) + '</div>'
      + '<div class="archive-page-item-meta">'
      + '<span class="archive-page-item-category"><i class="solitude fas fa-fire-flame-curved"></i> ' + formatNumber(item.views) + ' 次访问</span>'
      + '</div>'
      + '</div>'
      + '<div class="archive-page-item-arrow" aria-hidden="true"><i class="solitude fas fa-chevron-right"></i></div>'
      + '</a>';
  }

  function setLoading() {
    if (!list) return;
    list.innerHTML =
      '<div class="hot-page-state hot-page-skeleton" aria-busy="true" role="status">' +
      [1, 2, 3, 4, 5, 6].map(function () {
        return '<div class="archive-page-item hot-page-skeleton-row">' +
          '<div class="hot-page-skeleton-thumb"></div>' +
          '<div class="hot-page-skeleton-body">' +
          '<div class="hot-page-skeleton-line title"></div>' +
          '<div class="hot-page-skeleton-line meta"></div>' +
          '</div>' +
          '</div>';
      }).join('') +
      '</div>';
    if (paginationSection) paginationSection.hidden = true;
  }

  function setState(message) {
    if (!list) return;
    list.innerHTML = '<div class="archive-page-state">' + escapeHtml(message) + '</div>';
    if (paginationSection) paginationSection.hidden = true;
  }

  function renderList() {
    bindRefs();
    if (!list) return;
    var total = state.items.length;
    if (total === 0) {
      setState('暂无热门数据');
      renderPagination(0, 0);
      return;
    }

    var pageSize = Math.max(Number(getShell().dataset.pageSize) || 10, 1);
    var totalPages = Math.max(1, Math.ceil(total / pageSize));
    if (state.page > totalPages) state.page = totalPages;
    if (state.page < 1) state.page = 1;

    var start = (state.page - 1) * pageSize;
    var pageItems = state.items.slice(start, start + pageSize);

    list.innerHTML = pageItems.map(function (item, i) {
      return renderItem(item, start + i);
    }).join('');

    if (countEl) countEl.textContent = '共 ' + total + ' 篇';
    renderPagination(totalPages, state.page);
  }

  function renderPagination(totalPages, current) {
    bindRefs();
    if (!pagination) return;
    if (totalPages <= 1) {
      pagination.innerHTML = '';
      if (paginationSection) paginationSection.hidden = true;
      return;
    }
    if (paginationSection) paginationSection.hidden = false;

    var html = '';

    // 上页
    html += '<button class="archive-page-extend prev" type="button" data-page="' + (current - 1) + '" aria-label="上页"' + (current === 1 ? ' disabled' : '') + '>';
    html += '<i class="solitude fas fa-chevron-left"></i><span>上页</span></button>';

    // 页码
    getPageRange(totalPages, current).forEach(function (p) {
      if (p === 'space') {
        html += '<span class="archive-page-space">...</span>';
        return;
      }
      var isCurrent = p === current;
      html += '<button class="archive-page-number' + (isCurrent ? ' is-current' : '') + '" type="button" data-page="' + p + '"' + (isCurrent ? ' aria-current="page"' : '') + ' aria-label="第 ' + p + ' 页">' + p + '</button>';
    });

    // 下页
    html += '<button class="archive-page-extend next" type="button" data-page="' + (current + 1) + '" aria-label="下页"' + (current === totalPages ? ' disabled' : '') + '>';
    html += '<span>下页</span><i class="solitude fas fa-chevron-right"></i></button>';

    pagination.innerHTML = html;
  }

  function getPageRange(totalPages, current) {
    if (totalPages <= 7) return Array.from({ length: totalPages }, function (_, i) { return i + 1; });
    if (current <= 4) return [1, 2, 3, 4, 5, 'space', totalPages];
    if (current >= totalPages - 3) return [1, 'space', totalPages - 4, totalPages - 3, totalPages - 2, totalPages - 1, totalPages];
    return [1, 'space', current - 1, current, current + 1, 'space', totalPages];
  }

  function updateActiveTab() {
    var s = getShell();
    if (!s) return;
    s.querySelectorAll('.archive-year-button').forEach(function (btn) {
      var active = btn.dataset.days === state.days;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
  }

  function loadHot(days, force) {
    var key = 'd' + days;
    if (!force && cache[key]) {
      state.items = cache[key];
      state.page = 1;
      updateActiveTab();
      renderList();
      return;
    }
    bindRefs();
    setLoading();
    var worker = (getShell().dataset.worker || 'https://hot.worker.quicer.top');
    var limit = Math.max(Number(getShell().dataset.limit) || 20, 1);
    // ★ 2026-10-01：接入 HotStore —— 多窗口合并 + 10 分钟缓存 + 并发去重。
    //   本脚本带 pjax 属性，PJAX 切页后会**重新执行**（闭包里的 cache 随之丢失），
    //   只有走 HotStore 才能真正跨页面复用同一份榜单。
    var source = (window.HotStore && worker.indexOf('hot.worker.quicer.top') !== -1)
      ? window.HotStore.rank(days, limit)
      : fetch(worker + '?days=' + days + '&limit=' + limit, { cache: 'no-store' })
          .then(function (r) {
            if (!r.ok) throw new Error('HTTP ' + r.status);
            return r.json();
          });

    source
      .then(function (data) {
        cache[key] = data || [];
        state.items = cache[key];
        state.page = 1;
        updateActiveTab();
        renderList();
      })
      .catch(function (err) {
        console.warn('[home-hot] 加载失败:', err);
        setState('热门数据加载失败，请稍后再试');
        renderPagination(0, 0);
      });
  }

  function bindEvents() {
    var s = getShell();
    if (!s) return;

    s.addEventListener('click', function (e) {
      var tab = e.target.closest('.archive-year-button');
      if (tab) {
        state.days = tab.dataset.days;
        loadHot(state.days, true);
        return;
      }

      var pageBtn = e.target.closest('[data-page]');
      if (!pageBtn || pageBtn.disabled) return;
      var page = Number(pageBtn.dataset.page);
      if (isNaN(page) || page === state.page) return;
      state.page = page;
      renderList();
      if (s.scrollIntoView) s.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  }

  function markHotSelected() {
    if (!isHotPage()) return;
    var trigger = document.getElementById('category-bar-hot');
    if (!trigger) return;
    $$('.category-bar-item').forEach(function (item) { item.classList.remove('select'); });
    trigger.classList.add('select');
  }

  function init() {
    if (!isHotPage()) return;
    shell = document.getElementById('hot-page');
    if (!shell) return;
    bindRefs();
    bindEvents();

    var activeTab = shell.querySelector('.archive-year-button.is-active');
    state.days = activeTab ? activeTab.dataset.days : '30';
    state.page = 1;
    loadHot(state.days);
    markHotSelected();
    setTimeout(markHotSelected, 400);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  if (!window.__homeHotPjaxBound) {
    window.__homeHotPjaxBound = true;
    document.addEventListener('pjax:complete', function () {
      shell = null;
      list = null;
      pagination = null;
      paginationSection = null;
      countEl = null;
      setTimeout(init, 200);
    });
  }
})();
