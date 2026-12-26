// A touch phone against the real host: the bar that shrinks to a movable circle,
// and scrolling, flicking and tapping with a finger.
// Pass a folder to also save pictures of the circle there.
import {createHost} from '../server.mjs'
import {bundledBrowser} from '../bundle.mjs'
import {chromium} from 'playwright-core'
import {strict as assert} from 'node:assert'
import http from 'node:http'
import {once} from 'node:events'
import {setTimeout as sleep} from 'node:timers/promises'

const web=http.createServer((q,p)=>{
  p.writeHead(200,{'Content-Type':'text/html; charset=utf-8'})
  p.end(`<!doctype html><meta name=viewport content="width=device-width"><title>Long page</title><body style="margin:0;font:17px/1.5 Georgia"><input id=t style="display:block;width:200px;height:40px;margin:10px">
    <div id=row style="overflow-x:auto;white-space:nowrap;height:120px;width:100%">${'<i style="display:inline-block;width:150px;height:100px;margin:4px;background:#9bd"></i>'.repeat(20)}</div>
    ${Array.from({length:300},(_,i)=>`<p style="margin:0;padding:14px 16px;background:hsl(${i*37%360} 40% 92%)">Item ${i}. The tide answers slowly.</p>`).join('')}<script>clicks=0;menus=0;addEventListener('click',()=>clicks++);addEventListener('contextmenu',()=>menus++)</script>`)
})
web.listen(0,'127.0.0.1');await once(web,'listening')
const app=createHost();app.server.listen(0,'127.0.0.1');await once(app.server,'listening')
const browser=await chromium.launch({headless:true,executablePath:bundledBrowser(),chromiumSandbox:true,args:['--disable-gpu']})
async function until(test,label,ms=15000){
  for(const end=Date.now()+ms;Date.now()<end;await sleep(40))if(await Promise.resolve().then(test).catch(()=>false))return
  throw Error('Timed out: '+label)
}
const page=()=>[...app.live][0].session.active.page
const shots=process.argv[2]
let failed
const guard=setTimeout(()=>{console.error('Took too long.');stop().finally(()=>process.exit(1))},90000)
async function stop(){clearTimeout(guard);await browser.close();await app.stop();web.closeAllConnections();web.close()}
try{
  const ctx=await browser.newContext({viewport:{width:390,height:780},hasTouch:true,isMobile:true,deviceScaleFactor:2})
  const v=await ctx.newPage(),errors=[]
  v.on('pageerror',e=>errors.push(e.message))
  await v.goto('http://127.0.0.1:'+app.server.address().port)
  const cdp=await ctx.newCDPSession(v)
  const touch=(type,x,y)=>cdp.send('Input.dispatchTouchEvent',{type,touchPoints:x===undefined?[]:[{x,y,id:1}]})
  const drag=async(x,y,tx,ty,ms=300,still=0)=>{
    await touch('touchStart',x,y)
    const start=performance.now()
    // A finger doesn't wait for the page. If it did, a flick would slow down before it ends.
    for(let k=0;k<1;){await sleep(8);k=Math.min(1,(performance.now()-start)/ms);touch('touchMove',x+(tx-x)*k,y+(ty-y)*k).catch(()=>{})}
    if(still)await sleep(still)
    await touch('touchEnd')
  }
  const tap=async(x,y)=>{await touch('touchStart',x,y);await sleep(40);await touch('touchEnd')}
  const shot=name=>shots&&v.screenshot({path:shots+'/'+name+'.png'})
  const orb=()=>v.locator('#orbOpen').boundingBox(),center=b=>[b.x+b.width/2,b.y+b.height/2]
  await v.fill('#address','http://127.0.0.1:'+web.address().port+'/');await v.press('#address','Enter')
  await v.waitForSelector('#screen:not([hidden])');await until(()=>page().evaluate(()=>document.readyState==='complete'),'page')
  await shot('bar')

  // Swiping the bar down turns it into the circle.
  const bar=await v.locator('header').boundingBox()
  await drag(bar.x+bar.width/2,bar.y+10,bar.x+bar.width/2,bar.y+60,150)
  await until(()=>v.isVisible('#orbOpen'),'circle');assert.equal(await v.isVisible('header'),false)
  await sleep(300);await shot('circle')
  await v.screenshot() // settle layout
  let b=await orb();assert.ok(b.width>=48,'big enough for a thumb')
  await drag(...center(b),90,300,300);b=await orb()
  assert.deepEqual(center(b).map(Math.round),[90,300],'stays where it was dropped')
  assert.equal(await v.isVisible('header'),false,'dragging does not open the bar')
  await shot('circle-moved')
  await drag(...center(b),-200,-200,200);b=await orb();assert.ok(b.x>=0&&b.y>=0,'cannot leave the screen')
  await drag(...center(b),330,600,300)
  await v.setViewportSize({width:780,height:390});await sleep(200);b=await orb()
  assert.ok(b.x+b.width<=780&&b.y+b.height<=390,'still on screen after turning the phone');await shot('circle-sideways')
  await v.setViewportSize({width:390,height:780});await sleep(300);b=await orb()
  assert.deepEqual(center(b).map(Math.round),[330,600],'back in place after turning again')
  await v.reload();await v.waitForSelector('#screen:not([hidden])');b=await orb()
  assert.deepEqual(center(b).map(Math.round),[330,600],'remembered after a reload')

  // Typing stays possible while the bar is a circle.
  const frame=await v.locator('#screen').boundingBox()
  await tap(frame.x+100,frame.y+30);await v.waitForSelector('#orbKeys:not([hidden])');await shot('circle-keyboard')
  await v.tap('#orbKeys');await v.keyboard.type('hello');await until(()=>page().evaluate(()=>t.value==='hello'),'typing')
  await tap(...center(await orb()));await until(()=>v.isVisible('header'),'bar opens with one tap');assert.equal(await v.isVisible('#orbOpen'),false)
  await v.tap('#more');await shot('menu');await v.keyboard.press('Escape')
  await drag(bar.x+bar.width/2,bar.y+10,bar.x+bar.width/2,bar.y+60,150);await until(()=>v.isVisible('#orbOpen'),'circle again')
  console.log('Movable circle passed.')

  const top=()=>page().evaluate(()=>Math.round(scrollY)),glide=async()=>{let a=await top();await until(async()=>{await sleep(120);const now=await top(),same=now===a;a=now;return same},'page settles');return a}
  // Without the bar the page is taller.
  const tall=()=>v.evaluate(()=>document.getElementById('screen').clientHeight)
  await until(async()=>Math.abs(await page().evaluate(()=>innerHeight)-await tall())<=1&&await tall()===780,'the page fills the screen');await sleep(300)
  await page().evaluate(()=>{clicks=menus=0})
  await drag(195,600,195,300,700,250);let y=await glide()
  assert.ok(Math.abs(y-300)<=15,'the page follows the finger exactly, moved '+y)
  await drag(195,600,195,400,110);await sleep(60);const released=await top(),rest=await glide()
  assert.ok(rest-y>450,'a flick keeps going, moved '+(rest-y))
  await drag(195,300,195,700,110);await sleep(250)
  await tap(195,400);await sleep(80);const caught=await top();await sleep(400)
  assert.ok(Math.abs(await top()-caught)<60,'a touch stops a gliding page')
  assert.equal(await page().evaluate(()=>clicks+menus),0,'scrolling and stopping never click')
  await sleep(1300);await tap(195,400);await until(()=>page().evaluate(()=>clicks===1),'a tap still clicks')
  // A phone that hiccups delivers a whole swipe as one jump. None of it may be lost.
  await sleep(1300);await page().evaluate(()=>scrollTo(0,0));await sleep(300)
  await touch('touchStart',195,600);await sleep(30);await touch('touchMove',195,350);await sleep(200);await touch('touchEnd')
  y=await glide();assert.ok(y>=225&&y<=260,'a late swipe still counts in full, moved '+y)
  await sleep(1300);await page().evaluate(()=>scrollTo(0,0));await sleep(300)
  await drag(300,110,100,118,250,200);await sleep(300)
  assert.ok(await page().evaluate(()=>row.scrollLeft)>150,'rows scroll sideways');assert.ok(await top()<5)
  await sleep(1300);await touch('touchStart',195,500);await sleep(700);await touch('touchEnd');await until(()=>page().evaluate(()=>menus===1),'holding still is a right-click')
  // Moving pictures may be lighter. A page at rest is always sharp.
  await until(()=>v.evaluate(()=>Math.min(document.getElementById('screen').width,document.getElementById('screen').height)===720),'sharp at rest')
  assert.deepEqual(errors,[])
  console.log('Finger scrolling, flicking and tapping passed.')
}catch(e){failed=e}finally{await stop()}
if(failed){console.error(failed);process.exit(1)}
process.exit(0)
