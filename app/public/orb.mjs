import {node,read,siteIcon,write} from './dom.mjs'
// The circle that stands in for the address bar on a phone. Tap it to open the
// bar, or drag it anywhere. Its place is kept as a share of the free space, so it
// stays reachable after the phone turns or the keyboard opens.
export function floating(box,button,shown,open){
  const edge=8,size=54
  const saved=read('orb',null),share=v=>Number.isFinite(v)?Math.min(1,Math.max(0,v)):1
  let at=saved?{x:share(saved.x),y:share(saved.y)}:{x:1,y:.96},grab=null,mark=''
  function area(){
    const v=window.visualViewport,s=getComputedStyle(box)
    const inset=side=>parseFloat(s.getPropertyValue('padding-'+side))||0
    const left=(v?.offsetLeft||0)+edge+inset('left'),top=(v?.offsetTop||0)+edge+inset('top')
    return {left,top,
      width:Math.max(0,(v?.width||innerWidth)-size-edge*2-inset('left')-inset('right')),
      height:Math.max(0,(v?.height||innerHeight)-size-edge*2-inset('top')-inset('bottom'))}
  }
  function place(){
    box.hidden=!shown()
    if(box.hidden)return
    const a=area(),x=a.left+a.width*at.x,y=a.top+a.height*at.y
    box.style.transform='translate('+x+'px,'+y+'px)'
    // The keyboard button sits on whichever side has room for it.
    box.classList.toggle('below',y<a.top+60)
  }
  function moveTo(x,y){
    const a=area()
    at={x:a.width?share((x-a.left)/a.width):1,y:a.height?share((y-a.top)/a.height):1}
    place()
  }
  button.onpointerdown=e=>{
    if(!e.isPrimary||e.button)return
    const r=box.getBoundingClientRect()
    grab={id:e.pointerId,x:e.clientX,y:e.clientY,dx:e.clientX-r.left,dy:e.clientY-r.top,moved:false}
    button.setPointerCapture(e.pointerId)
  }
  button.onpointermove=e=>{
    if(grab?.id!==e.pointerId)return
    if(!grab.moved&&Math.hypot(e.clientX-grab.x,e.clientY-grab.y)<8)return
    grab.moved=true
    box.classList.add('held')
    moveTo(e.clientX-grab.dx,e.clientY-grab.dy)
  }
  let dropped=false
  button.onpointerup=button.onpointercancel=e=>{
    if(grab?.id!==e.pointerId)return
    dropped=grab.moved
    if(dropped)write('orb',at)
    grab=null
    box.classList.remove('held')
    if(dropped)setTimeout(()=>dropped=false,60)
  }
  button.onclick=()=>{if(!dropped)open();dropped=false}
  button.oncontextmenu=e=>e.preventDefault()
  button.onkeydown=e=>{
    const step={ArrowLeft:[-24,0],ArrowRight:[24,0],ArrowUp:[0,-24],ArrowDown:[0,24]}[e.key]
    if(!step)return
    e.preventDefault()
    const r=box.getBoundingClientRect()
    moveTo(r.left+step[0],r.top+step[1])
    write('orb',at)
  }
  window.addEventListener('resize',place)
  window.visualViewport?.addEventListener('resize',place)
  window.visualViewport?.addEventListener('scroll',place)
  return {
    place,
    show(tab){
      box.classList.toggle('busy',!!tab.loading)
      const next=(tab.url||'')+'|'+(tab.icon||'')
      if(next===mark)return
      mark=next
      let img
      if(tab.url)img=siteIcon(tab.url,tab.icon)
      else{img=node('img');img.alt='';img.draggable=false;img.src='/wave.svg'}
      button.firstElementChild.replaceChildren(img)
    }
  }
}
