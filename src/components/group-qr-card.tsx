import Link from "next/link";
import { contactChannels, groupQrImageSrc, isSameOriginGroupQr } from "@/lib/contact-channels";
import { imgProxyUrl } from "@/lib/img-proxy";
import { CONTACT_EMAIL, GROUP_NUMBER, GROUP_QR_IMAGE, GROUP_QR_URL } from "@/lib/site-config";

/** 首页右栏扫码进群卡片：同源二维码直出，外链走 /api/img 签名代理（与 /about/group 同口径）。 */
export default function GroupQrCard() {
  const channels = contactChannels({
    email: CONTACT_EMAIL,
    groupNumber: GROUP_NUMBER,
    groupUrl: GROUP_QR_URL,
  });
  const groupNumberChannel = channels.find((channel) => channel.kind === "group");
  const qrSource = groupQrImageSrc(GROUP_QR_IMAGE);
  const qrSrc = !qrSource ? null : isSameOriginGroupQr(qrSource) ? qrSource : imgProxyUrl(qrSource);

  return (
    <section className="panel share-panel" aria-label="QQ 群扫码进群">
      <div className="panel-head">
        <span className="share-panel-title">扫码进群</span>
      </div>
      <div className="share-qr">
        {qrSrc ? (
          <>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={qrSrc} alt="线报局 QQ 群加群二维码" width={160} height={160} loading="lazy" />
            <span>手机 QQ 扫一扫进群</span>
            {groupNumberChannel ? <span>QQ群号：{groupNumberChannel.value}</span> : null}
          </>
        ) : null}
        <Link href="/about/group">查看加群须知 →</Link>
      </div>
    </section>
  );
}
