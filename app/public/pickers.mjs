// Drop-down lists, dates and colors. A page's own versions open in separate windows
// that never reach the picture stream, so the viewer shows these instead.
import {$,node} from './dom.mjs'

export function pickers(screen,send,where){
  const shade=$('shade'),box=$('picker')
  let current
  function done(value){
    if(!current)return
    const {tab,request}=current
    current=null
    shade.hidden=true
    box.replaceChildren()
    send({type:'pick',tab,request,value})
    if(!screen.hidden)screen.focus({preventScroll:true})
  }
  function place(m){
    const s=screen.getBoundingClientRect(),at=where()
    const r=m.box?{x:s.left+m.box.x*s.width,y:s.top+m.box.y*s.height,w:m.box.w*s.width,h:m.box.h*s.height}:{x:at.x,y:at.y,w:0,h:8}
    const below=innerHeight-r.y-r.h-10,above=r.y-10,down=below>=Math.min(260,box.scrollHeight)||below>=above
    box.style.minWidth=Math.min(innerWidth-16,Math.max(160,r.w))+'px'
    box.style.maxHeight=Math.max(120,Math.min(360,down?below:above))+'px'
    box.style.left=Math.max(8,Math.min(r.x,innerWidth-box.offsetWidth-8))+'px'
    box.style.top=Math.max(8,down?r.y+r.h+4:r.y-box.offsetHeight-4)+'px'
  }
  function list(m){
    const rows=[],options=node('div','options')
    options.setAttribute('role','listbox');options.tabIndex=-1
    let group,here=-1,typed='',typedAt=0
    m.options.forEach((o,i)=>{
      if(o.hide)return
      if(o.group!==group){group=o.group;if(group)options.append(node('div','group',group))}
      const row=node('div','option'+(o.group?' inner':''),o.text||' ')
      row.setAttribute('role','option');row.setAttribute('aria-selected',String(i===m.index))
      if(o.off)row.setAttribute('aria-disabled','true')
      else row.onclick=()=>done(i)
      row.onpointermove=()=>{if(!o.off)mark(rows.findIndex(r=>r.row===row),false)}
      options.append(row);rows.push({row,i,off:o.off,text:o.text.toLowerCase()})
    })
    function mark(n,scroll=true){
      if(!rows[n]||n===here)return
      rows[here]?.row.classList.remove('here')
      here=n
      rows[n].row.classList.add('here')
      if(scroll)rows[n].row.scrollIntoView({block:'nearest'})
    }
    function step(from,by){for(let n=from;rows[n];n+=by)if(!rows[n].off&&!rows[n].row.hidden)return mark(n)}
    let filter
    if(rows.length>14){
      filter=node('input','filter')
      filter.placeholder='Filter';filter.setAttribute('aria-label','Filter the list')
      filter.autocomplete='off';filter.spellcheck=false
      filter.oninput=()=>{
        const words=filter.value.trim().toLowerCase()
        for(const r of rows)r.row.hidden=!r.text.includes(words)
        for(const g of options.querySelectorAll('.group'))g.hidden=!!words
        here=-1;options.querySelector('.here')?.classList.remove('here')
        step(0,1)
      }
      box.append(filter)
    }
    box.append(options)
    box.onkeydown=e=>{
      const move={ArrowDown:[here+1,1],ArrowUp:[here-1,-1],PageDown:[Math.min(rows.length-1,here+8),-1],PageUp:[Math.max(0,here-8),1],Home:[0,1],End:[rows.length-1,-1]}[e.key]
      if(move&&!(filter&&/Home|End/.test(e.key)))step(...move)
      else if(e.key==='Enter'||e.key===' '&&!filter)done(rows[here]&&!rows[here].row.hidden?rows[here].i:undefined)
      else if(e.key==='Escape'||e.key==='Tab')done()
      else if(!filter&&e.key.length===1&&!e.ctrlKey&&!e.metaKey){
        const now=performance.now()
        typed=now-typedAt<900?typed+e.key.toLowerCase():e.key.toLowerCase()
        typedAt=now
        const n=rows.findIndex(r=>!r.off&&r.text.startsWith(typed))
        if(n>=0)mark(n)
      }else return
      e.preventDefault();e.stopPropagation()
    }
    return ()=>{
      const chosen=rows.findIndex(r=>r.i===m.index)
      if(chosen>=0)mark(chosen)
      ;(filter&&!matchMedia('(pointer: coarse)').matches?filter:options).focus({preventScroll:true})
    }
  }
  function field(m){
    const form=node('form','field'),input=node('input'),row=node('div','actions')
    input.type=m.kind;input.value=m.value
    for(const key of ['min','max','step'])if(m[key])input[key]=m[key]
    input.setAttribute('aria-label',{color:'Color',time:'Time'}[m.kind]||'Date')
    const clear=node('button','','Clear'),set=node('button','primary','Set')
    clear.type='button';clear.hidden=m.kind==='color';clear.onclick=()=>done('')
    form.onsubmit=e=>{e.preventDefault();done(input.value)}
    row.append(clear,set);form.append(input,row);box.append(form)
    box.onkeydown=e=>{if(e.key==='Escape'){e.preventDefault();done()}e.stopPropagation()}
    // Some browsers only open this during a tap. The field still works without it.
    return ()=>{input.focus();try{input.showPicker()}catch{}}
  }
  shade.onpointerdown=e=>{if(e.target===shade){e.preventDefault();done()}}
  shade.addEventListener('wheel',e=>{if(e.target===shade)done()},{passive:true})
  addEventListener('resize',()=>{if(current&&current.kind==='select')done()})
  return {
    open(m){
      done()
      current=m
      box.replaceChildren();box.removeAttribute('style')
      const ready=m.kind==='select'?list(m):field(m)
      shade.hidden=false
      place(m);ready()
    },
    close:()=>done()
  }
}
