# -*- coding: utf-8 -*-
"""v1.14.2: 新增「流畅模式」（低配自动开启 + 实测掉帧自动降级 + 主题菜单手动开关），关闭毛玻璃与重型生日特效"""
import io, json, datetime, re

PAGES = ['index.html', 'en/index.html', 'ja/index.html', 'zh-hant/index.html',
         'staff/index.html', 'en/staff/index.html', 'ja/staff/index.html', 'zh-hant/staff/index.html',
         'zerotime/index.html', 'en/zerotime/index.html', 'ja/zerotime/index.html', 'zh-hant/zerotime/index.html']

EARLY = '''<!-- PERF LITE EARLY v1 -->
<script>
(function () {
  var mode = 'auto';
  try { mode = localStorage.getItem('umisamu-perf') || 'auto'; } catch (e) {}
  var lite = false;
  if (mode === 'lite') lite = true;
  else if (mode !== 'full') {
    var ua = navigator.userAgent || '';
    var cores = navigator.hardwareConcurrency || 0;
    var mem = navigator.deviceMemory || 0;
    var cm = ua.match(/Chrome\\/(\\d+)/);
    var oldChrome = !!(cm && parseInt(cm[1], 10) < 60);
    var ie = /MSIE |Trident\\//.test(ua);
    var reduceSys = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    if (ie || oldChrome || (cores > 0 && cores <= 4) || (mem > 0 && mem <= 4) || reduceSys) lite = true;
  }
  if (lite) document.documentElement.setAttribute('data-perf', 'lite');
})();
</script>
<!-- /PERF LITE EARLY v1 -->
</head>'''

BTN_HTML = '<button class="theme-opt" type="button" id="perfModeBtn" role="menuitemcheckbox" aria-checked="false"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M13 2L3 14h8l-1 8 10-12h-8l1-8z"/></svg><span id="perfModeLabel">流畅模式</span><svg class="check" viewBox="0 0 24 24" aria-hidden="true"><path d="M20 6L9 17l-5-5"/></svg></button>'

MODULE = '''<!-- PERF LITE v1 -->
<style id="perf-lite-css">
#perfModeBtn .check{opacity:0}
#perfModeBtn.on .check{opacity:1}
html[data-perf="lite"] *,html[data-perf="lite"] *::before,html[data-perf="lite"] *::after{-webkit-backdrop-filter:none !important;backdrop-filter:none !important}
html[data-perf="lite"] .hero-aurora,html[data-perf="lite"] .bday-confetti,html[data-perf="lite"] .bday-balloon,html[data-perf="lite"] .bday-spark,html[data-perf="lite"] .bday-fx,html[data-perf="lite"] #splash{display:none !important}
html[data-perf="lite"] .cover .disc,html[data-perf="lite"] .bday-bar::after,html[data-perf="lite"] .bday-bar svg{animation:none !important}
html[data-perf="lite"] .reveal{transition:none !important}
html[data-perf="lite"] html,html[data-perf="lite"] body{scroll-behavior:auto}
</style>
<script>
(function () {
  var root = document.documentElement;
  var L = {
    zh: '流畅模式',
    en: 'Smooth mode',
    ja: '軽量モード',
    'zh-hant': '流暢模式'
  };
  function lang() {
    var l = String(root.lang || window.__currentLang || 'zh').toLowerCase();
    if (l.indexOf('ja') === 0) return 'ja';
    if (l.indexOf('en') === 0) return 'en';
    if (l.indexOf('zh-hant') === 0 || l === 'zh-tw' || l === 'zh-hk') return 'zh-hant';
    return 'zh';
  }
  function label() {
    var el = document.getElementById('perfModeLabel');
    if (el) el.textContent = L[lang()] || L.zh;
  }
  function isLite() { return root.getAttribute('data-perf') === 'lite'; }
  function apply(on) {
    if (on) root.setAttribute('data-perf', 'lite');
    else root.removeAttribute('data-perf');
    var b = document.getElementById('perfModeBtn');
    if (b) {
      if (on) b.className = b.className.indexOf(' on') === -1 ? b.className + ' on' : b.className;
      else b.className = b.className.replace(/\\s+on\\b/g, '');
      b.setAttribute('aria-checked', on ? 'true' : 'false');
    }
    label();
  }
  window.__perfText = label;
  apply(isLite());

  var btn = document.getElementById('perfModeBtn');
  if (btn && btn.addEventListener) {
    btn.addEventListener('click', function (e) {
      if (e && e.stopPropagation) e.stopPropagation();
      var next = !isLite();
      try { localStorage.setItem('umisamu-perf', next ? 'lite' : 'full'); } catch (err) {}
      apply(next);
    });
  }

  if (document.addEventListener) {
    document.addEventListener('click', function (e) {
      var t = e.target;
      while (t && t !== document) {
        if (t.className && typeof t.className === 'string' && t.className.indexOf('lang-item') !== -1) {
          setTimeout(label, 60);
          return;
        }
        t = t.parentNode;
      }
    }, false);
  }
  if (window.MutationObserver) {
    try {
      new MutationObserver(function () { label(); }).observe(root, { attributes: true, attributeFilter: ['lang'] });
    } catch (e) {}
  }

  // 自动模式下：实测首屏前 2.4 秒（特效最重时段）平均帧率，低于 25 FPS 判定卡顿并自动切流畅模式
  var saved = null;
  try { saved = localStorage.getItem('umisamu-perf'); } catch (e) {}
  if (!saved && !isLite() && window.requestAnimationFrame) {
    var t0 = 0, frames = 0, done = false;
    var tick = function (now) {
      if (done) return;
      if (!t0) t0 = now;
      frames++;
      if (now - t0 < 2400) { window.requestAnimationFrame(tick); return; }
      done = true;
      var fps = frames * 1000 / (now - t0);
      if (fps > 0 && fps < 25) {
        try { localStorage.setItem('umisamu-perf', 'lite'); } catch (e) {}
        apply(true);
      }
    };
    window.requestAnimationFrame(tick);
  }
})();
</script>
<!-- /PERF LITE v1 -->
</body>'''

for f in PAGES:
    s = io.open(f, encoding='utf-8').read()
    assert 'PERF LITE EARLY v1' not in s, f + ' 已打过补丁'

    # 1. head 早期检测
    assert s.count('</head>') == 1, f
    s = s.replace('</head>', EARLY, 1)

    # 2. 生日 REDUCE 加流畅模式判断
    old_r = "var REDUCE = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);"
    new_r = "var REDUCE = document.documentElement.getAttribute('data-perf') === 'lite' || !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);"
    assert s.count(old_r) == 1, f + ' REDUCE'
    s = s.replace(old_r, new_r, 1)

    # 3. classic 按钮后插流畅模式按钮
    m = re.search(r'<button class="theme-opt" data-uimode="classic"[\s\S]*?</button>', s)
    assert m, f + ' classic 按钮未找到'
    pos = m.end()
    s = s[:pos] + BTN_HTML + s[pos:]

    # 4. body 尾模块
    assert s.count('</body>') == 1, f
    s = s.replace('</body>', MODULE, 1)

    # 5. 版本号
    assert s.count('v1.14.1 · 2027.01.01') == 1, f + ' 版本号'
    s = s.replace('v1.14.1 · 2027.01.01', 'v1.14.2 · 2027.01.01', 1)

    io.open(f, 'w', encoding='utf-8').write(s)
print('12 页补丁完成')

p = 'data/ann.json'
d = json.load(io.open(p, encoding='utf-8'))
new = {"version": "v1.14.2", "date": "2027.01.01", "text": {
    "zh": "新增「流畅模式」：低配电脑自动开启（也可在右上角主题菜单手动开关），关闭毛玻璃模糊、自动烟花与飘动彩纸气球，低配设备浏览不再卡顿",
    "en": "New Smooth mode: auto-enables on low-end devices (or toggle in the theme menu). Disables heavy blur, fireworks and floating decorations to stop lag",
    "ja": "「軽量モード」を追加：低スペックPCでは自動で有効になり（テーマメニューで手動切替も可）、ブラーや花火・紙吹雪をオフにしてカクつきを防止します",
    "zh-hant": "新增「流暢模式」：低配電腦自動開啟（也可在右上角主題選單手動開關），關閉毛玻璃模糊、自動煙花與飄動彩紙氣球，低配裝置瀏覽不再卡頓"}, "href": ""}
d['announcements'] = [new] + [a for a in d['announcements'] if a['version'] != 'v1.14.2']
d['updated'] = datetime.date.today().isoformat()
io.open(p, 'w', encoding='utf-8').write(json.dumps(d, ensure_ascii=False, indent=2) + '\n')
print('公告 v1.14.2 OK')
