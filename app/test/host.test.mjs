import {test} from 'node:test'
import assert from 'node:assert/strict'
import {once} from 'node:events'
import {WebSocket} from 'ws'
import {address,size} from '../public/navigation.mjs'
import {createHost,access} from '../server.mjs'
import {createGate,startConsole} from '../devices.mjs'
import {PassThrough} from 'node:stream'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {rmSync} from 'node:fs'

test('Search, bare domains, ports and entered paths',()=>{
  assert.equal(address(' hello world '),'https://www.google.com/search?q=hello%20world')
  assert.equal(address('google.com'),'https://google.com/')
  assert.equal(address('localhost:3000/hello'),'http://localhost:3000/hello')
  assert.equal(address('https://www.youtube.com/watch?v=a&b=2'),'https://www.youtube.com/watch?v=a&b=2')
  assert.equal(address('http://a/b c'),'http://a/b%20c')
  assert.equal(address('old town rd. music'),'https://www.google.com/search?q=old%20town%20rd.%20music')
})
test('Reject unsafe protocols and embedded credentials',()=>{
  for(const s of ['file:///etc/shells','data:text/html,hello','javascript:alert(1)','chrome://version','http://user:pass@example.com',''])assert.equal(address(s),'')
  assert.equal(address('just words',false),'')
})
test('Normalizes the stream dimensions to even pixels',()=>{
  assert.deepEqual(size(3840,2160),{width:1920,height:1080})
  assert.deepEqual(size(391,801),{width:392,height:802})
  assert.deepEqual(size(0,0),{width:1280,height:720})
  assert.deepEqual(size(1920,1080,1280),{width:1280,height:720})
})
test('Requires the exact local origin or an HTTPS tailnet origin',()=>{
  const grant=(host,origin,headers={})=>access({headers:{host,origin,...headers}})
  const local='127.0.0.1:8787',remote='pc.tail123.ts.net'
  assert.equal(grant(local,'http://'+local),'local')
  assert.equal(grant(local,'https://attacker.test'),null)
  assert.equal(grant(local,'http://'+local,{'x-forwarded-for':'100.65.0.1'}),null)
  assert.equal(grant(remote,'https://'+remote),'remote')
  assert.equal(grant(local,'https://'+remote,{'tailscale-user-login':'guest'}),'remote')
  assert.equal(grant(remote,'http://'+remote),null)
  assert.equal(grant('bad.ts.net.evil','https://bad.ts.net.evil'),null)
  assert.equal(grant('example.org','http://example.org'),null)
})
test('Static files and live sockets share a port, remote devices approved before launching a browser',async t=>{
  let created=0,ended=0,asked=0
  const gate=createGate({file:join(tmpdir(),'web-surfer-test-devices-'+process.pid+'.json'),ask:async d=>{asked++;return d.ip==='100.64.0.2'}})
  const app=createHost({gate,identify:async req=>{const ip=String(req.headers['x-forwarded-for']||'');return {id:'ip:'+ip,ip}},makeSession:ws=>{
    created++
    return {
      async start(){ws.send('{"type":"ready"}')},
      receive(m){ws.send(JSON.stringify(m))},
      async close(){ended++}
    }
  }})
  t.after(()=>{app.stop();rmSync(join(tmpdir(),'web-surfer-test-devices-'+process.pid+'.json'),{force:true})})
  app.server.listen(0,'127.0.0.1')
  await once(app.server,'listening')
  const origin='http://127.0.0.1:'+app.server.address().port
  const site=await fetch(origin)
  assert.equal(site.status,200)
  const html=await site.text()
  assert.match(html,/<title>Web Surfer Ultra<\/title>/)
  assert.match(html,/id="tabs" role="tablist"/)
  assert.match(html,/id="newTab"/)
  const ids=[...html.matchAll(/ id="([^"]+)"/g)].map(m=>m[1])
  assert.deepEqual(ids.filter((id,i)=>ids.indexOf(id)!==i),[],'Every id is used once')
  assert.match(html,/value="safe">Compatibility/)
  assert.match(html,/id="device"/)
  assert.match(site.headers.get('content-security-policy'),/frame-src https:\/\/www.youtube-nocookie.com;/)
  assert.match(site.headers.get('content-security-policy'),/frame-ancestors 'none'/)
  for(const path of ['/server.mjs','/package.json','/invalid','/test/browser.mjs']){
    assert.equal((await fetch(origin+path)).status,404)
  }
  const endpoint=origin.replace('http:','ws:')+'/live'
  const reject=new WebSocket(endpoint,{origin:'https://other.test'})
  const [err]=await once(reject,'error')
  assert.match(err.message,/403/)
  const remote=ip=>new WebSocket(endpoint,{origin:'https://pc.tail123.ts.net',headers:{Host:'pc.tail123.ts.net','X-Forwarded-For':ip}})
  const replies=async(ws,count)=>{
    const out=[]
    await new Promise(done=>ws.on('message',d=>{out.push(JSON.parse(d));if(out.length===count)done()}))
    return out
  }
  let ws=remote('100.64.0.1')
  await once(ws,'open')
  let next=replies(ws,2)
  ws.send(JSON.stringify({type:'hello'}))
  assert.deepEqual((await next).map(m=>m.waiting||m.denied),[true,true])
  assert.equal(created,0)
  ws=remote('100.64.0.2')
  await once(ws,'open')
  next=replies(ws,2)
  ws.send(JSON.stringify({type:'hello'}))
  assert.deepEqual((await next).slice(0,2).map(m=>m.type),['auth','starting'])
  assert.equal(created,1)
  ws.close()
  await once(ws,'close')
  await new Promise(resolve=>setTimeout(resolve,30))
  assert.equal(ended,1)
  ws=remote('100.64.0.2')
  await once(ws,'open')
  next=replies(ws,1)
  ws.send(JSON.stringify({type:'hello'}))
  assert.equal((await next)[0].type,'starting')
  assert.equal(asked,2)
  next=once(ws,'close')
  gate.revoke(0)
  assert.equal((await next)[0],1008)
})
test('A viewer can check that the connection is still alive',async t=>{
  const app=createHost()
  t.after(()=>app.stop())
  app.server.listen(0,'127.0.0.1')
  await once(app.server,'listening')
  const host='127.0.0.1:'+app.server.address().port
  const ws=new WebSocket('ws://'+host+'/live',{origin:'http://'+host})
  await once(ws,'open')
  ws.send('{"type":"ping"}')
  assert.equal(String((await once(ws,'message'))[0]),'{"type":"pong"}')
  ws.close()
})
test('The host window keeps its prompt, asks about devices and exits',async t=>{
  const input=Object.assign(new PassThrough(),{isTTY:true,setRawMode(){}}),output=Object.assign(new PassThrough(),{isTTY:true,columns:100})
  let text=''
  output.on('data',d=>text+=d)
  const type=async keys=>{text='';input.write(keys);await new Promise(r=>setTimeout(r,20));return text.replace(/\x1b\[[\d;]*[A-Za-z]/g,'')}
  const gate=createGate({file:join(tmpdir(),'web-surfer-test-console-'+process.pid+'.json')})
  const term=startConsole(gate,{input,output})
  t.after(()=>{term.close();rmSync(join(tmpdir(),'web-surfer-test-console-'+process.pid+'.json'),{force:true})})
  term.start()
  assert.match(await type(''),/^(> )?$/)
  assert.match(await type('hello\r'),/exit +Stop Web Surfer[\s\S]*\n> $/)
  assert.match(await type('\r'),/\n> $/)
  assert.match(await type('devices\r'),/No devices are allowed yet[\s\S]*\n> $/)
  await type('half typed')
  text=''
  const answer=gate.request({id:'ip:1',ip:'100.64.0.9',name:'phone'})
  await new Promise(r=>setTimeout(r,20))
  assert.match(text.replace(/\x1b\[[\d;]*[A-Za-z]/g,''),/phone[\s\S]*Allow it\? \(y\/n\): $/)
  assert.match(await type('maybe\r'),/Allow it\? \(y\/n\): $/)
  assert.match(await type('y\r'),/Allowed\.[\s\S]*\n> $/)
  assert.equal(await answer,true)
  let stopped=0
  const stop=()=>stopped++
  process.once('SIGINT',stop)
  await type('exit\r')
  process.removeListener('SIGINT',stop)
  assert.equal(stopped,1)
})
test('Direct YouTube mode accepts only normal YouTube IDs and hostnames',async()=>{
  const {youtubeId}=await import('../public/navigation.mjs')
  const id='jNQXAC9IVRw'
  for(const url of ['https://www.youtube.com/watch?v='+id,'https://youtu.be/'+id,'https://m.youtube.com/shorts/'+id,'https://www.youtube-nocookie.com/embed/'+id,'https://youtube.com/live/'+id]){
    assert.equal(youtubeId(url),id)
  }
  for(const url of ['https://youtube.com.evil/watch?v='+id,'https://youtube.com/watch?v=bad','file://youtube.com/watch?v='+id,'https://user@youtube.com/watch?v='+id]){
    assert.equal(youtubeId(url),'')
  }
})

test('Restart ignores extra handshakes until cleanup finishes',async t=>{
  let starts=0,stops=0
  const app=createHost({makeSession:()=>({
    async start(){starts++},
    async close(){stops++;await new Promise(r=>setTimeout(r,60))},
    receive(){}
  })})
  t.after(()=>{app.stop();rmSync(join(tmpdir(),'web-surfer-test-devices-'+process.pid+'.json'),{force:true})})
  app.server.listen(0,'127.0.0.1')
  await once(app.server,'listening')
  const host='127.0.0.1:'+app.server.address().port
  const ws=new WebSocket('ws://'+host+'/live',{origin:'http://'+host})
  await once(ws,'open')
  const closed=once(ws,'close')
  for(const type of ['hello','restart','hello'])ws.send(JSON.stringify({type}))
  await closed
  assert.equal(starts,1)
  assert.equal(stops,1)
})

test('Balanced and High forward immediately, keeping only the latest frame under load',async()=>{
  const {Display,profiles}=await import('../display.mjs')
  for(const profile of [profiles.auto,profiles.clear]){
    const sent=[]
    const d=new Display({cdp:{on(){}},foreground:true,owner:{profile,ws:{readyState:1,bufferedAmount:0}},packet:(_,v)=>sent.push(v)})
    d.running=true
    for(let i=1;i<=6;i++)d.queue(i)
    assert.deepEqual(sent,[1,2,3,4])
    d.ack(1)
    assert.deepEqual(sent,[1,2,3,4,6])
    assert.equal(d.delivery,null)
  }
})

test('A slow decoder skips stale images and acknowledges each frame once',async()=>{
  const {Player}=await import('../public/player.mjs')
  const drawn=[],acks=[]
  const player=new Player({getContext:()=>({drawImage:img=>drawn.push(img.id)})},m=>acks.push(m.serial))
  player.decode=async blob=>({id:new Uint8Array(await blob.arrayBuffer())[0],width:2,height:2})
  for(let i=1;i<=3;i++)player.packet(Uint8Array.of(74,0,0,0,1,0,0,0,i,0,0,0,0,i).buffer,1)
  await new Promise(resolve=>setImmediate(resolve))
  assert.deepEqual(drawn,[1,3])
  assert.deepEqual(acks.sort(),[1,2,3])
})

test('Moving pictures get lighter when they queue up, recover slowly, and never change the page size',async()=>{
  const {Display}=await import('../display.mjs')
  const viewport={width:1080,height:2160},casts=[]
  const owner={hd:true,target:1080,viewport,profile:{jpeg:82},ws:{bufferedAmount:0}}
  const d=new Display({owner,cdp:{on(){},async send(m,p){if(m==='Page.startScreencast')casts.push(p.maxWidth)}}})
  d.running=true
  d.motion()
  let now=0
  const feed=(count,late)=>{for(let i=0;i<count;i++)d.measure(now+=33,typeof late==='function'?late(i):late)}
  feed(60,i=>i===5);assert.equal(owner.target,1080,'one late picture is not a trend')
  const drop=()=>{const from=owner.target;for(let i=0;i<60&&owner.target===from;i++)feed(1,true)}
  drop();assert.equal(owner.target,720)
  drop();assert.equal(owner.target,480)
  feed(60,false);assert.equal(owner.target,480,'two good seconds are not enough to step up')
  feed(150,false);assert.equal(owner.target,720)
  drop();assert.equal(owner.target,480)
  feed(250,false);assert.equal(owner.target,480,'waits longer after a failed step up')
  assert.deepEqual(casts,[1080,720,480,720,480])
  assert.deepEqual(owner.viewport,viewport)
  await new Promise(r=>setTimeout(r,320))
  assert.equal(casts.at(-1),1080,'a page that stops moving is sharp again')
  await d.stop()
})
