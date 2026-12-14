import {openSites,SiteError} from './sites.mjs'
import http from 'node:http'
import {createHash} from 'node:crypto'
import {readFile} from 'node:fs/promises'
import {fileURLToPath} from 'node:url'
import {resolve} from 'node:path'
import {bundledBrowser, BundleError} from './bundle.mjs'
import {WebSocketServer} from 'ws'
import {BrowserSession} from './browser.mjs'
import {createGate,identify as identifyDevice,startConsole} from './devices.mjs'

const types={html:'text/html',css:'text/css',js:'text/javascript',mjs:'text/javascript',svg:'image/svg+xml',woff2:'font/woff2'}
const assets=new Map()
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
export function createHost({gate=createGate(), identify=identifyDevice, makeSession=ws=>new BrowserSession(ws)}={}){
  const server=http.createServer(async(req,res)=>{
    res.setHeader('X-Content-Type-Options','nosniff')
    res.setHeader('Cache-Control','no-store')
    res.setHeader('Referrer-Policy','no-referrer')
    res.setHeader('Permissions-Policy','camera=(), microphone=(), geolocation=(), display-capture=()')
    res.setHeader('Content-Security-Policy',"default-src 'self'; img-src 'self' data: blob:; object-src 'none'; base-uri 'none'; frame-src https://www.youtube-nocookie.com; frame-ancestors 'none'; form-action 'none'; connect-src 'self' ws://127.0.0.1:* ws://localhost:* wss://*.ts.net:*")
    const pathname=(req.url||'').split('?')[0]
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
  const wss=new WebSocketServer({noServer:true,perMessageDeflate:false,maxPayload:140000})
  let active=0
  server.on('upgrade',(req,socket,head)=>{
    const role=access(req)
    if(req.url!=='/live'||!role){
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');return
    }
    socket.setNoDelay(true)
    wss.handleUpgrade(req,socket,head,ws=>{
      ws.on('error',()=>ws.terminate())
      ws.alive=true
      ws.on('pong',()=>{ws.alive=true})
      let session,checking=false,approved=role==='local',restarting=false
      const timer=setTimeout(()=>{if(!session)ws.close(1008,'Idle')},120000)
      async function restart(wipe,token){
        restarting=true
        const s=session;session=null
        let error
        try{
          if(s)await s.close(wipe)
          if(wipe&&token&&!s?.sites){
            const vault=await openSites(token,{},false)
            try{await vault.erase()}finally{vault.release()}
          }
        }catch(e){
          error=e instanceof SiteError?e.message:wipe?'Couldn’t delete saved data. Try again.':'Couldn’t save site data.'
        }finally{if(s)active--}
        if(ws.readyState===1){ws.send(JSON.stringify({type:'restarted',wipe,error}));ws.close(1000,'Restart')}
      }
      ws.on('close',()=>{
        clearTimeout(timer)
        if(session){const s=session;session=null;active--;s.close().catch(e=>console.error(e instanceof SiteError?e.message:'Couldn’t save site data.'))}
      })
      ws.on('message',(data,isBinary)=>{
        if(restarting)return
        if(isBinary)return ws.close(1003)
        let msg
        try{msg=JSON.parse(data.toString())}catch{return ws.close(1003)}
        if(!msg||typeof msg.type!=='string')return
        if(session){
          if(msg.type==='restart')return restart(msg.wipe===true,msg.sites)
          session.receive(msg);return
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
        if(active>=4){ws.close(1013,'Four sessions already open');return}
        clearTimeout(timer)
        active++
        session=makeSession(ws)
        ws.send(JSON.stringify({type:'starting'}))
        session.starting=session.start(msg)
        session.starting.catch(err=>{
          if(restarting||ws.readyState!==1)return
          const message=err instanceof BundleError||err instanceof SiteError ? err.message : 'The bundled ungoogled-chromium could not start. Run Troubleshoot Web Surfer.bat on the host PC.'
          console.error('Browser startup failed.',err.message.split('\n')[0])
          ws.send(JSON.stringify({type:'fatal',message}))
          ws.close(1011,'Startup failed')
        })
      }
    })
  })
  gate.onRevoke(id=>{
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
  return {gate,server,stop:()=>{for(const client of wss.clients)client.terminate();server.close()}}
}
if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  // Fail before advertising the URL if the portable browser is incomplete.
  try { bundledBrowser() }
  catch (err) { console.error(err.message); process.exit(1) }
  const i=process.argv.indexOf('--port')
  const port=Number(i>0?process.argv[i+1]:process.env.PORT||8787)
  const host=createHost()
  const term=startConsole(host.gate)
  host.server.on('error',e=>{
    console.error(e.code==='EADDRINUSE'?'Port '+port+' is already in use. Check if Web Surfer is running.':e.message)
    process.exitCode=1
  })
  host.server.listen(port,'127.0.0.1',()=>{
    const listeningPort = host.server.address().port
    console.log(`
  Web Surfer

  On this PC     http://127.0.0.1:${listeningPort}
  Private HTTPS  tailscale serve --bg ${listeningPort}

  New devices on your tailnet are asked about here.
  Type “devices” to see or revoke allowed devices.
  Keep this window open. Press Ctrl+C to stop.
`)
  })
  const stop=()=>{term.close();host.stop()}
  process.once('SIGTERM',stop)
  process.once('SIGINT',stop)
}
