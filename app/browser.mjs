import {blockedURLs,cosmetic,blockingScript} from './blocker.mjs'
import {openSites,SiteError} from './sites.mjs'
import {randomBytes} from 'node:crypto'
import {bundledBrowser} from './bundle.mjs'
import {chromium} from 'playwright-core'
import {captureSound} from './capture.mjs'
import {address,size,layout,youtubeId,youtubeHost} from './public/navigation.mjs'
import {Display,profiles} from './display.mjs'

const clamp=(v,a,b)=>Math.min(b,Math.max(a,Number(v)||0))
const quiet=()=>{}
const random=()=>randomBytes(18).toString('hex')
const valid=id=>Number.isInteger(id)&&id>0&&id<=0xffffffff
const MAX_TABS=24

// This runs in an isolated Chromium execution world. Remote content never sees
// the host socket, authentication material or the contents of other tabs.
function observePage(name){
  const post=data=>globalThis[name](JSON.stringify(data))
  let lastCursor,lastEditable
  function report(e){
    const el=e.composedPath()[0]
    if(!(el instanceof Element))return
    const cursor=getComputedStyle(el).cursor
    const editable=el.matches('textarea,input:not([type=button],[type=checkbox],[type=radio],[type=range],[type=submit],[type=file])')||el.isContentEditable
    if(lastCursor!==cursor||lastEditable!==editable){
      lastCursor=cursor;lastEditable=editable
      post({type:'cursor',cursor,editable})
    }
  }
  for(const ev of ['focusin','focusout','pointerover','pointerdown'])addEventListener(ev,report,true)
  function openLink(e){
    if(!e.isTrusted||!(e.button===1||e.button===0&&(e.ctrlKey||e.metaKey)))return
    const a=e.composedPath().find(el=>el instanceof HTMLAnchorElement&&el.href)
    if(!a||!/^https?:$/.test(a.protocol)||a.hasAttribute('download'))return
    e.preventDefault()
    e.stopImmediatePropagation()
    post({type:'link',url:a.href,focus:e.shiftKey})
  }
  addEventListener('click',openLink,true)
  addEventListener('auxclick',openLink,true)
  if(window!==top)return
  function watch(){
    if(!document.head)return
    let lastTitle,titleEl
    const titleObs=new MutationObserver(update)
    function bindTitle(){
      const el=document.head.querySelector('title')
      if(el===titleEl)return
      titleObs.disconnect()
      titleEl=el
      if(el)titleObs.observe(el,{subtree:true,childList:true,characterData:true})
    }
    function update(){
      bindTitle()
      const title=document.title.trim().slice(0,180)
      if(lastTitle!==title){lastTitle=title;post({type:'title',title})}
    }
    update()
    new MutationObserver(update).observe(document.head,{childList:true})
  }
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',watch,{once:true})
  else watch()
}

export class BrowserSession {
  constructor(ws){
    this.ws=ws
    this.tabs=new Map()
    this.popupId=0x80000000
    this.queue=Promise.resolve()
    this.pending=0
    this.closed=false
    this.active=null
  }
  send(event){if(!this.closed&&this.ws.readyState===1)this.ws.send(JSON.stringify(event))}
  async start(init){
    const executablePath=bundledBrowser()
    this.profile=Object.hasOwn(profiles,init.quality)?profiles[init.quality]:profiles.auto
    this.audioCodec=init.audio==='qoa'?'qoa':'pcm'
    this.clientSize={w:init.w,h:init.h}
    this.hd=init.hd!==false
    this.target=1080
    this.viewport=size(init.w,init.h,this.profile.max,this.hd)
    // Each client gets a temporary profile. All its tabs share one browser context.
    const args=[
      '--disable-notifications','--noerrdialogs','--autoplay-policy=no-user-gesture-required',
      '--disable-blink-features=AutomationControlled'
    ]
    if(!init.gpu)args.push('--disable-gpu','--disable-accelerated-video-decode','--disable-accelerated-video-encode')
    const options={
      headless:true, executablePath, chromiumSandbox:true,
      ...(process.env.WEB_SURFER_PROXY?{proxy:{server:process.env.WEB_SURFER_PROXY}}:{}),
      ignoreDefaultArgs:['--enable-unsafe-swiftshader','--disable-popup-blocking','--hide-scrollbars','--disable-back-forward-cache'],
      args,handleSIGINT:false,handleSIGTERM:false
    }
    const context={viewport:this.viewport,acceptDownloads:false,colorScheme:'dark',deviceScaleFactor:1}
    this.block=init.block!==false
    const browser=await chromium.launch(options)
    if(this.closed){await browser.close();return}
    this.browser=browser
    browser.on('disconnected',()=>{if(!this.closed)this.ws.close(1011,'Browser closed')})
    let userAgent
    try{
      const cdp=await browser.newBrowserCDPSession()
      try{
        const info=await cdp.send('Browser.getVersion')
        if(info?.userAgent)userAgent=info.userAgent.replace(/HeadlessChrome\//g,'Chrome/')
      }finally{await cdp.detach().catch(quiet)}
    }catch{}
    if(this.closed){await browser.close();return}
    this.ctx=await browser.newContext({...context,...(userAgent?{userAgent}:{})})
    if(init.sites)this.sites=await openSites(init.sites,this)
    this.send({type:'ready',block:this.block,saving:!!this.sites})
  }
  enqueue(fn,tab){
    this.pending++
    this.queue=this.queue.then(()=>{if(!this.closed)return fn()}).catch(()=>{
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
    const page=popup||await this.ctx.newPage()
    if(this.closed||page.isClosed())return
    const tab=new BrowserTab(this,id,page)
    this.tabs.set(id,tab)
    try{
      await tab.attach()
      await tab.resize()
      if(this.closed||page.isClosed())return
      if(popup)this.send({type:'created',tab:id,url:tab.lastURL})
      if(tab.lastURL)tab.report()
      return tab
    }catch(err){
      this.tabs.delete(id)
      await tab.close()
      throw err
    }
  }
  adopt(page){
    const id=++this.popupId
    this.enqueue(()=>this.create(id,page),id)
  }
  async select(id){
    const tab=this.tabs.get(id)||await this.create(id)
    if(!tab || tab===this.active)return
    const old=this.active
    this.active=tab
    if(old){
      old.direct=false
      old.input({type:'release'})
    }
    await Promise.all([old?.display.stop(),tab.resize()])
    await tab.page.bringToFront()
    if(tab.lastURL&&!tab.direct){
      await tab.display.start()
      tab.report()
    }
  }
  async drop(id){
    const tab=this.tabs.get(id)
    if(!tab)return
    this.tabs.delete(id)
    if(tab===this.active)this.active=null
    await tab.close()
  }
  receive(m){
    if(!m||this.closed||!this.ctx)return
    if(m.type==='ack'){this.tabs.get(m.tab)?.display.ack(m.serial);return}
    if(!this.pending&&m.type==='pointer'&&this.active&&m.tab===this.active.id&&!this.active.direct){
      this.active.input(m);return
    }
    return this.enqueue(()=>this.control(m),m.tab)
  }
  adapt(tab,target){
    return this.enqueue(async()=>{
      if(!this.hd||!tab.foreground||this.hidden||tab.direct||this.target===target)return
      this.target=target
      this.viewport=size(this.clientSize.w,this.clientSize.h,this.profile.max,true,target)
      await tab.resize()
      tab.display.refresh()
    },tab.id)
  }
  async control(m){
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
      return
    }
    if(m.type==='mute'){this.muted=!!m.value;return}
    if(m.type==='block'){
      this.block=!!m.value
      await Promise.all([...this.tabs.values()].map(tab=>tab.filter(this.block).catch(quiet)))
      this.send({type:'blocking',block:this.block})
      return
    }
    if(m.type==='resize'||m.type==='quality'){
      if(m.type==='quality'){
        if(typeof m.value!=='string'||!Object.hasOwn(profiles,m.value))return
        this.profile=profiles[m.value]
      }else{
        this.clientSize={w:m.w,h:m.h}
        if(typeof m.hd==='boolean'&&m.hd!==this.hd){this.hd=m.hd;this.target=1080}
      }
      this.viewport=size(this.clientSize.w,this.clientSize.h,this.profile.max,this.hd,this.target)
      const tab=this.active
      if(!tab)return
      await tab.resize()
      if(m.type==='quality'&&tab.lastURL&&!tab.direct)await tab.display.start()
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
    if(!tab)return
    if(['go','back','forward','reload','stop','home'].includes(m.type)){
      if(m.type==='go'||m.type==='home')tab.direct=false
      tab.navigate(m.type,m.url).catch(quiet)
      return
    }
    if(m.type==='direct'){
      tab.direct=!!m.value
      if(tab.direct){
        await tab.display.stop()
        tab.pauseMedia()
      }else if(tab.foreground&&tab.lastURL)await tab.display.start()
      return
    }
    if(tab.foreground&&!tab.direct)tab.input(m)
  }
  close(wipe=false){
    return this.closing??=this.finish(wipe)
  }
  async finish(wipe){
    this.closed=true
    await this.starting?.catch(quiet)
    await this.queue
    for(const tab of this.tabs.values())tab.dispose()
    this.tabs.clear()
    try{
      if(wipe)await this.sites?.erase()
      else await this.sites?.save()
    }finally{
      this.sites?.release()
      await this.browser?.close().catch(quiet)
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
    this.lastURL=address(page.url(),false)
    this.loading=false
    this.audioSeq=0
    this.lastAudioAt=0
    this.monoOffset=performance.now()-Date.now()
  }
  get foreground(){return this.owner.active===this&&!this.closed&&!this.owner.closed}
  get audioActive(){return this.lastAudioAt>0&&performance.now()-this.lastAudioAt<600}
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
    const {ws}=this.owner
    if(this.owner.hidden||!this.foreground||this.direct||ws.readyState!==1||!this.lastURL)return
    const isAudio=kind==='A'||kind==='Q'||kind==='Z'
    if(isAudio&&(this.owner.muted||ws.bufferedAmount>262144))return
    let buf
    if(kind==='Z'){
      buf=Buffer.allocUnsafe(15)
      buf[0]=90
      buf.writeUInt32BE(this.id,1)
      buf.writeUInt32BE(serial,5)
      buf.writeUInt32BE(Math.round(stamp)>>>0,9)
      buf.writeUInt16BE(Math.min(65535,Math.max(1,Number(data)|0)),13)
    }else{
      const len=Buffer.byteLength(data,'base64')
      buf=Buffer.allocUnsafe(13+len)
      buf[0]=kind.charCodeAt(0)
      buf.writeUInt32BE(this.id,1)
      buf.writeUInt32BE(serial,5)
      buf.writeUInt32BE(Math.round(stamp)>>>0,9)
      buf.write(data,13,len,'base64')
    }
    ws.send(buf)
  }
  async filter(on){
    if(on===!!this.filtering)return
    this.filtering=on
    if(on){
      await this.cdp.send('Network.enable')
      await this.cdp.send('Network.setBlockedURLs',{urls:blockedURLs})
      this.cosmeticId=(await this.cdp.send('Page.addScriptToEvaluateOnNewDocument',{source:blockingScript(cosmetic),runImmediately:true})).identifier
    }else{
      await this.cdp.send('Network.setBlockedURLs',{urls:[]})
      await this.cdp.send('Network.disable')
      if(this.cosmeticId)await this.cdp.send('Page.removeScriptToEvaluateOnNewDocument',{identifier:this.cosmeticId})
      this.cosmeticId=null
    }
  }
  async attach(){
    const page=this.page
    const cdp=this.cdp=await this.owner.ctx.newCDPSession(page)
    this.display=new Display(this)
    await Promise.all([cdp.send('Page.enable'),cdp.send('Runtime.enable')])
    this.mainId=(await cdp.send('Page.getFrameTree')).frameTree.frame.id
    const world='surf'+random(),binding='ws'+random(),sound='media'+random()
    await Promise.all([binding,sound].map(name=>cdp.send('Runtime.addBinding',{name,executionContextName:world})))
    cdp.on('Runtime.bindingCalled',({name,payload})=>{
      if(name===sound&&payload.length<8192){
        const kind=payload[0]
        if(kind==='A'||kind==='Q'||kind==='Z'){
          const sep=payload.indexOf(':')
          const wallMs=sep>1?Number(payload.slice(1,sep)):NaN
          const body=sep>1?payload.slice(sep+1):payload.slice(1)
          this.lastAudioAt=performance.now()
          this.audioSeq=(this.audioSeq+1)>>>0
          this.packet(kind,body,this.audioSeq,this.hostStamp(wallMs))
          return
        }
      }
      if(name!==binding||payload.length>9000)return
      try{
        const data=JSON.parse(payload)
        if(data.type==='cursor'&&this.foreground){
          this.send({type:'cursor',cursor:/^[a-z-]+$/.test(data.cursor)?data.cursor:'default',editable:!!data.editable})
        }else if(data.type==='title'){
          this.send({type:'title',title:String(data.title).slice(0,180)})
        }else if(data.type==='link'&&this.foreground){
          const url=address(data.url,false)
          if(url)this.send({type:'link',url,focus:!!data.focus})
        }
      }catch{}
    })
    await cdp.send('Page.addScriptToEvaluateOnNewDocument',{
      worldName:world,runImmediately:true,
      source:'('+observePage.toString()+')('+JSON.stringify(binding)+');('+captureSound.toString()+')('+JSON.stringify(sound)+','+JSON.stringify(this.owner.audioCodec)+').catch(()=>{})'
    })
    await this.filter(this.owner.block).catch(quiet)
    page.on('framenavigated',frame=>{
      if(frame!==page.mainFrame()||this.closed)return
      const raw=frame.url()
      if(raw.startsWith('chrome-error:'))return
      this.lastURL=address(raw,false)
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
    cdp.on('Page.frameStartedLoading',({frameId})=>{
      if(frameId===this.mainId)this.busy(true)
    })
    cdp.on('Page.frameStoppedLoading',({frameId})=>{
      if(frameId===this.mainId){this.busy(false);this.report();this.display.refresh()}
    })
    page.on('domcontentloaded',()=>{if(this.direct)this.pauseMedia();this.report();this.busy(false);this.display.refresh()})
    page.on('popup',popup=>this.owner.adopt(popup))
    page.on('dialog',d=>{d.dismiss().catch(quiet);this.send({type:'notice',message:'Page dialog dismissed.'})})
    page.on('download',d=>{d.cancel().catch(quiet);this.send({type:'notice',message:'File downloads are unavailable in the viewer.'})})
    page.on('filechooser',chooser=>chooser.setFiles([]).catch(quiet))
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
    this.lastURL=address(page.url(),false)
  }
  busy(value){this.loading=value;this.send({type:'loading',value})}
  async resize(){
    // Keep responsive breakpoints, text and tap targets in client CSS pixels.
    const {viewport:v,clientSize,hd}=this.owner
    const {width,height}=hd?layout(clientSize.w,clientSize.h):v
    const scale=Math.min(v.width,v.height)/Math.min(width,height)
    const metrics=[width,height,v.width,v.height].join('/')
    if(metrics===this.metrics)return
    const params={width,height,screenWidth:width,screenHeight:height,mobile:false,
      scale,deviceScaleFactor:scale,dontSetVisibleSize:true}
    await this.cdp.send('Emulation.setDeviceMetricsOverride',params)
    try{await this.cdp.send('Emulation.setVisibleSize',v)}
    catch{await this.page.setViewportSize(v);await this.cdp.send('Emulation.setDeviceMetricsOverride',params)}
    this.metrics=metrics
  }
  async report(){
    try{
      const order=++this.lastReport
      const {entries,currentIndex:i}=await this.cdp.send('Page.getNavigationHistory')
      if(order!==this.lastReport||this.closed)return
      const entry=entries[i]
      this.send({type:'location',url:this.lastURL,back:i>0,forward:i<entries.length-1,title:entry?.title?.slice(0,180)||''})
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
  async navigate(action,value){
    const ticket=++this.navigationId
    this.busy(true)
    const opts={waitUntil:'commit',timeout:30000}
    try{
      if(action==='go'){
        const url=address(value,false)
        if(!url)throw Error('Invalid URL')
        const response=await this.page.goto(url,opts)
        if(ticket===this.navigationId&&youtubeHost(url)&&response&&response.status()>=500){
          this.busy(false)
          this.send({type:'problem',url,message:'YouTube returned HTTP '+response.status()+'.'})
          return
        }
      } else if(action==='home')await this.page.goto('about:blank',opts)
      else if(action==='back')await this.page.goBack(opts)
      else if(action==='forward')await this.page.goForward(opts)
      else if(action==='reload')await this.page.reload(opts)
      else if(action==='stop')await this.cdp.send('Page.stopLoading')
      if(ticket===this.navigationId){
        await this.report()
        if(action==='stop'||!this.lastURL)this.busy(false)
      }
    }catch(e){
      if(this.closed||ticket!==this.navigationId)return
      const code=e.message.match(/net::(ERR_\w+)/)?.[1]
      this.busy(false)
      if(code==='ERR_ABORTED'&&this.lastURL)return
      this.send({type:'problem',url:action==='go'?address(value,false):'',message:code?code.replace(/^ERR_/,'').replaceAll('_',' ').toLowerCase():'The page could not be opened.'})
    }
  }
  input(m){
    if(m.type==='pointer'){
      const type={down:'mousePressed',up:'mouseReleased',move:'mouseMoved',wheel:'mouseWheel'}[m.action]
      if(typeof type!=='string')return
      const p={type,x:clamp(m.x,0,1)*(this.owner.viewport.width-1),y:clamp(m.y,0,1)*(this.owner.viewport.height-1),
        modifiers:clamp(m.mod,0,15)|0,buttons:clamp(m.buttons,0,31)|0}
      if(type==='mouseWheel'){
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
    if(m.type==='copy'){
      const target=this.page.frames()
      for(const frame of target){
        const selection=await frame.evaluate(()=>{
          const el=document.activeElement
          if(el?.type==='password')return ''
          if(typeof el?.selectionStart==='number')return el.value.slice(el.selectionStart,el.selectionEnd)
          return String(window.getSelection())
        }).catch(()=>'')
        if(selection){this.send({type:'clipboard',text:selection.slice(0,32768)});break}
      }
    }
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
  }
  async close(){
    this.dispose()
    await this.page.close().catch(quiet)
  }
}
