// Each packet carries a kind, a tab ID, a frame sequence, host milliseconds and payload.
// Decode complete still images. No texture sharing or inter-frame dependencies.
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
    this.drawn=this.order=0
  }
  unlock(){
    if(this.muted||!window.AudioContext)return
    try{
      if(!this.audio){
        this.audio=new AudioContext({latencyHint:'interactive'})
        this.gain=this.audio.createGain()
        this.gain.connect(this.audio.destination)
      }
      if(this.audio.state!=='running')this.audio.resume().catch(()=>{})
    }catch{}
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
    this.sync=null
    this.clock=0
  }
  clear(){
    this.silence()
    this.generation++
    for(const [timer,img] of this.frames){clearTimeout(timer);img.close?.()}
    this.frames.clear()
    this.pending?.done()
    this.pending=null
    this.video=false
    this.ctx.clearRect(0,0,this.canvas.width,this.canvas.height)
  }
  async decode(blob){
    if(window.createImageBitmap){
      try{return await createImageBitmap(blob)}catch{}
    }
    const img=new Image()
    img.src=URL.createObjectURL(blob)
    try{await img.decode();return img}finally{URL.revokeObjectURL(img.src)}
  }
  async paint(){
    this.drawing=true
    while(this.pending){
      const {buffer,kind,done,stamp}=this.pending, generation=this.generation
      this.pending=null
      let img
      try{
        // Only copy the JPEG or PNG once it reaches the decoder.
        const blob=new Blob([new Uint8Array(buffer,13)],{type:kind===80?'image/png':'image/jpeg'})
        img=await this.decode(blob)
        if(this.generation!==generation)continue
        this.present(img,stamp)
        img=null
      }catch{
        if(generation===this.generation)this.onerror?.()
      }finally{img?.close?.();done()}
    }
    this.drawing=false
  }
  present(img,stamp){
    // During playback, use the audio output clock. Ordinary scrolling stays immediate.
    const id=++this.order,c=this.audio
    const delta=this.sync?(stamp-this.sync.stamp)|0:Infinity
    let timer
    const draw=()=>{
      this.frames.delete(timer)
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
    if(Math.abs(delta)>140||c?.state!=='running')return draw()
    const delay=delta+1000*(this.sync.time-c.currentTime+(c.outputLatency||0))
    if(delay<3)return draw()
    if(this.frames.size>=7){
      const [old,frame]=this.frames.entries().next().value
      clearTimeout(old);frame.close?.();this.frames.delete(old)
    }
    timer=setTimeout(draw,Math.min(115,delay))
    this.frames.set(timer,img)
  }
  packet(buffer,activeId){
    if(buffer.byteLength<=13)return
    const header=new DataView(buffer)
    const stamp=header.getUint32(9)
    const kind=header.getUint8(0),tab=header.getUint32(1),serial=header.getUint32(5)
    if(kind===74||kind===80){
      const done=()=>this.send({type:'ack',tab,serial})
      if(tab!==activeId){done();return}
      this.pending?.done()
      this.pending={buffer,kind,done,stamp}
      if(!this.drawing)this.paint()
    }else if(kind===65&&tab===activeId){
      if(this.muted||this.audio?.state!=='running'||document.hidden)return
      const c=this.audio,now=c.currentTime
      if(this.clock-now>.14)this.silence()
      if(this.clock<now+.003)this.clock=now+.032
      const pcm=new DataView(buffer,13)
      const n=pcm.byteLength/4
      if(!Number.isInteger(n))return
      const audio=c.createBuffer(2,n,48000)
      const l=audio.getChannelData(0),r=audio.getChannelData(1)
      for(let i=0;i<n;i++){
        l[i]=pcm.getInt16(i*4,true)/32768
        r[i]=pcm.getInt16(i*4+2,true)/32768
      }
      const src=c.createBufferSource()
      src.buffer=audio
      src.connect(this.gain)
      this.sources.add(src)
      src.onended=()=>this.sources.delete(src)
      src.start(this.clock)
      this.clock+=audio.duration
      this.sync={stamp,time:this.clock}
    }
  }
}
