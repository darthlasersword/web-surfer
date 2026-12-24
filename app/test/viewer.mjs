// The real viewer page against the real host: phone layout, typing, menus, downloads,
// suggestions, and coming back after a reload, a dropped connection or a host restart.
import {createHost} from '../server.mjs'
import {bundledBrowser} from '../bundle.mjs'
import {chromium} from 'playwright-core'
import {strict as assert} from 'node:assert'
import {readFileSync} from 'node:fs'
import http from 'node:http'
import {once} from 'node:events'
import {setTimeout as sleep} from 'node:timers/promises'

const web=http.createServer((q,p)=>{
  if(q.url==='/file'){p.writeHead(200,{'Content-Type':'application/octet-stream','Content-Disposition':'attachment; filename="notes.bin"'});p.end('hello file');return}
  p.writeHead(200,{'Content-Type':'text/html; charset=utf-8'})
  p.end(`<!doctype html><title>Page ${q.url}</title><style>body{margin:0}body>*{position:absolute;left:0;width:200px;height:40px;box-sizing:border-box}</style>
    <input id=t style="top:0"><select id=s style="top:60px"><option>One<option>Two<option>Three</select><button id=c style="top:120px" onclick="r=confirm('Sure?')">ask</button><a id=f href=/file style="top:180px">file</a>`)
})
web.listen(0,'127.0.0.1');await once(web,'listening')
const site='http://127.0.0.1:'+web.address().port
let app=createHost()
app.server.listen(0,'127.0.0.1');await once(app.server,'listening')
const {port}=app.server.address()
const browser=await chromium.launch({headless:true,executablePath:bundledBrowser(),chromiumSandbox:true,args:['--disable-gpu']})
async function until(test,label,ms=15000){
  for(const end=Date.now()+ms;Date.now()<end;await sleep(50))if(await Promise.resolve().then(test).catch(()=>false))return
  throw Error('Timed out: '+label)
}
const session=()=>[...app.live][0].session,page=()=>session().active.page
try{
  const ctx=await browser.newContext({viewport:{width:390,height:780},acceptDownloads:true})
  const v=await ctx.newPage(),errors=[]
  v.on('pageerror',e=>errors.push(e.message))
  const open=async url=>{await v.fill('#address',url);await v.press('#address','Enter');await until(()=>page().url()===url&&page().evaluate(()=>document.readyState==='complete'),'open '+url);await v.waitForSelector('#screen:not([hidden])')}
  const click=async(selector)=>{
    const r=await page().evaluate(s=>{const b=document.querySelector(s).getBoundingClientRect();return [(b.x+b.width/2)/innerWidth,(b.y+b.height/2)/innerHeight]},selector),b=await v.locator('#screen').boundingBox()
    await v.mouse.click(b.x+r[0]*b.width,b.y+r[1]*b.height);await sleep(120)
  }
  await v.goto('http://127.0.0.1:'+port)
  await open(site+'/one')
  assert.equal(await page().evaluate(()=>innerWidth),390,'Pages are laid out at the width of the screen')
  await click('#t')
  await v.keyboard.type('hi ')
  // AltGr+Q on a German keyboard, as Windows reports it.
  await v.evaluate(()=>{
    const fire=(type,key,graph)=>{const e=new KeyboardEvent(type,{key,ctrlKey:true,altKey:graph,bubbles:true,cancelable:true,modifierAltGraph:graph});document.getElementById('screen').dispatchEvent(e)}
    fire('keydown','Control',false);fire('keydown','AltGraph',true);fire('keydown','@',true);fire('keyup','@',true);fire('keyup','Control',false);fire('keyup','AltGraph',false)
  })
  await v.keyboard.type('x')
  await until(()=>page().evaluate(()=>t.value==='hi @x'),'typing with AltGr')
  await click('#s');await v.click('.option:nth-child(3)')
  await until(()=>page().evaluate(()=>s.value==='Three'),'menu choice')
  await click('#c');await v.click('#askYes')
  await until(()=>page().evaluate(()=>r===true),'confirm')
  const saved=v.waitForEvent('download')
  await click('#f')
  const file=await saved
  assert.equal(file.suggestedFilename(),'notes.bin');assert.equal(readFileSync(await file.path(),'utf8'),'hello file')
  await v.keyboard.press('Control+f');await v.fill('#findText','ask')
  await until(async()=>await v.textContent('#findCount')==='1 of 1','find');await v.click('#findClose')
  await v.keyboard.press('Control+=');await until(()=>page().evaluate(()=>innerWidth===355),'zoom in')
  await v.keyboard.press('Control+0');await until(()=>page().evaluate(()=>innerWidth===390),'zoom reset')
  console.log('Phone layout, AltGr, menus, questions, downloads, find and zoom passed.')

  await v.keyboard.press('Alt+t');await open(site+'/two')
  await v.click('#address');await v.locator('#address').fill('');await v.locator('#address').pressSequentially('page /one')
  await v.waitForSelector('#suggest .row:nth-child(2)');assert.match(await v.textContent('#suggest .row:nth-child(2)'),/Switch to tab/)
  await v.keyboard.press('ArrowDown');await v.keyboard.press('ArrowDown');await v.keyboard.press('Enter')
  await until(()=>page().url()===site+'/one','switch from a suggestion')

  // The page keeps what was typed through each of these.
  const typed=()=>page().evaluate(()=>t.value==='hi @x'),picture=()=>v.waitForSelector('#screen:not([hidden])')
  const before=session()
  await v.reload();await picture()
  await until(async()=>await v.locator('.tab').count()===2,'tabs after a reload')
  assert.equal(session(),before);assert(await typed())
  ;[...app.live][0].ws.terminate()
  await until(()=>[...app.live][0].ws?.readyState===1,'reconnecting')
  await until(()=>v.locator('#link').isHidden(),'reconnected');assert.equal(session(),before);assert(await typed())
  // A copied window must not take the session from this one.
  const twin=await ctx.newPage(),keep=await v.evaluate(()=>JSON.stringify({...sessionStorage}))
  await twin.addInitScript(data=>{for(const [k,x] of Object.entries(JSON.parse(data)))sessionStorage.setItem(k,x)},keep)
  await twin.goto('http://127.0.0.1:'+port);await sleep(600)
  assert.equal(session(),before);assert.equal([...app.live][0].ws.readyState,1);await twin.close()
  console.log('Suggestions, reloading, reconnecting and copied windows passed.')

  await app.stop()
  app=createHost();app.server.listen(port,'127.0.0.1');await once(app.server,'listening')
  await until(()=>app.live.size===1&&page().url()===site+'/one','pages reopening after the host restarts',25000)
  assert.equal(await v.locator('.tab').count(),2)
  await v.evaluate(()=>document.getElementById('disconnect').click())
  await until(()=>app.live.size===0,'End session closes it at once')
  assert.deepEqual(errors,[])
  console.log('Reopening after a host restart and ending a session passed.')
  console.log('Viewer test passed.')
}finally{await browser.close();await app.stop();web.closeAllConnections();web.close()}
