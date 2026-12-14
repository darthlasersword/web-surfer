// Every frame is an independent complete image. Never feed a shared video texture
// to the client, or let work from the old tab paint over the new one.
export const profiles = {
  auto: {fps:60, max:1920, jpeg:82},
  fast: {fps:30, max:1280, jpeg:60},
  clear:{fps:60, max:1920, jpeg:92},
  safe: {fps:15, max:1920, png:true}
}
const ignore=()=>{}

export class Display {
  constructor(tab) {
    this.tab=tab
    this.cdp=tab.cdp
    this.order=0
    this.pending=null
    this.inFlight=new Map()
    this.serial=0
    this.cdp.on('Page.screencastFrame',({sessionId,data,metadata})=>{
      this.cdp.send('Page.screencastFrameAck',{sessionId}).catch(ignore)
      if(!this.running||this.png)return
      this.lastUpdate=performance.now()
      const stamp=this.tab.hostStamp
        ? this.tab.hostStamp(metadata?.timestamp*1000)
        : (()=>{const age=Date.now()-metadata?.timestamp*1000;return this.lastUpdate-(age>0&&age<1000?age:0)})()
      this.queue(data,stamp)
    })
  }
  async stop(){
    this.order++
    this.sample=this.stable=null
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
        await this.cdp.send('Page.startScreencast',{
          format:'jpeg',quality:this.tab.owner.profile.jpeg,everyNthFrame:1
        })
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
    const started=performance.now()
    try{
      const options=this.png?{format:'png'}:{format:'jpeg',quality:this.tab.owner.profile.jpeg}
      const {data}=await this.cdp.send('Page.captureScreenshot',{...options,fromSurface:true,captureBeyondViewport:false})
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
    this.stamp=stamp
    this.pending=data
    this.flush()
  }
  // Use sustained queue pressure, not device type or a single delayed frame.
  measure(now,age){
    const {owner}=this.tab
    if(!owner.hd||owner.hidden||this.changing)return
    const target=owner.target
    const audioOn=!!this.tab.audioActive
    const bufLimit=audioOn?98304:262144
    const slow=(age>100&&(this.inFlight.size>=4||owner.ws.bufferedAmount>bufLimit||age>350))
      ||(audioOn&&age>75&&owner.ws.bufferedAmount>bufLimit)
    if(!slow&&target===1080&&!this.sample)return
    if(slow)this.stable=null
    const good=slow?null:(this.stable??={start:now,count:0})
    const up=good&&++good.count>=12&&now-good.start>=6500
    const s=this.sample??={start:now,total:0,slow:0}
    s.total++
    if(slow)s.slow++
    const elapsed=now-s.start
    if(elapsed<1200&&!up)return
    const down=s.slow>=3&&s.slow*3>=s.total
    this.sample=null
    const next=down?(target===1080?720:480):up?(target===480?720:1080):target
    if(next===target)return
    this.stable=null
    this.changing=true
    owner.adapt(this.tab,next).finally(()=>{this.changing=false})
  }
  ack(serial){
    const sent=this.inFlight.get(serial)
    if(sent===undefined)return
    const now=performance.now()
    this.measure(now,now-sent)
    this.inFlight.delete(serial)
    clearTimeout(this.delivery)
    this.delivery=null
    this.flush()
  }
  flush(){
    if(this.delivery||!this.pending||!this.running||!this.tab.foreground)return
    const {ws,profile}=this.tab.owner
    if(ws.readyState!==1)return
    const now=performance.now()
    for(const [serial,time] of this.inFlight)if(now-time>1300){
      this.measure(now,now-time)
      this.inFlight.delete(serial)
    }
    const audioOn=!!this.tab.audioActive
    const maxBuffered=audioOn?98304:524288
    const maxInFlight=audioOn&&ws.bufferedAmount>32768?2:4
    const busy=this.inFlight.size>=maxInFlight||ws.bufferedAmount>maxBuffered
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
    this.inFlight.set(this.serial,now)
    this.tab.packet(this.png?'P':'J',data,this.serial,this.stamp)
  }
}
