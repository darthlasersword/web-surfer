// Attaches a private helper page to each tab and streams what the tab plays (sound + optional 60 fps WebCodecs video).
import {randomBytes} from 'node:crypto'
import {setTimeout as sleep} from 'node:timers/promises'
import {captureSound} from './capture.mjs'

const home='https://sound.invalid/'
const quiet=()=>{}
// Tab capture hands over sound ~40 ms and video frames ~10 ms after the page's own media
// clock says they occur. Taking those delays off keeps lips and voices together.
const CAPTURE_DELAY=40
const VIDEO_CAPTURE_DELAY=10
// Chromium chooses which tab to capture by title. A tab wears this one only while
// it is being attached, and it is different each time Web Surfer starts.
export const mark='surf-'+randomBytes(12).toString('hex')
export const soundArgs=['--disable-audio-output','--auto-select-tab-capture-source-by-title='+mark]

const limit=(work,ms)=>{
  const stop=new AbortController()
  return Promise.race([work,sleep(ms,null,{signal:stop.signal}).then(()=>{throw Error('Timed out')})]).finally(()=>stop.abort())
}

export class Sound {
  constructor(browser,codec,videoCodec=''){
    this.codec=codec
    this.videoCodec=videoCodec
    this.queue=this.open(browser)
    this.queue.catch(quiet)
  }
  async open(browser){
    this.ctx=await browser.newContext({acceptDownloads:false})
    await this.ctx.route('**',route=>route.request().url()===home?
      route.fulfill({contentType:'text/html',body:'<!doctype html><title>Sound</title>'}):route.abort())
  }
  // One at a time, since two tabs wearing the title would be ambiguous.
  capture(page){
    const next=this.queue.catch(quiet).then(()=>this.attach(page))
    this.queue=next
    next.catch(quiet)
    return next
  }
  // Attaching a tab also brings it to the front of its window. Work that needs
  // another tab to stay in front takes its turn here.
  calm(work){
    const next=this.queue.catch(quiet).then(work)
    this.queue=next
    next.catch(quiet)
    return next
  }
  async attach(page){
    if(page.isClosed())throw Error('Tab closed')
    const tap={onpacket:quiet,onvideo:quiet,onstill:quiet,onfallback:quiet,onend:quiet,hasVideo:!!this.videoCodec}
    const helper=await this.ctx.newPage()
    try{
      await helper.goto(home)
      const cdp=await this.ctx.newCDPSession(helper),binding='sound'+randomBytes(8).toString('hex')
      await cdp.send('Runtime.enable')
      await cdp.send('Runtime.addBinding',{name:binding})
      cdp.on('Runtime.bindingCalled',({name,payload})=>{
        if(name!==binding)return
        const kind=payload[0]
        if(payload==='E')return tap.onend()
        if(payload==='F'){tap.hasVideo=false;return tap.onfallback()}
        const sep=payload.indexOf(':')
        if(sep<0)return
        if(kind==='S')return tap.onstill(Number(payload.slice(1,sep))-VIDEO_CAPTURE_DELAY,payload.slice(sep+1))
        if(kind==='H'){
          tap.onvideo(Number(payload.slice(1,sep))-VIDEO_CAPTURE_DELAY,payload.slice(sep+1))
          return
        }
        tap.onpacket(kind,Number(payload.slice(1,sep))-CAPTURE_DELAY,payload.slice(sep+1))
      })
      const run=async expression=>{
        const {exceptionDetails}=await cdp.send('Runtime.evaluate',{expression,awaitPromise:true,userGesture:true})
        if(exceptionDetails)throw Error(exceptionDetails.exception?.description||exceptionDetails.text)
      }
      await run('globalThis.tap=('+captureSound.toString()+')('+JSON.stringify(binding)+','+JSON.stringify(this.codec)+','+JSON.stringify(this.videoCodec)+');0')
      const title=await limit(page.evaluate(mark=>{const old=document.title;document.title=mark;return old},mark),2000)
      try{await limit(run('tap.start()'),4000)}
      finally{page.evaluate(([mark,title])=>{if(document.title===mark)document.title=title},[mark,title]).catch(quiet)}
      let on=false,lastVideoKey='',holding=false
      tap.use=value=>{if(on!==value){on=value;run('tap.use('+value+')').catch(quiet)}}
      tap.setVideo=cfg=>{
        if(!tap.hasVideo)return
        const key=JSON.stringify(cfg)
        if(!cfg.key&&key===lastVideoKey)return
        lastVideoKey=key
        if(!cfg.on)holding=false
        run('tap.setVideo('+key+')').catch(quiet)
      }
      tap.hold=value=>{if(holding!==value){holding=value;run('tap.hold('+value+')').catch(quiet)}}
      tap.close=()=>helper.close().catch(quiet)
      return tap
    }catch(e){
      // Also withdraws a request that found no tab, before it can pick a later one.
      await helper.close().catch(quiet)
      throw e
    }
  }
}
