import {BrowserSession} from '../browser.mjs'
import {strict as assert} from 'node:assert'
import {setTimeout as sleep} from 'node:timers/promises'
const seen=[], stats={frames:0,audio:0,peak:0}
const sink={
  bufferedAmount:0,readyState:1,close(){},
  send(data) {
    if(typeof data==='string'){
      const m=JSON.parse(data)
      seen.push(m);return
    }
    if(data[0]===65){
      stats.audio++
      for(let i=13;i+1<data.length;i+=2)stats.peak=Math.max(stats.peak,Math.abs(data.readInt16LE(i)))
    }else if(data.length>50){
      stats.frames++
      session.receive({type:'ack',tab:data.readUInt32BE(1),serial:data.readUInt32BE(5)})
    }
  }
}
async function waitFor(test,ms=5000) {
  for(let i=0;i<ms;i+=50){if(await test())return;await sleep(50)}
  throw Error('Timed out: '+test)
}
const session=new BrowserSession(sink)
try{
  const block=process.argv.includes('--block')
  await session.start({w:1120,h:680,block,hd:false})
  if(block)console.log(session.block?'Built-in ad blocking is on.':'WARNING: ad blocking is off.')
  console.log('Browser engine started in headless mode. Chromium version',session.browser.version())
  const send=msg=>session.receive({tab:1,...msg})
  await send({type:'select'})
  const tab=session.active
  const p=tab.page
  await session.ctx.route('https://local.test/**',r=>r.fulfill({contentType:'text/html',body:`<!doctype html>
    <title>Interactive test</title><input style="position:absolute;inset:0 auto auto 0;width:400px;height:80px">
    <div style="height:2000px"></div>
    <script>document.querySelector('input').onkeydown=e=>{if(e.key==='Enter')location.hash='changed'}</script>`}))
  await tab.navigate('go','https://local.test/')
  await p.waitForLoadState('load')
  await waitFor(()=>stats.frames>0)
  await send({type:'pointer',action:'down',button:0,x:.05,y:.05,buttons:1})
  await send({type:'pointer',action:'up',button:0,x:.05,y:.05,buttons:0})
  for(const k of 'hello'){
    await send({type:'key',key:k,down:true})
    await send({type:'key',key:k,down:false})
  }
  await tab.inputQueue
  assert.equal(await p.locator('input').inputValue(),'hello')
  await tab.key({type:'key',key:'Enter',down:true})
  await tab.key({type:'key',key:'Enter',down:false})
  await waitFor(()=>p.url().endsWith('#changed'))
  await tab.navigate('back')
  await waitFor(()=>p.url()==='https://local.test/')
  await tab.navigate('forward')
  await waitFor(()=>p.url().endsWith('#changed'))
  await send({type:'pointer',action:'wheel',x:.5,y:.5,dx:0,dy:380})
  await waitFor(()=>p.evaluate(()=>window.scrollY>0))
  await send({type:'resize',w:840,h:600})
  await waitFor(()=>p.evaluate(()=>window.innerWidth===840))
  await send({type:'resize',w:1600,h:900})
  await send({type:'quality',value:'fast'})
  await waitFor(()=>p.evaluate(()=>window.innerWidth===1280))
  await send({type:'quality',value:'auto'})
  await send({type:'resize',w:840,h:600})
  await waitFor(()=>p.evaluate(()=>window.innerWidth===840))
  await send({type:'select',tab:2})
  assert.equal(session.active.id,2)
  assert.equal(tab.display.running,false)
  assert.equal(session.active.page.url(),'about:blank')
  await send({type:'select'})
  assert.equal(await p.locator('input').inputValue(),'hello')
  assert(p.url().endsWith('#changed'))
  assert(await p.evaluate(()=>window.scrollY>0))
  await send({type:'close',tab:2})
  assert.equal(session.tabs.size,1)
  await p.evaluate(()=>{
    const link=document.createElement('a')
    link.href='https://local.test/#second'
    link.target='_blank'
    link.id='second'
    link.textContent='Second'
    link.style='position:fixed;top:140px;left:40px'
    document.body.append(link)
  })
  await p.locator('#second').click({modifiers:['Control']})
  await waitFor(()=>seen.some(m=>m.type==='link'&&m.url==='https://local.test/#second'))
  await p.locator('#second').click()
  await waitFor(()=>seen.some(m=>m.type==='created'))
  const opened=seen.find(m=>m.type==='created').tab
  await send({type:'select',tab:opened})
  assert.equal(session.active.id,opened)
  await send({type:'close',tab:opened})
  await send({type:'select'})
  console.log('Tabs, form state, scrolling, Ctrl+click and popups passed.')
  await send({type:'visibility',hidden:true})
  assert(!tab.display.running)
  const still=stats.frames
  await send({type:'quality',value:'safe'})
  await sleep(180)
  assert.equal(stats.frames,still)
  await send({type:'visibility',hidden:false})
  await waitFor(()=>stats.frames>still)
  await send({type:'quality',value:'auto'})
  console.log('Hidden viewer pause and resume passed.')
  const before=stats.frames
  await p.evaluate(async()=>{
    scrollTo(0,0)
    const ctx=new AudioContext(), dst=ctx.createMediaStreamDestination()
    const osc=ctx.createOscillator()
    osc.connect(dst);osc.start()
    const canvas=document.createElement('canvas')
    canvas.width=480;canvas.height=270
    const draw=canvas.getContext('2d')
    let t=0
    setInterval(()=>{draw.fillStyle='hsl('+(t++*4)+' 75% 50%)';draw.fillRect(0,0,480,270)},32)
    const stream=canvas.captureStream(30)
    stream.addTrack(dst.stream.getAudioTracks()[0])
    // Also record ordinary encoded media to check playback from a media file.
    const parts=[]
    const rec=new MediaRecorder(stream,{mimeType:'video/webm;codecs=vp8,opus'})
    rec.ondataavailable=e=>parts.push(e.data)
    window.recording=new Promise(resolve=>rec.onstop=()=>resolve(new Blob(parts,{type:'video/webm'})))
    rec.start()
    setTimeout(()=>rec.stop(),1100)
    const v=document.createElement('video')
    v.srcObject=stream;document.body.prepend(v)
    await v.play()
  })
  await sleep(1500)
  await waitFor(()=>stats.peak>500) // Sound joins a new tab a moment later on a busy PC.
  console.log('Media test',stats,'Video frames',stats.frames-before)
  assert(stats.frames>before+4)
  assert(stats.peak>500)
  async function checkMute(){
    const video=p.locator('video').first()
    for(const setting of [{muted:true},{muted:false,volume:0}]){
      await video.evaluate((v,props)=>Object.assign(v,props),setting)
      await sleep(500) // Allow already sent packets to drain.
      const {audio,frames}=stats
      await sleep(300)
      assert.equal(stats.audio,audio,'Silent video sent audio')
      assert(stats.frames>frames,'Video should keep playing')
    }
    await video.evaluate(v=>v.volume=1)
    const count=stats.audio
    await waitFor(()=>stats.audio>count+3)
  }
  await checkMute()
  const recordedFrames=stats.frames,recordedAudio=stats.audio
  await p.evaluate(async()=>{
    const clip=await window.recording
    const v=document.querySelector('video')
    v.pause()
    v.srcObject=null
    v.src=URL.createObjectURL(clip)
    v.loop=true
    await v.play()
  })
  await waitFor(()=>p.evaluate(()=>document.querySelector('video').currentTime>0.4))
  await waitFor(()=>stats.frames>recordedFrames+6&&stats.audio>recordedAudio+8)
  await checkMute()
  console.log('Recorded WebM video and Opus audio playback passed.')
  await send({type:'direct',value:true})
  const paused=[stats.frames,stats.audio]
  await sleep(200)
  assert.deepEqual([stats.frames,stats.audio],paused)
  await send({type:'direct',value:false})
  await waitFor(()=>stats.frames>paused[0])
  assert(await p.evaluate(()=>document.querySelector('video').paused))
  await p.evaluate(()=>document.querySelector('video').play())
  await waitFor(()=>stats.frames>paused[0]+2)
  console.log('Pausing and resuming the page stream for the on-device player passed.')
  console.log('Input, history, scrolling, quality, video and audio passed.')
  if(process.argv.includes('--online')){
    await tab.navigate('go','https://www.google.com/')
    const input=p.locator('textarea[name=q],input[name=q]').first()
    await input.waitFor({timeout:18000})
    const b=await input.boundingBox()
    const pt={type:'pointer',button:0,x:(b.x+30)/840,y:(b.y+b.height/2)/600}
    await send({...pt,action:'down',buttons:1})
    await send({...pt,action:'up',buttons:0})
    await send({type:'text',text:'Web Surfer'})
    await tab.inputQueue
    console.log('Google',await p.title(),await input.inputValue())
    assert.equal(await input.inputValue(),'Web Surfer')
    await tab.navigate('go','https://www.youtube.com/')
    await p.locator('input[name=search_query],input[aria-label*=Search],ytd-consent-bump-v2-lightbox,form[action*=consent]').first().waitFor({timeout:25000})
    console.log('YouTube home',await p.title())
    let failedMedia=0
    p.on('requestfailed',r=>{if(/googlevideo|videoplayback/.test(r.url()))failedMedia++})
    await tab.navigate('go','https://www.youtube.com/watch?v=jNQXAC9IVRw')
    await p.waitForSelector('video',{timeout:20000})
    await p.locator('video').first().evaluate(v=>{v.play().catch(()=>{})})
    await p.waitForFunction(()=>document.querySelector('video')?.currentTime>0.5,undefined,{timeout:30000}).catch(()=>{})
    const playback=await p.locator('video').first().evaluate(v=>({time:v.currentTime,paused:v.paused,error:v.error?.message}))
    console.log('YouTube',await p.title(),playback,'Failed media requests',failedMedia)
    assert(playback.time>0,'YouTube playback did not advance on this network. Check the page for messages in Web Surfer.')
  }
  await tab.navigate('home')
  assert.equal(tab.lastURL,'')
  console.log('Browser smoke test passed.')
}finally{await session.close()}
