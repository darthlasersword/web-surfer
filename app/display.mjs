// The picture side of a tab. Most viewers get a video stream (see capture.mjs), plus a
// sharp still when the page rests. Others get every frame as a complete image.
export const profiles = {
  best: {fps:60, max:2560, jpeg:95, bitrate:22_000_000, bufferAll:true},
  auto: {fps:60, max:1920, jpeg:84, bitrate:9_500_000,  bufferAll:true},
  fast: {fps:30, max:1280, jpeg:62, bitrate:3_500_000,  bufferAll:true},
  clear:{fps:60, max:1920, jpeg:92, bitrate:15_000_000, bufferAll:true},
  safe: {fps:15, max:1920, png:true}
}
const ignore=()=>{}
const STILL_CHUNK=24000
// Short side and JPEG quality to use while the picture is moving. A still page
// always gets the first one, so text is sharp as soon as it stops.
const levels=[1080,720,480,360]
const softest={1080:100,720:76,480:64,360:52}
const MAX_RING_FRAMES=96

// Read width and height from the JPEG header (either decoded Buffer or base64 string).
function jpegSize(data){
  const b=Buffer.isBuffer(data)?data:typeof data==='string'?Buffer.from(data.slice(0,4096),'base64'):null
  if(!b||b.length<10||b[0]!==0xff||b[1]!==0xd8)return null
  const limit=Math.min(b.length,32768)
  for(let i=2;i+8<limit&&b[i]===0xff;i+=2+b.readUInt16BE(i+2)){
    if(b[i+1]>=0xc0&&b[i+1]<=0xc2)return {width:b.readUInt16BE(i+7),height:b.readUInt16BE(i+5)}
  }
  return null
}

function byteSize(data){
  if(Buffer.isBuffer(data))return data.length
  if(typeof data==='string')return Math.round(data.length*.75)||0
  return 0
}

export class Display {
  constructor(tab) {
    this.tab=tab
    this.cdp=tab.cdp
    this.order=0
    this.pending=null
    this.frameQueue=[]
    this.inFlight=new Map()
    this.serial=0
    this.misses=0
    this.shot=null
    this.moving=false
    this.screencasting=false
    this.recent=[]
    this.rates=[]
    this.delivered=0
    this.trip=Infinity
    this.stillSerial=0
    this.cdp.on('Page.screencastFrame',({sessionId,data,metadata})=>{
      this.cdp.send('Page.screencastFrameAck',{sessionId}).catch(ignore)
      if(!this.running||this.png||this.tab.webcodecsStreaming)return
      const raw=typeof data==='string'?Buffer.from(data,'base64'):data
      const now=performance.now(),got=jpegSize(raw)
      // A frame from before or during a resize must not cancel the rescue still.
      if(got&&!this.fits(got)){
        if(this.misses++<5)this.refresh()
      }else{this.misses=0;this.lastUpdate=now}
      this.watch(now)
      const stamp=this.tab.hostStamp
        ? this.tab.hostStamp(metadata?.timestamp*1000)
        : (()=>{const age=Date.now()-metadata?.timestamp*1000;return now-(age>0&&age<1000?age:0)})()
      this.queue(raw,stamp)
    })
  }
  // True when a dedicated /video WebSocket lane is open so video never blocks audio/input.
  hasDedicatedLane(){
    const vws=this.tab.owner?.videoWs
    return !!vws&&vws.readyState===1&&vws!==this.tab.owner.ws
  }
  interactive(now=performance.now()){
    return !!this.scrolling||now-(this.tab.owner?.lastInput??-Infinity)<400
  }
  // The picture size for a level. The page itself keeps its size and layout.
  frame(level){
    const v=this.tab.owner.viewport
    if(!v)return {width:1920,height:1080}
    const cap=this.tab.owner.profile?.max>1920&&level===1080?1440:level
    const k=Math.min(1,cap/Math.min(v.width,v.height))
    return {width:2*Math.max(1,Math.round(v.width*k/2)),height:2*Math.max(1,Math.round(v.height*k/2))}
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
    this.screencasting=true
    return this.cdp.send('Page.startScreencast',{
      format:'jpeg',quality:Math.min(this.tab.owner.profile.jpeg,softest[level]),
      maxWidth:f.width,maxHeight:f.height,everyNthFrame:1,maxFramesInFlight:16
    })
  }
  pauseScreencast(){
    if(!this.screencasting)return
    this.screencasting=false
    this.casting=0
    this.cdp.send('Page.stopScreencast').catch(ignore)
  }
  recast(){
    if(!this.running||this.png||this.tab.webcodecsStreaming)return
    if(this.screencasting&&this.casting===this.level())return
    if(this.screencasting)this.cdp.send('Page.stopScreencast').catch(ignore)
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
    this.sample=this.sharp=null
    clearTimeout(this.rest)
    clearTimeout(this.lifted)
    this.scrolling=this.moving=false
    this.recent=[]
    this.pending=null
    this.frameQueue.length=0
    this.lastImage=null
    this.inFlight.clear()
    clearTimeout(this.tick)
    clearTimeout(this.delivery)
    clearTimeout(this.rescue)
    this.delivery=null
    this.nextAt=0
    if(!this.running)return
    this.running=false
    if(!this.png&&this.screencasting){
      this.screencasting=false
      this.casting=0
      await this.cdp.send('Page.stopScreencast').catch(ignore)
    }
  }
  async start(){
    if(this.running)await this.stop()
    if(this.tab.owner.hidden || !this.tab.foreground || this.tab.direct || this.tab.closed)return
    const generation=++this.order
    this.running=true
    this.png=!!this.tab.owner.profile.png
    this.lastUpdate=0
    this.tab.syncVideoTap?.(true)
    if(!this.png&&!this.tab.webcodecsStreaming) {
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
  // Sends the sharp picture of a page at rest in small pieces. The next movement or touch
  // drops the rest of it, so it is never in the way of what comes after.
  still(data,stamp){
    if(!this.running||this.png||this.interactive())return
    this.sharp={data,stamp,serial:this.stillSerial=(this.stillSerial+1)>>>0,sent:0,room:2,times:[]}
    this.pushStill()
  }
  pushStill(){
    const s=this.sharp,{owner}=this.tab
    if(!s)return
    const sock=this.hasDedicatedLane()?owner.videoWs:owner.ws
    while(s.sent<s.data.length&&s.times.length<s.room&&sock?.readyState===1){
      const piece=s.data.subarray(s.sent,s.sent+STILL_CHUNK),head=Buffer.allocUnsafe(8)
      head.writeUInt32BE(s.data.length,0);head.writeUInt32BE(s.sent,4)
      s.sent+=piece.length;s.times.push(performance.now())
      this.tab.packet('S',Buffer.concat([head,piece]),s.serial,s.stamp)
    }
    if(s.sent>=s.data.length)this.sharp=null
  }
  // Speeds up for as long as the pieces don't start to queue.
  ackStill(serial){
    const s=this.sharp
    if(s?.serial!==serial||!s.times.length)return
    const trip=performance.now()-s.times.shift()
    s.room=trip>this.tab.owner.pace.base+40?Math.max(1,s.room-1):Math.min(24,s.room+1)
    this.pushStill()
  }
  refresh(){
    if(!this.running||this.png)return
    // A tab can already be fully drawn at activation. Ask for a still if
    // Chromium emits no new paint after a tab switch, resize or navigation.
    const start=performance.now(), generation=this.order
    clearTimeout(this.rescue)
    this.rescue=setTimeout(()=>{
      // The encoder repeats its own last picture instead. A screenshot would only delay it.
      if(this.tab.webcodecsStreaming)return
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
        const raw=typeof data==='string'?Buffer.from(data,'base64'):data
        this.queue(raw,started)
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
    const now=performance.now()
    const dedicated=this.hasDedicatedLane()
    // On the dedicated /video lane during non-interactive video motion, buffer EVERY frame
    // in a FIFO ring so VPN jitter bursts never throw away intermediate video frames.
    if(dedicated&&this.moving&&!this.png&&!this.interactive(now)&&this.tab.owner.profile?.bufferAll){
      let dropped=false
      if(this.frameQueue.length>=MAX_RING_FRAMES){
        // Thin evenly from the middle rather than dropping a contiguous chunk of motion.
        this.frameQueue.splice(this.frameQueue.length>>1,1)
        dropped=true
      }
      this.measure(now,dropped)
      this.frameQueue.push({data,stamp})
      this.flush()
      return
    }
    if(this.frameQueue.length){
      this.frameQueue.length=0
    }
    if(this.moving)this.measure(now,!!this.pending)
    this.stamp=stamp
    this.pending=data
    this.flush()
  }
  // Called for every new picture while things move. `late` means the connection genuinely
  // couldn't carry this size, so Adaptive 1080p can step down cleanly.
  measure(now,late){
    const {owner}=this.tab
    if(!owner.hd||owner.hidden||owner.profile?.max>1920&&!late)return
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
  // On a shared single socket, keep little more than one round trip on the way so audio isn't delayed.
  // On the dedicated /video lane, open a full BDP window (up to 32 frames / 800 ms RTT) for 60 fps VPN throughput!
  // While someone scrolls or drags, the next picture matters more than a full pipe.
  room(audioOn,buffered,dedicated){
    const most=dedicated?32:(audioOn&&buffered>32768?2:4)
    if(this.inFlight.size>=most)return false
    if(!this.inFlight.size||!this.rates.length)return true
    let rate=0,waiting=0
    for(const r of this.rates)rate=Math.max(rate,r.rate)
    for(const f of this.inFlight.values())waiting+=f.size
    const horizon=dedicated?(Math.min(this.trip,800)+(this.interactive()?25:90)):(Math.min(this.trip,250)+25)
    return waiting<rate*horizon
  }
  flush(){
    const hasWork=this.frameQueue.length>0||this.pending!==null
    if(this.delivery||!hasWork||!this.running||!this.tab.foreground)return
    const {owner}=this.tab
    const dedicated=this.hasDedicatedLane()
    const sock=dedicated?owner.videoWs:owner.ws
    const {profile}=owner
    if(!sock||sock.readyState!==1)return
    const now=performance.now()
    const expiry=dedicated?3000:1300
    for(const [serial,{time}] of this.inFlight)if(now-time>expiry)this.inFlight.delete(serial)
    const audioOn=!dedicated&&!!this.tab.audioActive
    const maxBuffered=dedicated?6291456:(audioOn?98304:524288)
    const limited=this.png||profile.fps<60
    while(this.frameQueue.length>0||this.pending!==null){
      const busy=!this.room(audioOn,sock.bufferedAmount,dedicated)||sock.bufferedAmount>maxBuffered
      const wait=limited?(this.nextAt||0)-now:0
      const delay=Math.max(busy?(dedicated?6:12):0,wait)
      if(delay>0){
        this.delivery=setTimeout(()=>{this.delivery=null;this.flush()},Math.ceil(delay))
        return
      }
      let data,stamp
      if(this.frameQueue.length>0){
        const head=this.frameQueue.shift()
        data=head.data;stamp=head.stamp
      }else{
        data=this.pending;stamp=this.stamp
        this.pending=null
      }
      if(limited)this.nextAt=now+1000/profile.fps
      this.serial=(this.serial+1)>>>0
      this.inFlight.set(this.serial,{time:now,size:byteSize(data),delivered:this.delivered})
      this.tab.packet(this.png?'P':'J',data,this.serial,stamp)
      if(!this.frameQueue.length&&this.pending===null)break
    }
  }
}
