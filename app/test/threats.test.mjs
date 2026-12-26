import test from 'node:test'
import {strict as assert} from 'node:assert'
import {mkdtemp,readdir,rm,utimes} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Threats,risky} from '../threats.mjs'

const list=(...hosts)=>'# comment\n'+hosts.join('\n')+'\n'+Array.from({length:600},(_,i)=>`filler${i}.example`).join('\n')

test('Dangerous sites are matched by name, with everything below them and nothing beside them',()=>{
  const t=new Threats('unused')
  t.lists.set('a',Threats.parse(list('bad.test','*.wild.test','evil.host.co.uk','203.0.113.9','localhost','192.168.1.1','<b>x</b>')))
  for(const h of ['bad.test','BAD.test.','www.bad.test','a.b.bad.test','wild.test','x.wild.test','evil.host.co.uk','203.0.113.9'])assert(t.has(h),h)
  for(const h of ['notbad.test','bad.test.org','test','host.co.uk','113.9','1.203.0.113.9.org','localhost','192.168.1.1',''])assert(!t.has(h),h)
  assert.equal(Threats.parse('<html>Not found</html>'),null)
})

test('Lists are saved, used at once next time, and survive a failed update',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'threats-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const first=new Threats(dir);let asked=0
  await first.refresh(async()=>{asked++;return list('bad.test')})
  assert.equal(asked,3);assert(first.has('bad.test'))
  const second=new Threats(dir)
  await second.refresh(async()=>assert.fail('fresh lists are not fetched again'))
  assert(second.has('bad.test'))
  for(const f of await readdir(dir))await utimes(join(dir,f),1,1)
  for(const answer of [async()=>{throw Error('offline')},async()=>'<html>Sign in to Wi-Fi</html>']){
    const third=new Threats(dir)
    await third.refresh(answer)
    assert(third.has('bad.test'),'an old list beats none')
  }
})

test('Programs are told apart from ordinary files',()=>{
  for(const n of ['setup.exe','Invoice.pdf.scr','a.MSI','x.ps1','d.iso','m.docm'])assert(risky(n),n)
  for(const n of ['photo.jpg','report.pdf','notes.docx','song.mp3','archive.zip','exe'])assert(!risky(n),n)
})
