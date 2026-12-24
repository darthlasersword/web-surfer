// Files on their way from the viewing device to a page, and the last image copied from one.
// Everything here belongs to one session. It is deleted when that session ends.
import {randomBytes} from 'node:crypto'
import {createWriteStream} from 'node:fs'
import {mkdir,mkdtemp,readdir,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {dirname,extname,join} from 'node:path'
import {Transform} from 'node:stream'
import {pipeline} from 'node:stream/promises'

const prefix='web-surfer-files-'
export const LIMIT=4*1024**3
const quiet=()=>{}
const remove=path=>rm(path,{recursive:true,force:true,maxRetries:4,retryDelay:150}).catch(quiet)

// Names come from another device. Keep them to one safe Windows path segment.
export function cleanName(value){
  let name=String(value).toWellFormed().replace(/[<>:"/\\|?*\x00-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g,'_').replace(/[. ]+$/,'').trimStart()
  if(!name)name='file'
  if(/^(con|prn|aux|nul|conin\$|conout\$|com[\d¹²³]|lpt[\d¹²³])\s*(\.|$)/i.test(name))name='_'+name
  if(name.length>120){
    const ext=extname(name).slice(0,20)
    name=name.slice(0,120-ext.length)+ext
  }
  return name
}

// Closing the host window can skip cleanup, so clear what a finished host left behind.
export async function sweep(){
  for(const name of await readdir(tmpdir()).catch(()=>[])){
    const pid=Number(name.match(/^web-surfer-files-(\d+)-/)?.[1])
    if(!pid||pid===process.pid)continue
    try{process.kill(pid,0)}catch(e){if(e.code==='ESRCH')await remove(join(tmpdir(),name))}
  }
}

export class Transfers {
  constructor(limit=LIMIT){
    this.token=randomBytes(24).toString('hex')
    this.limit=limit
    this.used=0
    this.batches=new Map()
    this.running=new Map()
    this.closed=false
  }
  folder(){return this.dir??=mkdtemp(join(tmpdir(),prefix+process.pid+'-'))}
  // One request carries one file. The body is the file itself.
  async upload(req,res){
    const reply=(code,close)=>{
      if(res.destroyed)return
      if(close)res.setHeader('Connection','close')
      res.writeHead(code);res.end()
    }
    const id=String(req.headers['x-batch']||'')
    let name
    try{name=decodeURIComponent(req.headers['x-name']||'')}catch{}
    if(this.closed||!name||!/^[a-f0-9-]{36}$/.test(id))return reply(400,true)
    if(Number(req.headers['content-length'])>this.limit-this.used)return reply(413,true)
    const work=this.store(req,id,name,req.headers['x-folder']==='1')
    this.running.set(req,work.catch(quiet))
    try{await work;reply(200)}
    catch(e){reply(e.code==='LIMIT'?413:500,true)}
    finally{this.running.delete(req)}
  }
  async store(req,id,name,folder){
    let batch=this.batches.get(id)
    if(!batch){
      batch={dir:join(await this.folder(),id),files:[],count:0,size:0}
      this.batches.set(id,batch)
    }
    // Phones often give every photo the same name, so each file gets its own folder.
    const parts=folder?name.split('/').filter(Boolean).map(cleanName):[String(++batch.count),cleanName(name)]
    const path=join(batch.dir,...parts)
    let size=0
    const meter=new Transform({transform:(chunk,_,done)=>{
      size+=chunk.length;this.used+=chunk.length
      done(this.used>this.limit?Object.assign(Error('Too large'),{code:'LIMIT'}):null,chunk)
    }})
    try{
      await mkdir(dirname(path),{recursive:true})
      await pipeline(req,meter,createWriteStream(path,{flags:'wx'}))
      if(this.batches.get(id)!==batch)throw Error('Cancelled')
      batch.size+=size
      batch.files.push({name,path})
      if(folder)batch.root=join(batch.dir,parts[0])
    }catch(e){
      this.used-=size
      if(e.code!=='EEXIST')await remove(path)
      throw e
    }
  }
  get(id){return this.batches.get(id)}
  async discard(id){
    const batch=this.batches.get(id)
    if(!batch)return
    this.batches.delete(id)
    this.used-=batch.size
    await remove(batch.dir)
  }
  offer(data){
    this.image={id:randomBytes(12).toString('hex'),data}
    return this.image.id
  }
  picture(req,res){
    req.resume()
    const {image}=this
    if(!image||req.headers['x-image']!==image.id){res.writeHead(404);res.end();return}
    res.writeHead(200,{'Content-Type':'image/png','Content-Length':image.data.length})
    res.end(image.data)
  }
  async close(){
    this.closed=true
    this.image=null
    for(const req of this.running.keys())req.destroy()
    await Promise.all(this.running.values())
    this.batches.clear()
    const dir=await this.dir?.catch(quiet)
    if(dir)await remove(dir)
  }
}
