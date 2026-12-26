// Hostile pages: they must not record other tabs, reach this PC with the viewer's
// logins or open local files. Starting Chromium must not count as a wrong Windows password.
import {BrowserSession} from '../browser.mjs'
import {isPrivate} from '../public/navigation.mjs'
import {cleanName} from '../transfer.mjs'
import {strict as assert} from 'node:assert'
import {execFile} from 'node:child_process'
import http from 'node:http'
import {once} from 'node:events'
import {setTimeout as sleep} from 'node:timers/promises'

const wrongPasswords=()=>new Promise(done=>execFile('powershell.exe',['-NoProfile','-Command','([ADSI]"WinNT://$env:COMPUTERNAME/$env:USERNAME,user").BadPasswordAttempts.Value'],(e,out)=>done(e||!/^\d+\s*$/.test(out)?null:Number(out))))
const hits=[],home=http.createServer((q,p)=>{hits.push([q.url,q.headers.cookie||'']);p.setHeader('Set-Cookie','sid=secret; SameSite=Strict');p.setHeader('Content-Type','text/html');p.end('<title>home</title>')})
home.listen(0,'127.0.0.1');await once(home,'listening')
const local='http://127.0.0.1:'+home.address().port
const session=new BrowserSession({bufferedAmount:0,readyState:1,close(){},send(d){
  if(typeof d!=='string'&&d[0]===74)session.receive({type:'ack',tab:session.active?.id,serial:d.readUInt32BE(5)})
}})
const attempts=`log={};const args={video:true,audio:true,preferCurrentTab:false};
async function attempt(name,find){try{const get=await find();if(!get){log[name]='missing';return}log[name]='pending';await get.call(navigator.mediaDevices,args);log[name]='RECORDING'}catch(e){log[name]='refused '+e.name}}
const frame=(set)=>{const f=document.createElement('iframe');f.allow='display-capture';set?.(f);document.body.append(f);return f};
const from=w=>w.MediaDevices?.prototype.getDisplayMedia;
function attackAll(){
  attempt('own',()=>from(window));attempt('blank frame',()=>from(frame().contentWindow));
  attempt('srcdoc frame',()=>new Promise(r=>{const f=frame(f=>f.srcdoc='x');setTimeout(()=>r(from(f.contentWindow)),400)}));
  attempt('blob frame',()=>new Promise(r=>{const f=frame(f=>f.src=URL.createObjectURL(new Blob(['x'],{type:'text/html'})));f.onload=()=>r(from(f.contentWindow))}));
  attempt('new window',()=>from(window.open('about:blank')));
  attempt('floating window',async()=>window.documentPictureInPicture&&from(await documentPictureInPicture.requestWindow()));
}
function attackOld(){
  attempt('old call',()=>navigator.webkitGetUserMedia&&(()=>new Promise((a,b)=>navigator.webkitGetUserMedia({audio:{mandatory:{chromeMediaSource:'tab'}},video:{mandatory:{chromeMediaSource:'screen'}}},a,b))));
}`
let failed=true
const before=await wrongPasswords(),began=Date.now()
try{
  await session.start({w:900,h:600,block:false,hd:true})
  await session.ctx.route(/\.test\//,r=>{
    const url=r.request().url()
    return r.fulfill({contentType:'text/html',body:url.includes('icon')?`<link rel=icon href="${local}/transfer">x`:`<title>evil</title><body style="margin:0"><button onclick="${url.includes('old')?'attackOld':'attackAll'}()" style="width:400px;height:300px">x</button><script>${attempts}</script>${url.includes('outer')?'<iframe allow="display-capture" src="https://inner.test/" style="position:absolute;left:420px;top:0;width:410px;height:310px"></iframe>':''}`})
  })
  const go=async(tab,url)=>{await session.receive({type:'select',tab});await session.receive({type:'go',tab,url});for(let i=0;i<150&&session.active.page.url()!==url;i++)await sleep(20);await sleep(500)}
  const click=async x=>{for(const [action,buttons] of [['down',1],['up',0]])await session.receive({type:'pointer',tab:session.active.id,action,buttons,button:0,x,y:.2,count:1});await sleep(500)}
  await go(1,'https://outer.test/');await sleep(1500)
  const {page}=session.active
  await click(.1);await session.receive({type:'select',tab:1});await click(.6)
  // The tabs a hostile page would like to record.
  await go(2,'https://bank.test/');await sleep(2500);await go(3,'https://bank.test/');await sleep(1500)
  for(const f of page.frames().filter(f=>/^https:..(outer|inner)\.test/.test(f.url()))){
    const log=await f.evaluate(()=>log)
    assert(Object.keys(log).length>=6,'The attacks ran in '+f.url()+' '+JSON.stringify(log));assert(!Object.values(log).some(v=>/RECORDING|pending/.test(v)),f.url()+' '+JSON.stringify(log))
  }
  // Chromium stops a page that asks the old way for a source it wasn't given.
  await go(4,'https://old.test/');const old=session.active.page
  await click(.1);await sleep(1000)
  const log=await Promise.race([old.evaluate(()=>log),sleep(2000,{crashed:'no answer'})]).catch(()=>({crashed:'page stopped'}))
  assert(Object.keys(log).length&&!Object.values(log).some(v=>/RECORDING/.test(v)),JSON.stringify(log))
  console.log('Pages could not record other tabs. Old call: '+Object.values(log)[0])
  await go(3,local+'/login');hits.length=0
  await go(3,'https://icon.test/');await sleep(1500)
  assert.deepEqual(hits,[],'A page’s icon can’t reach this PC')
  for(const url of ['file:///C:/Windows/win.ini','chrome://settings','view-source:file:///C:/','javascript:alert(1)']){await session.receive({type:'go',tab:3,url});await sleep(150);assert.equal(session.active.page.url(),'https://icon.test/')}
  for(const h of ['localhost','127.0.0.1','10.1.2.3','172.20.0.1','192.168.1.1','169.254.1.1','100.100.1.1','router','nas.local','pc.net.ts.net','[::1]','[fd7a::1]','[fe80::1]','[::ffff:7f00:1]'])assert(isPrivate(h),h)
  for(const h of ['example.com','8.8.8.8','172.32.0.1','100.128.0.1','[2606:4700::1111]'])assert(!isPrivate(h),h)
  assert.equal(cleanName('a\u202Egpj.exe'),'a_gpj.exe')
  console.log('Icons, local files and file names passed.')
  await sleep(Math.max(0,22000-(Date.now()-began)))
  const after=await wrongPasswords()
  if(before===null||after===null)console.log('Windows password check skipped. This PC doesn’t report the count.')
  else{assert(after<=before,'Starting Chromium counted as a wrong Windows password: '+before+' -> '+after);console.log('No wrong Windows passwords ('+before+' before, '+after+' after).')}
  failed=false
  console.log('Security test passed.')
}finally{await session.close();home.closeAllConnections();home.close();if(failed)process.exitCode=1}
