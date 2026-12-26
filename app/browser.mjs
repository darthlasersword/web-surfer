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
import {address,size,layout,youtubeId,youtubeHost,isPrivate} from './public/navigation.mjs'
import {threats} from './threats.mjs'
import {Display,profiles} from './display.mjs'
import {Pace,Ease} from './pace.mjs'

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
const fileName=(title,url,ext)=>((title||hostOf(url)||'page').replace(/\s+/g,' ').slice(0,80)+ext)
const within=(work,ms)=>{
  const stop=new AbortController()
  return Promise.race([work,sleep(ms,null,{signal:stop.signal}).then(()=>{throw Error('Timed out')})]).finally(()=>stop.abort())
}

// What is looked at before it loads: pages, frames, scripts and anything at home.
const watched=[{resourceType:'Document'},{resourceType:'Script'},...['localhost','*.localhost','127.*','0.*','10.*','172.*','192.168.*','169.254.*','100.*','[*','*.local','*.lan','*.home','*.internal','*.ts.net'].flatMap(h=>['://'+h+'/*','://'+h+':*'].map(u=>({urlPattern:'http*'+u})))]

// Runs in that blank page.
function holdWindows(contextId){
  const held=new Map()
  let id=0
  const tell=(sessionId,method,params={})=>chromium.send(JSON.stringify({id:++id,method,params,sessionId}))
  chromium.onmessage=text=>{
    const {method,params,sessionId}=JSON.parse(text)
    if(method==='Target.attachedToTarget'){
      const {targetId,openerId,browserContextId}=params.targetInfo,watch=openerId&&browserContextId===contextId
      if(watch){
        held.set(params.sessionId,targetId)
        tell(params.sessionId,'Fetch.enable',{patterns:[{resourceType:'Document'}]})
      }
      // Its own tab has taken over by then.
      setTimeout(()=>{held.delete(params.sessionId);tell(undefined,'Target.detachFromTarget',{sessionId:params.sessionId})},watch?15000:0)
    }else if(method==='Fetch.requestPaused'){
      const {requestId,request,frameId}=params,targetId=held.get(sessionId)
      verdict(request.url,targetId,frameId===targetId).catch(()=>'').then(bad=>
        tell(sessionId,bad?'Fetch.failRequest':'Fetch.continueRequest',{requestId,...(bad?{errorReason:bad}:{})}))
    }
  }
  tell(undefined,'Target.setAutoAttach',{autoAttach:true,waitForDebuggerOnStart:false,flatten:true,filter:[{type:'page'},{exclude:true}]})
}

export class BrowserSession {
  constructor(ws){
    this.ws=ws
    this.videoWs=null
    this.pace=new Pace()
    this.ease=new Ease()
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
    this.trusted=new Set()
    this.turned=new Map()
    this.resume=randomBytes(24).toString('hex')
    this.downloads=new Downloads(this.transfer,event=>this.send(event))
    this.downloads.dangerous=url=>this.dangerous(url)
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
    this.pace.reset()
    this.active?.syncVideoTap(true)
    this.active?.display.flush()
  }
  detachVideo(ws){
    if(this.videoWs!==ws)return
    // Pictures that were on their way are lost, and later ones need them. Start over on the main lane.
    this.videoWs=null
    this.pace.reset()
    this.active?.syncVideoTap(true)
  }
  // What the viewer decides. Sent again whenever it reconnects.
  configure(init){
    this.profile=Object.hasOwn(profiles,init.quality)?profiles[init.quality]:profiles.auto
    this.clientSize={w:init.w,h:init.h}
    this.hd=init.hd!==false
    this.target=this.profile.short
    this.pace.limit(this.profile.bitrate||9_500_000,this.profile.short)
    this.block=init.block!==false
    this.theme=init.theme==='light'?'light':'dark'
    this.touch=!!init.touch
    this.muted=!!init.muted
    if(typeof init.video==='string')this.videoCodec=init.video==='h264'?'h264':''
    this.setAllowed(init.allow)
    this.fit()
  }
  fit(){this.viewport=size(this.clientSize.w,this.clientSize.h,this.profile.max,this.hd,Math.min(this.target,this.ease.level||Infinity))}
  // See `Ease`.
  film(data,tab){
    if(!this.hd||tab.touching||tab.display?.png)return
    const {width,height}=layout(this.clientSize.w,this.clientSize.h)
    clearTimeout(this.filmed)
    this.filmed=setTimeout(()=>{if(this.ease.over())this.refit()},6000)
    this.filmed.unref()
    if(this.ease.film({frames:clamp(data.frames,0,1000),dropped:clamp(data.dropped,0,1000)},performance.now(),this.target,Math.min(width,height)))this.refit()
  }
  refit(){Promise.resolve(this.receive({type:'resize',...this.clientSize})).catch(quiet)}
  setAllowed(hosts){this.allowed=new Set(Array.isArray(hosts)?hosts.filter(h=>typeof h==='string').slice(0,2000):[])}
  // Whether a site is known to be dangerous, unless someone chose to open it anyway.
  dangerous(url){const host=hostOf(url);return this.block&&!!host&&!this.trusted.has(host)&&threats.has(host)}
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
    // private helper pages may ask. No website may, or it could record other tabs. Chromium
    // doesn't always heed this, so patchPage takes the way to ask out of every page as well.
    await this.downloads.cdp.send('Browser.setPermission',{permission:{name:'display-capture'},setting:'denied',browserContextId:this.downloads.context})
    await this.watchWindows().catch(quiet)
    this.welcome(false)
  }
  // A window opened by a site begins loading before its tab here is ready to look at it. So a
  // blank page, in a context of its own that no site can reach, checks the first requests of
  // each new one. Playwright holds a new window until its own scripts are in, which leaves time
  // for this. Never let this release a window itself: that would be before patchPage has run,
  // and a site could then record other tabs (see test/security.mjs).
  async watchWindows(){
    const ctx=await this.browser.newContext(),page=await ctx.newPage(),cdp=await ctx.newCDPSession(page)
    const {targetInfo}=await cdp.send('Target.getTargetInfo')
    await page.exposeFunction('verdict',(url,targetId,main)=>{
      if(!this.dangerous(url))return ''
      const tab=main&&[...this.tabs.values()].find(t=>t.mainId===targetId)
      if(tab){tab.stopped(url);return 'Aborted'}
      // A window is only reported once it shows something, if only an error.
      if(main)this.turned.set(targetId,url)
      return 'BlockedByClient'
    })
    await this.downloads.cdp.send('Target.exposeDevToolsProtocol',{targetId:targetInfo.targetId,bindingName:'chromium'})
    await page.reload()
    await page.evaluate(holdWindows,this.downloads.context)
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
      const {theme,touch}=this
      this.configure(init)
      this.last=this.active?.id
      await this.active?.display.stop()
      this.active=null
      this.hidden=false
      await Promise.all([...this.tabs.values()].map(async tab=>{
        await tab.filter().catch(quiet)
        await Promise.all([...tab.sessions.values()].map(s=>tab.guard(s).catch(quiet)))
        if(theme!==this.theme)await tab.paint().catch(quiet)
        if(touch!==this.touch)await Promise.all([...tab.sessions.values()].map(s=>tab.feel(s.cdp).catch(quiet)))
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
      const turned=this.turned.get(tab.mainId)
      if(turned){this.turned.delete(tab.mainId);tab.stopped(turned)}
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
    if(m.type==='ack'){
      const tab=this.tabs.get(m.tab)
      if(m.kind==='H')tab?.confirmed(m.serial)
      else if(m.kind==='S')tab?.display?.ackStill(m.serial)
      else tab?.display?.ack(m.serial)
      return
    }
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
      await all(async tab=>{await tab.filter();await Promise.all([...tab.sessions.values()].map(s=>tab.guard(s)))})
      this.send({type:'blocking',block:this.block})
      return
    }
    if(m.type==='theme'){
      this.theme=m.value==='light'?'light':'dark'
      return all(tab=>tab.paint())
    }
    if(m.type==='trust'){
      if(typeof m.host==='string'&&m.host)this.trusted.add(m.host.toLowerCase())
      return
    }
    if(m.type==='forgetDownload')return this.downloads.cancel(m.id)
    if(m.type==='resize'||m.type==='quality'){
      if(m.type==='quality'){
        if(typeof m.value!=='string'||!Object.hasOwn(profiles,m.value))return
        this.profile=profiles[m.value]
        this.target=this.profile.short
        this.pace.limit(this.profile.bitrate||9_500_000,this.profile.short)
      }else{
        this.clientSize={w:m.w,h:m.h}
        if(typeof m.hd==='boolean'&&m.hd!==this.hd){this.hd=m.hd;this.target=this.profile.short}
      }
      this.fit()
      const tab=this.active
      if(!tab)return
      await tab.resize()
      // A phone's keyboard takes half the screen. Keep the field being typed in above it.
      if(this.touch&&tab.editing)tab.run('surfReveal').catch(quiet)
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
    this.scale=1
    this.zoom=1
    this.sessions=new Map()
    this.audioSeq=0
    this.videoSeq=0
    this.lastAudioAt=0
    this.lastWebcodecsAt=0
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
    return true
  }
  snapshot(){return {id:this.id,url:this.lastURL,title:this.title,icon:this.favicon,loading:this.loading,zoom:this.zoom}}
  // Looks at every page, frame and script before it loads, and stops those from dangerous sites.
  async guard(s){
    const on=this.owner.block
    if(on===!!s.guarded)return
    s.guarded=on
    if(!on)return s.cdp.send('Fetch.disable')
    if(!s.watching){
      s.watching=true
      s.cdp.on('Fetch.requestPaused',({requestId,request,resourceType,frameId})=>{
        const top=resourceType==='Document'&&frameId===this.mainId
        // Sites have no business with this PC, the router or anything else at home.
        const prying=!top&&isPrivate(hostOf(request.url))&&this.lastURL&&!isPrivate(hostOf(this.lastURL))
        const bad=prying||this.owner.dangerous(request.url),page=bad&&top
        if(page)this.stopped(request.url)
        // Stopping a page this way leaves the one before it in place.
        s.cdp.send(bad?'Fetch.failRequest':'Fetch.continueRequest',{requestId,...(bad?{errorReason:page?'Aborted':'BlockedByClient'}:{})}).catch(quiet)
      })
    }
    await s.cdp.send('Fetch.enable',{patterns:watched})
  }
  stopped(url){
    this.busy(false)
    this.send({type:'problem',url:plain(url),danger:hostOf(url),message:hostOf(url)+' is on a list of sites that spread malware, steal passwords or run scams. It was stopped before it could load.'})
  }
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
  // Tells sites which theme the viewer uses.
  async paint(){
    await this.page.emulateMedia({colorScheme:this.owner.theme})
  }
  async setZoom(value){
    this.zoom=clamp(value,.25,5)||1
    await this.cdp.send('Emulation.setPageScaleFactor',{pageScaleFactor:1}).catch(quiet)
    await this.resize()
    this.display.refresh()
  }
  // Sound and 60 fps video. Only the tab in view streams.
  listen(){
    this.tap?.use(this.foreground&&!this.direct&&!this.owner.hidden&&!this.owner.muted)
    this.syncVideoTap(false)
  }
  syncVideoTap(key=false){
    if(!this.tap?.hasVideo)return
    const on=this.owner.videoCodec==='h264'&&!this.owner.profile?.png&&this.foreground&&!this.direct&&!this.owner.hidden&&!!this.lastURL
    if(!on){
      this.lastWebcodecsAt=0
      this.tap.setVideo({on:false})
      return
    }
    const {pace}=this.owner
    const f=this.display?this.display.frame(this.owner.hd?pace.level:1080):(this.owner.viewport||{width:1920,height:1080})
    const {profile}=this.owner
    // A new full picture makes everything before it irrelevant.
    if(key){pace.reset();this.tap.hold(false)}
    this.tap.setVideo({
      on:true,
      maxW:f.width,
      maxH:f.height,
      fps:profile.fps||60,
      bitrate:Math.round(Math.max(pace.rate,500_000)),
      quality:Math.min(.94,(profile.jpeg||92)/100+.06),
      key:!!key
    })
    this.wake()
  }
  // Capturing a page that has already come to rest gives no picture until it paints again.
  // Taking a screenshot makes it do that.
  wake(tries=0){
    clearTimeout(this.waking)
    if(this.webcodecsStreaming)return
    this.waking=setTimeout(()=>{
      if(this.closed||!this.foreground||this.direct||this.owner.hidden||!this.tap?.hasVideo||this.webcodecsStreaming)return
      this.cdp.send('Page.captureScreenshot',{format:'jpeg',quality:1,fromSurface:true,captureBeyondViewport:false}).catch(quiet)
      if(tries<8)this.wake(tries+1)
    },150+tries*200)
  }
  // The viewer has a video picture. Lets the encoder go on if it was waiting.
  confirmed(serial){
    const now=performance.now(),{pace}=this.owner
    pace.ack(serial,now)
    this.steer(now)
  }
  steer(now){
    if(!this.tap?.hasVideo)return
    const {pace}=this.owner
    pace.watching=this.audioActive&&now-this.owner.lastInput>1500
    const full=pace.full(now)
    this.tap.hold(full)
    clearTimeout(this.unstick)
    // An answer that never comes must not leave the picture frozen.
    if(full)this.unstick=setTimeout(()=>this.steer(performance.now()),1000)
    if(pace.adapt(now,full,this.owner.hd))this.syncVideoTap(false)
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
        this.display.sharp=null
        const now=this.lastWebcodecsAt,data=Buffer.from(body,'base64')
        this.videoSeq=(this.videoSeq+1)>>>0
        if(!this.packet('H',data,this.videoSeq,this.hostStamp(wall)))return
        this.owner.pace.sent(this.videoSeq,data.length,now)
        this.steer(now)
      }
      tap.onstill=(wall,body)=>{
        if(this.webcodecsStreaming)this.display?.still(Buffer.from(body,'base64'),this.hostStamp(wall))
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
    const {result,exceptionDetails}=await cdp.send('Runtime.evaluate',{expression,contextId,returnByValue:true,awaitPromise:true})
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
    await this.feel(cdp).catch(quiet)
    await cdp.send('Page.addScriptToEvaluateOnNewDocument',{
      worldName:world,runImmediately:true,
      source:'('+observePage.toString()+')('+JSON.stringify(binding)+','+this.owner.touch+')'
    })
    await this.filterSession(session,this.owner.blocks(this.lastURL)).catch(quiet)
    await this.guard(session).catch(quiet)
    return session
  }
  // A page seen on a touch screen is told so. It then offers what a finger can use, and
  // there is no thin scroll bar at the edge to hit by mistake.
  async feel(cdp){
    const {touch}=this.owner
    await cdp.send('Emulation.setTouchEmulationEnabled',{enabled:touch,maxTouchPoints:5})
    await cdp.send('Emulation.setScrollbarsHidden',{hidden:touch})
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
      this.send({type:'cursor',cursor:/^[a-z-]+$/.test(data.cursor)?data.cursor:'default'})
    }else if(data.type==='editing'){
      this.editing=!!data.on
      this.send({type:'editing',on:this.editing,tapped:!!data.tapped,mode:/^[a-z]{3,8}$/.test(data.mode)?data.mode:''})
    }else if(data.type==='scale'){
      if(main)this.scale=clamp(data.value,.1,10)||1
    }else if(data.type==='stops'){
      const t=this.touching||this.leaving
      if(t&&!t.asked){
        t.asked=true
        this.snaps=data.size>40
        if(data.size>40)t.stops={axis:data.axis==='x'?'x':'y',size:clamp(data.size,40,1e5),into:clamp(data.into,-1e5,1e5)}
        t.onstops?.()
      }
    }else if(data.type==='snaps'){
      this.snaps=true
    }else if(data.type==='film'){
      this.owner.film(data,this)
    }else if(data.type==='pinch'){
      this.startPinch().catch(quiet)
    }else if(data.type==='fields'){
      if(main&&Array.isArray(data.boxes))this.send({type:'fields',boxes:data.boxes.slice(0,40)})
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
      // A window a site opened may have loaded before it could be watched.
      if(this.owner.dangerous(raw)){this.stopped(raw);this.lastURL='';page.goto('about:blank').catch(quiet);return}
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
  // Where on the streamed picture a spot is. Input uses the picture's own pixels.
  spot(x,y){
    const {width,height}=this.owner.viewport
    // Chromium multiplies what it is given by the page's zoom.
    return {x:clamp(clamp(x,0,1)*width,0,width-1)/this.scale,y:clamp(clamp(y,0,1)*height,0,height-1)/this.scale}
  }
  dispatchTouch(type,points=[],timestamp){
    const touchPoints=points.map(p=>({...p,x:p.x/this.scale,y:p.y/this.scale}))
    return this.cdp.send('Input.dispatchTouchEvent',{type,touchPoints,timestamp}).catch(quiet)
  }
  // Zooming with two fingers. Chromium's own version forgets that the page is drawn larger
  // than its layout, so it would zoom in on a spot far from the fingers. Its part is only to
  // tell whether the page wants them. From then on the zoom and place are set outright.
  async startPinch(){
    const t=this.touching
    if(!t||t.zoom||!(t.pair?.length>1))return
    t.zoom={}
    const now=t.pair,{first}=t
    this.dispatchTouch('touchCancel')
    const [view,{result}]=await Promise.all([within(this.run('surfView'),500),
      this.cdp.send('Runtime.evaluate',{expression:'document.documentElement',contextId:this.context})])
    if(this.touching&&this.touching!==t||!result.objectId)return
    t.zoom={from:view.early&&first||now,view,root:result.objectId}
    this.stepPinch(t)
  }
  async stepPinch(t){
    const z=t.zoom
    if(!z.view||z.busy)return
    z.busy=true
    try{
      for(let done;done!==t.pair;){
        done=t.pair
        const {width,height}=this.owner.viewport,v=z.view
        const about=([a,b])=>({x:(a.x+b.x)/2*v.w/width,y:(a.y+b.y)/2*v.h/height,span:Math.max(20,Math.hypot((a.x-b.x)*v.w/width,(a.y-b.y)*v.h/height))})
        const was=about(z.from),is=about(done),scale=clamp(v.scale*is.span/was.span,1,4)
        const w=v.w/scale,h=v.h/scale
        const left=clamp(v.left+was.x/v.scale-is.x/scale,0,Math.max(0,v.endX-w)),top=clamp(v.top+was.y/v.scale-is.y/scale,0,Math.max(0,v.endY-h))
        this.scale=scale
        z.now={...v,scale,left,top}
        await Promise.all([this.cdp.send('Emulation.setPageScaleFactor',{pageScaleFactor:scale}),
          this.cdp.send('DOM.scrollIntoViewIfNeeded',{objectId:z.root,rect:{x:left-v.rootX,y:top-v.rootY,width:w,height:h}})])
      }
    }catch{}finally{z.busy=false}
  }
  // Fingers on the viewer are fingers on the page. Chromium then does the rest as on any
  // touch screen: it scrolls and glides without waiting for the network, tells a tap from
  // the touch that stops a glide, finds the link under a wide thumb, and zooms with two fingers.
  touch(m){
    const send=(...args)=>this.dispatchTouch(...args)
    const {width,height}=this.owner.viewport,k=width/this.owner.clientSize.w
    const points=(Array.isArray(m.points)?m.points:[]).slice(0,10).filter(Array.isArray).map(([id,x,y,r])=>{
      // A phone can report anything from a pinpoint to a whole thumb.
      const radius=clamp(r,12,20)*k
      return {id:clamp(id,0,31)|0,x:clamp(clamp(x,0,1)*width,0,width-1),y:clamp(clamp(y,0,1)*height,0,height-1),radiusX:radius,radiusY:radius,force:1}
    })
    if(m.phase==='start'&&points.length){
      this.carrying?.();this.carrying?.()
      if(points.length===1){
        if(this.touching&&!this.touching.zoom)send('touchCancel')
        this.touching={last:0,from:points[0],start:points[0],trail:[]}
        this.selecting=false
      }else if(this.touching)this.touching.from=null
    }
    const t=this.touching
    if(!t){
      if(!this.selecting)return
      if(m.phase==='move'&&points.length)this.extend(m.points[0][1],m.points[0][2])
      if(m.phase==='end'||m.phase==='cancel'){this.selecting=false;this.run('surfChosen').catch(quiet)}
      return
    }
    if(points.length>1){t.pair=points;t.first??=points}else t.first=null
    if(t.zoom){
      this.display.scroll()
      if(m.phase==='cancel'||!points.length){this.touching=null;return}
      if(points.length>1){
        // Fingers came or went, so what they hold now is the new starting point.
        if(m.phase!=='move'&&t.zoom.now){t.zoom.from=points;t.zoom.view=t.zoom.now}
        t.lone=null
        this.stepPinch(t)
        return
      }
      // One finger is left. It may just be slower to lift, but if it moves on, it scrolls.
      t.lone??=points[0]
      if(Math.hypot(points[0].x-t.lone.x,points[0].y-t.lone.y)<10*k)return
      this.touch({...m,phase:'start'})
      return
    }
    // The finger's own timing sets the speed, not when each message arrived. The quickest
    // message so far shows how far apart the two clocks are.
    const time=clamp(m.t,0,1e12),apart=Date.now()-Math.max(time,clamp(m.now,0,1e12))
    this.apart=this.apart===undefined||apart-this.apart>1000?apart:Math.min(apart,this.apart+.5)
    const stamp=time=>t.last=Math.max(t.last,(this.apart+time)/1000)
    if(m.phase==='start'&&points.length){
      t.began=time
      if(points.length===1&&!t.trail.length)t.trail.push({point:points[0],time})
      this.display.scroll()
      return send(points.length===1?'touchStart':'touchMove',points,stamp(time))
    }
    if(m.phase==='move'&&points.length){
      this.display.scroll()
      const {from}=t,[to]=points
      t.trail.push({point:to,time})
      if(t.trail.length>4)t.trail.shift()
      t.from=null
      if(from&&points.length===1){
        // Chromium drops the movement that starts a scroll. Keep that part tiny, or a
        // first message that comes late would lose most of the swipe.
        const far=Math.hypot(to.x-from.x,to.y-from.y),near=Math.max(16,7*k)
        if(far>near)send('touchMove',[{...to,x:from.x+(to.x-from.x)*near/far,y:from.y+(to.y-from.y)*near/far}],stamp(t.began+(time-t.began)*near/far))
      }
      return send('touchMove',points,stamp(time))
    }
    if(m.phase==='end'&&points.length)return send('touchMove',points,stamp(time))
    this.touching=null
    const leave=()=>{
      clearTimeout(t.waiting)
      this.leaving=this.carrying=null
      if(m.phase!=='end'||!this.carry(t,k,time,stamp))send(m.phase==='end'?'touchEnd':'touchCancel',[],stamp(time))
    }
    // The quickest of flicks is over before the page could say how it wants to stop.
    if(m.phase==='end'&&!t.asked&&t.trail.length>1){
      this.leaving=t
      this.carrying=t.onstops=leave
      t.waiting=setTimeout(leave,this.snaps?500:80)
    }else leave()
  }
  // On a page that asks to stop at every item, such as one of short videos, a flick should move
  // on by one. Chromium takes the nearest item as reached, so a finger that has pulled the next
  // one halfway in would skip it. So the finger goes on just past the middle by itself and then
  // stops, which leaves one place to settle. Returns false if this isn't such a flick.
  carry({stops,start,trail,pair},k,time,stamp){
    if(!stops||pair||trail.length<2)return false
    const {axis,size,into}=stops,css=k*this.scale,end=trail.at(-1),from=trail[0]
    const speed=(from.point[axis]-end.point[axis])/css/Math.max(1,end.time-from.time),way=Math.sign(speed)
    if(Math.abs(speed)<.25||time-end.time>60)return false
    // The part of the way that only served to start the scroll is lost. See `near` above.
    const pulled=(start[axis]-end.point[axis])/css,moved=Math.sign(pulled)*Math.max(0,Math.abs(pulled)-Math.max(16,7*k)/css)
    const at=(into+moved)/size,first=Math.round(into/size),next=clamp(way>0?Math.floor(at)+1:Math.ceil(at)-1,first-1,first+1)
    const far=Math.max(0,(next-way*.4-at)*way)*size,pace=clamp(Math.abs(speed),1.5,6),began=performance.now()
    let timer,gone=0
    const go=(to,when)=>{gone=to;this.dispatchTouch('touchMove',[{...end.point,[axis]:end.point[axis]-way*to*css}],stamp(when))}
    const finish=()=>{
      clearInterval(timer);this.carrying=null
      if(gone<far)go(far,time+performance.now()-began)
      this.display.scroll()
      // A pause before letting go is what tells Chromium that nothing is left of the flick.
      this.dispatchTouch('touchEnd',[],stamp(time+performance.now()-began+120))
    }
    if(!far){finish();return true}
    this.carrying=finish
    timer=setInterval(()=>{
      const passed=performance.now()-began
      if(passed*pace>=far)finish()
      else go(passed*pace,time+passed)
    },8)
    return true
  }
  // A finger held still. On text it selects a word, and moving on selects more. Elsewhere
  // it is a right-click, unless the page is using that finger itself, as games do.
  async hold(m){
    const held=this.touching
    if(!held)return
    const found=await within(this.run('surfHold',clamp(m.x,0,1),clamp(m.y,0,1)),400).catch(()=>({menu:true}))
    if(!found||this.touching!==held)return
    this.touching=null
    await this.dispatchTouch('touchCancel')
    if(found.text){this.selecting=true;return}
    const p={...this.spot(found.x??m.x,found.y??m.y),button:'right',clickCount:1}
    this.cdp.send('Input.dispatchMouseEvent',{type:'mousePressed',...p,buttons:2}).catch(quiet)
    this.cdp.send('Input.dispatchMouseEvent',{type:'mouseReleased',...p,buttons:0}).catch(quiet)
  }
  // Only the newest place matters, so a slow page is asked once at a time.
  async extend(x,y){
    this.reach=[x,y]
    if(this.extending)return
    this.extending=true
    try{
      while(this.reach&&this.selecting){
        const [x,y]=this.reach
        this.reach=null
        await this.run('surfExtend',clamp(x,0,1),clamp(y,0,1))
      }
    }catch{}finally{this.extending=false}
  }
  input(m){
    if(m.type==='release'&&this.touching){
      this.touching=null
      this.dispatchTouch('touchCancel')
    }
    // Moving a mouse about is not yet doing something. Dragging with it is.
    if(m.type!=='release'&&(m.action!=='move'||m.buttons)){
      this.owner.lastInput=performance.now()
      this.display.sharp=null
    }
    if(m.type==='pointer'&&m.action==='touch')return this.touch(m)
    if(m.type==='pointer'&&m.action==='hold')return this.hold(m).catch(quiet)
    if(m.type==='pointer'){
      const type={down:'mousePressed',up:'mouseReleased',move:'mouseMoved',wheel:'mouseWheel'}[m.action]
      if(typeof type!=='string')return
      const p={type,...this.spot(m.x,m.y),modifiers:clamp(m.mod,0,15)|0,buttons:clamp(m.buttons,0,31)|0}
      if(type==='mouseWheel'){
        this.display.motion()
        p.deltaX=clamp(m.dx,-2500,2500);p.deltaY=clamp(m.dy,-2500,2500)
      }else if(type!=='mouseMoved'){
        p.button=['left','middle','right'][m.button]||'left'
        p.clickCount=clamp(m.count,1,3)|0
      }else if(p.buttons&1)p.button='left'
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
    clearTimeout(this.unstick)
    this.display?.stop().catch(quiet)
    this.tap?.close()
    this.tap=null
  }
  async close(){
    this.dispose()
    await this.page.close().catch(quiet)
  }
}
