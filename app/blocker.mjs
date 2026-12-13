// Built-in ad and tracker blocking. Network rules run natively inside Chromium
// (Network.setBlockedURLs), so there is no extension, no per-request scripting
// and no rule database to load.
const domains=`doubleclick.net googlesyndication.com googleadservices.com googletagservices.com adservice.google.com
  pagead2.googlesyndication.com adsystem.com adnxs.com adsrvr.org advertising.com adform.net adition.com
  amazon-adsystem.com taboola.com outbrain.com criteo.com criteo.net rubiconproject.com pubmatic.com openx.net
  casalemedia.com indexww.com smartadserver.com sharethrough.com 33across.com triplelift.com yieldmo.com
  media.net moatads.com adsafeprotected.com doubleverify.com serving-sys.com bidswitch.net contextweb.com
  lijit.com sovrn.com teads.tv revcontent.com mgid.com zemanta.com popads.net popcash.net propellerads.com
  exoclick.com juicyads.com trafficjunky.net adcash.com clickadu.com hilltopads.net adsterra.com
  scorecardresearch.com quantserve.com quantcount.com chartbeat.net chartbeat.com hotjar.com mouseflow.com
  fullstory.com crazyegg.com segment.io mixpanel.com amplitude.com branch.io adjust.com appsflyer.com
  facebook.net connect.facebook.net analytics.google.com google-analytics.com googletagmanager.com
  analytics.yahoo.com ads.yahoo.com ads.linkedin.com ads.twitter.com analytics.twitter.com ads.tiktok.com
  analytics.tiktok.com bat.bing.com ads.pinterest.com ct.pinterest.com snapads.com sc-static.net
  imrworldwide.com nr-data.net newrelic.com bugsnag.com krxd.net bluekai.com demdex.net omtrdc.net
  everesttech.net agkn.com rlcdn.com liadm.com id5-sync.com adsymptotic.com tapad.com mathtag.com
  turn.com bttrack.com eyeota.net exelator.com 2mdn.net adtechus.com adtech.de ad.gt tynt.com
  cpmstar.com adroll.com perfectaudience.com gumgum.com undertone.com connatix.com primis.tech
  vidazoo.com spotxchange.com springserve.com freewheel.tv fwmrm.net innovid.com teads.com
  ay.delivery adthrive.com mediavine.com ezoic.net ezoic.com monetizemore.com cdn.ads.pubmatic.com
  clickbank.net trk.pinterest.com yandexadexchange.net an.yandex.ru mc.yandex.ru ads.mopub.com
  unityads.unity3d.com applovin.com vungle.com chartboost.com inmobi.com ironsrc.com supersonicads.com`
  .split(/\s+/).filter(Boolean)
const paths=['*/ads/*.js','*/adserver/*','*/pagead/*','*/googleads*','*/ad-banner*','*/banner_ads/*','*/adsense*','*/prebid*.js','*/fbevents.js']

export const blockedURLs=[...new Set(domains.flatMap(d=>['*://'+d+'/*','*://*.'+d+'/*']))].concat(paths)

// Hides empty ad containers left behind after their requests are blocked.
// Selectors are narrow so ordinary page content is never hidden.
export const cosmetic=`ins.adsbygoogle,[id^="google_ads_"],[id^="div-gpt-ad"],iframe[src*="doubleclick.net"],iframe[src*="googlesyndication.com"],a[href*="doubleclick.net/"],.adsbygoogle,.ad-slot,.ad-container,.ad-banner,.advert,.advertisement,.sponsored-ad,.taboola,[id^="taboola-"],[id^="outbrain"],.OUTBRAIN,[data-ad-slot],[data-google-query-id]{display:none!important}`

export function blockingScript(css){
  return `(()=>{
const css=${JSON.stringify(css)}
function add(){if(!document.documentElement)return;const s=document.createElement('style');s.textContent=css;document.documentElement.append(s)}
if(document.documentElement)add();else document.addEventListener('DOMContentLoaded',add,{once:true})})()`
}
