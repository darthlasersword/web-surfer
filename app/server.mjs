import {openSites,SiteError} from './sites.mjs'
import http from 'node:http'
import {createHash} from 'node:crypto'
import {readFile} from 'node:fs/promises'
import {fileURLToPath} from 'node:url'
import {resolve} from 'node:path'
import {bundledBrowser, BundleError} from './bundle.mjs'
import {threats} from './threats.mjs'
import {WebSocketServer} from 'ws'
import {BrowserSession} from './browser.mjs'
import {sweep} from './transfer.mjs'
import {createGate,identify as identifyDevice,startConsole} from './devices.mjs'

const types={html:'text/html',css:'text/css',js:'text/javascript',mjs:'text/javascript',svg:'image/svg+xml',woff2:'font/woff2'}
const assets=new Map()
const MAX_SESSIONS=4
// Links and typed addresses carry no origin. This only checks which name was used.
function knownHost(req){
  const host=req.headers.host||''
  return /^(?:localhost|127\.0\.0\.1)(?::\d{1,5})?$/i.test(host)||/^[a-z0-9-]+\.[a-z0-9.-]+\.ts\.net(?::\d{1,5})?$/i.test(host)
}
export function access(req) {
  const host=req.headers.host||''
  const local=/^(?:localhost|127\.0\.0\.1)(?::\d{1,5})?$/i.test(host)
  const tail=/^[a-z0-9-]+\.[a-z0-9.-]+\.ts\.net(?::\d{1,5})?$/i
  const proxy=['x-forwarded-for','forwarded','tailscale-user-login','x-forwarded-proto','x-forwarded-host']
    .some(k=>req.headers[k]!==undefined)
  const origin=req.headers.origin
  if(local&&!proxy&&origin==='http://'+host)return 'local'
  if(origin?.startsWith('https://')&&tail.test(origin.slice(8))&&
    (host===origin.slice(8)||local&&req.headers['tailscale-user-login']))return 'remote'
  return null
}
export function createHost({gate=createGate(), identify=identifyDevice, makeSession=ws=>new BrowserSession(ws), linger=300000}={}){
  // Every open session: {session, ws, device, timer, transfer}. One without a viewer has a timer.
  const live=new Set()
  // Open sessions by their transfer token. Only that session's viewer is told it.
  const transfers=new Map()
  const server=http.createServer(async(req,res)=>{
    res.setHeader('X-Content-Type-Options','nosniff')
    res.setHeader('Cache-Control','no-store')
    res.setHeader('Referrer-Policy','no-referrer')
    res.setHeader('Permissions-Policy','camera=(), microphone=(), geolocation=(), display-capture=()')
    res.setHeader('Content-Security-Policy',"default-src 'self'; img-src 'self' data: blob:; object-src 'none'; base-uri 'none'; frame-src https://www.youtube-nocookie.com; frame-ancestors 'none'; form-action 'none'; connect-src 'self' ws://127.0.0.1:* ws://localhost:* wss://*.ts.net:*")
    const pathname=(req.url||'').split('?')[0]
    if(req.method==='POST'){
      const transfer=access(req)&&transfers.get(req.headers['x-transfer'])
      if(transfer&&pathname==='/upload')return transfer.upload(req,res)
      if(transfer&&pathname==='/picture')return transfer.picture(req,res)
      res.setHeader('Connection','close')
      res.writeHead(403);res.end();return
    }
    if(pathname.startsWith('/download/')){
      // The link itself is the secret: 24 random bytes, told only to the session's viewer.
      const id=pathname.slice(10),site=req.headers['sec-fetch-site']
      const entry=[...live].find(e=>e.session.downloads?.items.has(id))
      if(!['GET','HEAD'].includes(req.method)||!entry||!knownHost(req)||site&&!['same-origin','none'].includes(site)){
        res.writeHead(404);res.end();return
      }
      return entry.session.downloads.serve(id,req,res).catch(()=>res.destroy())
    }
    const file=pathname==='/'?'index.html':pathname.slice(1)
    const type=types[file.split('.').pop()]
    if(!['GET','HEAD'].includes(req.method)||!type||!/^[-\w]+\.[a-z0-9]+$/.test(file)){
      res.writeHead(404);res.end();return
    }
    try{
      // App files don't change while the server runs: read each once, then let viewers reuse their copy.
      let hit=assets.get(file)
      if(!hit){
        const data=await readFile(new URL('./public/'+file,import.meta.url))
        hit={data,etag:'"'+createHash('sha256').update(data).digest('base64url').slice(0,22)+'"'}
        assets.set(file,hit)
      }
      res.setHeader('Cache-Control','no-cache')
      res.setHeader('ETag',hit.etag)
      if(req.headers['if-none-match']===hit.etag){res.writeHead(304);res.end();return}
      res.writeHead(200,{'Content-Type':type,'Content-Length':hit.data.length})
      res.end(req.method==='HEAD'?undefined:hit.data)
    }catch{res.writeHead(404);res.end()}
  })
  // A large file on a slow connection can take longer than the default five minutes.
  server.requestTimeout=0
  const wss=new WebSocketServer({noServer:true,perMessageDeflate:false,maxPayload:140000})
  async function end(entry,wipe=false){
    if(!live.delete(entry))return
    clearTimeout(entry.timer)
    transfers.delete(entry.session.transfer?.token)
    // Its processes still count until they are gone.
    closing.add(entry)
    try{await entry.session.close(wipe)}
    finally{closing.delete(entry)}
  }
  const closing=new Set()
  const complain=e=>console.error(e instanceof SiteError?e.message:'Couldn’t save site data.')
  // A phone that locks or changes networks drops its connection. Keep its tabs for a while.
  function park(entry){
    entry.ws=null
    if(!entry.session.detach||!entry.started)return end(entry).catch(complain)
    entry.session.detach()
    entry.parked=Date.now()
    entry.timer=setTimeout(()=>end(entry).catch(complain),linger)
    entry.timer.unref?.()
  }
  server.on('upgrade',(req,socket,head)=>{
    const role=access(req)
    if((req.url!=='/live'&&req.url!=='/video')||!role){
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');return
    }
    socket.setNoDelay(true)
    if(req.url==='/video'){
      wss.handleUpgrade(req,socket,head,ws=>{
        ws.on('error',()=>ws.terminate())
        ws.alive=true
        ws.on('pong',()=>{ws.alive=true})
        let bound=null
        const guard=setTimeout(()=>{if(!bound)ws.close(1008,'Idle')},15000)
        ws.on('close',()=>{
          clearTimeout(guard)
          if(bound?.session.detachVideo)bound.session.detachVideo(ws)
          bound=null
        })
        ws.on('message',(data,isBinary)=>{
          if(isBinary){
            // The viewer has a picture: [its kind, tab:u32, serial:u32], where 65 is any complete image.
            if(bound&&data.length===9&&[65,72,83].includes(data[0])){
              bound.session.receive({type:'ack',kind:String.fromCharCode(data[0]),tab:data.readUInt32BE(1),serial:data.readUInt32BE(5)})
            }
            return
          }
          let msg
          try{msg=JSON.parse(data.toString())}catch{return ws.close(1003)}
          if(!msg||typeof msg.type!=='string')return
          if(msg.type==='ping'){if(ws.readyState===1)ws.send('{"type":"pong"}');return}
          if(bound){
            if(msg.type==='ack')bound.session.receive(msg)
            return
          }
          if(msg.type!=='video'||typeof msg.resume!=='string'||msg.resume.length<40)return ws.close(1008,'Invalid')
          const attach=deviceId=>{
            const hit=[...live].find(e=>e.session.resume===msg.resume&&e.device===deviceId&&e.ws)
            if(!hit||!hit.session.attachVideo){ws.close(1008,'No session');return}
            clearTimeout(guard)
            ws.device=deviceId
            bound=hit
            hit.session.attachVideo(ws)
            if(ws.readyState===1)ws.send('{"type":"videoReady"}')
          }
          if(role==='local')attach(undefined)
          else identify(req,{}).then(d=>{
            if(!gate.allowed(d.id)){ws.close(1008,'Not allowed');return}
            attach(d.id)
          },()=>ws.close(1011,'Device check failed'))
        })
      })
      return
    }
    wss.handleUpgrade(req,socket,head,ws=>{
      ws.on('error',()=>ws.terminate())
      ws.alive=true
      ws.on('pong',()=>{ws.alive=true})
      let entry,checking=false,approved=role==='local',restarting=false
      const timer=setTimeout(()=>{if(!entry)ws.close(1008,'Idle')},120000)
      const mine=()=>entry?.ws===ws
      async function restart(wipe,token){
        restarting=true
        const e=entry;entry=null
        let error
        try{
          if(e)await end(e,wipe)
          if(wipe&&token&&!e?.session.sites){
            const vault=await openSites(token,{},false)
            try{await vault.erase()}finally{vault.release()}
          }
        }catch(e){
          error=e instanceof SiteError?e.message:wipe?'Couldn’t delete saved data. Try again.':'Couldn’t save site data.'
        }
        if(ws.readyState===1){ws.send(JSON.stringify({type:'restarted',wipe,error}));ws.close(1000,'Restart')}
      }
      ws.on('close',()=>{
        clearTimeout(timer)
        if(mine())park(entry)
        entry=null
      })
      ws.on('message',(data,isBinary)=>{
        if(isBinary)return ws.close(1003)
        let msg
        try{msg=JSON.parse(data.toString())}catch{return ws.close(1003)}
        if(!msg||typeof msg.type!=='string')return
        // Lets the viewer notice a connection that died without closing.
        if(msg.type==='ping'){if(ws.readyState===1)ws.send('{"type":"pong"}');return}
        if(restarting)return
        if(entry){
          if(!mine())return
          if(msg.type==='restart')return restart(msg.wipe===true,msg.sites)
          if(msg.type==='end'){const e=entry;entry=null;end(e).catch(complain);ws.close(1000,'Ended');return}
          entry.session.receive(msg);return
        }
        if(msg.type==='restart'){ws.send(JSON.stringify({type:'restarted'}));ws.close(1000,'Restart');return}
        if(msg.type!=='hello')return
        if(!approved){
          // Remote devices wait for a yes in the host window. Approved ones are remembered.
          if(checking)return
          checking=true
          identify(req,msg.device&&typeof msg.device==='object'?msg.device:{}).then(async device=>{
            if(!gate.allowed(device.id)&&ws.readyState===1){clearTimeout(timer);ws.send(JSON.stringify({type:'auth',waiting:true}))}
            const ok=await gate.request(device)
            checking=false
            if(ws.readyState!==1)return
            if(!ok){ws.send(JSON.stringify({type:'auth',denied:true}));ws.close(1008,'Not allowed');return}
            approved=true;ws.device=device.id
            begin(msg)
          },()=>{checking=false;ws.close(1011,'Device check failed')})
          return
        }
        begin(msg)
      })
      function begin(msg){
        if(msg.wipe===true)return restart(true,msg.sites)
        // Only the device that started a session can return to it.
        const known=typeof msg.resume==='string'&&msg.resume.length>40&&
          [...live].find(e=>e.session.resume===msg.resume&&e.device===ws.device&&e.started)
        if(known){
          clearTimeout(timer);clearTimeout(known.timer)
          const old=known.ws
          known.ws=ws;known.timer=null;entry=known
          if(old){
            // Usually a dead connection the host hasn't noticed yet.
            known.session.detach()
            if(old.readyState===1)old.send(JSON.stringify({type:'moved'}))
            old.close(1000,'Moved')
          }
          ws.send(JSON.stringify({type:'starting'}))
          known.session.attach(ws,msg)
          return
        }
        if(live.size+closing.size>=MAX_SESSIONS){
          const waiting=[...live].filter(e=>!e.ws).sort((a,b)=>a.parked-b.parked)[0]
          if(!waiting){ws.close(1013,'Four sessions already open');return}
          // Someone is here now. Close the session that has been left the longest.
          end(waiting).catch(complain)
        }
        clearTimeout(timer)
        const session=makeSession(ws)
        const mineNow=entry={session,ws,device:ws.device,timer:null,started:false}
        live.add(entry)
        if(session.transfer)transfers.set(session.transfer.token,session.transfer)
        session.onexit=()=>end(mineNow).catch(complain)
        ws.send(JSON.stringify({type:'starting'}))
        session.starting=session.start(msg)
        session.starting.then(()=>{mineNow.started=true},err=>{
          if(restarting||ws.readyState!==1)return
          const message=err instanceof BundleError||err instanceof SiteError ? err.message : 'The bundled Thorium browser could not start. Run Troubleshoot Web Surfer.bat on the host PC.'
          console.error('Browser startup failed.',err.message.split('\n')[0])
          ws.send(JSON.stringify({type:'fatal',message}))
          ws.close(1011,'Startup failed')
        })
      }
    })
  })
  gate.onRevoke(id=>{
    for(const entry of [...live])if(entry.device===id){entry.ws=null;end(entry).catch(complain)}
    for(const ws of wss.clients)if(ws.device===id){ws.send(JSON.stringify({type:'auth',revoked:true}));ws.close(1008,'Access revoked')}
  })
  const ping=setInterval(()=>{
    for(const ws of wss.clients){
      if(!ws.alive)ws.terminate()
      else{ws.alive=false;ws.ping()}
    }
  },25000)
  ping.unref()
  server.on('close',()=>clearInterval(ping))
  return {gate,server,live,stop:async()=>{
    server.close()
    const all=[...live]
    for(const entry of all)entry.ws=null
    const done=Promise.allSettled(all.map(entry=>end(entry).catch(complain)))
    for(const client of wss.clients)client.terminate()
    await done
  }}
}
if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  // Fail before advertising the URL if the portable browser is incomplete.
  try { bundledBrowser() }
  catch (err) { console.error(err.message); process.exit(1) }
  const i=process.argv.indexOf('--port')
  const port=Number(i>0?process.argv[i+1]:process.env.PORT||8787)
  sweep()
  threats.keep()
  const host=createHost()
  const term=startConsole(host.gate)
  host.server.on('error',e=>{
    console.error(e.code==='EADDRINUSE'?'Port '+port+' is already in use. Web Surfer may already be running in another window.':e.message)
    process.exitCode=1
  })
  host.server.listen(port,'127.0.0.1',()=>{
    const listeningPort = host.server.address().port
    console.log(`
  Web Surfer

  On this PC     http://127.0.0.1:${listeningPort}
  Private HTTPS  tailscale serve --bg ${listeningPort}

  New devices on your tailnet are asked about here.
  Keep this window open while you use Web Surfer.

  devices  See or revoke allowed devices
  exit     Stop Web Surfer
`)
    term.start()
  })
  let stopping=false
  const stop=async()=>{
    if(stopping)return
    stopping=true
    term.close()
    await host.stop()
    process.exit()
  }
  // Closing the window arrives as SIGHUP. Windows allows a few seconds to save and clean up.
  for(const signal of ['SIGTERM','SIGINT','SIGHUP','SIGBREAK'])process.on(signal,stop)
}
