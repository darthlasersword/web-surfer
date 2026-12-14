// Audio from HTML media in a private Chromium execution world.
// Only the Web Surfer server can see its private input and control channels.
export async function captureSound(binding, codec = 'pcm') {
  let inFlight = 0
  const deliver = globalThis[binding]
  const useQoa = codec === 'qoa'
  const activeElements = new Set()

  // Lightweight QOA encoder (48 kHz stereo, 20-sample LMS slices, ~4.8x smaller than PCM).
  // Every 20 ms packet carries its initial LMS state in a 32-byte header so packet loss never drifts.
  let encodeQoa = null
  if (useQoa) {
    const QTAB = [7,7,7,5,5,3,3,1,0,0,2,2,4,4,6,6,6]
    const SF = [1,7,21,45,84,138,211,304,421,562,731,928,1157,1419,1715,2048]
    const RECIP = [65536,9363,3121,1457,781,475,311,216,156,117,90,71,57,47,39,32]
    const DQ = new Int32Array(128)
    const QDQ = [0.75,-0.75,2.5,-2.5,4.5,-4.5,7,-7]
    for (let s = 0; s < 16; s++) for (let q = 0; q < 8; q++) {
      const v = SF[s] * QDQ[q]
      DQ[s * 8 + q] = v < 0 ? Math.ceil(v - 0.5) : Math.floor(v + 0.5)
    }
    const hist = [new Int32Array(4), new Int32Array(4)]
    const weights = [Int32Array.of(0, 0, -8192, 16384), Int32Array.of(0, 0, -8192, 16384)]
    const prevSf = [0, 0]
    const qoaDiv = (v, sf) => {
      const n = (v * RECIP[sf] + 32768) >> 16
      return n + ((v > 0) - (v < 0)) - ((n > 0) - (n < 0))
    }
    encodeQoa = (src, reset) => {
      if (reset) {
        hist[0].fill(0); hist[1].fill(0)
        weights[0].set([0, 0, -8192, 16384]); weights[1].set([0, 0, -8192, 16384])
        prevSf[0] = prevSf[1] = 0
      }
      const frames = src.length >> 1
      const slices = Math.floor(frames / 20)
      const out = new Uint8Array(32 + slices * 16)
      const dv = new DataView(out.buffer)
      for (let c = 0; c < 2; c++) {
        for (let i = 0; i < 4; i++) {
          dv.setInt16(c * 16 + i * 2, hist[c][i], false)
          dv.setInt16(c * 16 + 8 + i * 2, weights[c][i], false)
        }
      }
      let off = 32
      for (let sl = 0; sl < slices; sl++) {
        const base = sl * 20
        for (let c = 0; c < 2; c++) {
          let bestRank = Infinity, bestHi = 0, bestLo = 0, bestSf = 0
          let bh0 = 0, bh1 = 0, bh2 = 0, bh3 = 0, bw0 = 0, bw1 = 0, bw2 = 0, bw3 = 0
          for (let sfi = 0; sfi < 16; sfi++) {
            const sf = (sfi + prevSf[c]) & 15
            let h0 = hist[c][0], h1 = hist[c][1], h2 = hist[c][2], h3 = hist[c][3]
            let w0 = weights[c][0], w1 = weights[c][1], w2 = weights[c][2], w3 = weights[c][3]
            let err = 0, hi = (sf << 28) >>> 0, lo = 0
            const dqBase = sf * 8
            for (let i = 0; i < 20; i++) {
              const sample = src[(base + i) * 2 + c]
              const pred = (w0 * h0 + w1 * h1 + w2 * h2 + w3 * h3) >> 13
              const res = sample - pred
              const scaled = qoaDiv(res, sf)
              const q = QTAB[Math.max(-8, Math.min(8, scaled)) + 8]
              const deq = DQ[dqBase + q]
              const recon = Math.max(-32768, Math.min(32767, pred + deq))
              const e = sample - recon
              const wp = ((w0 * w0 + w1 * w1 + w2 * w2 + w3 * w3) >> 18) - 0x8ff
              err += e * e + (wp > 0 ? wp * wp : 0)
              if (err >= bestRank) break
              const delta = deq >> 4
              w0 += h0 < 0 ? -delta : delta; w1 += h1 < 0 ? -delta : delta
              w2 += h2 < 0 ? -delta : delta; w3 += h3 < 0 ? -delta : delta
              h0 = h1; h1 = h2; h2 = h3; h3 = recon
              if (i < 9) hi = (hi | (q << (25 - i * 3))) >>> 0
              else if (i === 9) { hi = (hi | (q >> 2)) >>> 0; lo = (lo | ((q & 3) << 30)) >>> 0 }
              else lo = (lo | (q << (27 - (i - 10) * 3))) >>> 0
            }
            if (err < bestRank) {
              bestRank = err; bestHi = hi; bestLo = lo; bestSf = sf
              bh0 = h0; bh1 = h1; bh2 = h2; bh3 = h3
              bw0 = w0; bw1 = w1; bw2 = w2; bw3 = w3
            }
          }
          prevSf[c] = bestSf
          hist[c][0] = bh0; hist[c][1] = bh1; hist[c][2] = bh2; hist[c][3] = bh3
          weights[c][0] = bw0; weights[c][1] = bw1; weights[c][2] = bw2; weights[c][3] = bw3
          dv.setUint32(off, bestHi, false)
          dv.setUint32(off + 4, bestLo, false)
          off += 8
        }
      }
      return out
    }
  }

  function postRaw(msg) {
    inFlight++
    Promise.resolve(deliver(msg)).catch(() => {}).finally(() => inFlight--)
  }
  function postBytes(kind, wallMs, bytes) {
    let out = ''
    for (let i = 0; i < bytes.length; i += 8192)
      out += String.fromCharCode(...bytes.subarray(i, i + 8192))
    postRaw(kind + wallMs.toFixed(1) + ':' + btoa(out))
  }

  // Map Chromium's monotonic audio sample clock onto Chromium's wall clock (same clock as
  // Page.screencastFrame metadata.timestamp) with a lower-envelope filter so main-thread
  // stalls and MessagePort bursts cannot skew audio timestamps.
  let clockAnchor = null
  function startWallAt(endFrame, samples) {
    const sampleMs = endFrame * (1000 / 48000)
    const nowWall = performance.timeOrigin + performance.now()
    const obs = nowWall - sampleMs
    if (clockAnchor === null || obs < clockAnchor || obs - clockAnchor > 250) {
      clockAnchor = obs
    } else {
      clockAnchor += Math.min(obs - clockAnchor, 0.04)
    }
    return clockAnchor + sampleMs - samples * (1000 / 48000)
  }

  let silentStartWall = 0, silentSamples = 0, lastAudibleFrame = -1
  function flushSilence() {
    if (silentSamples > 0 && inFlight < 10) {
      postRaw('Z' + silentStartWall.toFixed(1) + ':' + silentSamples)
    }
    silentSamples = 0
  }
  function handleChunk(buf, endFrame, samples, silent) {
    const startWall = startWallAt(endFrame, samples)
    if (silent) {
      if (!activeElements.size) { silentSamples = 0; return }
      if (silentSamples === 0) silentStartWall = startWall
      silentSamples += samples
      if (silentSamples >= 3840) flushSilence()
      return
    }
    if (silentSamples > 0) flushSilence()
    if (inFlight >= 8) return
    const resetQoa = lastAudibleFrame < 0 || endFrame - lastAudibleFrame > 9600
    lastAudibleFrame = endFrame
    if (encodeQoa && samples % 20 === 0) {
      postBytes('Q', startWall, encodeQoa(buf, resetQoa))
    } else {
      postBytes('A', startWall, new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength))
    }
  }

  let ready
  function setup() {
    if (!ready) ready = (async () => {
      const ctx = new AudioContext({sampleRate: 48000, latencyHint: 'interactive'})
      // 20 ms stereo packets (960 frames). Emits exact AudioWorklet sample frame counts.
      const program = `class Tap extends AudioWorkletProcessor {
        constructor(){super();this.buf=new Int16Array(1920);this.i=0;this.peak=0}
        process(inputs){
          let l=inputs[0]?.[0], r=inputs[0]?.[1] || l
          if(!l)return true
          for(let i=0;i<l.length;i++){
            const lv=l[i], rv=r[i]
            this.buf[this.i++]=Math.max(-1,Math.min(1,lv))*32767
            this.buf[this.i++]=Math.max(-1,Math.min(1,rv))*32767
            const p=Math.max(Math.abs(lv),Math.abs(rv))
            if(p>this.peak)this.peak=p
            if(this.i===1920){
              const endFrame=currentFrame+i+1
              if(this.peak>0.00003){
                const out=this.buf
                this.buf=new Int16Array(1920)
                this.port.postMessage({buf:out,endFrame,samples:960,silent:false},[out.buffer])
              }else{
                this.port.postMessage({endFrame,samples:960,silent:true})
              }
              this.i=0;this.peak=0
            }
          }
          return true
        }
      }; registerProcessor('tap',Tap)`
      let tap
      try {
        const src = URL.createObjectURL(new Blob([program], {type: 'text/javascript'}))
        try { await ctx.audioWorklet.addModule(src) } finally { URL.revokeObjectURL(src) }
        tap = new AudioWorkletNode(ctx, 'tap', {channelCount: 2, channelCountMode: 'explicit'})
        tap.port.onmessage = e => {
          const d = e.data
          handleChunk(d.buf, d.endFrame, d.samples, d.silent)
        }
      } catch {
        // Media in an insecure context or with a restrictive worklet policy.
        tap = ctx.createScriptProcessor(1024, 2, 2)
        let buf = new Int16Array(1920), pos = 0, peak = 0, totalFrames = 0
        tap.onaudioprocess = e => {
          const l = e.inputBuffer.getChannelData(0), r = e.inputBuffer.getChannelData(1)
          for (let i = 0; i < l.length; i++) {
            const lv = l[i], rv = r[i]
            buf[pos++] = Math.max(-1, Math.min(1, lv)) * 32767
            buf[pos++] = Math.max(-1, Math.min(1, rv)) * 32767
            const p = Math.max(Math.abs(lv), Math.abs(rv))
            if (p > peak) peak = p
            totalFrames++
            if (pos === 1920) {
              if (peak > 0.00003) {
                const out = buf
                buf = new Int16Array(1920)
                handleChunk(out, totalFrames, 960, false)
              } else {
                handleChunk(null, totalFrames, 960, true)
              }
              pos = 0; peak = 0
            }
          }
        }
      }
      ctx.tap = tap
      tap.connect(ctx.destination)
      return ctx
    })().catch(err => { ready = null; throw err })
    return ready
  }
  async function sound(el, stream) {
    const tracks = stream.getAudioTracks()
    if (!tracks.length) return false
    const ctx = await setup()
    const src = ctx.createMediaStreamSource(new MediaStream(tracks))
    // captureStream supplies audio before the player's mute and volume controls.
    const gain = ctx.createGain()
    const sync = () => {
      const audible = !el.muted && !el.paused && !el.ended && el.volume > 0 && tracks[0].readyState === 'live'
      gain.gain.value = audible ? el.volume : 0
      if (audible) activeElements.add(el)
      else activeElements.delete(el)
    }
    const events = ['volumechange', 'playing', 'pause', 'ended', 'emptied']
    for (const event of events) el.addEventListener(event, sync)
    sync()
    src.connect(gain).connect(ctx.tap)
    tracks[0].addEventListener('ended', () => {
      activeElements.delete(el)
      for (const event of events) el.removeEventListener(event, sync)
      src.disconnect()
      gain.disconnect()
    }, {once: true})
    await ctx.resume()
    return true
  }
  const connected = new WeakMap(), waiting = new WeakSet()
  async function listen(el) {
    if (!(el instanceof HTMLMediaElement) || !el.captureStream || el.paused) return
    try {
      let s = connected.get(el)
      if (s && (s.getAudioTracks().some(t => t.readyState === 'live') || waiting.has(s) && s.active)) return
      s = el.captureStream()
      // Never stop video tracks. A video using srcObject can share the
      // original track with its captured stream, which would freeze playback.
      connected.set(el, s)
      if (!s.getAudioTracks().length) {
        waiting.add(s)
        s.addEventListener('addtrack', e => { if (e.track.kind === 'audio') { waiting.delete(s); sound(el, s).catch(() => {}) } })
      } else await sound(el, s)
    } catch {}
  }
  addEventListener('playing', e => listen(e.target), true)
  document.querySelectorAll('video,audio').forEach(listen)
}
