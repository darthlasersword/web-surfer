// Sites known to spread malware, steal passwords or run scams. The lists are kept by people
// who track such sites. Web Surfer fetches them itself and compares addresses on this PC, so
// no list keeper learns which pages are visited.
import {mkdir,readFile,rename,stat,writeFile} from 'node:fs/promises'
import {homedir} from 'node:os'
import {join} from 'node:path'
import {request} from 'playwright-core'
import {isPrivate} from './public/navigation.mjs'

const sources={
  // Malware, phishing and scams from many feeds. HaGeZi, GPL-3.0.
  hagezi:'https://raw.githubusercontent.com/hagezi/dns-blocklists/main/wildcard/tif.medium-onlydomains.txt',
  // OpenPhish, PhishTank and IPThreat.
  phishing:'https://malware-filter.gitlab.io/malware-filter/phishing-filter-domains.txt',
  // Places that hand out malware right now. URLhaus by abuse.ch.
  malware:'https://malware-filter.gitlab.io/malware-filter/urlhaus-filter-domains.txt'
}
const FRESH=8*3600_000

export class Threats {
  constructor(dir=join(process.env.LOCALAPPDATA||homedir(),'Web Surfer','Threats')){
    this.dir=dir
    this.lists=new Map()
  }
  // Reads one address a line. A list that is far too short is an error page or was cut off.
  static parse(text,least=500){
    const hosts=new Set()
    for(const line of text.split('\n')){
      const host=line.trim().toLowerCase().replace(/^\*\./,'')
      if(/^[a-z0-9_-]+(\.[a-z0-9_-]+)+$/.test(host)&&!isPrivate(host))hosts.add(host)
    }
    return hosts.size>=least?hosts:null
  }
  // True if a site, or the domain it belongs to, is on a list.
  has(host){
    host=String(host).toLowerCase().replace(/\.$/,'')
    for(const list of this.lists.values()){
      if(list.has(host))return true
      if(/^[\d.]+$/.test(host))continue
      for(let at=host.indexOf('.');at>0&&host.indexOf('.',at+1)>0;at=host.indexOf('.',at+1))if(list.has(host.slice(at+1)))return true
    }
    return false
  }
  get size(){let n=0;for(const list of this.lists.values())n+=list.size;return n}
  // Uses the saved lists right away and replaces those that are out of date.
  async refresh(fetchText=download){
    await Promise.all(Object.entries(sources).map(async([name,url])=>{
      const file=join(this.dir,name+'.txt')
      try{
        const {mtimeMs}=await stat(file)
        if(!this.lists.has(name)){
          const saved=Threats.parse(await readFile(file,'utf8'))
          if(saved)this.lists.set(name,saved)
        }
        if(this.lists.has(name)&&Date.now()-mtimeMs<FRESH)return
      }catch{}
      try{
        const text=await fetchText(url),list=Threats.parse(text)
        if(!list)return
        this.lists.set(name,list)
        await mkdir(this.dir,{recursive:true})
        await writeFile(file+'.tmp',text);await rename(file+'.tmp',file)
      }catch{}
    }))
  }
  // Keeps the lists up to date while Web Surfer runs. Tries again soon after a failure.
  async keep(){
    await this.refresh()
    this.timer=setTimeout(()=>this.keep(),this.lists.size<Object.keys(sources).length?600_000:3600_000)
    this.timer.unref()
  }
}
async function download(url){
  const {WEB_SURFER_PROXY:server}=process.env,ctx=await request.newContext(server?{proxy:{server}}:{})
  try{
    const res=await ctx.get(url,{timeout:60000})
    if(!res.ok())throw Error('HTTP '+res.status())
    return await res.text()
  }finally{await ctx.dispose()}
}
export const threats=new Threats()

// Programs and scripts that act on a computer once opened.
export const risky=name=>/\.(exe|msi|msix|appx|scr|com|pif|bat|cmd|ps1|vbs|vbe|js|jse|wsf|hta|cpl|reg|lnk|url|iso|img|vhdx?|jar|apk|dmg|pkg|xll|docm|xlsm|pptm)$/i.test(String(name).trim())
