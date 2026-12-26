const mac=/Mac|iPhone|iPad/.test(globalThis.navigator?.platform||'')
// `hotkey` gets first look at each key. `zoom` receives pinches and Ctrl+wheel.
export function controls(canvas,keys,send,player,notify,transfer,{hotkey=()=>false,zoom=()=>{}}={}) {
  // Typing waits for a paste that is still uploading, so the order stays right.
  let queue=[],draining=false,at={x:0,y:0},hold
  function type(job){if(job?.down!==false&&job?.type!=='release')player.hurry?.();queue.push(job);if(!draining)drain()}
  async function drain(){
    draining=true
    while(queue.length){
      const job=queue.shift()
      if(typeof job!=='function'){send(job);continue}
      try{await job()}catch(e){notify(e.message)}
    }
    draining=false
  }
  let lastClick=0,clicks=0,lastX=0,lastY=0
  let touch,move,frame,wheel,drag,flung=-Infinity,glide,glideFrame,pinch=0,notches=0
  const fingers=new Map()
  const spread=()=>{const [a,b]=fingers.values();return Math.max(20,Math.hypot(a.x-b.x,a.y-b.y))}
  const mod=e=>(e.altKey?1:0)|(e.ctrlKey?2:0)|(e.metaKey?4:0)|(e.shiftKey?8:0)
  function point(e,r=canvas.getBoundingClientRect()){
    return {x:r.width?(e.clientX-r.left)/r.width:0,y:r.height?(e.clientY-r.top)/r.height:0,mod:mod(e)}
  }
  function emit(action,p,extra={}){if(action!=='move')player.hurry?.();send({type:'pointer',action,...p,...extra})}
  function flush(){
    if(frame){cancelAnimationFrame(frame);frame=null}
    if(move||wheel||drag){
      const r=canvas.getBoundingClientRect()
      if(drag)finger('move',drag,r)
      if(move)emit('move',{x:r.width?(move.x-r.left)/r.width:0,y:r.height?(move.y-r.top)/r.height:0,mod:move.mod},{buttons:move.buttons})
      if(wheel){
        const p=wheel.raw?{x:r.width?(wheel.x-r.left)/r.width:0,y:r.height?(wheel.y-r.top)/r.height:0,mod:wheel.mod}:{x:wheel.x,y:wheel.y,mod:wheel.mod}
        emit('wheel',p,{dx:wheel.dx,dy:wheel.dy})
      }
    }
    move=wheel=drag=null
  }
  function finger(phase,e,r){emit('touch',point(e,r),{phase,t:e.timeStamp,now:performance.now()})}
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
  // Eases large steps from a mouse wheel across frames instead of jumping.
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
    if(e.pointerType==='touch'){
      fingers.set(e.pointerId,{x:e.clientX,y:e.clientY})
      if(fingers.size===2){
        clearTimeout(hold)
        if(touch?.down){drag=null;finger('cancel',e)}
        touch=null
        pinch=spread();zoom('start')
      }
      if(!e.isPrimary)return
    }
    canvas.setPointerCapture(e.pointerId)
    if(document.activeElement!==keys)canvas.focus({preventScroll:true})
    count(e)
    at={x:e.clientX,y:e.clientY}
    const p=point(e)
    if(e.pointerType==='touch'){
      // A page still gliding stops under the finger. That touch isn't a tap.
      const caught=e.timeStamp-flung<1200
      const start={clientX:e.clientX,clientY:e.clientY,timeStamp:e.timeStamp}
      touch={p,x:e.clientX,y:e.clientY,start,caught,down:e.timeStamp-flung<4000}
      if(touch.down)finger('start',start)
      flung=-Infinity
      // Holding a finger still is a right-click.
      clearTimeout(hold)
      hold=setTimeout(()=>{
        if(!touch||touch.scrolling||touch.caught)return
        if(touch.down)finger('cancel',{...touch.start,timeStamp:performance.now()})
        touch=null
        emit('move',p)
        emit('down',p,{button:2,buttons:2,count:1})
        emit('up',p,{button:2,buttons:0,count:1})
      },450)
      return
    }
    flush()
    emit('down',p,{button:e.button,buttons:e.buttons,count:clicks})
  }
  canvas.onpointermove=e=>{
    if(fingers.has(e.pointerId)){
      fingers.set(e.pointerId,{x:e.clientX,y:e.clientY})
      if(pinch){if(fingers.size===2)zoom('to',spread()/pinch);return}
    }
    if(!e.isPrimary)return
    if(e.pointerType==='touch'){
      if(!touch)return
      if(!touch.scrolling&&Math.hypot(touch.x-e.clientX,touch.y-e.clientY)>5){
        touch.scrolling=true
        clearTimeout(hold)
        if(!touch.down)finger('start',touch.start)
        touch.down=true
      }
      if(touch.scrolling){drag={clientX:e.clientX,clientY:e.clientY,timeStamp:e.timeStamp};schedule()}
      return
    }
    move={x:e.clientX,y:e.clientY,mod:mod(e),buttons:e.buttons};schedule()
  }
  function release(e){
    fingers.delete(e.pointerId)
    if(pinch){
      if(!fingers.size){pinch=0;zoom('end')}
      touch=null;return
    }
    if(!e.isPrimary)return
    clearTimeout(hold)
    flush()
    if(e.pointerType==='touch'){
      if(touch?.scrolling){
        finger(e.type==='pointerup'?'end':'cancel',e)
        flung=e.timeStamp
      }else if(touch?.down)finger('cancel',e)
      if(touch&&!touch.scrolling&&!touch.caught&&e.type==='pointerup'){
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
    if(e.ctrlKey){
      // A trackpad pinch arrives as many small steps, a wheel as large ones.
      notches+=Math.max(-50,Math.min(50,dy))
      if(Math.abs(notches)>=50){zoom('step',notches<0?1:-1);notches=0}
      return
    }
    if(Math.max(Math.abs(dx),Math.abs(dy))>=40)ease(p,dx,dy,.24,true)
    else scroll(p,dx,dy,true)
  },{passive:false})
  canvas.oncontextmenu=e=>e.preventDefault()
  function key(e){
    if(e.isComposing||e.key==='Process'||e.key==='Unidentified'||e.key==='Dead')return
    if(e.target===keys&&e.key.length===1&&!e.ctrlKey&&!e.metaKey)return
    const down=e.type==='keydown'
    if(down&&hotkey(e)){e.preventDefault();return}
    // AltGr reaches Windows as Ctrl+Alt. Let go of those, then send the character it made.
    if(e.key==='AltGraph'){
      e.preventDefault()
      if(down)for(const key of ['Control','Alt'])type({type:'key',key,down:false})
      return
    }
    const graph=e.getModifierState('AltGraph')
    if(graph&&(e.key==='Control'||e.key==='Alt')){e.preventDefault();return}
    if(e.key.length===1&&!e.metaKey&&(graph||mac&&e.altKey&&!e.ctrlKey)){
      e.preventDefault()
      if(down)type({type:'text',text:e.key})
      return
    }
    // These become a paste event with this device's clipboard.
    if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='v'||e.shiftKey&&e.key==='Insert')return
    e.preventDefault()
    if(e.key.length===1&&e.key.charCodeAt(0)>126){
      if(down)type({type:'text',text:e.key})
      return
    }
    type({type:'key',key:e.key==='Meta'?'Control':e.key,down})
    // macOS never reports the release of a key pressed along with Command.
    if(down&&e.metaKey&&e.key!=='Meta')type({type:'key',key:e.key,down:false})
  }
  for(const el of [canvas,keys]){
    el.onkeydown=el.onkeyup=key
    el.onblur=()=>type({type:'release'})
    el.onpaste=e=>{
      e.preventDefault()
      const content=transfer.fromEvent(e.clipboardData)
      type(()=>transfer.paste(content))
    }
    el.oncompositionend=e=>{if(e.data)type({type:'text',text:e.data});keys.value=''}
  }
  keys.onbeforeinput=e=>{
    if(e.isComposing)return
    e.preventDefault()
    const k={deleteContentBackward:'Backspace',deleteContentForward:'Delete',insertLineBreak:'Enter',insertParagraph:'Enter'}[e.inputType]
    if(k){type({type:'key',key:k,down:true});type({type:'key',key:k,down:false})}
    else if(e.data&&e.inputType!=='insertFromPaste')type({type:'text',text:e.data})
  }
  window.addEventListener('blur',()=>type({type:'release'}))
  return {
    point,
    get at(){return at},
    paste(){type(async()=>transfer.paste(await transfer.fromButton()))},
    reset(){
      queue=[];clearTimeout(hold)
      fingers.clear();pinch=0
      cancelAnimationFrame(frame);stopGlide()
      touch=move=wheel=drag=frame=null;flung=-Infinity
      lastClick=clicks=0
    }
  }
}
