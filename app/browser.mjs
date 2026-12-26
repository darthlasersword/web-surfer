import {blockedURLs,cosmetic,blockingScript} from './blocker.mjs'
import {openSites,SiteError} from './sites.mjs'
import {randomBytes} from 'node:crypto'
import {setTimeout as sleep} from 'node:timers/promises'
import {bundledBrowser} from './bundle.mjs'
import './profile.mjs'
import {chromium,request} from 'playwright-core'
import {Clipboard} from './clipboard.mjs'
import {Transfers} from './transfer.mjs'
import {readFile} from 'node:fs/promises'
import {Sound,soundArgs,mark} from './sound.mjs'
import {Downloads} from './downloads.mjs'
import {observePage,patchPage} from './page.mjs'
import {address,size,layout,youtubeId,youtubeHost} from './public/navigation.mjs'
import {Display,profiles} from './display.mjs'

const clamp=(v,a,b)=>Math.min(b,Math.max(a,Number(v)||0))
const quiet=()=>{}
const random=()=>randomBytes(18).toString('hex')
const valid=id=>Number.isInteger(id)&&id>0&&id<=0xffffffff
const MAX_TABS=24

const MAX_ICON=100000
const offline={readyState:3,bufferedAmount:0,send:quiet,close:quiet}
// An address without the name and password a sign-in may have put in it.
function plain(raw){
  try{const u=new URL(raw);u.username=u.password='';return address(u.href,false)}catch{return ''}
}
const hostOf=url=>{try{return new URL(url).hostname}catch{return ''}}
const originOf=url=>{try{return new URL(url).origin}catch{return ''}}
// This PC, the home network and the tailnet.
export function isPrivate(host){
  host=host.toLowerCase().replace(/\.$/,'')
  if(host.startsWith('['))return !/^\[[23]/.test(host)
  if(/^\d+(\.\d+){3}$/.test(host))return /^(0|10|127)\.|^169\.254\.|^192\.168\.|^172\.(1[6-9]|2\d|3[01])\.|^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host)
  return !host.includes('.')||/\.(localhost|local|lan|home|internal|arpa|ts\.net)$/.test(host)
}
const fileName=(title,url,ext)=>((title||hostOf(url)||'page').replace(/\s+/g,' ').slice(0,80)+ext)
const within=(work,ms)=>{
  const stop=new AbortController()
  return Promise.race([work,sleep(ms,null,{signal:stop.signal}).then(()=>{throw Error('Timed out')})]).finally(()=>stop.abort())
}

export class BrowserSession {
  constructor(ws){
    this.ws=ws
    this.videoWs=null
    this.tabs=new Map()
    this.popupId=0x80000000
    this.queue=Promise.resolve()
    this.pending=0
    this.closed=false
    this.active=null
    this.transfer=new Transfers()
    this.requests=0
    this.lastInput=-Infinity
    this.icons=new Map()
    this.allowed=new Set()
    this.resume=randomBytes(24).toString('hex')
    this.downloads=new Downloads(this.transfer,event=>this.send(event))
    this.downloads.onbegin=frame=>{
      // A link that opened a new window only to download leaves an empty tab.
      for(const tab of this.tabs.values())if(tab.mainId===frame&&!tab.lastURL&&tab.popup)tab.page.close().catch(quiet)
    }
  }
  send(event){if(!this.closed&&this.ws.readyState===1)this.ws.send(JSON.stringify(event))}
  attachVideo(ws){
    if(this.closed)return ws.close()
    if(this.videoWs&&this.videoWs!==ws){try{this.videoWs.close(1000,'Replaced')}catch{}}
    this.videoWs=ws
    this.active?.syncVideoTap(true)
    this.active?.display.flush()
  }
  detachVideo(ws){
    if(this.videoWs===ws)this.videoWs=null
  }
  // What the viewer decides. Sent again whenever it reconnects.
  configure(init){
    this.profile=Object.hasOwn(profiles,init.quality)?profiles[init.quality]:profiles.auto
    this.clientSize={w:init.w,h:init.h}
    this.hd=init.hd!==false
    this.target=this.profile.max>1920?1440:1080
    this.block=init.block!==false
    this.theme=init.theme==='light'?'light':'dark'
    this.darken=!!init.darken
    this.touch=!!init.touch
    this.muted=!!init.muted
    if(typeof init.video==='string')this.videoCodec=init.video==='h264'?'h264':''
    this.setAllowed(init.allow)
    this.viewport=size(init.w,init.h,this.profile.max,this.hd,this.target)
  }
  setAllowed(hosts){this.allowed=new Set(Array.isArray(hosts)?hosts.filter(h=>typeof h==='string').slice(0,2000):[])}
  blocks(url){return this.block&&!this.allowed.has(hostOf(url))}
  async start(init){
    const executablePath=bundledBrowser()
    this.videoCodec=init.video==='h264'?'h264':''
    this.configure(init)
    this.audioCodec=init.audio==='qoa'?'qoa':'pcm'
    // Each client gets a temporary profile. All its tabs share one browser context.
    // Prevent background/occlusion throttling so the audio/video helper tab and headless
    // compositor sustain full 60 fps + uninterrupted 20 ms AudioWorklet packets.
    const args=[
      '--disable-notifications','--noerrdialogs','--autoplay-policy=no-user-gesture-required',
      '--disable-blink-features=AutomationControlled',
      '--disable-renderer-backgrounding','--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows','--disable-ipc-flooding-protection',
      '--enable-quic','--media-cache-size=268435456','--disk-cache-size=268435456',
      ...soundArgs
    ]
    if(!init.gpu){
      args.push('--disable-gpu','--disable-accelerated-video-decode','--disable-accelerated-video-encode')
    }else{
      args.push(
        '--ignore-gpu-blocklist','--enable-gpu-rasterization','--enable-zero-copy',
        '--enable-accelerated-video-decode','--enable-accelerated-video-encode',
        '--enable-features=D3D11VideoDecoder,VaapiVideoDecoder,CanvasOopRasterization,ParallelDownloading,WebAssemblySimd'
      )
    }
    const options={
      headless:true, executablePath, chromiumSandbox:true,
      ...(process.env.WEB_SURFER_PROXY?{proxy:{server:process.env.WEB_SURFER_PROXY}}:{}),
      // Muting would silence the capture too. soundArgs keeps the host's speakers quiet instead.
      ignoreDefaultArgs:['--mute-audio','--enable-unsafe-swiftshader','--disable-popup-blocking','--hide-scrollbars','--disable-back-forward-cache'],
      args,handleSIGINT:false,handleSIGTERM:false
    }
    const browser=await chromium.launch(options)
    if(this.closed){await browser.close();return}
    this.browser=browser
    browser.on('disconnected',()=>{
      if(this.closed)return
      this.videoWs?.close(1011,'Browser closed')
      this.ws.close(1011,'Browser closed')
      this.onexit?.()
    })
    let userAgent
    try{
      const cdp=await browser.newBrowserCDPSession()
      try{
        const info=await cdp.send('Browser.getVersion')
        if(info?.userAgent)userAgent=info.userAgent.replace(/HeadlessChrome\//g,'Chrome/')
      }finally{await cdp.detach().catch(quiet)}
    }catch{}
    if(this.closed){await browser.close();return}
    const ctx=await browser.newContext({viewport:this.viewport,acceptDownloads:false,colorScheme:this.theme,deviceScaleFactor:1,...(userAgent?{userAgent}:{})})
    await ctx.addInitScript(patchPage)
    this.ctx=ctx
    if(init.sites)this.sites=await openSites(init.sites,this)
    this.clipboard=new Clipboard(browser,()=>this.share().catch(quiet))
    this.sound=new Sound(browser,this.audioCodec,this.videoCodec)
    this.spare()
    await this.downloads.open(browser,await this.next.page)
    // Chromium hands over a tab for sound without asking (see sound.mjs). Only the
    // private helper pages may ask. No website may, or it could record other tabs.
    await this.downloads.cdp.send('Browser.setPermission',{permission:{name:'display-capture'},setting:'denied',browserContextId:this.downloads.context})
    this.welcome(false)
  }
  welcome(resumed){
    this.send({type:'ready',block:this.block,saving:!!this.sites,transfer:this.transfer.token,limit:this.transfer.limit,
      resume:this.resume,resumed,downloads:this.downloads.list(),
      tabs:resumed?[...this.tabs.values()].map(t=>t.snapshot()):[],active:resumed?this.last:undefined})
  }
  // Attaching sound takes about a second, so a blank tab is always kept ready.
  spare(){
    if(this.closed||this.next)return
    const next=this.next={}
    next.page=this.ctx.newPage()
    next.tap=next.page.then(page=>this.sound.capture(page))
    next.page.catch(()=>{if(this.next===next)this.next=null})
    next.tap.catch(quiet)
  }
  // The viewer is gone, perhaps for a moment. Tabs stay open until it returns.
  detach(){
    this.ws=offline
    if(this.videoWs){try{this.videoWs.close(1000,'Detached')}catch{}this.videoWs=null}
    this.hidden=true
    const tab=this.active
    if(tab)tab.input({type:'release'})
    for(const t of this.tabs.values())t.asked=null
    return this.enqueue(async()=>{
      await tab?.display.stop()
      tab?.listen()
      await this.sites?.save().catch(quiet)
    })
  }
  attach(ws,init){
    this.ws=ws
    return this.enqueue(async()=>{
      const {theme,darken}=this
      this.configure(init)
      this.last=this.active?.id
      await this.active?.display.stop()
      this.active=null
      this.hidden=false
      await Promise.all([...this.tabs.values()].map(async tab=>{
        await tab.filter().catch(quiet)
        if(theme!==this.theme||darken!==this.darken)await tab.paint().catch(quiet)
      }))
      this.welcome(true)
      for(const tab of this.tabs.values())tab.askAgain()
    })
  }
  // Passes on what the page copied, by shortcut or its own button. Like a browser,
  // only right after the viewer did something, so a page can't do it unprompted.
  async share(){
    const tab=this.active
    if(!tab||tab.direct||this.hidden||performance.now()-this.lastInput>5000)return
    const {text='',html='',image}=await this.clipboard.read()
    if(!text&&!html&&!image)return
    tab.send({type:'clipboard',text,html,image:image?this.transfer.offer(Buffer.from(image,'base64')):undefined})
  }
  enqueue(fn,tab){
    this.pending++
    // One stuck page must not hold up every other tab.
    this.queue=this.queue.then(()=>{if(!this.closed)return within(fn(),25000)}).catch(()=>{
      if(!this.closed)this.send({type:'problem',tab,message:'The tab stopped responding. Try reloading it.'})
    }).finally(()=>{this.pending--})
    return this.queue
  }
  async create(id,popup){
    if(this.tabs.has(id))return this.tabs.get(id)
    if(this.tabs.size>=MAX_TABS){
      await popup?.close().catch(quiet)
      this.send({type:'notice',message:'Close a tab before opening another.'})
      return
    }
    const ready=popup?null:this.next
    if(ready)this.next=null
    const page=popup||await(ready?ready.page:this.ctx.newPage())
    if(this.closed||page.isClosed())return
    const tab=new BrowserTab(this,id,page)
    tab.popup=!!popup
    this.tabs.set(id,tab)
    try{
      await tab.attach()
      await tab.resize()
      if(this.closed||page.isClosed())return
      if(popup)this.send({type:'created',tab:id,url:tab.lastURL})
      if(tab.lastURL)tab.report()
      tab.hear(ready?.tap)
      this.spare()
      return tab
    }catch(err){
      this.tabs.delete(id)
      await tab.close()
      throw err
    }
  }
  adopt(page){
    while(this.tabs.has(++this.popupId));
    const id=this.popupId
    // A tab opened only for a download closes itself, perhaps while it is being set up.
    this.enqueue(()=>this.create(id,page).catch(async e=>{await sleep(100);if(!page.isClosed())throw e}),id)
  }
  async select(id){
    const tab=this.tabs.get(id)||await this.create(id)
    if(!tab || tab===this.active)return
    const old=this.active
    this.active=tab
    if(old){
      old.direct=false
      old.input({type:'release'})
      old.listen()
    }
    await Promise.all([old?.display.stop(),tab.resize()])
    await tab.page.bringToFront()
    tab.listen()
    if(tab.lastURL)tab.hear()
    if(tab.lastURL&&!tab.direct){
      await tab.display.start()
      tab.report()
    }
  }
  async drop(id){
    const tab=this.tabs.get(id)
    if(!tab)return
    await tab.dialog?.box.dismiss().catch(quiet)
    this.tabs.delete(id)
    if(tab===this.active)this.active=null
    await tab.close()
  }
  receive(m){
    if(!m||this.closed||!this.ctx)return
    // A page waiting for this answer may be holding up everything behind it.
    if(m.type==='answer'){this.tabs.get(m.tab)?.answer(m);return}
    if(m.type==='ack'){this.tabs.get(m.tab)?.display.ack(m.serial);return}
    if(m.type==='keyframe'){this.tabs.get(m.tab)?.syncVideoTap(true);return}
    if(!this.pending&&m.type==='pointer'&&this.active&&m.tab===this.active.id&&!this.active.direct){
      this.active.input(m);return
    }
    return this.enqueue(()=>this.control(m),m.tab)
  }
  async control(m){
    if(m.type==='videoCodec'){
      this.videoCodec=m.value==='h264'?'h264':''
      const tab=this.active
      if(tab){
        tab.syncVideoTap(true)
        if(!tab.webcodecsStreaming&&tab.display.running&&!tab.display.png)tab.display.recast()
      }
      return
    }
    if(m.type==='sites'){
      try{
        if(m.key&&!this.sites){
          const vault=await openSites(m.key,this,false)
          try{await vault.save();this.sites=vault}catch(e){vault.release();throw e}
        }else if(!m.key&&this.sites){await this.sites.erase();this.sites=null}
        this.send({type:'sites',enabled:!!this.sites})
      }catch(e){this.send({type:'sites',enabled:!!this.sites,error:e instanceof SiteError?e.message:'Couldn’t change saved data.'})}
      return
    }
    if(m.type==='visibility'){
      this.hidden=!!m.hidden
      const tab=this.active
      if(!tab)return
      if(this.hidden){
        tab.input({type:'release'})
        await tab.display.stop()
      }else if(tab.lastURL&&!tab.direct&&!tab.display.running)await tab.display.start()
      tab.listen()
      return
    }
    if(m.type==='mute'){this.muted=!!m.value;this.active?.listen();return}
    const all=fn=>Promise.all([...this.tabs.values()].map(tab=>fn(tab).catch(quiet)))
    if(m.type==='block'||m.type==='allow'){
      if(m.type==='block')this.block=!!m.value
      else this.setAllowed(m.hosts)
      await all(tab=>tab.filter())
      this.send({type:'blocking',block:this.block})
      return
    }
    if(m.type==='theme'||m.type==='darken'){
      if(m.type==='theme')this.theme=m.value==='light'?'light':'dark'
      else this.darken=!!m.value
      return all(tab=>tab.paint())
    }
    if(m.type==='forgetDownload')return this.downloads.cancel(m.id)
    if(m.type==='resize'||m.type==='quality'){
      if(m.type==='quality'){
        if(typeof m.value!=='string'||!Object.hasOwn(profiles,m.value))return
        this.profile=profiles[m.value]
        this.target=this.profile.max>1920?1440:1080
      }else{
        this.clientSize={w:m.w,h:m.h}
        if(typeof m.hd==='boolean'&&m.hd!==this.hd){this.hd=m.hd;this.target=this.profile.max>1920?1440:1080}
      }
      this.viewport=size(this.clientSize.w,this.clientSize.h,this.profile.max,this.hd,this.target)
      const tab=this.active
      if(!tab)return
      await tab.resize()
      tab.syncVideoTap(true)
      if((m.type==='quality'||tab.display.running&&!tab.display.png)&&tab.lastURL&&!tab.direct)await tab.display.start()
      else tab.display.refresh()
      return
    }
    if(!valid(m.tab))return
    if(m.type==='select')return this.select(m.tab)
    if(m.type==='close')return this.drop(m.tab)
    let tab=this.tabs.get(m.tab)
    if(!tab&&m.type==='go'){
      tab=await this.create(m.tab)
      if(this.active&&tab!==this.active)await this.active.page.bringToFront()
    }
    if(m.type==='files')return tab?tab.choose(m):this.transfer.discard(m.batch)
    if(!tab)return
    if(m.type==='zoom')return tab.setZoom(m.value)
    if(m.type==='signin')return void tab.navigate('go',m.url,{user:String(m.user||''),pass:String(m.pass||'')}).catch(quiet)
    if(['go','back','forward','reload','stop','home'].includes(m.type)){
      if(m.type==='go'||m.type==='home')tab.direct=false
      if(tab.dialog&&m.type!=='stop'){
        // Leaving a page answers whatever it was asking.
        const {box}=tab.dialog
        tab.dialog=null
        await box.dismiss().catch(quiet)
      }
      tab.navigate(m.type,m.url).catch(quiet)
      return
    }
    if(m.type==='direct'){
      tab.direct=!!m.value
      if(tab.direct){
        await tab.display.stop()
        tab.pauseMedia()
      }else if(tab.foreground&&tab.lastURL)await tab.display.start()
      tab.listen()
      return
    }
    if(tab.foreground&&!tab.direct)tab.input(m)
    else if(m.batch)await this.transfer.discard(m.batch)
  }
  // A tab's small picture, fetched once per session.
  icon(url,page){
    const key=originOf(page)+' '+url
    let work=this.icons.get(key)
    if(!work){
      work=(async()=>{
        if(/^data:image\//.test(url))return url.length<MAX_ICON?url:''
        if(!/^https?:/.test(url))return ''
        const res=await this.fetchIcon(url,page)
        if(!res)return ''
        const type=(res.headers()['content-type']||'').split(';')[0].trim()
        const body=res.ok()&&/^image\/[\w.+-]+$/.test(type)?await res.body():null
        return body?.length&&body.length<MAX_ICON?'data:'+type+';base64,'+body.toString('base64'):''
      })().catch(()=>'')
      if(this.icons.size>300)this.icons.clear()
      this.icons.set(key,work)
    }
    return work
  }
  // The page picks this address, so it must not become a way to act on other sites.
  // Cookies go only to the page's own site, and only pages at home reach devices at home.
  async fetchIcon(url,page){
    for(let hop=0;hop<5;hop++){
      const own=originOf(url)===originOf(page)
      if(!/^https?:/.test(url)||!own&&isPrivate(hostOf(url)))return
      const from=own?this.ctx.request:await(this.plainRequest??=request.newContext(process.env.WEB_SURFER_PROXY?{proxy:{server:process.env.WEB_SURFER_PROXY}}:{}))
      const res=await from.get(url,{timeout:6000,maxRedirects:0}),next=res.headers().location
      if(res.status()<300||res.status()>399||!next)return res
      url=new URL(next,url).href
    }
  }
  close(wipe=false){
    return this.closing??=this.finish(wipe)
  }
  async finish(wipe){
    this.closed=true
    if(this.videoWs){try{this.videoWs.close(1000,'Closing')}catch{}this.videoWs=null}
    await this.starting?.catch(quiet)
    await this.queue
    this.downloads.close()
    for(const tab of this.tabs.values()){
      tab.dialog?.box.dismiss().catch(quiet)
      tab.dispose()
    }
    this.tabs.clear()
    try{
      if(wipe)await this.sites?.erase()
      else await this.sites?.save()
    }finally{
      this.sites?.release()
      await this.browser?.close().catch(quiet)
      await this.plainRequest?.then(r=>r.dispose()).catch(quiet)
      await this.transfer.close()
    }
  }
}

class BrowserTab {
  constructor(owner,id,page){
    this.owner=owner
    this.id=id
    this.page=page
    this.inputQueue=Promise.resolve()
    this.held=new Set()
    this.navigationId=0
    this.lastReport=0
    this.lastURL=plain(page.url())
    this.loading=false
    this.title=''
    this.favicon=''
    this.zoom=1
    this.sessions=new Map()
    this.audioSeq=0
    this.videoSeq=0
    this.lastAudioAt=0
    this.lastWebcodecsAt=0
    this.videoBackpressure=false
    this.monoOffset=performance.now()-Date.now()
  }
  get foreground(){return this.owner.active===this&&!this.closed&&!this.owner.closed}
  get audioActive(){return this.lastAudioAt>0&&performance.now()-this.lastAudioAt<600}
  get webcodecsStreaming(){
    return this.owner.videoCodec==='h264'&&!this.owner.profile?.png&&!!this.tap?.hasVideo&&this.lastWebcodecsAt>0
  }
  hostStamp(wallMs){
    const now=performance.now()
    if(!Number.isFinite(wallMs))return now
    const raw=now-Date.now()
    const drift=raw-this.monoOffset
    if(Math.abs(drift)>100)this.monoOffset=raw
    else this.monoOffset+=drift*0.02
    const mapped=wallMs+this.monoOffset
    if(mapped<now-2000||mapped>now+80)return now
    return mapped
  }
  send(data){if(!this.closed)this.owner.send({...data,tab:this.id})}
  packet(kind,data,serial=0,stamp=performance.now()){
    const {ws,videoWs}=this.owner
    const isAudio=kind==='A'||kind==='Q'||kind==='Z'
    const sock=!isAudio&&videoWs?.readyState===1?videoWs:ws
    if(this.owner.hidden||!this.foreground||this.direct||sock.readyState!==1||!this.lastURL)return
    const audioLimit=videoWs?.readyState===1?2097152:524288
    if(isAudio&&(this.owner.muted||sock.bufferedAmount>audioLimit))return
    let buf
    if(kind==='Z'){
      buf=Buffer.allocUnsafe(15)
      buf[0]=90
      buf.writeUInt32BE(this.id,1)
      buf.writeUInt32BE(serial,5)
      buf.writeUInt32BE(Math.round(stamp)>>>0,9)
      buf.writeUInt16BE(Math.min(65535,Math.max(1,Number(data)|0)),13)
    }else if(Buffer.isBuffer(data)){
      buf=Buffer.allocUnsafe(13+data.length)
      buf[0]=kind.charCodeAt(0)
      buf.writeUInt32BE(this.id,1)
      buf.writeUInt32BE(serial,5)
      buf.writeUInt32BE(Math.round(stamp)>>>0,9)
      data.copy(buf,13)
    }else{
      const len=Buffer.byteLength(data,'base64')
      buf=Buffer.allocUnsafe(13+len)
      buf[0]=kind.charCodeAt(0)
      buf.writeUInt32BE(this.id,1)
      buf.writeUInt32BE(serial,5)
      buf.writeUInt32BE(Math.round(stamp)>>>0,9)
      buf.write(data,13,len,'base64')
    }
    sock.send(buf)
  }
  snapshot(){return {id:this.id,url:this.lastURL,title:this.title,icon:this.favicon,loading:this.loading,zoom:this.zoom}}
  // Applies ad blocking to this tab and the frames other sites have in it.
  async filter(url=this.lastURL){
    const on=this.owner.blocks(url)
    await Promise.all([...this.sessions.values()].map(s=>this.filterSession(s,on)))
  }
  async filterSession(s,on){
    if(on===!!s.filtering)return
    s.filtering=on
    if(on){
      await s.cdp.send('Network.enable')
      await s.cdp.send('Network.setBlockedURLs',{urls:blockedURLs})
      s.cosmeticId=(await s.cdp.send('Page.addScriptToEvaluateOnNewDocument',{source:blockingScript(cosmetic),runImmediately:true})).identifier
    }else{
      await s.cdp.send('Network.setBlockedURLs',{urls:[]})
      await s.cdp.send('Network.disable')
      if(s.cosmeticId)await s.cdp.send('Page.removeScriptToEvaluateOnNewDocument',{identifier:s.cosmeticId})
      s.cosmeticId=null
    }
  }
  // Tells sites which theme the viewer uses, and can darken those that have none.
  async paint(){
    await this.page.emulateMedia({colorScheme:this.owner.theme})
    await this.cdp.send('Emulation.setAutoDarkModeOverride',this.owner.darken?{enabled:true}:{})
  }
  async setZoom(value){
    this.zoom=clamp(value,.25,5)||1
    await this.resize()
    this.display.refresh()
  }
  // Sound & WebCodecs 60 fps tab video. Only the tab in view streams.
  listen(){
    this.tap?.use(this.foreground&&!this.direct&&!this.owner.hidden&&!this.owner.muted)
    this.syncVideoTap(false)
  }
  syncVideoTap(key=false){
    if(!this.tap?.hasVideo)return
    const on=this.owner.videoCodec==='h264'&&!this.owner.profile?.png&&this.foreground&&!this.direct&&!this.owner.hidden&&!!this.lastURL
    if(!on){
      this.lastWebcodecsAt=0
      this.videoBackpressure=false
      this.tap.setVideo({on:false})
      return
    }
    const level=this.display?this.display.level():1080
    const f=this.display?this.display.frame(level):(this.owner.viewport||{width:1920,height:1080})
    const {profile}=this.owner
    const scale=Math.min(1,(f.width*f.height)/(1920*1080))
    const bitrate=Math.max(1_800_000,Math.round((profile.bitrate||9_500_000)*Math.max(0.35,scale)))
    this.tap.setVideo({
      on:true,
      maxW:f.width,
      maxH:f.height,
      fps:profile.fps||60,
      bitrate,
      paused:this.videoBackpressure,
      key:!!key
    })
  }
  async hear(ready){
    if(this.hearing||this.tap||this.closed)return
    this.hearing=true
    try{
      let tap=await ready?.catch(quiet)
      for(let i=0;!tap&&i<4&&this.foreground;i++){
        if(i)await sleep(600)
        if(this.foreground)tap=await this.owner.sound.capture(this.page).catch(quiet)
      }
      if(!tap)return
      if(this.closed)return tap.close()
      tap.onpacket=(kind,wall,body)=>{
        this.lastAudioAt=performance.now()
        this.audioSeq=(this.audioSeq+1)>>>0
        this.packet(kind,body,this.audioSeq,this.hostStamp(wall))
      }
      tap.onvideo=(wall,body)=>{
        this.lastWebcodecsAt=performance.now()
        if(this.display?.screencasting)this.display.pauseScreencast()
        const sock=this.owner.videoWs?.readyState===1?this.owner.videoWs:this.owner.ws
        const maxBuf=this.owner.videoWs?.readyState===1?8388608:786432
        const congested=sock.bufferedAmount>maxBuf
        if(congested!==this.videoBackpressure){
          this.videoBackpressure=congested
          this.syncVideoTap(false)
        }
        // Never drop an already-encoded H.264/VP9 delta packet on TCP; pause input upstream instead!
        this.videoSeq=(this.videoSeq+1)>>>0
        this.packet('H',body,this.videoSeq,this.hostStamp(wall))
      }
      tap.onstill=()=>{
        if(this.foreground&&!this.direct&&!this.owner.hidden&&this.lastURL){
          this.display?.sharpen()
        }
      }
      tap.onfallback=()=>{
        this.lastWebcodecsAt=0
        if(this.foreground&&!this.direct&&!this.owner.hidden&&this.lastURL&&this.display?.running&&!this.display.png){
          this.display.recast()
        }
      }
      tap.onend=()=>{if(this.tap===tap)this.tap=null;this.lastWebcodecsAt=0;tap.close()}
      this.tap=tap
      this.listen()
      this.syncVideoTap(true)
    }finally{this.hearing=false}
  }
  run(name,...args){
    return this.evaluate(this.cdp,this.context,name+'('+args.map(a=>JSON.stringify(a)).join(',')+')')
  }
  async evaluate(cdp,contextId,expression){
    const {result,exceptionDetails}=await cdp.send('Runtime.evaluate',{expression,contextId,returnByValue:true})
    if(exceptionDetails)throw Error(exceptionDetails.text)
    return result.value
  }
  // Watches one Chromium target. Frames from other sites live in targets of their own.
  async hook(cdp,main){
    const world='surf'+random(),binding='ws'+random(),session={cdp}
    if(main)cdp.on('Runtime.executionContextCreated',({context})=>{
      if(context.name===world&&context.auxData?.frameId===this.mainId)this.context=context.id
    })
    cdp.on('Runtime.bindingCalled',({name,payload,executionContextId})=>{
      if(name===binding&&payload.length<(payload.startsWith('{"type":"pick"')?2000000:9000))
        try{this.heard(JSON.parse(payload),cdp,executionContextId,main)}catch{}
    })
    await Promise.all([cdp.send('Page.enable'),cdp.send('Runtime.enable')])
    await cdp.send('Runtime.addBinding',{name:binding,executionContextName:world})
    await cdp.send('Page.addScriptToEvaluateOnNewDocument',{
      worldName:world,runImmediately:true,
      source:'('+observePage.toString()+')('+JSON.stringify(binding)+','+this.owner.touch+')'
    })
    await this.filterSession(session,this.owner.blocks(this.lastURL)).catch(quiet)
    return session
  }
  async hookFrame(frame){
    if(this.closed||this.sessions.size>40||!/^https?:/.test(frame.url()))return
    const known=this.sessions.get(frame)
    if(known&&await known.cdp.send('Page.getFrameTree').then(()=>true,()=>false))return
    this.sessions.delete(frame)
    // Fails for a frame that shares the page's own target, which is already watched.
    const cdp=await this.owner.ctx.newCDPSession(frame)
    this.sessions.set(frame,await this.hook(cdp,false))
  }
  heard(data,cdp,context,main){
    if(data.type==='title'){
      if(!main||String(data.title).startsWith(mark))return
      this.title=String(data.title).slice(0,180)
      return this.send({type:'title',title:this.title})
    }
    if(data.type==='dragover'){this.dropOK=!!data.ok;return}
    if(!this.foreground)return
    if(data.type==='cursor'){
      this.send({type:'cursor',cursor:/^[a-z-]+$/.test(data.cursor)?data.cursor:'default',editable:!!data.editable})
    }else if(data.type==='link'){
      const url=address(data.url,false)
      if(url)this.send({type:'link',url,focus:!!data.focus})
    }else if(data.type==='context'){
      this.picked=data.image?{src:String(data.src),context,cdp}:null
      this.send({type:'context',image:!!data.image,selection:!!data.selection,editable:!!data.editable,
        text:String(data.text||''),link:address(data.link,false)})
    }else if(data.type==='pick'){
      this.picking={request:++this.owner.requests,cdp,context}
      this.send({...data,box:main?data.box:null,request:this.picking.request})
    }
  }
  // Questions from the page. It is frozen until one is answered.
  ask(box){
    this.dialog={box,request:++this.owner.requests}
    this.askAgain()
  }
  askAgain(){
    if(!this.dialog)return
    const {box,request}=this.dialog
    this.send({type:'dialog',request,kind:box.type(),message:box.message().slice(0,4000),value:box.defaultValue().slice(0,4000),host:hostOf(this.lastURL)})
  }
  async answer(m){
    const dialog=this.dialog
    if(!dialog||dialog.request!==m.request)return
    this.dialog=null
    await (m.ok?dialog.box.accept(dialog.box.type()==='prompt'?String(m.value??'').slice(0,32768):undefined):dialog.box.dismiss()).catch(quiet)
    // Changes that had to wait for it.
    this.owner.enqueue(async()=>{
      if(this.dialog)return
      await this.resize()
      if(this.foreground&&this.lastURL&&!this.direct&&!this.owner.hidden){
        if(this.display.running)this.display.refresh()
        else await this.display.start()
      }
    },this.id)
  }
  async attach(){
    const page=this.page
    const cdp=this.cdp=await this.owner.ctx.newCDPSession(page)
    this.display=new Display(this)
    this.mainId=(await cdp.send('Page.getFrameTree')).frameTree.frame.id
    this.sessions.set('main',await this.hook(cdp,true))
    await this.paint().catch(quiet)
    page.on('framenavigated',frame=>{
      if(this.closed)return
      if(frame!==page.mainFrame()){this.hookFrame(frame).catch(quiet);return}
      const raw=frame.url()
      if(raw.startsWith('chrome-error:'))return
      const was=this.lastURL
      this.lastURL=plain(raw)
      if(hostOf(was)!==hostOf(this.lastURL)){
        this.favicon=this.iconURL=''
        this.filter().catch(quiet)
      }
      if(!this.lastURL && raw!=='about:blank'){
        this.send({type:'problem',message:'Only HTTP and HTTPS pages can be opened here.'})
        return
      }
      clearTimeout(this.monitor)
      this.failedMedia=0
      this.complained=false
      if(youtubeId(raw)){
        if(this.direct)this.pauseMedia()
        this.monitor=setTimeout(()=>this.checkVideo(),10000)
      }
      if(!this.lastURL)this.display.stop().catch(quiet)
      else if(this.foreground&&!this.direct){
        if(this.display.running)this.display.refresh()
        else this.display.start().catch(quiet)
      }
      this.report()
    })
    page.on('framedetached',frame=>this.sessions.delete(frame))
    cdp.on('Page.frameStartedLoading',({frameId})=>{
      if(frameId===this.mainId)this.busy(true)
    })
    cdp.on('Page.frameStoppedLoading',({frameId})=>{
      if(frameId===this.mainId){this.busy(false);this.report();this.display.refresh();this.findIcon().catch(quiet)}
    })
    page.on('domcontentloaded',()=>{
      if(this.direct)this.pauseMedia()
      this.report();this.busy(false);this.display.refresh()
      if(this.foreground&&this.lastURL)this.hear()
    })
    page.on('popup',popup=>this.owner.adopt(popup))
    page.on('dialog',box=>this.ask(box))
    page.on('filechooser',chooser=>this.askFiles(chooser).catch(quiet))
    page.on('response',response=>{
      if(response.status()!==401||!response.request().isNavigationRequest()||!/^\s*(basic|digest)/i.test(response.headers()['www-authenticate']||''))return
      try{if(response.frame()!==page.mainFrame())return}catch{return}
      const url=plain(response.url()),again=this.signing===url
      this.signing=url
      this.send({type:'signin',url,host:new URL(url).host,again,secure:url.startsWith('https:')})
    })
    page.on('requestfailed',request=>{
      if(youtubeId(this.lastURL)&&/\.googlevideo\.com\//.test(request.url())&&request.failure()?.errorText!=='net::ERR_ABORTED'){
        if(++this.failedMedia===3)this.checkVideo()
      }
    })
    page.on('crash',()=>{this.send({type:'problem',message:'This tab crashed. Try reloading it.'})})
    page.on('close',()=>{
      if(this.closed||this.owner.closed)return
      this.send({type:'closed'})
      this.dispose()
      this.owner.tabs.delete(this.id)
      if(this.owner.active===this)this.owner.active=null
    })
    this.lastURL=plain(page.url())
  }
  async findIcon(){
    if(!this.lastURL||!this.context)return
    const host=hostOf(this.lastURL),url=await this.run('surfIcon')
    if(!url||url===this.iconURL)return
    this.iconURL=url
    const icon=await this.owner.icon(url,this.lastURL)
    if(this.iconURL!==url||hostOf(this.lastURL)!==host)return
    this.favicon=icon
    this.send({type:'icon',icon})
  }
  busy(value){this.loading=value;this.send({type:'loading',value})}
  async resize(){
    if(this.dialog)return
    // Keep responsive breakpoints, text and tap targets in client CSS pixels.
    const {viewport:v,clientSize,hd}=this.owner
    const css=hd?layout(clientSize.w,clientSize.h):v
    const width=Math.max(1,Math.round(css.width/this.zoom)),height=Math.max(1,Math.round(css.height/this.zoom))
    const scale=Math.min(v.width,v.height)/Math.min(width,height)
    const metrics=[width,height,v.width,v.height].join('/')
    if(metrics===this.metrics)return
    // Chromium puts the old size back when a screenshot ends, which would undo
    // a resize made during it. Let the current one finish and hold the next.
    const sizing=Promise.withResolvers()
    this.sizing=sizing.promise
    try{
      if(this.display?.shot)await Promise.race([this.display.shot.catch(quiet),sleep(1000)])
      await this.setSize(width,height,scale,v)
      this.area={width,height}
      this.metrics=metrics
    }finally{sizing.resolve()}
  }
  async setSize(width,height,scale,v){
    const params={width,height,screenWidth:width,screenHeight:height,mobile:false,
      scale,deviceScaleFactor:scale,dontSetVisibleSize:true}
    await this.cdp.send('Emulation.setDeviceMetricsOverride',params)
    try{await this.cdp.send('Emulation.setVisibleSize',v)}
    catch{await this.page.setViewportSize(v);await this.cdp.send('Emulation.setDeviceMetricsOverride',params)}
  }
  async report(){
    try{
      const order=++this.lastReport
      const {entries,currentIndex:i}=await this.cdp.send('Page.getNavigationHistory')
      if(order!==this.lastReport||this.closed)return
      const entry=entries[i]
      const title=entry?.title?.startsWith(mark)?'':entry?.title?.slice(0,180)||''
      if(title)this.title=title
      this.send({type:'location',url:this.lastURL,back:i>0,forward:i<entries.length-1,title})
    }catch{}
  }
  pauseMedia(){this.page.evaluate(()=>document.querySelectorAll('video,audio').forEach(m=>m.pause())).catch(quiet)}
  async checkVideo(){
    const url=this.lastURL
    if(!youtubeId(url)||this.direct||this.complained||this.closed)return
    const stalled=await this.page.evaluate(()=>{
      const v=document.querySelector('video')
      return !!v&&(!!v.error||(!v.paused&&v.readyState<2))
    }).catch(()=>false)
    if(stalled&&this.lastURL===url&&!this.direct&&!this.complained){
      this.complained=true
      this.send({type:'videoIssue',url,mediaErrors:this.failedMedia})
    }
  }
  // Playwright's clock would keep running while the page asks whether to leave.
  patient(work){
    let left=30
    return new Promise((resolve,reject)=>{
      const timer=setInterval(()=>{
        if(this.dialog||--left>0)return
        clearInterval(timer)
        this.cdp.send('Page.stopLoading').catch(quiet)
        reject(Error('Slow'))
      },1000)
      work.then(resolve,reject).finally(()=>clearInterval(timer))
    })
  }
  async navigate(action,value,login){
    const ticket=++this.navigationId
    this.busy(true)
    const opts={waitUntil:'commit',timeout:0}
    try{
      if(action==='go'){
        const url=address(value,false)
        if(!url)throw Error('Invalid URL')
        // Home's blank page can land after this and look like a failed load.
        await this.leaving
        if(ticket!==this.navigationId||this.closed)return
        await this.filter(url).catch(quiet)
        const target=new URL(url)
        if(login){target.username=login.user;target.password=login.pass}
        else this.signing=''
        const response=await this.patient(this.page.goto(target.href,opts))
        if(ticket===this.navigationId&&youtubeHost(url)&&response&&response.status()>=500){
          this.busy(false)
          this.send({type:'problem',url,message:'YouTube returned HTTP '+response.status()+'.'})
          return
        }
      } else if(action==='home'){
        const blank=this.patient(this.page.goto('about:blank',opts))
        this.leaving=blank.catch(quiet)
        await blank
      }
      else if(action==='back')await this.patient(this.page.goBack(opts))
      else if(action==='forward')await this.patient(this.page.goForward(opts))
      else if(action==='reload')await this.patient(this.page.reload(opts))
      else if(action==='stop')await this.cdp.send('Page.stopLoading')
      if(ticket===this.navigationId){
        await this.report()
        if(action==='stop'||!this.lastURL)this.busy(false)
      }
    }catch(e){
      if(this.closed||ticket!==this.navigationId)return
      // The newer page is still loading, so this isn't a failure.
      if(/interrupted by another navigation/.test(e.message))return
      const code=e.message.match(/net::(ERR_\w+)/)?.[1]
      this.busy(false)
      // The page asked to stay, or the address was a file that is now downloading.
      if(code==='ERR_ABORTED'||/Download is starting/.test(e.message))return this.report()
      // The viewer has been asked to sign in.
      if(code==='ERR_INVALID_AUTH_CREDENTIALS')return
      this.send({type:'problem',url:action==='go'?address(value,false):'',code,message:e.message==='Slow'?'The site took too long to answer.':code?code.replace(/^ERR_/,'').replaceAll('_',' ').toLowerCase():'The page could not be opened.'})
    }
  }
  // The page wants files. The viewer picks and uploads them, then sends 'files'.
  async askFiles(chooser){
    if(!this.foreground||this.direct)return
    const {accept,folder}=await chooser.element().evaluate(el=>({accept:el.accept||'',folder:!!el.webkitdirectory}))
    this.asked={request:++this.owner.requests,chooser,folder}
    this.send({type:'choose',request:this.asked.request,multiple:chooser.isMultiple(),accept:accept.slice(0,2000),folder})
  }
  async choose(m){
    const {transfer}=this.owner,asked=this.asked,batch=transfer.get(m.batch)
    if(asked?.request!==m.request)return transfer.discard(m.batch)
    this.asked=null
    if(!batch?.files.length){
      await asked.chooser.element().evaluate(el=>el.dispatchEvent(new Event('cancel',{bubbles:true}))).catch(quiet)
      return transfer.discard(m.batch)
    }
    // The page may read these at any time, so they stay until the session ends.
    try{await this.owner.sound.calm(async()=>{
      // Chromium refuses a folder for any tab but the one in front.
      if(asked.folder)await this.page.bringToFront()
      await asked.chooser.setFiles(asked.folder?batch.root:batch.files.map(f=>f.path),{timeout:15000})
    })}
    catch{
      await transfer.discard(m.batch)
      this.send({type:'notice',message:'The page is no longer waiting for files. Try again.'})
    }
  }
  async drop(m){
    const {transfer}=this.owner,{width,height}=this.area,batch=transfer.get(m.batch)
    if(!batch?.files.length)return
    const data={items:[],files:batch.files.map(f=>f.path),dragOperationsMask:1}
    // Unlike mouse events, these use the page's own pixels, not the stream's.
    const drag=type=>this.cdp.send('Input.dispatchDragEvent',{type,data,
      x:clamp(m.x,0,1)*(width-1),y:clamp(m.y,0,1)*(height-1)})
    await drag('dragEnter')
    await drag('dragOver')
    // Pages often show their drop area only once a drag begins.
    await sleep(200)
    this.dropOK=undefined
    await drag('dragOver')
    for(let i=0;i<10&&this.dropOK===undefined;i++)await sleep(30)
    if(this.dropOK!==false)return drag('drop')
    await drag('dragCancel')
    await transfer.discard(m.batch)
    this.send({type:'notice',message:'This page doesn’t accept files there. Try its upload button.'})
  }
  async paste(m){
    const {transfer,clipboard}=this.owner,batch=transfer.get(m.batch)
    const data={text:typeof m.text==='string'?m.text:'',html:typeof m.html==='string'?m.html:''}
    try{
      for(const {name,path} of batch?.files||[]){
        if(name==='image')data.image=await readFile(path,'base64')
        else if(name==='text'||name==='html')data[name]=await readFile(path,'utf8')
      }
      if(!data.text&&!data.html&&!data.image)return
      await clipboard.write(data)
    }catch{
      if(data.text)await this.page.keyboard.insertText(data.text)
      else this.send({type:'notice',message:'Couldn’t paste that.'})
      return
    }finally{if(m.batch)await transfer.discard(m.batch)}
    await this.shortcut('v')
  }
  async shortcut(key){
    const kb=this.page.keyboard,held=this.held.has('Control')
    if(!held)await kb.down('Control')
    try{await kb.press(key)}finally{if(!held)await kb.up('Control')}
  }
  // The picture under the last right-click.
  async imageData(picked){
    // The original file works for images the page itself isn't allowed to read.
    const {frameTree}=await picked.cdp.send('Page.getFrameTree')
    const frames=tree=>[tree.frame,...(tree.childFrames||[]).flatMap(frames)]
    if(/^https?:/.test(picked.src))for(const frame of frames(frameTree)){
      const file=await picked.cdp.send('Page.getResourceContent',{frameId:frame.id,url:picked.src}).catch(quiet)
      if(!file?.content)continue
      const bytes=Buffer.from(file.content,file.base64Encoded?'base64':'utf8')
      return {bytes,vector:/^\W*<(\?xml|!--|!doctype svg|svg)/i.test(bytes.toString('latin1',0,200))}
    }
    const url=await this.evaluate(picked.cdp,picked.context,'pickedImage()')
    return {bytes:Buffer.from(url.split(',')[1],'base64'),drawn:true}
  }
  async copyImage(){
    if(!this.picked)return
    try{
      const {bytes,vector,drawn}=await this.imageData(this.picked)
      await this.owner.clipboard.write({image:bytes.toString('base64'),type:drawn?'image/png':vector?'image/svg+xml':'image/*'})
      await this.owner.share()
    }catch{this.send({type:'notice',message:'Couldn’t copy this image.'})}
  }
  async saveImage(){
    if(!this.picked)return
    try{
      const {bytes,vector}=await this.imageData(this.picked)
      const magic=bytes.toString('latin1',0,12)
      const ext=vector?'.svg':magic.startsWith('\xff\xd8')?'.jpg':magic.startsWith('GIF8')?'.gif':magic.startsWith('RIFF')?'.webp':magic.slice(4,12)==='ftypavif'?'.avif':'.png'
      let name=''
      try{if(/^https?:/.test(this.picked.src))name=decodeURIComponent(new URL(this.picked.src).pathname.split('/').pop())}catch{}
      await this.owner.downloads.offer((name.replace(/\.\w{2,5}$/,'').slice(0,80)||'image')+ext,bytes)
    }catch{this.send({type:'notice',message:'Couldn’t save this image.'})}
  }
  async savePage(kind){
    if(!this.lastURL||this.dialog)return
    const {downloads}=this.owner
    try{
      if(kind==='pdf'){
        const {data}=await this.cdp.send('Page.printToPDF',{printBackground:true,preferCSSPageSize:true})
        await downloads.offer(fileName(this.title,this.lastURL,'.pdf'),Buffer.from(data,'base64'))
      }else{
        await this.display.shot?.catch(quiet)
        const shot=this.display.shot=this.cdp.send('Page.captureScreenshot',{format:'png',fromSurface:true,captureBeyondViewport:false})
        const {data}=await shot.finally(()=>{if(this.display.shot===shot)this.display.shot=null})
        await downloads.offer(fileName(this.title,this.lastURL,'.png'),Buffer.from(data,'base64'))
      }
    }catch{this.send({type:'notice',message:kind==='pdf'?'Couldn’t make a PDF of this page.':'Couldn’t take a screenshot.'})}
    if(kind==='pdf'){
      // Printing lays the page out for paper. Put the screen size back.
      this.metrics=''
      await this.resize()
      this.display.refresh()
    }
  }
  async find(m){
    const result=await this.run('surfFind',String(m.query||'').slice(0,300),clamp(m.step,-1,1)).catch(()=>({count:0,index:0}))
    this.send({type:'found',query:m.query,...result})
  }
  async pick(m){
    const {picking}=this
    if(!picking||picking.request!==m.request)return
    this.picking=null
    if(m.value===undefined)return
    const value=typeof m.value==='number'?Math.trunc(m.value):String(m.value).slice(0,100)
    await this.evaluate(picking.cdp,picking.context,'surfPick('+JSON.stringify(value)+')')
  }
  // A finger on the viewer is a finger on the page: Chromium then does the
  // scrolling, momentum included, without waiting for the network.
  touch(m){
    const send=(type,extra)=>this.cdp.send('Input.dispatchTouchEvent',{type,touchPoints:[],...extra}).catch(quiet)
    const spot=()=>[{x:clamp(m.x,0,1)*(this.owner.viewport.width-1),y:clamp(m.y,0,1)*(this.owner.viewport.height-1),id:1}]
    if(m.phase==='start'){
      if(this.touching)send('touchCancel')
      this.display.scroll()
      // The finger's own timing sets the speed, not when each message arrived.
      this.touching={base:Date.now()-Math.max(clamp(m.now,0,1e12),clamp(m.t,0,1e12))-15,last:0,from:spot()[0]}
    }
    if(!this.touching)return
    const time=this.touching.last=Math.max(this.touching.last,clamp(m.t,0,1e12))
    const timestamp=(this.touching.base+time)/1000
    if(m.phase==='start')this.touching.began=time
    if(m.phase==='start')send('touchStart',{touchPoints:spot(),timestamp})
    if(m.phase==='move'){
      this.display.scroll()
      const {from,began}=this.touching,[to]=spot()
      this.touching.from=null
      if(from){
        // Chromium drops the movement that starts a scroll. Keep that part tiny,
        // or a first message that comes late would lose most of the swipe.
        const far=Math.hypot(to.x-from.x,to.y-from.y),near=7*this.owner.viewport.width/this.owner.clientSize.w
        if(far>near)send('touchMove',{touchPoints:[{x:from.x+(to.x-from.x)*near/far,y:from.y+(to.y-from.y)*near/far,id:1}],timestamp:(this.touching.base+began+(time-began)*near/far)/1000})
      }
      send('touchMove',{touchPoints:spot(),timestamp})}
    if(m.phase==='end'||m.phase==='cancel'){
      this.touching=null
      send(m.phase==='end'?'touchEnd':'touchCancel',{timestamp})
    }
  }
  input(m){
    if(m.type==='release'&&this.touching)this.touch({phase:'cancel',t:this.touching.last})
    if(m.type!=='release'&&m.action!=='move')this.owner.lastInput=performance.now()
    if(m.type==='pointer'&&m.action==='touch')return this.touch(m)
    if(m.type==='pointer'){
      const type={down:'mousePressed',up:'mouseReleased',move:'mouseMoved',wheel:'mouseWheel'}[m.action]
      if(typeof type!=='string')return
      const p={type,x:clamp(m.x,0,1)*(this.owner.viewport.width-1),y:clamp(m.y,0,1)*(this.owner.viewport.height-1),
        modifiers:clamp(m.mod,0,15)|0,buttons:clamp(m.buttons,0,31)|0}
      if(type==='mouseWheel'){
        this.display.motion()
        p.deltaX=clamp(m.dx,-2500,2500);p.deltaY=clamp(m.dy,-2500,2500)
      }else if(type!=='mouseMoved'){
        p.button=['left','middle','right'][m.button]||'left'
        p.clickCount=clamp(m.count,1,3)|0
      }
      this.cdp.send('Input.dispatchMouseEvent',p).catch(quiet)
      return
    }
    this.inputQueue=this.inputQueue.then(()=>this.key(m)).catch(quiet)
  }
  async key(m){
    const kb=this.page.keyboard
    if(m.type==='text'&&typeof m.text==='string')return kb.insertText(m.text.slice(0,32768))
    if(m.type==='release'){
      for(const key of this.held)await kb.up(key).catch(quiet)
      this.held.clear()
    }
    if(m.type==='copy')return this.shortcut('c')
    if(m.type==='cut')return this.shortcut('x')
    if(m.type==='paste')return this.paste(m)
    if(m.type==='copyImage')return this.copyImage()
    if(m.type==='saveImage')return this.saveImage()
    if(m.type==='pdf'||m.type==='shot')return this.savePage(m.type)
    if(m.type==='find')return this.find(m)
    if(m.type==='pick')return this.pick(m)
    if(m.type==='drop')return this.drop(m)
    if(m.type!=='key'||typeof m.key!=='string'||m.key.length>24)return
    if(m.down){
      if(this.held.size>30)return
      this.held.add(m.key)
      await kb.down(m.key)
    }else{
      this.held.delete(m.key)
      await kb.up(m.key)
    }
  }
  dispose(){
    this.closed=true
    clearTimeout(this.monitor)
    this.display?.stop().catch(quiet)
    this.tap?.close()
    this.tap=null
  }
  async close(){
    this.dispose()
    await this.page.close().catch(quiet)
  }
}
