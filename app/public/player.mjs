// Each packet carries a kind, a tab ID, a frame sequence, host milliseconds and payload.
// Decode complete still images. No texture sharing or inter-frame dependencies.
// Keep Player self-contained (test/render.mjs evaluates Player.toString() directly).
export class Player {
  constructor(canvas,send) {
    this.canvas=canvas
    this.ctx=canvas.getContext('2d',{alpha:false})
    this.send=send
    this.generation=0
    this.muted=false
    this.clock=0
    this.sources=new Set()
    this.frames=new Map()
    this.encodedQueue=[]
    this.readyFrames=[]
    this.drawn=this.order=0
    this.emaDecodeMs=10
    this.outputDelayMs=null
    this.lastAudioAt=0
    this.worklet=null
    this.workletPromise=null
    this.workletFailed=false
    this.workletClock=null
    this.fallbackClock=null
    this.fallbackExpected=null
    this.rafId=0
    this.rafTimer=0
    this.qoaDq=null
    this.resetPace()
    this.resetJitter()
  }
  // Evens out silent video. Pictures from the host are spaced well but the network
  // bunches them up, so show each one a moment late, at the spacing it was made with.
  resetPace(){
    this.trips=[]
    this.lead=0
    this.wobble=0
    this.pacedAt=0
    this.steady=0
    this.hurried=-Infinity
  }
  // Someone is touching or typing. Show the result at once.
  hurry(){this.hurried=performance.now();this.lead=0}
  observeVideo(stamp,now){
    const gap=now-this.pacedAt
    this.steady=gap<150?this.steady+1:0
    const trip=this.signedDelta(now,stamp),sec=Math.floor(now/1000),last=this.trips[this.trips.length-1]
    while(this.trips.length&&this.trips[0].sec<sec-4)this.trips.shift()
    if(last?.sec===sec)last.min=Math.min(last.min,trip)
    else this.trips.push({sec,min:trip})
    let min=trip
    for(const t of this.trips)min=Math.min(min,t.min)
    this.base=min
    this.wobble=Math.max(Math.min(trip-min,160),this.wobble*Math.exp(-Math.min(gap,1000)/4000))
    const ready=this.steady>=4&&now-this.hurried>150
    const want=ready?Math.min(170,8+this.wobble*1.05):0
    // Slide into place, so starting to pace never looks like a pause.
    if(want>this.lead)this.lead=Math.min(want,this.lead+Math.min(gap,150)*.2)
    else this.lead=Math.max(want,this.lead-Math.min(gap,150)*.05)
    this.pacedAt=now
    return ready
  }
  clockStamp(now=performance.now()){
    const heard=this.heardStamp(now)
    if(heard!==null)return heard
    if(this.steady<4||now-this.pacedAt>400||now-this.hurried<=150)return null
    return now-this.base-this.lead
  }
  resetJitter(){
    this.transitBuckets=[]
    this.lastTransit=null
    this.lastRawStamp=null
    this.stampEpoch=0
    this.jitter=0
    this.peakJitter=0
    this.peakAt=0
    this.underrunBoost=0
    this.lastUnderrunAt=0
    this.pendingUnderrunAt=0
    this.targetBufferMs=45
  }
  signedDelta(a,b){
    let d=(a-b)%4294967296
    if(d>2147483647)d-=4294967296
    else if(d<-2147483648)d+=4294967296
    return d
  }
  unwrapStamp(stamp){
    if(this.lastRawStamp!==null){
      const d=this.signedDelta(stamp,this.lastRawStamp)
      if(stamp<this.lastRawStamp&&d>0)this.stampEpoch+=4294967296
      else if(stamp>this.lastRawStamp&&d<0)this.stampEpoch-=4294967296
    }
    this.lastRawStamp=stamp
    return this.stampEpoch+stamp
  }
  observeAudioArrival(stamp,now=performance.now()){
    if(this.pendingUnderrunAt){
      if(now-this.pendingUnderrunAt<600){
        this.underrunBoost=Math.min(180,this.underrunBoost+35)
        this.lastUnderrunAt=now
      }
      this.pendingUnderrunAt=0
    }
    const unwrapped=this.unwrapStamp(stamp)
    const transit=now-unwrapped
    const sec=Math.floor(now/1000)
    const buckets=this.transitBuckets
    while(buckets.length&&buckets[0].sec<sec-5)buckets.shift()
    const tail=buckets[buckets.length-1]
    if(tail&&tail.sec===sec){if(transit<tail.min)tail.min=transit}
    else buckets.push({sec,min:transit})
    let minTransit=transit
    for(let i=0;i<buckets.length;i++)if(buckets[i].min<minTransit)minTransit=buckets[i].min
    const packetJitter=Math.max(0,transit-minTransit)
    const d=this.lastTransit===null?0:Math.abs(transit-this.lastTransit)
    this.lastTransit=transit
    if(d<1500)this.jitter+=(d-this.jitter)/16
    const dt=this.peakAt?Math.max(0,now-this.peakAt):0
    this.peakJitter=Math.max(Math.min(packetJitter,420),this.peakJitter*Math.exp(-dt/5000))
    this.peakAt=now
    if(this.underrunBoost>0&&now-this.lastUnderrunAt>5000){
      this.underrunBoost=Math.max(0,this.underrunBoost-dt*0.004)
    }
    this.targetBufferMs=Math.max(36,Math.min(480,36+Math.max(this.jitter*3,this.peakJitter*1.15)+this.underrunBoost))
    return this.targetBufferMs
  }
  noteUnderrun(now=performance.now()){
    this.pendingUnderrunAt=now
  }
  decodeQoa(view){
    if(view.byteLength<48||(view.byteLength-32)%16!==0)return null
    if(!this.qoaDq){
      const sf=[1,7,21,45,84,138,211,304,421,562,731,928,1157,1419,1715,2048]
      const qdq=[0.75,-0.75,2.5,-2.5,4.5,-4.5,7,-7]
      const dq=new Int32Array(128)
      for(let s=0;s<16;s++)for(let q=0;q<8;q++){
        const v=sf[s]*qdq[q]
        dq[s*8+q]=v<0?Math.ceil(v-0.5):Math.floor(v+0.5)
      }
      this.qoaDq=dq
    }
    const dq=this.qoaDq
    const slices=(view.byteLength-32)>>4
    const samples=slices*20
    const left=new Float32Array(samples),right=new Float32Array(samples)
    let lh0=view.getInt16(0,false),lh1=view.getInt16(2,false),lh2=view.getInt16(4,false),lh3=view.getInt16(6,false)
    let lw0=view.getInt16(8,false),lw1=view.getInt16(10,false),lw2=view.getInt16(12,false),lw3=view.getInt16(14,false)
    let rh0=view.getInt16(16,false),rh1=view.getInt16(18,false),rh2=view.getInt16(20,false),rh3=view.getInt16(22,false)
    let rw0=view.getInt16(24,false),rw1=view.getInt16(26,false),rw2=view.getInt16(28,false),rw3=view.getInt16(30,false)
    let off=32
    for(let sl=0;sl<slices;sl++){
      const base=sl*20
      let hi=view.getUint32(off,false),lo=view.getUint32(off+4,false);off+=8
      let dqBase=(hi>>>28)*8
      for(let i=0;i<20;i++){
        let q
        if(i<9)q=(hi>>>(25-i*3))&7
        else if(i===9)q=((hi&1)<<2)|(lo>>>30)
        else q=(lo>>>(27-(i-10)*3))&7
        const pred=(lw0*lh0+lw1*lh1+lw2*lh2+lw3*lh3)>>13
        const deq=dq[dqBase+q]
        const recon=Math.max(-32768,Math.min(32767,pred+deq))
        const delta=deq>>4
        lw0+=lh0<0?-delta:delta;lw1+=lh1<0?-delta:delta;lw2+=lh2<0?-delta:delta;lw3+=lh3<0?-delta:delta
        lh0=lh1;lh1=lh2;lh2=lh3;lh3=recon
        left[base+i]=recon/32768
      }
      hi=view.getUint32(off,false);lo=view.getUint32(off+4,false);off+=8
      dqBase=(hi>>>28)*8
      for(let i=0;i<20;i++){
        let q
        if(i<9)q=(hi>>>(25-i*3))&7
        else if(i===9)q=((hi&1)<<2)|(lo>>>30)
        else q=(lo>>>(27-(i-10)*3))&7
        const pred=(rw0*rh0+rw1*rh1+rw2*rh2+rw3*rh3)>>13
        const deq=dq[dqBase+q]
        const recon=Math.max(-32768,Math.min(32767,pred+deq))
        const delta=deq>>4
        rw0+=rh0<0?-delta:delta;rw1+=rh1<0?-delta:delta;rw2+=rh2<0?-delta:delta;rw3+=rh3<0?-delta:delta
        rh0=rh1;rh1=rh2;rh2=rh3;rh3=recon
        right[base+i]=recon/32768
      }
    }
    return {left,right,samples}
  }
  decodePcm(view){
    const n=view.byteLength/4
    if(!Number.isInteger(n)||n<=0)return null
    const left=new Float32Array(n),right=new Float32Array(n)
    for(let i=0;i<n;i++){
      left[i]=view.getInt16(i*4,true)/32768
      right[i]=view.getInt16(i*4+2,true)/32768
    }
    return {left,right,samples:n}
  }
  unlock(){
    if(this.muted||typeof window==='undefined'||!window.AudioContext)return
    try{
      if(!this.audio){
        this.audio=new AudioContext({latencyHint:'interactive'})
        this.gain=this.audio.createGain()
        this.gain.connect(this.audio.destination)
        this.initWorklet()
      }
      if(this.audio.state!=='running')this.audio.resume().catch(()=>{})
    }catch{}
  }
  initWorklet(){
    const ctx=this.audio
    if(!ctx?.audioWorklet||this.workletPromise||this.workletFailed)return
    this.workletPromise=ctx.audioWorklet.addModule('/audio-worklet.js').then(()=>{
      if(this.audio!==ctx||!this.gain)return
      const node=new AudioWorkletNode(ctx,'surfer-audio',{numberOfInputs:0,numberOfOutputs:1,outputChannelCount:[2]})
      node.connect(this.gain)
      node.port.onmessage=e=>{
        const m=e.data
        if(!m)return
        if(m.type==='clock')this.workletClock=m
        else if(m.type==='underrun')this.noteUnderrun()
      }
      this.worklet=node
    }).catch(()=>{
      this.workletFailed=true
    })
  }
  mute(value){
    this.muted=value
    if(value)this.silence()
    if(this.gain)this.gain.gain.value=value?0:1
    if(!value)this.unlock()
    this.send({type:'mute',value})
  }
  silence(){
    for(const src of this.sources){try{src.stop()}catch{}src.disconnect()}
    this.sources.clear()
    this.worklet?.port.postMessage({type:'reset'})
    this.workletClock=null
    this.fallbackClock=null
    this.fallbackExpected=null
    this.lastAudioAt=0
    this.clock=0
    this.resetJitter()
    this.flushSyncToImmediate()
  }
  stopLoop(){
    if(this.rafId&&typeof cancelAnimationFrame==='function'){cancelAnimationFrame(this.rafId);this.rafId=0}
    if(this.rafTimer){clearTimeout(this.rafTimer);this.rafTimer=0}
  }
  clear(){
    this.silence()
    this.generation++
    this.stopLoop()
    for(const [timer,img] of this.frames){clearTimeout(timer);img.close?.()}
    this.frames.clear()
    for(const f of this.readyFrames)f.img.close?.()
    this.readyFrames.length=0
    for(const item of this.encodedQueue)item.done?.()
    this.encodedQueue.length=0
    this.pending?.done()
    this.pending=null
    this.resetPace()
    this.video=false
    this.ctx.clearRect(0,0,this.canvas.width,this.canvas.height)
  }
  measureOutputDelay(c){
    let raw=null
    if(typeof c.getOutputTimestamp==='function'){
      try{
        const ts=c.getOutputTimestamp()
        if(ts&&ts.contextTime>0&&ts.performanceTime>0){
          const hwNow=ts.contextTime+(performance.now()-ts.performanceTime)/1000
          const d=(c.currentTime-hwNow)*1000
          if(d>=0&&d<600)raw=Math.max(d,(c.outputLatency||0)*1000)
        }
      }catch{}
    }
    if(raw!==null){
      this.outputDelayMs=this.outputDelayMs===null?raw:this.outputDelayMs+(raw-this.outputDelayMs)*0.05
      return this.outputDelayMs
    }
    return this.outputDelayMs??Math.min(500,((c.outputLatency||0)+(c.baseLatency||0))*1000)
  }
  syncActive(now=performance.now()){
    if(this.muted||this.audio?.state!=='running')return false
    if(!this.lastAudioAt||now-this.lastAudioAt>=800)return false
    return !!(this.workletClock||this.fallbackClock)
  }
  heardStamp(now=performance.now()){
    if(!this.syncActive(now))return null
    const c=this.audio
    const outMs=this.measureOutputDelay(c)
    if(this.workletClock){
      const {playheadStamp,audioTime,rate,playing}=this.workletClock
      if(!playing)return ((playheadStamp-outMs)%4294967296+4294967296)%4294967296
      const elapsed=Math.max(0,Math.min(0.25,c.currentTime-audioTime))
      const cur=playheadStamp+elapsed*1000*rate-outMs*rate
      return ((cur%4294967296)+4294967296)%4294967296
    }
    if(this.fallbackClock){
      const {playheadStamp,audioTime,rate}=this.fallbackClock
      const elapsed=Math.max(-1.0,Math.min(0.5,c.currentTime-audioTime))
      const cur=playheadStamp+elapsed*1000*rate-outMs*rate
      return ((cur%4294967296)+4294967296)%4294967296
    }
    return null
  }
  async decode(blob){
    if(typeof createImageBitmap==='function'){
      try{return await createImageBitmap(blob)}catch{}
    }
    const img=new Image()
    img.src=URL.createObjectURL(blob)
    try{await img.decode();return img}finally{URL.revokeObjectURL(img.src)}
  }
  drawBitmap(img,id){
    try{
      if(id<=this.drawn)return
      this.drawn=id
      if(this.canvas.width!==img.width||this.canvas.height!==img.height){
        this.canvas.width=img.width;this.canvas.height=img.height
      }
      this.ctx.drawImage(img,0,0)
      this.video=true
      this.onframe?.()
    }finally{img.close?.()}
  }
  flushSyncToImmediate(){
    this.stopLoop()
    if(this.readyFrames.length){
      const last=this.readyFrames.pop()
      for(const f of this.readyFrames)f.img.close?.()
      this.readyFrames.length=0
      this.drawBitmap(last.img,last.id)
    }
    if(this.encodedQueue.length){
      const last=this.encodedQueue.pop()
      for(const item of this.encodedQueue)item.done?.()
      this.encodedQueue.length=0
      this.pending?.done()
      this.pending={buffer:last.buffer,kind:last.kind,done:last.done||(()=>{}),stamp:last.stamp}
      if(!this.drawing)this.paint()
    }
  }
  async paint(){
    this.drawing=true
    while(this.pending){
      const {buffer,kind,done}=this.pending,generation=this.generation
      this.pending=null
      let img
      try{
        // Only copy the JPEG or PNG once it reaches the decoder.
        const blob=new Blob([new Uint8Array(buffer,13)],{type:kind===80?'image/png':'image/jpeg'})
        img=await this.decode(blob)
        if(this.generation!==generation)continue
        this.drawBitmap(img,++this.order)
        img=null
      }catch{
        if(generation===this.generation)this.onerror?.()
      }finally{img?.close?.();done()}
    }
    this.drawing=false
  }
  enqueueVideoSync(buffer,kind,done,stamp,now){
    // Keep encoded JPEGs in a compact buffer (~2-3 MB max) and decode just-in-time.
    if(this.encodedQueue.length>=42){
      let dropIdx=1,minGap=Infinity
      for(let i=1;i<this.encodedQueue.length-1;i++){
        const gap=Math.abs(this.signedDelta(this.encodedQueue[i].stamp,this.encodedQueue[i-1].stamp))
        if(gap<minGap){minGap=gap;dropIdx=i}
      }
      const [dropped]=this.encodedQueue.splice(dropIdx,1)
      dropped?.done?.()
    }
    const deferAck=this.decodingQueue&&this.readyFrames.length>=3&&this.encodedQueue.length>6
    const item={buffer,kind,stamp,id:++this.order,receivedAt:now,done:deferAck?done:null}
    if(!deferAck)done()
    const q=this.encodedQueue
    if(!q.length||this.signedDelta(stamp,q[q.length-1].stamp)>=0)q.push(item)
    else{
      let i=q.length-1
      while(i>0&&this.signedDelta(stamp,q[i-1].stamp)<0)i--
      q.splice(i,0,item)
    }
    this.decodeQueue()
    this.scheduleRender()
  }
  async decodeQueue(){
    if(this.decodingQueue)return
    this.decodingQueue=true
    try{
      while(this.encodedQueue.length&&this.readyFrames.length<3){
        const heard=this.clockStamp()
        if(heard!==null){
          // Drop superseded past-due encoded frames before wasting decode CPU.
          while(this.encodedQueue.length>1&&this.signedDelta(this.encodedQueue[1].stamp,heard+8)<=0){
            this.encodedQueue.shift().done?.()
          }
          const ahead=this.signedDelta(this.encodedQueue[0].stamp,heard)
          const leadMs=Math.max(55,Math.min(150,this.emaDecodeMs*2.5+45))
          if(ahead>leadMs&&this.readyFrames.length>=1)break
        }
        const item=this.encodedQueue.shift(),generation=this.generation
        const t0=performance.now()
        let img
        try{
          const blob=new Blob([new Uint8Array(item.buffer,13)],{type:item.kind===80?'image/png':'image/jpeg'})
          img=await this.decode(blob)
          const dt=performance.now()-t0
          this.emaDecodeMs=this.emaDecodeMs*0.8+dt*0.2
          if(this.generation!==generation){img?.close?.();continue}
          this.readyFrames.push({img,stamp:item.stamp,id:item.id,receivedAt:item.receivedAt})
          img=null
          this.scheduleRender()
        }catch{
          if(generation===this.generation)this.onerror?.()
        }finally{img?.close?.();item.done?.()}
      }
    }finally{
      this.decodingQueue=false
    }
  }
  scheduleRender(){
    if(this.rafId||this.rafTimer)return
    if(typeof requestAnimationFrame==='function'){
      this.rafId=requestAnimationFrame(()=>{this.rafId=0;this.renderTick()})
    }else{
      this.rafTimer=setTimeout(()=>{this.rafTimer=0;this.renderTick()},16)
    }
  }
  renderTick(){
    const now=performance.now()
    const heard=this.clockStamp(now)
    if(heard===null){
      this.flushSyncToImmediate()
      return
    }
    const target=heard+8
    let pick=-1
    for(let i=0;i<this.readyFrames.length;i++){
      const f=this.readyFrames[i]
      if(this.signedDelta(f.stamp,target)<=0||now-f.receivedAt>650)pick=i
      else break
    }
    if(pick>=0){
      for(let i=0;i<pick;i++)this.readyFrames[i].img.close?.()
      const chosen=this.readyFrames[pick]
      this.readyFrames.splice(0,pick+1)
      this.drawBitmap(chosen.img,chosen.id)
    }
    this.decodeQueue()
    if(this.readyFrames.length||this.encodedQueue.length)this.scheduleRender()
  }
  enqueueFallbackAudio(stamp,samples,left,right,silent){
    const c=this.audio,now=c.currentTime
    const dur=samples/48000
    const targetSec=this.targetBufferMs/1000
    if(this.fallbackExpected!==null){
      const gapMs=this.signedDelta(stamp,this.fallbackExpected)
      if(gapMs>300||gapMs<-120){
        for(const src of this.sources){try{src.stop()}catch{}src.disconnect()}
        this.sources.clear()
        this.clock=now+Math.min(0.3,Math.max(0.032,targetSec*0.8))
      }else if(gapMs>4){
        this.clock+=gapMs/1000
      }
    }
    let underran=false
    if(this.clock<now+0.004){
      if(this.clock>0)this.noteUnderrun()
      this.clock=now+Math.min(0.3,Math.max(0.036,targetSec*0.85))
      underran=true
    }
    const bufferedSec=this.clock-now
    const hardLimitSec=Math.max(targetSec+0.36,0.68)
    if(bufferedSec>hardLimitSec){
      for(const src of this.sources){try{src.stop()}catch{}src.disconnect()}
      this.sources.clear()
      this.clock=now+targetSec
    }
    const errMs=(this.clock-now-targetSec)*1000
    let rate=1.0
    if(errMs>12)rate=1.0+Math.min(0.045,(errMs-12)*0.00025)
    else if(errMs<-12)rate=1.0-Math.min(0.035,(-errMs-12)*0.0003)
    const startAt=this.clock
    const playDur=dur/rate
    if(!silent&&left){
      if(underran){
        const fade=Math.min(192,samples)
        for(let i=0;i<fade;i++){
          const g=0.5-0.5*Math.cos(Math.PI*i/fade)
          left[i]*=g;right[i]*=g
        }
      }
      const audio=c.createBuffer(2,samples,48000)
      audio.getChannelData(0).set(left)
      audio.getChannelData(1).set(right)
      const src=c.createBufferSource()
      src.buffer=audio
      src.playbackRate.value=rate
      src.connect(this.gain)
      this.sources.add(src)
      src.onended=()=>this.sources.delete(src)
      src.start(startAt)
    }
    this.clock=startAt+playDur
    this.fallbackExpected=(stamp+samples*(1000/48000))%4294967296
    this.fallbackClock={playheadStamp:stamp,audioTime:startAt,rate}
  }
  handleAudio(kind,buffer,stamp){
    if(this.muted||this.audio?.state!=='running'||(typeof document!=='undefined'&&document.hidden))return
    const now=performance.now()
    const targetMs=this.observeAudioArrival(stamp,now)
    this.lastAudioAt=now
    let decoded=null,samples=0,silent=false
    if(kind===90){
      if(buffer.byteLength<15)return
      samples=new DataView(buffer,13).getUint16(0,false)
      if(!samples)return
      silent=true
    }else if(kind===81){
      decoded=this.decodeQoa(new DataView(buffer,13))
      if(!decoded)return
      samples=decoded.samples
    }else{
      decoded=this.decodePcm(new DataView(buffer,13))
      if(!decoded)return
      samples=decoded.samples
    }
    if(this.worklet){
      if(this.sources.size){
        for(const src of this.sources){try{src.stop()}catch{}src.disconnect()}
        this.sources.clear()
        this.fallbackClock=null
        this.fallbackExpected=null
        this.clock=0
      }
      if(silent){
        this.worklet.port.postMessage({type:'chunk',stamp,samples,silent:true,targetMs})
      }else{
        this.worklet.port.postMessage(
          {type:'chunk',stamp,samples,left:decoded.left,right:decoded.right,silent:false,targetMs},
          [decoded.left.buffer,decoded.right.buffer]
        )
      }
    }else{
      this.enqueueFallbackAudio(stamp,samples,decoded?.left,decoded?.right,silent)
    }
  }
  packet(buffer,activeId){
    if(buffer.byteLength<=13)return
    const header=new DataView(buffer)
    const stamp=header.getUint32(9)
    const kind=header.getUint8(0),tab=header.getUint32(1),serial=header.getUint32(5)
    if(kind===74||kind===80){
      const done=()=>this.send({type:'ack',tab,serial})
      if(tab!==activeId){done();return}
      const now=performance.now()
      const paced=this.observeVideo(stamp,now)
      if(paced||this.syncActive(now)){
        this.enqueueVideoSync(buffer,kind,done,stamp,now)
        return
      }
      this.pending?.done()
      this.pending={buffer,kind,done,stamp}
      if(!this.drawing)this.paint()
    }else if((kind===65||kind===81||kind===90)&&tab===activeId){
      this.handleAudio(kind,buffer,stamp)
    }
  }
}
