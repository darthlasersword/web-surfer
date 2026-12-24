// Headless Chromium keeps a clipboard of its own, apart from the one Windows uses.
// A blank helper page in a separate context reads and writes it. Pages in tabs only
// see its contents through an ordinary paste, and are never granted clipboard access.
const home='https://clipboard.invalid/'

function helper(){
  const board=navigator.clipboard
  let own=0
  board.addEventListener('clipboardchange',()=>{if(own)own=0;else globalThis.changed()})
  const encode=blob=>new Promise((resolve,reject)=>{
    const r=new FileReader()
    r.onload=()=>resolve(r.result.slice(r.result.indexOf(',')+1));r.onerror=()=>reject(r.error)
    r.readAsDataURL(blob)
  })
  async function png(data,type){
    const blob=await (await fetch('data:'+type+';base64,'+data)).blob()
    if(type==='image/png')return blob
    const img=new Image(),url=URL.createObjectURL(blob)
    try{
      img.src=url;await img.decode()
      const canvas=new OffscreenCanvas(img.naturalWidth||512,img.naturalHeight||512)
      canvas.getContext('2d').drawImage(img,0,0,canvas.width,canvas.height)
      return await canvas.convertToBlob({type:'image/png'})
    }finally{URL.revokeObjectURL(url)}
  }
  globalThis.put=async({text,html,image,type})=>{
    const parts={}
    if(text)parts['text/plain']=text
    if(html)parts['text/html']=html
    if(image)parts['image/png']=await png(image,type||'image/png')
    // The change event for this write arrives later. Don't mistake it for a copy.
    const mark=own=performance.now()
    try{await board.write([new ClipboardItem(parts)])}catch(e){own=0;throw e}
    setTimeout(()=>{if(own===mark)own=0},400)
  }
  globalThis.take=async()=>{
    const out={}
    for(const item of await board.read())for(const type of item.types){
      const blob=await item.getType(type)
      if(type==='text/plain')out.text=await blob.text()
      else if(type==='text/html')out.html=await blob.text()
      else if(type==='image/png')out.image=await encode(blob)
    }
    return out
  }
}

export class Clipboard {
  constructor(browser,onchange){
    this.queue=this.open(browser,onchange)
    this.queue.catch(()=>{})
  }
  async open(browser,onchange){
    const ctx=await browser.newContext({permissions:['clipboard-read','clipboard-write'],acceptDownloads:false})
    await ctx.route('**',route=>route.request().url()===home?
      route.fulfill({contentType:'text/html',body:'<!doctype html><title>Clipboard</title>'}):route.abort())
    this.page=await ctx.newPage()
    await this.page.exposeFunction('changed',onchange)
    await this.page.goto(home)
    await this.page.evaluate(helper)
  }
  // One at a time, so a copy can't land in the middle of a paste.
  run(fn,arg){
    const next=this.queue.catch(()=>{}).then(()=>this.page.evaluate(fn,arg))
    this.queue=next
    next.catch(()=>{})
    return next
  }
  write(data){return this.run(d=>globalThis.put(d),data)}
  read(){return this.run(()=>globalThis.take())}
}
