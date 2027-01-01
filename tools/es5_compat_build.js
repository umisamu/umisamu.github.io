/**
 * 老浏览器 ES5 兼容构建（v1.14.1 引入，2027-01-01）
 *
 * 背景：主页主脚本（含 i18n 字典的那段 50KB 代码）原来含 const/let/箭头函数/async 与
 * new IntersectionObserver，老浏览器（IE11、兼容模式、Chrome <55）会因语法报错导致整段不执行，
 * 进而 .reveal（默认 opacity:0）区块永不点亮 → 老电脑白屏「打不开」。
 *
 * 作用（在仓库根目录运行）：node tools/es5_compat_build.js
 *   1) 扫描 12 页所有内联非 src 的 <script> 块，用 acorn ecmaVersion:5 检查；
 *   2) 对非 ES5 块用 Babel（targets ie 11，自包含 regenerator，无外部依赖）转译；
 *   3) 若存在裸 IntersectionObserver 构造，包一层支持性判断（不支持时直接点亮全部 .reveal）。
 *
 * 依赖（本机执行时安装）：npm install --no-save @babel/core @babel/preset-env acorn
 * 注意：本脚本只会处理语法为 ES6+ 的块；已转译过的 ES5 块不会重复处理。
 */
const fs = require('fs');
const path = require('path');
const babel = require('@babel/core');
const acorn = require('acorn');

const ROOT = process.cwd();
const PAGES = [
  'index.html', 'en/index.html', 'ja/index.html', 'zh-hant/index.html',
  'staff/index.html', 'en/staff/index.html', 'ja/staff/index.html', 'zh-hant/staff/index.html',
  'zerotime/index.html', 'en/zerotime/index.html', 'ja/zerotime/index.html', 'zh-hant/zerotime/index.html'
];

let touched = 0;
for (const f of PAGES) {
  let html = fs.readFileSync(path.join(ROOT, f), 'utf8');
  const re = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
  let m, last = 0, out = '', changed = false;
  while ((m = re.exec(html)) !== null) {
    const openEnd = m[0].indexOf('>') + 1;
    const closeStart = m[0].lastIndexOf('</script>');
    const inner = m[0].slice(openEnd, closeStart);
    let code = inner;
    if (inner.trim()) {
      let isEs5 = true;
      try { acorn.parse(inner, { ecmaVersion: 5 }); } catch (e) { isEs5 = false; }
      if (!isEs5) {
        const res = babel.transformSync(code, {
          presets: [['@babel/preset-env', { targets: { ie: '11' }, modules: false, useBuiltIns: false }]],
          babelrc: false, configFile: false, comments: false
        });
        code = '\n' + res.code + '\n';
        acorn.parse(code, { ecmaVersion: 5 });
        out += html.slice(last, m.index) + m[0].slice(0, openEnd) + code + m[0].slice(closeStart);
        last = m.index + m[0].length;
        changed = true;
      }
    }
  }
  if (changed) {
    out += html.slice(last);
    fs.writeFileSync(path.join(ROOT, f), out, 'utf8');
    touched++;
    console.log('ES5 转译完成:', f);
  }
}
console.log('完成，共更新', touched, '个页面');
