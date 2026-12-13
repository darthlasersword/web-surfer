// Audio from HTML media in a private Chromium execution world.
// Only the Web Surfer server can see its private input and control channels.
export async function captureSound(binding) {
  let inFlight = 0
  const deliver = globalThis[binding]
  function post(kind, bytes) {
    let out = ''
    for (let i=0;i<bytes.length;i+=8192)
      out += String.fromCharCode(...bytes.subarray(i,i+8192))
    inFlight++
    Promise.resolve(deliver(kind+btoa(out))).catch(()=>{}).finally(()=>inFlight--)
  }
  let ready
  function setup() {
    if (!ready) ready = (async () => {
      const ctx = new AudioContext({sampleRate:48000, latencyHint:'interactive'})
      // 20 ms stereo packets. Only send when there's sound.
      const program = `class Tap extends AudioWorkletProcessor {
        constructor(){super();this.buf=new Int16Array(1920);this.i=0;this.peak=0}
        process(inputs){
          let l=inputs[0]?.[0], r=inputs[0]?.[1] || l
          if(!l)return true
          for(let i=0;i<l.length;i++){
            this.buf[this.i++]=Math.max(-1,Math.min(1,l[i]))*32767
            this.buf[this.i++]=Math.max(-1,Math.min(1,r[i]))*32767
            this.peak=Math.max(this.peak,Math.abs(l[i]),Math.abs(r[i]))
            if(this.i===1920){
              if(this.peak>0.00003)this.port.postMessage(this.buf)
              this.i=0;this.peak=0
            }
          }
          return true
        }
      }; registerProcessor('tap',Tap)`
      const sink = bytes => {if (inFlight < 7) post('A',new Uint8Array(bytes.buffer))}
      let tap
      try {
        const src = URL.createObjectURL(new Blob([program],{type:'text/javascript'}))
        try {await ctx.audioWorklet.addModule(src)}finally{URL.revokeObjectURL(src)}
        tap = new AudioWorkletNode(ctx,'tap',{channelCount:2,channelCountMode:'explicit'})
        tap.port.onmessage = e=>sink(e.data)
      } catch {
        // Media in an insecure context or with a restrictive worklet policy.
        tap = ctx.createScriptProcessor(1024,2,2)
        const b=new Int16Array(2048)
        tap.onaudioprocess = e=>{
          const l=e.inputBuffer.getChannelData(0),r=e.inputBuffer.getChannelData(1)
          let peak=0
          for(let i=0;i<l.length;i++) {
            const lv=l[i],rv=r[i]
            b[i*2]=Math.max(-1,Math.min(1,lv))*32767
            b[i*2+1]=Math.max(-1,Math.min(1,rv))*32767
            peak=Math.max(peak,Math.abs(lv),Math.abs(rv))
          }
          if(peak>0.00003)sink(b)
        }
      }
      ctx.tap=tap
      tap.connect(ctx.destination)
      return ctx
    })().catch(err => {ready=null; throw err})
    return ready
  }
  async function sound(el,stream) {
    const tracks = stream.getAudioTracks()
    if (!tracks.length) return false
    const ctx = await setup()
    const src = ctx.createMediaStreamSource(new MediaStream(tracks))
    // captureStream supplies audio before the player's mute and volume controls.
    const gain = ctx.createGain()
    const sync = ()=>{gain.gain.value=el.muted||el.paused||el.ended?0:el.volume}
    const events=['volumechange','playing','pause','ended','emptied']
    for(const event of events)el.addEventListener(event,sync)
    sync()
    src.connect(gain).connect(ctx.tap)
    tracks[0].addEventListener('ended',()=>{
      for(const event of events)el.removeEventListener(event,sync)
      src.disconnect()
      gain.disconnect()
    },{once:true})
    await ctx.resume()
    return true
  }
  const connected = new WeakMap(), waiting = new WeakSet()
  async function listen(el) {
    if (!(el instanceof HTMLMediaElement) || !el.captureStream || el.paused) return
    try {
      let s=connected.get(el)
      if (s && (s.getAudioTracks().some(t=>t.readyState==='live') || waiting.has(s) && s.active)) return
      s=el.captureStream()
      // Never stop video tracks. A video using srcObject can share the
      // original track with its captured stream, which would freeze playback.
      connected.set(el,s)
      if (!s.getAudioTracks().length) {
        waiting.add(s)
        s.addEventListener('addtrack',e=>{if(e.track.kind==='audio'){waiting.delete(s);sound(el,s).catch(()=>{})}})
      } else await sound(el,s)
    } catch {}
  }
  addEventListener('playing',e=>listen(e.target),true)
  document.querySelectorAll('video,audio').forEach(listen)
}
