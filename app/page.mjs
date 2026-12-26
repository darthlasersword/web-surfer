// Scripts that run inside remote pages. Both are turned into source text, so
// neither can use anything from this module's scope.

// Runs in an isolated Chromium execution world. Remote content never sees the
// host socket, authentication material or the contents of other tabs.
export function observePage(name,touch){
  const post=data=>globalThis[name](JSON.stringify(data))
  let lastCursor
  function report(e){
    const el=e.composedPath()[0]
    if(!(el instanceof Element))return
    const cursor=getComputedStyle(el).cursor
    if(lastCursor!==cursor){lastCursor=cursor;post({type:'cursor',cursor})}
  }
  for(const ev of ['pointerover','pointerdown'])addEventListener(ev,report,true)

  // Tells the viewer when there is something to type into, so a phone can bring up its keyboard.
  const typed=el=>el instanceof Element&&!el.matches(':disabled,:read-only,[inputmode=none]')&&
    (el instanceof HTMLTextAreaElement||el instanceof HTMLInputElement&&/^(text|search|url|email|tel|number|password)$/.test(el.type)||el.isContentEditable)
  function focused(){
    let el=document.activeElement
    while(el?.shadowRoot?.activeElement)el=el.shadowRoot.activeElement
    return el
  }
  let editing=false,settle
  function edit(tapped){
    const el=focused(),on=typed(el)
    if(on===editing&&!tapped)return
    editing=on
    post({type:'editing',on,tapped:on&&!!tapped,mode:on?el.inputMode||{email:'email',tel:'tel',number:'decimal',url:'url',search:'search'}[el.type]||'':''})
  }
  let tappedAt=-Infinity
  for(const ev of ['focusin','focusout'])addEventListener(ev,()=>{
    // Going from one field to the next passes through neither.
    clearTimeout(settle)
    settle=setTimeout(()=>{edit(performance.now()-tappedAt<700);fields()},ev==='focusin'?0:60)
  },true)
  addEventListener('pointerup',e=>{if(e.isTrusted)tappedAt=performance.now()},true)
  addEventListener('click',e=>{if(e.isTrusted&&typed(focused())&&e.composedPath().includes(focused()))edit(true)},true)

  // Phones only open the keyboard during the tap itself, before the page can answer. So the
  // viewer is told in advance where the fields are.
  let sentFields='[]'
  function fields(){
    if(!touch||window!==top||document.hidden)return
    const boxes=[],v=visualViewport
    for(const el of document.querySelectorAll('input,textarea,[contenteditable]')){
      if(boxes.length>=40)break
      const r=el.getBoundingClientRect()
      if(r.width<8||r.height<8||r.bottom<0||r.top>innerHeight||r.right<0||r.left>innerWidth||!typed(el))continue
      const top=document.elementFromPoint(Math.min(innerWidth-1,Math.max(0,r.left+r.width/2)),Math.min(innerHeight-1,Math.max(0,r.top+r.height/2)))
      if(!top||!(el.contains(top)||top.contains(el)||top.shadowRoot?.contains(el)))continue
      boxes.push([(r.left-v.offsetLeft)/v.width,(r.top-v.offsetTop)/v.height,r.width/v.width,r.height/v.height].map(n=>Math.round(n*1000)/1000))
    }
    const text=JSON.stringify(boxes)
    if(text===sentFields)return
    sentFields=text
    post({type:'fields',boxes})
  }
  if(touch&&window===top){
    addEventListener('scrollend',fields,true)
    visualViewport.addEventListener('scrollend',fields);visualViewport.addEventListener('resize',fields)
    setInterval(fields,700)
  }
  // Chromium places fingers and clicks by a page's zoom, so the host has to know it.
  if(window===top){
    let zoomed=0
    const scale=()=>{if(visualViewport.scale!==zoomed)post({type:'scale',value:zoomed=visualViewport.scale})}
    visualViewport.addEventListener('resize',scale);addEventListener('pageshow',scale);scale()
    // What was in view when the second finger came down, or else what is now.
    globalThis.surfView=()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>{
      const v=visualViewport,r=document.documentElement.getBoundingClientRect()
      done({scale:v.scale,left:v.pageLeft,top:v.pageTop,...begun,early:!!begun,w:v.width*v.scale,h:v.height*v.scale,rootX:r.left+scrollX,rootY:r.top+scrollY,
        endX:Math.max(innerWidth,document.scrollingElement?.scrollWidth||0),endY:Math.max(innerHeight,document.scrollingElement?.scrollHeight||0)})
    })))
  }
  // Two fingers belong to the page until the browser takes them for itself, which is what
  // cancelled pointers mean. If the page allows zooming there, the host does the rest.
  let taken=false,fingers=[],begun=null
  const zooms=el=>{
    for(let n=el;n instanceof Element;n=n.parentElement??n.getRootNode().host)if(!/auto|manipulation|pinch-zoom/.test(getComputedStyle(n).touchAction))return false
    return true
  }
  const pinch=()=>{if(taken&&fingers.length>1&&fingers.every(f=>zooms(f.target)))post({type:'pinch'})}
  addEventListener('pointercancel',e=>{if(e.isTrusted&&e.pointerType==='touch'&&!taken){taken=true;pinch()}},true)
  addEventListener('touchstart',e=>{if(!e.isTrusted)return;
    fingers=[...e.touches]
    const v=visualViewport
    if(fingers.length<2){taken=false;begun=null}
    else begun??={scale:v.scale,left:v.pageLeft,top:v.pageTop}
    pinch()
  },{capture:true,passive:true})
  addEventListener('touchend',e=>{if(!e.isTrusted)return;fingers=[...e.touches];if(fingers.length<2)begun=null},{capture:true,passive:true})
  // Pages of short videos and the like ask to stop at every item. Finds the list that does.
  const up=n=>n.parentElement??n.getRootNode().host
  function listOf(n){
    for(;n instanceof Element;n=up(n))if(/mandatory/.test(getComputedStyle(n).scrollSnapType)&&itemsOf(n).length)return n
  }
  // The items are looked up from the list, as a player may float above them instead of being in one.
  const known=new WeakMap()
  function itemsOf(list){
    const now=performance.now(),had=known.get(list)
    if(had&&now-had.at<1000&&had.items.every(i=>i.isConnected))return had.items
    const items=[],queue=[...list.children]
    for(let i=0;i<queue.length&&i<600;i++){
      const style=getComputedStyle(queue[i])
      if(style.scrollSnapAlign!=='none'){if(style.scrollSnapStop==='always')items.push(queue[i])}
      else queue.push(...queue[i].children,...queue[i].shadowRoot?.children||[])
    }
    known.set(list,{at:now,items})
    return items
  }
  // How far apart its items are, and how far it is past the nearest one.
  function stops(list){
    const axis=/^(y|block|both)/.test(getComputedStyle(list).scrollSnapType)?'y':'x',side=axis==='y'?'top':'left'
    const from=list.getBoundingClientRect()[side],at=itemsOf(list).map(i=>i.getBoundingClientRect()).filter(r=>r.width&&r.height).map(r=>r[side]-from).sort((a,b)=>Math.abs(a)-Math.abs(b))
    if(!at.length)return
    let size=Infinity
    for(const x of at)if(Math.abs(x-at[0])>40)size=Math.min(size,Math.abs(x-at[0]))
    return size<Infinity?{axis,size,into:-at[0]}:undefined
  }
  // For a finger the host sees to it. See `carry` there.
  addEventListener('touchstart',e=>{
    if(!e.isTrusted||e.touches.length>1)return
    const list=listOf(e.composedPath()[0]),{axis='',size=0,into=0}=list&&stops(list)||{}
    post({type:'stops',axis,size,into})
  },{capture:true,passive:true})
  // A notch of the wheel is too little for Chromium to leave an item, so it would slip back.
  // Here one notch, or one stroke on a trackpad, moves on by one.
  let wheel={}
  function onWheel(e){
    if(!e.isTrusted||!e.cancelable||e.defaultPrevented||e.ctrlKey||e.shiftKey)return
    const path=e.composedPath()[0],list=e.currentTarget
    if(!e.deltaY||Math.abs(e.deltaX)>Math.abs(e.deltaY)||listOf(path)!==list)return
    const found=stops(list),way=Math.sign(e.deltaY)
    if(found?.axis!=='y')return
    // Something inside the item, such as its comments, may have scrolling of its own.
    for(let n=path;n!==list&&n instanceof Element;n=up(n))
      if(n.scrollHeight>n.clientHeight+1&&/auto|scroll/.test(getComputedStyle(n).overflowY)&&(way>0?n.scrollTop+n.clientHeight<n.scrollHeight-1:n.scrollTop>0))return
    e.preventDefault()
    // The event's own time, as a busy page may only get round to it later.
    const now=e.timeStamp,size=Math.abs(e.deltaY),w=list===wheel.list?wheel:wheel={list,at:-1e9,stepped:-1e9}
    // A stroke only fades once it is made. Growing again means that there is another.
    if(now-w.at>200||way!==w.way||w.done&&now-w.stepped>250&&size>Math.max(12,w.low*2.5)){w.sum=0;w.done=false}
    w.at=now;w.way=way;w.sum+=size
    if(w.done){w.low=Math.min(w.low,size);return}
    if(w.sum<20)return
    const from=now-w.stepped<600?w.goal:list.scrollTop-found.into
    w.done=true;w.stepped=now;w.low=size;w.goal=Math.max(0,Math.min(list.scrollHeight-list.clientHeight,from+way*found.size))
    list.scrollTo({top:w.goal,behavior:'smooth'})
  }
  // Listening for the wheel slows it down, so only such lists are listened to.
  const wheeled=new WeakSet()
  let over
  function watchWheel(e){
    const target=e.composedPath()[0]
    if(!e.isTrusted||target===over)return
    over=target
    const list=listOf(target)
    if(list&&!wheeled.has(list)){wheeled.add(list);list.addEventListener('wheel',onWheel,{passive:false})}
  }
  addEventListener('pointerover',e=>{if(e.pointerType==='mouse')watchWheel(e)},{capture:true,passive:true})
  // The list may have been made under a pointer that hasn't moved since.
  let turned=-1e9
  addEventListener('wheel',e=>{
    if(e.timeStamp-turned>300){over=null;watchWheel(e)}
    turned=e.timeStamp
  },{capture:true,passive:true})
  // How well a playing video keeps up, once a second. See `Ease`.
  let filming=0,film,had
  function filmed(){
    let best,area=0
    for(const v of document.querySelectorAll('video')){
      if(v.paused||v.ended||v.readyState<3)continue
      const r=v.getBoundingClientRect(),w=Math.min(innerWidth,r.right)-Math.max(0,r.left),h=Math.min(innerHeight,r.bottom)-Math.max(0,r.top)
      if(w>innerWidth/4&&h>80&&w*h>area){best=v;area=w*h}
    }
    if(!best){
      if(![...document.querySelectorAll('video')].some(v=>!v.paused)){clearInterval(filming);filming=0;film=null}
      return
    }
    const q=best.getVideoPlaybackQuality(),last=had
    had={frames:q.totalVideoFrames,dropped:q.droppedVideoFrames}
    if(best===film&&had.frames>=last.frames)post({type:'film',frames:had.frames-last.frames,dropped:had.dropped-last.dropped})
    film=best
  }
  addEventListener('playing',e=>{
    if(!e.isTrusted||!(e.target instanceof HTMLVideoElement))return
    if(!filming)filming=setInterval(filmed,1000)
    // Says so before the first flick, as the page may be too busy to answer during it.
    if(listOf(e.target))post({type:'snaps'})
  },true)
  // Whether the page keeps a finger to itself.
  let kept=false
  addEventListener('touchstart',e=>{kept=false;setTimeout(()=>{kept=e.defaultPrevented})},{capture:true,passive:true})

  const linkAt=e=>e.composedPath().find(el=>el instanceof HTMLAnchorElement&&el.href)
  function openLink(e){
    if(!e.isTrusted||!(e.button===1||e.button===0&&(e.ctrlKey||e.metaKey)))return
    const a=linkAt(e)
    if(!a||!/^https?:$/.test(a.protocol)||a.hasAttribute('download'))return
    e.preventDefault()
    e.stopImmediatePropagation()
    post({type:'link',url:a.href,focus:e.shiftKey})
  }
  addEventListener('click',openLink,true)
  addEventListener('auxclick',openLink,true)

  // Drop-down lists, calendars and color pickers are separate windows that never
  // reach the picture stream. Hand them to the viewer, which draws its own.
  let picking
  const listed=el=>el instanceof HTMLSelectElement&&!el.multiple&&el.size<2&&!el.disabled&&getComputedStyle(el).appearance!=='base-select'
  const dated=el=>el instanceof HTMLInputElement&&/^(date|time|month|week|datetime-local|color)$/.test(el.type)&&!el.disabled&&!el.readOnly
  function offer(el){
    picking=el
    const r=el.getBoundingClientRect(),v=visualViewport
    const box=window===top?{x:(r.left-v.offsetLeft)/v.width,y:(r.top-v.offsetTop)/v.height,w:r.width/v.width,h:r.height/v.height}:null
    if(!listed(el))return post({type:'pick',kind:el.type,value:el.value,min:el.min,max:el.max,step:el.step,box})
    const options=[...el.options].slice(0,3000).map(o=>{
      const group=o.parentElement instanceof HTMLOptGroupElement?o.parentElement:null
      return {text:(o.label||o.text).trim().slice(0,160),off:o.disabled||!!group?.disabled,hide:o.hidden||getComputedStyle(o).display==='none',group:group?.label.slice(0,160)}
    })
    post({type:'pick',kind:'select',index:el.selectedIndex,options,box})
  }
  addEventListener('mousedown',e=>{
    if(!e.isTrusted||e.button)return
    const el=e.composedPath().find(n=>n instanceof HTMLSelectElement)
    if(!el||!listed(el))return
    e.preventDefault()
    el.focus()
    offer(el)
  },true)
  addEventListener('click',e=>{
    const el=e.composedPath()[0]
    if(!e.isTrusted||e.button||!dated(el))return
    const r=el.getBoundingClientRect()
    // With a mouse, the text part of a date field stays editable by keyboard.
    if(!touch&&el.type!=='color'&&e.clientX<r.right-34)return
    e.preventDefault()
    offer(el)
  },true)
  addEventListener('keydown',e=>{
    const el=e.composedPath()[0]
    const opens=e.key==='F4'||e.altKey&&/^Arrow(Up|Down)$/.test(e.key)||e.key===' '
    if(!e.isTrusted||!opens||!(el instanceof Element)||!(listed(el)||dated(el)))return
    e.preventDefault()
    offer(el)
  },true)
  addEventListener('surf-picker',e=>{const el=e.composedPath()[0];if(listed(el)||dated(el))offer(el)},true)
  globalThis.surfPick=value=>{
    const el=picking
    picking=null
    if(!el?.isConnected)return
    if(el instanceof HTMLSelectElement){
      if(!el.options[value]||el.options[value].disabled||el.selectedIndex===value)return
      el.selectedIndex=value
    }else{
      if(el.value===value)return
      el.value=value
    }
    el.dispatchEvent(new Event('input',{bubbles:true,composed:true}))
    el.dispatchEvent(new Event('change',{bubbles:true}))
  }

  // Look again once the page has had its turn, since it may handle these itself.
  let picked
  addEventListener('contextmenu',e=>{
    if(!e.isTrusted)return
    const el=e.composedPath()[0]
    const isImage=n=>n instanceof HTMLImageElement||n instanceof HTMLCanvasElement
    picked=isImage(el)?el:document.elementsFromPoint(e.clientX,e.clientY).find(isImage)
    const a=linkAt(e)
    setTimeout(()=>{
      if(e.defaultPrevented)return
      const field=el instanceof Element&&el.matches('textarea,input')
      const chosen=field?'':String(getSelection()).trim()
      const selection=field?el.type!=='password'&&el.selectionStart!==el.selectionEnd:!!chosen
      const src=picked?.currentSrc||''
      post({type:'context',image:!!picked,src:src.length<4000?src:'',selection,text:chosen.slice(0,200),
        link:a&&/^https?:$/.test(a.protocol)&&a.href.length<4000?a.href:'',
        editable:field?!el.readOnly&&!el.disabled:!!el.isContentEditable})
    })
  },true)
  globalThis.pickedImage=()=>{
    const canvas=document.createElement('canvas')
    canvas.width=picked.naturalWidth||picked.width;canvas.height=picked.naturalHeight||picked.height
    canvas.getContext('2d').drawImage(picked,0,0,canvas.width,canvas.height)
    return canvas.toDataURL('image/png')
  }
  addEventListener('dragover',e=>{
    const el=e.composedPath()[0]
    setTimeout(()=>post({type:'dragover',ok:e.defaultPrevented||el instanceof HTMLInputElement&&el.type==='file'}))
  },true)
  if(window!==top)return

  // A finger held still. Says what is under it, and selects a word if that is text.
  let word
  const at=(x,y)=>[visualViewport.offsetLeft+x*visualViewport.width,visualViewport.offsetTop+y*visualViewport.height]
  function under(x,y){
    let el=document.elementFromPoint(x,y)
    for(let next;el?.shadowRoot&&(next=el.shadowRoot.elementFromPoint(x,y))&&next!==el;)el=next
    return el
  }
  function letter(x,y,near){
    const spot=document.caretPositionFromPoint(x,y),node=spot?.offsetNode
    if(!(node instanceof Text)||getComputedStyle(node.parentElement).userSelect==='none')return
    if(near){
      const range=new Range()
      range.setStart(node,Math.max(0,spot.offset-1));range.setEnd(node,Math.min(node.length,spot.offset+1))
      if(![...range.getClientRects()].some(r=>x>r.left-14&&x<r.right+14&&y>r.top-8&&y<r.bottom+8))return
    }
    return {node,offset:spot.offset}
  }
  globalThis.surfHold=(nx,ny)=>{
    const [x,y]=at(nx,ny)
    if(kept)return null
    let el=under(x,y)
    for(let n=el;n instanceof Element;n=n.parentElement)if(getComputedStyle(n).touchAction==='none')return null
    // The nearest link or picture counts, as it does for a tap.
    const target='a[href],img,video,button,input,textarea,select,iframe,[contenteditable]'
    if(!el?.closest(target))for(const [dx,dy] of [[0,-10],[0,10],[-10,0],[10,0]]){
      const near=under(x+dx,y+dy)?.closest('a[href]')
      if(near)return {menu:true,x:nx+dx/visualViewport.width,y:ny+dy/visualViewport.height}
    }
    const spot=el?.closest(target)?null:letter(x,y,true)
    if(!spot)return {menu:true}
    const {segment,index}=new Intl.Segmenter(undefined,{granularity:'word'}).segment(spot.node.data).containing(Math.min(spot.offset,spot.node.length-1))||{}
    if(!segment?.trim())return {menu:true}
    word=new Range()
    word.setStart(spot.node,index);word.setEnd(spot.node,index+segment.length)
    getSelection().setBaseAndExtent(spot.node,index,spot.node,index+segment.length)
    return {text:true}
  }
  globalThis.surfExtend=(nx,ny)=>{
    const spot=letter(...at(nx,ny))
    if(!spot||!word?.startContainer.isConnected)return
    const back=word.comparePoint(spot.node,spot.offset)<0
    getSelection().setBaseAndExtent(back?word.endContainer:word.startContainer,back?word.endOffset:word.startOffset,
      ...(word.isPointInRange(spot.node,spot.offset)?[word.endContainer,word.endOffset]:[spot.node,spot.offset]))
  }
  globalThis.surfChosen=()=>{
    const text=String(getSelection()).trim()
    post({type:'context',image:false,src:'',selection:!!text,text:text.slice(0,200),link:'',editable:false})
  }
  globalThis.surfReveal=()=>{
    const el=focused()
    if(!typed(el))return
    const range=el.isContentEditable&&getSelection().rangeCount?getSelection().getRangeAt(0):null
    const box=el.getBoundingClientRect(),r=range?.getClientRects()[0]||box
    if(r.top<0||r.bottom>innerHeight-8)(range?.startContainer instanceof Element?range.startContainer:range?.startContainer.parentElement||el).scrollIntoView({block:box.height>innerHeight*.8?'nearest':'center'})
  }

  // Find in page. Highlights are painted by the browser, so the page's own
  // elements are never changed.
  let hits=[],here=-1,asked='',sheet
  function collect(query){
    const blocks=new Map(),starts=[],nodes=[]
    let text='',last
    const block=el=>{
      if(!el)return null
      let b=blocks.get(el)
      if(b===undefined){
        b=/^(inline|contents)/.test(getComputedStyle(el).display)?block(el.parentElement):el
        blocks.set(el,b)
      }
      return b
    }
    const walk=document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT)
    for(let node;(node=walk.nextNode());){
      const el=node.parentElement
      if(!node.data||!el||/^(SCRIPT|STYLE|NOSCRIPT|TEXTAREA|OPTION|TITLE)$/i.test(el.tagName)||!el.checkVisibility({visibilityProperty:true}))continue
      const b=block(el)
      if(last&&b!==last)text+='\n'
      last=b
      starts.push(text.length);nodes.push(node)
      text+=node.data
    }
    const spot=(at,end)=>{
      let lo=0,hi=starts.length-1
      while(lo<hi){const mid=(lo+hi+1)>>1;if(starts[mid]<at||!end&&starts[mid]===at)lo=mid;else hi=mid-1}
      return [nodes[lo],Math.min(at-starts[lo],nodes[lo].data.length)]
    }
    const pattern=new RegExp(query.trim().replace(/[.*+?^${}()|[\]\\\/]/g,'\\$&').replace(/\s+/g,'\\s+'),'giu')
    const out=[]
    for(let m;out.length<5000&&(m=pattern.exec(text));){
      if(!m[0]){pattern.lastIndex++;continue}
      const range=new Range()
      range.setStart(...spot(m.index));range.setEnd(...spot(m.index+m[0].length,true))
      out.push(range)
    }
    return out
  }
  globalThis.surfFind=(query,step)=>{
    if(!query.trim()||!document.body){
      hits=[];here=-1;asked=''
      CSS.highlights.delete('surf-find');CSS.highlights.delete('surf-here')
      return {count:0,index:0}
    }
    if(!sheet){
      sheet=new CSSStyleSheet()
      sheet.replaceSync('::highlight(surf-find){background:#ffe36e;color:#111}::highlight(surf-here){background:#ff9632;color:#111}')
    }
    if(!document.adoptedStyleSheets.includes(sheet))document.adoptedStyleSheets=[...document.adoptedStyleSheets,sheet]
    if(query!==asked||hits.some(r=>!r.startContainer.isConnected)){
      asked=query
      hits=collect(query)
      here=hits.findIndex(r=>r.getBoundingClientRect().bottom>0)
      if(here<0&&hits.length)here=0
      CSS.highlights.set('surf-find',new Highlight(...hits))
    }else if(hits.length)here=(here+step+hits.length)%hits.length
    if(!hits.length){CSS.highlights.delete('surf-here');return {count:0,index:0}}
    const current=new Highlight(hits[here])
    current.priority=1
    CSS.highlights.set('surf-here',current)
    const r=hits[here].getBoundingClientRect()
    if(r.top<60||r.bottom>innerHeight-60||r.left<0||r.right>innerWidth)hits[here].startContainer.parentElement.scrollIntoView({block:'center',inline:'nearest'})
    return {count:hits.length,index:here+1}
  }
  globalThis.surfIcon=()=>{
    const links=[...document.querySelectorAll('link[rel~=icon i],link[rel="apple-touch-icon" i]')].filter(l=>l.href)
    const score=l=>/svg/.test(l.type+l.href)?64:/apple/i.test(l.rel)?20:parseInt(l.sizes?.value)||16
    // Close to what a tab needs on a sharp display, without fetching a poster.
    links.sort((a,b)=>Math.abs(score(a)-48)-Math.abs(score(b)-48))
    return links[0]?.href||new URL('/favicon.ico',location.href).href
  }

  function watch(){
    if(!document.head)return
    let lastTitle,titleEl
    const titleObs=new MutationObserver(update)
    function bindTitle(){
      const el=document.head.querySelector('title')
      if(el===titleEl)return
      titleObs.disconnect()
      titleEl=el
      if(el)titleObs.observe(el,{subtree:true,childList:true,characterData:true})
    }
    function update(){
      bindTitle()
      const title=document.title.trim().slice(0,180)
      if(lastTitle!==title){lastTitle=title;post({type:'title',title})}
    }
    update()
    new MutationObserver(update).observe(document.head,{childList:true})
  }
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',watch,{once:true})
  else watch()
}

// Runs in the page's own world, before its scripts.
export function patchPage(){
  // The viewer can't answer this picker. Without it, sites use a file input, which works.
  delete window.showOpenFilePicker
  delete Window.prototype.showOpenFilePicker
  // The host refuses this for websites. Without it, sites know not to offer it.
  if(window.MediaDevices)delete MediaDevices.prototype.getDisplayMedia
  delete window.documentPictureInPicture
  // Buttons that open a calendar or list by script reach the viewer's own picker.
  for(const {prototype} of [HTMLInputElement,HTMLSelectElement]){
    const native=prototype.showPicker
    if(!native)continue
    prototype.showPicker=new Proxy(native,{apply(target,el,args){
      if(el instanceof HTMLInputElement&&!/^(date|time|month|week|datetime-local|color)$/.test(el.type))return Reflect.apply(target,el,args)
      el.dispatchEvent(new Event('surf-picker',{bubbles:true,composed:true}))
    }})
  }
  // Buffer active HTML5 video and audio aggressively ahead so playback and replay never starve.
  addEventListener('play',e=>{
    const el=e.target
    if(el instanceof HTMLMediaElement&&el.preload!=='auto'){
      try{el.preload='auto'}catch{}
    }
  },true)
}
