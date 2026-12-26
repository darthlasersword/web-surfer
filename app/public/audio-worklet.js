// Continuous resampling ring-buffer AudioWorklet for jitter-tolerant A/V sync.
// Handles 48 kHz -> device sampleRate conversion, micro-time-scaling for VPN jitter/clock skew,
// click-free underrun fades, crossfaded burst trims, and exact host-timestamp playhead reporting.
const SRC_RATE = 48000
const CAP = 240000 // 5.0 s stereo ring buffer at 48 kHz for deep VPN buffering
const FADE_SAMPLES = 240 // 5 ms fade-in / fade-out
const XFADE_SAMPLES = 480 // 10 ms crossfade on extreme burst trims
const MOD32 = 4294967296

function signedDelta(a, b) {
  let d = (a - b) % MOD32
  if (d > 2147483647) d -= MOD32
  else if (d < -2147483648) d += MOD32
  return d
}

function cubic(y0, y1, y2, y3, mu) {
  const a0 = -0.5 * y0 + 1.5 * y1 - 1.5 * y2 + 0.5 * y3
  const a1 = y0 - 2.5 * y1 + 2.0 * y2 - 0.5 * y3
  const a2 = -0.5 * y0 + 0.5 * y2
  return ((a0 * mu + a1) * mu + a2) * mu + y1
}

class SurferAudio extends AudioWorkletProcessor {
  constructor() {
    super()
    this.bufL = new Float32Array(CAP)
    this.bufR = new Float32Array(CAP)
    this.xfadeL = new Float32Array(XFADE_SAMPLES)
    this.xfadeR = new Float32Array(XFADE_SAMPLES)
    this.reset()
    this.port.onmessage = e => this.onMessage(e.data)
  }

  reset() {
    this.readPos = 0
    this.writePos = 0
    this.anchors = []
    this.expectedStamp = 0
    this.hasExpected = false
    this.state = 'idle' // 'idle' | 'buffering' | 'playing'
    this.targetMs = 45
    this.rate = 1.0
    this.fadePos = 0
    this.fadingIn = false
    this.xfadeLen = 0
    this.xfadePos = 0
    this.reportTick = 0
    this.sinceAnchor = 0
    this.lastL = 0
    this.lastR = 0
  }

  onMessage(m) {
    if (!m) return
    if (m.type === 'reset') {
      this.reset()
      return
    }
    if (m.type === 'target') {
      if (Number.isFinite(m.targetMs)) this.targetMs = Math.max(36, Math.min(1200, m.targetMs))
      return
    }
    if (m.type !== 'chunk') return
    if (Number.isFinite(m.targetMs)) this.targetMs = Math.max(36, Math.min(1200, m.targetMs))

    const {stamp, samples, left, right, silent} = m
    if (!samples || samples <= 0) return

    if (!this.hasExpected || !this.anchors.length) {
      this.readPos = 0
      this.writePos = 0
      this.anchors = [{idx: 0, stamp}]
      this.state = 'buffering'
      this.rate = 1.0
      this.xfadeLen = 0
    } else {
      const gapMs = signedDelta(stamp, this.expectedStamp)
      const maxGap = this.targetMs >= 160 ? 650 : 300
      if (gapMs > maxGap || gapMs < -140) {
        // Large discontinuity (seek, resume after pause, or extreme VPN outage).
        this.readPos = 0
        this.writePos = 0
        this.anchors = [{idx: 0, stamp}]
        this.state = 'buffering'
        this.rate = 1.0
        this.xfadeLen = 0
      } else if (gapMs > 4) {
        // Small dropped-packet gap: pad exact digital silence so A/V timeline never shifts early.
        const pad = Math.min(Math.round(gapMs * (SRC_RATE / 1000)), CAP >> 2)
        if (pad > 0) {
          this.fadeTail(160)
          this.writeZeros(pad)
        }
        this.anchors.push({idx: this.writePos, stamp})
      } else if (Math.abs(gapMs) > 2 || ++this.sinceAnchor >= 50) {
        // The host's sound card and its clock drift apart over hours. Line them up every second.
        this.anchors.push({idx: this.writePos, stamp})
        this.sinceAnchor = 0
      }
    }

    // Ensure ring capacity before writing.
    const maxAvail = CAP - 2048
    if (this.writePos - this.readPos + samples > maxAvail) {
      const keep = Math.min(maxAvail - samples, Math.round(this.targetMs * (SRC_RATE / 1000)))
      this.trimTo(Math.max(0, keep))
    }

    if (silent || !left) {
      this.writeZeros(samples)
    } else {
      this.writeAudio(left, right || left, samples)
    }
    this.expectedStamp = (stamp + samples * (1000 / SRC_RATE)) % MOD32
    this.hasExpected = true
    const wasIdle = this.state === 'idle'
    if (this.state === 'idle') this.state = 'buffering'
    if (wasIdle) this.emitClock(true)

    // Safety valve: scale burst headroom cleanly with targetMs (up to ~1.8 s on high-jitter VPNs).
    const bufferedMs = (this.writePos - this.readPos) * (1000 / SRC_RATE)
    const hardLimit = Math.max(this.targetMs + 560, 680)
    if (this.state === 'playing' && bufferedMs > hardLimit) {
      this.trimTo(Math.round(this.targetMs * (SRC_RATE / 1000)))
    }
    if (this.anchors.length > 96) this.anchors.splice(0, this.anchors.length - 64)
  }

  fadeTail(count) {
    const avail = Math.min(count, this.writePos - Math.floor(this.readPos))
    if (avail <= 1) return
    const start = this.writePos - avail
    for (let i = 0; i < avail; i++) {
      const g = 0.5 + 0.5 * Math.cos((Math.PI * (i + 1)) / avail)
      const p = (start + i) % CAP
      this.bufL[p] *= g
      this.bufR[p] *= g
    }
  }

  writeZeros(count) {
    let w = this.writePos
    for (let i = 0; i < count; i++) {
      const p = (w + i) % CAP
      this.bufL[p] = 0
      this.bufR[p] = 0
    }
    this.writePos = w + count
  }

  writeAudio(left, right, count) {
    let w = this.writePos
    for (let i = 0; i < count; i++) {
      const p = (w + i) % CAP
      this.bufL[p] = left[i]
      this.bufR[p] = right[i]
    }
    this.writePos = w + count
  }

  trimTo(keepSamples) {
    const newRead = Math.max(this.readPos, this.writePos - keepSamples)
    if (newRead <= this.readPos) return
    if (this.state === 'playing') {
      const oldAvail = Math.floor(this.writePos - this.readPos)
      const len = Math.min(XFADE_SAMPLES, oldAvail)
      if (len > 16) {
        const step = (SRC_RATE / sampleRate) * this.rate
        let pos = this.readPos
        for (let i = 0; i < len; i++) {
          const idx = Math.floor(pos)
          const p = idx % CAP
          this.xfadeL[i] = this.bufL[p]
          this.xfadeR[i] = this.bufR[p]
          pos += step
        }
        this.xfadeLen = len
        this.xfadePos = 0
      }
    }
    this.readPos = newRead
    this.pruneAnchors()
  }

  pruneAnchors() {
    while (this.anchors.length > 1 && this.anchors[1].idx <= this.readPos) {
      this.anchors.shift()
    }
  }

  playheadStamp() {
    if (!this.anchors.length) return null
    this.pruneAnchors()
    const a = this.anchors[0]
    return (a.stamp + (this.readPos - a.idx) * (1000 / SRC_RATE)) % MOD32
  }

  emitClock(force = false) {
    if (!force && ++this.reportTick < 5) return
    this.reportTick = 0
    const stamp = this.playheadStamp()
    if (stamp === null) return
    const bufferedMs = Math.max(0, (this.writePos - this.readPos) * (1000 / SRC_RATE))
    this.port.postMessage({
      type: 'clock',
      playheadStamp: stamp,
      bufferedMs,
      rate: this.rate,
      playing: this.state === 'playing',
      audioTime: currentTime
    })
  }

  process(_inputs, outputs) {
    const out = outputs[0]
    if (!out || !out.length) return true
    const outL = out[0], outR = out[1] || outL
    const n = outL.length

    const avail = this.writePos - this.readPos
    const bufferedMs = Math.max(0, avail * (1000 / SRC_RATE))

    if (this.state === 'buffering') {
      const startMs = Math.min(480, Math.max(24, this.targetMs * 0.72))
      if (bufferedMs >= startMs) {
        this.state = 'playing'
        this.fadingIn = true
        this.fadePos = 0
        this.rate = 1.0
        this.emitClock(true)
      } else {
        outL.fill(0)
        if (outR !== outL) outR.fill(0)
        this.emitClock(false)
        return true
      }
    }

    if (this.state !== 'playing') {
      outL.fill(0)
      if (outR !== outL) outR.fill(0)
      return true
    }

    // Proportional rate control with deadband to absorb VPN bursts & crystal clock skew smoothly.
    const err = bufferedMs - this.targetMs
    let desiredRate = 1.0
    // Speed is pitch, so stay below what an ear notices unless far off.
    const far = Math.abs(err) - 20
    if (far > 0) desiredRate = 1.0 + Math.sign(err) * Math.min(far > 250 ? 0.03 : 0.012, far * 0.0001)
    this.rate += (desiredRate - this.rate) * 0.06

    const step = (SRC_RATE / sampleRate) * this.rate
    const needed = Math.ceil(n * step) + 4

    if (avail < needed) {
      // Smoothly fade out to zero on underrun (zero clicks) and notify main thread.
      const playable = Math.max(0, Math.min(n, Math.floor((avail - 2) / step)))
      let rp = this.readPos
      for (let i = 0; i < n; i++) {
        if (i < playable) {
          const idx = Math.floor(rp)
          const mu = rp - idx
          const p1 = idx % CAP
          const p2 = (idx + 1) % CAP
          const sL = this.bufL[p1] + (this.bufL[p2] - this.bufL[p1]) * mu
          const sR = this.bufR[p1] + (this.bufR[p2] - this.bufR[p1]) * mu
          const g = 0.5 + 0.5 * Math.cos((Math.PI * (i + 1)) / Math.max(1, playable))
          outL[i] = sL * g
          if (outR !== outL) outR[i] = sR * g
          rp += step
        } else {
          outL[i] = 0
          if (outR !== outL) outR[i] = 0
        }
      }
      this.readPos = rp
      this.lastL = 0
      this.lastR = 0
      this.state = 'buffering'
      this.rate = 1.0
      this.port.postMessage({type: 'underrun'})
      this.emitClock(true)
      return true
    }

    let rp = this.readPos
    const bufL = this.bufL, bufR = this.bufR
    const minIdx = Math.floor(this.readPos)
    const maxIdx = this.writePos - 1

    for (let i = 0; i < n; i++) {
      const idx = Math.floor(rp)
      const mu = rp - idx
      const i0 = idx > minIdx ? (idx - 1) % CAP : idx % CAP
      const i1 = idx % CAP
      const i2 = (idx + 1 <= maxIdx ? idx + 1 : maxIdx) % CAP
      const i3 = (idx + 2 <= maxIdx ? idx + 2 : maxIdx) % CAP

      let sL = cubic(bufL[i0], bufL[i1], bufL[i2], bufL[i3], mu)
      let sR = cubic(bufR[i0], bufR[i1], bufR[i2], bufR[i3], mu)

      if (this.xfadePos < this.xfadeLen) {
        const t = this.xfadePos / this.xfadeLen
        const gNew = 0.5 - 0.5 * Math.cos(Math.PI * t)
        const gOld = 1 - gNew
        sL = sL * gNew + this.xfadeL[this.xfadePos] * gOld
        sR = sR * gNew + this.xfadeR[this.xfadePos] * gOld
        this.xfadePos++
        if (this.xfadePos >= this.xfadeLen) this.xfadeLen = 0
      }

      if (this.fadingIn) {
        const g = 0.5 - 0.5 * Math.cos((Math.PI * this.fadePos) / FADE_SAMPLES)
        sL *= g
        sR *= g
        if (++this.fadePos >= FADE_SAMPLES) this.fadingIn = false
      }

      outL[i] = sL
      if (outR !== outL) outR[i] = sR
      rp += step
    }

    this.readPos = rp
    this.lastL = outL[n - 1]
    this.lastR = outR[n - 1]
    this.emitClock(false)
    return true
  }
}

registerProcessor('surfer-audio', SurferAudio)
