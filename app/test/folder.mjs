// Hands folders to a page while sound is attached to it, a spare tab and a second tab.
import {BrowserSession} from '../browser.mjs'
import {strict as assert} from 'node:assert'
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as sleep} from 'node:timers/promises'

const dir=mkdtempSync(join(tmpdir(),'surf-folder-')),root=join(dir,'trip')
mkdirSync(join(root,'day'),{recursive:true});writeFileSync(join(root,'y.txt'),'y');writeFileSync(join(root,'day','x.txt'),'x')
const session=new BrowserSession({bufferedAmount:0,readyState:1,close(){},send(d){
  if(typeof d!=='string'&&d[0]===74)session.receive({type:'ack',tab:session.active?.id,serial:d.readUInt32BE(5)})
}})
async function hand(n){
  const tab=session.active,{page}=tab
  await page.evaluate(()=>{ev.length=0})
  for(const [action,buttons] of [['down',1],['up',0]])await session.receive({type:'pointer',tab:tab.id,action,buttons,button:0,x:.1,y:.05,count:1})
  for(let i=0;i<100&&!tab.asked;i++)await sleep(20)
  assert(tab.asked,'The page asked for a folder')
  // The batch points at a folder of this test, so the session has nothing to delete.
  session.transfer.batches.set('b'+n,{dir,root,files:[{name:'y.txt',path:join(root,'y.txt')}],count:1,size:0})
  await session.receive({type:'files',tab:tab.id,request:tab.asked.request,batch:'b'+n})
  await sleep(100)
  assert.deepEqual(await page.evaluate(()=>ev),['input2','change2'],'Folder '+n+' reached the page')
}
try{
  await session.start({w:900,h:600,block:true,hd:true})
  await session.ctx.route('https://folder.test/',r=>r.fulfill({contentType:'text/html',body:`<style>body{margin:0}</style>
    <input id=f type=file webkitdirectory style="width:300px;height:80px"><script>ev=[];for(const t of ["input","change","cancel"])f.addEventListener(t,()=>ev.push(t+f.files.length))</script>`}))
  let n=0
  for(const tab of [1,2]){
    await session.receive({type:'select',tab})
    await session.receive({type:'go',tab,url:'https://folder.test/'})
    for(let i=0;i<150&&!await session.active.page.evaluate(()=>document.readyState==='complete'&&!!window.ev).catch(()=>false);i++)await sleep(20)
    // Once at a busy moment, then after sound is attached everywhere.
    await hand(++n)
    await session.next?.tap.catch(()=>{});await sleep(500)
    for(let i=0;i<3;i++)await hand(++n)
  }
  await session.receive({type:'select',tab:1})
  for(let i=0;i<3;i++)await hand(++n)
  console.log('Folder test passed ('+n+' folders).')
}finally{await session.close();rmSync(dir,{recursive:true,force:true})}
