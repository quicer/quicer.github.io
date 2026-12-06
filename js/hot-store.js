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
