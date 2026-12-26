const mac=/Mac|iPhone|iPad/.test(globalThis.navigator?.platform||'')
// The hidden text box always holds these, so a phone's Backspace has something to delete.
const PAD=' '.repeat(12)
// What turns one text into another at its end: characters to delete, then text to add.
export function difference(from,to){
  let same=0
  while(same<from.length&&same<to.length&&from[same]===to[same])same++
  if(same&&/[\ud800-\udbff]/.test(from[same-1]))same--
  return {remove:[...from.slice(same)].length,add:to.slice(same)}
}
// `hotkey` gets first look at each key. `zoom` receives steps of Ctrl+wheel. `tapped`
// hears about a tap while the browser still treats it as one, and may open the keyboard.
export function controls(canvas,keys,send,player,notify,transfer,{hotkey=()=>false,zoom=()=>{},tapped=()=>{}}={}) {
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
  let move,frame,wheel,glide,glideFrame,notches=0
  // Fingers by pointer ID, each with the small number the host knows it by.
  const fingers=new Map()
  let first,moved=false,dragged=false,sentAt=0
  const mod=e=>(e.altKey?1:0)|(e.ctrlKey?2:0)|(e.metaKey?4:0)|(e.shiftKey?8:0)
  function point(e,r=canvas.getBoundingClientRect()){
    return {x:r.width?(e.clientX-r.left)/r.width:0,y:r.height?(e.clientY-r.top)/r.height:0,mod:mod(e)}
  }
  // Someone is waiting to see what this does, so pictures are shown as soon as they arrive.
  // After a swipe the page keeps gliding, which is still their doing.
  function emit(action,p,extra={},urgent=400,calm=false){if(urgent)player.hurry?.(urgent,calm);send({type:'pointer',action,...p,...extra})}
  function flush(){
    if(frame){cancelAnimationFrame(frame);frame=null}
    if(dragged)touch('move',performance.now())
    if(move||wheel){
      const r=canvas.getBoundingClientRect()
      if(move)emit('move',point(move,r),{buttons:move.buttons},move.buttons?400:0)
      if(wheel)emit('wheel',wheel.raw?point(wheel,r):wheel,{dx:wheel.dx,dy:wheel.dy},700)
    }
    move=wheel=null
  }
  // Sends every finger on the screen, so the page sees what a real touch screen would.
  function touch(phase,now=performance.now()){
    const r=canvas.getBoundingClientRect(),points=[]
    let t=0
    for(const f of fingers.values()){
      const {x,y}=point(f,r)
      points.push([f.id,x,y,f.radius]);t=Math.max(t,f.t)
    }
    dragged=false;sentAt=now
    emit('touch',{points},{phase,t:t||now,now},phase==='end'&&moved?900:500,!moved)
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
  function finger(e,f=fingers.get(e.pointerId)){
    return Object.assign(f,{clientX:e.clientX,clientY:e.clientY,t:e.timeStamp,radius:Math.max(e.width||0,e.height||0)/2})
  }
  canvas.onpointerdown=e=>{
    e.preventDefault()
    stopGlide()
    player.unlock()
    canvas.setPointerCapture(e.pointerId)
    at={x:e.clientX,y:e.clientY}
    if(e.pointerType==='touch'){
      if(e.isPrimary)fingers.clear()
      const used=new Set([...fingers.values()].map(f=>f.id))
      let id=0
      while(used.has(id))id++
      fingers.set(e.pointerId,finger(e,{id}))
      clearTimeout(hold)
      if(fingers.size===1){
        first={x:e.clientX,y:e.clientY};moved=false
        // The host decides what holding does here: select text, open a menu or nothing.
        hold=setTimeout(()=>{
          moved=true
          emit('hold',point({clientX:first.x,clientY:first.y}))
        },480)
      }else moved=true
      touch('start')
      settle()
      return
    }
    if(!e.isPrimary)return
    if(document.activeElement!==keys)canvas.focus({preventScroll:true})
    count(e)
    flush()
    settle()
    emit('down',point(e),{button:e.button,buttons:e.buttons,count:clicks},400,true)
  }
  const follow=e=>{
    if(e.pointerType==='touch'){
      const f=fingers.get(e.pointerId)
      if(!f||e.clientX===f.clientX&&e.clientY===f.clientY)return
      finger(e)
      // A thumb rolls a little as it taps. Only a real movement is a drag.
      if(!moved){
        if(Math.hypot(e.clientX-first.x,e.clientY-first.y)<=8)return
        moved=true
        clearTimeout(hold)
      }
      dragged=true
      // Most browsers report once per screen refresh. Send that at once.
      if(performance.now()-sentAt>=7)touch('move')
      else schedule()
      return
    }
    if(!e.isPrimary)return
    move={clientX:e.clientX,clientY:e.clientY,altKey:e.altKey,ctrlKey:e.ctrlKey,metaKey:e.metaKey,shiftKey:e.shiftKey,buttons:e.buttons}
    // A drag is watched as closely as a finger. Hovering can wait for the next refresh.
    if(e.buttons&&performance.now()-sentAt>=7){sentAt=performance.now();flush()}
    else schedule()
  }
  canvas.onpointermove=follow
  // Browsers hold ordinary moves back until the next screen refresh. Where there are raw
  // ones, they save that wait.
  canvas.addEventListener('pointerrawupdate',e=>{if(e.pointerType==='touch'||e.buttons)follow(e)})
  let tap=null
  function release(e){
    if(e.pointerType==='touch'){
      if(!fingers.has(e.pointerId))return
      clearTimeout(hold)
      const up=e.type==='pointerup'
      const f=fingers.get(e.pointerId)
      // Each point keeps its own time. Dated at the release, or sent twice, the last one
      // would make a flick look slower than it was.
      if(dragged)touch('move')
      if(moved&&up&&(e.clientX!==f.clientX||e.clientY!==f.clientY)){finger(e);touch('move')}
      if(up&&!moved)tap=point({clientX:first.x,clientY:first.y})
      fingers.delete(e.pointerId)
      if(!up)fingers.clear()
      const now=performance.now()
      dragged=false;sentAt=now
      if(fingers.size)touch('end')
      else emit('touch',{points:[]},{phase:up?'end':'cancel',t:e.timeStamp,now},moved?900:500,!moved)
      return
    }
    if(!e.isPrimary)return
    flush()
    emit('up',point(e),{button:e.button,buttons:e.buttons,count:clicks},400,true)
  }
  canvas.onpointerup=canvas.onpointercancel=release
  // Stops the phone's own magnifier, zoom and copies of each touch as mouse events.
  canvas.addEventListener('touchstart',e=>e.preventDefault(),{passive:false})
  // Of all the events in a tap, this is the one every phone lets open the keyboard.
  canvas.addEventListener('touchend',e=>{
    e.preventDefault()
    if(tap)tapped(tap)
    tap=null
  },{passive:false})
  canvas.addEventListener('wheel',e=>{
    e.preventDefault()
    const mul=e.deltaMode===1?18:e.deltaMode===2?canvas.clientHeight:1
    const p={clientX:e.clientX,clientY:e.clientY,altKey:e.altKey,ctrlKey:e.ctrlKey,metaKey:e.metaKey,shiftKey:e.shiftKey},dx=e.deltaX*mul,dy=e.deltaY*mul
    if(e.ctrlKey){
      // A trackpad pinch arrives as many small steps, a wheel as large ones.
      notches+=Math.max(-50,Math.min(50,dy))
      if(Math.abs(notches)>=50){zoom('step',notches<0?1:-1);notches=0}
      return
    }
    if(Math.max(Math.abs(dx),Math.abs(dy))>=40)ease(p,dx,dy,.42,true)
    else scroll(p,dx,dy,true)
  },{passive:false})
  canvas.oncontextmenu=e=>e.preventDefault()
  function key(e){
    if(e.isComposing||e.key==='Process'||e.key==='Unidentified'||e.key==='Dead')return
    // The text box takes these itself, together with what a phone's keyboard makes of them.
    if(e.target===keys&&(e.key.length===1||e.key==='Backspace')&&!e.ctrlKey&&!e.metaKey&&!e.altKey)return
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
    if(e.target===keys&&down)settle()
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
  }
  const press=key=>{type({type:'key',key,down:true});type({type:'key',key,down:false})}
  // Phone keyboards rewrite words as they go: suggestions, corrections, swiping, dictation.
  // Passing on what changed in the box covers all of them, letter by letter.
  let written=PAD
  function settle(){
    if(keys.value!==PAD)keys.value=PAD
    written=PAD
    if(document.activeElement===keys)keys.setSelectionRange(PAD.length,PAD.length)
  }
  keys.addEventListener('focus',settle)
  keys.oninput=e=>{
    const now=keys.value,{remove,add}=difference(written,now)
    written=now
    for(let i=0;i<remove;i++)press('Backspace')
    add.split('\n').forEach((text,i)=>{
      if(i)press('Enter')
      if(text)type({type:'text',text})
    })
    // Start afresh between words, before the padding or the memory of old text runs out.
    if(!e.isComposing&&(add.includes('\n')||now.length>400||now.length<4))settle()
  }
  window.addEventListener('blur',()=>type({type:'release'}))
  return {
    point,
    get at(){return at},
    paste(){type(async()=>transfer.paste(await transfer.fromButton()))},
    reset(){
      queue=[];clearTimeout(hold)
      fingers.clear();moved=dragged=false;tap=null
      cancelAnimationFrame(frame);stopGlide()
      move=wheel=frame=null
      lastClick=clicks=0
    }
  }
}
