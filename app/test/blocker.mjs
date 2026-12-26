// The real viewer page against the real host: dangerous sites are stopped before they load,
// sites can't reach devices at home, and nothing is written down while history is off.
import {createHost} from '../server.mjs'
import {bundledBrowser} from '../bundle.mjs'
import {threats} from '../threats.mjs'
import {chromium} from 'playwright-core'
import {strict as assert} from 'node:assert'
import http from 'node:http'
import {once} from 'node:events'
import {setTimeout as sleep} from 'node:timers/promises'

// Stands in for the internet: every *.test site comes from here, and it notes who was asked.
const asked=[]
let home
const web=http.createServer((q,p)=>{
  const u=new URL(q.url,'http://'+q.headers.host)
  asked.push(u.host+u.pathname)
  if(u.pathname==='/hop'){p.writeHead(302,{Location:'http://www.bad.test/landed'});p.end();return}
  if(/\.(exe|txt)$/.test(u.pathname)){p.writeHead(200,{'Content-Type':'application/octet-stream','Content-Disposition':'attachment; filename="'+u.pathname.slice(1)+'"'});p.end('MZ');return}
  if(u.pathname.endsWith('.js')){p.writeHead(200,{'Content-Type':'text/javascript'});p.end('window.ran=(window.ran||"")+"'+u.host+' "');return}
  p.writeHead(200,{'Content-Type':'text/html','Access-Control-Allow-Origin':'*'})
  p.end(`<title>${u.host}</title><style>body{margin:0}a,button{display:block;height:50px;width:200px}</style>`+(u.host==='good.test'?`
    <a id=link href="http://www.bad.test/clicked">link</a><a id=pop target=_blank href="http://www.bad.test/popped">window</a>
    <a id=exe href="/setup.exe">program</a><a id=txt href="http://bad.test/list.txt">file</a><a id=hop href="/hop">hop</a>
    <iframe src="http://frame.bad.test/frame"></iframe><iframe src="http://fine.test/frame"></iframe><iframe src="${home}/router"></iframe>
    <script src="http://bad.test/a.js"></script><script src="http://fine.test/b.js"></script>
    <script>fetch('${home}/admin',{method:'POST',mode:'no-cors'}).then(()=>reached=true,()=>reached=false);new Image().src='${home}/reboot'</script>`:'hello'))
})
web.listen(0,'127.0.0.1');await once(web,'listening')
// A device on the home network. The proxy answers for it too.
home='http://192.168.7.1'
process.env.WEB_SURFER_PROXY='http://127.0.0.1:'+web.address().port
threats.lists.set('test',new Set(['bad.test']))

const app=createHost()
app.server.listen(0,'127.0.0.1');await once(app.server,'listening')
const browser=await chromium.launch({headless:true,executablePath:bundledBrowser(),chromiumSandbox:true,args:['--disable-gpu']})
async function until(test,label,ms=12000){
  for(const end=Date.now()+ms;Date.now()<end;await sleep(40))if(await Promise.resolve().then(test).catch(()=>false))return
  throw Error('Timed out: '+label)
}
const session=()=>[...app.live][0].session,page=()=>session().active.page
let failed=true
try{
  const ctx=await browser.newContext({viewport:{width:900,height:700},acceptDownloads:true}),v=await ctx.newPage(),errors=[]
  v.on('pageerror',e=>errors.push(e.message))
  await v.goto('http://127.0.0.1:'+app.server.address().port)
  const type=async url=>{await v.fill('#address',url);await v.press('#address','Enter')}
  const open=async url=>{await type(url);await until(()=>page().url()===url&&page().evaluate(()=>document.readyState==='complete'),'open '+url);await v.waitForSelector('#screen:not([hidden])')}
  const click=async selector=>{
    const r=await page().evaluate(s=>{const b=document.querySelector(s).getBoundingClientRect();return [(b.x+b.width/2)/innerWidth,(b.y+b.height/2)/innerHeight]},selector),b=await v.locator('#screen').boundingBox()
    await v.mouse.click(b.x+r[0]*b.width,b.y+r[1]*b.height)
  }
  const warned=async label=>{await v.waitForSelector('#issue:not([hidden])',{timeout:8000}).catch(()=>{throw Error('No warning: '+label)});assert.equal(await v.textContent('#issueTitle'),'Dangerous site blocked',label)}
  const seen=name=>asked.some(a=>a.includes(name))

  await open('http://good.test/')
  await until(()=>page().evaluate(()=>typeof reached==='boolean'),'answer from the network')
  assert(seen('fine.test/frame')&&seen('fine.test/b.js'),'ordinary frames and scripts load')
  assert.equal(await page().evaluate(()=>window.ran),'fine.test ')
  assert(!seen('bad.test'),'nothing was asked of a dangerous site: '+asked)
  assert.equal(await page().evaluate(()=>reached),false);assert(!seen('192.168.7.1'),'a site can’t reach devices at home: '+asked)
  console.log('Frames, scripts and devices at home passed.')

  await click('#link');await warned('link');assert.match(await v.textContent('#reason'),/www\.bad\.test/)
  if(process.env.SHOT)await v.screenshot({path:process.env.SHOT+'/warning.png'})
  await v.click('#retry');await v.waitForSelector('#screen:not([hidden])')
  assert.equal(await v.inputValue('#address').then(a=>a.includes('good.test')),true);assert.equal(page().url(),'http://good.test/','the page before is still open')
  await click('#hop');await warned('redirect');await v.click('#retry');await v.waitForSelector('#screen:not([hidden])')
  assert(seen('good.test/hop'))
  await click('#pop');await warned('new window');assert.equal(await v.locator('.tab').count(),2)
  await v.keyboard.press('Alt+w');await v.waitForSelector('#screen:not([hidden])')
  // Each new window is a race against its first request. Chromium allows one per click.
  for(let i=0;i<12;i++){
    await page().evaluate(i=>{const a=document.getElementById('pop');a.href='http://w'+i+'.bad.test/again'},i)
    await click('#pop');await warned('window '+i);await v.keyboard.press('Alt+w');await v.waitForSelector('#screen:not([hidden])')
  }
  await type('http://bad.test/typed');await warned('typed')
  assert(!seen('bad.test'),'nothing was asked of a dangerous site: '+asked)
  await v.click('#retry');await v.waitForSelector('#screen:not([hidden])')
  console.log('Links, redirects, windows and typed addresses passed.')

  await click('#txt');await warned('file on a dangerous site');assert(!seen('list.txt'))
  await v.click('#retry');await v.waitForSelector('#screen:not([hidden])')
  let saved=0;v.on('download',()=>saved++)
  await click('#exe');await until(async()=>/could change this device/.test(await v.textContent('#toast')),'warning about a program')
  await sleep(300);assert.equal(saved,0,'a program waits for a decision')
  const file=v.waitForEvent('download');await v.locator('#toast button').first().click();assert.equal((await file).suggestedFilename(),'setup.exe')
  console.log('Downloads passed.')

  await type('http://bad.test/typed');await warned('typed again');await v.click('#anyway')
  await until(()=>page().url()==='http://bad.test/typed','open anyway');await v.waitForSelector('#screen:not([hidden])')
  await open(home+'/own');assert(seen('192.168.7.1/own'),'someone can still open their own router')
  console.log('Open anyway and own devices passed.')

  // History is off unless someone turns it on.
  const stored=()=>v.evaluate(()=>[localStorage,sessionStorage].map(s=>s.getItem('surfer.history')).join('|'))
  const listed=async()=>{await v.click('#more');await v.click('#saved');await v.locator('#librarySections [data-section=history]').click();const text=await v.textContent('#library');await v.click('#libraryClose');return text}
  const flip=async()=>{await v.click('#more');await v.click('#settingsOpen');await v.click('#remember');if(process.env.SHOT)await v.screenshot({path:process.env.SHOT+'/settings.png'});await v.keyboard.press('Escape')}
  assert.equal(await stored(),'|','nothing is written down');let text=await listed()
  assert.match(text,/History is off/);assert(!/good\.test/.test(text))
  await flip();await open('http://fine.test/kept');await until(async()=>/fine\.test/.test(await stored()),'kept once turned on')
  assert.match(await listed(),/fine\.test/)
  await flip();assert.equal(await stored(),'|','turning it off erases it');assert(!/fine\.test/.test(await listed()))
  await open('http://good.test/');await sleep(600);assert.equal(await stored(),'|')
  // What an earlier version left behind goes too.
  await v.evaluate(()=>{for(const s of [localStorage,sessionStorage])s.setItem('surfer.history','[{"url":"http://old.test/","title":"old","time":1}]')})
  await v.reload();await v.waitForSelector('#screen:not([hidden])');assert.equal(await stored(),'|')
  console.log('History passed.')
  assert.deepEqual(errors,[])
  failed=false
  console.log('Blocker test passed.')
}finally{
  await browser.close();await app.stop()
  web.closeAllConnections();web.close()
  if(failed)process.exitCode=1
}
