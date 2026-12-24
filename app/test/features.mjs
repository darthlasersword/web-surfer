// Menus, dates, page questions, downloads, sign-in, sound, search, zoom and
// reconnecting, against local pages in the real host browser.
import {BrowserSession} from '../browser.mjs'
import {strict as assert} from 'node:assert'
import {createHash} from 'node:crypto'
import http from 'node:http'
import {once} from 'node:events'
import {setTimeout as sleep} from 'node:timers/promises'

const W=800,H=600
const big=Buffer.alloc(3000000);for(let i=0;i<big.length;i+=1000)big.writeUInt32LE(i,i)
const wav=(()=>{const rate=8000,n=rate*20,b=Buffer.alloc(44+n*2);b.write('RIFF');b.writeUInt32LE(36+n*2,4);b.write('WAVEfmt ',8);b.writeUInt32LE(16,16);b.writeUInt16LE(1,20);b.writeUInt16LE(1,22);b.writeUInt32LE(rate,24);b.writeUInt32LE(rate*2,28);b.writeUInt16LE(2,32);b.writeUInt16LE(16,34);b.write('data',36);b.writeUInt32LE(n*2,40);for(let i=0;i<n;i++)b.writeInt16LE(12000*Math.sin(i*.35),44+i*2);return b})()
const at=(x,y,w=200,h=40)=>`position:absolute;left:${x}px;top:${y}px;width:${w}px;height:${h}px;box-sizing:border-box;margin:0;`
const pages={
  '/form':`<title>Form</title><select id=s style="${at(0,0)}"><option>Apple<option disabled>Banana<optgroup label=More><option>Cherry</optgroup></select>
    <input id=d type=date value=2026-01-02 style="${at(220,0)}"><input id=c type=color style="${at(440,0)}"><button style="${at(0,60)}" onclick="d.showPicker()">Open</button>
    <script>log=[];for(const e of [s,d,c])for(const t of ['input','change'])e.addEventListener(t,()=>log.push(e.id+t))</script>`,
  '/ask':`<title>Ask</title><button style="${at(0,0)}" onclick="r=confirm('Sure?')">c</button><button style="${at(0,60)}" onclick="r=prompt('Name?','Bob')">p</button>`,
  '/stay':`<title>Stay</title><body>x<script>onbeforeunload=e=>{e.preventDefault();e.returnValue='x'}</script>`,
  '/other':'<title>Other</title>other',
  '/get':`<title>Get</title><a href=/file style="${at(0,0)}">file</a><a href=/file target=_blank style="${at(0,60)}">new tab</a><a href=/slow style="${at(0,120)}">slow</a>`,
  '/find':`<title>Find</title><p>The quick <b>brown</b> fox. QUICK</p><p style="display:none">quick</p><p style="margin-top:3000px">Last quick   one</p>`,
  '/frame':`<title>Outer</title><style>body{margin:0}</style><iframe src="http://localhost:PORT/inner" style="${at(0,0,400,200)}border:0"></iframe>`,
  '/inner':`<style>body{margin:0}</style><a href="/other" style="${at(0,0)}">link</a><button style="${at(0,60)}" onclick="a=new Audio('/tone.wav');a.play()">play</button><select style="${at(0,120)}"><option>One<option>Two</select>`,
  '/tone':`<title>Tone</title><button style="${at(0,0)}" onclick="new Audio('http://localhost:PORT/tone.wav').play()">x</button><button style="${at(0,60)}" onclick="k=new AudioContext();o=k.createOscillator();o.connect(k.destination);o.start()">y</button><script>addEventListener('keydown',()=>k.close())</script>`,
  '/theme':'<title>Theme</title><link rel=icon href=/dot.svg>theme'
}
const web=http.createServer((q,p)=>{
  const {port}=web.address()
  if(q.url==='/file'||q.url==='/slow'){
    p.writeHead(200,{'Content-Type':'application/octet-stream','Content-Length':big.length,'Content-Disposition':"attachment; filename*=UTF-8''%C3%A9t%C3%A9.bin"})
    if(q.url==='/file')p.end(big);else p.write(big.subarray(0,500000))
    return
  }
  if(q.url==='/dot.svg'){p.writeHead(200,{'Content-Type':'image/svg+xml'});p.end('<svg xmlns="http://www.w3.org/2000/svg"/>');return}
  if(q.url==='/tone.wav'){p.writeHead(200,{'Content-Type':'audio/wav','Content-Length':wav.length});p.end(wav);return}
  if(q.url==='/private'&&q.headers.authorization!=='Basic '+btoa('me:p@ss')){p.writeHead(401,{'WWW-Authenticate':'Basic realm="x"'});p.end('no');return}
  p.writeHead(200,{'Content-Type':'text/html'});p.end('<!doctype html>'+(pages[q.url]||'<title>Private</title>private').replaceAll('PORT',port))
})
web.listen(0,'127.0.0.1');await once(web,'listening')
const base='http://127.0.0.1:'+web.address().port

function viewer(){
  const v={seen:[],frames:0,audio:0,peak:0,bufferedAmount:0,readyState:1,close(){},send(d){
    if(typeof d==='string'){v.seen.push(JSON.parse(d));return}
    if(d[0]===65){v.audio++;for(let i=13;i+1<d.length;i+=2)v.peak=Math.max(v.peak,Math.abs(d.readInt16LE(i)))}
    else if(d[0]!==90){v.frames++;session.receive({type:'ack',tab:d.readUInt32BE(1),serial:d.readUInt32BE(5)})}
  }}
  return v
}
let v=viewer()
const session=new BrowserSession(v)
const init={w:W,h:H,hd:false,block:false,theme:'light'}
async function until(test,label=String(test),ms=20000){
  for(const end=Date.now()+ms;Date.now()<end;await sleep(30)){const r=await test();if(r)return r}
  throw Error('Timed out: '+label+'\nLast messages: '+JSON.stringify(v.seen.slice(-6)))
}
const next=(type,test=()=>true)=>until(()=>{const i=v.seen.findIndex(m=>m.type===type&&test(m));return i>=0&&v.seen.splice(i,1)[0]},type)
const send=m=>session.receive({tab:1,...m})
const page=()=>session.active.page
const go=async path=>{v.seen.length=0;send({type:'go',url:base+path});await until(()=>page().url()===base+path&&page().evaluate(()=>document.readyState==='complete').catch(()=>false),'open '+path);await sleep(150)}
const click=async(x,y,button=0)=>{
  const p={type:'pointer',x:x/W,y:y/H,button,count:1}
  await send({...p,action:'move',buttons:0});await send({...p,action:'down',buttons:button?2:1});await send({...p,action:'up',buttons:0})
}
const key=async(key,extra={})=>{await send({type:'key',key,down:true,...extra});await send({type:'key',key,down:false,...extra})}
const loud=async label=>{v.peak=v.audio=0;await until(()=>v.peak>2000&&v.audio>5,label);return v.peak}
const hush=async label=>{await sleep(400);v.audio=0;await sleep(400);assert.equal(v.audio,0,label)}
try{
  await session.start(init)
  await send({type:'select'})

  await go('/form')
  await click(100,20)
  let m=await next('pick')
  assert.equal(m.kind,'select');assert.equal(m.index,0)
  assert.deepEqual(m.options.map(o=>[o.text,o.off,o.group]),[['Apple',false,undefined],['Banana',true,undefined],['Cherry',false,'More']])
  assert(Math.abs(m.box.w*W-200)<2)
  await send({type:'pick',request:m.request,value:2})
  await until(()=>page().evaluate(()=>s.value==='Cherry'&&log.join()==='sinput,schange'),'menu choice')
  await key(' ');m=await next('pick')
  await send({type:'pick',request:m.request,value:1});await sleep(150)
  assert.equal(await page().evaluate(()=>s.value),'Cherry','Disabled options stay off')
  await click(405,20);m=await next('pick')
  assert.deepEqual([m.kind,m.value],['date','2026-01-02'])
  await send({type:'pick',request:m.request,value:'2026-12-25'})
  await until(()=>page().evaluate(()=>d.value==='2026-12-25'),'date')
  await click(500,20);m=await next('pick');assert.equal(m.kind,'color')
  await send({type:'pick',request:m.request,value:'#ff0000'})
  await until(()=>page().evaluate(()=>c.value==='#ff0000'),'color')
  await click(50,80);assert.equal((await next('pick')).kind,'date')
  console.log('Drop-down menus, dates and colors passed.')

  await go('/ask')
  await click(50,20);m=await next('dialog');assert.deepEqual([m.kind,m.message],['confirm','Sure?'])
  await send({type:'answer',request:m.request,ok:true})
  await until(()=>page().evaluate(()=>r===true),'confirm yes')
  await click(50,80);m=await next('dialog');assert.equal(m.value,'Bob')
  // Another tab has to stay usable while this one waits.
  await send({type:'select',tab:2});assert.equal(session.active.id,2);await send({type:'select',tab:1})
  await send({type:'answer',request:m.request,ok:true,value:'Ann'})
  await until(()=>page().evaluate(()=>r==='Ann'),'prompt answer')
  await go('/stay');await click(300,300);await sleep(100)
  send({type:'go',url:base+'/other'})
  m=await next('dialog');assert.equal(m.kind,'beforeunload')
  v.seen.length=0
  await send({type:'answer',request:m.request,ok:false})
  await next('location',l=>l.url===base+'/stay')
  assert.equal(page().url(),base+'/stay')
  send({type:'go',url:base+'/other'})
  m=await next('dialog');await send({type:'answer',request:m.request,ok:true})
  await until(()=>page().url()===base+'/other','leave page')
  console.log('Page questions, including “leave this page?”, passed.')

  const fetched=async id=>{
    const server=http.createServer((q,p)=>session.downloads.serve(id,q,p));server.listen(0,'127.0.0.1');await once(server,'listening')
    const url='http://127.0.0.1:'+server.address().port
    const full=await fetch(url),body=Buffer.from(await full.arrayBuffer())
    const part=await fetch(url,{headers:{Range:'bytes=100-199'}}),slice=Buffer.from(await part.arrayBuffer())
    server.close()
    return {body,name:full.headers.get('content-disposition'),status:part.status,slice}
  }
  const same=(a,b)=>createHash('sha256').update(a).digest('hex')===createHash('sha256').update(b).digest('hex')
  await go('/get')
  await click(50,20)
  m=await next('download',d=>d.state==='done')
  assert.equal(m.name,'été.bin');assert.equal(m.size,big.length)
  const got=await fetched(m.id)
  assert(same(got.body,big));assert.match(got.name,/%C3%A9t%C3%A9\.bin/);assert.equal(got.status,206);assert(same(got.slice,big.subarray(100,200)))
  await click(50,80);await next('download',d=>d.state==='done')
  await until(()=>session.tabs.size===2,'empty download tab to close')
  v.seen=v.seen.filter(e=>e.type!=='download')
  await click(50,140);m=await next('download',d=>d.size>0)
  await send({type:'forgetDownload',id:m.id});await next('download',d=>d.state==='cancelled')
  assert.equal(session.transfer.used,2*big.length)
  send({type:'go',url:base+'/file'});await next('download',d=>d.state==='done')
  assert.deepEqual(v.seen.filter(e=>e.type==='problem'),[]);assert.equal(page().url(),base+'/get')
  await send({type:'pdf'});m=await next('download',d=>/\.pdf$/.test(d.name));assert.match((await fetched(m.id)).body.toString('latin1',0,5),/%PDF-/)
  await send({type:'shot'});m=await next('download',d=>/\.png$/.test(d.name));assert.equal(m.name,'Get.png')
  assert.equal(await page().evaluate(()=>innerWidth),W)
  console.log('Downloads, cancelling, PDF and screenshot passed.')

  v.seen.length=0;send({type:'go',url:base+'/private'})
  m=await next('signin');assert.equal(m.again,false)
  await send({type:'signin',url:m.url,user:'me',pass:'wrong'})
  m=await next('signin');assert.equal(m.again,true)
  await send({type:'signin',url:m.url,user:'me',pass:'p@ss'})
  m=await next('location',l=>l.url===base+'/private')
  assert(!JSON.stringify(v.seen).includes('p%40ss'))
  await until(()=>page().title().then(t=>t==='Private'),'signed in')
  console.log('Password-protected sites passed.')

  await go('/tone')
  await click(50,20);await loud('sound from a script-made player on another site')
  await go('/tone');await hush('Leaving a page stops its sound')
  await click(50,80);await loud('generated sound')
  await send({type:'mute',value:true});await hush('Muted');await send({type:'mute',value:false});await loud('unmuted')
  await send({type:'select',tab:2});await hush('Only the tab in view is heard')
  await send({type:'select',tab:1});await loud('sound after switching back')
  await go('/frame');await until(()=>session.active.sessions.size===2,'frame from another site')
  await sleep(200)
  await click(50,80);await loud('sound inside a frame')
  await click(50,140);m=await next('pick');assert.equal(m.box,null)
  await send({type:'pick',request:m.request,value:1})
  await until(()=>page().frames()[1].evaluate(()=>document.querySelector('select').value==='Two'),'menu inside a frame')
  await send({type:'pointer',action:'down',button:1,buttons:4,x:50/W,y:20/H,count:1});await send({type:'pointer',action:'up',button:1,buttons:0,x:50/W,y:20/H,count:1})
  assert.match((await next('link')).url,/localhost:\d+\/other$/)
  console.log('Generated sound, players from other sites and embedded frames passed.')

  await go('/find')
  const find=async(query,step)=>{await send({type:'find',query,step});const {count,index}=await next('found');return [count,index]}
  assert.deepEqual(await find('quick',0),[3,1]);assert.deepEqual(await find('quick',1),[3,2]);assert.deepEqual(await find('quick',1),[3,3])
  assert(await page().evaluate(()=>scrollY>1000));assert.deepEqual(await find('quick',1),[3,1])
  assert.deepEqual(await find('quick brown fox',0),[1,1]);assert.deepEqual(await find('quick one',0),[1,1]);assert.deepEqual(await find('a.c(',0),[0,0]);assert.deepEqual(await find('',0),[0,0])
  await send({type:'zoom',value:2});assert.equal(await page().evaluate(()=>innerWidth),W/2)
  await send({type:'zoom',value:1});assert.equal(await page().evaluate(()=>innerWidth),W)
  await go('/theme')
  assert.match((await next('icon',i=>i.icon)).icon,/^data:image\/svg/)
  const dark=()=>page().evaluate(()=>matchMedia('(prefers-color-scheme: dark)').matches)
  assert.equal(await dark(),false);await send({type:'theme',value:'dark'});assert.equal(await dark(),true)
  console.log('Find in page, zoom, site icons and theme passed.')

  // A dropped connection.
  await page().evaluate(()=>{window.kept='yes'})
  await session.detach()
  const old=v;v=viewer();const {frames}=old
  await session.attach(v,{...init,w:500,h:700})
  m=await next('ready');assert(m.resumed);assert.equal(m.active,1);assert.equal(m.tabs.find(t=>t.id===1).title,'Theme')
  await send({type:'select',tab:1})
  await until(()=>v.frames>0,'picture after reconnecting')
  assert.equal(old.frames,frames);assert.equal(await page().evaluate(()=>kept+innerWidth),'yes500')
  console.log('Returning to open tabs after a dropped connection passed.')
  console.log('Feature test passed.')
}finally{await session.close();web.closeAllConnections();web.close()}
