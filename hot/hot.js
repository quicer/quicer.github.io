document.addEventListener("DOMContentLoaded", initializeHot);
document.addEventListener("pjax:complete", initializeHot);

// ============================================================
//  今日热门（后端代理版）
//  前端只调用 Cloudflare Worker 地址，Umami Token 存在 Worker 的环境变量里，
//  不会出现在任何前端代码中，也不受 CORS 限制。
//  把下面的 WORKER_URL 改成你部署 Worker 后拿到的地址。
// ============================================================
const WORKER_URL = "https://hot.worker.quicer.top";
const RANK_DAYS = 1;   // 统计范围：1 = 今日热门，7 = 近 7 天，30 = 近 30 天
const TOP_N = 5;       // 最多展示几条

function initializeHot() {
    const container = document.getElementById("card-hotpost");
    if (!container) return;

    // 在标题栏右侧插入「更多」按钮（链接到热门文章页）
    //
    // 注意：站内跳转必须走主题的 data-solitude-action 委托
    //   （navigateTo → Solitude.navigate → Solitude.pjax.loadUrl）。
    // 原因：本站 pjax 用的是 pjax@0.2.8 —— 它是「初始化/切换时逐个链接 addEventListener」
    // 的老实现（Pjax.prototype.getElements → querySelectorAll(elements)），
    // 运行时由 JS 动态插入的 <a> 不在绑定范围内，点击会退化成浏览器原生导航：
    // 整页重新加载 + 音乐胶囊播放状态被重置。
    // 主题的 actions 委托是 document 级 click 监听，动态元素天然生效。
    const card = container.closest(".card-hotpost");
    const headline = card?.querySelector(".item-headline");
    if (headline && !headline.querySelector(".hot-more")) {
        const more = document.createElement("a");
        more.className = "hot-more";
        more.href = "/hot/";
        more.innerHTML = '更多<svg class="hot-more-arrow" viewBox="0 0 24 24" width="12" height="12" aria-hidden="true"><path d="M7 17L17 7M17 7H9M17 7v8" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
        more.title = "查看更多文章";
        more.setAttribute("data-solitude-action", "navigateTo");
        more.setAttribute("data-solitude-url", "/hot/");
        more.setAttribute("data-solitude-prevent", "true");
        headline.appendChild(more);
    }

    // 避免重复初始化：如果已经在加载或已渲染，不再发请求
    if (container.dataset.hotLoading === "true" || container.dataset.hotLoaded === "true") return;
    container.dataset.hotLoading = "true";
    setLoading(container);

    // ★ 2026-10-01：改走 HotStore 统一数据层 —— 同一份「今日热门」在本次会话内
    //   只请求一次（内存 10 分钟 / sessionStorage 30 分钟），PJAX 切页不再重复打 Worker。
    //   HotStore 未加载时（极端情况）退回直连，行为与旧版一致。
    const source = window.HotStore
        ? window.HotStore.rank(RANK_DAYS, TOP_N)
        : fetch(`${WORKER_URL}?days=${RANK_DAYS}&limit=${TOP_N}`).then((r) => {
              if (!r.ok) throw new Error("HTTP " + r.status);
              return r.json();
          });

    source
        .then((data) => renderHot(container, data))
        .catch((err) => {
            // Worker 获取失败（未部署 / 网络问题）时，回退到本地静态列表
            console.warn("[今日热门] 代理获取失败，回退到本地 data.json：", err);
            fetch("/hot/data.json")
                .then((r) => r.json())
                .then((d) => renderHot(container, d))
                .catch(() => {
                    container.innerHTML = '<div class="hot-post-empty">暂无热门数据</div>';
                });
        });
}

function setLoading(container) {
    container.innerHTML =
        '<div class="hot-loading" aria-busy="true" role="status">' +
        [1, 2, 3, 4, 5].map(function () {
            return '<div class="hot-loading-row">' +
                '<div class="hot-loading-rank"></div>' +
                '<div class="hot-loading-body">' +
                '<div class="hot-loading-line title"></div>' +
                '<div class="hot-loading-line meta"></div>' +
                '</div>' +
                '</div>';
        }).join('') +
        '</div>';
}

function renderHot(container, data) {
    container.dataset.hotLoading = "false";
    container.dataset.hotLoaded = "true";
    container.innerHTML = "";
    if (!Array.isArray(data) || data.length === 0) {
        container.innerHTML = '<div class="hot-post-empty">暂无热门数据</div>';
        return;
    }
    // 防御：即使 Worker 返回多于 TOP_N 条（旧缓存/缺 limit 参数），前端也最多渲染 TOP_N 条
    data.slice(0, TOP_N).forEach((item, i) => {
        const rank = i + 1;
        const title = normalizeTitle(item);
        const a = document.createElement("a");
        a.className = "hot-post-link";
        a.href = item.url;
        // 同源文章链接同样改走 PJAX（原因见上方「更多」按钮处的注释）
        const sameOriginPath = toSameOriginPath(item.url);
        if (sameOriginPath) {
            a.setAttribute("data-solitude-action", "navigateTo");
            a.setAttribute("data-solitude-url", sameOriginPath);
            a.setAttribute("data-solitude-prevent", "true");
        }
        a.innerHTML = `<span class="post-rank rank-${rank === 1 ? "1" : "2"}">${rank}</span><div class="post-title-container"><span class="post-title">${title}</span></div>`;
        container.appendChild(a);
    });
}

// 把同源 URL 转成站内路径（交给 pjax.loadUrl）；跨域或非法 URL 返回 null（保持原生跳转）
function toSameOriginPath(url) {
    if (!url) return null;
    try {
        const u = new URL(url, window.location.origin);
        if (u.origin !== window.location.origin) return null;
        return u.pathname + u.search + u.hash;
    } catch (e) {
        return null;
    }
}

function normalizeTitle(item) {
    // Worker 正常返回标题时直接用
    if (item.title && item.title.trim() && item.title.trim() !== item.url) {
        return item.title.trim();
    }
    // Worker 标题缺失/回退成 URL 时，尝试从当前页面已有链接匹配真实标题
    if (item.url) {
        const link = document.querySelector(`a[href="${item.url}"], a[href$="${item.url}"], a[href*="${item.url}"]`);
        if (link) {
            const text = (link.textContent || link.title || "").trim();
            if (text && text !== item.url) return text;
        }
    }
    // 最后兜底：把 /posts/xxx.html 截成 xxx 作为简短占位
    if (item.url) {
        const match = item.url.match(/\/([^/]+)\.html?$/);
        if (match && match[1]) return match[1];
    }
    return item.url || "热门文章";
}
