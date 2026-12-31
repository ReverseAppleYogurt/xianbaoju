import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

// 灯箱缩放契约（源码文本断言，删掉对应实现即红）：
// 打开/切图/关闭都回到 zoom=1 的 fit 屏 = 默认最小，放大只通过显式按钮或点击。
// 1) 存在「放大」「缩小」两个按钮，步进 0.5、clamp 到 [1, 4]。
// 2) 图片点击在放大与还原之间切换：未放大 → 双倍放大（上限 4），已放大 → 回 fit 屏。
// 3) 按钮缩放回到 fit 屏（<=1.01）时平移归零。
// 4) 拖拽误触防护：suppressClick 在图片 click 里被消费。
test("灯箱有放大/缩小按钮，步进 0.5 且 clamp 到 [1,4]", () => {
  const src = fs.readFileSync(
    path.join(process.cwd(), "src", "components", "post-gallery.tsx"),
    "utf8"
  );

  // 统一缩放入口 handleZoom：clamp 下限 1、上限 4（＋/－ 互换 min/max 必红）
  assert.match(src, /const next = Math\.min\(4, Math\.max\(1, zoom \+ delta\)\)/);

  // 两个按钮挂在独立的 .lightbox-zoom 容器里（不混进切图 nav 组）
  assert.match(src, /className="lightbox-zoom"/);
  assert.match(src, /aria-label="放大"/);
  assert.match(src, /aria-label="缩小"/);
  const zoomIn = src.indexOf('aria-label="放大"');
  const zoomOut = src.indexOf('aria-label="缩小"');
  assert.ok(zoomIn > -1 && zoomOut > zoomIn, "放大/缩小按钮必须都在");
  // 按钮分别步进 +0.5 / -0.5
  assert.match(src, /onClick=\{\(\) => handleZoom\(0\.5\)\}/);
  assert.match(src, /onClick=\{\(\) => handleZoom\(-0\.5\)\}/);
});

test("图片点击在放大与还原之间切换（未放大 *2、已放大回 fit 屏）", () => {
  const src = fs.readFileSync(
    path.join(process.cwd(), "src", "components", "post-gallery.tsx"),
    "utf8"
  );

  // 先把灯箱 img 元素整块切出来再断言，避免从 stage 的 onClick 跨段惰性匹配到 img
  const anchor = src.indexOf("src={current.url}");
  assert.ok(anchor > -1, "灯箱 img（src={current.url}）必须存在");
  const imgStart = src.lastIndexOf("<img", anchor);
  assert.ok(imgStart > -1, "img 元素起点必须存在");
  const imgEnd = src.indexOf("/>", anchor);
  assert.ok(imgEnd > imgStart, "img 元素收尾（/>）必须存在");
  const img = src.slice(imgStart, imgEnd + 2);

  // 切片内按顺序断言：onClick → stopPropagation → 还原判断 → 还原/放大分支
  const onClick = img.indexOf("onClick={(e) => {");
  const stopPropagation = img.indexOf("e.stopPropagation()");
  const zoomBranch = img.indexOf("zoom > 1.01");
  const restore = img.indexOf("setZoom(1)");
  const resetXY = img.indexOf("setXY({ x: 0, y: 0 })");
  const zoomIn = img.indexOf("setZoom(Math.min(4, 2))");

  assert.ok(onClick > -1, "img 必须有 onClick");
  assert.ok(stopPropagation > onClick, "img onClick 内先 stopPropagation");
  assert.ok(zoomBranch > stopPropagation, "已放大判断 zoom > 1.01");
  assert.ok(restore > zoomBranch, "还原分支写回 fit 屏 setZoom(1)");
  assert.ok(resetXY > restore, "还原时平移一并归零");
  assert.ok(zoomIn > restore, "未放大分支 *2 继续放大（上限 4）");

  // cursor 跟随放大状态切换（渲染期读 state，不读 ref）
  assert.match(src, /cursor: zoom > 1\.01 \? "zoom-out" : "zoom-in"/);
});

test("按钮缩放回到 fit 屏（zoom<=1.01）时平移归零", () => {
  const src = fs.readFileSync(
    path.join(process.cwd(), "src", "components", "post-gallery.tsx"),
    "utf8"
  );

  // handleZoom 内：新 zoom <= 1.01 时同步 setXY({x:0,y:0})
  assert.match(src, /if \(next <= 1\.01\) setXY\(\{ x: 0, y: 0 \}\)/);
  assert.match(src, /setZoom\(next\)/);
});

test("suppressClick 在图片 click 中被消费，防拖拽误触", () => {
  const src = fs.readFileSync(
    path.join(process.cwd(), "src", "components", "post-gallery.tsx"),
    "utf8"
  );

  // 锚定灯箱 img，切片内按顺序断言消费块：删掉消费块即红
  const anchor = src.indexOf("src={current.url}");
  assert.ok(anchor > -1, "灯箱 img（src={current.url}）必须存在");
  const imgStart = src.lastIndexOf("<img", anchor);
  const imgEnd = src.indexOf("/>", anchor);
  assert.ok(imgStart > -1 && imgEnd > imgStart, "img 元素必须完整");
  const img = src.slice(imgStart, imgEnd + 2);

  const onClick = img.indexOf("onClick={(e) => {");
  const stopPropagation = img.indexOf("e.stopPropagation()");
  const check = img.indexOf("if (suppressClick.current) {");
  const consume = img.indexOf("suppressClick.current = false;");
  const ret = img.indexOf("return;");
  const zoomBranch = img.indexOf("zoom > 1.01");

  assert.ok(onClick > -1, "img 必须有 onClick");
  assert.ok(stopPropagation > onClick, "img onClick 内先 stopPropagation");
  assert.ok(check > stopPropagation, "随后判断 suppressClick.current");
  assert.ok(consume > check, "消费：suppressClick.current = false（删掉此块必红）");
  assert.ok(ret > consume, "消费后 return，不触发缩放切换");
  assert.ok(zoomBranch > ret, "最后才做 zoom > 1.01 判断");
});
