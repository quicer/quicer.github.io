// ============================================================
// Liquid Glass — SVG displacement filter (edge-refraction variant)
// Based on https://github.com/shuding/liquid-glass by Shu Ding
// Adapted for Solitude / Aether Hexo theme
//
// 原理：用 Canvas 基于「贴合元素边框」的圆角矩形 SDF 生成位移贴图，
// 通过 SVG feDisplacementMap 让元素后方内容产生透镜折射。
// 关键差异（相对 shuding 原版的小中心透镜）：
//   位移只集中在元素「边框附近的薄带」，内部(dist < -band)保持 0 位移，
//   即 —— 边缘折射，中间清晰无折射。
// 升级 --glass-blur 变量为 url(#liquid-glass) + blur + saturate 组合。
// 若 JS 未加载或浏览器不支持，CSS 变量回退到 blur+saturate（普通毛玻璃）。
// ============================================================

(function () {
  'use strict';

  var FILTER_ID = 'liquid-glass';
  var SVG_ID = 'lg-svg-defs';
  var MAP_SIZE = 256;
  // 边框折射强度：位移贴图中边框带的最大位移（objectBoundingBox 单位 = 元素比例）
  var SCALE = 0.12;
  // 折射环贴合元素边框的圆角半径（归一化，相对元素半边 0.5）
  var CORNER = 0.08;
  // 折射环厚度：SDF 中 dist ∈ [-band, 0] 的薄带产生折射，内部保持清晰
  var BAND = 0.05;

  // ---- 数学工具 ----
  function smoothStep(a, b, t) {
    t = Math.max(0, Math.min(1, (t - a) / (b - a)));
    return t * t * (3 - 2 * t);
  }

  function vecLen(x, y) {
    return Math.sqrt(x * x + y * y);
  }

  // 圆角矩形有向距离场（Signed Distance Field）
  // 返回值：负数=矩形内部，正数=矩形外部
  function roundedRectSDF(x, y, w, h, r) {
    var qx = Math.abs(x) - w + r;
    var qy = Math.abs(y) - h + r;
    return Math.min(Math.max(qx, qy), 0) + vecLen(Math.max(qx, 0), Math.max(qy, 0)) - r;
  }

  // ---- 生成位移贴图 ----
  // 在 Canvas 上逐像素计算 SDF 位移，编码到 R/G 通道（128=无位移）
  // 几何参数完全照搬 shuding 原版：(0.3, 0.2, 0.6)
  function generateDisplacementMap() {
    var w = MAP_SIZE;
    var h = MAP_SIZE;
    var canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    var ctx = canvas.getContext('2d');
    var data = new Uint8ClampedArray(w * h * 4);
    var raw = new Float32Array(w * h * 2);
    var maxScale = 0;

    for (var p = 0; p < w * h; p++) {
      var px = p % w;
      var py = (p - px) / w;
      // 归一化坐标，以中心为原点，范围约 [-0.5, 0.5]
      var ix = px / w - 0.5;
      var iy = py / h - 0.5;

      // 贴合元素边框的圆角矩形 SDF（边框正好落在元素边缘）
      var halfW = 0.5 - CORNER;
      var halfH = 0.5 - CORNER;
      var dist = roundedRectSDF(ix, iy, halfW, halfH, CORNER);

      // 边缘折射：内部(dist < -BAND)位移=0 → 清晰无折射；
      // 边框薄带(dist ≈ 0)位移最大 → 折射；外部被元素圆角裁剪。
      // smoothStep(0, -BAND, dist)：dist≤-BAND→1(无位移)，dist≥0→0(最大位移)
      var disp = smoothStep(0, -BAND, dist);
      var scaled = smoothStep(0, 1, disp);

      // 计算位移后的 UV 坐标（内部 scaled=1 → 无偏移；边框 scaled=0 → 最大偏移）
      var newU = ix * scaled + 0.5;
      var newV = iy * scaled + 0.5;
      var dx = newU * w - px;
      var dy = newV * h - py;

      if (Math.abs(dx) > maxScale) maxScale = Math.abs(dx);
      if (Math.abs(dy) > maxScale) maxScale = Math.abs(dy);
      raw[p * 2] = dx;
      raw[p * 2 + 1] = dy;
    }

    // 归一化到 0-255（128 = 无位移）
    maxScale = Math.max(maxScale, 1) * 0.5;
    for (var j = 0; j < data.length; j += 4) {
      var k = (j / 4) * 2;
      data[j] = Math.round((raw[k] / maxScale + 0.5) * 255);
      data[j + 1] = Math.round((raw[k + 1] / maxScale + 0.5) * 255);
      data[j + 2] = 0;
      data[j + 3] = 255;
    }

    ctx.putImageData(new ImageData(data, w, h), 0, 0);
    return { url: canvas.toDataURL(), maxScale: maxScale };
  }

  // ---- 注入 SVG 滤镜到 DOM ----
  function injectSVGFilter() {
    if (document.getElementById(SVG_ID)) {
      activateFilter();
      return;
    }

    var svgNS = 'http://www.w3.org/2000/svg';
    var svg = document.createElementNS(svgNS, 'svg');
    svg.id = SVG_ID;
    svg.setAttribute('xmlns', svgNS);
    svg.setAttribute('aria-hidden', 'true');
    svg.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden;pointer-events:none;';

    var result = generateDisplacementMap();

    var filter = document.createElementNS(svgNS, 'filter');
    filter.setAttribute('id', FILTER_ID);
    // objectBoundingBox 模式：filter 区域随元素自动缩放，避免 resize 时重建
    filter.setAttribute('filterUnits', 'objectBoundingBox');
    filter.setAttribute('primitiveUnits', 'objectBoundingBox');
    filter.setAttribute('colorInterpolationFilters', 'sRGB');
    filter.setAttribute('x', '0%');
    filter.setAttribute('y', '0%');
    filter.setAttribute('width', '100%');
    filter.setAttribute('height', '100%');

    // feImage：引用 SDF 位移贴图，拉伸填充整个滤镜区域
    var feImage = document.createElementNS(svgNS, 'feImage');
    feImage.setAttribute('id', 'lg-map');
    feImage.setAttribute('x', '0%');
    feImage.setAttribute('y', '0%');
    feImage.setAttribute('width', '100%');
    feImage.setAttribute('height', '100%');
    feImage.setAttribute('preserveAspectRatio', 'none');
    feImage.setAttribute('result', 'map');
    feImage.setAttribute('href', result.url);
    feImage.setAttributeNS('http://www.w3.org/1999/xlink', 'href', result.url);

    // feDisplacementMap：用位移贴图扭曲元素后方的背景内容
    // SourceGraphic 在 backdrop-filter 上下文中是元素后方的图像
    // scale 在 objectBoundingBox 模式下是元素短边的比例
    var feDisp = document.createElementNS(svgNS, 'feDisplacementMap');
    feDisp.setAttribute('in', 'SourceGraphic');
    feDisp.setAttribute('in2', 'map');
    feDisp.setAttribute('xChannelSelector', 'R');
    feDisp.setAttribute('yChannelSelector', 'G');
    feDisp.setAttribute('scale', SCALE.toString());

    filter.appendChild(feImage);
    filter.appendChild(feDisp);
    svg.appendChild(filter);
    document.body.appendChild(svg);

    activateFilter();

    // 调试日志：用户可在控制台确认已加载
    if (window.console && console.log) {
      console.log('[liquid-glass] filter injected, maxScale=' + result.maxScale.toFixed(2) + ', scale=' + SCALE);
    }
  }

  // ---- 升级 CSS 变量 ----
  // 把 --glass-blur 从普通 blur+saturate 升级为带 SVG 位移滤镜的版本
  // 精简滤镜链：去掉 contrast/brightness（逐像素开销大、视觉增益小）
  // 只保留 displacement + blur + saturate 三个，性能友好
  function activateFilter() {
    var backdrop = 'url(#' + FILTER_ID + ') blur(6px) saturate(1.5)';
    document.documentElement.style.setProperty('--glass-blur', backdrop);
  }

  // ---- 初始化 ----
  function init() {
    requestAnimationFrame(injectSVGFilter);
    initMenuBackdropFix();
    initNavDropdowns();
  }

  // ---- 中间 nav 下拉菜单 ----
  // 关键动作：把 #menus-dropdowns 提升为 <body> 的直属子节点。
  // 它在模板里位于 #menus 内，而 #menus 有 transform: translateZ(0)，
  // .menus_items 有 backdrop-filter —— 两者都会创建 backdrop root 并劫持
  // 后代 fixed 定位的参考系，导致下拉的 backdrop-filter 失效、定位错乱。
  // 提到 body 后：fixed 参考真实 viewport，backdrop-filter 直接模糊真实页面背景。
  // 对应 CSS 写在 header.styl 顶层（#menus-dropdowns，不带 #nav 前缀）。
  function initNavDropdowns() {
    var menus = document.getElementById('menus');
    if (!menus) return;

    // 优先取模板里新渲染的那个；PJAX 切页后 body 下可能残留上一份，先清掉避免重复。
    var dropdowns = menus.querySelector('#menus-dropdowns');
    if (dropdowns) {
      var stale = document.querySelectorAll('body > #menus-dropdowns');
      for (var s = 0; s < stale.length; s++) {
        if (stale[s] !== dropdowns) stale[s].parentNode.removeChild(stale[s]);
      }
      document.body.appendChild(dropdowns);
    } else {
      dropdowns = document.querySelector('body > #menus-dropdowns');
    }
    if (!dropdowns) return;

    var pages = menus.querySelectorAll('.menus_item .site-page[data-menu]');
    var dropEls = dropdowns.querySelectorAll('.menus_dropdown');
    if (!pages.length || !dropEls.length) return;

    var timers = new WeakMap();
    var CLOSE_DELAY = 90;
    var openPairs = [];
    // 胶囊「放大」系数：.menus_items:hover / .menu-open 会 transform: scale(1.06)
    // （见 glass.styl）。下拉挂在 body 上不随胶囊缩放，需要按这个系数预测终态位置。
    var NAV_PILL_SCALE = 1.06;
    // 是否有下拉处于展开状态。用于让 scroll 处理函数在没有展开项时 O(1) 直接返回，
    // 避免每次滚动（含侧边栏标签横向滚动等捕获到的 scroll）都做一遍 DOM 查询。
    var navDropOpen = false;

    function findDrop(label) {
      for (var i = 0; i < dropEls.length; i++) {
        if (dropEls[i].getAttribute('data-menu') === label) return dropEls[i];
      }
      return null;
    }

    // 读取元素当前的缩放系数。取 computed transform 矩阵：
    // 过渡进行中读到的就是"当前插值值"，正好是我们要的基准。
    function currentScale(el) {
      var tr = window.getComputedStyle(el).transform;
      if (!tr || tr === 'none') return 1;
      var m = tr.match(/matrix(3d)?\(([^)]+)\)/);
      if (!m) return 1;
      var v = m[2].split(',');
      var s = m[1]
        ? Math.sqrt(Number(v[0]) * Number(v[0]) + Number(v[1]) * Number(v[1]))
        : Math.abs(Number(v[0]));
      return s > 0 && isFinite(s) ? s : 1;
    }

    // fixed 定位：用触发项 a.site-page 的实时 viewport 坐标。
    // 用触发项（而非 .menus_item 包装）作锚点，让下拉精确居中在菜单文字下方，
    // 避免 .menus_item 比 a 宽导致的几个像素偏移。水平居中由 CSS translateX(-50%) 完成。
    //
    // ★ 关键：菜单展开时胶囊会放大到 NAV_PILL_SCALE，锚点文字随之往外挪几像素。
    //   旧实现用 requestAnimationFrame 每帧追锚点 —— 最终能对齐，但面板在展开的
    //   .35s 里一直横向漂移，观感就是「hover 之后慢半拍/有延迟」。
    //   现在直接按缩放系数一次性预测终态位置：面板一出现就落在最终位置不再移动，
    //   胶囊放大动画自己长出来，视觉和上游仓库（下拉是菜单项子节点、天然跟着缩放）
    //   一致，但不漂移。
    //   ⚠️ 目标缩放要用 max(当前, 1.06) 而不是无脑乘 1.06：
    //      鼠标已经悬停在菜单行上时 `:hover` 早就把胶囊放到 1.06 了，
    //      这时若再乘一遍会多偏几个像素，而且此时不会有 transform 过渡 →
    //      transitionend 兜底也不会触发，错位就留在那儿了。
    function positionDrop(drop, anchor, container) {
      var r = anchor.getBoundingClientRect();
      var left = r.left;
      var top = r.top;
      var width = r.width;
      var height = r.height;

      if (container && container.classList.contains('menu-open')) {
        var cur = currentScale(container);
        var target = Math.max(cur, NAV_PILL_SCALE);
        var cr = container.getBoundingClientRect();
        var cx = cr.left + cr.width / 2;
        var cy = cr.top + cr.height / 2;
        // 锚点中心先换算回「未缩放」坐标，再按目标缩放投回去
        var ux = (left + width / 2 - cx) / cur;
        var uy = (top + height / 2 - cy) / cur;
        width = (width / cur) * target;
        height = (height / cur) * target;
        left = cx + ux * target - width / 2;
        top = cy + uy * target - height / 2;
      }

      drop.style.left = (left + width / 2) + 'px';
      drop.style.top = (top + height + 8) + 'px';
    }

    // 清除所有菜单项的高亮（保证任意时刻中间 nav 只有 1 个底色高亮）。
    // 根因：从项 A 快速移到项 B 时，A 的 hide() 有 CLOSE_DELAY(90ms) 延迟才移除 active，
    // 而 B 的 show() 立即加 active，二者重叠窗口内会出现"多个高亮"。每次 show 前置清可彻底杜绝。
    function clearAllNavActive() {
      for (var i = 0; i < dropEls.length; i++) {
        if (dropEls[i]._navItem) dropEls[i]._navItem.classList.remove('nav-item-active');
      }
    }

    function show(drop, anchor) {
      var t = timers.get(drop);
      if (t) { clearTimeout(t); timers.delete(drop); }

      var container = drop._navContainer;
      if (container && !container.classList.contains('menu-open')) {
        container.classList.add('menu-open'); // 触发 CSS 胶囊放大
        // 放大过渡结束后再精确校正一次（预测值理论上已命中；这里兜住
        // 其它状态锁定胶囊缩放的边界情况）。
        if (container._dropSnap) container.removeEventListener('transitionend', container._dropSnap);
        container._dropSnap = function (e) {
          if (e && e.propertyName !== 'transform') return;
          container.removeEventListener('transitionend', container._dropSnap);
          container._dropSnap = null;
          positionDrop(drop, anchor, container);
        };
        container.addEventListener('transitionend', container._dropSnap);
      }

      // 一次性定位到终态（不追帧、不漂移），再加 .show 触发展开动画。
      positionDrop(drop, anchor, container);

      drop.classList.add('show');
      navDropOpen = true;
      // 下拉展开期间：保持触发项高亮（即使鼠标已移到 body 级的下拉面板上，
      // 触发项的 :hover 已丢失，用该类等效维持换色高亮，直到下拉收起才移除）。
      // 先清除其它项残留高亮，确保任意时刻只有当前项 1 个高亮（避免快速切换时的多高亮重叠）。
      clearAllNavActive();
      if (drop._navItem) drop._navItem.classList.add('nav-item-active');
    }

    // 鼠标移到下拉面板自身：仅保持展开、取消收起计时，绝不重新定位（避免胶囊缩放导致的跳动）
    function keepOpen(drop) {
      var t = timers.get(drop);
      if (t) { clearTimeout(t); timers.delete(drop); }
      drop.classList.add('show');
      navDropOpen = true;
    }

    function hide(drop) {
      var t = timers.get(drop);
      if (t) clearTimeout(t);
      timers.set(drop, setTimeout(function () {
        drop.classList.remove('show');
        if (drop._navItem) drop._navItem.classList.remove('nav-item-active');
        var c = drop._navContainer;
        // 移除还没等到 transitionend 的定位校正监听，避免它对已收起的面板生效
        if (c && c._dropSnap) {
          c.removeEventListener('transitionend', c._dropSnap);
          c._dropSnap = null;
        }
        // 该容器下若没有其它展开的下拉，才解除 menu-open，让胶囊缩放平滑还原
        var anyShown = dropdowns.querySelector('.menus_dropdown.show');
        if (!anyShown) {
          navDropOpen = false;
          if (c) c.classList.remove('menu-open');
        }
      }, CLOSE_DELAY));
    }

    // 滚动时直接收起所有下拉（而不是重新定位），避免下滑后下拉悬浮在内容上方
    // 无展开项时立刻返回：本函数挂在 window 的 capture 阶段，页面滚动、
    // 侧边栏标签横向滚动、首页轮播横向滚动都会命中，加状态位后常规滚动零开销。
    function hideAllOnScroll() {
      if (!navDropOpen) return;
      navDropOpen = false;
      for (var i = 0; i < dropEls.length; i++) {
        dropEls[i].classList.remove('show');
        if (dropEls[i]._navItem) dropEls[i]._navItem.classList.remove('nav-item-active');
      }
      var containers = document.querySelectorAll('.menus_items.menu-open');
      for (var i = 0; i < containers.length; i++) {
        containers[i].classList.remove('menu-open');
      }
    }

    for (var p = 0; p < pages.length; p++) {
      (function (page) {
        var item = page.parentElement;
        var drop = findDrop(page.getAttribute('data-menu'));
        if (!drop) return;
        drop._navContainer = page.closest('.menus_items');
        drop._navItem = item;
        openPairs.push({ anchor: page, drop: drop });
        // PJAX 切页时 nav 常不被替换，init 会再次执行；用标记避免事件重复叠加。
        if (item.dataset.navDropBound === '1') return;
        item.dataset.navDropBound = '1';
        item.addEventListener('mouseenter', function () { show(drop, page); });
        item.addEventListener('mouseleave', function () { hide(drop); });
        drop.addEventListener('mouseenter', function () { keepOpen(drop); });
        drop.addEventListener('mouseleave', function () { hide(drop); });
      })(pages[p]);
    }

    // resize 时重定位；scroll 时直接收起（用户要求下滑即消失）
    function repositionShown() {
      for (var i = 0; i < openPairs.length; i++) {
        if (openPairs[i].drop.classList.contains('show')) {
          positionDrop(openPairs[i].drop, openPairs[i].anchor, openPairs[i].drop._navContainer);
        }
      }
    }

    if (window.__navDropdownBound !== true) {
      window.__navDropdownBound = true;
      window.addEventListener('resize', repositionShown);
      window.addEventListener('scroll', hideAllOnScroll, { passive: true, capture: true });
    }
  }

  // ---- 左侧返回菜单：改为 position: fixed 并动态定位 ----
  // .back-menu-list-groups 已从 #blog_name 内部移出（见 nav.pug），成为 #nav-group 的兄弟元素。
  // 这样它的 position: fixed 直接参考 viewport，不会被 #blog_name 的 backdrop-filter / transform
  // 限制，其 backdrop-filter 才能和 nav 胶囊一样直接模糊真实页面背景，做出完全一致的液态玻璃。
  // top/left 由 JS 根据 #blog_name 胶囊的 viewport 位置实时计算；展开/收起通过 .show 类控制，
  // 并保留「鼠标移开后延迟收起」逻辑。
  function initMenuBackdropFix() {
    var blogName = document.getElementById('blog_name');
    var backHome = document.querySelector('.back-home-button');
    var menu = document.querySelector('.back-menu-list-groups');
    if (!blogName || !backHome || !menu) return;

    // 防重入：PJAX 切页后 init 会被重复执行（pjax:success/complete），
    // 若不拦截会在同一元素上叠加多套 mouseenter/mouseleave 监听器，
    // 各闭包持有独立的 closeTimer。旧闭包绑定的 menu 若被替换（DOM 移除），
    // 其 menu.mouseenter 永远不会触发 → 旧 closeTimer 无法被 clear →
    // 280ms 后旧闭包把当前 backHome 的 .menu-open 移除，造成
    // 「鼠标移开图标进入下拉菜单后高亮短暂出现又消失」。
    // 用 dataset 标记，重复 init 时先解绑旧监听再重绑。
    if (backHome.dataset.menuBackBound === '1') {
      backHome.removeEventListener('mouseenter', backHome.__openMenu);
      backHome.removeEventListener('mouseleave', backHome.__closeMenu);
      menu.removeEventListener('mouseenter', backHome.__openMenu);
      menu.removeEventListener('mouseleave', backHome.__closeMenu);
    }

    var closeTimer = null;
    // 「从按钮滑进菜单」的过渡保护延迟：鼠标离开按钮但下一刻落在下拉菜单上，
    // 给 280ms 让 entered 事件有机会取消收起，避免间隙/时序导致菜单闪关。
    var CLOSE_DELAY = 280;
    // 「真正离开」立即收起：鼠标直接移开、既没进菜单也没回按钮，高亮应无延迟消失。
    var IMMEDIATE = 0;

    // 菜单位置已完全由 CSS（position:absolute 相对 #nav-group）控制，JS 只负责切换 .show 类。
    // 这样即使旧版 JS 被缓存，也不会用 inline style 覆盖 CSS 定位，避免反复错位。
    var openMenu = function () {
      if (closeTimer) { clearTimeout(closeTimer); closeTimer = null; }
      backHome.classList.add('menu-open');
      blogName.classList.add('menu-open');
      menu.classList.add('show');
    };

    // 判断 relatedTarget 是否落在「图标 ∪ 菜单」区域内（含两者后代）。
    // 用于 mouseout 时区分「在图标与菜单之间移动（不该收起）」与「真正离开（该收起）」。
    var withinGroup = function (node) {
      return node && (node === backHome || node === menu || backHome.contains(node) || menu.contains(node));
    };

    var scheduleCloseMenu = function (e) {
      // 若鼠标只是从图标移到菜单（或反之），relatedTarget 仍在组内 → 不收起，直接返回。
      if (e && withinGroup(e.relatedTarget)) return;
      if (closeTimer) clearTimeout(closeTimer);
      // 区分「直接离开（无 relatedTarget 或落在组外）」与「滑向菜单（已在组内被拦截）」：
      // 直接离开用 IMMEDIATE，高亮无延迟消失；滑向菜单的过渡已在组内拦截，不会走到这里。
      closeTimer = setTimeout(function () {
        backHome.classList.remove('menu-open');
        blogName.classList.remove('menu-open');
        menu.classList.remove('show');
        closeTimer = null;
      }, IMMEDIATE);
    };

    backHome.__openMenu = openMenu;
    backHome.__closeMenu = scheduleCloseMenu;
    backHome.dataset.menuBackBound = '1';

    // 用 mouseenter 展开；用 mouseout（带 relatedTarget 判断）收起，
    // 取代 mouseleave——这样「图标 ↔ 菜单」之间移动不会触发收起计时，
    // 彻底消除间隙/时序导致的误收起（高亮短暂出现又消失）。
    backHome.addEventListener('mouseenter', openMenu);
    backHome.addEventListener('mouseout', scheduleCloseMenu);
    menu.addEventListener('mouseenter', openMenu);
    menu.addEventListener('mouseout', scheduleCloseMenu);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  // PJAX 兼容：页面切换后重新注入（如果被清理）
  document.addEventListener('pjax:success', init);
  document.addEventListener('pjax:complete', init);

  // 公开 API（方便调试）
  window.liquidGlass = {
    init: init,
    refresh: injectSVGFilter,
    destroy: function () {
      var svg = document.getElementById(SVG_ID);
      if (svg) svg.remove();
      document.documentElement.style.removeProperty('--glass-blur');
    }
  };
})();
