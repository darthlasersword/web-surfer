export function controls(canvas,keys,send,player,notify) {
  let lastClick=0,clicks=0,lastX=0,lastY=0
  let touch,move,frame,wheel,glide,glideFrame
  const mod=e=>(e.altKey?1:0)|(e.ctrlKey?2:0)|(e.metaKey?4:0)|(e.shiftKey?8:0)
  function point(e,r=canvas.getBoundingClientRect()){
    return {x:r.width?(e.clientX-r.left)/r.width:0,y:r.height?(e.clientY-r.top)/r.height:0,mod:mod(e)}
  }
  function emit(action,p,extra={}){send({type:'pointer',action,...p,...extra})}
  function flush(){
    if(frame){cancelAnimationFrame(frame);frame=null}
    if(move||wheel){
      const r=canvas.getBoundingClientRect()
      if(move)emit('move',{x:r.width?(move.x-r.left)/r.width:0,y:r.height?(move.y-r.top)/r.height:0,mod:move.mod},{buttons:move.buttons})
      if(wheel){
        const p=wheel.raw?{x:r.width?(wheel.x-r.left)/r.width:0,y:r.height?(wheel.y-r.top)/r.height:0,mod:wheel.mod}:{x:wheel.x,y:wheel.y,mod:wheel.mod}
        emit('wheel',p,{dx:wheel.dx,dy:wheel.dy})
      }
    }
    move=wheel=null
  }
  function schedule(){
    if(!frame)frame=requestAnimationFrame(flush)
  }
  function count(e){
    const now=performance.now()
    clicks=now-lastClick<420&&Math.hypot(e.clientX-lastX,e.clientY-lastY)<6?clicks%3+1:1
    lastClick=now;lastX=e.clientX;lastY=e.clientY
  }
  function scroll(p,dx,dy,raw=false){
    wheel={...p,raw,dx:(wheel?.dx||0)+dx,dy:(wheel?.dy||0)+dy}
    schedule()
  }
  // Eases large steps (mouse wheels, touch flings) across frames instead of jumping.
  function ease(p,dx,dy,rate,raw){
    const cap=v=>Math.max(-4000,Math.min(4000,v))
    glide={p,dx:cap((glide?.dx||0)+dx),dy:cap((glide?.dy||0)+dy),rate,raw}
    if(!glideFrame)glideFrame=requestAnimationFrame(step)
  }
  function step(){
    glideFrame=0
    if(!glide)return
    const {rate}=glide
    const part=v=>Math.abs(v)<1.5?v:v*rate
    const sx=part(glide.dx),sy=part(glide.dy)
    glide.dx-=sx;glide.dy-=sy
    wheel={...glide.p,raw:glide.raw,dx:sx,dy:sy}
    flush()
    if(Math.abs(glide.dx)<.05&&Math.abs(glide.dy)<.05)glide=null
    else glideFrame=requestAnimationFrame(step)
  }
  function stopGlide(){glide=null;cancelAnimationFrame(glideFrame);glideFrame=0}
  canvas.onpointerdown=e=>{
    e.preventDefault()
    stopGlide()
    player.unlock()
    if(e.pointerType==='touch'&&!e.isPrimary)return
    canvas.setPointerCapture(e.pointerId)
    if(document.activeElement!==keys)canvas.focus({preventScroll:true})
    count(e)
    const p=point(e)
    if(e.pointerType==='touch'){
      touch={p,x:e.clientX,y:e.clientY,t:e.timeStamp,vx:0,vy:0}
      return
    }
    flush()
    emit('down',p,{button:e.button,buttons:e.buttons,count:clicks})
  }
  canvas.onpointermove=e=>{
    if(!e.isPrimary)return
    if(e.pointerType==='touch'){
      if(!touch)return
      const dx=touch.x-e.clientX,dy=touch.y-e.clientY
      if(touch.scrolling||Math.hypot(dx,dy)>5){
        touch.scrolling=true
        scroll(touch.p,dx*1.3,dy*1.3)
        const dt=Math.max(1,e.timeStamp-touch.t)
        touch.vx=touch.vx*.6+dx*1.3/dt*.4;touch.vy=touch.vy*.6+dy*1.3/dt*.4
        touch.t=e.timeStamp
        touch.x=e.clientX;touch.y=e.clientY
      }
      return
    }
    move={x:e.clientX,y:e.clientY,mod:mod(e),buttons:e.buttons};schedule()
  }
  function release(e){
    if(!e.isPrimary)return
    flush()
    if(e.pointerType==='touch'){
      if(touch?.scrolling&&e.type==='pointerup'&&e.timeStamp-touch.t<90&&Math.hypot(touch.vx,touch.vy)>.25)ease(touch.p,touch.vx*260,touch.vy*260,.075,false)
      if(touch&&!touch.scrolling&&e.type==='pointerup'){
        emit('move',touch.p)
        emit('down',touch.p,{button:0,buttons:1,count:clicks})
        emit('up',touch.p,{button:0,buttons:0,count:clicks})
      }
      touch=null
    }else emit('up',point(e),{button:e.button,buttons:e.buttons,count:clicks})
  }
  canvas.onpointerup=canvas.onpointercancel=release
  canvas.addEventListener('wheel',e=>{
    e.preventDefault()
    const mul=e.deltaMode===1?18:e.deltaMode===2?canvas.clientHeight:1
    const p={x:e.clientX,y:e.clientY,mod:mod(e)},dx=e.deltaX*mul,dy=e.deltaY*mul
    if(!e.ctrlKey&&Math.max(Math.abs(dx),Math.abs(dy))>=40)ease(p,dx,dy,.24,true)
    else scroll(p,dx,dy,true)
  },{passive:false})
  canvas.oncontextmenu=e=>e.preventDefault()
  function key(e){
    if(e.isComposing||e.key==='Process'||e.key==='Unidentified'||e.key==='Dead')return
    if(e.target===keys&&e.key.length===1&&!e.ctrlKey&&!e.metaKey)return
    const down=e.type==='keydown'
    const shortcut=e.ctrlKey||e.metaKey
    if(shortcut&&e.key.toLowerCase()==='v')return
    if(shortcut&&e.key.toLowerCase()==='c'){
      if(down)send({type:'copy'})
      e.preventDefault();return
    }
    e.preventDefault()
    if(e.key.length===1&&e.key.charCodeAt(0)>126){
      if(down)send({type:'text',text:e.key})
      return
    }
    send({type:'key',key:e.key==='Meta'?'Control':e.key,down})
  }
  for(const el of [canvas,keys]){
    el.onkeydown=el.onkeyup=key
    el.onblur=()=>send({type:'release'})
    el.onpaste=e=>{
      e.preventDefault()
      send({type:'text',text:e.clipboardData.getData('text/plain').slice(0,32768)})
    }
    el.oncompositionend=e=>{if(e.data)send({type:'text',text:e.data});keys.value=''}
  }
  keys.onbeforeinput=e=>{
    if(e.isComposing)return
    e.preventDefault()
    const k={deleteContentBackward:'Backspace',deleteContentForward:'Delete',insertLineBreak:'Enter',insertParagraph:'Enter'}[e.inputType]
    if(k){send({type:'key',key:k,down:true});send({type:'key',key:k,down:false})}
    else if(e.data&&e.inputType!=='insertFromPaste')send({type:'text',text:e.data})
  }
  window.addEventListener('blur',()=>send({type:'release'}))
  return {
    reset(){
      cancelAnimationFrame(frame);stopGlide()
      touch=move=wheel=frame=null
      lastClick=clicks=0
    },
    async copy(text){
      try{await navigator.clipboard.writeText(text);notify('Copied')}
      catch{notify('Your browser blocked clipboard access.')}
    }
  }
}
