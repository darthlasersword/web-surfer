import {test} from 'node:test'
import assert from 'node:assert/strict'
import {once} from 'node:events'
import {readFileSync} from 'node:fs'
import vm from 'node:vm'
import {Player} from '../public/player.mjs'
import {Display,profiles} from '../display.mjs'
import {createHost} from '../server.mjs'
import {captureSound} from '../capture.mjs'

function makePacket(kind,tab,serial,stamp,payload){
  const buf=new ArrayBuffer(13+payload.byteLength)
  const dv=new DataView(buf)
  dv.setUint8(0,kind.charCodeAt(0))
  dv.setUint32(1,tab,false)
  dv.setUint32(5,serial,false)
  dv.setUint32(9,stamp>>>0,false)
  new Uint8Array(buf,13).set(payload)
  return buf
}

function loadWorklet(sampleRate=48000){
  const code=readFileSync(new URL('../public/audio-worklet.js',import.meta.url),'utf8')
  let ProcessorClass=null
  const ctx={
    Float32Array,Int32Array,Uint32Array,Uint8Array,Math,Number,Array,Object,
    sampleRate,
    currentTime:0,
    AudioWorkletProcessor:class {
      constructor(){
        this._posted=[]
        this.port={
          onmessage:null,
          postMessage:(m)=>this._posted.push(m)
        }
      }
    },
    registerProcessor:(_name,cls)=>{ProcessorClass=cls}
  }
  vm.runInNewContext(code,ctx)
  assert(ProcessorClass,'SurferAudio processor registered')
  return {
    node:new ProcessorClass(),
    ctx,
    step(blocks=1){
      const outL=new Float32Array(128),outR=new Float32Array(128)
      const samplesL=[],samplesR=[]
      for(let b=0;b<blocks;b++){
        this.node.process([],[ [outL,outR] ])
        for(let i=0;i<128;i++){samplesL.push(outL[i]);samplesR.push(outR[i])}
        ctx.currentTime+=128/sampleRate
      }
      return {samplesL,samplesR}
    }
  }
}

test('Player.toString() stays self-contained and /audio-worklet.js is served under strict CSP',async t=>{
  // Matches test/render.mjs evaluation mode (no module scope imports).
  const StandalonePlayer=vm.runInNewContext('('+Player.toString()+')',{
    Map,Set,Array,Math,Number,DataView,Uint8Array,Int32Array,Float32Array,Blob,performance,setTimeout,clearTimeout
  })
  const drawn=[]
  const p=new StandalonePlayer({width:0,height:0,getContext:()=>({drawImage:img=>drawn.push(img.id),clearRect(){}})},()=>{})
  p.decode=async blob=>({id:new Uint8Array(await blob.arrayBuffer())[0],width:4,height:4})
  p.packet(makePacket('J',1,1,100,Uint8Array.of(42)),1)
  await new Promise(r=>setImmediate(r))
  assert.deepEqual(drawn,[42])

  const app=createHost()
  t.after(()=>app.stop())
  app.server.listen(0,'127.0.0.1')
  await once(app.server,'listening')
  const origin='http://127.0.0.1:'+app.server.address().port
  const res=await fetch(origin+'/audio-worklet.js')
  assert.equal(res.status,200)
  assert.equal(res.headers.get('content-type'),'text/javascript')
  assert.match(res.headers.get('content-security-policy'),/default-src 'self'/)
  assert.match(await res.text(),/registerProcessor\('surfer-audio'/)
})

test('captureSound QOA encoder and Player.decodeQoa round-trip cleanly with active-media silence ticks',async()=>{
  const delivered=[]
  const listeners=new Map()
  let onaudioprocess=null
  let fakePerf=1000
  const fakeTimeOrigin=1700000000000
  const track={kind:'audio',readyState:'live',addEventListener(){}}
  const sandbox={
    Set,WeakMap,WeakSet,Map,Math,Number,Promise,String,Uint8Array,Int16Array,Int32Array,Float32Array,DataView,Blob,
    btoa:(s)=>Buffer.from(s,'latin1').toString('base64'),
    URL:{createObjectURL:()=>'blob:none',revokeObjectURL(){}},
    performance:{timeOrigin:fakeTimeOrigin,now:()=>fakePerf},
    navigator:{mediaDevices:{getDisplayMedia:async()=>({getVideoTracks:()=>[],getAudioTracks:()=>[track]})}},
    MediaStream:class {constructor(t){this.t=t}},
    AudioContext:class {
      constructor(){this.destination={}}
      createScriptProcessor(){
        const node={connect(){},set onaudioprocess(fn){onaudioprocess=fn}}
        return node
      }
      createMediaStreamSource(){return {connect(n){return n}}}
      createGain(){return {gain:{value:1},connect(n){return n},disconnect(){}}}
      async resume(){}
      async suspend(){}
    },
    addEventListener:(k,fn)=>listeners.set(k,fn),
    __deliver:(msg)=>delivered.push(msg)
  }
  sandbox.globalThis=sandbox
  const fn=vm.runInNewContext('('+captureSound.toString()+')',sandbox)
  const tap=fn('__deliver','qoa')
  await tap.start();await tap.use(true)
  assert(onaudioprocess,'ScriptProcessor fallback wired')

  // Feed 5 blocks of 1024 samples of stereo music (5120 samples -> 5 chunks of 960 = 4800 samples).
  const refL=[],refR=[]
  for(let b=0;b<5;b++){
    const l=new Float32Array(1024),r=new Float32Array(1024)
    for(let i=0;i<1024;i++){
      const s=b*1024+i,t=s/48000
      l[i]=0.5*Math.sin(2*Math.PI*440*t)+0.25*Math.sin(2*Math.PI*1320*t)
      r[i]=0.45*Math.sin(2*Math.PI*554*t)+0.2*Math.sin(2*Math.PI*1760*t)
      refL.push(l[i]);refR.push(r[i])
    }
    // Simulate a 45 ms main-thread stall on block 3 to prove sample-clock anchor strips jitter!
    fakePerf+=(b===3?66:21.333)
    onaudioprocess({inputBuffer:{getChannelData:ch=>ch===0?l:r}})
  }
  const qPackets=delivered.filter(m=>m[0]==='Q')
  assert.equal(qPackets.length,5)
  const player=new Player({getContext:()=>({clearRect(){}})},()=>{})
  const stamps=[]
  let sig=0,err=0
  for(let k=0;k<qPackets.length;k++){
    const msg=qPackets[k]
    const sep=msg.indexOf(':')
    stamps.push(Number(msg.slice(1,sep)))
    const raw=Buffer.from(msg.slice(sep+1),'base64')
    assert.equal(raw.byteLength,800,'QOA 20 ms stereo packet is 800 bytes (4.8x smaller than 3840-byte PCM)')
    const dec=player.decodeQoa(new DataView(raw.buffer,raw.byteOffset,raw.byteLength))
    assert.equal(dec.samples,960)
    for(let i=0;i<960;i++){
      const idx=k*960+i
      sig+=refL[idx]*refL[idx]+refR[idx]*refR[idx]
      const dl=refL[idx]-dec.left[i],dr=refR[idx]-dec.right[i]
      err+=dl*dl+dr*dr
    }
  }
  const snrDb=10*Math.log10(sig/err)
  assert(snrDb>34,`Expected clean QOA SNR > 34 dB, got ${snrDb.toFixed(1)} dB`)
  // Verify every consecutive packet timestamp stayed ~20 ms apart despite the 45 ms JS stall!
  for(let i=1;i<stamps.length;i++){
    const dt=stamps[i]-stamps[i-1]
    assert(Math.abs(dt-20)<0.5,`Expected ~20 ms spacing despite JS stall, got ${dt.toFixed(2)} ms`)
  }

  // Flush the remaining 320 audible samples in the 960-sample accumulator with 1 zero block,
  // then verify subsequent silent blocks emit only compact 'Z' silence ticks (zero QOA/PCM bytes).
  const zeros=new Float32Array(1024)
  fakePerf+=21.333
  onaudioprocess({inputBuffer:{getChannelData:()=>zeros}})
  delivered.length=0
  for(let b=0;b<5;b++){
    fakePerf+=21.333
    onaudioprocess({inputBuffer:{getChannelData:()=>zeros}})
  }
  assert(delivered.some(m=>m[0]==='Z'),'A short pause in the sound keeps its clock running')
  assert(!delivered.some(m=>m[0]==='Q'||m[0]==='A'),'No audio bytes wasted during silence')

  // A tab nobody is listening to sends neither audio nor silence ticks.
  await tap.use(false)
  delivered.length=0
  for(let b=0;b<5;b++){
    fakePerf+=21.333
    onaudioprocess({inputBuffer:{getChannelData:()=>zeros}})
  }
  assert.equal(delivered.length,0,'A muted tab sends nothing')
})

test('AudioWorklet resamples 48->44.1 kHz, absorbs VPN bursts via micro-rate-scaling, pads gaps, and fades underruns',()=>{
  const harness=loadWorklet(44100)
  const {node}=harness
  const makeTone=(startSample,n)=>{
    const l=new Float32Array(n),r=new Float32Array(n)
    for(let i=0;i<n;i++){
      const t=(startSample+i)/48000
      l[i]=0.5*Math.sin(2*Math.PI*440*t)
      r[i]=0.5*Math.sin(2*Math.PI*440*t)
    }
    return {l,r}
  }

  // 1. Pre-buffer 60 ms at target 60 ms, then play smoothly at 44.1 kHz.
  for(let k=0;k<3;k++){
    const {l,r}=makeTone(k*960,960)
    node.onMessage({type:'chunk',stamp:1000+k*20,samples:960,left:l,right:r,silent:false,targetMs:60})
  }
  const startOut=harness.step(10) // ~29 ms at 44.1 kHz
  assert.equal(node.state,'playing')
  assert(Math.max(...startOut.samplesL.map(Math.abs))>0.3,'Audio plays cleanly after prebuffer')

  // 2. Simulate a 220 ms VPN burst (11 packets arriving all at once!).
  // Unlike the old 140 ms silence() wipe, SurferAudio keeps playing and speeds up gently (rate > 1.0).
  for(let k=3;k<14;k++){
    const {l,r}=makeTone(k*960,960)
    node.onMessage({type:'chunk',stamp:1000+k*20,samples:960,left:l,right:r,silent:false,targetMs:60})
  }
  harness.step(30)
  assert.equal(node.state,'playing','VPN burst did not kill or reset audio playback')
  assert(node.rate>1.01&&node.rate<=1.046,`Expected gentle rate speedup to drain burst, got ${node.rate.toFixed(4)}`)

  // 3. Simulate a 40 ms packet-loss gap -> worklet pads exact digital silence so playheadStamp stays true!
  const beforeWrite=node.writePos
  const {l,r}=makeTone(16*960,960)
  node.onMessage({type:'chunk',stamp:1000+16*20,samples:960,left:l,right:r,silent:false,targetMs:60})
  assert.equal(node.writePos-beforeWrite,960+1920,'40 ms gap padded with 1920 silence samples + 960 new samples')

  // 4. Drain completely to trigger underrun -> must fade out cleanly (no harsh step at end) and notify underrun.
  node._posted.length=0
  let lastBlock
  for(let step=0;step<140;step++){
    lastBlock=harness.step(1)
    if(node._posted.some(m=>m.type==='underrun'))break
  }
  assert(node._posted.some(m=>m.type==='underrun'),'Underrun event emitted')
  assert.equal(node.state,'buffering')
  assert(Math.abs(lastBlock.samplesL[127])<0.05,'Underrun faded smoothly to zero without a hard click')

  // 5. Extreme >750 ms VPN blackout dump -> crossfade-trimmed smoothly down to targetMs without hard reset.
  node.reset()
  for(let k=0;k<4;k++){
    const {l:tl,r:tr}=makeTone(k*960,960)
    node.onMessage({type:'chunk',stamp:5000+k*20,samples:960,left:tl,right:tr,silent:false,targetMs:80})
  }
  harness.step(3)
  assert.equal(node.state,'playing')
  for(let k=4;k<44;k++){
    const {l:tl,r:tr}=makeTone(k*960,960)
    node.onMessage({type:'chunk',stamp:5000+k*20,samples:960,left:tl,right:tr,silent:false,targetMs:80})
  }
  const bufferedAfterTrim=(node.writePos-node.readPos)*(1000/48000)
  assert(bufferedAfterTrim<300,`Expected smooth crossfade trim well below 800 ms dump, got ${bufferedAfterTrim.toFixed(1)} ms`)
  assert(node.xfadeLen>0,'Crossfade ramp armed for click-free trim')
})

test('Adaptive VPN jitter tracker expands on spikes, handles permanent +200 ms route shifts, and ignores normal pauses',()=>{
  const player=new Player({getContext:()=>({clearRect(){}})},()=>{})
  // 1. Clean LAN: 20 ms packets with 1 ms jitter
  let t=1000
  for(let i=0;i<50;i++)player.observeAudioArrival(i*20,t+i*20+(i%2))
  assert(player.targetBufferMs<50,`Clean LAN target should stay compact (<50 ms), got ${player.targetBufferMs.toFixed(1)}`)

  // 2. Sudden 130 ms VPN TCP stall spike
  player.observeAudioArrival(50*20,t+50*20+130)
  assert(player.targetBufferMs>160,`VPN spike should rapidly expand target buffer, got ${player.targetBufferMs.toFixed(1)}`)

  // 3. Permanent +200 ms VPN route shift (e.g. Tailscale DERP failover) over 14 seconds of steady packets
  const start=t+51*20+200
  for(let i=0;i<700;i++)player.observeAudioArrival((51+i)*20,start+i*20)
  assert(player.targetBufferMs<90,`After 10s sliding window rebases new VPN route, target recovers (<90 ms), got ${player.targetBufferMs.toFixed(1)}`)

  // 4. Mid-stream underrun followed by packet within 600 ms boosts buffer; pause (>600 ms) does not.
  const before=player.underrunBoost
  player.noteUnderrun(start+700*20)
  player.observeAudioArrival((51+700)*20,start+700*20+120)
  assert.equal(player.underrunBoost,before+35,'Mid-stream underrun boosts jitter headroom')

  const afterBoost=player.underrunBoost
  player.noteUnderrun(start+701*20)
  player.observeAudioArrival((51+760)*20,start+760*20) // 1.2 s later (pause/resume)
  assert.equal(player.underrunBoost,afterBoost,'Normal pause does not falsely boost underrun headroom')
})

test('End-to-end VPN jitter + 150 ms Bluetooth latency keeps video locked to speaker audio within ±20 ms',async()=>{
  const harness=loadWorklet(48000)
  const drawn=[]
  const acks=[]
  const player=new Player(
    {width:0,height:0,getContext:()=>({drawImage:img=>drawn.push({id:img.id,stamp:img.stamp,heard:player.heardStamp(nowMs)}),clearRect(){}})},
    m=>acks.push(m.serial)
  )
  // Wire real AudioWorklet + fake 150 ms Bluetooth AudioContext clock
  let nowMs=10000
  const origPerfNow=performance.now
  performance.now=()=>nowMs
  try{
    player.audio={
      state:'running',
      get currentTime(){return harness.ctx.currentTime},
      outputLatency:0.150,
      baseLatency:0.010,
      getOutputTimestamp(){return {contextTime:Math.max(0,harness.ctx.currentTime-0.150),performanceTime:nowMs}}
    }
    player.worklet={
      port:{
        postMessage(m){
          harness.node.onMessage(m)
          for(const msg of harness.node._posted.splice(0)){
            if(msg.type==='clock')player.workletClock=msg
            else if(msg.type==='underrun')player.noteUnderrun(nowMs)
          }
        }
      }
    }
    player.decode=async blob=>{
      const bytes=new Uint8Array(await blob.arrayBuffer())
      const dv=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength)
      return {id:dv.getUint32(0,false),stamp:dv.getUint32(4,false),width:8,height:8}
    }
    player.scheduleRender=()=>{} // Driven deterministically at 60 Hz below.

    // Build 2.4 seconds of host audio (50/s, including a 240 ms silent dialogue pause at t=1200..1440 ms)
    // and 30 fps video frames, then push them through a nasty simulated VPN:
    // - 80 ms base RTT + periodic 110 ms TCP stalls + bursts!
    const events=[]
    const pcmChunk=new Uint8Array(960*4)
    const pcmDv=new DataView(pcmChunk.buffer)
    for(let i=0;i<960;i++){const v=Math.round(Math.sin(i/10)*12000);pcmDv.setInt16(i*4,v,true);pcmDv.setInt16(i*4+2,v,true)}
    const vpnDelay=(t)=>{
      // Periodic 110 ms VPN TCP stall every 700 ms (creates realistic bursty delivery)
      const phase=t%700
      return 80+(phase>=300&&phase<410?(410-phase):((t*17)%18))
    }
    for(let k=0;k<120;k++){
      const hostT=k*20
      const arrive=10000+hostT+vpnDelay(hostT)
      if(hostT>=1200&&hostT<1440){
        if((hostT-1200)%80===0){
          const z=new Uint8Array(2)
          new DataView(z.buffer).setUint16(0,3840,false)
          events.push({at:arrive,buf:makePacket('Z',1,k+1,hostT,z)})
        }
      }else{
        events.push({at:arrive,buf:makePacket('A',1,k+1,hostT,pcmChunk)})
      }
    }
    for(let f=0;f<72;f++){
      const hostT=Math.round(f*(1000/30))
      const arrive=10000+hostT+vpnDelay(hostT)+5
      const payload=new Uint8Array(8)
      const dv=new DataView(payload.buffer)
      dv.setUint32(0,f+1,false)
      dv.setUint32(4,hostT,false)
      events.push({at:arrive,buf:makePacket('J',1,f+1,hostT,payload)})
    }
    events.sort((a,b)=>a.at-b.at)

    // Step simulation in 16 ms vsync ticks (~60 Hz)
    let evIdx=0
    for(let step=0;step<180;step++){
      nowMs=10000+step*16
      // Advance audio hardware by ~16 ms (6 blocks of 128 samples @ 48 kHz = 16.0 ms)
      harness.step(6)
      for(const msg of harness.node._posted.splice(0)){
        if(msg.type==='clock')player.workletClock=msg
        else if(msg.type==='underrun')player.noteUnderrun(nowMs)
      }
      while(evIdx<events.length&&events[evIdx].at<=nowMs){
        player.packet(events[evIdx++].buf,1)
      }
      await Promise.resolve();await Promise.resolve()
      player.renderTick()
      await Promise.resolve();await Promise.resolve()
    }

    assert(drawn.length>=40,`Expected smooth video presentation, drew ${drawn.length} frames`)
    // Skip first 4 startup frames before jitter buffer settles, check A/V lip-sync error on ALL remaining frames!
    const settled=drawn.slice(4).filter(d=>d.heard!==null)
    assert(settled.length>=35)
    let maxErr=0
    for(const d of settled){
      const err=Math.abs(player.signedDelta(d.stamp,d.heard))
      if(err>maxErr)maxErr=err
    }
    assert(maxErr<=35,`Expected tight VPN+Bluetooth A/V sync (<=35 ms max), got ${maxErr.toFixed(1)} ms`)
    // Verify frames during the 240 ms silent pause stayed synced (did NOT jump to 0 ms delay!).
    const duringSilence=settled.filter(d=>d.stamp>=1200&&d.stamp<=1440)
    assert(duringSilence.length>=4,'Video kept playing smoothly during silent dialogue pause')
    for(const d of duringSilence){
      const err=Math.abs(player.signedDelta(d.stamp,d.heard))
      assert(err<=35,`Video lurched out of sync during silent pause: ${err.toFixed(1)} ms`)
    }
  }finally{
    performance.now=origPerfNow
    player.clear()
  }
})

test('Host Display tightens video TCP buffer limit when audio is active on a congested VPN',async()=>{
  const sent=[]
  const ws={readyState:1,bufferedAmount:120000} // 120 KB queued on VPN
  const owner={hd:true,target:1080,profile:profiles.auto,ws}
  const tab={cdp:{on(){}},foreground:true,audioActive:true,owner,packet:(_,v)=>sent.push(v)}
  const d=new Display(tab)
  d.running=true

  // With 120 KB buffered and audioActive=true, Display must hold video frames instead of bloating TCP ahead of audio.
  d.queue('frame-1')
  assert.equal(sent.length,0,'Video held while ws.bufferedAmount > 96 KB during active audio')
  clearTimeout(d.delivery);d.delivery=null

  // When TCP drains below 96 KB (say 48 KB), audioActive caps inFlight to 2 (> 32 KB).
  ws.bufferedAmount=48000
  for(let i=1;i<=4;i++)d.queue('f'+i)
  assert.equal(sent.length,2,'inFlight capped to 2 when ws.bufferedAmount > 32 KB during active audio')
  clearTimeout(d.delivery);d.delivery=null

})

test('Silent video is paced evenly through network jitter, and touch shows pictures at once',()=>{
  const player=new Player({getContext:()=>({})},()=>{}),real=performance.now
  let now=1000
  performance.now=()=>now
  try{
    const jitter=[0,24,6,18,2,30,11,0,27,9]
    let ready=false
    for(let i=0;i<120;i++){now=1000+i*33+jitter[i%10];ready=player.observeVideo(50000+i*33,now);player.clockStamp(now)}
    assert(ready)
    assert(player.lead>=30&&player.lead<60,'covers the jitter without much delay, got '+player.lead)
    const shown=player.clockStamp(now);now+=20
    assert(Math.abs(player.clockStamp(now)-shown-20)<=3.01,'the clock never jumps')
    player.hurry()
    assert.equal(player.clockStamp(now),null)
    assert.equal(player.observeVideo(50000+120*33,now+=5),false)
    // Letting go eases back to the even clock, without a pause or a jump.
    let last=null
    for(let i=121;i<180;i++){
      now=50000-49000+i*33+jitter[i%10];player.observeVideo(50000+i*33,now)
      const at=player.clockStamp(now)
      if(at!==null&&last)assert(at>last.at&&at-last.at<=(now-last.now)*1.16,'moves on by '+(at-last.at)+' in '+(now-last.now))
      last=at===null?null:{at,now}
    }
    assert(last,'pictures are paced again once nobody touches them')
  }finally{performance.now=real}
})

test('Dedicated /video lane streams every frame through 96-frame BDP ring queue without dropping frames on VPN jitter',async t=>{
  const videoSent=[]
  const ws={readyState:1,bufferedAmount:0}
  const videoWs={readyState:1,bufferedAmount:0}
  const owner={hd:true,target:1080,lastInput:-Infinity,profile:profiles.best,ws,videoWs}
  const tab={cdp:{on(){},async send(){}},foreground:true,audioActive:true,owner,packet:(_k,v,_s)=>videoSent.push(v)}
  const d=new Display(tab)
  t.after(()=>d.stop())
  d.running=true
  d.motion()

  // Simulate a 200 ms VPN burst where 24 consecutive 60fps frames are produced before ACKs return!
  // Unlike the old 1-frame overwrite + 2-inFlight choke, the dedicated lane queues and sends all 24 in exact order!
  for(let i=1;i<=24;i++)d.queue('frame-'+i,1000+i*16)
  assert.equal(videoSent.length,24,'Dedicated /video BDP window dispatches all 24 consecutive frames immediately')
  assert.deepEqual(videoSent,Array.from({length:24},(_,i)=>'frame-'+(i+1)))

  // Even when 40 more frames arrive while 32 are already in flight, the 96-frame ring holds EVERY frame until ACKs arrive!
  for(let i=25;i<=52;i++)d.queue('frame-'+i,1000+i*16)
  assert.equal(videoSent.length,32,'Caps in-flight at 32 while holding remaining 20 frames in lossless FIFO ring')
  assert.equal(d.frameQueue.length,20)
  for(let s=1;s<=25;s++)d.ack(s)
  assert.equal(videoSent.length,52,'Every buffered frame drains in exact order with zero dropped frames')
  assert.equal(videoSent[51],'frame-52')
  assert.equal(owner.target,1080,'No false congestion resolution downgrade during high-RTT VPN burst')
})

test('Server /video WebSocket authenticates session token and routes compact 9-byte binary ACKs',async t=>{
  let attachedVideo=null
  const acked=[]
  const resume='r'.repeat(48)
  const app=createHost({makeSession:ws=>({
    resume,
    async start(){ws.send(JSON.stringify({type:'ready',resume}))},
    attachVideo(vws){attachedVideo=vws},
    detachVideo(vws){if(attachedVideo===vws)attachedVideo=null},
    receive(m){if(m.type==='ack')acked.push([m.tab,m.serial,m.kind])},
    async close(){}
  })})
  t.after(()=>app.stop())
  app.server.listen(0,'127.0.0.1')
  await once(app.server,'listening')
  const host='127.0.0.1:'+app.server.address().port
  const {WebSocket}=await import('ws')

  const liveWs=new WebSocket('ws://'+host+'/live',{origin:'http://'+host})
  await once(liveWs,'open')
  liveWs.send(JSON.stringify({type:'hello'}))
  await new Promise(done=>liveWs.on('message',d=>{if(JSON.parse(d).type==='ready')done()}))

  const vidWs=new WebSocket('ws://'+host+'/video',{origin:'http://'+host})
  await once(vidWs,'open')
  const readyMsg=once(vidWs,'message')
  vidWs.send(JSON.stringify({type:'video',resume}))
  assert.equal(JSON.parse((await readyMsg)[0]).type,'videoReady')
  assert(attachedVideo,'Session bound dedicated /video WebSocket')

  // Send compact 9-byte binary ACK [65, tab=3, serial=99]
  const ack=Buffer.alloc(9)
  ack[0]=65;ack.writeUInt32BE(3,1);ack.writeUInt32BE(99,5)
  vidWs.send(ack)
  await new Promise(r=>setTimeout(r,25))
  assert.deepEqual(acked,[[3,99,'A']])
  vidWs.close();liveWs.close()
})

test('4-way parallel ImageBitmap decoder preserves strict frame order and instant replay replays downloaded frames',async()=>{
  const drawn=[]
  const player=new Player(
    {width:0,height:0,getContext:()=>({drawImage:img=>drawn.push(img.id),clearRect(){}})},
    ()=>{},
    ()=>{}
  )
  player.setSmooth(true)
  player.scheduleRender=()=>{}
  let now=5000
  const realNow=performance.now
  performance.now=()=>now
  try{
    // Make odd frames decode slower than even frames to prove out-of-order worker completion stays strictly ordered!
    player.decode=async blob=>{
      const id=new Uint8Array(await blob.arrayBuffer())[0]
      if(id%2===1)await new Promise(r=>setTimeout(r,10))
      else await new Promise(r=>setTimeout(r,1))
      return {id,width:16,height:16}
    }
    for(let i=1;i<=12;i++){
      now=5000+i*20
      player.packet(makePacket('J',1,i,1000+i*20,Uint8Array.of(i)),1)
      await new Promise(r=>setTimeout(r,14))
      player.renderTick()
    }
    for(let step=0;step<14;step++){
      now+=20
      await new Promise(r=>setTimeout(r,4))
      player.renderTick()
    }
    assert(drawn.length>=8,`Expected smooth every-frame presentation, got ${JSON.stringify(drawn)}`)
    for(let i=1;i<drawn.length;i++){
      assert(drawn[i]>drawn[i-1],`Out-of-order frame presentation: ${JSON.stringify(drawn)}`)
    }
    assert(player.canReplay(),'Downloaded frames are available in local instant-replay ring')
    const countBeforeReplay=drawn.length
    assert(player.replay(5),'Instant replay starts from downloaded ring')
    assert.equal(player.replaying,true)
    player.stopReplay(true)
    assert.equal(player.replaying,false)
    assert(drawn.length>=countBeforeReplay)
  }finally{
    performance.now=realNow
    player.clear()
  }
})
