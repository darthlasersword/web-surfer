// Pages that show one item at a time, like short videos. One flick, or one notch of the
// wheel, moves on by exactly one. Run with "phone" or "desktop" for only that half.
import {createHost} from '../server.mjs'
import {bundledBrowser} from '../bundle.mjs'
import {chromium} from 'playwright-core'
import {strict as assert} from 'node:assert'
import http from 'node:http'
import {once} from 'node:events'
import {setTimeout as sleep} from 'node:timers/promises'

const page=(style,extra)=>`<!doctype html><meta name=viewport content="width=device-width"><title>Items</title><style>body{margin:0}#list{position:relative;height:100vh;overflow-y:scroll;scroll-snap-type:y mandatory}#list div{height:90vh;margin-bottom:16px;scroll-snap-align:start;scroll-snap-stop:always;background:linear-gradient(#9bd,#246)}${style}</style><div id=list>${'<div></div>'.repeat(12)}${extra}</div>`
const pages={
  '/inside':page('',''),
  // The player floats above the items instead of being in one. YouTube has both kinds.
  '/above':page('#player{position:absolute;top:0;margin:0;width:100%;height:90vh;background:#a53}',`<p id=player></p><script>
    list.addEventListener('scroll',()=>{const [a,b]=list.querySelectorAll('div'),d=b.offsetTop-a.offsetTop;player.style.top=Math.round(list.scrollTop/d)*d+'px'})</script>`),
}
const web=http.createServer((q,p)=>{p.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});p.end(pages[q.url]||'')})
web.listen(0,'127.0.0.1');await once(web,'listening')
const app=createHost();app.server.listen(0,'127.0.0.1');await once(app.server,'listening')
const browser=await chromium.launch({headless:true,executablePath:bundledBrowser(),chromiumSandbox:true,args:['--disable-gpu']})
const guard=setTimeout(()=>{console.error('Took too long.');stop().finally(()=>process.exit(1))},90000)
async function stop(){clearTimeout(guard);await browser.close();await app.stop();web.closeAllConnections();web.close()}
async function until(test,label,ms=12000){
  for(const end=Date.now()+ms;Date.now()<end;await sleep(40))if(await Promise.resolve().then(test).catch(()=>false))return
  throw Error('Timed out: '+label)
}
async function open(options){
  const ctx=await browser.newContext(options),v=await ctx.newPage(),errors=[]
  v.on('pageerror',e=>errors.push(e.message))
  await v.goto('http://127.0.0.1:'+app.server.address().port)
  const tab=()=>[...app.live].at(-1).session.active
  return {ctx,v,errors,
    async visit(path){
      await v.fill('#address','http://127.0.0.1:'+web.address().port+path);await v.press('#address','Enter')
      await until(()=>tab().page.evaluate(p=>location.pathname===p&&document.readyState==='complete',path),path)
      await until(()=>tab().webcodecsStreaming,'video');await sleep(700)
    },
    at:()=>tab().page.evaluate(()=>{const [a,b]=list.querySelectorAll('div');return list.scrollTop/(b.offsetTop-a.offsetTop)}),
    // Waits until the page has settled.
    async rest(){
      await sleep(350)
      for(let last=-1,still=0;still<4;await sleep(60)){const y=await tab().page.evaluate(()=>list.scrollTop);still=y===last?still+1:0;last=y}
    }}
}
async function phone(){
  const {ctx,v,errors,visit,at,rest}=await open({viewport:{width:390,height:780},hasTouch:true,isMobile:true,deviceScaleFactor:2}),cdp=await ctx.newCDPSession(v)
  for(const path in pages){
    await visit(path)
    const box=await v.locator('#screen').boundingBox(),touch=(type,...ys)=>cdp.send('Input.dispatchTouchEvent',{type,touchPoints:ys.map(y=>({x:box.x+195,y:box.y+y}))})
    // Each leg is where the finger goes next and how long that takes.
    const swipe=async(from,...legs)=>{
      await touch('touchStart',from)
      for(const [to,ms] of legs){
        const start=performance.now()
        for(let k=0;k<1;){await sleep(8);k=Math.min(1,(performance.now()-start)/ms);touch('touchMove',from+(to-from)*k).catch(()=>{})}
        from=to
      }
      await touch('touchEnd')
    }
    let here=0
    const check=async(by,label)=>{await rest();here+=by;const now=await at();assert.ok(Math.abs(now-here)<.03,`${path}: ${label} should reach ${here}, not ${now.toFixed(2)}`)}
    for(const [far,ms] of [[120,60],[300,140],[330,60],[400,90],[450,60],[540,120],[-120,60],[-330,60],[-450,60]]){
      const from=far>0?620:80
      await swipe(from,[from-far,ms]);await check(Math.sign(far),`a flick of ${far} px in ${ms} ms`)
    }
    await swipe(600,[440,500],[440,200]);await check(0,'a short, slow pull')
    await swipe(620,[220,400],[340,60]);await check(0,'a long pull that is flicked back')
    for(let i=0;i<3;i++){await swipe(600,[300,110]);await sleep(420)}
    await check(3,'three flicks in a row')
  }
  assert.deepEqual(errors,[]);await ctx.close()
  console.log('One item per flick passed.')
}
async function desktop(){
  const {ctx,v,errors,visit,at,rest}=await open({viewport:{width:1280,height:780}})
  for(const path in pages){
    await visit(path);await v.mouse.move(600,400)
    let here=0
    const check=async(by,label)=>{await rest();here+=by;const now=await at();assert.ok(Math.abs(now-here)<.03,`${path}: ${label} should reach ${here}, not ${now.toFixed(2)}`)}
    for(const d of [100,120,53,240,-100]){await v.mouse.wheel(0,d);await check(Math.sign(d),`a notch of ${d}`)}
    for(let i=0;i<5;i++){await v.mouse.wheel(0,40);await sleep(16)}
    await check(1,'a quick turn of five small notches')
    // A trackpad: it swells, then fades for most of a second.
    for(const d of [2,6,14,26,34,38,36,32,28,25,22,19,17,15,13,11,10,9,8,7,6,5,4,4,3,3,2,2,2,1,1,1]){await v.mouse.wheel(0,d);await sleep(16)}
    await check(1,'a stroke on a trackpad')
    for(let i=0;i<3;i++){await v.mouse.wheel(0,100);await sleep(500)}
    await check(3,'three notches in a row')
  }
  assert.deepEqual(errors,[]);await ctx.close()
  console.log('One item per notch passed.')
}
let failed
try{
  const only=process.argv[2]
  if(only!=='desktop')await phone()
  if(only!=='phone')await desktop()
}catch(e){failed=e}finally{await stop()}
if(failed){console.error(failed);process.exit(1)}
process.exit(0)
