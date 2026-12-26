// Fingers on a phone against the real host: where taps land, scrolling, pinching,
// holding, and typing with a phone's keyboard. Also what the picture does at rest.
import {createHost} from '../server.mjs'
import {bundledBrowser} from '../bundle.mjs'
import {chromium} from 'playwright-core'
import {strict as assert} from 'node:assert'
import http from 'node:http'
import {once} from 'node:events'
import {setTimeout as sleep} from 'node:timers/promises'

const html=`<!doctype html><meta name=viewport content="width=device-width"><title>Touch</title><style>body{margin:0;height:5000px;font:16px/24px Arial;position:relative}body>*{position:absolute}</style>
<input id=field style="left:20px;top:20px;width:200px;height:36px;box-sizing:border-box">
<a id=small href="#small" onclick="event.preventDefault()" style="left:100px;top:300px;font:11px/11px sans-serif">link</a>
<p id=words style="left:20px;top:400px;width:340px;margin:0">Several plain words stand here together</p>
<div id=pad style="left:20px;top:500px;width:340px;height:90px;background:#9bd;touch-action:none"></div>
<script>
log=[];pads=[];most=0
for(const t of ['pointerdown','click','contextmenu'])addEventListener(t,e=>log.push({t,kind:e.pointerType,x:e.clientX,y:e.clientY,id:e.target.id}),true)
addEventListener('touchmove',e=>{most=Math.max(most,e.touches.length)},{capture:true,passive:true})
pad.addEventListener('touchstart',e=>{e.preventDefault();pads.push('start')},{passive:false});pad.addEventListener('touchend',()=>pads.push('end'))
</script>`
const web=http.createServer((q,p)=>{p.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});p.end(html)})
web.listen(0,'127.0.0.1');await once(web,'listening')
const app=createHost();app.server.listen(0,'127.0.0.1');await once(app.server,'listening')
const browser=await chromium.launch({headless:true,executablePath:bundledBrowser(),chromiumSandbox:true,args:['--disable-gpu']})
async function until(test,label,ms=12000){
  for(const end=Date.now()+ms;Date.now()<end;await sleep(40))if(await Promise.resolve().then(test).catch(()=>false))return
  throw Error('Timed out: '+label)
}
const session=()=>[...app.live][0].session,page=()=>session().active.page
let failed
const guard=setTimeout(()=>{console.error('Took too long.');stop().finally(()=>process.exit(1))},90000)
async function stop(){clearTimeout(guard);await browser.close();await app.stop();web.closeAllConnections();web.close()}
try{
  const ctx=await browser.newContext({viewport:{width:390,height:780},hasTouch:true,isMobile:true,deviceScaleFactor:2})
  const v=await ctx.newPage(),errors=[]
  v.on('pageerror',e=>errors.push(e.message))
  await v.goto('http://127.0.0.1:'+app.server.address().port)
  const cdp=await ctx.newCDPSession(v)
  const touch=(type,...points)=>cdp.send('Input.dispatchTouchEvent',{type,touchPoints:points.map(([x,y],i)=>({x,y,id:i+1}))})
  const tap=async(x,y)=>{await touch('touchStart',[x,y]);await sleep(40);await touch('touchEnd')}
  await v.fill('#address','http://127.0.0.1:'+web.address().port+'/');await v.press('#address','Enter')
  await v.waitForSelector('#screen:not([hidden])');await until(()=>page().evaluate(()=>document.readyState==='complete'),'page')
  await until(()=>session().active.webcodecsStreaming,'video');await sleep(600)
  const box=await v.locator('#screen').boundingBox(),run=f=>page().evaluate(f)
  const on=(x,y)=>[box.x+x,box.y+y]
  const clicked=async(x,y)=>{
    await run(()=>{log.length=0});await tap(...on(x,y))
    await until(()=>run(()=>log.some(e=>e.t==='click')),'a click at '+x+','+y)
    return run(()=>log.find(e=>e.t==='click'))
  }
  assert.deepEqual(await run(()=>[navigator.maxTouchPoints,matchMedia('(pointer:coarse)').matches]),[5,true],'pages know this is a touch screen')

  for(const [x,y] of [[4,150],[195,240],[386,360],[37,611]]){
    const e=await clicked(x,y)
    assert.ok(Math.abs(e.x-x)<=1&&Math.abs(e.y-y)<=1,`tapped ${x},${y} and hit ${e.x},${e.y}`)
    assert.equal(e.kind,'touch');await sleep(350)
  }
  assert.equal((await clicked(112,320)).id,'small','a thumb just beside a small link still hits it')
  console.log('Taps land where they should.')

  await sleep(350)
  const swipe=async(from,to,ms,still=0)=>{
    await touch('touchStart',on(195,from));const start=performance.now()
    for(let k=0;k<1;){await sleep(8);k=Math.min(1,(performance.now()-start)/ms);touch('touchMove',on(195,from+(to-from)*k)).catch(()=>{})}
    if(still)await sleep(still)
    await touch('touchEnd')
  }
  await swipe(600,400,300,200);await sleep(150)
  const y=await run(()=>scrollY);assert.ok(Math.abs(y-200)<=12,'follows the finger, moved '+y)
  await clicked(195,300)
  console.log('A tap right after scrolling works.')

  await run(()=>scrollTo(0,0));await sleep(300)
  await touch('touchStart',on(150,350));await touch('touchStart',on(150,350),on(240,350))
  for(let i=1;i<=12;i++){await sleep(16);await touch('touchMove',on(150-6*i,350),on(240+6*i,350))}
  await touch('touchEnd')
  let now='';await until(async()=>{const was=now;await sleep(150);now=await run(()=>[visualViewport.scale,visualViewport.pageLeft,visualViewport.pageTop].join());return was===now},'the zoom to settle')
  const scale=await run(()=>visualViewport.scale)
  assert.equal(await run(()=>most),2,'the page sees both fingers')
  assert.ok(scale>1.8&&scale<3.2,'pinching zooms, scale '+scale)
  const held=await run(()=>[visualViewport.pageLeft+195/visualViewport.scale,visualViewport.pageTop+350/visualViewport.scale])
  assert.ok(Math.abs(held[0]-195)<=10&&Math.abs(held[1]-350)<=10,'zooms in on what is between the fingers, not on '+held)
  const zoomed=await clicked(200,350),want=await run(()=>[visualViewport.offsetLeft+200/visualViewport.scale,visualViewport.offsetTop+350/visualViewport.scale])
  assert.ok(Math.abs(zoomed.x-want[0])<=1.5&&Math.abs(zoomed.y-want[1])<=1.5,'taps are exact while zoomed in')
  await sleep(350);await touch('touchStart',on(60,350));await touch('touchStart',on(60,350),on(330,350))
  for(let i=1;i<=14;i++){await sleep(16);await touch('touchMove',on(60+8*i,350),on(330-8*i,350))}
  await touch('touchEnd');await until(()=>run(()=>visualViewport.scale<1.05),'zooming back out')
  // A second finger that comes, goes and comes back while the first one scrolls.
  await run(()=>scrollTo({top:900,behavior:'instant'}));await sleep(300);await touch('touchStart',on(150,500))
  const slide=async(from,to)=>{for(let i=1;i<=8;i++){await sleep(16);await touch('touchMove',on(150,from+(to-from)*i/8))}}
  await slide(500,450);await touch('touchStart',on(150,450),on(250,450));await sleep(30);const [lx,ly]=on(250,450);await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[{x:lx,y:ly,id:2}]});await sleep(200)
  await slide(450,250);await sleep(150);const before=await run(()=>visualViewport.pageTop)
  await touch('touchStart',on(150,250),on(250,250))
  for(let i=1;i<=8;i++){await sleep(16);await touch('touchMove',on(150-6*i,250),on(250+6*i,250))}
  await touch('touchEnd');await sleep(600)
  const spot=await run(()=>visualViewport.pageTop+250/visualViewport.scale)
  assert.ok(await run(()=>visualViewport.scale)>1.4&&Math.abs(spot-before-250)<25,'zooming starts from where the page is, off by '+(spot-before-250))
  await session().active.cdp.send('Emulation.setPageScaleFactor',{pageScaleFactor:1});await run(()=>scrollTo({top:0,behavior:'instant'}));await sleep(300)
  await run(()=>{most=0;pads.length=0});await touch('touchStart',on(100,540));await touch('touchStart',on(100,540),on(200,540))
  for(let i=1;i<=8;i++){await sleep(16);await touch('touchMove',on(100-6*i,540),on(200+6*i,540))}
  await touch('touchEnd');await sleep(300)
  assert.deepEqual(await run(()=>[most,visualViewport.scale]),[2,1],'a map or game gets both fingers, and the page stays as it is')
  // A site's own bar at the bottom ends above the viewer's.
  const bar=await v.locator('header').boundingBox();assert.ok(box.y+box.height<=bar.y,'the bar covers nothing')
  await run(()=>{pads.length=0})
  console.log('Pinching passed.')

  // Holding: a word on text, a right-click elsewhere, nothing where a page uses the finger.
  await run(()=>{scrollTo(0,0);log.length=0});await sleep(400)
  await touch('touchStart',on(60,412));await until(()=>run(()=>getSelection().toString().trim()==='Several'),'holding selects a word',3000)
  for(let i=1;i<=6;i++){await sleep(30);await touch('touchMove',on(60+20*i,412))}
  await until(()=>run(()=>getSelection().toString().split(' ').length>=2),'moving on selects more',3000);await touch('touchEnd')
  await sleep(500);await v.keyboard.press('Escape');await run(()=>{getSelection().removeAllRanges();log.length=0})
  await sleep(300);await touch('touchStart',on(100,545));await sleep(750);await touch('touchEnd');await sleep(200)
  assert.deepEqual(await run(()=>[pads.join(),log.some(e=>e.t==='contextmenu')]),['start,end',false],'a page that uses the finger keeps it')
  await touch('touchStart',on(195,700));await sleep(700);await touch('touchEnd')
  await until(()=>run(()=>log.some(e=>e.t==='contextmenu')),'holding elsewhere is a right-click')
  await sleep(300);await v.keyboard.press('Escape')
  console.log('Holding passed.')

  // The keyboard opens by itself, and a correction or Backspace changes the right letters.
  await sleep(400);await tap(...on(120,38))
  await until(()=>v.evaluate(()=>document.activeElement.id==='keys'),'the keyboard opens');await until(()=>run(()=>document.activeElement===field),'the field is focused')
  const value=text=>until(()=>run(()=>field.value).then(now=>now===text),'the field to say '+text)
  for(const text of ['t','te','teh'])await cdp.send('Input.imeSetComposition',{text,selectionStart:text.length,selectionEnd:text.length})
  await value('teh')
  await cdp.send('Input.insertText',{text:'the '});await value('the ')
  await cdp.send('Input.insertText',{text:'cat'});await v.keyboard.press('Backspace');await v.keyboard.press('Backspace');await value('the c')
  await sleep(400);await tap(...on(195,240));await until(()=>v.evaluate(()=>document.activeElement.id!=='keys'),'the keyboard closes')
  console.log('Phone typing passed.')

  await until(()=>v.evaluate(()=>Math.min(screen.width?document.getElementById('screen').width:0,document.getElementById('screen').height)===1080),'full size at rest')
  await sleep(2500)
  let bytes=0;const {tap:source}=session().active,packet=session().active.packet
  session().active.packet=function(kind,data,...rest){bytes+=data.length;return packet.call(this,kind,data,...rest)}
  await sleep(2500);assert.ok(source&&bytes<20000,'a page at rest costs nothing, sent '+bytes)
  // Losing the video connection must not end the video.
  session().videoWs.terminate();await until(()=>session().videoWs?.readyState===1,'the video connection returns')
  await run(()=>{document.body.style.background='#0a0'})
  await until(()=>v.evaluate(()=>{const s=document.getElementById('screen'),[r,g,b]=s.getContext('2d').getImageData(s.width>>1,s.height*.31|0,1,1).data;return g>130&&r<60&&b<60}),'pictures go on')
  assert.deepEqual(errors,[])
  console.log('Rest and reconnection passed.')
}catch(e){failed=e}finally{await stop()}
if(failed){console.error(failed);process.exit(1)}
process.exit(0)
