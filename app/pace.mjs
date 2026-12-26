// Keeps the video lane short. TCP hides a slow connection by queueing, and a queue is
// lag, so the viewer confirms every picture and the encoder waits once too much is on
// its way. Pictures are held back before they are encoded, because one that has been
// encoded is needed by all that follow it.
const LOW=700_000
// Pictures vary in size. Room to spare lets a large one through without a queue behind it.
const SHARE=.6
const WINDOW=15000

export class Pace {
  constructor(max=9_500_000){this.top=1080;this.max=max;this.rate=max;this.level=1080;this.patience=6000;this.watching=false;this.reset()}
  reset(){
    this.flying=new Map()
    this.trips=[]
    this.acked=[]
    this.bursts=[]
    this.strain=0
    this.wobble=0
    this.delay=0
    this.jammed=0
    this.checked=0
    this.clear=0
  }
  limit(max,top=1080){
    if(top!==this.top){this.top=this.level=top}
    // Someone who picks a better picture gets it at once, and a slow link turns it down again.
    if(max!==this.max){this.max=max;this.rate=max}
  }
  // The quickest recent round trip: what the connection takes with nothing queued.
  get base(){let min=Infinity;for(const t of this.trips)min=Math.min(min,t.min);return min===Infinity?0:min}
  // A viewer who only watches has pictures and sound stored up, so there is no hurry then.
  get slack(){return Math.min(this.watching?150:80,Math.max(this.watching?45:34,this.wobble*2.5))}
  sent(serial,size,now){this.flying.set(serial,{at:now,size})}
  ack(serial,now){
    const frame=this.flying.get(serial)
    if(!frame)return
    // They arrive in order, so this one also confirms any before it.
    for(const [key,f] of this.flying){
      this.flying.delete(key)
      this.acked.push({at:now,size:f.size})
      if(key===serial)break
    }
    while(this.acked[0]?.at<now-700)this.acked.shift()
    const trip=Math.max(0,now-frame.at),slot=Math.floor(now/1000),last=this.trips.at(-1)
    if(last?.slot===slot)last.min=Math.min(last.min,trip)
    else this.trips.push({slot,min:trip})
    while(this.trips[0].slot<slot-WINDOW/1000)this.trips.shift()
    const late=trip-this.base
    // How fast a large picture came through is the least the connection can do.
    if(frame.size>Math.max(2500,this.rate/800))this.bursts.push({at:now,size:frame.size,trip})
    while(this.bursts[0]?.at<now-3000)this.bursts.shift()
    this.wobble+=(Math.min(130,Math.abs(late-this.delay))-this.wobble)/16
    this.delay+=(late-this.delay)/4
  }
  // True while the next picture should wait.
  full(now){
    const oldest=this.flying.values().next().value
    if(!oldest)return false
    const age=now-oldest.at
    // An answer this late means the connection is gone or its reply was lost.
    if(age>4000){this.flying.clear();return false}
    // Until the first answer nothing is known, so begin with a few.
    if(!this.trips.length)return this.flying.size>=6
    if(age>this.base+this.slack)return true
    // Large pictures can fill the connection long before the oldest one is late.
    let bytes=0
    for(const f of this.flying.values())bytes+=f.size
    return this.flying.size>1&&bytes*8000>this.link*(this.base+this.slack)
  }
  delivered(now){
    let bytes=0
    for(const a of this.acked)if(a.at>=now-700)bytes+=a.size
    return bytes*8/.7
  }
  get link(){
    // The second best, as a lucky reading says little.
    const {base}=this,speeds=this.bursts.map(b=>b.size*8000/(b.trip-base+4)).sort((a,b)=>b-a)
    return speeds[1]??Infinity
  }
  // Fits bitrate, and if need be the picture size, to what arrives. True if either changed.
  adapt(now,blocked,sizes=true){
    if(blocked||this.delay>this.slack)this.jammed++
    if(!this.checked){this.checked=this.clear=now;return false}
    if(now-this.checked<300)return false
    const jam=this.jammed>2,{rate,level}=this
    this.checked=now;this.jammed=0
    // If the connection has room to spare, a computer can't keep up. Fewer bits wouldn't help it.
    const room=Math.max(LOW,this.link*SHARE),slow=jam&&room<rate
    if(jam){
      if(slow)this.rate=Math.max(rate*.5,room)
      this.strain=slow?0:this.strain+1
      if(this.raised&&now-this.raised<8000){this.patience=Math.min(60000,this.patience*2);this.raised=0}
      this.clear=now
    }else if(this.strain=0,now-this.clear>1200)this.rate=Math.max(Math.min(rate,this.max),Math.min(this.max,room*1.15,rate*(this.delivered(now)>rate*.4?1.08:1.02)))
    if(sizes){
      if(slow)this.level=Math.min(level,this.rate<1_000_000?480:this.rate<2_300_000?720:this.top)
      // Fast movement can need more than an encoder was asked to use. Fewer pixels help then,
      // and the sharp picture that follows once it stops makes up for them.
      else if(jam&&this.link<this.max*1.6&&this.delivered(now)>rate*1.1&&(level>720||rate<4_000_000)){this.strain=0;this.level=Math.min(level,level>720?720:480)}
      else if(this.strain>=6){this.strain=0;this.level=Math.min(level,level>720?720:480)}
      else if(level<this.top&&now-this.clear>this.patience&&this.rate>(level===480?1_800_000:3_800_000)){
        this.level=Math.min(this.top,level===480?720:1080)
        this.raised=this.clear=now
      }
    }else this.level=this.top
    // Small steps aren't worth interrupting the encoder for.
    if(Math.abs(this.rate-(this.told??this.max))<(this.told??this.max)*.08&&this.level===level&&this.rate!==this.max)return false
    const news=this.rate!==(this.told??this.max)||this.level!==level
    this.told=this.rate
    return news
  }
}

// Painting a page takes most of the work, and more so the larger it is. While a video plays, a
// computer that can't keep up skips frames of it. Then a smaller page is worth more than a
// sharp one. Once the video is over, the page is sharp again.
export class Ease {
  constructor(){this.level=0;this.learned=0;this.until=0;this.useless=0;this.seen=-Infinity;this.begin()}
  begin(){this.bad=0;this.from=null;this.after=[]}
  // One second of a playing video. `full` is the usual size and `least` the smallest one that
  // still has a pixel for each of the page's. Returns true if the page should change its size.
  film({frames,dropped},now,full,least){
    if(now-this.seen>5000)this.begin()
    this.seen=now
    if(!(frames>=8))return false
    const levels=[0,720,540].filter(l=>!l||l<full&&l>=least),at=Math.max(0,levels.indexOf(this.level)),share=dropped/frames
    // What the last video needed, this one will too.
    if(!this.level&&now<this.until&&levels.includes(this.learned))return this.set(this.learned)
    if(this.from){
      // The first second still contains the change itself.
      if(this.after.push(share)<3)return false
      const [,a,b]=this.after,{share:before,level}=this.from
      this.from=null;this.after=[]
      if((a+b)/2>before*.85){
        // Something else is slow, so give the sharp page back and leave it at that for a while.
        this.useless=now+300_000;this.until=0
        return this.set(level)
      }
    }
    this.bad=share>.3?this.bad+1:0
    if(this.bad<2||now<this.useless||at===levels.length-1)return false
    this.from={share,level:this.level};this.bad=0
    this.learned=levels[Math.min(levels.length-1,at+(share>.6?2:1))];this.until=now+300_000
    return this.set(this.learned)
  }
  set(level){const news=level!==this.level;this.level=level;return news}
  // No video for a while.
  over(){this.begin();return this.set(0)}
}
