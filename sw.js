(() => {const CACHE_NAME = 'BlogCache';
const BASE_URL = 'https://blog.quicer.top/';
const VERSION_PATH = 'https://id.v3/';
const ESCAPE = 15;
const INVALID_KEY = 'X-Swpp-Invalid';
const STORAGE_TIMESTAMP = 'X-Swpp-Time';
const UPDATE_JSON_URL = 'swpp/update.json';
const UPDATE_CD = 600000;
const isFetchSuccessful = (response) => [200, 301, 302, 307, 308].includes(response.status);
const matchCacheRule = (url) => {
        let { host, pathname } = url;
        // 处理省略 index.html 的情况
        if (pathname.endsWith('/')) pathname += 'index.html';

        // ★★★ 跨域 SDK 例外：`id.quicer.top/quiid.js` 必须**不进 SW 缓存**（2026-10-01 修）
        //
        //   sw.js 的 fetchFile 对命中缓存规则的所有请求都**强制 `mode:'cors'`**，
        //   而 QuiID Worker 的静态资源是 asset-first 返回的（不走 Worker 出口的
        //   withCors 包装），**不带 `Access-Control-Allow-Origin`**。
        //   ⇒ SW 重拉时被判 CORS 失败，返回 **HTTP 599** ⇒ `<script>` onerror。
        //
        //   实测（真实 Edge + 已装 SW 的 profile，页面上直接跑）：
        //     · 手动 `<script src="https://id.quicer.top/quiid.js">` → **ERROR**
        //     · `fetch(..., {mode:'cors'})` → `{ ok:false, status:599, acao:null }`
        //   后果：`window.QuiID` 永远拿不到 ⇒ 点「连接 QuiID」只能走
        //   `startLogin()` 的 catch 兜底跳转，SDK 的 PKCE/换令牌/回跳全套逻辑全部用不上。
        //
        //   返回 false = 交回浏览器按**经典脚本**（no-cors）加载 —— 经典脚本不受
        //   CORS 约束，可直接加载成功。对照：`umami.quicer.top/script.js` 带
        //   `Access-Control-Allow-Origin: *`，所以它不需要例外。
        //   （更彻底的修法是在 QuiID 侧给静态资源补 ACAO + `run_worker_first = true`，
        //     那样还能顺带享受 SW 缓存；本次先用博客侧例外把功能救回来。）
        if (host === 'id.quicer.top') return false;

        // ★★★ 跨域资源例外：`ai.zhheo.com`（洪墨AI / PostChat）同理（2026-10-02 修）
        //
        //   两批资源都在这个域上：
        //     · `static/public/postChatUser_summary.min.{js,css}` —— 首屏静态引入（摘要）
        //     · `static/public/mode/postChatMagic/postChatMagic.min.{js,css}` —— **点击悬浮球后
        //        才动态加载**（对话面板），加载完才 `window.postChatMagic.show()`
        //   它是**纯 nginx 静态资源、不带 `Access-Control-Allow-Origin`**
        //   （`curl -I` 实测只有 `Server: nginx` / `Content-Type`）
        //   ⇒ 命中文件末尾那条「站外 js/css 缓存 2 天」的兜底规则 ⇒ SW 强制 `mode:'cors'`
        //      重拉 ⇒ CORS 失败 ⇒ **599**。
        //
        //   ⚠️ 首次访问**看不出来**（SW 还没接管，直连成功、摘要正常）；
        //      **回头客**（SW 已激活）才会中招，而且是两处一起坏：
        //        · 摘要脚本 599 ⇒ 摘要整块消失
        //        · magic 资源 599 ⇒ 点悬浮球毫无反应，`window.postChatMagic` 永远 undefined
        //      实测对照：同 URL 用 `curl` → `200`（curl 不校验 CORS），
        //      页面里 `fetch(...)` → `{status:599}` —— 正是心法①「curl 全 200 不证明浏览器成功」。
        //
        //   返回 false = 交回浏览器按经典 `<script>`（no-cors）加载，不受 CORS 约束。
        if (host === 'ai.zhheo.com') return false;

        // 站内资源
        if (host.endsWith('blog.quicer.top')) {
          if (pathname.endsWith('.html')) return false; // 不缓存 HTML
          // ★★★ 本站自身 CSS 一律**不进 SW 缓存**（2026-10-01 修，重要）
          //
          //   机制：sw.js 里算 cacheKey 时会先把 URL **截断到第一个 `?`**
          //   （`cleanUrl` 循环遇到 '?' / '#' 就 substring），也就是 `?v=` 被彻底丢弃。
          //   而 `/css/index.css`、`/hot/hot.css`、`/custom/css/custom.css` 这些路径
          //   是**固定**的 ⇒ 每次部署 bump 的 `?v=` 对 SW 完全无效，
          //   只能依赖 tracker 的「后缀失效」兜底；那条链路一旦没跑到（更新检查被
          //   10 分钟节流吞掉 / update.json 拉取失败），用户就会长时间停在旧样式。
          //   ⚠️ 这不是理论问题：本次「赞赏作者弹窗颜色仍然不统一」就是这个 ——
          //      线上 CSS 早已是新的（427680 B，含玻璃重做），但用户浏览器里是旧的。
          //
          //   返回 false = SW 不接管这个请求，交回浏览器自己的 HTTP 缓存。
          //   因为 HTML 本身不缓存、每次都是新文档，文档里的 `?v=` 一变就是**新 URL**
          //   ⇒ 必定拿新文件。代价只是多一次 304 条件请求；
          //   而「离线可用的样式」本来就不存在（HTML 也不进缓存）。
          //   ⚠️ 只排除**自有** CSS：`/pluginsSrc/**`（CDN 镜像库）与
          //      `/waline/**` 保持原样，它们的 `?v=` 是库版本、几乎不变，
          //      缓存它们才划算。跨域的 `comment.worker.quicer.top/v/NN/comment.css`
          //      走的是**路径**版本戳，不受影响，继续缓存。
          if (
          pathname.endsWith('.css') &&
          !pathname.startsWith('/pluginsSrc/') &&
          !pathname.startsWith('/waline/'))

          return false;
          // ★★★ 本站自身 JS 同理（2026-10-01 补，与 CSS 完全同一个机制）
          //
          //  `/js/main.js`、`/js/right_menu.js`、`/js/quiid-sso.js` … 路径都是**固定**的，
          //  而 sw.js 算 cacheKey 时会把 `?v=` 整段丢掉 ⇒ **bump 版本号对 SW 完全无效**，
          //  只能靠 tracker 的「后缀失效」兜底（10 分钟节流 + update.json 拉取成功，缺一不可）。
          //  实测过这个坑：`right_menu.js` 是动态 `import('./right_menu.js?v=<assetVer>')`
          //  加载的，改完代码后浏览器仍可能吃到 2 天前的旧模块 ——
          //  表现就是「代码改了、线上行为还是旧的」。
          //
          //  ⇒ 自有 JS 也交回浏览器 HTTP 缓存。HTML 从不进缓存、每次都是新文档，
          //    文档里的 `?v=` 一变就是**新 URL** ⇒ 必定拿新文件（代价仅一次 304）。
          //  ⚠️ 白名单保持不变：
          //    · `/pluginsSrc/**`（CDN 镜像的第三方库）与 `/waline/**` —— `?v=` 是库版本、
          //      几乎不变，缓存它们才划算；
          //    · `/js/third_party/**` —— 主题内置的 4 个第三方小库（waterfall / universe /
          //      barrage / envelope），没有版本戳，缓存它们能省请求；
          //    · `/sw-dom.js`、`/swpp/**` —— 由 swpp 自己管理，不要动。
          if (
          pathname.endsWith('.js') &&
          pathname.startsWith('/js/') &&
          !pathname.startsWith('/js/third_party/'))

          return false;
          if (pathname.endsWith('.json')) return 3600000; // 1 小时
          if (
          pathname.endsWith('.webp') ||
          pathname.endsWith('.jpg') ||
          pathname.endsWith('.png') ||
          pathname.endsWith('.avif') ||
          pathname.endsWith('.svg') ||
          pathname.endsWith('.gif'))

          return 43200000; // 12 小时
        }
        // 站内及站外静态资源（js/css/字体）缓存 2 天
        if (/\.(js|css|woff2|woff|ttf|cur)$/.test(url.pathname)) return 172800000; // 2 天
        return false;
      };
const normalizeUrl = (url) => {
                if (url.endsWith('/index.html'))
                    return url.substring(0, url.length - 10);
                if (url.endsWith('.html'))
                    return url.substring(0, url.length - 5);
                else
                    return url;
            };
const matchUpdateRule = (exp) => {
                /**
                 * 遍历所有value
                 * @param action 接受value并返回bool的函数
                 * @return 如果 value 只有一个则返回 `action(value)`，否则返回所有运算的或运算（带短路）
                 */
                const forEachValues = (action) => {
                    const value = exp.value;
                    if (Array.isArray(value)) {
                        for (let it of value) {
                            if (action(it))
                                return true;
                        }
                        return false;
                    }
                    else
                        return action(value);
                };
                switch (exp.flag) {
                    case 'html':
                        return url => /\/$|\.html$/.test(url);
                    case 'suf':
                        return url => forEachValues(value => url.endsWith(value));
                    case 'pre':
                        return url => forEachValues(value => url.startsWith(value));
                    case 'str':
                        return url => forEachValues(value => url.includes(value));
                    case 'reg':
                        return url => forEachValues(value => new RegExp(value, 'i').test(url));
                    default:
                        throw exp;
                }
            };
const matchFromCaches = (request) => caches.match(request, { cacheName: CACHE_NAME });
const writeResponseToCache = async (request, response, date) => {
                if (date) {
                    const headers = new Headers(response.headers);
                    headers.set(STORAGE_TIMESTAMP, new Date().toISOString());
                    response = new Response(response.body, {
                        status: response.status,
                        headers
                    });
                }
                const cache = await caches.open(CACHE_NAME);
                await cache.put(request, response);
            };
const markCacheInvalid = (request) => matchFromCaches(request).then(response => {
                if (!response)
                    return;
                const headers = new Headers(response.headers);
                headers.set(INVALID_KEY, '1');
                return writeResponseToCache(request, new Response(response.body, { status: response.status, headers }));
            });
const isValidCache = (response, rule) => {
                const headers = response.headers;
                if (headers.has(INVALID_KEY))
                    return false;
                // 只有本站资源允许永久缓存
                if (rule < 0) {
                    const url = response.url;
                    const baseLength = BASE_URL.length;
                    if (url.startsWith(BASE_URL) && (url.length === baseLength || url[baseLength] === '/')) {
                        return true;
                    }
                    // 将rule设置为一天（24小时）
                    rule = 24 * 60 * 60 * 1000;
                }
                const storage = headers.get(STORAGE_TIMESTAMP);
                if (!storage)
                    return true;
                const storageDate = new Date(storage).getTime();
                const nowTimestamp = Date.now();
                // @ts-ignore
                return nowTimestamp - storageDate < rule;
            };
const readVersion = () => matchFromCaches(VERSION_PATH)
                .then(response => response?.json?.());
const writeVersion = (version) => {
                version.tp = Date.now();
                return writeResponseToCache(VERSION_PATH, new Response(JSON.stringify(version)));
            };
const postMessage = async (type, data, ...goals) => {
                if (!goals.length) {
                    // @ts-ignore
                    goals = await clients.matchAll();
                }
                const body = { type, data };
                for (let client of goals) {
                    client.postMessage(body);
                }
            };
const transferError2Response = (err) => new Response(JSON.stringify({
                type: err.name,
                message: err.message,
                stack: err.stack,
                addition: err
            }), {
                status: 599,
                headers: {
                    'Content-Type': 'application/json'
                }
            });
const fetchWrapper = (request, banCache, cors, optional) => {
                const init = {
                    referrerPolicy: request.referrerPolicy ?? '',
                    ...optional
                };
                init.cache = banCache ? 'no-store' : 'default';
                if (cors) {
                    init.mode = 'cors';
                    init.credentials = 'same-origin';
                }
                return fetch(request, init);
            };
const isCors = () => false;
const getFastestRequests = null;
const getStandbyRequests = null;
const fetchFastest = async (list, optional) => {
                const fallbackFetch = (request, controller) => {
                    return fetchWrapper(request, true, true, {
                        ...optional,
                        signal: controller?.signal
                    });
                };
                const controllers = Array.from({ length: list.length }, () => new AbortController());
                try {
                    const { i: index, r: response } = await Promise.any(list.map((it, index) => fallbackFetch(it, controllers[index])
                        .then(response => isFetchSuccessful(response) ? { i: index, r: response } : Promise.reject(response))));
                    for (let k = 0; k < list.length; k++) {
                        if (k != index)
                            controllers[k].abort();
                    }
                    return response;
                }
                catch (err) {
                    const value = err.errors[0];
                    return value.body ? value : transferError2Response(err);
                }
            };
const fetchStandby = async (request, standbyRequests, optional) => {
                const fallbackFetch = (request, controller) => {
                    return fetchWrapper(request, true, true, {
                        ...optional,
                        signal: controller?.signal
                    });
                };
                // 需要用到的一些字段，未初始化的后面会进行初始化
                let id, standbyResolve, standbyReject;
                // 尝试封装 response
                const resolveResponse = (index, response) => isFetchSuccessful(response) ? { i: index, r: response } : Promise.reject(response);
                const { t: time, r: src, l: listGetter } = standbyRequests;
                const controllers = new Array(listGetter.length + 1);
                // 尝试同时拉取 standbyRequests 中的所有 Request
                const task = () => Promise.any(listGetter().map((it, index) => fallbackFetch(it, controllers[index + 1] = new AbortController())
                    .then(response => resolveResponse(index + 1, response)))).then(obj => standbyResolve(obj))
                    .catch(() => standbyReject());
                // 尝试拉取初始 request
                const firstFetch = fallbackFetch(src || request, controllers[0] = new AbortController())
                    .then(response => resolveResponse(0, response))
                    .catch(err => {
                    // 如果失败则跳过等待
                    clearTimeout(id);
                    // noinspection JSIgnoredPromiseFromCall
                    task();
                    return Promise.reject(err); // 保留当前错误
                });
                // 延时拉取其它 request
                const standby = new Promise((resolve1, reject1) => {
                    standbyResolve = resolve1;
                    standbyReject = reject1;
                    id = setTimeout(task, time);
                });
                try {
                    const { i: index, r: response } = await Promise.any([firstFetch, standby]);
                    // 中断未完成的请求
                    for (let k = 0; controllers[k]; k++) {
                        if (k != index)
                            controllers[k].abort();
                    }
                    return response;
                }
                catch (err) {
                    const value = err.errors[0];
                    return value.body ? value : transferError2Response(err);
                }
            };
const fetchFile = (request, optional) => {
                        // @ts-ignore
                        if (!request.url)
                            request = new Request(request);
                        return fetchWrapper(request, true, true, optional).catch(transferError2Response);
                    };
const isBlockRequest = () => false;
const modifyRequest = () => null;
const handleEscape = async () => {
                const oldVersion = await readVersion();
                if (ESCAPE && oldVersion && oldVersion.escape !== ESCAPE) {
                    await caches.delete(CACHE_NAME);
                    await postMessage('escape', null);
                }
            };
const handleUpdate = async (oldVersion, force) => {
                if (!force && oldVersion && Date.now() - oldVersion.tp < UPDATE_CD)
                    return;
                const json = await (await fetch(UPDATE_JSON_URL, {
                    // @ts-ignore
                    priority: 'high'
                })).json();
                const { global, info } = json;
                const newVersion = { global, local: info[0].version, escape: ESCAPE };
                // 新访客或触发了逃生门
                if (!oldVersion || (ESCAPE && ESCAPE !== oldVersion.escape)) {
                    await writeVersion(newVersion);
                    return oldVersion ? 1 : -1;
                }
                // 已是最新版本时跳过剩余步骤
                if (oldVersion.global === global && oldVersion.local === newVersion.local) {
                    await writeVersion(oldVersion);
                    return;
                }
                // 按版本顺序更新缓存，直到找到当前版本
                const expressionList = [];
                for (let infoElement of info) {
                    if (infoElement.version === oldVersion.local) {
                        const urlList = [];
                        const cache = await caches.open(CACHE_NAME);
                        const keys = await cache.keys();
                        for (let request of keys) {
                            const url = request.url;
                            if (url !== VERSION_PATH && expressionList.find(it => it(url))) {
                                await markCacheInvalid(request);
                                urlList.push(url);
                            }
                        }
                        await writeVersion(newVersion);
                        return urlList;
                    }
                    const changeList = infoElement.change;
                    if (changeList) {
                        for (let change of changeList) {
                            expressionList.push(matchUpdateRule(change));
                        }
                    }
                }
                // 运行到这里说明版本号丢失
                await caches.delete(CACHE_NAME);
                await writeVersion(newVersion);
                return 2;
            };
const handleFetchEvent = (event) => {
                // @ts-ignore
                let request = event.request;
                if (request.method !== 'GET' || !request.url.startsWith('http'))
                    return;
                if (isBlockRequest(request)) {
                    // @ts-ignore
                    return event.respondWith(new Response(null, { status: 204 }));
                }
                const newRequest = modifyRequest(request);
                if (newRequest)
                    request = newRequest;
                let cleanUrl = request.url;
                for (let i = 0; i < cleanUrl.length; i++) {
                    const item = cleanUrl[i];
                    if (item === '?' || item === '#') {
                        cleanUrl = cleanUrl.substring(0, i);
                    }
                }
                const cacheKey = new URL(normalizeUrl(cleanUrl));
                const cacheRule = matchCacheRule(cacheKey);
                if (cacheRule) {
                    // @ts-ignore
                    event.respondWith(matchFromCaches(cacheKey).then(cacheResponse => {
                        if (cacheResponse && isValidCache(cacheResponse, cacheRule))
                            return cacheResponse;
                        const responsePromise = fetchFile(request)
                            .then(response => {
                            if (isFetchSuccessful(response)) {
                                // noinspection JSIgnoredPromiseFromCall
                                writeResponseToCache(cacheKey, response.clone());
                                return response;
                            }
                            return cacheResponse ?? response;
                        });
                        return cacheResponse ? responsePromise.catch(() => cacheResponse) : responsePromise;
                    }));
                }
                else if (newRequest) {
                    // @ts-ignore
                    event.respondWith(fetchWrapper(request, false, isCors(request)));
                }
            };
self.addEventListener('install', (_event) => {
                // @ts-ignore
                skipWaiting();
                if (ESCAPE) {
                    // noinspection JSIgnoredPromiseFromCall
                    handleEscape();
                }
            });
self.addEventListener('activate', (event) => event.waitUntil(clients.claim()));
self.addEventListener('fetch', (event) => handleFetchEvent(event));
self.addEventListener('periodicSync', (event) => {
                // @ts-ignore
                if (event.tag === 'update') {
                    // @ts-ignore
                    event.waitUntil(handleUpdate(null, true));
                }
            });
self.addEventListener('message', async (event) => {
                // @ts-ignore
                const data = event.data;
                switch (data.type) {
                    case 'update':
                        const oldVersion = await readVersion();
                        const updateResult = await handleUpdate(oldVersion);
                        if (!updateResult)
                            return;
                        switch (updateResult) {
                            case -1:
                                return postMessage('new', null);
                            case 1:
                                return postMessage('revise', null);
                            case 2:
                                return postMessage('update', null);
                            default:
                                if (Array.isArray(updateResult)) {
                                    return postMessage('update', updateResult);
                                }
                        }
                }
            })})()