// Remote devices need approval in the host console. Approvals are kept between runs and can be revoked.
import {execFile} from 'node:child_process'
import {mkdir,readFile,writeFile,rename} from 'node:fs/promises'
import {readFileSync} from 'node:fs'
import {homedir} from 'node:os'
import {join} from 'node:path'
import readline from 'node:readline'

const defaultFile=join(process.env.LOCALAPPDATA||homedir(),'Web Surfer','devices.json')
const clean=(v,max=60)=>typeof v==='string'?v.replace(/[\x00-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g,'').trim().slice(0,max):''

// Ask Tailscale which machine owns a tailnet address. Fails quietly if Tailscale isn't reachable.
const whoisCache=new Map()
function whois(ip){
  const hit=whoisCache.get(ip)
  if(hit&&Date.now()-hit.at<60000)return hit.result
  const run=bin=>new Promise(done=>execFile(bin,['whois','--json',ip],{timeout:4000,windowsHide:true},(err,out)=>{
    if(err)return done(null)
    try{done(JSON.parse(out))}catch{done(null)}
  }))
  const result=run('tailscale').then(r=>r||(process.platform==='win32'?run('C:\\Program Files\\Tailscale\\tailscale.exe'):null))
  whoisCache.set(ip,{at:Date.now(),result})
  return result
}

function browserName(ua=''){
  for(const [re,name] of [[/EdgA?\//,'Edge'],[/SamsungBrowser\//,'Samsung Internet'],[/OPR\//,'Opera'],[/Firefox\/|FxiOS\//,'Firefox'],[/Chrome\/|CriOS\//,'Chrome'],[/Safari\//,'Safari']])
    if(re.test(ua))return name
  return ''
}

// Everything known about the device behind a request. `hint` is what the viewer reported about itself.
export async function identify(req,hint={}){
  const forwarded=String(req.headers['x-forwarded-for']||'').split(',').map(s=>s.trim()).filter(Boolean)
  const ip=forwarded.at(-1)||''
  const info=ip?await whois(ip):null
  const node=info?.Node||{},host=node.Hostinfo||{},user=info?.UserProfile||{}
  const ua=String(req.headers['user-agent']||'')
  return {
    id:node.StableID?'node:'+node.StableID:ip?'ip:'+ip:'',
    ip,
    name:clean(node.ComputedName||host.Hostname||(node.Name||'').split('.')[0]),
    model:clean(host.DeviceModel||hint.model),
    os:clean(host.OS?host.OS+(host.OSVersion?' '+host.OSVersion:''):hint.platform),
    browser:clean(browserName(ua)),
    user:clean(user.LoginName||req.headers['tailscale-user-login']||'',80)
  }
}

export function describe(d){
  const title=[d.model,d.name].filter(Boolean).join(' · ')||'Unknown device'
  return title+'\n      '+[d.os,d.browser,d.ip,d.user].filter(Boolean).join(' · ')
}

export function createGate({file=defaultFile,ask=async()=>false}={}){
  let approved=[]
  try{approved=JSON.parse(readFileSync(file,'utf8')).filter(d=>d&&typeof d.id==='string')}catch{}
  const denied=new Set(),pending=new Map(),listeners=new Set()
  async function save(){
    try{
      await mkdir(join(file,'..'),{recursive:true,mode:0o700})
      await writeFile(file+'.tmp',JSON.stringify(approved,null,2))
      await rename(file+'.tmp',file)
    }catch(e){console.error('Couldn’t save the device list:',e.message)}
  }
  const gate={
    ask,
    allowed:id=>approved.some(d=>d.id===id),
    // Resolves true once the device may connect. One question per device, however many tabs try at once.
    request(device){
      if(!device.id)return Promise.resolve(false)
      const known=approved.find(d=>d.id===device.id)
      if(known){Object.assign(known,{...device,last:new Date().toISOString()});save();return Promise.resolve(true)}
      if(denied.has(device.id))return Promise.resolve(false)
      if(!pending.has(device.id)){
        pending.set(device.id,Promise.resolve(gate.ask(device)).then(ok=>{
          pending.delete(device.id)
          if(ok){approved.push({...device,added:new Date().toISOString()});save()}
          else denied.add(device.id)
          return ok
        }))
      }
      return pending.get(device.id)
    },
    list:()=>approved.slice(),
    revoke(index){
      const [device]=approved.splice(index,1)
      if(!device)return null
      save()
      for(const fn of listeners)fn(device.id)
      return device
    },
    onRevoke:fn=>listeners.add(fn)
  }
  return gate
}

// The host window: answers approval questions and offers a small menu to revoke access.
export function startConsole(gate,{input=process.stdin,output=process.stdout}={}){
  if(!input.isTTY){
    gate.ask=device=>{console.log('\n  '+describe(device)+'\n  wants access, but this window can’t take answers. Run Start Web Surfer Ultra.bat to approve devices.\n');return false}
    return {start(){},close(){}}
  }
  const rl=readline.createInterface({input,output})
  const queue=[]
  let current=null
  let started=false
  // Let readline own the last line, so it stays put while you type and delete.
  function line(text){
    const lines=text.split('\n'),last=lines.pop()
    if(rl.line)rl.write(null,{ctrl:true,name:'e'}),rl.write(null,{ctrl:true,name:'u'})
    readline.cursorTo(output,0);readline.clearScreenDown(output)
    if(lines.length)output.write(lines.join('\n')+'\n')
    rl.setPrompt(last);rl.prompt()
  }
  function next(){
    if(current)return
    current=queue.shift()||null
    if(current)line(current.text)
    else if(started)line('> ')
  }
  function prompt(text,handle){queue.push({text,handle});next()}
  rl.on('line',line=>{
    const answer=line.trim().toLowerCase()
    if(current){
      const done=current.handle(answer)
      if(done===false){rl.prompt();return}
      current=null;next();return
    }
    if(['exit','quit'].includes(answer)){output.write('  Stopping Web Surfer…\n');process.emit('SIGINT');return}
    if(['d','devices','menu'].includes(answer))menu()
    else if(answer)output.write('\n  devices  See or revoke allowed devices\n  exit     Stop Web Surfer\n\n')
    next()
  })
  function menu(){
    const list=gate.list()
    if(!list.length){output.write('\n  No devices are allowed yet.\n\n');return}
    output.write('\n  Allowed devices\n\n'+list.map((d,i)=>'  '+(i+1)+'. '+describe(d)).join('\n')+'\n\n')
    prompt('  Number to revoke, or Enter to go back: ',answer=>{
      if(!answer)return
      const device=gate.revoke(Number(answer)-1)
      if(!device)return false
      output.write('  Revoked '+describe(device).split('\n')[0]+'.\n\n')
    })
  }
  gate.ask=device=>new Promise(done=>{
    output.write('\x07')
    prompt('\n  A device wants to use Web Surfer\n  '+describe(device)+'\n  Allow it? (y/n): ',answer=>{
      if(!['y','yes','n','no'].includes(answer))return false
      const ok=answer[0]==='y'
      output.write(ok?'  Allowed.\n\n':'  Blocked until Web Surfer restarts.\n\n')
      done(ok)
    })
  })
  rl.on('SIGINT',()=>process.emit('SIGINT'))
  return {start(){started=true;next()},close(){rl.close()}}
}
