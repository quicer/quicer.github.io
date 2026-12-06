import { Solitude } from "./core/api.js";

let selectTextNow = "";
let firstShowRightMenu = true;

const selectText = () => {
    selectTextNow = document.selection ? document.selection.createRange().text : window.getSelection().toString() || "";
    Solitude.selectedText = selectTextNow;
};

document.addEventListener("mouseup", selectText);
document.addEventListener("dblclick", selectText);

const rm = {
    mask: document.getElementById("rightmenu-mask"),
    menu: document.getElementById("rightMenu"),
    width: 0,
    height: 0,
    domhref: "",
    domsrc: "",
    /** 本次右键「引用到评论」要填进编辑器的内容（只在正文图片时非空） */
    quoteText: "",
    globalEvent: null,
    menuItems: {
        other: document.getElementsByClassName("rightMenuOther"),
        plugin: document.getElementsByClassName("rightMenuPlugin"),
        back: document.getElementById("menu-backward"),
        forward: document.getElementById("menu-forward"),
        refresh: document.getElementById("menu-refresh"),
        top: document.getElementById("menu-top"),
        copy: document.getElementById("menu-copytext"),
        paste: document.getElementById("menu-pastetext"),
        comment: document.getElementById("menu-commenttext"),
        new: document.getElementById("menu-newwindow"),
        copyLink: document.getElementById("menu-copylink"),
        copyImg: document.getElementById("menu-copyimg"),
        downloadImg: document.getElementById("menu-downloadimg"),
        search: document.getElementById("menu-search"),
        barrage: document.getElementById("menu-commentBarrage"),
        mode: document.getElementById("menu-darkmode"),
        translate: document.getElementById("menu-translate"),
        music: [
            document.getElementById("menu-music-toggle"),
            document.getElementById("menu-music-back"),
            document.getElementById("menu-music-forward"),
            document.getElementById("menu-music-copyMusicName"),
        ],
    },
    showRightMenu(e, x = 0, y = 0) {
        this.menu.style.top = `${y}px`;
        this.menu.style.left = `${x}px`;
        this.menu.style.display = e ? "block" : "none";
        this.mask.style.display = e ? "flex" : "none";
        if (e) stopMaskScroll();
    },
    hideRightMenu() {
        this.showRightMenu(false);
    },
    reLoadSize() {
        this.menu.style.display = "block";
        this.width = this.menu.offsetWidth;
        this.height = this.menu.offsetHeight;
        this.menu.style.display = 'none';
    },
    copyText(e) {
        if (navigator.clipboard) {
            navigator.clipboard.writeText(e);
            Solitude.snackbarShow(Solitude.config.lang.copy.success, false, 2000);
        }
        this.hideRightMenu();
    },
    async downloadImage(imageUrl = this.domsrc, filename = "photo") {
        try {
            const response = await fetch(imageUrl);
            const blob = await response.blob();
            const url = URL.createObjectURL(blob);
            const link = document.createElement("a");
            link.href = url;
            link.download = filename;
            document.body.appendChild(link);
            link.click();
            document.body.removeChild(link);
            URL.revokeObjectURL(url);
        } catch (error) {
            Solitude.snackbarShow(Solitude.config.right_menu.img_error, false, 2000);
        }
    },
    copyImage(imgUrl = this.domsrc) {
        window.open(imgUrl);
    },
    /**
     * 把正文图片转成可引用的 Markdown。
     *
     * ★ 一定要用**绝对 URL**：引用内容会随评论一起显示，
     *   而评论在「QuiID 个人主页」（comment.worker.quicer.top 域）等别的地方也会渲染，
     *   相对路径在那里会解析到错误的主机。
     *
     * ★★★ 2026-10-01 修「右键正文图片 → 『引用到评论』不出现 / 引用到的是占位图」：
     *   本站正文图片**全部**是懒加载图（`vanilla-lazyload`），静态 HTML 里长这样：
     *       <img src="/img/lazy-loading.svg" data-lazy-src="https://…blob….webp">
     *   真身在 **`data-lazy-src`**；`src` 只是占位图，且要等图片滚到视口附近
     *   （threshold 3000）才会被 JS 换掉。
     *   旧代码只读 `currentSrc || src || dataset.src` ⇒
     *     · 图还没进过视口 ⇒ 三个全是空/占位 ⇒ 返回 "" ⇒ 菜单项被判为「无可引用」而隐藏；
     *     · 图已在视口但读到的还是占位图 ⇒ 引用了 `/img/lazy-loading.svg`（一张空图）。
     *   所以这里的取值顺序必须是「真身优先、占位图跳过」，并覆盖 data-lazy-src / data-src /
     *   srcset 三种常见写法（主题或插件换了写法也不会静默失效）。
     */
    imageMarkdown(img) {
        if (!img) return "";
        // 懒加载占位图（可能是相对路径，也可能是绝对 URL）—— 绝不能把它的地址引用出去
        const PLACEHOLDER = /(^|\/)img\/lazy-loading\.svg(\?|#|$)/;
        const candidates = [
            img.currentSrc,
            img.getAttribute && img.getAttribute("data-lazy-src"),
            img.getAttribute && img.getAttribute("data-src"),
            img.dataset && (img.dataset.lazySrc || img.dataset.src),
            img.getAttribute && img.getAttribute("src"),
        ];
        let raw = "";
        for (const c of candidates) {
            const v = String(c == null ? "" : c).trim();
            if (v && !PLACEHOLDER.test(v)) { raw = v; break; }
        }
        // 兜底：srcset 的第一个候选
        if (!raw) {
            const set = img.getAttribute && img.getAttribute("srcset");
            if (set) {
                const first = String(set).split(",")[0].trim().split(/\s+/)[0];
                if (first && !PLACEHOLDER.test(first)) raw = first;
            }
        }
        if (!raw) return "";
        let src = raw;
        try { src = new URL(raw, window.location.href).href; } catch (e) { /* 保持原样 */ }
        const alt = String((img.getAttribute && img.getAttribute("alt")) || "").trim();
        return `![${alt || "图片"}](${src})`;
    },
    setLabel(element, label) {
        if (!element || !label) return;
        element.textContent = label;
        element.setAttribute("title", label);
        const menuItem = element.closest(".rightMenu-item");
        if (menuItem) {
            menuItem.setAttribute("title", label);
        }
    },
    mode(darkmode) {
        const label = darkmode ? Solitude.config.right_menu.mode.light : Solitude.config.right_menu.mode.dark;
        this.setLabel(document.querySelector(".menu-darkmode-text"), label);
        this.hideRightMenu();
    },
    barrage(enable) {
        const label = enable ? Solitude.config.right_menu.barrage.open : Solitude.config.right_menu.barrage.close;
        this.setLabel(document.querySelector(".menu-commentBarrage-text"), label);
        this.hideRightMenu();
    },
};

Solitude.rightMenu = rm;
Solitude.hideRightMenu = rm.hideRightMenu.bind(rm);

function stopMaskScroll() {
    const hideMenu = rm.hideRightMenu.bind(rm);
    Solitude.addEventListenerPjax(rm.menu, "mousewheel", hideMenu, { passive: true });
    Solitude.addEventListenerPjax(rm.mask, "mousewheel", hideMenu, { passive: true });
    Solitude.addEventListenerPjax(rm.mask, "click", hideMenu, { passive: true });
}

document.addEventListener("contextmenu", (ele) => {
    if (document.body.clientWidth <= 768) return;
    if (Solitude.config.right_menu.ctrlOriginalMenu) {
        if (firstShowRightMenu) {
            firstShowRightMenu = false;
            Solitude.snackbarShow(Solitude.config.right_menu.ctrlOriginalMenu, false, 2000);
        }
        if (ele.ctrlKey) return true;
    }

    let x = ele.clientX + 10;
    let y = ele.clientY;
    Array.from(rm.menuItems.other).forEach(item => item.style.display = "flex");
    rm.globalEvent = ele;

    const link = ele.target.href;
    const src = ele.target.currentSrc;
    const tagName = ele.target.tagName.toLowerCase();
    const cls = ele.target.className.toLowerCase();

    const display = !!(selectTextNow && window.getSelection()) || !!link || !!src || (tagName === "input" || tagName === "textarea") || cls.match(/aplayer/);

    // ★★★ 2026-10-01：把「引用到评论」的显示条件收敛成**只对内容页正文里的图片显示**。
    //   旧条件是 `selectTextNow && window.getSelection()` —— 只要选过任何一段文字就会显示，
    //   于是首页 / 分类页 / 侧边栏 / 页脚右键都能看到这一项；
    //   而点了之后又因为编辑器选择器不匹配（见 main.js toTalk）填不进去，
    //   用户看到的就是「哪儿都冒出来，点了还没用」。
    //
    //   现在的门槛（三条同时满足）：
    //     ① 当前页是**内容页** ——
    //        文章页用 `#post` 判定（只在 post.pug 渲染）；
    //        动态/essay 页用 `#bber` 判定（只在 brevity.pug 渲染的 /essay/ 页存在）；
    //        首页、分类、标签、归档页两者都没有。
    //        ★ 2026-10-18：按用户决定把 essay 页纳入（原先只文章页）。
    //     ② 右键目标是 `<img>`
    //     ③ 这张图在**正文容器**内 ——
    //        文章页：.post-content / #article-container；
    //        essay 页：#bber-content（动态短文配图，已比对线上 HTML 确认）。
    //        侧边栏头像、友链图标、导航图标、封面图、动态头像（.meta）都不算。
    const isContentPage =
      !!document.getElementById("post") || !!document.getElementById("bber");
    const isPostImage =
      tagName === "img" &&
      isContentPage &&
      !!ele.target.closest &&
      !!ele.target.closest(".post-content, #article-container, #bber-content");
    rm.quoteText = isPostImage ? rm.imageMarkdown(ele.target) : "";

    rm.menuItems.copy.style.display = selectTextNow && window.getSelection() ? "flex" : "none";

    // ★★★ 2026-10-01 修「『引用到评论』在任何页面、任何位置右键都显示，点了却没有任何反应」。
    //   旧条件是 `Solitude.config.comment`，**字段用错了**：
    //   它来自 head/config.pug 的 `let comment = false`，只有 `theme.comment.commentBarrage`
    //   为真时才会被赋成「评论弹幕」的配置对象。本站 `commentBarrage: false`
    //   （自建评论系统不支持弹幕，见 _config.Aether.yml 注释）⇒ `Solitude.config.comment === false`
    //   ⇒ 下面这两行**永远短路**，造成两个症状：
    //     · display 从未被设置 ⇒ 该菜单项保持 CSS 默认的 `display:flex` ⇒ 到处都显示；
    //     · 点击监听从未绑定 ⇒ 点了毫无反应 ⇒「无法引用到评论」。
    //   「评论区是否启用」的权威判据就是 **DOM 在不在**（#menu-commenttext 由
    //   rightmenu.pug 的 `if theme.comment.use` 渲染），客户端改用同一判据。
    const commentItem =
      document.getElementById("menu-commenttext") || rm.menuItems.comment;
    if (commentItem) commentItem.style.display = rm.quoteText ? "flex" : "none";

    rm.menuItems.search && (rm.menuItems.search.style.display = selectTextNow && window.getSelection() ? "flex" : "none");

    rm.menuItems.new.style.display = link ? "flex" : "none";
    rm.menuItems.copyLink.style.display = link ? "flex" : "none";
    rm.domhref = link || "";

    rm.menuItems.copyImg.style.display = src ? "flex" : "none";
    rm.menuItems.downloadImg.style.display = src ? "flex" : "none";
    rm.domsrc = src || "";

    rm.menuItems.paste.style.display = (tagName === "input" || tagName === "textarea") ? "flex" : "none";

    if (Solitude.config.right_menu.music) {
        if (cls.match(/aplayer/)) {
            rm.menuItems.music.forEach(item => item.style.display = "flex");
        } else {
            rm.menuItems.music.forEach(item => item.style.display = "none");
        }
    }

    Array.from(display ? rm.menuItems.other : rm.menuItems.plugin).forEach(item => item.style.display = "none");
    Array.from(display ? rm.menuItems.plugin : rm.menuItems.other).forEach(item => item.style.display = "block");

    rm.reLoadSize();
    x = (x + rm.width > window.innerWidth) ? x - (rm.width + 10) : x;
    y = (y + rm.height > window.innerHeight) ? y - (y + rm.height - window.innerHeight) : y;

    rm.showRightMenu(true, x, y);
    ele.preventDefault();
});

(function () {
    const addEventListener = (element, event, handler) => element?.addEventListener(event, handler);

    addEventListener(rm.menuItems.back, "click", () => window.history.back() || rm.hideRightMenu());
    addEventListener(rm.menuItems.forward, "click", () => window.history.forward() || rm.hideRightMenu());
    addEventListener(rm.menuItems.refresh, "click", () => window.location.reload());
    addEventListener(rm.menuItems.top, "click", () => Solitude.toTop() || rm.hideRightMenu());

    if (Solitude.config.right_menu.music) {
        addEventListener(rm.menuItems.music[0], "click", () => {
            Solitude.musicToggle();
            rm.hideRightMenu();
        });
        addEventListener(rm.menuItems.music[1], "click", () => {
            document.querySelector("meting-js").aplayer.skipBack();
            rm.hideRightMenu();
        });
        addEventListener(rm.menuItems.music[2], "click", () => {
            document.querySelector("meting-js").aplayer.skipForward();
            rm.hideRightMenu();
        });
        addEventListener(rm.menuItems.music[3], "click", () => {
            const title = Array.from(document.querySelectorAll(".aplayer-title")).map(e => e.innerText)[0];
            rm.copyText(title);
        });
    }

    addEventListener(rm.menuItems.copy, "click", () => {
        if (Solitude.config.copyright && selectTextNow.length > Solitude.config.right_menu.limit) {
            selectTextNow += `\n\n${Solitude.config.right_menu.author}\n${Solitude.config.right_menu.link}${window.location.href}\n${Solitude.config.right_menu.source}\n${Solitude.config.right_menu.info}`;
        }
        rm.copyText(selectTextNow);
    });

    if (Solitude.saveToLocal.get("commentBarrageSwitch") !== null) {
        rm.menuItems.barrage && rm.barrage(!Solitude.saveToLocal.get("commentBarrageSwitch"));
    }

    addEventListener(rm.menuItems.paste, "click", () => rm.pasteText() && rm.hideRightMenu());
    // ★ 同上：判据改成「菜单项是否存在」，不再用 Solitude.config.comment（那是弹幕配置）。
    //   这里**再取一次 DOM**（而不是复用模块顶部缓存的 rm.menuItems.comment）：
    //   PJAX 整块替换过 DOM 后，旧引用会指向已被移除的节点。
    //   引用内容优先用「正文图片的 Markdown」（见上面的 isPostImage），
    //   没有图片目标时才退回选中的文字。
    const commentItem = document.getElementById("menu-commenttext") || rm.menuItems.comment;
    if (commentItem) {
        addEventListener(commentItem, "click", () => {
            const value = rm.quoteText || selectTextNow || "";
            rm.hideRightMenu();
            if (value) Solitude.toTalk(value);
        });
        // 首帧就藏起来：不设的话它会以 CSS 默认的 flex 露在菜单里（用户看到「它一直在」）。
        if (!commentItem.style.display) commentItem.style.display = "none";
    }
    addEventListener(rm.menuItems.new, "click", () => window.open(rm.domhref) && rm.hideRightMenu());
    addEventListener(rm.menuItems.downloadImg, "click", () => rm.downloadImage() && rm.hideRightMenu());
    addEventListener(rm.menuItems.copyImg, "click", () => rm.copyImage() && rm.hideRightMenu());
    addEventListener(rm.menuItems.copyLink, "click", () => rm.copyText(rm.domhref) && rm.hideRightMenu());
})();
