// Moves clipboard contents and files between this device and the host.
// Short text travels with the other input. Everything else is uploaded first.
const INLINE=60000,MAX_TEXT=8*1024*1024,MAX_IMAGE=64*1024*1024

export class Transfer {
  constructor(send,notify){
    this.send=send
    this.notify=notify
    this.token=''
    this.limit=0
  }
  // Sends files one after another and returns the batch they belong to.
  async upload(files,{folder=false,onprogress=()=>{},signal}={}){
    const batch=crypto.randomUUID(),total=files.reduce((n,f)=>n+f.data.size,0)
    if(!this.token)throw Error('Not connected to your PC.')
    if(total>this.limit)throw Error('That’s more than this session can take ('+Math.round(this.limit/1024**3)+' GB).')
    let sent=0
    for(const {name,data} of files){
      await new Promise((resolve,reject)=>{
        const x=new XMLHttpRequest(),stop=()=>x.abort()
        const fail=()=>reject(Error(signal?.aborted?'Cancelled':x.status===413?'This session has no room for more files.':'The upload was interrupted.'))
        x.open('POST','/upload')
        x.setRequestHeader('X-Transfer',this.token)
        x.setRequestHeader('X-Batch',batch)
        x.setRequestHeader('X-Name',encodeURIComponent(name.toWellFormed?.()??name))
        if(folder)x.setRequestHeader('X-Folder','1')
        x.upload.onprogress=e=>onprogress(total?(sent+Math.min(e.loaded,data.size))/total:1)
        x.onload=()=>x.status===200?resolve():fail()
        x.onerror=x.onabort=fail
        x.onloadend=()=>signal?.removeEventListener('abort',stop)
        if(signal?.aborted)return fail()
        signal?.addEventListener('abort',stop)
        x.send(data)
      })
      sent+=data.size
    }
    return batch
  }
  // Reads a paste event. This has to happen before the event ends.
  fromEvent(data){
    const files=[...data.files]
    const content={text:data.getData('text/plain'),html:data.getData('text/html')}
    if(files.length===1&&files[0].type.startsWith('image/'))content.image=files[0]
    else if(files.length)content.files=true
    return content
  }
  async fromButton(){
    if(!navigator.clipboard?.read)throw Error('Your browser only allows pasting with the keyboard.')
    const content={}
    let items
    try{items=await navigator.clipboard.read()}
    catch{throw Error('Your browser blocked clipboard access. Allow it for this site or use the keyboard.')}
    for(const item of items)for(const type of item.types){
      if(type==='text/plain')content.text??=await (await item.getType(type)).text()
      else if(type==='text/html')content.html??=await (await item.getType(type)).text()
      else if(type.startsWith('image/'))content.image??=await item.getType(type)
    }
    return content
  }
  async paste({text='',html='',image,files}){
    if(files)throw Error('To send files, drop them on the page or use its upload button.')
    if(!text&&!html&&!image)throw Error('There’s nothing here to paste.')
    if(text.length>MAX_TEXT)throw Error('That’s too much text to paste.')
    if(html.length>MAX_TEXT)html=''
    if(!image){
      const message={type:'paste',text,html}
      if(new Blob([JSON.stringify(message)]).size<INLINE)return this.send(message)
    }
    const parts=[]
    if(text)parts.push({name:'text',data:new Blob([text])})
    if(html)parts.push({name:'html',data:new Blob([html])})
    if(image){
      this.notify('Pasting image…')
      const data=await toPNG(image)
      if(data.size>MAX_IMAGE)throw Error('That image is too large to paste.')
      parts.push({name:'image',data})
    }
    this.send({type:'paste',batch:await this.upload(parts)})
  }
  async copy({text,html,image}){
    const parts={}
    if(text)parts['text/plain']=new Blob([text],{type:'text/plain'})
    if(html)parts['text/html']=new Blob([html],{type:'text/html'})
    if(image){
      const res=await fetch('/picture',{method:'POST',headers:{'X-Transfer':this.token,'X-Image':image}})
      if(!res.ok)return
      parts['image/png']=new Blob([await res.arrayBuffer()],{type:'image/png'})
    }
    const write=()=>window.ClipboardItem&&(html||image)?
      navigator.clipboard.write([new ClipboardItem(parts)]):navigator.clipboard.writeText(text)
    const done=()=>this.notify(image?'Image copied':'Copied')
    // Some browsers only allow this during a tap, and the answer from the host comes just after.
    try{await write();done()}
    catch{
      this.notify('Copied on the page.',{label:'Copy to this device',run:()=>write().then(done,()=>this.notify('Your browser blocked clipboard access.'))})
    }
  }
}

async function toPNG(image){
  if(image.type==='image/png')return image
  try{
    const bitmap=await createImageBitmap(image),canvas=document.createElement('canvas')
    canvas.width=bitmap.width;canvas.height=bitmap.height
    canvas.getContext('2d').drawImage(bitmap,0,0)
    const blob=await new Promise(resolve=>canvas.toBlob(resolve,'image/png'))
    if(blob)return blob
  }catch{}
  throw Error('This browser couldn’t read that image.')
}

// Folders can be dropped too, but only their names arrive this way.
export function dropped(data){
  const items=[...data.items].filter(i=>i.kind==='file')
  if(items.some(i=>i.webkitGetAsEntry?.()?.isDirectory))return null
  return [...data.files].map(f=>({name:f.name,data:f}))
}
