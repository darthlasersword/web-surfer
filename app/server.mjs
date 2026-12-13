import {openSites,SiteError} from './sites.mjs'
import http from 'node:http'
import {randomBytes,randomInt,createHmac,createHash,timingSafeEqual} from 'node:crypto'
import {readFile} from 'node:fs/promises'
import {fileURLToPath} from 'node:url'
import {resolve} from 'node:path'
import {bundledBrowser, BundleError} from './bundle.mjs'
import {WebSocketServer} from 'ws'
import {BrowserSession} from './browser.mjs'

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
function equal(a,b){
  if(typeof a!=='string'||a.length>100)return false
  const x=Buffer.from(a.trim()),y=Buffer.from(b)
  return x.length===y.length&&timingSafeEqual(x,y)
}
export function createHost({key, makeSession=ws=>new BrowserSession(ws)}={}){
  const pool=`acorn air apple apron arch arrow art ash atom aunt baby bag ball band bank bark barn beach bean bear bell
    belt bench berry bike bird black blade block bloom blue boat bolt book boot bowl box bread brick bridge
    bright brown brush bus cabin cake calm camel camp candy cap car card castle cat cave chair chalk charm
    cherry chick child choir city clear clock cloud coast coat coin cold color cool coral corn count cow crane
    cream creek crown cup curl dance date dawn day deer desk dish dock dog door dove drum duck dust eagle earth
    east egg eight elm face fall farm fence fern field film fire fish five flag flame float floor flour flower
    flute fog fork four fox frog fruit game garden gate gift glass glove gold goose grape grass gray green guide
    hail hand happy hat heart hen hill hilltop home honey horn horse hour house ice ink jam jar jet juice key
    kind king kite kitten lake lamp land leaf lemon light lime lion log lunch map melon milk mint mist moon
    mouse nest net night nine noon north nose nut oak ocean oil olive one orange otter owl page paint palm panda
    paper park path peach pear pen photo piano pie pine pink plain plane plant plate plum pond pool porch port
    puppy queen rabbit radio rain rainbow red rice ride ring river road rock roof rope rose round rug sail salt
    sand scarf sea seed seven shark sheep shell ship shirt shoe shop silver six skirt sky smile smoke snow soap
    sock sofa soft song soup south spoon spring square stamp star stone store storm summer sun table tea ten
    tent three tiger time toast tool tower town trail train tree tune two valley vest wall warm water wave west
    whale wheel white wind window wing winter wood wool yard yellow zebra zero`.split(/\s+/)
  key=key||Array.from({length:4},()=>pool.splice(randomInt(pool.length),1)[0]).join(' ')
  const secret=randomBytes(32), failures=new Map()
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
    const resume=role==='remote'?createHmac('sha256',secret).update(req.headers.origin+'|'+(req.headers['tailscale-user-login']||'')).digest('base64url'):undefined
    socket.setNoDelay(true)
    wss.handleUpgrade(req,socket,head,ws=>{
      ws.on('error',()=>ws.terminate())
      ws.alive=true
      ws.on('pong',()=>{ws.alive=true})
      let session,attempts=0,restarting=false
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
        if(ws.readyState===1){ws.send(JSON.stringify({type:'restarted',wipe,error,resume}));ws.close(1000,'Restart')}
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
        const phrase=typeof msg.key==='string'?msg.key.toLowerCase().trim().replace(/\s+/g,' '):''
        if(role==='remote'&&!equal(msg.resume,resume)){
          // Limit word guesses across reconnects without blocking remembered browsers.
          const misses=failures.get(resume)||0
          if(misses>=8||!equal(phrase,key)){
            if(phrase&&!misses)setTimeout(()=>failures.delete(resume),30000).unref()
            if(phrase&&misses<8)failures.set(resume,misses+1)
            ws.send(JSON.stringify({type:'auth',bad:!!phrase,limited:misses>=8}))
            if(++attempts>6)ws.close(1008,'Too many attempts')
            return
          }
        }
        if(msg.wipe===true)return restart(true,msg.sites)
        if(active>=4){ws.close(1013,'Four sessions already open');return}
        clearTimeout(timer)
        active++
        session=makeSession(ws)
        ws.send(JSON.stringify({type:'starting',resume}))
        session.starting=session.start(msg)
        session.starting.catch(err=>{
          if(restarting||ws.readyState!==1)return
          const message=err instanceof BundleError||err instanceof SiteError ? err.message : 'The bundled ungoogled-chromium could not start. Run Troubleshoot Web Surfer.bat on the host PC.'
          console.error('Browser startup failed.',err.message.split('\n')[0])
          ws.send(JSON.stringify({type:'fatal',message}))
          ws.close(1011,'Startup failed')
        })
      })
    })
  })
  const ping=setInterval(()=>{
    for(const ws of wss.clients){
      if(!ws.alive)ws.terminate()
      else{ws.alive=false;ws.ping()}
    }
  },25000)
  ping.unref()
  server.on('close',()=>clearInterval(ping))
  return {key,server,stop:()=>{for(const client of wss.clients)client.terminate();server.close()}}
}
if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  // Fail before advertising the URL if the portable browser is incomplete.
  try { bundledBrowser() }
  catch (err) { console.error(err.message); process.exit(1) }
  const i=process.argv.indexOf('--port')
  const port=Number(i>0?process.argv[i+1]:process.env.PORT||8787)
  const host=createHost()
  host.server.on('error',e=>{
    console.error(e.code==='EADDRINUSE'?'Port '+port+' is already in use. Check if Web Surfer is running.':e.message)
    process.exitCode=1
  })
  host.server.listen(port,'127.0.0.1',()=>{
    const listeningPort = host.server.address().port
    console.log(`
  Web Surfer

  On this PC     http://127.0.0.1:${listeningPort}
  Remote key     ${host.key}
  Private HTTPS  tailscale serve --bg ${listeningPort}

  Keep this window open. Press Ctrl+C to stop.
`)
  })
  process.once('SIGTERM',host.stop)
  process.once('SIGINT',host.stop)
}
