// Every frame is an independent complete image. Never feed a shared video texture
// to the client, or let work from the old tab paint over the new one.
export const profiles = {
  auto: {fps:60, max:1920, jpeg:82},
  fast: {fps:30, max:1280, jpeg:60},
  clear:{fps:60, max:1920, jpeg:92},
  safe: {fps:15, max:1920, png:true}
}
const ignore=()=>{}
// Short side and JPEG quality to use while the picture is moving. A still page
// always gets the first one, so text is sharp as soon as it stops.
const levels=[1080,720,480,360]
const softest={1080:100,720:72,480:60,360:50}

// Read width and height from the JPEG header. Returns null if it isn't there.
function jpegSize(data){
  const b=Buffer.from(data.slice(0,4096),'base64')
  if(b[0]!==0xff||b[1]!==0xd8)return null
  for(let i=2;i+8<b.length&&b[i]===0xff;i+=2+b.readUInt16BE(i+2)){
    if(b[i+1]>=0xc0&&b[i+1]<=0xc2)return {width:b.readUInt16BE(i+7),height:b.readUInt16BE(i+5)}
  }
  return null
}

export class Display {
  constructor(tab) {
    this.tab=tab
    this.cdp=tab.cdp
    this.order=0
    this.pending=null
    this.inFlight=new Map()
    this.serial=0
    this.misses=0
    this.shot=null
    this.moving=false
    this.recent=[]
    this.rates=[]
    this.delivered=0
    this.trip=Infinity
    this.cdp.on('Page.screencastFrame',({sessionId,data,metadata})=>{
      this.cdp.send('Page.screencastFrameAck',{sessionId}).catch(ignore)
      if(!this.running||this.png)return
      const now=performance.now(),got=jpegSize(data)
      // A frame from before or during a resize must not cancel the rescue still.
      if(got&&!this.fits(got)){
        if(this.misses++<5)this.refresh()
      }else{this.misses=0;this.lastUpdate=now}
      this.watch(now)
      const stamp=this.tab.hostStamp
        ? this.tab.hostStamp(metadata?.timestamp*1000)
        : (()=>{const age=Date.now()-metadata?.timestamp*1000;return now-(age>0&&age<1000?age:0)})()
      this.queue(data,stamp)
    })
  }
  // The picture size for a level. The page itself keeps its size and layout.
  frame(level){
    const v=this.tab.owner.viewport,k=Math.min(1,level/Math.min(v.width,v.height))
    return {width:Math.round(v.width*k),height:Math.round(v.height*k)}
  }
  fits(got){
    if(!this.tab.owner.viewport)return true
    return levels.some(level=>{
      const f=this.frame(level)
      return Math.abs(got.width-f.width)<=2&&Math.abs(got.height-f.height)<=2
    })
  }
  level(){return this.moving&&this.tab.owner.hd?Math.min(this.tab.owner.target,this.scrolling?720:1080):1080}
  // Under a finger, keeping up matters more than detail.
  scroll(){
    clearTimeout(this.lifted)
    this.lifted=setTimeout(()=>{this.scrolling=false;this.recast()},1500)
    this.scrolling=true
    this.motion()
    this.recast()
  }
  cast(){
    const level=this.level(),f=this.frame(level)
    this.casting=level
    return this.cdp.send('Page.startScreencast',{
      format:'jpeg',quality:Math.min(this.tab.owner.profile.jpeg,softest[level]),
      maxWidth:f.width,maxHeight:f.height,everyNthFrame:1
    })
  }
  recast(){
    if(!this.running||this.png||this.casting===this.level())return
    this.cdp.send('Page.stopScreencast').catch(ignore)
    this.cast().catch(ignore)
  }
  // Several pictures close together mean a scroll, an animation or a video.
  watch(now){
    this.recent.push(now)
    if(this.recent.length>4)this.recent.shift()
    if(this.moving||this.recent.length===4&&now-this.recent[0]<260)this.motion()
  }
  motion(){
    clearTimeout(this.rest)
    this.rest=setTimeout(()=>{this.moving=false;this.recent=[];this.recast()},280)
    if(this.moving)return
    this.moving=true
    this.recast()
  }
  async stop(){
    this.order++
    this.sample=null
    clearTimeout(this.rest)
    clearTimeout(this.lifted)
    this.scrolling=this.moving=false
    this.recent=[]
    this.pending=null
    this.lastImage=null
    this.inFlight.clear()
    clearTimeout(this.tick)
    clearTimeout(this.delivery)
    clearTimeout(this.rescue)
    this.delivery=null
    this.nextAt=0
    if(!this.running)return
    this.running=false
    if(!this.png)await this.cdp.send('Page.stopScreencast').catch(ignore)
  }
  async start(){
    if(this.running)await this.stop()
    if(this.tab.owner.hidden || !this.tab.foreground || this.tab.direct || this.tab.closed)return
    const generation=++this.order
    this.running=true
    this.png=!!this.tab.owner.profile.png
    this.lastUpdate=0
    if(!this.png) {
      try{
        await this.cast()
      }catch{
        if(this.order!==generation)return
        this.png=true
      }
    }
    if(this.order!==generation)return
    if(this.png)this.capture(generation)
    else this.refresh()
  }
  refresh(){
    if(!this.running||this.png)return
    // A tab can already be fully drawn at activation. Ask for a still if
    // Chromium emits no new paint after a tab switch, resize or navigation.
    const start=performance.now(), generation=this.order
    clearTimeout(this.rescue)
    this.rescue=setTimeout(()=>{
      if(this.lastUpdate<=start && this.order===generation)this.capture(generation)
    },50)
  }
  async capture(generation){
    if(!this.running || this.order!==generation)return
    await this.tab.sizing
    if(!this.running || this.order!==generation)return
    const started=performance.now()
    try{
      const options=this.png?{format:'png'}:{format:'jpeg',quality:this.tab.owner.profile.jpeg}
      const shot=this.cdp.send('Page.captureScreenshot',{...options,fromSurface:true,captureBeyondViewport:false})
      this.shot=shot
      const {data}=await shot.finally(()=>{if(this.shot===shot)this.shot=null})
      if(this.order===generation&&this.lastUpdate<=started&&data!==this.lastImage){
        if(this.png)this.lastImage=data
        this.queue(data,started)
      }
    }catch{
      if(this.order===generation&&!this.png)this.refresh()
    }
    if(this.order===generation&&this.png){
      const delay=Math.max(8,1000/this.tab.owner.profile.fps-(performance.now()-started))
      this.tick=setTimeout(()=>this.capture(generation),Math.ceil(delay))
    }
  }
  queue(data,stamp=performance.now()){
    if(!this.running||!this.tab.foreground||this.tab.direct||this.tab.closed)return
    if(this.moving)this.measure(performance.now(),!!this.pending)
    this.stamp=stamp
    this.pending=data
    this.flush()
  }
  // Called for every new picture while things move. `late` means the one before
  // it was still waiting, so the connection can't carry this size.
  measure(now,late){
    const {owner}=this.tab
    if(!owner.hd||owner.hidden)return
    const s=this.sample??={start:now,total:0,late:0,clean:now}
    s.total++
    if(late)s.late++
    const age=now-s.start,share=s.late/s.total,at=levels.indexOf(owner.target)
    // A clear jam counts after half a second, a few skipped pictures after more.
    if(s.total<6||age<(share>.4?500:1200))return
    if(share>.05)s.clean=now
    if(share>.15&&at<levels.length-1){
      // Stepping up was too much. Wait longer before trying it again.
      if(now-(owner.raisedAt??-Infinity)<8000)owner.patience=Math.min(60000,(owner.patience||6000)*2)
      owner.target=levels[at+1]
      this.sample=null
      this.recast()
    }else if(at>0&&now-s.clean>=(owner.patience||6000)){
      owner.target=levels[at-1]
      owner.raisedAt=now
      this.sample=null
      this.recast()
    }else{s.start=now;s.total=s.late=0}
  }
  ack(serial){
    const sent=this.inFlight.get(serial)
    if(!sent)return
    const now=performance.now()
    this.inFlight.delete(serial)
    if(sent.size){
      this.delivered+=sent.size
      const time=Math.max(1,now-sent.time)
      this.trip=Math.min(time,this.trip*1.002)
      this.rates.push({at:now,rate:(this.delivered-sent.delivered)/time})
      while(this.rates[0].at<now-2500)this.rates.shift()
    }
    clearTimeout(this.delivery)
    this.delivery=null
    this.flush()
  }
  // Pictures sent ahead of what the connection can carry only wait in line and
  // arrive late, so keep little more than one round trip on the way.
  room(audioOn,buffered){
    const most=audioOn&&buffered>32768?2:4
    if(this.inFlight.size>=most)return false
    if(!this.inFlight.size||!this.rates.length)return true
    let rate=0,waiting=0
    for(const r of this.rates)rate=Math.max(rate,r.rate)
    for(const f of this.inFlight.values())waiting+=f.size
    return waiting<rate*(Math.min(this.trip,250)+25)
  }
  flush(){
    if(this.delivery||!this.pending||!this.running||!this.tab.foreground)return
    const {ws,profile}=this.tab.owner
    if(ws.readyState!==1)return
    const now=performance.now()
    for(const [serial,{time}] of this.inFlight)if(now-time>1300)this.inFlight.delete(serial)
    const audioOn=!!this.tab.audioActive
    const maxBuffered=audioOn?98304:524288
    const busy=!this.room(audioOn,ws.bufferedAmount)||ws.bufferedAmount>maxBuffered
    // Chromium already paces Balanced and High. A second timer adds jitter.
    const limited=this.png||profile.fps<60
    const wait=limited?(this.nextAt||0)-now:0
    const delay=Math.max(busy?12:0,wait)
    if(delay>0){
      this.delivery=setTimeout(()=>{this.delivery=null;this.flush()},Math.ceil(delay))
      return
    }
    const data=this.pending
    this.pending=null
    if(limited)this.nextAt=now+1000/profile.fps
    this.serial=(this.serial+1)>>>0
    this.inFlight.set(this.serial,{time:now,size:Math.round(data.length*.75)||0,delivered:this.delivered})
    this.tab.packet(this.png?'P':'J',data,this.serial,this.stamp)
  }
}
