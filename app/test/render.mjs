import {BrowserSession} from '../browser.mjs'
import {Player} from '../public/player.mjs'
import {strict as assert} from 'node:assert'
import {setTimeout as sleep} from 'node:timers/promises'
import {size} from '../public/navigation.mjs'
import {profiles} from '../display.mjs'

// Decode the real host packets through the production canvas player. Inspect
// pixels on both sides of the center line and adjacent rows at desktop widths.
const images=[]
const host=new BrowserSession({
  bufferedAmount:0,readyState:1,close(){},
  send(event){
    if(typeof event==='string')return
    const type=String.fromCharCode(event[0])
    if(!['P','J'].includes(type))return
    host.receive({type:'ack',tab:event.readUInt32BE(1),serial:event.readUInt32BE(5)})
    images.push({type,bytes:event.toString('base64')})
    if(images.length>16)images.shift()
  }
})
const colors=[[238,45,33],[30,73,235],[35,202,83],[245,212,51]]
const chart='<!doctype html><style>body{margin:0;display:grid;grid-template:50vh 50vh / 50vw 50vw}</style>'+
  colors.map(c=>'<div style="background:rgb('+c.join(',')+')"></div>').join('')
try{
  await host.start({w:1914,h:846,quality:'auto'})
  const viewer=await host.ctx.newPage()
  await viewer.evaluate('window.Player=('+Player.toString()+')')
  await viewer.evaluate(()=>{
    window.output=document.createElement('canvas')
    window.viewer=new Player(output,()=>{})
  })
  await host.receive({type:'select',tab:1})
  const tab=host.active
  await tab.page.route('https://render.test/**',route=>route.fulfill({contentType:'text/html',body:chart}))
  await tab.navigate('go','https://render.test/')
  await tab.page.waitForLoadState()
  for(const [quality,w,h,hd=false] of [['auto',1917,782,true],['auto',390,760,true],['auto',810,330,true],['safe',391,801,true],['auto',1914,846],['auto',1903,853],['safe',1903,853],['safe',391,801],['auto',391,801]]){
    images.length=0
    await host.receive({type:'resize',w,h,hd})
    await host.receive({type:'quality',value:quality})
    const {width,height}=size(w,h,1920,hd,profiles[quality].short)
    let result
    for(let n=0;n<100;n++){
      await sleep(50)
      const frame=images.pop()
      if(!frame||frame.type!==(quality==='safe'?'P':'J'))continue
      result=await viewer.evaluate(async({bytes,colors,hd})=>{
        const packet=Uint8Array.from(atob(bytes),c=>c.charCodeAt(0)).buffer
        const id=new DataView(packet).getUint32(1)
        if(id!==1)throw Error('Unexpected tab ID')
        viewer.clear()
        viewer.packet(packet,2)
        if(viewer.pending||viewer.drawing||viewer.video)throw Error('Wrong tab accepted a frame')
        await new Promise((resolve,reject)=>{
          viewer.onframe=resolve
          viewer.onerror=()=>reject(Error('Image decode failed'))
          viewer.packet(packet,1)
        })
        const {width:w,height:h}=output
        const data=output.getContext('2d').getImageData(0,0,w,h).data
        let count=0,maxError=0
        // Avoid sampling the JPEG macroblock spanning a fractional CSS edge.
        const edge=hd?18:12
        for(const x of [8,w/4|0,(w>>1)-edge,(w>>1)+edge,3*w/4|0,w-9]){
          for(let y=5;y<h-5;y++){
            if(Math.abs(y-h/2)<edge)continue
            const c=colors[(x>=w/2?1:0)+(y>=h/2?2:0)]
            const offset=4*(y*w+x)
            for(let k=0;k<3;k++)maxError=Math.max(maxError,Math.abs(c[k]-data[offset+k]))
            count++
          }
        }
        return {width:w,height:h,count,maxError}
      },{bytes:frame.bytes,colors,hd})
      if(result.width===width&&result.height===height&&result.maxError<15)break
    }
    assert(result,'No frame in '+quality)
    assert.deepEqual([result.width,result.height],[width,height])
    assert(result.maxError<15,'Wrong pixel color or position in '+quality+' '+JSON.stringify(result))
    console.log(quality,width+'x'+height,result.count,'pixels checked, maximum channel error',result.maxError)
  }
  console.log('Image colors, scanlines, resizing, compatibility mode and tab isolation passed.')
}finally{await host.close()}
