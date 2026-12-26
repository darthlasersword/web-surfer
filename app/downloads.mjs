// Files a page downloads, on their way to the viewing device. Chromium saves them to
// the session's temporary folder, then the viewer fetches each one by a private link.
import {randomBytes} from 'node:crypto'
import {createReadStream} from 'node:fs'
import {mkdir,rm,stat,writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {cleanName} from './transfer.mjs'
import {risky} from './threats.mjs'

const quiet=()=>{}
const MAX_ITEMS=100

export class Downloads {
  constructor(transfer,send){
    this.transfer=transfer
    this.send=send
    this.items=new Map()
    this.streams=new Set()
    this.onbegin=quiet
    this.dangerous=()=>false
  }
  async open(browser,page){
    const probe=await page.context().newCDPSession(page)
    const {targetInfo}=await probe.send('Target.getTargetInfo')
    await probe.detach().catch(quiet)
    this.context=targetInfo.browserContextId
    this.dir=join(await this.transfer.folder(),'downloads')
    await mkdir(this.dir,{recursive:true})
    const cdp=this.cdp=await browser.newBrowserCDPSession()
    cdp.on('Browser.downloadWillBegin',e=>this.begin(e))
    cdp.on('Browser.downloadProgress',e=>this.progress(e))
    await cdp.send('Browser.setDownloadBehavior',{behavior:'allowAndName',browserContextId:this.context,downloadPath:this.dir,eventsEnabled:true})
  }
  find(guid){for(const item of this.items.values())if(item.guid===guid)return item}
  add(name){
    const item={id:randomBytes(24).toString('hex'),name:cleanName(name),size:0,total:0,state:'active'}
    this.items.set(item.id,item)
    return item
  }
  begin({guid,frameId,suggestedFilename,url}){
    if([...this.items.values()].filter(i=>i.state==='active').length>=MAX_ITEMS)return this.halt(guid)
    const item=this.add(suggestedFilename||'download')
    item.guid=guid
    item.path=join(this.dir,guid)
    item.risky=risky(item.name)
    if(this.dangerous(String(url).replace(/^blob:/,''))){this.halt(guid);this.fail(item,'danger')}
    this.tell(item)
    this.onbegin(frameId)
  }
  progress({guid,totalBytes,receivedBytes,state}){
    const item=this.find(guid)
    if(!item||item.state!=='active')return
    const {transfer}=this
    transfer.used+=receivedBytes-item.size
    item.size=receivedBytes;item.total=totalBytes
    if(state==='completed')item.state='done'
    else if(state==='canceled')this.fail(item,'failed')
    else if(transfer.used+Math.max(0,totalBytes-receivedBytes)>transfer.limit){
      this.halt(guid)
      this.fail(item,'full')
    }
    this.tell(item)
  }
  halt(guid){this.cdp.send('Browser.cancelDownload',{guid,browserContextId:this.context}).catch(quiet)}
  fail(item,state){
    item.state=state
    this.transfer.used-=item.size
    item.size=0
    if(item.path)rm(item.path,{force:true,maxRetries:4,retryDelay:150}).catch(quiet)
  }
  // Progress arrives many times a second. A few updates are enough to watch.
  tell(item){
    const show=()=>{
      item.timer=null
      const {id,name,size,total,state,risky}=item
      this.send({type:'download',id,name,size,total,state,risky:!!risky})
    }
    clearTimeout(item.timer)
    if(item.state!=='active'||!item.timer&&!item.told){item.told=true;show()}
    else item.timer=setTimeout(show,200)
  }
  // Something Web Surfer made itself, such as a PDF of the page.
  async offer(name,data){
    if(this.transfer.used+data.length>this.transfer.limit)throw Error('No room')
    const item=this.add(name)
    item.path=join(this.dir,item.id)
    await writeFile(item.path,data)
    item.size=item.total=data.length;item.state='done'
    this.transfer.used+=data.length
    this.tell(item)
  }
  cancel(id){
    const item=this.items.get(id)
    if(!item)return
    if(item.state==='active'){this.halt(item.guid);this.fail(item,'cancelled');this.tell(item);return}
    if(item.state==='done')this.fail(item,'removed')
    this.items.delete(id)
  }
  list(){return [...this.items.values()].map(({id,name,size,total,state,risky})=>({id,name,size,total,state,risky:!!risky}))}
  async serve(id,req,res){
    const item=this.items.get(id)
    const info=item?.state==='done'&&await stat(item.path).catch(quiet)
    if(!info){res.writeHead(404);res.end();return}
    const size=info.size,range=/^bytes=(\d+)-(\d*)$/.exec(req.headers.range||'')
    const start=range?Number(range[1]):0,end=range&&range[2]?Math.min(size-1,Number(range[2])):size-1
    const ascii=item.name.replace(/[^\x20-\x7e]|["\\%]/g,'_')
    res.setHeader('Content-Type','application/octet-stream')
    res.setHeader('Content-Disposition','attachment; filename="'+ascii+'"; filename*=UTF-8\'\''+encodeURIComponent(item.name).replace(/['()*]/g,c=>'%'+c.charCodeAt(0).toString(16)))
    res.setHeader('Accept-Ranges','bytes')
    if(range&&(start>end||start>=size)){res.writeHead(416,{'Content-Range':'bytes */'+size});res.end();return}
    res.writeHead(range?206:200,{'Content-Length':size?end-start+1:0,...(range?{'Content-Range':`bytes ${start}-${end}/${size}`}:{})})
    if(req.method==='HEAD'||!size){res.end();return}
    const file=createReadStream(item.path,{start,end})
    this.streams.add(file)
    file.on('close',()=>this.streams.delete(file))
    file.on('error',()=>res.destroy())
    res.on('close',()=>file.destroy())
    file.pipe(res)
  }
  close(){
    for(const item of this.items.values())clearTimeout(item.timer)
    this.items.clear()
    for(const file of this.streams)file.destroy()
  }
}
