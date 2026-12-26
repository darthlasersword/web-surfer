export const engines={
  google:['Google','https://www.google.com/search?q='],
  duckduckgo:['DuckDuckGo','https://duckduckgo.com/?q='],
  brave:['Brave','https://search.brave.com/search?q='],
  bing:['Bing','https://www.bing.com/search?q='],
  startpage:['Startpage','https://www.startpage.com/sp/search?query=']
}
export function address(raw, search = true, engine = 'google') {
  const value = String(raw ?? '').trim()
  if (!value || value.length > 8192) return ''
  const web = /^https?:\/\//i.test(value)
  const local = /^(localhost|127(?:\.\d+){3}|\[::1\])(:\d+)?([/?#]|$)/i.test(value)
  // Routers, printers and other things at home rarely have a certificate.
  const home = /^(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}(:\d+)?([/?#]|$)/.test(value)
  const host = /^[^\s:/?#]+:\d+([/?#]|$)/.test(value)
  if (!web && !host && /^[a-z][\w+.\-]*:/i.test(value)) return ''
  if (!web && !host && !local && !/^(?:[^\s./?#]+\.)+[^\s./?#]+(?:[/?#]|$)|^\[[\da-f:]+\]/i.test(value))
    return search ? (engines[engine] || engines.google)[1] + encodeURIComponent(value) : ''
  try {
    const url = new URL(web ? value : (local || home ? 'http://' : 'https://') + value)
    if (!/^https?:$/.test(url.protocol) || url.username || url.password) return ''
    return url.href
  } catch { return '' }
}
export function layout(w,h){
  return {width:Math.round(Math.max(1,Math.min(8000,Number(w)||1280))),
          height:Math.round(Math.max(1,Math.min(8000,Number(h)||720)))}
}
export function size(w, h, maxWidth = 1920, hd = false, target = 1080) {
  if(hd){
    const {width,height}=layout(w,h)
    const scale=Math.min(target/Math.min(width,height),3840/Math.max(width,height),5)
    return {width:2*Math.max(1,Math.round(width*scale/2)),height:2*Math.max(1,Math.round(height*scale/2))}
  }
  w = Math.max(240, Math.min(8000, Number(w) || 1280))
  h = Math.max(160, Math.min(8000, Number(h) || 720))
  const ratio = Math.min(1, maxWidth/Math.max(w,h), Math.min(1200, maxWidth*.625)/Math.min(w,h))
  return {width: 2*Math.max(80, Math.round(w*ratio/2)), height: 2*Math.max(64, Math.round(h*ratio/2))}
}
export function youtubeHost(value) {
  try {
    const u=new URL(value)
    if(!/^https?:$/.test(u.protocol)||u.username||u.password)return ''
    const host=u.hostname.replace(/^(www|m|music)\./,'')
    return ['youtu.be','youtube.com','youtube-nocookie.com'].includes(host)?host:''
  }catch{return ''}
}
export function youtubeId(value) {
  const host=youtubeHost(value)
  if(!host)return ''
  const u=new URL(value)
  const [,path,id]=u.pathname.split('/')
  const raw=host==='youtu.be'?path:
    path==='watch'?u.searchParams.get('v'):['embed','live','shorts'].includes(path)?id:''
  return /^[\w-]{11}$/.test(raw||'')?raw:''
}
// This PC, the home network and the tailnet.
export function isPrivate(host){
  host=host.toLowerCase().replace(/\.$/,'')
  if(host.startsWith('['))return !/^\[[23]/.test(host)
  if(/^\d+(\.\d+){3}$/.test(host))return /^(0|10|127)\.|^169\.254\.|^192\.168\.|^172\.(1[6-9]|2\d|3[01])\.|^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host)
  return !host.includes('.')||/\.(localhost|local|lan|home|internal|arpa|ts\.net)$/.test(host)
}
