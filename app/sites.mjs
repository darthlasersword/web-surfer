// The viewer retains a random secret. The host stores one encrypted snapshot per secret.
import {createHash,createCipheriv,createDecipheriv,randomBytes} from 'node:crypto'
import {mkdir,readFile,rename,rm,writeFile} from 'node:fs/promises'
import {homedir} from 'node:os'
import {join} from 'node:path'
const dir=join(process.env.LOCALAPPDATA||homedir(),'Web Surfer','Sites')
const owners=new Map()
export class SiteError extends Error {}
export async function openSites(secret,session,restore=true){
  if(typeof secret!=='string'||!/^[a-f0-9]{64}$/.test(secret))throw new SiteError('Invalid site data key.')
  const key=Buffer.from(secret,'hex'),file=join(dir,createHash('sha256').update(key).digest('hex'))
  await owners.get(file)?.closing?.catch(()=>{})
  if(owners.has(file))throw new SiteError('This saved session is open in another Web Surfer window.')
  owners.set(file,session)
  const release=()=>{if(owners.get(file)===session)owners.delete(file)}
  try{
    if(restore){
      const b=await readFile(file).catch(e=>{if(e.code!=='ENOENT')throw e})
      if(b){
        const d=createDecipheriv('aes-256-gcm',key,b.subarray(0,12))
        d.setAuthTag(b.subarray(12,28))
        const state=JSON.parse(Buffer.concat([d.update(b.subarray(28)),d.final()]))
        await session.ctx.setStorageState(state)
      }
    }
  }catch{release();throw new SiteError('Couldn’t restore saved data. Close other viewers or use Clear & restart.')}
  return {release,
    async erase(){
      await rm(file+'.tmp',{force:true})
      await rm(file,{force:true})
      release()
    },
    async save(){
      const state=await session.ctx.storageState({indexedDB:true})
      state.origins=state.origins.filter(o=>/^https?:/.test(o.origin))
      const data=Buffer.from(JSON.stringify(state))
      if(data.length>8*1024*1024)throw new SiteError('Site data exceeds 8 MB. The previous save was kept.')
      const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',key,iv)
      const body=Buffer.concat([cipher.update(data),cipher.final()])
      await mkdir(dir,{recursive:true,mode:0o700})
      await writeFile(file+'.tmp',Buffer.concat([iv,cipher.getAuthTag(),body]),{mode:0o600})
      await rename(file+'.tmp',file)
    }
  }
}
