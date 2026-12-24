import {test} from 'node:test'
import assert from 'node:assert/strict'
import {once} from 'node:events'
import {existsSync,readFileSync,readdirSync,mkdirSync} from 'node:fs'
import {spawnSync} from 'node:child_process'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {WebSocket} from 'ws'
import {createHost} from '../server.mjs'
import {Transfers,cleanName,sweep} from '../transfer.mjs'

async function open(t,limit){
  const transfer=new Transfers(limit)
  const app=createHost({makeSession:()=>({transfer,async start(){},receive(){},close:()=>transfer.close()})})
  t.after(async()=>{app.stop();await transfer.close()})
  app.server.listen(0,'127.0.0.1')
  await once(app.server,'listening')
  const host='127.0.0.1:'+app.server.address().port,origin='http://'+host
  const ws=new WebSocket('ws://'+host+'/live',{origin})
  await once(ws,'open')
  ws.send('{"type":"hello"}')
  await once(ws,'message')
  const put=(name,body,headers={},path='/upload')=>fetch(origin+path,{method:'POST',body,
    headers:{origin,'x-transfer':transfer.token,'x-batch':id,'x-name':encodeURIComponent(name),...headers}}).then(r=>r.status,()=>0)
  return {transfer,ws,put,origin}
}
const id='0f8fad5b-d9cb-469f-a165-70867728950e'

test('File names from a device stay one safe path segment',()=>{
  assert.equal(cleanName('photo 1.jpg'),'photo 1.jpg')
  assert.equal(cleanName('日本語 résumé.pdf'),'日本語 résumé.pdf')
  assert.equal(cleanName('../../evil.exe'),'.._.._evil.exe')
  assert.equal(cleanName('C:\\x:stream'),'C__x_stream')
  assert.equal(cleanName('CON.txt'),'_CON.txt')
  assert.equal(cleanName('nul'),'_nul')
  for(const name of ['..','.','','   ','...'])assert.equal(cleanName(name),'file')
  assert.equal(cleanName('a'.repeat(400)+'.jpeg').length,120)
  assert(cleanName('a'.repeat(400)+'.jpeg').endsWith('.jpeg'))
})
test('Uploads need the token of an open session and the right origin',async t=>{
  const {transfer,ws,put}=await open(t)
  assert.equal(await put('a.txt','hi',{'x-transfer':'0'.repeat(48)}),403)
  assert.equal(await put('a.txt','hi',{'x-transfer':''}),403)
  assert.equal(await put('a.txt','hi',{origin:'https://attacker.test'}),403)
  assert.equal(await put('a.txt','hi',{'x-batch':'../../x'}),400)
  assert.equal(await put('a.txt','hi',{},'/other'),403)
  assert.equal(transfer.dir,undefined)
  assert.equal(await put('a.txt','hi'),200)
  const closed=once(ws,'close')
  ws.close();await closed
  await new Promise(r=>setTimeout(r,100))
  assert.equal(await put('a.txt','hi'),403)
})
test('Files keep their order, names and contents, then disappear with the session',async t=>{
  const {transfer,put}=await open(t)
  assert.equal(await put('image.jpg','one'),200)
  assert.equal(await put('image.jpg','two'),200)
  assert.equal(await put('empty.txt',''),200)
  const {files}=transfer.get(id)
  assert.deepEqual(files.map(f=>readFileSync(f.path,'utf8')),['one','two',''])
  assert(files.slice(0,2).every(f=>f.path.endsWith('image.jpg')))
  const dir=await transfer.dir
  await transfer.close()
  assert(!existsSync(dir))
})
test('A folder keeps its layout and can’t reach outside its own directory',async t=>{
  const {transfer,put}=await open(t),folder={'x-folder':'1'}
  assert.equal(await put('trip/day 1/a.txt','a',folder),200)
  assert.equal(await put('trip/../../../../b.txt','b',folder),200)
  const {root,dir,files}=transfer.get(id)
  assert.equal(root,join(dir,'trip'))
  assert.equal(readFileSync(join(root,'day 1','a.txt'),'utf8'),'a')
  assert(files.every(f=>f.path.startsWith(root)))
})
test('The size limit covers the whole session and is returned when files go',async t=>{
  const {transfer,put}=await open(t,1000)
  assert.equal(await put('a','x'.repeat(800)),200)
  assert.notEqual(await put('b','x'.repeat(800)),200)
  assert.equal(transfer.used,800)
  await transfer.discard(id)
  assert.equal(transfer.used,0)
  assert.equal(await put('b','x'.repeat(800)),200)
})
test('Files left behind by a finished host are cleared at the next start',async()=>{
  const {pid}=spawnSync(process.execPath,['-e',''])
  const old=join(tmpdir(),'web-surfer-files-'+pid+'-test'),mine=join(tmpdir(),'web-surfer-files-'+process.pid+'-test')
  mkdirSync(join(old,'x'),{recursive:true});mkdirSync(mine)
  await sweep()
  assert(!existsSync(old));assert(existsSync(mine))
  const {rmdirSync}=await import('node:fs');rmdirSync(mine)
})
