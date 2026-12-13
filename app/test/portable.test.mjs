import {test} from 'node:test'
import assert from 'node:assert/strict'
import {fileURLToPath} from 'node:url'
import {basename, normalize, join} from 'node:path'
import {tmpdir} from 'node:os'
import {readFileSync, mkdtempSync, rmSync} from 'node:fs'
import childProcess from 'node:child_process'
import {bundledBrowser, verifyBundle, release} from '../bundle.mjs'
import {BrowserSession} from '../browser.mjs'

test('Portable ungoogled-chromium ' + release + ' and included Node.js pass integrity checks',async()=>{
  const count=await verifyBundle()
  assert(count>5)
  const exe=bundledBrowser()
  assert.equal(exe,fileURLToPath(new URL('../ungoogled-chromium/chrome.exe',import.meta.url)))
  const file=readFileSync(exe)
  assert.equal(file.toString('ascii',0,2),'MZ')
  const pos=file.readUInt32LE(0x3c)
  assert.equal(file.readUInt32LE(pos),0x4550)
  assert.equal(file.readUInt16LE(pos+4),0x8664)
})

test('Playwright requests only the packaged executable in headless mode with a fresh profile',async t=>{
  // Inspect real launch arguments and intentionally fail before starting the process.
  const calls=[]
  t.mock.method(childProcess, 'spawn', (command,args)=>{
    calls.push({command,args})
    throw new Error('stop at process boundary')
  })
  const sandbox=mkdtempSync(join(tmpdir(),'web-surfer-test-'))
  const previous={...process.env}
  try{
    // Keep the simulated launcher's temporary directories within the test area.
    Object.assign(process.env,{TEMP:sandbox,TMP:sandbox,TMPDIR:sandbox,WEB_SURFER_BROWSER:process.execPath})
    for(let i=0;i<2;i++){
      const session=new BrowserSession({readyState:1,send(){},close(){}})
      try{await assert.rejects(session.start({w:900,h:600}), /stop at process boundary/)}
      finally{await session.close()}
    }
  }finally{
    for(const name of ['TEMP','TMP','TMPDIR','WEB_SURFER_BROWSER']){
      if(previous[name]===undefined)delete process.env[name]
      else process.env[name]=previous[name]
    }
    rmSync(sandbox,{recursive:true,force:true})
  }
  assert.equal(calls.length,2)
  const dirs=new Set()
  for(const {command,args} of calls){
    assert.equal(normalize(command),bundledBrowser())
    for(const flag of ['--headless','--no-startup-window','--no-default-browser-check','--no-first-run','--remote-debugging-pipe','--disable-notifications','--disable-gpu','--disable-accelerated-video-decode']){
      assert(args.includes(flag),flag)
    }
    assert(!args.includes('--no-sandbox'))
    assert(!args.some(flag=>flag.startsWith('--remote-debugging-port=')))
    const profiles=args.filter(s=>s.startsWith('--user-data-dir='))
    assert.equal(profiles.length,1)
    const profile=profiles[0].slice('--user-data-dir='.length)
    assert.match(basename(profile),/^playwright_chromiumdev_profile-/)
    dirs.add(profile)
  }
  assert.equal(dirs.size,2)
})
