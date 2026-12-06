/**
 * QuiID 统一身份中心 · 博客端接入
 * ---------------------------------------------------------------------------
 * 让访客用同一个 QuiID 账号在博客登录（与狼人杀 / 五子棋 / 敲木鱼共用身份）。
 *
 * 【架构】前端 id.quicer.top 与后端 id.worker.quicer.top 是**跨域**关系，
 *   HttpOnly Cookie 带不过去，所以登录态一律走 **localStorage + Bearer 令牌**。
 *   授权确认页是「整页跳转」（带不了请求头），靠一次性 grant ticket 认身份
 *   —— 这部分完全由 SDK（quiid.js）内部处理，本文件不用管。
 *
 * 【本文件负责】
 *   ① 懒加载 SDK（只在需要时拉，不拖慢首屏）
 *   ② 导航栏右上角用户入口：未登录 = fas fa-user 图标 + 点击跳登录；
 *      已登录 = 显示头像 + 下拉菜单（控制台 / 退出）
 *   ③ 评论区登录按钮：点击登录、登录后回填昵称/邮箱/头像
 *   ④ 与 PJAX 生命周期对接（切页后重新挂载，不能叠监听）
 *
 * 【约定】
 *   · 所有事件用本文件内置的 lifecycle 注册（见下方 Lifecycle 实现），PJAX 切页自动清理
 *   · 配置从 head 注入的 window.SOLITUDE_QUIID 读取，不在 JS 里硬编码域名
 *   · 令牌读写只通过 SDK，本文件不直接碰 localStorage
 *
 * ★★ 为什么这里要自己实现 lifecycle（2026-09-25 修，最重要的一处）：
 *   主题的 `core/lifecycle.js` 是 **ES module**（`export const lifecycle = ...`），
 *   只能通过 `import { lifecycle } from "./core/lifecycle.js"` 拿到 —— `main.js` 正是这么做的。
 *   但本文件是**普通 `<script defer pjax>`**（见 inject/body.pug），没有模块系统，
 *   直接写 `lifecycle.listen(...)` 会抛 **`ReferenceError: lifecycle is not defined`**。
 *   后果：`bindNavMenu()` 在第一行 `lifecycle.listen(...)` 就崩了，
 *   **点击事件从未绑上** → 表现就是「点用户图标毫无反应」，而且控制台只有一个
 *   `Unhandled Rejection: lifecycle is not defined`，很容易被忽略。
 *   → 修法：在本文件内实现一个等价的轻量 Lifecycle（API 与主题版一致：listen / add / signal / dispose），
 *     既不需要改模块系统，也保留了 PJAX 切页自动清理事件的能力。
 */
(() => {
  "use strict";

  // ---------------------------------------------------------------------------
  // ★★★ OAuth 回跳兜底（2026-10-01 用户反馈：在 /222/ 点「连接 QuiID」后落回主页）
  // ---------------------------------------------------------------------------
  // 症状：在**非首页**（文章页 / 页面 / 带路径的任何 URL）点「连接 QuiID」，
  //       授权完成后却回到 blog.quicer.top/ 而不是原页面。
  //
  // 链路本身是通的：`resolveRedirectUri()` 返回 `origin + pathname`，
  //   QuiID 侧的 login.html / oauth/authorize / consent.html 三处都会**原样透传**
  //   `redirect_uri`（已逐处核对源码，并用 curl 验证过 authorize 的 302 Location）。
  // 但只要中间任何一环把路径丢掉（浏览器装了改写 URL 的扩展、走了旧缓存的 SDK、
  //   中转页被替换…），用户就再也回不来，而且**没有任何提示**。
  //
  // ⇒ 这里加一道**完全不依赖 URL 参数**的兜底：
  //   ① 发起登录之前，把当前「pathname + hash」存进 sessionStorage；
  //   ② 带着 `?code=` / `?state=` 回来的那一次，把存的值和当前路径对一次，
  //      不一致就 `location.replace()` 回去。
  //   sessionStorage 而非 localStorage：只在本标签页生命周期内有效，关掉即清，
  //   不会出现「上周存的路径今天突然把人带走」。
  //
  // ⚠️⚠️ 必须放在**模块最前面**执行：这段代码要早于任何渲染。
  //   否则用户会先看到主页的布局闪一下再跳走 —— 比不回跳还难受。
  const RETURN_KEY = "quiid:return-to";

  /** 记下「现在这个页面」，登录回来时用它兜底 */
  const saveReturnTo = () => {
    try {
      sessionStorage.setItem(RETURN_KEY, window.location.pathname + (window.location.hash || ""));
    } catch (e) { /* 隐私模式 / 配额满：静默降级成「没有兜底」 */ }
  };

  /** 只读：算出「应当跳回的站内路径」。没有 / 已经在原页 → 返回空串。
   *  单独拆成纯函数是为了能被探针直接断言（见 window.QuiIDNav）。 */
  const pendingReturnTo = () => {
    let saved = "";
    try { saved = sessionStorage.getItem(RETURN_KEY) || ""; } catch (e) { return ""; }
    // 只认站内绝对路径，防止被塞进 `//evil.com` 这类协议相对外链
    if (!saved || saved.charAt(0) !== "/" || saved.indexOf("//") === 0) return "";
    const now = window.location.pathname + (window.location.hash || "");
    return saved === now ? "" : saved;
  };

  const clearReturnTo = () => {
    try { sessionStorage.removeItem(RETURN_KEY); } catch (e) { /* noop */ }
  };

  // 调试 / 探针句柄（与 window.QuiGlass 同风格；不参与业务逻辑）
  window.QuiIDNav = { saveReturnTo, pendingReturnTo, clearReturnTo };

  // 从授权页回来（地址栏带一次性 code / state / error）→ 先对一次「原页面」
  if (/[?&](code|state|error|error_description)=/.test(window.location.search)) {
    const back = pendingReturnTo();
    clearReturnTo();
    if (back) {
      window.location.replace(back);
      return; // 已经发起导航，别再渲染当前这一页
    }
  }

  // ---------------------------------------------------------------------------
  // 内置 Lifecycle（等价于主题 core/lifecycle.js，但不依赖 ES module）
  // ---------------------------------------------------------------------------
  class Lifecycle {
    /** 当前页面的 AbortController：PJAX 切页时 abort 掉本页所有监听 */
    controller = new AbortController();
    /** 额外的手动清理函数集合（如 cancelAnimationFrame / observer.disconnect） */
    disposers = new Set();

    get signal() {
      return this.controller.signal;
    }

    /** 注册一个手动清理函数，PJAX 切页时调用 */
    add(disposer) {
      if (typeof disposer !== "function") return () => {};
      this.disposers.add(disposer);
      return () => this.disposers.delete(disposer);
    }

    /** 注册事件监听：自动带上 signal，PJAX 切页时批量移除 */
    listen(target, type, handler, options = {}) {
      if (!target || typeof target.addEventListener !== "function") return () => {};
      const normalized =
        typeof options === "boolean" ? { capture: options } : { ...options };
      // signal 已存在（如调用方自己传了 abort 控制器）就不覆盖
      if (!normalized.signal) normalized.signal = this.signal;
      target.addEventListener(type, handler, normalized);
      return () => target.removeEventListener(type, handler, normalized);
    }

    /** PJAX 切页：abort 旧监听 + 执行手动清理，然后换新的 controller */
    reset() {
      try {
        this.controller.abort();
      } catch (error) {
        /* 忽略 */
      }
      this.disposers.forEach((dispose) => {
        try {
          dispose();
        } catch (error) {
          console.error("[QuiID] dispose 失败：", error);
        }
      });
      this.disposers.clear();
      this.controller = new AbortController();
    }
  }

  const lifecycle = new Lifecycle();

  const CFG = window.SOLITUDE_QUIID || {};
  if (!CFG.enable) return;

  /** SDK 脚本地址（从配置的前端站点推导，避免写死） */
  const SITE_URL = String(CFG.site_url || "https://id.quicer.top").replace(/\/+$/, "");
  // ★★ 必须带版本戳：SDK 托管在 id.quicer.top（跨域），
  //   而本站 swpp 的 SW 对 `.js` 一律缓存，且「强刷」只对文档生效、不保证清跨域脚本缓存。
  //   不带版本号时，改了 quiid.js 用户会持续吃到旧文件（第 51 轮修 401 清登录态时踩到）。
  //   改动 SDK 后请把这里 +1（与 QuiID 项目一起发布）。
  const SDK_VER = CFG.sdk_version || "2";
  const SDK_SRC = SITE_URL + "/quiid.js?v=" + SDK_VER;
  const API_BASE = String(CFG.api_base || "").replace(/\/+$/, "");

  /** 全局单例 Promise：防止多次 initScript 并发插多个 <script> */
  let sdkPromise = null;
  /** 当前登录用户（null = 未登录） */
  let currentUser = null;
  /** 是否已经绑定过 onChange 回调 */
  let listenersBound = false;

  // ---------------------------------------------------------------------------
  // 工具
  // ---------------------------------------------------------------------------
  const log = (...args) => {
    if (window.Solitude?.config?.debug) console.log("[QuiID]", ...args);
  };

  /**
   * 回跳地址。规则：
   *   ① 配置里显式写了 redirect_uri → 以它为准（兼容固定回跳 / 单页应用场景）；
   *   ② 否则回跳到「**发起登录时所在的页面**」（origin + pathname，丢掉 ?query 与 #hash），
   *      不再永远回主页 —— 修复「在文章页点『连接 QuiID』，登录后却被丢回博客主页」。
   *
   * ★ 为什么可以带路径：QuiID 的 redirect_uri 白名单是 **origin 级**
   *   （见 QuiID/worker.js 的 checkRedirect：只比 origin，路径仅做前缀约束，
   *    登记 "/" 时前缀为空 = 放行该域任意路径），
   *   所以 `https://blog.quicer.top/posts/xxx/` 这类带路径的回调也能通过校验。
   * ★ 只取 pathname 而非 href：避免把当前 URL 上可能存在的 ?code= 等参数带进授权请求。
   *   授权回跳后本页 pathname 不变，与发起时的值一致 → /oauth/token 的
   *   `redirect_uri 严格相等` 校验也能通过。
   */
  const resolveRedirectUri = () => {
    const configured = String(CFG.redirect_uri || "").trim();
    if (configured) return configured;
    return window.location.origin + window.location.pathname;
  };

  /** 取昵称首字（做头像兜底） */
  const initial = (user) => {
    const name = String((user && (user.name || user.nick)) || "?").trim();
    return name ? name.slice(0, 1).toUpperCase() : "?";
  };

  /** 头像 URL：没有就用 null，交给 CSS 显示首字兜底 */
  const avatarOf = (user) => {
    const url = user && (user.avatar || user.picture);
    return url ? String(url) : "";
  };

  /**
   * 登录进行中的视觉反馈。
   * 给所有「连接 QuiID / 登录 QuiID」入口加 .is-loading 类，CSS 里换成加载态。
   * 为什么需要：SDK 冷启动最多 12s，PKCE 的 sha256 也要等一个微任务，
   * 期间页面**完全没有变化**，用户会认为「点了没反应」而反复点击。
   */
  const setLoginPending = (pending) => {
    document.documentElement.classList.toggle("quiid-login-pending", !!pending);
  };

  // ---------------------------------------------------------------------------
  // SDK 懒加载
  // ---------------------------------------------------------------------------
  const loadSdk = () => {
    if (window.QuiID && typeof window.QuiID.init === "function") {
      return Promise.resolve(window.QuiID);
    }
    if (sdkPromise) return sdkPromise;

    sdkPromise = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = SDK_SRC;
      // 12s 超时：超时后清掉 promise 让下次可以重试
      const timer = setTimeout(() => {
        sdkPromise = null;
        reject(new Error("QuiID SDK 加载超时"));
      }, 12000);

      script.onload = () => {
        clearTimeout(timer);
        if (window.QuiID && typeof window.QuiID.init === "function") {
          resolve(window.QuiID);
        } else {
          sdkPromise = null;
          reject(new Error("QuiID SDK 加载后未暴露 QuiID 对象"));
        }
      };
      script.onerror = () => {
        clearTimeout(timer);
        sdkPromise = null;
        reject(new Error("QuiID SDK 加载失败"));
      };
      document.head.appendChild(script);
    });

    return sdkPromise;
  };

  /**
   * 清掉回跳 URL 上的一次性 OAuth 参数（code / state / error …）。
   *
   * ★★★ 为什么非做不可（2026-10-01 修，用户反馈「连接 QuiID 后页面加载到一半
   *   又突然重新加载，然后要再登录一遍」）：
   *   授权码是**一次性**的。回跳地址形如 `/posts/xxx?code=ABC&state=...`，
   *   只要本页被**再次加载**，SDK 就会拿着**同一个 code** 去换令牌：
   *     · 用户手动 F5 / 浏览器恢复标签页；
   *     · swpp 的 Service Worker 检测到 js/css 有新版本 → `sw-dom.js` 执行
   *       `location.reload()`（这条最隐蔽：它发生在**页面加载过程中**，
   *       正好卡在 SDK 换令牌的前后，现象就是"加载中突然闪一下重来"）。
   *   服务端判定「code 已被使用」→ 换取失败 → 会话拿不到 / 被清掉 →
   *   用户看到的就是「明明刚授权完，又要重新登录」。
   *   换完令牌立刻把 query 摘掉，reload 就变得无害了。
   *
   * 用 `replaceState`（不新增历史记录、不触发新请求），而不是 `location.replace`。
   */
  const stripOAuthQuery = () => {
    try {
      if (!/[?&](code|state|error|error_description)=/.test(location.search)) return;
      const clean = location.pathname + (location.hash || "");
      history.replaceState(history.state, "", clean);
      log("已清除回跳 URL 上的一次性 OAuth 参数");
    } catch (error) {
      /* noop：history 不可用时忽略，不影响登录流程 */
    }
  };

  /**
   * 把「当前页」写进 SDK（幂等，可反复调用）。
   *
   * ★★★ 2026-10-01 修「在文章页点『连接 QuiID』，授权完成后被丢回博客首页」。
   *
   * 根因**不在** QuiID 侧 —— `/oauth/authorize` 已 curl 验证会把 `redirect_uri` 原样透传。
   * 就在本文件：`sdk.init({ redirectUri })` 只在**每个文档第一次** `ensureSdk()` 时执行一次
   * （被 `sdk.__blogInited` 守卫挡住），此后 SDK 内部的 `op.redirectUri` 就**定死**在
   * 「首次加载那一页的 pathname」上。
   *   而本站开了 PJAX：访客从首页点文章卡片进来时**文档不会重新加载**，
   *   `op.redirectUri` 仍然停在 `https://blog.quicer.top/`；
   *   ⇒ 在文章页点登录，是带着**首页**的 redirect_uri 去授权的，回来当然是首页。
   *
   * 铁证（QuiID 的 D1 `authcodes` 表按 redirect_uri 分组统计）：
   *   app_id='blog' → `https://blog.quicer.top/` **17 次**，
   *                   `https://blog.quicer.top/posts/xxx` **仅 1 次**
   *   —— 那 1 次正是「直接在文章页刷新 / 直链进入」（文档重新加载，init 拿到了正确 pathname）。
   *
   * ⚠️ 必须同时修「发起授权」与「换取令牌」两处：
   *   服务端 `/oauth/token` 会校验 `redirect_uri` 与发码时登记的**完全相等**，
   *   只改一处会让回跳成功但换令牌 400。
   *   本函数只写 SDK 内存、不发任何请求，可安全重复调用。
   */
  const initSdk = (sdk) => {
    if (!sdk || typeof sdk.init !== "function") return;
    sdk.init({
      clientId: CFG.client_id,
      redirectUri: resolveRedirectUri(),
      apiBase: API_BASE || undefined,
    });
  };

  /** 初始化 SDK（幂等） */
  const ensureSdk = async () => {
    const sdk = await loadSdk();
    if (!sdk.__blogInited) {
      initSdk(sdk);
      sdk.__blogInited = true;

      // 从授权页带 ?code= 跳回来时，自动换取令牌
      try {
        await sdk.exchangeCode();
      } catch (error) {
        log("换取令牌失败", error);
      }
      // ★ code 用完即弃：立刻摘掉地址栏上的 ?code=，见 stripOAuthQuery 的注释。
      //   必须放在 exchangeCode 之后（SDK 要先读到 code），且无论成功失败都清 ——
      //   失败的 code 留着只会让下一次加载再失败一次。
      stripOAuthQuery();

      // 登录态变化 → 刷新导航栏与评论区
      sdk.onChange((user) => {
        currentUser = user || null;
        renderAll();
      });
      listenersBound = true;
    } else {
      // ★★★ 不是首次初始化 ⇒ 说明文档没重载（PJAX 切页）。
      //   此时 pathname 很可能已经变了，必须把 redirectUri 重新对齐到**当前页**，
      //   否则下一次登录 / 换令牌都会用错地址。详见 initSdk 的注释。
      initSdk(sdk);
    }

    // ★★ 读本地缓存的登录态（同步、不发请求）。
    //   第 51 轮修「强刷后自动退出登录」：
    //   以前这里只有一句 `currentUser = sdk.getUser() || null`，只要 getUser() 返回 null
    //   就直接渲染成"未登录"，用户看到的就是"被踢下线"。
    //   但 getUser() 返回 null 有两种完全不同的原因：
    //     ① 本地确实没有令牌 → 真的未登录（正常）；
    //     ② **本地有令牌，只是被判为过期**（系统时钟偏快、令牌刚到期、跨天等）→ 其实可救。
    //   第 ② 种情况以前是"读一下就永久删除"，现已改为只读；
    //   这里再补一层：只要本地还存着令牌，就尝试向服务端刷新一次用户信息，
    //   成功后自动恢复登录态（不用用户重新登录）。
    currentUser = sdk.getUser() || null;

    if (!currentUser && typeof sdk.hasStoredToken === "function" && sdk.hasStoredToken()) {
      try {
        const refreshed = await sdk.fetchUser();
        if (refreshed) {
          currentUser = refreshed;
          log("已用本地令牌恢复登录态");
        }
      } catch (error) {
        log("本地令牌恢复失败（保持未登录显示）", error);
      }
    }

    return sdk;
  };

  // ---------------------------------------------------------------------------
  // 导航栏用户入口
  // ---------------------------------------------------------------------------
  const NAV_ID = "nav-quiid";

  /** 构建导航栏按钮的 DOM（未登录 / 已登录两种形态） */
  const buildNavButton = (user) => {
    const wrapper = document.createElement("div");
    wrapper.className = "nav-button";
    wrapper.id = NAV_ID;

    if (!user) {
      // 未登录：默认 fas fa-user 图标
      wrapper.innerHTML = `
        <a class="site-page quiid-nav-trigger" href="javascript:void(0);"
           title="${CFG.nav?.login_tip || "登录 QuiID"}"
           heotip="${CFG.nav?.login_tip || "登录 QuiID"}"
           role="button" aria-label="登录">
          <i class="solitude fas fa-user"></i>
        </a>`;
      return wrapper;
    }

    // 已登录：头像 + 下拉菜单
    const avatar = avatarOf(user);
    const name = String(user.name || user.nick || "");
    wrapper.classList.add("quiid-logged");
    wrapper.innerHTML = `
      <a class="site-page quiid-nav-trigger" href="javascript:void(0);"
         title="${name || CFG.nav?.user_tip || "我的账号"}"
         heotip="${name || CFG.nav?.user_tip || "我的账号"}"
         role="button" aria-expanded="false" aria-label="账号菜单">
        <span class="quiid-nav-avatar">
          ${avatar
            ? `<img src="${avatar}" alt="${name}" loading="lazy" referrerpolicy="no-referrer">`
            : `<span class="quiid-nav-initial">${initial(user)}</span>`}
        </span>
      </a>
      <div class="quiid-nav-menu" role="menu">
        <div class="quiid-menu-head">
          <span class="quiid-menu-avatar">
            ${avatar
              ? `<img src="${avatar}" alt="${name}" loading="lazy" referrerpolicy="no-referrer">`
              : `<span class="quiid-nav-initial">${initial(user)}</span>`}
          </span>
          <span class="quiid-menu-meta">
            <b>${name || "QuiID 用户"}</b>
            <small>${String(user.email || "")}</small>
          </span>
        </div>
        <a class="quiid-menu-item" href="${SITE_URL}/dashboard.html" role="menuitem">
          <i class="solitude fas fa-gauge-high"></i><span>账号控制台</span>
        </a>
        <button class="quiid-menu-item quiid-menu-logout" type="button" role="menuitem">
          <i class="solitude fas fa-right-from-bracket"></i><span>退出登录</span>
        </button>
      </div>`;
    return wrapper;
  };

  /** 展开/收起下拉菜单 */
  const bindNavMenu = (wrapper) => {
    const trigger = wrapper.querySelector(".quiid-nav-trigger");
    if (!trigger) return;

    // ★ 未登录形态：wrapper 里**没有** .quiid-nav-menu，点击 = 直接跳授权页。
    //   这段必须在「找 menu」之前独立处理 —— 旧写法把它放在函数末尾，而函数开头
    //   有 `if (!trigger || !menu) return;`，未登录时 menu 为 null → **提前 return，
    //   连 startLogin 都没绑上** → 表现就是「点用户图标毫无反应」。（2026-09-25 修）
    if (!wrapper.classList.contains("quiid-logged")) {
      lifecycle.listen(trigger, "click", async (event) => {
        event.preventDefault();
        await startLogin();
      });
      return;
    }

    const menu = wrapper.querySelector(".quiid-nav-menu");
    if (!menu) return;

    const close = () => {
      wrapper.classList.remove("open");
      trigger.setAttribute("aria-expanded", "false");
    };
    const toggle = (event) => {
      event.preventDefault();
      event.stopPropagation();
      const willOpen = !wrapper.classList.contains("open");
      wrapper.classList.toggle("open", willOpen);
      trigger.setAttribute("aria-expanded", String(willOpen));
    };

    lifecycle.listen(trigger, "click", toggle);
    // 点菜单面板内部不要冒泡到 document（否则会立刻关掉）
    lifecycle.listen(menu, "click", (event) => event.stopPropagation());
    // 点页面其它地方 / Esc 关闭
    lifecycle.listen(document, "click", close);
    lifecycle.listen(document, "keydown", (event) => {
      if (event.key === "Escape") close();
    });

    // 退出登录
    const logout = wrapper.querySelector(".quiid-menu-logout");
    if (logout) {
      lifecycle.listen(logout, "click", async (event) => {
        event.preventDefault();
        event.stopPropagation();
        close();
        try {
          const sdk = await ensureSdk();
          sdk.logout();
        } catch (error) {
          log("退出失败", error);
        }
        currentUser = null;
        renderAll();
      });
    }
  };

  /** 挂载/刷新导航栏入口 */
  const mountNav = () => {
    if (!CFG.nav || CFG.nav.enable === false) return;
    const navRight = document.getElementById("nav-right");
    if (!navRight) return;

    // ⚠️ 放在 #toggle-menu（移动端汉堡按钮）之前，保证右侧功能区顺序稳定
    const anchor = navRight.querySelector("#toggle-menu");
    const existing = document.getElementById(NAV_ID);
    const fresh = buildNavButton(currentUser);

    if (existing) {
      existing.replaceWith(fresh);
    } else if (anchor) {
      navRight.insertBefore(fresh, anchor);
    } else {
      navRight.appendChild(fresh);
    }
    bindNavMenu(fresh);
  };

  // ---------------------------------------------------------------------------
  // 登录
  // ---------------------------------------------------------------------------
  const startLogin = async () => {
    // ★★★ 先把「我现在这一页」记下来 —— 授权回跳的兜底全靠它（见文件头 RETURN_KEY 段）。
    //   必须放在**任何跳转之前**，包括下面的兜底 `window.location.href` 分支。
    saveReturnTo();
    // ★ 立即给用户反馈：SDK 加载 / PKCE 计算 / 跳转都可能耗时（SDK 冷启动最多 12s），
    //   期间页面毫无变化，观感就是「点了没反应」。先加一个 loading 态。
    setLoginPending(true);
    try {
      const sdk = await ensureSdk();
      // ★★ 必须 `await`！SDK 的 login() 内部是
      //     `authorizeUrl().then(url => location.href = url)`，
      //     而 authorizeUrl 依赖 `crypto.subtle.digest`（Web Crypto）。
      //     在不安全上下文（非 HTTPS / 非 localhost）里 `crypto.subtle` 是 undefined，
      //     调用会抛错 → Promise 被 reject。旧写法 `sdk.login();` 没有 await，
      //     这个 rejection 会**逃出 try/catch 变成 unhandled rejection**，
      //     `location.href` 永远不会被赋值 → 表现就是「点击用户图标毫无反应」。
      //     （2026-09-25 修）
      // ★ 显式传入 redirectUri 是**双保险**：即便将来有人改动 ensureSdk 的调用时机，
      //   这里也一定用「此刻这一页」去授权（见 initSdk 的注释）。
      await sdk.login({ redirectUri: resolveRedirectUri() });
    } catch (error) {
      log("登录跳转失败", error);
      // 兜底：直接拼授权链接，避免 SDK 失败就完全点不动
      const url =
        `${SITE_URL}/login.html?client_id=${encodeURIComponent(CFG.client_id || "")}` +
        `&redirect_uri=${encodeURIComponent(resolveRedirectUri())}`;
      window.location.href = url;
    } finally {
      // 跳转成功的话页面已经开始导航，这里主要是「跳转失败且兜底也失败」时恢复
      setTimeout(() => setLoginPending(false), 1200);
    }
  };

  // ---------------------------------------------------------------------------
  // 评论区登录按钮
  // ---------------------------------------------------------------------------
  const COMMENT_BTN_ID = "quiid-comment-login";

  /**
   * 把用户信息回填进评论表单（**兜底路径**）。
   *
   * 正常路径是：comment.js 发现本机有 QuiID 会话 → 调 /api/auth/quiid 换成评论系统令牌
   * → 评论系统自己认出身份 → 三个输入框整体隐藏。
   * 只有当那条路径失败（评论 Worker 未部署 / 网络异常）时，评论系统仍是「游客模式」，
   * 这时才靠这里把昵称/邮箱填进去，至少省掉访客手输。
   */
  const autofillCommentForm = (user) => {
    if (!user || !CFG.comment || CFG.comment.autofill === false) return;
    const name = String(user.name || user.nick || "");
    const email = String(user.email || "");

    const setValue = (selector, value) => {
      if (!value) return;
      document.querySelectorAll(selector).forEach((el) => {
        // 已经填过内容就不覆盖，尊重访客的手动输入
        if (el.value && el.value.trim()) return;
        el.value = value;
        // 触发一次 input/change，让评论系统的内部状态同步
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
      });
    };

    setValue("#cs-nick, input[name='nick'], .vnick, #vnick", name);
    setValue("#cs-email, input[name='mail'], .vmail, #vmail", email);
    setValue("#cs-link, input[name='link'], .vlink, #vlink", "");
  };

  /** 构建评论区的「已登录」状态条 */
  const buildCommentBadge = (user) => {
    const badge = document.createElement("div");
    badge.className = "quiid-comment-badge";
    badge.id = COMMENT_BTN_ID + "-badge";
    const avatar = avatarOf(user);
    const name = String(user.name || user.nick || "QuiID 用户");
    badge.innerHTML = `
      <span class="quiid-comment-avatar">
        ${avatar
          ? `<img src="${avatar}" alt="${name}" loading="lazy" referrerpolicy="no-referrer">`
          : `<span class="quiid-nav-initial">${initial(user)}</span>`}
      </span>
      <span class="quiid-comment-text">
        <b>${name}</b>
        <small>已通过 QuiID 登录，评论将带上你的身份</small>
      </span>
      <button class="quiid-comment-logout" type="button">退出</button>`;
    return badge;
  };

  /**
   * ★ 接管评论系统**自带的**「登录 / 注册」按钮（`#cs-login`），而不是另插一个。
   *
   * 原因（用户 2026-09-25 明确要求）：
   *   评论系统 header 右侧本来就有一个「登录 / 注册」按钮（`comment.js:323`，
   *   未登录时与左边的「游客模式」同一行）。再额外注入一个「用 QuiID 登录」
   *   会变成**两个登录入口挤在评论区顶部**，视觉冗余。
   *   → 改为：把这个自带按钮的**文案改成「连接 QuiID」**、**点击行为换成 QuiID 登录**。
   *
   * 实现要点：
   *   · 用**捕获阶段**监听 + `stopImmediatePropagation()` 抢在评论系统自己的
   *     `openAuthModal`（自有账号弹窗）之前拦下点击 —— 普通 `addEventListener`
   *     是冒泡阶段，评论系统先绑的监听会先跑，抢不过。
   *   · 幂等：用 `dataset.quiidHooked` 标记，重复调用不重复绑定、不重复改文案。
   *   · 评论系统 `buildHeader()` 会重建 header（切换登录态时），所以每次
   *     `mountComment()` 都要重新检查并在需要时补挂 —— 这正是幂等标记的用处。
   */
  const LOGIN_TEXT = () => CFG.comment?.login_text || "连接 QuiID";

  const hookNativeLoginButton = () => {
    const btn = document.getElementById("cs-login");
    if (!btn) return false;

    // 文案：即使已经 hook 过也要重设 —— 评论系统切登录态时会重建 header，
    // 重建后按钮文案退回「登录 / 注册」、`dataset` 标记也一起没了。
    // 注意这里判的是**原始文案**，不是自定义文案：只要按钮内容不是我们想要的，
    // 就覆盖；已经是了就不写 DOM（幂等，避免无谓变更触发 MutationObserver）。
    const text = btn.textContent.trim();
    if (text !== LOGIN_TEXT()) {
      btn.textContent = LOGIN_TEXT();
    }
    // 标记类：与文案判断解耦，保证任何路径下都带上（供 CSS 加 QuiID 图标用）
    if (!btn.classList.contains("quiid-hooked-login")) {
      btn.classList.add("quiid-hooked-login");
    }

    if (btn.dataset.quiidHooked === "1") return true;
    btn.dataset.quiidHooked = "1";

    // 捕获阶段拦截：抢在 comment.js 自己的 openAuthModal 之前
    btn.addEventListener(
      "click",
      async (event) => {
        event.preventDefault();
        event.stopImmediatePropagation();
        await startLogin();
      },
      true
    );

    log(`已接管评论区登录按钮 → ${LOGIN_TEXT()}`);
    return true;
  };

  /** 找评论表单的插入锚点：优先放在昵称输入框所在行之前 */
  const findCommentAnchor = () => {
    // 自建评论系统的身份条 / 昵称输入框
    const nick = document.querySelector(
      "#cs-auth, .vheader, .vnick, input[name='nick'], .comment-form .nick"
    );
    if (nick) {
      const row = nick.closest("#cs-auth, .vheader, .comment-form > div, .vrow") || nick;
      return { row, form: row.parentNode };
    }
    // 兜底：直接放评论区容器最前面
    const container = document.querySelector("#comment-system, #vcomments, #waline, #post-comment");
    return container ? { row: null, form: container } : null;
  };

  const mountComment = () => {
    if (!CFG.comment || CFG.comment.enable === false) return;

    // ★ 未登录形态：不注入任何新按钮，只接管评论系统自带的「登录 / 注册」。
    //   这一步在任何情况下都要跑（幂等 + 轻量），因为评论系统切登录态时会重建 header，
    //   重建后按钮文案会回到「登录 / 注册」、dataset 标记也没了，需要重新接管。
    hookNativeLoginButton();

    // ★★ 位置修复（2026-09-30）：
    //   旧实现把身份条插在「昵称输入框之前」，而昵称输入框在**评论标题行之下**；
    //   一旦三个游客输入框被隐藏（例如已由 QuiID 桥接登录），锚点失效 → 退化成
    //   「插到 #comment-system 最前面」→ 身份条就跑到「评论 N 条评论」标题**上方**了
    //   （用户反馈：登录信息跑到评论区上面去了，要挪到下面）。
    //   现在改为：定位到评论系统自带的身份条 #cs-auth，插到它**后面**，
    //   与「评论」标题、表单在同一条视觉流里。
    const badge = document.getElementById(COMMENT_BTN_ID + "-badge");

    if (!currentUser) {
      badge?.remove();
      return;
    }

    // ★ 桥接成功时，评论系统自己的身份条已经显示 QuiID 身份（含「博主」头衔），
    //   再叠一条就重复了。这里只在「评论系统仍是游客模式」时作为兜底显示。
    const nativeAuth = document.getElementById("cs-auth");
    const stillGuest = !!document.getElementById("cs-login");
    if (nativeAuth && !stillGuest) {
      badge?.remove();
      return;
    }

    const anchor = findCommentAnchor();
    if (!anchor || !anchor.form) return;

    // ★★ 幂等：已经在正确位置挂过（且登录态没变）就直接返回。
    //    这是「跳转卡死」的修复关键 —— 见文件末尾 MutationObserver 的注释：
    //    observer 观察整个 body，而本函数若每次都 remove + 重新 insert，
    //    就会「DOM 变更 → 回调 → 再变更」无限自激，主线程被占满，
    //    表现为「跳转到任何页面都卡死」（PJAX 需要重建 DOM，最先被拖死）。
    if (badge && badge.isConnected) {
      autofillCommentForm(currentUser);
      return;
    }
    // 清掉历史上可能由旧版本注入的独立登录按钮（升级兼容）
    document.getElementById(COMMENT_BTN_ID)?.remove();

    // 已登录：显示身份条 + 回填
    const fresh = buildCommentBadge(currentUser);
    if (anchor.row && anchor.row.parentNode) {
      // 插到 #cs-auth 之后（下方），不再跑到评论标题上方
      anchor.row.parentNode.insertBefore(fresh, anchor.row.nextSibling);
    } else {
      anchor.form.insertBefore(fresh, anchor.form.firstChild);
    }
    const logout = fresh.querySelector(".quiid-comment-logout");
    lifecycle.listen(logout, "click", async (event) => {
      event.preventDefault();
      try {
        const sdk = await ensureSdk();
        sdk.logout();
      } catch (error) {
        log("退出失败", error);
      }
      currentUser = null;
      // 通知评论 widget：QuiID 会话已失效 → 它会把桥接来的登录态一并退掉
      try {
        window.dispatchEvent(new CustomEvent("quiid:change"));
      } catch (error) {
        /* noop */
      }
      renderAll();
    });
    autofillCommentForm(currentUser);
  };

  // ---------------------------------------------------------------------------
  // 统一渲染
  // ---------------------------------------------------------------------------
  const renderAll = () => {
    mountNav();
    mountComment();
    // 通知评论 widget：QuiID 登录态变了，请重新对齐你自己的登录态
    // （它会读 quiid_session 决定「桥接登录」还是「连带退出」）。
    // ⚠️ 必须用自定义事件、且 comment.js 侧不做回写，避免互相触发死循环。
    try {
      window.dispatchEvent(new CustomEvent("quiid:change"));
    } catch (error) {
      /* noop */
    }
  };

  // ---------------------------------------------------------------------------
  // ★★★ 响应「评论系统侧的退出」（2026-10-01 修）
  // ---------------------------------------------------------------------------
  // 背景：评论区有自己的「退出」按钮（在 comment.js 的 cs-auth 身份条上）。
  //   它退出时会**连带退出 QuiID**，然后派发 `quiid:session-ended` 通知本文件。
  //
  // 不做这一步会怎样（用户截图里的现象）：
  //   评论系统的身份条已经变回「游客模式 ✅ 连接 QuiID」，而下面这条
  //   「quicer · 已通过 QuiID 登录，评论将带上你的身份」**还挂着** ——
  //   同一个评论区给出两个互相打架的登录状态；
  //   更糟的是 mountComment() 随后还会用**本文件缓存的旧 currentUser** 去
  //   autofillCommentForm()，把昵称/邮箱回填进刚重建出来的游客输入框
  //   （截图里"退出后 quicer / quicer@qq.com 还在框里"就是这条路径）。
  //
  // ⚠️ 这里**不能**复用 `quiid:change`：那个事件是**本文件自己派发**的
  //   （见 renderAll），如果再去监听它就会变成
  //   「派发 → 收到 → renderAll → 再派发」的自激循环。
  //   所以另起一个单向事件名。
  //
  // ⚠️ 必须**裸绑**（不走 lifecycle.listen）：本监听要跨 PJAX 存活，
  //   用 lifecycle 注册的话第一次 reset() 就把它自己 abort 掉了
  //   —— 与下面 pjax:complete 是同一个理由。
  window.addEventListener("quiid:session-ended", () => {
    currentUser = null;
    renderAll();
  });

  // ---------------------------------------------------------------------------
  // 生命周期
  // ---------------------------------------------------------------------------
  const boot = async () => {
    try {
      await ensureSdk();
    } catch (error) {
      // SDK 拉不到也要把「未登录」形态渲染出来，至少按钮在（点了会走兜底跳转）
      log("SDK 初始化失败，降级为未登录形态", error);
      currentUser = null;
    }
    renderAll();

    // -----------------------------------------------------------------------
    // ★★ 评论区异步补挂 —— 修「跳转卡死」的核心
    // -----------------------------------------------------------------------
    // 旧写法有两个致命点，会导致观察器**自激死循环**、主线程占满：
    //   ① `observe(document.body, { childList:true, subtree:true })`：整个页面的
    //      任何节点增删都会回调 —— 包括文章卡片、图片懒加载、平滑滚动条等等，
    //      回调被高频触发；
    //   ② 回调里无条件调 `mountComment()`，而旧版 `mountComment()` 每次都会
    //      `remove()` 再 `insertBefore()` —— **回调自己又制造 DOM 变更**，
    //      于是「变更 → 回调 → 变更 → 回调 …」永不停止。
    //      PJAX 切页需要重建整块 DOM，主线程被这个循环占满 → 「跳任何页面都卡死」。
    //
    // 修法（三重）：
    //   ① `ensureCommentMount()` 先判断「节点是否已存在且模式正确」，已挂载就不动 DOM
    //      （配合 mountComment 内部的幂等判断，彻底切断自激）；
    //   ② observer 回调里用 `requestAnimationFrame` 合并同一帧的多次触发（节流），
    //      并且在回调执行期间暂停观察（`disconnect()` → 处理 → 重新 `observe()`），
    //      确保本次 DOM 写入不会再喂回自己；
    //   ③ 观察范围收窄到 `#page`（PJAX 真正替换的容器），而不是整个 body。
    let mounting = false;
    const ensureCommentMount = () => {
      if (mounting) return;
      // 门槛：评论容器已渲染，**或者**自带登录按钮已经出现。
      // 后者是为了让「接管按钮」这条链路不依赖具体容器 id —— 评论系统换容器 id 时，
      // 只要按钮还在，接管就仍然生效。
      const ready =
        document.querySelector("#comment-system, #vcomments, #waline, #post-comment") ||
        document.getElementById("cs-login");
      if (!ready) return;
      mounting = true;
      try {
        mountComment();
      } finally {
        mounting = false;
      }
    };

    let observerRaf = 0;
    // 观察目标优先 #page（PJAX 替换区），拿不到再退回 body
    const observeTarget = () => document.getElementById("page") || document.body;
    const observer = new MutationObserver(() => {
      if (observerRaf) return;
      observerRaf = requestAnimationFrame(() => {
        observerRaf = 0;
        // 暂停观察 → 处理 → 恢复：保证本次写入不触发下一轮回调
        observer.disconnect();
        try {
          ensureCommentMount();
        } finally {
          observer.observe(observeTarget(), { childList: true, subtree: true });
        }
      });
    });
    observer.observe(observeTarget(), { childList: true, subtree: true });
    lifecycle.add(() => {
      observer.disconnect();
      if (observerRaf) cancelAnimationFrame(observerRaf);
    });
  };

  // PJAX 切页后重新挂载（listeners 由 lifecycle 自动清理）
  // PJAX 切页后重新挂载。
  // ⚠️ 这个监听器本身必须**裸绑**（不走 lifecycle）—— 它要跨页存活，
  //    若用 lifecycle.listen 注册，第一次 reset() 就会把它自己 abort 掉。
  document.addEventListener("pjax:complete", () => {
    // ★ 先清理「上一页」注册的监听（导航栏、下拉、评论区按钮等），
    //   否则每切一页就多绑一份 → 点击一次触发 N 次登录、内存持续增长。
    lifecycle.reset();
    renderAll();
    // ★★ 切页后 pathname 变了 ⇒ 立刻把 SDK 的 redirectUri 对齐到当前页。
    //    只写 SDK 内存、不发请求，代价为零。
    //    SDK 尚未加载时 window.QuiID 为 undefined，initSdk 内部会安全跳过；
    //    真正登录时 ensureSdk() 还会再对齐一次，双保险。
    //    不做这一步的后果见 initSdk 的注释（17 次跳回首页）。
    initSdk(window.QuiID);
  });

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot, { once: true });
  } else {
    boot();
  }

  // 暴露给调试
  window.Solitude = window.Solitude || {};
  window.Solitude.quiid = {
    user: () => currentUser,
    login: startLogin,
    refresh: renderAll,
  };
})();
