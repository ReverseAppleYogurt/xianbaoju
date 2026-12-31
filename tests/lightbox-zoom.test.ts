import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

// 灯箱缩放契约（源码文本断言，删掉对应实现即红）：
// 1) 竖长图点开灯箱不得小于详情页内嵌大图：onLoad 按 naturalWidth/Height 算
//    fit 基准宽 fitW，initialZoom 补齐到内嵌全宽（上限 4、下限 1）。
// 2) 图片点击在未放大时放大（初始缩放 *2，上限 4）、已放大时还原到初始 fit。
// 3) 初始平移顶对齐：显示高超出视口时 y = (displayH - 视口高)/2。
// 4) 拖拽误触防护：suppressClick 在图片 click 里被消费。
test("灯箱初始缩放按 fit 基准补齐到内嵌全宽，不小于内嵌且可再放大", () => {
  const src = fs.readFileSync(
    path.join(process.cwd(), "src", "components", "post-gallery.tsx"),
    "utf8"
  );

  // onLoad 里有基于真实尺寸的初始缩放计算
  assert.match(src, /onLoad=\{\(e\) => applyInitialLayout\(e\.currentTarget\)\}/);
  assert.match(src, /img\.naturalWidth/);
  assert.match(src, /img\.naturalHeight/);

  // fit 基准宽：availW = 视口宽 * 0.92（与 CSS max-width:92vw 对应）
  assert.match(src, /const availW = window\.innerWidth \* 0\.92/);
  // fitW 取 min(availW, availH * nw / nh)：zoom=1 的 CSS fit 显示宽
  assert.match(src, /const fitW = Math\.min\(availW, \(availH \* nw\) \/ nh\)/);
  // initialZoom = min(4, max(1, availW / fitW))：竖长图被 fit 压小时补齐到全宽
  assert.match(src, /Math\.min\(4, Math\.max\(1, availW \/ fitW\)\)/);
  // 结果真正写回 zoom state（删掉 setZoom 该行测试仍红不了初始缩放，故一并断言）
  assert.match(src, /setZoom\(initialZoom\)/);
});

test("图片点击在放大与还原之间切换（*2 放大、还原到 initialZoom）", () => {
  const src = fs.readFileSync(
    path.join(process.cwd(), "src", "components", "post-gallery.tsx"),
    "utf8"
  );

  // img 有 onClick（区别于 stage 空白区切图）
  assert.match(src, /onClick=\{\(e\) => \{\s*\n\s*e\.stopPropagation\(\);/);
  // 已放大判断基于 initialZoomRef 比较
  assert.match(src, /zoom > initialZoomRef\.current \+ 0\.01/);
  // 还原：zoom 回 initialZoomRef、平移回初始顶对齐值
  assert.match(src, /setZoom\(initialZoomRef\.current\)/);
  assert.match(src, /setXY\(initialXYRef\.current\)/);
  // 未放大：*2 继续放大，上限 4
  assert.match(src, /Math\.min\(4, initialZoomRef\.current \* 2\)/);
  // cursor 跟随放大状态切换（渲染期比较走 state 镜像，不能读 ref）
  assert.match(src, /cursor: zoom > initialZoom \+ 0\.01 \? "zoom-out" : "zoom-in"/);
});

test("初始平移顶对齐：显示高超出视口时把图往下推露出顶部", () => {
  const src = fs.readFileSync(
    path.join(process.cwd(), "src", "components", "post-gallery.tsx"),
    "utf8"
  );

  // 基准显示高与放大后显示高
  assert.match(src, /const fitH = \(fitW \* nh\) \/ nw/);
  assert.match(src, /const displayH = fitH \* initialZoom/);
  // y = (displayH - 视口高)/2，仅当超出视口时；x 恒 0
  assert.match(
    src,
    /const y = displayH > window\.innerHeight \? \(displayH - window\.innerHeight\) \/ 2 : 0/
  );
  assert.match(src, /initialXYRef\.current = \{ x: 0, y \}/);
  assert.match(src, /setXY\(\{ x: 0, y \}\)/);
});

test("suppressClick 在图片 click 中被消费，防拖拽误触", () => {
  const src = fs.readFileSync(
    path.join(process.cwd(), "src", "components", "post-gallery.tsx"),
    "utf8"
  );

  // 先把灯箱 img 元素整块切出来再断言：避免正则从 stage 的 onClick 跨段
  // 惰性匹配到 img（删掉 img 内消费块仍绿的变异逃逸），img 必须被锚死
  const anchor = src.indexOf("src={current.url}");
  assert.ok(anchor > -1, "灯箱 img（src={current.url}）必须存在");
  const imgStart = src.lastIndexOf("<img", anchor);
  assert.ok(imgStart > -1, "img 元素起点必须存在");
  const imgEnd = src.indexOf("/>", anchor);
  assert.ok(imgEnd > imgStart, "img 元素收尾（/>）必须存在");
  const img = src.slice(imgStart, imgEnd + 2);

  // 切片内按顺序断言：onClick → stopPropagation → 消费 suppressClick → 还原分支
  const onClick = img.indexOf("onClick={(e) => {");
  const stopPropagation = img.indexOf("e.stopPropagation()");
  const check = img.indexOf("if (suppressClick.current) {");
  const consume = img.indexOf("suppressClick.current = false;");
  const ret = img.indexOf("return;");
  const zoomBranch = img.indexOf("zoom > initialZoomRef.current + 0.01");
  const restore = img.indexOf("setZoom(initialZoomRef.current)");

  assert.ok(onClick > -1, "img 必须有 onClick");
  assert.ok(stopPropagation > onClick, "img onClick 内先 stopPropagation");
  assert.ok(check > stopPropagation, "随后判断 suppressClick.current");
  assert.ok(consume > check, "消费：suppressClick.current = false（删掉此块必红）");
  assert.ok(ret > consume, "消费后 return，不触发缩放切换");
  assert.ok(zoomBranch > ret, "最后才做 zoom > initialZoomRef 判断");
  assert.ok(restore > zoomBranch, "还原分支写回 initialZoomRef");
});
