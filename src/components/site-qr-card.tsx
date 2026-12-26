import { SITE_QR_URL, siteQrDataUrl } from "@/lib/site-qr";

/** 首页分享面板内的扫码直达首页卡片：同源 SVG data URL，零外部请求。 */
export default function SiteQrCard() {
  return (
    <div className="share-qr-site">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={siteQrDataUrl()} alt="扫码打开线报局首页" width={160} height={160} loading="lazy" />
      <span>手机扫码直达 xianbaoju.com</span>
      <a href={SITE_QR_URL} rel="nofollow noopener noreferrer">
        https://xianbaoju.com/
      </a>
    </div>
  );
}
