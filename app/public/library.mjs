// The side panel: bookmarks, history and downloads.
import {$,node,iconButton,siteIcon,hostname,bytes,read,write} from './dom.mjs'

const MAX_HISTORY=1000
export function library({open,edit,send,notify,bookmarks}){
  const panel=$('library'),list=$('libraryList'),search=$('librarySearch'),button=$('downloads')
  let section='bookmarks',keep=!!read('keepHistory',false)
  let history=keep?read('history',[]):[]
  // Off means that nothing is written down, here or for this window only. Older versions did.
  function forget(){
    history=[]
    for(const store of ['localStorage','sessionStorage'])try{window[store].removeItem('surfer.history')}catch{}
  }
  if(!keep)forget()
  const downloads=new Map(),fresh=new Set()
  const tabs=[...$('librarySections').children]

  function visit(url,title,icon){
    if(!url||!keep)return
    const last=history[0]
    if(last?.url===url){if(title)last.title=title}
    else history.unshift({url,title:title||'',time:Date.now()})
    if(icon&&icon.length<6000)history[0].icon=icon
    history.length=Math.min(history.length,MAX_HISTORY)
    save()
    if(!panel.hidden&&section==='history')render()
  }
  function save(){
    // Icons are the first thing to go if this browser runs out of room.
    if(!write('history',history))write('history',history.slice(0,200).map(({icon,...h})=>h))
  }
  function setKeep(value){
    keep=value
    write('keepHistory',keep)
    if(!keep)forget()
    if(!panel.hidden)render()
  }
  const day=time=>{
    const d=new Date(time),today=new Date();today.setHours(0,0,0,0)
    const age=Math.floor((today-new Date(time).setHours(0,0,0,0))/86400000+.5)
    return age<=0?'Today':age===1?'Yesterday':d.toLocaleDateString(undefined,{weekday:'long',month:'long',day:'numeric'})
  }
  function siteRow(item,note,...tools){
    const row=node('div','entry'),main=node('button','main')
    const text=node('span','text')
    text.append(node('span','title',item.title||item.name||hostname(item.url)),node('span','note',note))
    main.append(siteIcon(item.url,item.icon),text)
    main.title=item.url
    main.onclick=e=>open(item.url,e.ctrlKey||e.metaKey)
    main.onauxclick=e=>{if(e.button===1){e.preventDefault();open(item.url,true)}}
    row.append(main,...tools)
    return row
  }
  const status=d=>({active:d.total>0?bytes(d.size)+' of '+bytes(d.total):bytes(d.size),done:bytes(d.size),failed:'The site stopped this download',cancelled:'Cancelled',full:'This session has no room for it',danger:'Blocked, as it comes from a dangerous site'})[d.state]
  function downloadRow(d){
    const row=node('div','entry'),main=node('button','main'),text=node('span','text')
    text.append(node('span','title',d.name),node('span','note',status(d)))
    if(d.state==='active'){
      const bar=node('progress')
      bar.max=1;if(d.total>0)bar.value=d.size/d.total
      bar.setAttribute('aria-label','Download progress')
      text.append(bar)
    }
    const mark=node('span','kind',(d.name.match(/\.(\w{1,4})$/)?.[1]||'file').toUpperCase())
    main.append(mark,text)
    main.disabled=d.state!=='done'
    main.title=d.state==='done'?'Save to this device':''
    main.onclick=()=>fetchFile(d)
    row.append(main,iconButton('x',d.state==='active'?'Cancel download':'Remove from list',()=>{
      send({type:'forgetDownload',id:d.id})
      if(d.state!=='active'){downloads.delete(d.id);refresh()}
    }))
    return row
  }
  function render(){
    const words=search.value.trim().toLowerCase(),has=item=>!words||((item.title||item.name||'')+' '+(item.url||'')).toLowerCase().includes(words)
    for(const t of tabs){const on=t.dataset.section===section;t.setAttribute('aria-selected',String(on));t.tabIndex=on?0:-1}
    const at=list.scrollTop
    list.replaceChildren()
    let empty=words?'Nothing matches that.':''
    if(section==='bookmarks'){
      bookmarks.forEach((b,i)=>{if(has(b))list.append(siteRow(b,hostname(b.url),iconButton('pencil','Edit '+b.name,()=>edit(i))))})
      empty||='Save a page with the star in the address bar and it will be here.'
    }else if(section==='history'){
      let last
      for(const h of history.filter(has).slice(0,300)){
        const label=day(h.time)
        if(label!==last)list.append(node('h3','',last=label))
        list.append(siteRow(h,new Date(h.time).toLocaleTimeString([],{hour:'numeric',minute:'2-digit'})+' · '+hostname(h.url),
          iconButton('x','Remove from history',()=>{history.splice(history.indexOf(h),1);save();render()})))
      }
      empty||=keep?'Pages you visit will be listed here.':'History is off, so the pages you visit aren’t saved. You can turn it on in Settings.'
    }else{
      for(const d of [...downloads.values()].reverse())if(has(d))list.append(downloadRow(d))
      empty||='Files you download are listed here until the session ends.'
    }
    if(!list.childElementCount)list.append(node('p','empty',empty))
    $('libraryClear').hidden=section!=='history'||!history.length
    list.scrollTop=at
  }
  function show(name){
    section=name;search.value=''
    list.scrollTop=0
    panel.hidden=false
    if(name==='downloads'){fresh.clear();badge()}
    render()
    if(!matchMedia('(pointer: coarse)').matches)search.focus({preventScroll:true})
  }
  function hide(){if(panel.hidden)return false;panel.hidden=true;return true}
  for(const [i,t] of tabs.entries()){
    t.onclick=()=>show(t.dataset.section)
    t.onkeydown=e=>{
      const n={ArrowRight:i+1,ArrowLeft:i-1}[e.key]
      if(n===undefined)return
      const to=tabs[(n+tabs.length)%tabs.length]
      show(to.dataset.section);to.focus()
    }
  }
  search.oninput=render
  $('libraryClose').onclick=hide
  $('libraryClear').onclick=()=>{history=[];save();render()}
  button.onclick=()=>panel.hidden||section!=='downloads'?show('downloads'):hide()

  function badge(){
    const all=[...downloads.values()],active=all.filter(d=>d.state==='active')
    button.hidden=!all.length
    button.classList.toggle('busy',!!active.length);button.classList.toggle('fresh',fresh.size>0)
    const total=active.reduce((n,d)=>n+Math.max(d.total,d.size),0),size=active.reduce((n,d)=>n+d.size,0)
    button.style.setProperty('--done',total?size/total:0)
    button.title=active.length?'Downloading '+active.length+(active.length===1?' file':' files'):'Downloads'
    button.setAttribute('aria-label',button.title)
  }
  function refresh(){badge();if(!panel.hidden&&section==='downloads')render()}
  function fetchFile(d){
    const a=node('a')
    a.href='/download/'+d.id;a.download=d.name
    document.body.append(a);a.click();a.remove()
  }
  // Safari on phones ignores a download that wasn't just tapped.
  const needsTap=/iPhone|iPad/.test(navigator.userAgent)||navigator.platform==='MacIntel'&&navigator.maxTouchPoints>1
  return {
    show,hide,visit,setKeep,render,
    get keep(){return keep},
    get history(){return history},
    get isOpen(){return !panel.hidden},
    download(d){
      const old=downloads.get(d.id)
      if(d.state==='removed')downloads.delete(d.id)
      else downloads.set(d.id,d)
      if(!old&&d.state==='active')notify('Downloading '+d.name)
      if(d.state==='done'&&old?.state!=='done'){
        if(panel.hidden||section!=='downloads')fresh.add(d.id)
        if(d.risky)notify(d.name+' could change this device. Save it only if you trust where it came from.',{label:'Save',run:()=>fetchFile(d)})
        else if(needsTap)notify(d.name+' is ready.',{label:'Save',run:()=>fetchFile(d)})
        else{fetchFile(d);notify(d.name+' is on its way to this device.')}
      }
      if(d.state==='danger')notify('Blocked '+d.name+'. It comes from a dangerous site.')
      if(d.state==='failed'||d.state==='full')notify('Couldn’t download '+d.name+'. '+status(d)+'.')
      refresh()
    },
    restore(items){downloads.clear();for(const d of items)downloads.set(d.id,d);refresh()}
  }
}
