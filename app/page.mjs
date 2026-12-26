// Scripts that run inside remote pages. Both are turned into source text, so
// neither can use anything from this module's scope.

// Runs in an isolated Chromium execution world. Remote content never sees the
// host socket, authentication material or the contents of other tabs.
export function observePage(name,touch){
  const post=data=>globalThis[name](JSON.stringify(data))
  let lastCursor,lastEditable
  function report(e){
    const el=e.composedPath()[0]
    if(!(el instanceof Element))return
    const cursor=getComputedStyle(el).cursor
    const editable=el.matches('textarea,input:not([type=button],[type=checkbox],[type=radio],[type=range],[type=submit],[type=file],[type=color])')||el.isContentEditable
    if(lastCursor!==cursor||lastEditable!==editable){
      lastCursor=cursor;lastEditable=editable
      post({type:'cursor',cursor,editable})
    }
  }
  for(const ev of ['focusin','focusout','pointerover','pointerdown'])addEventListener(ev,report,true)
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
    const r=el.getBoundingClientRect()
    const box=window===top?{x:r.left/innerWidth,y:r.top/innerHeight,w:r.width/innerWidth,h:r.height/innerHeight}:null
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
