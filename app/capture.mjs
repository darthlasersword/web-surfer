// Everything one tab plays, taken from Chromium's own tab capture. That includes
// script-generated sound, media from other sites, embedded frames, and optional
// 60 fps WebCodecs H.264/VP9 zero-copy video frames from the same capture session.
// Runs in a private helper page. Remote content can't reach it.
export function captureSound(binding, codec = 'pcm', videoCodec = '') {
  let inFlight = 0
  const deliver = globalThis[binding]
  const useQoa = codec === 'qoa'
  const wantVideo = videoCodec === 'h264'
  let on = false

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

  function toBase64(bytes) {
    if (bytes.toBase64) return bytes.toBase64()
    let out = ''
    for (let i = 0; i < bytes.length; i += 8192)
      out += String.fromCharCode(...bytes.subarray(i, i + 8192))
    return btoa(out)
  }
  function postRaw(msg) {
    inFlight++
    Promise.resolve(deliver(msg)).catch(() => {}).finally(() => inFlight--)
  }
  function postBytes(kind, wallMs, bytes) {
    postRaw(kind + wallMs.toFixed(1) + ':' + toBase64(bytes))
  }
  function postVideo(msg) {
    Promise.resolve(deliver(msg)).catch(() => {})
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

  // Keep the clock running through short pauses, so picture and sound stay matched.
  const QUIET = 48000 * 4
  let silentStartWall = 0, silentSamples = 0, lastAudibleFrame = -1
  function flushSilence() {
    if (silentSamples > 0 && inFlight < 64) {
      postRaw('Z' + silentStartWall.toFixed(1) + ':' + silentSamples)
    }
    silentSamples = 0
  }
  function handleChunk(buf, endFrame, samples, silent) {
    if (!on) { silentSamples = 0; lastAudibleFrame = -1; return }
    const startWall = startWallAt(endFrame, samples)
    if (silent) {
      if (lastAudibleFrame < 0 || endFrame - lastAudibleFrame > QUIET) { silentSamples = 0; return }
      if (silentSamples === 0) silentStartWall = startWall
      silentSamples += samples
      if (silentSamples >= 3840) flushSilence()
      return
    }
    if (silentSamples > 0) flushSilence()
    if (inFlight >= 96) return
    const resetQoa = lastAudibleFrame < 0 || endFrame - lastAudibleFrame > 9600
    lastAudibleFrame = endFrame
    if (encodeQoa && samples % 20 === 0) {
      postBytes('Q', startWall, encodeQoa(buf, resetQoa))
    } else {
      postBytes('A', startWall, new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength))
    }
  }

  // 60 fps WebCodecs H.264/VP9 video tap on the captured tab video track.
  let vtrack = null
  let videoOn = false, videoLoopId = 0, videoReader = null, videoEnc = null
  let videoAnchor = null, needKey = true, hostPaused = false
  let vCfg = {maxW: 1920, maxH: 1080, fps: 60, bitrate: 10_000_000, quality: 0.92}
  let chosenCodec = null, curW = 0, curH = 0, curBitrate = 0, curFps = 0, sinceKey = 0
  let scaleCanvas = null, scaleCtx = null, stillTimer = 0, pumpTimer = 0
  // The newest picture that hasn't been encoded, and the newest one that has.
  let held = null, shown = null, pumping = false, lastEncodeMs = -Infinity
  const stampMap = new Map()
  let packBuf = new Uint8Array(65536)

  function videoWallAt(timestampUs) {
    const mediaMs = timestampUs / 1000
    const nowWall = performance.timeOrigin + performance.now()
    const obs = nowWall - mediaMs
    if (videoAnchor === null || obs < videoAnchor || obs - videoAnchor > 250) {
      videoAnchor = obs
    } else {
      videoAnchor += Math.min(obs - videoAnchor, 0.04)
    }
    return videoAnchor + mediaMs
  }

  async function pickVideoCodec(w, h, bitrate, fps) {
    // Constrained Baseline has no reordered pictures, so no decoder ever holds one back.
    const candidates = [
      {id: 1, codec: 'avc1.420034', avc: {format: 'annexb'}},
      {id: 0, codec: 'avc1.640034', avc: {format: 'annexb'}},
      {id: 2, codec: 'vp09.00.41.08'}
    ]
    for (const c of candidates) {
      try {
        const sup = await VideoEncoder.isConfigSupported(encoderConfig(c, w, h, bitrate, fps))
        if (sup?.supported) return c
      } catch {}
    }
    return null
  }
  function encoderConfig(c, width, height, bitrate, framerate) {
    return {codec: c.codec, width, height, bitrate, framerate, latencyMode: 'realtime', bitrateMode: 'constant', ...(c.avc ? {avc: c.avc} : {})}
  }

  function dropFrames() {
    held?.vf.close(); held = null
    shown?.close(); shown = null
  }
  function stopVideoEncoder() {
    clearTimeout(stillTimer); clearTimeout(pumpTimer)
    stillTimer = pumpTimer = 0
    if (videoReader) { try { videoReader.cancel().catch(() => {}) } catch {} videoReader = null }
    if (videoEnc) { try { if (videoEnc.state !== 'closed') videoEnc.close() } catch {} videoEnc = null }
    dropFrames()
    curW = curH = curBitrate = 0
    stampMap.clear()
  }

  async function runVideoLoop(loopId) {
    if (!vtrack || typeof VideoEncoder !== 'function' || typeof MediaStreamTrackProcessor !== 'function') {
      postVideo('F')
      return
    }
    let reader
    try {
      reader = new MediaStreamTrackProcessor({track: vtrack, maxBufferSize: 1}).readable.getReader()
      videoReader = reader
    } catch {
      postVideo('F')
      return
    }
    while (videoOn && loopId === videoLoopId) {
      let step
      try { step = await reader.read() } catch { break }
      if (!step || step.done || !step.value) break
      const vf = step.value
      if (!videoOn || loopId !== videoLoopId) { vf.close(); break }
      // Only the newest picture is worth sending. One that has to wait stays here, so the
      // last picture of a movement always gets through.
      held?.vf.close()
      held = {vf, wallMs: videoWallAt(vf.timestamp)}
      pump(loopId)
    }
    if (loopId === videoLoopId) stopVideoEncoder()
  }

  async function pump(loopId = videoLoopId) {
    if (pumping || !held || !videoOn || loopId !== videoLoopId) return
    // More than one picture inside the encoder is a queue, and a queue is lag.
    if (hostPaused || videoEnc && videoEnc.encodeQueueSize >= 2) return
    const minGap = vCfg.fps < 60 ? 1000 / Math.max(10, vCfg.fps) - 2.2 : 0
    const wait = minGap - (held.wallMs - lastEncodeMs)
    if (minGap && wait > 0 && wait <= minGap) {
      clearTimeout(pumpTimer)
      pumpTimer = setTimeout(() => { lastEncodeMs = -Infinity; pump() }, wait)
      return
    }
    pumping = true
    try { await encodeHeld(loopId) } finally { pumping = false }
  }

  async function encodeHeld(loopId) {
    const srcW = held.vf.displayWidth || held.vf.codedWidth || 1280
    const srcH = held.vf.displayHeight || held.vf.codedHeight || 720
    const ratio = Math.min(1, vCfg.maxW / Math.max(1, srcW), vCfg.maxH / Math.max(1, srcH))
    const encW = Math.max(64, Math.round((srcW * ratio) / 2) * 2)
    const encH = Math.max(64, Math.round((srcH * ratio) / 2) * 2)
    if (!chosenCodec) {
      chosenCodec = await pickVideoCodec(encW, encH, vCfg.bitrate, vCfg.fps)
      if (!videoOn || loopId !== videoLoopId || !held) return
      if (!chosenCodec) return failVideo()
    }
    if (!videoEnc || videoEnc.state !== 'configured' || encW !== curW || encH !== curH) {
      if (videoEnc && videoEnc.state !== 'closed') { try { videoEnc.close() } catch {} }
      const spec = chosenCodec
      const enc = videoEnc = new VideoEncoder({
        output(chunk) {
          if (enc !== videoEnc) return
          const wMs = stampMap.get(chunk.timestamp) ?? (performance.timeOrigin + performance.now())
          stampMap.delete(chunk.timestamp)
          if (stampMap.size > 64) stampMap.delete(stampMap.keys().next().value)
          const need = 1 + chunk.byteLength
          if (packBuf.byteLength < need) packBuf = new Uint8Array(Math.max(need, packBuf.byteLength * 2))
          const view = packBuf.subarray(0, need)
          view[0] = (chunk.type === 'key' ? 1 : 0) | (spec.id << 2)
          chunk.copyTo(view.subarray(1))
          postVideo('H' + wMs.toFixed(1) + ':' + toBase64(view))
          pump()
        },
        error() {
          if (enc === videoEnc) failVideo()
        }
      })
      try { enc.configure(encoderConfig(spec, encW, encH, vCfg.bitrate, vCfg.fps)) } catch { return failVideo() }
      curW = encW; curH = encH; curBitrate = vCfg.bitrate; curFps = vCfg.fps
      needKey = true
    } else if (vCfg.bitrate !== curBitrate || vCfg.fps !== curFps) {
      // The same encoder carries on, so a new bitrate costs no full picture.
      try { videoEnc.configure(encoderConfig(chosenCodec, encW, encH, vCfg.bitrate, vCfg.fps)) } catch { return failVideo() }
      curBitrate = vCfg.bitrate; curFps = vCfg.fps
    }
    const {vf, wallMs} = held
    held = null
    let scaled = null
    try {
      if (Math.abs(srcW - encW) > 1 || Math.abs(srcH - encH) > 1) {
        if (!scaleCanvas || scaleCanvas.width !== encW || scaleCanvas.height !== encH) {
          scaleCanvas = new OffscreenCanvas(encW, encH)
          scaleCtx = scaleCanvas.getContext('2d', {alpha: false})
        }
        scaleCtx.drawImage(vf, 0, 0, encW, encH)
        scaled = new VideoFrame(scaleCanvas, {timestamp: vf.timestamp})
      }
      const frame = scaled || vf
      // Full pictures are large. One every six seconds is enough for the replay.
      const isKey = needKey || sinceKey >= vCfg.fps * 6
      stampMap.set(frame.timestamp, wallMs)
      videoEnc.encode(frame, {keyFrame: isKey})
      needKey = false
      sinceKey = isKey ? 1 : sinceKey + 1
      lastEncodeMs = wallMs
    } catch {
      vf.close()
      return failVideo()
    } finally { scaled?.close() }
    shown?.close()
    shown = vf
    clearTimeout(stillTimer)
    stillTimer = setTimeout(() => still(loopId, wallMs), 500)
  }
  function failVideo() {
    chosenCodec = null
    videoOn = false
    videoLoopId++
    stopVideoEncoder()
    if (vtrack) vtrack.enabled = false
    postVideo('F')
  }

  // Once nothing moves, one sharp picture replaces the last frame. It is made from the
  // captured frame: a screenshot would repaint the page, which counts as movement.
  async function still(loopId, wallMs) {
    stillTimer = 0
    if (!videoOn || loopId !== videoLoopId || !shown || held) return
    const frame = shown
    try {
      const canvas = new OffscreenCanvas(frame.displayWidth, frame.displayHeight)
      canvas.getContext('2d', {alpha: false}).drawImage(frame, 0, 0)
      const bytes = new Uint8Array(await (await canvas.convertToBlob({type: 'image/jpeg', quality: vCfg.quality})).arrayBuffer())
      if (videoOn && loopId === videoLoopId && frame === shown && !held) postRaw('S' + wallMs.toFixed(1) + ':' + toBase64(bytes))
    } catch {}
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
  return {
    // Chromium picks the tab by its title. See sound.mjs.
    async start() {
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: wantVideo
          ? {width: {ideal: 3840, max: 3840}, height: {ideal: 3840, max: 3840}, frameRate: {ideal: 60, max: 60}}
          : {width: 64, height: 64, frameRate: 1},
        audio: {echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 2}
      })
      if (wantVideo && typeof VideoEncoder === 'function' && typeof MediaStreamTrackProcessor === 'function') {
        vtrack = stream.getVideoTracks()[0] || null
        if (vtrack) {
          vtrack.enabled = false
          vtrack.addEventListener('ended', () => { stopVideoEncoder(); vtrack = null })
        }
      } else {
        for (const track of stream.getVideoTracks()) track.stop()
      }
      const track = stream.getAudioTracks()[0]
      if (!track) {
        if (vtrack) { vtrack.stop(); vtrack = null }
        throw Error('No tab audio')
      }
      track.addEventListener('ended', () => { stopVideoEncoder(); postRaw('E') })
      const ctx = await setup()
      ctx.createMediaStreamSource(new MediaStream([track])).connect(ctx.tap)
      await ctx[on ? 'resume' : 'suspend']()
    },
    // A tab nobody is listening to costs nothing. Its clock restarts with it.
    async use(value) {
      on = value
      if (value) clockAnchor = null
      if (ready) await (await ready)[value ? 'resume' : 'suspend']()
    },
    // Holds the encoder back, or lets it go on with the newest picture.
    hold(value) {
      hostPaused = value
      if (!value) pump()
    },
    setVideo(cfg) {
      if (!wantVideo || !vtrack) {
        if (cfg?.on) postVideo('F')
        return false
      }
      if (cfg.maxW > 0) vCfg.maxW = cfg.maxW
      if (cfg.maxH > 0) vCfg.maxH = cfg.maxH
      if (cfg.fps > 0) vCfg.fps = cfg.fps
      if (cfg.bitrate > 0) vCfg.bitrate = cfg.bitrate
      if (cfg.quality > 0) vCfg.quality = cfg.quality
      if (cfg.key) needKey = true
      const nextOn = !!cfg.on
      if (nextOn === videoOn) {
        // A page at rest paints nothing new, so ask again for what is already on screen.
        if (cfg.key && !held && shown) {
          held = {vf: new VideoFrame(shown, {timestamp: shown.timestamp + 1}), wallMs: performance.timeOrigin + performance.now()}
        }
        pump()
        return true
      }
      videoOn = nextOn
      hostPaused = false
      videoLoopId++
      if (videoOn) {
        videoAnchor = null
        needKey = true
        vtrack.enabled = true
        runVideoLoop(videoLoopId)
      } else {
        vtrack.enabled = false
        stopVideoEncoder()
      }
      return true
    }
  }
}
