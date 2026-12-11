#!/usr/bin/env node
/**
 * 经验索引生成/校验（docs/EXPERIENCE-INDEX.md 的唯一数据源）。
 *
 * 目的：经验录已超过 80 章，新 agent 不可能通读；先按「症状 / 任务」定位章节，
 * 再用 rg 跳到章首只读该章。索引由脚本生成，避免手工维护漂移。
 *
 * 用法：
 *   node scripts/experience-index.mjs            # 打印 markdown
 *   node scripts/experience-index.mjs --json     # 打印 JSON
 *   node scripts/experience-index.mjs --write    # 写入 docs/EXPERIENCE-INDEX.md
 *   node scripts/experience-index.mjs --check    # 索引整文件与现场生成结果不一致时 exit 1（逐行比对）
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BUG = path.join(ROOT, "docs/BUG经验录.md");
const SUG = path.join(ROOT, "docs/ci-suggestions.md");
const FEATURES = path.join(ROOT, "docs/features");
const OUT = path.join(ROOT, "docs/EXPERIENCE-INDEX.md");
const argv = process.argv.slice(2);
const doWrite = argv.includes("--write");
const doCheck = argv.includes("--check");
const asJson = argv.includes("--json");

const cnDigit = { 零: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
const cnToArabic = (s) => {
  if (typeof s !== "string" || !s) return -1;
  let section = 0;
  let number = 0;
  for (const ch of s) {
    if (ch === "百") {
      section += (number || 1) * 100;
      number = 0;
    } else if (ch === "十") {
      section += (number || 1) * 10;
      number = 0;
    } else if (ch === "零") {
      /* placeholder */
    } else {
      const d = cnDigit[ch];
      if (d === undefined) return -1;
      number = d;
    }
  }
  return section + number;
};

// 症状 → 章节（章号写中文，便于直接 rg；不做语义猜测，只收录已确认存在的章）
const SYMPTOMS = [
  ["部署 / CI 报成功但线上没更新", "六十六", "CD 假绿：只认本次 deploy-console.log 与四 SHA 对齐"],
  ["CD 密钥、sudoers 权限或部署包被替换", "八十、八十一", "降权边界在包内容与 root 构建输入"],
  ["纯文档提交后代码未部署 / 并发锚点漂移", "八十二", "看部署区间，不只看最新提交"],
  ["QQ 群日报 / OneBot 发不出", "六十七", "NapCat schema、网桥 NAT、QQ 风控"],
  [
    "QQ 群日报连续没消息 / cron 正常但没发",
    "九十五",
    "先分配置缺失、幂等跳过、机器人登录态与候选为空；17:00 查 QMSG_*，19:00 查 NapCat 3000 监听",
  ],
  ["微博 / QQ OAuth 回调失败", "八十二", "回调页与反代公开域名"],
  [
    "第三方登录显示「微博用户」/ 昵称不对 / 收藏 0 条",
    "八十八",
    "资料接口 21321、保留字加标记、占位邮箱",
  ],
  ["部署磁盘不足 ENOSPC", "四十七", "MIN_FREE_GB 与镜像解包"],
  [
    "淘宝联盟权限或转链失败 / 品类页「相关好物·广告」不显示 / 官方权限申请要不要提工单",
    "五十四、五十七、九十三、一百零九",
    "「已获得」不等于网关可用；官方目录≠本账号可用清单；27939 关键词搜索型不能单商品直转，广告位需品类白名单 + ?category=；门槛口径冲突时以书面答复为准，判断不符合就不申请",
  ],
  [
    "返佣平台要接哪家 / 联盟开关是空 / 邀约接口个人能不能申请",
    "九十七",
    "看 provider 行数与 env 开关；美团优先、抖音看资质；淘宝邀约看日均 5 万点击 / 10 万付款，个人只能后台万能转链或走服务商",
  ],
  ["信任根 / 门禁被绕过，或改检查器自通过", "三十一", "取基线、逐字比对、禁止自批"],
  ["中文文件名写 0 字节 / 并发提交带走改动 / 工具静默", "十五", "ASCII 名、显式 add、先比对 HEAD"],
  ["cjx8 评论回采或采集异常", "二十一", "官方 OpenAPI 单源，不回退抓 HTML"],
  ["蓝绿部署 / 回滚 / 零中断", "二十二", "active 切换、备份与验收"],
  ["统计「看起来对但没生效」", "二十三", "三类假实现与验收口径"],
  ["主题 / 上班模式脱困失效", "十七", "脱困不能只靠客户端 JS"],
  ["SEO / GEO 或外循环环境假红", "十四", "C 盘、NODE_OPTIONS、TEMP"],
  ["Linux 脚本报 \\r 或权限不足", "十一", "LF 换行与 chmod +x"],
  ["联盟转链（京东 / 淘宝 / 拼多多）", "九、九十四", "转链参数互斥、授权口径与正文链接判据"],
  [
    "正文链接点了没佣金 / 判断哪些帖子能拿佣金 / 联盟回填怎么验收",
    "九十四",
    "看落地形态与推广位归属，不看来源标签；scene1 只转活动页/京粉 detail，备份后 dry-run 再 apply，302 到 union-click 才算真验收",
  ],
  [
    "多 Agent 续做已闭环的 P1 / 旧报告清单疑似过期 / 回填只覆盖 /link 不覆盖 /go",
    "九十六",
    "先用入口/出口/文档三路 Reader 核实已修项；候选 SQL 与解析正则必须成对，Validator 的 pass 挡不住逻辑盲区，独立 Reviewer 才挡得住",
  ],
  [
    "唯品会 PID / 联盟渠道配置 / 有 PID 但不能转链",
    "九十八",
    "PID 只是推广位；API 需机构账号 + 企业开发者 + 商务对接 + OAuth，先落配置与零请求可见性",
  ],
  [
    "抖音联盟接入 / 平台超管认证后仍无 API 权限 / 个人能否接抖音",
    "九十九",
    "超管只是应用管理权；电商 API 在抖店/精选联盟侧，个人先走抖客手动或第三方聚合；大淘客主、好单库备、穿山甲是上游",
  ],
  [
    "PR 合并冲突 / 冲突 PR 没有 CI / 同一改动被两个会话重复实现",
    "一百",
    "先看 mergeable 与 patch-id 再动手；冲突 PR 用临时 worktree 合并基线解冲突，不硬 merge；重复实现先查远端是否已有等价提交",
  ],
];

const parseChapters = () => {
  const lines = fs.readFileSync(BUG, "utf8").split(/\r?\n/);
  const chapters = [];
  lines.forEach((line, index) => {
    const match = line.match(/^##\s+([一二三四五六七八九十百零]+)、\s*(.+)$/);
    if (!match) return;
    chapters.push({
      number: cnToArabic(match[1]),
      label: match[1],
      title: match[2].trim(),
      line: index + 1,
    });
  });
  return chapters;
};

const parseSuggestions = () => {
  const lines = fs.readFileSync(SUG, "utf8").split(/\r?\n/);
  const items = [];
  lines.forEach((line, index) => {
    const match = line.match(/^##\s+#(\d+)\s+(.+)$/);
    if (!match) return;
    items.push({ number: Number(match[1]), title: match[2].trim(), line: index + 1 });
  });
  return items;
};

const parseFeatures = () => {
  if (!fs.existsSync(FEATURES)) return [];
  return fs
    .readdirSync(FEATURES)
    .filter((name) => name.endsWith(".md"))
    .sort()
    .map((name) => {
      const text = fs.readFileSync(path.join(FEATURES, name), "utf8");
      const match = text.match(/^#\s+(.+)$/m);
      return { name, title: match ? match[1].trim() : name };
    });
};

const data = {
  chapters: parseChapters(),
  suggestions: parseSuggestions(),
  features: parseFeatures(),
};

// 章号缺口：索引按标题扫，源文档若整章缺失就永远扫不到，必须显式提示「不是索引漏读」
const chapterGaps = () => {
  const numbers = data.chapters.map((c) => c.number);
  if (numbers.length === 0) return [];
  const present = new Set(numbers);
  const gaps = [];
  for (let n = 1; n <= Math.max(...numbers); n += 1) if (!present.has(n)) gaps.push(n);
  return gaps;
};
const gaps = chapterGaps();

const toMarkdown = (d) => {
  const lines = [];
  lines.push("# 经验索引（自动生成，勿手改）");
  lines.push("");
  lines.push(
    "> 数据源：`docs/BUG经验录.md`、`docs/ci-suggestions.md`、`docs/features/`。" +
      "刷新：`node scripts/experience-index.mjs --write`；校验：`--check`。"
  );
  lines.push(
    '> 用法：先按 §1 症状定位章节，再用 `rg -n "^## 六十六、" docs/BUG经验录.md` 跳到章首，**只读该章**，不要通读全本。'
  );
  lines.push("");
  lines.push(`<!-- EXP-CHAPTERS: ${d.chapters.map((c) => c.number).join(",")} -->`);
  lines.push(`<!-- EXP-SUGGESTIONS: ${d.suggestions.map((s) => s.number).join(",")} -->`);
  lines.push("");
  lines.push(`## 1. 症状 → 章节（共 ${d.chapters.length} 章）`);
  lines.push("");
  lines.push("| 症状 / 任务 | 章节 | 备注 |");
  lines.push("| --- | --- | --- |");
  for (const [symptom, chapter, note] of SYMPTOMS)
    lines.push(`| ${symptom} | ${chapter} | ${note} |`);
  lines.push("");
  lines.push("## 2. 经验录章节目录");
  lines.push("");
  if (gaps.length > 0) {
    lines.push(`> 章号缺口：${gaps.join("、")}（源文档本就没有该章，不是索引漏读）。`);
    lines.push("");
  }
  lines.push("| 章 | 标题 | 行号 |");
  lines.push("| --- | --- | --- |");
  for (const chapter of d.chapters) {
    lines.push(`| ${chapter.number} | ${chapter.title} | ${chapter.line} |`);
  }
  lines.push("");
  lines.push(`## 3. CI / 约束建议单（共 ${d.suggestions.length} 条）`);
  lines.push("");
  lines.push("| # | 标题 | 行号 |");
  lines.push("| --- | --- | --- |");
  for (const item of d.suggestions) lines.push(`| ${item.number} | ${item.title} | ${item.line} |`);
  lines.push("");
  lines.push(`## 4. 功能地图（共 ${d.features.length} 份）`);
  lines.push("");
  lines.push("| 文件 | 标题 |");
  lines.push("| --- | --- |");
  for (const feature of d.features)
    lines.push(`| docs/features/${feature.name} | ${feature.title} |`);
  lines.push("");
  return lines.join("\n");
};

const markdown = toMarkdown(data);

if (doCheck) {
  if (!fs.existsSync(OUT)) {
    console.error(
      "缺少 docs/EXPERIENCE-INDEX.md；先运行 node scripts/experience-index.mjs --write"
    );
    process.exit(2);
  }
  // 2026-12-10 加固 PR-1（#55）：从「只比对 EXP-CHAPTERS / EXP-SUGGESTIONS 两个标记」
  // 升级为整文件比对。索引无时间戳等动态内容，toMarkdown 输出是确定的，
  // 任何未同步的手改 / 行号漂移都会在这里被打红（整文件比对已覆盖标记检查）。
  // 注意 toMarkdown 末行是空串（join 后以单个 \n 结尾），--write 再补一个 \n；
  // 两端都归一化换行并去掉尾部换行后逐行比，避免空行数差异造成假红。
  const diskText = fs.readFileSync(OUT, "utf8").replace(/\r\n/g, "\n").replace(/\n+$/, "");
  const genText = markdown.replace(/\r\n/g, "\n").replace(/\n+$/, "");
  const diskLines = diskText.split("\n");
  const genLines = genText.split("\n");
  const total = Math.max(diskLines.length, genLines.length);
  for (let i = 0; i < total; i += 1) {
    if (diskLines[i] === genLines[i]) continue;
    console.error(`经验索引与现场不一致：首个差异在第 ${i + 1} 行`);
    console.error(`  索引文件: ${diskLines[i] === undefined ? "<文件到此结束>" : diskLines[i]}`);
    console.error(`  生成结果: ${genLines[i] === undefined ? "<生成到此结束>" : genLines[i]}`);
    console.error("运行 node scripts/experience-index.mjs --write 刷新");
    process.exit(1);
  }
  console.log(
    `经验索引与现场一致（${data.chapters.length} 章 / ${data.suggestions.length} 条建议` +
      `${gaps.length > 0 ? `，章号缺口 ${gaps.join("、")}` : ""}）`
  );
  process.exit(0);
}

if (doWrite) {
  fs.writeFileSync(OUT, markdown + "\n", "utf8");
  console.log(
    `已写入 docs/EXPERIENCE-INDEX.md（${data.chapters.length} 章 / ${data.suggestions.length} 条建议）`
  );
  process.exit(0);
}

console.log(asJson ? JSON.stringify({ ...data, gaps }, null, 2) : markdown);
