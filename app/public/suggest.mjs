// Suggestions under the address bar and the search box. They come only from what
// this device already has: open tabs, bookmarks, shortcuts and history.
import {$,node,glyph,siteIcon,hostname} from './dom.mjs'

export function suggest({sources,open,search}){
  const box=$('suggest')
  let field,rows=[],here=-1
  const close=()=>{box.hidden=true;field?.setAttribute('aria-expanded','false');rows=[];here=-1}
  function match(words){
    const found=new Map()
    for(const {kind,items,weight} of sources())items.forEach((item,i)=>{
      const title=(item.title||item.name||'').toLowerCase(),host=hostname(item.url),url=item.url.toLowerCase()
      if(!words.every(w=>title.includes(w)||url.includes(w)))return
      const score=weight+(host.startsWith(words[0])?60:0)+(title.startsWith(words[0])?30:0)+(host.includes(words[0])?10:0)+20/(i+1)
      const old=found.get(item.url)
      if(!old||old.score<score)found.set(item.url,{kind,item,score})
    })
    return [...found.values()].sort((a,b)=>b.score-a.score).slice(0,6)
  }
  function mark(n){
    rows[here]?.el.classList.remove('here')
    here=n
    rows[n]?.el.classList.add('here')
    if(rows[n])field.setAttribute('aria-activedescendant',rows[n].el.id)
    else field.removeAttribute('aria-activedescendant')
  }
  function update(){
    const value=field.value.trim(),words=value.toLowerCase().replace(/^https?:\/\/(www\.)?/,'').split(/\s+/).filter(Boolean)
    const hits=words.length?match(words):[]
    if(!hits.length)return close()
    box.replaceChildren()
    const add=(icon,title,note,run)=>{
      const el=node('div','row')
      el.id='suggest'+rows.length;el.setAttribute('role','option')
      const text=node('span','title',title)
      el.append(icon,text,node('span','note',note))
      el.onpointerdown=e=>e.preventDefault()
      el.onclick=e=>{close();run(e.ctrlKey||e.metaKey)}
      const n=rows.length
      el.onpointermove=()=>{if(here!==n)mark(n)}
      rows.push({el,run});box.append(el)
    }
    rows=[];here=-1
    add(glyph('glass'),value,search(value),background=>open({text:value,background}))
    for(const {kind,item} of hits)add(siteIcon(item.url,item.icon),item.title||item.name||hostname(item.url),
      kind==='tab'?'Switch to tab':hostname(item.url),background=>open({kind,item,background}))
    const r=field.closest('form').getBoundingClientRect(),up=r.top>innerHeight/2
    box.hidden=false
    field.setAttribute('aria-expanded','true')
    box.style.left=r.left+'px';box.style.width=r.width+'px'
    box.style.top=up?'auto':r.bottom+6+'px'
    box.style.bottom=up?innerHeight-r.top+6+'px':'auto'
  }
  return {
    close,
    watch(input){
      input.setAttribute('role','combobox');input.setAttribute('aria-controls','suggest')
      input.setAttribute('aria-expanded','false');input.setAttribute('aria-autocomplete','list')
      input.addEventListener('input',()=>{field=input;update()})
      input.addEventListener('blur',close)
      input.addEventListener('keydown',e=>{
        if(box.hidden||field!==input||e.isComposing)return
        if(e.key==='ArrowDown'||e.key==='ArrowUp')mark(e.key==='ArrowDown'?(here+1)%rows.length:(here<=0?rows.length:here)-1)
        else if(e.key==='Enter'&&here>=0){const {run}=rows[here];close();run(e.altKey)}
        else if(e.key==='Escape')close()
        else return
        e.preventDefault();e.stopImmediatePropagation()
      },true)
    }
  }
}
