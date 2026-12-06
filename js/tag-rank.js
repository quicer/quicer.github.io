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
