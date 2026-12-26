// Runs the real viewer page against the real host browser and moves clipboard
// contents and files in both directions. Neither one touches the Windows clipboard.
import {createHost} from '../server.mjs'
import {BrowserSession} from '../browser.mjs'
import {bundledBrowser} from '../bundle.mjs'
import {chromium} from 'playwright-core'
import {strict as assert} from 'node:assert'
import {once} from 'node:events'
import {createHash} from 'node:crypto'
import {existsSync,mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as sleep} from 'node:timers/promises'

let session
const app=createHost({makeSession:ws=>session=new BrowserSession(ws)})
app.server.listen(0,'127.0.0.1')
await once(app.server,'listening')
const origin='http://127.0.0.1:'+app.server.address().port
const local=mkdtempSync(join(tmpdir(),'web-surfer-share-test-'))
const viewerBrowser=await chromium.launch({headless:true,executablePath:bundledBrowser(),chromiumSandbox:true,args:['--disable-gpu']})
async function waitFor(test,label=String(test),ms=8000){
  for(const end=Date.now()+ms;Date.now()<end;await sleep(50))if(await test())return
  throw Error('Timed out: '+label)
}
const body=`<!doctype html><title>Share test</title><style>body{margin:0}body>*{position:absolute;box-sizing:border-box}</style>
<textarea id=text style="left:0;top:0;width:300px;height:100px"></textarea>
<div id=rich contenteditable style="left:320px;top:0;width:300px;height:100px;border:1px solid"></div>
<button id=button style="left:0;top:120px;width:100px;height:40px" onclick="navigator.clipboard.writeText('from the page button')">Copy</button>
<input id=files type=file multiple accept=".jpg,.bin" style="left:120px;top:120px;width:200px;height:40px">
<input id=folder type=file webkitdirectory style="left:340px;top:120px;width:200px;height:40px">
<img id=photo src="https://images.test/photo.png" style="left:0;top:200px;width:100px;height:100px">
<img id=vector src="https://images.test/vector.svg" style="left:120px;top:200px;width:100px;height:100px">
<div id=zone style="left:700px;top:500px;width:120px;height:80px;background:red"></div>
<p id=words style="left:0;top:330px;width:300px;height:30px;margin:0">Some words to copy</p>
<script>
events=[];pasted=null;got=null
addEventListener('paste',async e=>{const f=e.clipboardData.files[0];events.push('paste '+e.isTrusted)
  if(f){const b=await createImageBitmap(f),c=new OffscreenCanvas(b.width,b.height).getContext('2d');c.drawImage(b,0,0);pasted=[f.type,b.width,b.height,...c.getImageData(1,1,1,1).data]}})
const digest=async f=>[f.webkitRelativePath||f.name,f.size,[...new Uint8Array(await crypto.subtle.digest('SHA-256',await f.arrayBuffer()))].map(b=>b.toString(16).padStart(2,'0')).join('')]
for(const el of [files,folder]){el.onchange=async()=>got=await Promise.all([...el.files].map(digest));el.oncancel=()=>events.push('cancel')}
zone.ondragover=e=>e.preventDefault()
zone.ondrop=async e=>{e.preventDefault();got=await Promise.all([...e.dataTransfer.files].map(digest))}
</script>`
const vector='<svg xmlns="http://www.w3.org/2000/svg" width="30" height="20"><rect width="30" height="20" fill="#00f"/></svg>'
const sha=data=>createHash('sha256').update(data).digest('hex')
try{
  const ctx=await viewerBrowser.newContext({viewport:{width:900,height:700},permissions:['clipboard-read','clipboard-write']})
  const v=await ctx.newPage(),errors=[]
  v.on('pageerror',e=>errors.push(e.message))
  await v.goto(origin)
  await v.fill('#query','x');await v.fill('#query','')
  // A tab still being set up would miss the made-up sites below.
  await waitFor(()=>session?.clipboard&&session.active?.tap&&session.next,'host browser start',20000)
  await session.next.tap.catch(()=>{})
  const photo=Buffer.from(await v.evaluate(async()=>{
    const c=new OffscreenCanvas(40,25),d=c.getContext('2d');d.fillStyle='#f00';d.fillRect(0,0,40,25)
    return [...new Uint8Array(await (await c.convertToBlob()).arrayBuffer())]
  }))
  await session.ctx.route('**',r=>{
    const url=r.request().url()
    if(url.endsWith('.png'))return r.fulfill({contentType:'image/png',body:photo})
    if(url.endsWith('.svg'))return r.fulfill({contentType:'image/svg+xml',body:vector})
    return r.fulfill({contentType:'text/html',body})
  })
  await v.fill('#address','https://share.test/');await v.press('#address','Enter')
  await v.waitForSelector('#screen:not([hidden])').catch(async e=>{
    console.error('The viewer shows: '+(await v.evaluate(()=>document.body.innerText)).replace(/\s+/g,' ').slice(0,600),'\nThe tab is at',session.active?.page.url(),session.active?.lastURL)
    throw e
  })
  const p=session.active.page
  await p.waitForLoadState('load')
  const center=async selector=>{
    const {x,y,vw,vh}=await p.evaluate(s=>{const r=document.querySelector(s).getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2,vw:innerWidth,vh:innerHeight}},selector)
    const box=await v.locator('#screen').boundingBox()
    return [box.x+x/vw*box.width,box.y+y/vh*box.height]
  }
  const click=async(selector,options)=>{await v.mouse.click(...await center(selector),options);await sleep(120)}
  const setLocal=parts=>v.evaluate(async parts=>{
    const out={}
    for(const [type,value] of Object.entries(parts))out[type]=new Blob([typeof value==='string'?value:Uint8Array.from(value)],{type})
    await navigator.clipboard.write([new ClipboardItem(out)])
  },parts)
  // A copy can land while this reads, which Chromium reports as an error. Look again.
  const getLocal=()=>v.evaluate(async()=>{
    const out={}
    for(const item of await navigator.clipboard.read())for(const type of item.types){
      const blob=await item.getType(type)
      if(type==='image/png'){
        const b=await createImageBitmap(blob),c=new OffscreenCanvas(b.width,b.height).getContext('2d')
        c.drawImage(b,0,0);out[type]=[b.width,b.height,...c.getImageData(1,1,1,1).data]
      }else out[type]=await blob.text()
    }
    return out
  }).catch(()=>({}))

  // This device to the page.
  await setLocal({'text/plain':'Hello “page”\nline 2'})
  await click('#text');await v.keyboard.press('Control+v')
  await waitFor(()=>p.evaluate(()=>text.value==='Hello “page”\nline 2'),'text paste')
  assert.deepEqual(await p.evaluate(()=>events.splice(0)),['paste true'])
  await setLocal({'text/plain':'bold','text/html':'<b>bold</b>'})
  await click('#rich');await v.keyboard.press('Control+v')
  await waitFor(()=>p.evaluate(()=>!!rich.querySelector('b')),'formatted paste')
  await setLocal({'image/png':[...photo]})
  await v.keyboard.press('Control+v')
  await waitFor(()=>p.evaluate(()=>!!pasted),'image paste')
  assert.deepEqual(await p.evaluate(()=>pasted),['image/png',40,25,255,0,0,255])
  const long='é'.repeat(150000)
  await setLocal({'text/plain':long})
  await click('#text');await v.keyboard.press('Control+a')
  await v.keyboard.press('Control+v');await v.keyboard.type('Z!')
  await waitFor(()=>p.evaluate(()=>text.value.endsWith('Z!')),'typing after a long paste')
  assert.equal(await p.evaluate(()=>text.value),long+'Z!')
  console.log('Pasting text, formatting and images into a page passed.')

  // The page to this device.
  await p.evaluate(()=>{text.value='copied text'})
  await v.keyboard.press('Control+a');await v.keyboard.press('Control+c')
  await waitFor(async()=>(await getLocal())['text/plain']==='copied text','Ctrl+C')
  await v.keyboard.press('Control+x')
  await waitFor(()=>p.evaluate(()=>text.value===''),'Ctrl+X')
  await click('#button')
  await waitFor(async()=>(await getLocal())['text/plain']==='from the page button','the page’s own copy button')
  for(const [selector,result] of [['#photo',[40,25,255,0,0,255]],['#vector',[30,20,0,0,255,255]]]){
    await click(selector,{button:'right'})
    await v.waitForSelector('#context:not([hidden])')
    assert(await v.locator('#cut').isHidden())
    await v.click('#copyImage')
    await waitFor(async()=>JSON.stringify((await getLocal())['image/png'])===JSON.stringify(result),'copy image '+selector)
  }
  await click('#words',{clickCount:3})
  await click('#words',{button:'right'})
  await v.click('#copy')
  await waitFor(async()=>/^Some words to copy\s*$/.test((await getLocal())['text/plain']),'copy from the menu')
  assert.match((await getLocal())['text/html'],/Some words/)
  await click('#text');await click('#text',{button:'right'})
  await v.click('#paste')
  await waitFor(()=>p.evaluate(()=>text.value.startsWith('Some words')),'paste from the menu')
  session.lastInput=-Infinity
  await p.evaluate(()=>navigator.clipboard.writeText('unprompted').catch(()=>{}))
  await sleep(500)
  assert.notEqual((await getLocal())['text/plain'],'unprompted')
  console.log('Copying text, formatting and images from a page passed.')

  // Files.
  const big=Buffer.alloc(60*1024*1024);for(let i=0;i<big.length;i+=4096)big.writeUInt32LE(i,i)
  mkdirSync(join(local,'a'));mkdirSync(join(local,'b'));mkdirSync(join(local,'trip','day 1'),{recursive:true})
  const picks=[['a/image.jpg','one'],['b/image.jpg','two'],['日本 é.bin',big]].map(([name,data])=>{writeFileSync(join(local,name),data);return join(local,name)})
  let chooser=v.waitForEvent('filechooser')
  await click('#files')
  chooser=await chooser
  assert(chooser.isMultiple())
  assert.equal(await v.getAttribute('#pick','accept'),'.jpg,.bin')
  await chooser.setFiles(picks)
  await waitFor(()=>p.evaluate(()=>got?.length===3),'file upload',20000)
  assert.deepEqual(await p.evaluate(()=>got),[['image.jpg',3,sha('one')],['image.jpg',3,sha('two')],['日本 é.bin',big.length,sha(big)]])
  await waitFor(async()=>!await v.locator('#popup').isVisible(),'upload window to close')
  chooser=v.waitForEvent('filechooser')
  await click('#files');await chooser
  await v.click('#dismiss')
  await waitFor(()=>p.evaluate(()=>events.includes('cancel')),'cancelled upload')
  assert.equal(await p.evaluate(()=>files.files.length),3)
  writeFileSync(join(local,'trip','day 1','x.txt'),'x');writeFileSync(join(local,'trip','y.txt'),'y')
  await p.evaluate(()=>{got=null})
  chooser=v.waitForEvent('filechooser')
  await click('#folder')
  await (await chooser).setFiles(join(local,'trip'))
  await waitFor(()=>p.evaluate(()=>got?.length===2),'folder upload')
  assert.deepEqual((await p.evaluate(()=>got.map(f=>f[0]))).sort(),['trip/day 1/x.txt','trip/y.txt'])
  const drop=async(x,y)=>v.evaluate(([x,y])=>{
    const data=new DataTransfer();data.items.add(new File(['dropped'],'drop.txt'))
    for(const type of ['dragover','drop'])document.elementFromPoint(x,y).dispatchEvent(new DragEvent(type,{dataTransfer:data,clientX:x,clientY:y,bubbles:true,cancelable:true}))
  },[x,y])
  await p.evaluate(()=>{got=null})
  await drop(...await center('#zone'))
  await waitFor(()=>p.evaluate(()=>got?.[0][0]==='drop.txt'),'dropped file')
  await drop(...await center('#words'))
  await waitFor(async()=>/doesn’t accept files/.test(await v.textContent('#toast')),'refused drop')
  assert.equal(p.url(),'https://share.test/')
  console.log('Uploading, cancelling, folders and dropping files passed.')
  assert.equal(await p.evaluate(()=>'showOpenFilePicker' in window),false)
  const dir=await session.transfer.dir
  assert(existsSync(dir))
  await v.evaluate(()=>document.getElementById('disconnect').click())
  await waitFor(()=>!existsSync(dir),'temporary files to be deleted',15000)
  assert.deepEqual(errors,[])
  console.log('Clipboard and file transfer test passed.')
}finally{
  await viewerBrowser.close()
  app.stop()
  await session?.close()
  rmSync(local,{recursive:true,force:true})
}
