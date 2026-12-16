import { flushNow } from "./db";
import { publish } from "./bus";
import { dispatchPost } from "./push";
import { createPost, getChannels, getPost } from "./queries";
import { stampMinutesAgo } from "./format";

const TITLES = [
  "京东超市膨化食品满99-50 乐事薯片6包19.9",
  "淘宝百亿补贴 洗衣凝珠60颗 到手12.9",
  "拼多多多人团 抽纸24包 23.9 折0.99每包",
  "美团外卖神券 30-15 限今天 11点至14点",
  "工行薪活动 满50返10 报名后刷卡即可",
  "京东秒杀 电热水壶1.7L 29.9 叠券更低",
  "支付宝会员日 5元无门槛红包 可叠店铺券",
  "抖音超值购 垃圾袋100只 6.9 包邮",
  "天猫超市 维达卷纸27卷 39.9 叠88VIP",
  "拼多多百亿补贴 蓝牙耳机 89 整点加补",
];

const PLATFORMS = ["京东", "淘宝", "拼多多", "美团", "工行"];

/** 生成一条演示线报：入库 → SSE 广播 → 推送 */
export async function publishDemoPost() {
  const channels = await getChannels();
  const channel = channels[Math.floor(Math.random() * channels.length)];
  const title = TITLES[Math.floor(Math.random() * TITLES.length)];
  const platform = PLATFORMS[Math.floor(Math.random() * PLATFORMS.length)];
  const now = stampMinutesAgo(0);

  const id = await createPost({
    channelId: channel.id,
    title,
    content: `【${platform}线报】${title}\n\n演示线报：由后台一键生成，用于验证「入库 → SSE 实时推送 → 多通道推送」链路。\n生成时间：${now}`,
    platform,
    price: Math.round(Math.random() * 200 * 100) / 100,
    status: "published",
    linkUrl: "https://www.jd.com",
  });

  const post = await getPost(id);
  if (post) {
    publish({
      id: post.id,
      channel_slug: post.channel_slug,
      channel_name: post.channel_name,
      channel_prefix: post.channel_prefix,
      channel_color: post.channel_color,
      title: post.title,
      content: post.content,
      platform: post.platform,
      price: post.price,
      hot: post.hot,
      published_at: post.published_at,
      comment_count: post.comment_count,
      monetizable: post.monetizable,
    });
    try {
      await dispatchPost(post);
    } catch {
      /* 推送失败不影响入库 */
    }
  }

  await flushNow();
  return { id, title, channel: channel.name };
}
