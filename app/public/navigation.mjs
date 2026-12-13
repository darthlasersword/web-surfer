export function address(raw, search = true) {
  const value = String(raw ?? '').trim()
  if (!value || value.length > 8192) return ''
  const web = /^https?:\/\//i.test(value)
  const local = /^(localhost|127(?:\.\d+){3}|\[::1\])(:\d+)?([/?#]|$)/i.test(value)
  const host = /^[^\s:/?#]+:\d+([/?#]|$)/.test(value)
  if (!web && !host && /^[a-z][\w+.\-]*:/i.test(value)) return ''
  if (!web && !host && !local && !/^(?:[^\s./?#]+\.)+[^\s./?#]+(?:[/?#]|$)|^\[[\da-f:]+\]/i.test(value))
    return search ? 'https://www.google.com/search?q=' + encodeURIComponent(value) : ''
  try {
    const url = new URL(web ? value : (local ? 'http://' : 'https://') + value)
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
    return {width:Math.max(1,Math.round(width*scale)),height:Math.max(1,Math.round(height*scale))}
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
