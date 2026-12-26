// Each packet carries a kind, a tab ID, a frame sequence, host milliseconds and payload.
// Supports both independent complete still images ('J'/'P') decoded across parallel worker threads
// and 60 fps WebCodecs H.264/VP9 streams ('H') with every-frame buffering and instant local replay.
// Keep Player self-contained (test/render.mjs evaluates Player.toString() directly).
export class Player {
  constructor(canvas,send,ackSend=null) {
    this.canvas=canvas
    this.ctx=canvas.getContext('2d',{alpha:false})
    this.send=send
    this.ackSend=ackSend||((tab,serial,kind)=>this.send({type:'ack',tab,serial,kind}))
    this.generation=0
    this.muted=false
    this.smoothBuffer=false
    this.clock=0
    this.sources=new Set()
    this.frames=new Map()
    this.encodedQueue=[]
    this.readyFrames=[]
    this.decodingCount=0
    this.drawn=this.order=0
    this.emaDecodeMs=8
    this.outputDelayMs=null
    this.lastAudioAt=0
    this.audioStallAt=0
    this.worklet=null
    this.workletPromise=null
    this.workletFailed=false
    this.workletClock=null
    this.fallbackClock=null
    this.fallbackExpected=null
    this.rafId=0
    this.rafTimer=0
    this.qoaDq=null
    // WebCodecs hardware VideoDecoder state ('H' packets)
    this.vdec=null
    this.vdecCodecId=-1
    this.vdecPending=0
    this.vdecSeq=0
    this.vdecMeta=new Map()
    this.h264Queue=[]
    this.h264Synced=false
    this.lastKeyReqAt=-Infinity
    this.webcodecsFailed=false
    // Rolling downloaded every-frame instant-replay ring buffer (~12 s, capped at 24 MB)
    this.replayLog=[]
    this.replayBytes=0
    this.replaying=false
    this.replayTimer=0
    this.liveHold=[]
    // The sharp picture of a page at rest, which arrives in pieces
    this.still=null
    this.hurriedUntil=-Infinity
    this.resetPace()
    this.resetJitter()
  }
  setSmooth(value){
    this.smoothBuffer=!!value
    if(this.worklet&&this.syncActive()){
      const minFloor=this.smoothBuffer?160:36
      if(this.targetBufferMs<minFloor){
        this.targetBufferMs=minFloor
        this.worklet.port.postMessage({type:'target',targetMs:this.targetBufferMs})
      }
    }
  }
  // Evens out silent video. Pictures from the host are spaced well but the network
  // bunches them up, so show each one a moment late, at the spacing it was made with.
  resetPace(){
    this.trips=[]
    this.lead=0
    this.wobble=0
    this.leadAt=0
    this.pacedAt=0
    this.steady=0
  }
  // Someone is touching, scrolling or typing. For this long, show each picture the moment
  // it arrives, even ahead of the sound, since a page that trails the finger is far worse.
  hurry(ms=400){
    this.hurriedUntil=Math.max(this.hurriedUntil,performance.now()+ms)
    this.lead=0
    if(this.replaying)this.stopReplay()
  }
  hurried(now=performance.now()){return now<this.hurriedUntil&&!this.replaying}
  // Whether pictures wait for their turn on a clock, or are shown on arrival.
  timed(now=performance.now()){
    return !this.hurried(now)&&(this.syncActive(now)||this.steady>=4&&now-this.pacedAt<=500)
  }
  observeVideo(stamp,now){
    const gap=now-this.pacedAt
    this.steady=gap<180?this.steady+1:0
    const trip=this.signedDelta(now,stamp),sec=Math.floor(now/1000),last=this.trips[this.trips.length-1]
    while(this.trips.length&&this.trips[0].sec<sec-4)this.trips.shift()
    if(last?.sec===sec)last.min=Math.min(last.min,trip)
    else this.trips.push({sec,min:trip})
    let min=trip
    for(const t of this.trips)min=Math.min(min,t.min)
    this.base=min
    this.wobble=Math.max(Math.min(trip-min,260),this.wobble*Math.exp(-Math.min(gap,1000)/4000))
    this.pacedAt=now
    return !this.hurried(now)&&this.steady>=4
  }
  // The host time of the picture that belongs on screen now, or null to show the newest.
  // It runs `lead` behind the quickest picture: enough to even out the network, or to match
  // the sound. After someone lets go it falls back slowly, as slight slow motion, not a pause.
  clockStamp(now=performance.now()){
    const gap=Math.min(100,Math.max(0,now-(this.leadAt||now)))
    this.leadAt=now
    if(this.hurried(now)){this.lead=0;return null}
    const heard=this.heardStamp(now)
    if(heard!==null&&!this.trips.length)return heard
    let want
    if(heard!==null)want=Math.max(0,Math.min(2000,this.signedDelta(now-this.base,heard)))
    else if(this.steady<4||now-this.pacedAt>500)return null
    else want=Math.min(this.smoothBuffer?380:170,Math.max(this.smoothBuffer?110:8,8+this.wobble*1.05))
    if(heard!==null&&now-this.hurriedUntil>4000&&Math.abs(want-this.lead)>40)this.lead=want
    else if(want>this.lead)this.lead=Math.min(want,this.lead+gap*.15)
    else this.lead=Math.max(want,this.lead-gap*.15)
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
    this.targetBufferMs=this.smoothBuffer?160:45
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
        this.underrunBoost=Math.min(260,this.underrunBoost+35)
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
    if(d<1800)this.jitter+=(d-this.jitter)/16
    const dt=this.peakAt?Math.max(0,now-this.peakAt):0
    this.peakJitter=Math.max(Math.min(packetJitter,750),this.peakJitter*Math.exp(-dt/5000))
    this.peakAt=now
    if(this.underrunBoost>0&&now-this.lastUnderrunAt>5000){
      this.underrunBoost=Math.max(0,this.underrunBoost-dt*0.004)
    }
    const floor=this.smoothBuffer?160:36
    const ceiling=this.smoothBuffer?1200:720
    const rawTarget=36+Math.max(this.jitter*3,this.peakJitter*1.15)+this.underrunBoost
    this.targetBufferMs=Math.max(floor,Math.min(ceiling,rawTarget))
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
        if(m.type==='clock'){
          if(m.playing)this.audioStallAt=0
          else if(!this.audioStallAt)this.audioStallAt=performance.now()
          this.workletClock=m
        }else if(m.type==='underrun')this.noteUnderrun()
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
    this.audioStallAt=0
    this.clock=0
    this.resetJitter()
    this.flushSyncToImmediate()
  }
  stopLoop(){
    if(this.rafId&&typeof cancelAnimationFrame==='function'){cancelAnimationFrame(this.rafId);this.rafId=0}
    if(this.rafTimer){clearTimeout(this.rafTimer);this.rafTimer=0}
  }
  resetVideoDecoder(){
    if(this.vdec){
      try{if(this.vdec.state!=='closed')this.vdec.close()}catch{}
      this.vdec=null
    }
    this.vdecCodecId=-1
    this.vdecPending=0
    this.vdecMeta.clear()
    for(const item of this.h264Queue)item.done?.()
    this.h264Queue.length=0
    this.h264Synced=false
  }
  clear(){
    this.stopReplay(false)
    this.replayLog.length=0
    this.replayBytes=this.replayKeys=0
    this.liveHold.length=0
    this.silence()
    this.generation++
    this.stopLoop()
    this.resetVideoDecoder()
    for(const [timer,img] of this.frames){clearTimeout(timer);img.close?.()}
    this.frames.clear()
    for(const f of this.readyFrames)f.img.close?.()
    this.readyFrames.length=0
    for(const item of this.encodedQueue)item.done?.()
    this.encodedQueue.length=0
    this.pending?.done()
    this.pending=this.still=null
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
    if(!this.lastAudioAt||now-this.lastAudioAt>=1200)return false
    return !!(this.workletClock||this.fallbackClock)
  }
  heardStamp(now=performance.now()){
    if(!this.syncActive(now))return null
    const c=this.audio
    const outMs=this.measureOutputDelay(c)
    if(this.workletClock){
      const {playheadStamp,audioTime,rate,playing}=this.workletClock
      if(!playing){
        // Hold lip-sync briefly during micro-rebuffers, then advance smoothly so video never freezes 650 ms!
        const stallMs=this.audioStallAt?Math.max(0,now-this.audioStallAt-160):0
        return (((playheadStamp-outMs+stallMs)%4294967296)+4294967296)%4294967296
      }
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
      const w=img.displayWidth||img.width,h=img.displayHeight||img.height
      if(this.canvas.width!==w||this.canvas.height!==h){
        this.canvas.width=w;this.canvas.height=h
      }
      this.ctx.drawImage(img,0,0,w,h)
      this.video=true
      this.onframe?.()
    }finally{img.close?.()}
  }
  insertReadyFrame(entry){
    const rf=this.readyFrames
    if(!rf.length||entry.id>=rf[rf.length-1].id)rf.push(entry)
    else{
      let i=rf.length-1
      while(i>0&&rf[i-1].id>entry.id)i--
      rf.splice(i,0,entry)
    }
  }
  flushSyncToImmediate(){
    this.stopLoop()
    if(this.h264Queue.length){
      this.pumpVideoDecoder()
      if(this.vdecPending>0||this.h264Queue.length>0){
        this.scheduleRender()
        return
      }
    }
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
      this.pending={buffer:last.buffer,kind:last.kind,done:last.done||(()=>{}),stamp:last.stamp,id:last.id||++this.order}
      if(!this.drawing)this.paint()
    }
  }
  async paint(){
    this.drawing=true
    while(this.pending){
      const {buffer,kind,done,id}=this.pending,generation=this.generation
      this.pending=null
      let img
      try{
        // Only copy the JPEG or PNG once it reaches the decoder.
        const blob=new Blob([new Uint8Array(buffer,13)],{type:kind===80?'image/png':'image/jpeg'})
        img=await this.decode(blob)
        if(this.generation!==generation)continue
        this.drawBitmap(img,id||++this.order)
        img=null
      }catch{
        if(generation===this.generation)this.onerror?.()
      }finally{img?.close?.();done()}
    }
    this.drawing=false
  }
  enqueueVideoSync(buffer,kind,done,stamp,now){
    // Keep up to 180 encoded JPEGs (3 seconds at 60 fps) so every frame can be buffered & replayed cleanly.
    if(this.encodedQueue.length>=180){
      let dropIdx=1,minGap=Infinity
      for(let i=1;i<this.encodedQueue.length-1;i++){
        const gap=Math.abs(this.signedDelta(this.encodedQueue[i].stamp,this.encodedQueue[i-1].stamp))
        if(gap<minGap){minGap=gap;dropIdx=i}
      }
      const [dropped]=this.encodedQueue.splice(dropIdx,1)
      dropped?.done?.()
    }
    const deferAck=this.decodingCount>=4&&this.readyFrames.length>=8&&this.encodedQueue.length>24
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
  // Pieces of the sharp picture that follows the video once a page rests. Any newer video
  // picture makes it out of date.
  addStill(buffer,serial){
    const view=new DataView(buffer,13),total=view.getUint32(0),offset=view.getUint32(4),piece=new Uint8Array(buffer,21)
    if(!offset)this.still=total<=3e7?{serial,after:this.order,bytes:new Uint8Array(total),got:0}:null
    const s=this.still
    if(s?.serial!==serial||offset!==s.got||offset+piece.length>s.bytes.length||s.after!==this.order){this.still=null;return}
    s.bytes.set(piece,offset);s.got+=piece.length
    if(s.got<s.bytes.length)return
    this.still=null
    const generation=this.generation
    this.decode(new Blob([s.bytes],{type:'image/jpeg'})).then(img=>{
      if(this.generation!==generation||this.order!==s.after||this.replaying)img.close?.()
      else this.showStill(img,++this.order)
    },()=>{})
  }
  // The last video pictures may still be waiting for their moment. Let them pass first.
  showStill(img,id){
    if(this.timed()&&(this.readyFrames.length||this.vdecPending>0||this.h264Queue.length)){
      this.insertReadyFrame({img,stamp:this.lastStamp,id,receivedAt:performance.now()})
      this.scheduleRender()
    }else this.drawBitmap(img,id)
  }
  // 4-way parallel multi-core createImageBitmap worker pool with strict presentation ordering!
  decodeQueue(){
    const maxParallel=4,maxReady=8
    while(this.decodingCount<maxParallel&&this.encodedQueue.length>0&&(this.readyFrames.length+this.decodingCount)<maxReady){
      const heard=this.clockStamp()
      if(heard!==null){
        if(!this.smoothBuffer){
          while(this.encodedQueue.length>1&&this.signedDelta(this.encodedQueue[1].stamp,heard+8)<=0){
            this.encodedQueue.shift().done?.()
          }
        }
        const ahead=this.signedDelta(this.encodedQueue[0].stamp,heard)
        const leadMs=this.smoothBuffer?320:Math.max(70,Math.min(180,this.emaDecodeMs*3+55))
        if(ahead>leadMs&&(this.readyFrames.length+this.decodingCount)>=2)break
      }
      const item=this.encodedQueue.shift(),generation=this.generation
      this.decodingCount++
      const t0=performance.now()
      const blob=new Blob([new Uint8Array(item.buffer,13)],{type:item.kind===80?'image/png':'image/jpeg'})
      this.decode(blob).then(img=>{
        const dt=performance.now()-t0
        this.emaDecodeMs=this.emaDecodeMs*0.8+dt*0.2
        if(this.generation!==generation){img?.close?.();return}
        this.insertReadyFrame({img,stamp:item.stamp,id:item.id,receivedAt:item.receivedAt})
        this.scheduleRender()
      },()=>{
        if(generation===this.generation)this.onerror?.()
      }).finally(()=>{
        item.done?.()
        this.decodingCount=Math.max(0,this.decodingCount-1)
        if(this.generation===generation&&this.encodedQueue.length)this.decodeQueue()
      })
    }
  }
  fallbackToJpeg(){
    this.webcodecsFailed=true
    this.resetVideoDecoder()
    this.send({type:'videoCodec',value:'jpeg'})
  }
  ensureVideoDecoder(codecId,generation){
    if(typeof VideoDecoder!=='function'){
      this.fallbackToJpeg()
      return false
    }
    if(this.vdec&&this.vdec.state==='configured'&&this.vdecCodecId===codecId)return true
    if(this.vdec){
      try{if(this.vdec.state!=='closed')this.vdec.close()}catch{}
      this.vdec=null
    }
    this.vdecPending=0
    this.vdecMeta.clear()
    const codecName=codecId===2?'vp09.00.41.08':codecId===1?'avc1.420034':'avc1.640034'
    try{
      const dec=new VideoDecoder({
        output:vf=>{
          this.vdecPending=Math.max(0,this.vdecPending-1)
          const meta=this.vdecMeta.get(vf.timestamp)
          this.vdecMeta.delete(vf.timestamp)
          meta?.done?.()
          if(this.generation!==generation||!meta){
            vf.close()
            return
          }
          this.insertReadyFrame({img:vf,stamp:meta.stamp,id:meta.id,receivedAt:meta.receivedAt})
          this.scheduleRender()
          this.pumpVideoDecoder()
        },
        error:()=>{
          if(this.generation===generation)this.fallbackToJpeg()
        }
      })
      dec.configure({codec:codecName,optimizeForLatency:true})
      if(dec.state!=='configured'){
        try{dec.close()}catch{}
        this.fallbackToJpeg()
        return false
      }
      this.vdec=dec
      this.vdecCodecId=codecId
      return true
    }catch{
      this.fallbackToJpeg()
      return false
    }
  }
  enqueueWebCodecs(buffer,tab,stamp,now,done){
    if(this.webcodecsFailed||buffer.byteLength<=14)return done()
    const flags=new Uint8Array(buffer,13,1)[0]
    const isKey=(flags&1)===1
    const codecId=(flags>>>2)&3
    if(!this.h264Synced){
      if(!isKey){
        if(now-this.lastKeyReqAt>350){
          this.lastKeyReqAt=now
          this.send({type:'keyframe',tab})
        }
        return done()
      }
      this.h264Synced=true
    }
    // Cap compressed H.264 queue at 300 frames (~5 seconds of 60fps in ~4 MB RAM).
    // If overflowed after a multi-second tab freeze, jump cleanly to the newest keyframe so P-frames never corrupt!
    if(this.h264Queue.length>=300){
      let lastKey=-1
      for(let i=this.h264Queue.length-1;i>=1;i--){if(this.h264Queue[i].isKey){lastKey=i;break}}
      for(const old of this.h264Queue.splice(0,lastKey>0?lastKey:isKey?this.h264Queue.length:0))old.done?.()
    }
    this.observeVideo(stamp,now)
    this.lastStamp=stamp
    // Pictures that wait for their moment have arrived all the same. Otherwise the answer
    // goes out once decoded, so a slow phone gets fewer pictures instead of older ones.
    const waits=this.timed(now)
    if(waits)done()
    this.h264Queue.push({buffer,isKey,codecId,stamp,id:++this.order,receivedAt:now,done:waits?null:done})
    this.pumpVideoDecoder()
    this.scheduleRender()
  }
  pumpVideoDecoder(){
    // Keep open hardware VideoFrame surfaces <= 7 so hardware decoder pools never stall!
    while(this.h264Queue.length>0&&(this.readyFrames.length+this.vdecPending)<7){
      const item=this.h264Queue.shift()
      if(!this.ensureVideoDecoder(item.codecId,this.generation))return
      const ts=++this.vdecSeq*16667
      this.vdecMeta.set(ts,{id:item.id,stamp:item.stamp,receivedAt:item.receivedAt,done:item.done})
      if(this.vdecMeta.size>64){
        const oldest=this.vdecMeta.keys().next().value
        this.vdecMeta.delete(oldest)
      }
      try{
        this.vdecPending++
        this.vdec.decode(new EncodedVideoChunk({
          type:item.isKey?'key':'delta',
          timestamp:ts,
          data:new Uint8Array(item.buffer,14)
        }))
      }catch{
        this.vdecPending=Math.max(0,this.vdecPending-1)
        this.vdecMeta.delete(ts)
        item.done?.()
        this.h264Synced=false
        return
      }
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
    this.pumpVideoDecoder()
    const heard=this.clockStamp(now)
    if(heard===null){
      if(this.readyFrames.length){
        // In immediate/interactive mode, drain ready frames smoothly without stalling.
        const last=this.readyFrames.pop()
        for(const f of this.readyFrames)f.img.close?.()
        this.readyFrames.length=0
        this.drawBitmap(last.img,last.id)
      }
      if(this.encodedQueue.length)this.flushSyncToImmediate()
      if(this.h264Queue.length||this.vdecPending>0)this.scheduleRender()
      return
    }
    const target=heard+8
    const maxHoldMs=this.smoothBuffer?1600:650
    let pick=-1
    for(let i=0;i<this.readyFrames.length;i++){
      const f=this.readyFrames[i]
      if(this.signedDelta(f.stamp,target)<=0||now-f.receivedAt>maxHoldMs)pick=i
      else break
    }
    if(pick>=0){
      // In smoothBuffer mode, step 1 frame per vsync when slightly behind so every downloaded frame plays smoothly!
      if(this.smoothBuffer&&pick>0&&pick<=3&&this.signedDelta(target,this.readyFrames[0].stamp)<90){
        pick=0
      }
      for(let i=0;i<pick;i++)this.readyFrames[i].img.close?.()
      const chosen=this.readyFrames[pick]
      this.readyFrames.splice(0,pick+1)
      this.drawBitmap(chosen.img,chosen.id)
    }
    this.pumpVideoDecoder()
    this.decodeQueue()
    if(this.readyFrames.length||this.encodedQueue.length||this.h264Queue.length||this.vdecPending>0){
      this.scheduleRender()
    }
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
    const hardLimitSec=Math.max(targetSec+0.56,0.68)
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
  recordForReplay(kind,buffer,stamp,now){
    // Cap rolling every-frame replay memory at ~24 MB (~12-15 seconds of 1080p60 H.264 + QOA audio).
    const isKeyH264=kind===72&&buffer.byteLength>14&&(new Uint8Array(buffer,13,1)[0]&1)===1
    const entry={at:now,kind,stamp,isKey:isKeyH264||kind===74||kind===80,buffer}
    this.replayLog.push(entry)
    this.replayBytes+=buffer.byteLength
    // A replay can only begin at a full picture, so keep the last of those however old.
    let keys=this.replayKeys=(this.replayKeys||0)+(entry.isKey?1:0)
    while(this.replayLog.length>2&&(this.replayBytes>25165824||now-this.replayLog[0].at>14000&&!(this.replayLog[0].isKey&&keys<2))){
      const old=this.replayLog.shift()
      this.replayBytes-=old.buffer.byteLength
      if(old.isKey)keys=--this.replayKeys
    }
  }
  canReplay(){
    return this.replayLog.some(e=>e.isKey&&(e.kind===72||e.kind===74||e.kind===80))
  }
  // Replays the last `seconds` of already-downloaded video frames & audio at full 60 fps locally!
  replay(seconds=5){
    if(!this.replayLog.length)return false
    this.stopReplay(false)
    const latest=this.replayLog[this.replayLog.length-1].at
    const targetStart=latest-seconds*1000
    let startIdx=-1
    // Start cleanly on the nearest preceding keyframe (for 'H') or image frame ('J'/'P').
    for(let i=this.replayLog.length-1;i>=0;i--){
      const e=this.replayLog[i]
      if(e.isKey&&e.at<=targetStart){startIdx=i;break}
    }
    if(startIdx<0){
      for(let i=0;i<this.replayLog.length;i++){
        if(this.replayLog[i].isKey){startIdx=i;break}
      }
    }
    if(startIdx<0)return false
    const clip=this.replayLog.slice(startIdx)
    if(clip.length<3)return false
    this.replaying=true
    this.onreplay?.(true)
    this.silence()
    this.resetVideoDecoder()
    for(const f of this.readyFrames)f.img.close?.()
    this.readyFrames.length=0
    for(const item of this.encodedQueue)item.done?.()
    this.encodedQueue.length=0
    const baseAt=clip[0].at,playStart=performance.now()
    let idx=0
    const pump=()=>{
      if(!this.replaying)return
      const elapsed=performance.now()-playStart
      while(idx<clip.length&&clip[idx].at-baseAt<=elapsed+18){
        const pkt=clip[idx++]
        this.ingestPacket(pkt.buffer,true)
      }
      if(idx<clip.length){
        this.replayTimer=setTimeout(pump,8)
      }else{
        this.replayTimer=setTimeout(()=>this.stopReplay(true),220)
      }
    }
    pump()
    return true
  }
  stopReplay(restoreLive=true){
    if(this.replayTimer){clearTimeout(this.replayTimer);this.replayTimer=0}
    if(!this.replaying)return
    this.replaying=false
    this.onreplay?.(false)
    if(restoreLive){
      this.silence()
      this.resetVideoDecoder()
      for(const f of this.readyFrames)f.img.close?.()
      this.readyFrames.length=0
      const held=this.liveHold.splice(0)
      let keyPos=-1
      for(let i=held.length-1;i>=0;i--){
        const k=new DataView(held[i]).getUint8(0)
        if(k===74||k===80||(k===72&&held[i].byteLength>14&&(new Uint8Array(held[i],13,1)[0]&1)===1)){keyPos=i;break}
      }
      const start=keyPos>=0?keyPos:Math.max(0,held.length-12)
      for(let i=start;i<held.length;i++)this.ingestPacket(held[i],true)
      if(keyPos<0)this.send({type:'keyframe'})
    }else{
      this.liveHold.length=0
    }
  }
  ingestPacket(buffer,fromReplay=false){
    const header=new DataView(buffer)
    const stamp=header.getUint32(9)
    const kind=header.getUint8(0),tab=header.getUint32(1),serial=header.getUint32(5)
    const now=performance.now()
    if(kind===72){
      this.enqueueWebCodecs(buffer,tab,stamp,now,fromReplay?()=>{}:()=>this.ackSend(tab,serial,'H'))
      return
    }
    if(kind===83){this.addStill(buffer,serial);return}
    if(kind===74||kind===80){
      const done=fromReplay?()=>{}:()=>this.ackSend(tab,serial,'J')
      const paced=this.observeVideo(stamp,now)
      if(paced||this.timed(now)){
        this.enqueueVideoSync(buffer,kind,done,stamp,now)
        return
      }
      this.pending?.done()
      this.pending={buffer,kind,done,stamp,id:++this.order}
      if(!this.drawing)this.paint()
    }else if(kind===65||kind===81||kind===90){
      this.handleAudio(kind,buffer,stamp)
    }
  }
  packet(buffer,activeId){
    if(buffer.byteLength<=13)return
    const header=new DataView(buffer)
    const kind=header.getUint8(0),tab=header.getUint32(1),serial=header.getUint32(5),stamp=header.getUint32(9)
    const answer=()=>{if([72,74,80,83].includes(kind))this.ackSend(tab,serial,kind===72?'H':kind===83?'S':'J')}
    if(tab!==activeId)return answer()
    if(kind===83)answer()
    const now=performance.now()
    if(kind===72||kind===74||kind===80||kind===65||kind===81||kind===90){
      this.recordForReplay(kind,buffer,stamp,now)
    }
    if(this.replaying){
      if(kind===83)return
      answer()
      this.liveHold.push(buffer)
      if(this.liveHold.length>240)this.liveHold.shift()
      return
    }
    this.ingestPacket(buffer,false)
  }
}
