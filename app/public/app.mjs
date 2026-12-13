import {address,youtubeId,youtubeHost} from './navigation.mjs'
import {Player} from './player.mjs'
import {controls} from './controls.mjs'

const $=id=>document.getElementById(id)
const original=[
  ['Google','https://www.google.com/','google'],
  ['YouTube','https://www.youtube.com/','youtube'],
  ['Wikipedia','https://www.wikipedia.org/','wikipedia'],
  ['Reddit','https://www.reddit.com/','reddit'],
  ['GitHub','https://github.com/','github']
].map(([name,url,icon])=>({name,url,icon}))
function read(k,d,store=localStorage){
  try{return JSON.parse(store.getItem('surfer.'+k))??d}catch{return d}
}
function write(k,v,store=localStorage){try{store.setItem('surfer.'+k,JSON.stringify(v))}catch{}}
const links=read('links',original.map(i=>({...i}))),bookmarks=read('bookmarks',[])
const popup=$('popup'), screen=$('screen'), menu=$('menu'), bar=$('address')
const icon=(id,value)=>$(id).querySelector('use').setAttribute('href','#'+value)
const tabs=new Map()
let timer,ws,active,sequence=0,ready=false,restarting=false,relaunchNotice='',remoteKey='',resume=read('resume',''),gpu=!!read('gpu',false)
const player=new Player(screen,send)
const input=controls(screen,$('keys'),send,player,notify)
$('quality').value=read('quality','auto')
if(!$('quality').value)$('quality').value='auto'
let block=!!read('block',true),hd=!!read('adaptive',true),sites=read('sites',''),wiping=false,forgetPending=false
function switches(){
  for(const [id,value] of Object.entries({gpu,block,hd,sites:!!sites}))$(id).setAttribute('aria-checked',String(value))
}
switches()
$('hd').onclick=()=>{
  hd=!hd;write('adaptive',hd);switches()
  if(ready)send({type:'resize',...dimensions()})
}
$('sites').onclick=()=>{
  if(!sites){
    sites=crypto.randomUUID().replaceAll('-','')+crypto.randomUUID().replaceAll('-','')
    write('sites',sites)
    if(read('sites','')!==sites){sites='';return notify('Allow local storage to save site data.')}
    switches()
    if(ready)send({type:'sites',key:sites})
  }else dialog('Stop saving site data?','forget')
}
function notify(value){
  $('toast').textContent=value;$('toast').hidden=false
  clearTimeout(timer)
  timer=setTimeout(()=>$('toast').hidden=true,4200)
}
function playerID(){
  if(!active)return ''
  return youtubeId(active.draft!=null?address(active.draft,false):active.url)
}
function setMenu(open){
  $('watch').hidden=$('direct').hidden&&!playerID()
  $('watch').textContent=$('direct').hidden?'Play on this device':'Return to website'
  $('sound').hidden=$('kb').hidden=!$('direct').hidden
  menu.hidden=!open
  $('more').setAttribute('aria-expanded',String(open))
}
function updateStar(){
  const on=bookmarks.some(b=>b.url===active.url)
  $('bookmark').classList.toggle('active',on)
  $('bookmark').title=!active.url?'Bookmarks':on?'Edit bookmark':'Bookmark this page'
  $('bookmark').setAttribute('aria-label',$('bookmark').title)
}
function show(view){
  if(view!=='screen')$('typeHere').hidden=true
  for(const id of ['start','screen','wait','issue'])$(id).hidden=view!==id
  if(view==='screen'&&document.activeElement===document.body)screen.focus({preventScroll:true})
}
function toolbar(){
  const t=active,embedded=!$('direct').hidden,video=!!playerID()
  $('progress').hidden=!t.loading||embedded
  icon('reload',t.loading&&!embedded?'x':'again')
  $('reload').title=t.loading&&!embedded?'Stop':'Reload'
  $('reload').setAttribute('aria-label',$('reload').title)
  $('back').disabled=!embedded&&!t.back
  $('forward').disabled=embedded||!t.forward
  $('device').hidden=!video&&!embedded
  $('device').classList.toggle('stalled',!!t.stalled)
  $('device').title=embedded?'Return to website':'Play on this device'
  $('device').setAttribute('aria-label',$('device').title)
  $('device').querySelector('span').textContent=$('device').title
  $('tryVideo').hidden=!video||embedded
  if(document.activeElement!==bar)bar.value=t.draft??t.url
  updateStar()
}
function view(){
  toolbar()
  if(active.error){
    $('reason').textContent=active.error+(youtubeHost(active.url)&&!youtubeId(active.url)?
      ' Paste a video link in the address bar and choose “Play on this device” to try the player directly.':'')
    show('issue')
  }else if(!active.url&&!active.loading)show('start')
  else if(player.video)show('screen')
  else{
    $('waiting').textContent=ready?'Opening page…':'Connecting…'
    show('wait')
  }
}
function send(msg){
  if(ws?.readyState===WebSocket.OPEN)ws.send(JSON.stringify({tab:active?.id,...msg}))
}
function label(t){
  const hostname=t.url?new URL(t.url).hostname.replace(/^www\./,''):''
  const text=t.title||hostname||'New tab'
  t.label.textContent=text
  t.button.title=text
  t.close.setAttribute('aria-label','Close '+text)
  const site=original.find(x=>new URL(x.url).hostname.replace(/^www\./,'')===hostname)
  if(t.host!==hostname){
    t.host=hostname
    if(site||!hostname){
      const img=node('img');img.src='/'+(site?.icon||'wave')+'.svg';img.alt=''
      t.button.firstChild.replaceWith(img)
    }else{
      const el=node('template')
      el.innerHTML='<svg aria-hidden="true"><use href="#globe"/></svg>'
      t.button.firstChild.replaceWith(el.content.firstChild)
    }
  }
}
function mark(t,selected){
  t.row.classList.toggle('selected',selected)
  t.button.setAttribute('aria-selected',String(selected))
  t.button.tabIndex=selected?0:-1
}
function activate(t,focus=false){
  if(!t||!tabs.has(t.id))return
  showTabs(false)
  if(active===t){if(t.url&&!screen.hidden)screen.focus();return}
  if(active){
    active.query=$('query').value
    closeVideo(false)
    mark(active,false)
    if(ready&&tabs.has(active.id))send({type:'release'})
  }
  input.reset()
  player.clear()
  $('toast').hidden=true
  screen.style.cursor='default'
  bar.blur();$('query').blur();$('keys').blur()
  active=t
  mark(t,true)
  $('page').setAttribute('aria-labelledby',t.button.id)
  t.row.scrollIntoView({block:'nearest',inline:'nearest'})
  $('query').value=t.query||''
  setMenu(false)
  if(ready)send({type:'select'})
  view()
  if(focus&&!t.url)bar.focus()
  else if(t.url&&!t.error)document.activeElement?.blur()
}
function newTab(url='',foreground=true,id=++sequence,adopted=false,focus=false){
  if(tabs.size>=24){
    if(adopted)send({type:'close',tab:id})
    notify('Close a tab before opening another.')
    return
  }
  const row=node('div','tab'),button=node('button'),close=node('button','close')
  const t={id,row,button,close,label:node('span'),url,title:'',error:'',loading:!!url}
  tabs.set(id,t)
  countTabs()
  button.id='tab-'+id
  button.setAttribute('role','tab')
  button.setAttribute('aria-controls','page')
  button.append(node('img'),t.label)
  button.onclick=()=>activate(t)
  button.onkeydown=e=>{
    const values=Array.from(tabs.values()),at=values.indexOf(t)
    if(e.key==='Delete'){e.preventDefault();closeTab(t);active.button.focus();return}
    const next={ArrowLeft:(at+values.length-1)%values.length,ArrowRight:(at+1)%values.length,Home:0,End:values.length-1}[e.key]
    if(next===undefined)return
    e.preventDefault();activate(values[next]);active.button.focus()
  }
  close.innerHTML='<svg aria-hidden="true"><use href="#x"/></svg>'
  close.title='Close tab (Alt+W)'
  close.onclick=()=>closeTab(t)
  row.onpointerdown=e=>{if(e.button===1)e.preventDefault()}
  row.onauxclick=e=>{if(e.button===1){e.preventDefault();closeTab(t)}}
  row.append(button,close)
  $('tabs').append(row)
  label(t);mark(t,false)
  if(foreground||!active)activate(t,focus)
  if(url&&!adopted)openURL(t,url)
  return t
}
function closeTab(t,byServer=false){
  if(!tabs.has(t.id))return
  const order=Array.from(tabs.values()),at=order.indexOf(t)
  if(active===t)closeVideo(false)
  if(!byServer&&ready)send({type:'close',tab:t.id})
  t.row.remove()
  tabs.delete(t.id)
  countTabs()
  if(active===t){
    if(!tabs.size)newTab()
    else activate(order[at+1]||order[at-1])
  }else active.row.scrollIntoView({block:'nearest',inline:'nearest'})
}
const count=$('tabCount'),header=document.querySelector('header')
if(count.offsetWidth)bar.placeholder='Search or URL'
function countTabs(){
  count.firstChild.textContent=tabs.size
  count.setAttribute('aria-label','Tabs, '+tabs.size+' open')
}
function showTabs(open){
  $('strip').classList.toggle('open',open)
  count.setAttribute('aria-expanded',String(open))
  if(open)active.row.scrollIntoView({block:'nearest'})
}
count.onclick=()=>showTabs(!$('strip').classList.contains('open'))
$('mobileHome').onclick=home
document.addEventListener('pointerdown',e=>{
  if(!e.target.closest('#strip,#tabCount'))showTabs(false)
})
let swipe
header.ontouchstart=e=>{
  swipe=count.offsetWidth&&e.touches.length===1&&document.activeElement!==bar?e.touches[0]:null
}
header.ontouchmove=e=>{if(swipe&&e.cancelable)e.preventDefault()}
header.ontouchcancel=()=>swipe=null
header.ontouchend=e=>{
  if(!swipe)return
  const dx=e.changedTouches[0].clientX-swipe.clientX,dy=e.changedTouches[0].clientY-swipe.clientY
  swipe=null
  if(dy>18&&dy>Math.abs(dx)*2){if(e.cancelable)e.preventDefault();showTabs(false);wide(true);return}
  if(Math.abs(dx)<46||Math.abs(dx)<Math.abs(dy)*2)return
  if(e.cancelable)e.preventDefault()
  const order=[...tabs.values()]
  activate(order[order.indexOf(active)-Math.sign(dx)])
}
function keyboardInset(){
  const v=window.visualViewport
  header.style.setProperty('--lift',Math.max(0,innerHeight-v.height-v.offsetTop)+'px')
}
window.visualViewport?.addEventListener('resize',keyboardInset)
window.visualViewport?.addEventListener('scroll',keyboardInset)
$('newTab').onclick=()=>newTab('',true,undefined,false,true)
$('tabs').addEventListener('wheel',e=>{
  if(!e.deltaY||e.currentTarget.scrollWidth<=e.currentTarget.clientWidth)return
  e.preventDefault();e.currentTarget.scrollLeft+=e.deltaY
},{passive:false})
window.addEventListener('keydown',e=>{
  if(!e.altKey||e.ctrlKey||e.metaKey||popup.open)return
  const k=e.key.toLowerCase()
  if(!['t','w','d','1','2','3','4','5','6','7','8','9'].includes(k))return
  e.preventDefault();e.stopImmediatePropagation()
  if(e.repeat)return
  if(document.body.classList.contains('wide'))$('leave').click()
  if(k==='t')$('newTab').click()
  else if(k==='w')closeTab(active)
  else if(k==='d')bar.focus()
  else activate([...tabs.values()].at(k==='9'?-1:Number(k)-1))
},true)
function dimensions(){return {w:$('page').clientWidth,h:$('page').clientHeight,hd}}
function remember(token){
  resume=token
  write('resume',token)
}
window.addEventListener('storage',e=>{
  if(e.key!=='surfer.resume')return
  resume=read('resume','')
  if(resume&&popup.open&&mode==='key'){
    if(ws?.readyState===1)hello()
    else connect()
  }
})
function hello(){send({type:'hello',...dimensions(),key:remoteKey,resume,quality:$('quality').value,gpu,block,sites,wipe:wiping})}
function problem(t,message){
  t.error=message;t.loading=false;t.pending=false
  if(t===active)view()
}
function connect(){
  if(ws&&ws.readyState<2)return
  ready=false
  const url=new URL('/live',location.href)
  url.protocol=location.protocol==='https:'?'wss:':'ws:'
  const socket=ws=new WebSocket(url)
  socket.binaryType='arraybuffer'
  socket.onopen=()=>{if(socket===ws)hello()}
  socket.onmessage=e=>{
    if(socket!==ws)return
    if(typeof e.data!=='string')player.packet(e.data,$('direct').hidden?active.id:0)
    else message(JSON.parse(e.data))
  }
  socket.onclose=e=>{
    if(ws!==socket)return
    ready=false;ws=null;player.clear()
    forgetPending=false
    if(wiping){wiping=false;notify('Reset unconfirmed. Check the host and retry.')}
    if(restarting){restarting=false;location.reload();return}
    if(popup.open&&mode==='key')return
    for(const t of tabs.values()){
      t.back=t.forward=false
      if(t.url&&!t.error)problem(t,e.code===1013?'Close an unused Web Surfer session and try again.':'Connection lost. Check that Web Surfer is running on your PC.')
    }
  }
}
function message(m){
  switch(m.type){
    case 'auth':return promptKey(m.bad,m.limited)
    case 'restarted':
      remoteKey=''
      if(m.resume)remember(m.resume)
      wiping=false
      if(m.error){restarting=false;disconnect();notify(m.error);return}
      if(m.wipe){
        write('sites','')
        restarting=true
      }
      return
    case 'sites':
      if(!m.enabled){sites='';write('sites','');switches()}
      notify(m.error||(m.enabled?'Site data saving enabled.':'Saved data removed. Current tabs keep their cookies until closed.'))
      return
    case 'starting':
      if(popup.open&&mode==='key'){popup.close();bar.blur();$('query').blur()}
      remoteKey=''
      if(m.resume)remember(m.resume)
      $('waiting').textContent='Starting browser…'
      return
    case 'ready':
      ready=true
      if(wiping){send({type:'restart',wipe:true,sites});return}
      if(forgetPending){forgetPending=false;send({type:'sites',key:''})}
      else if(sites&&!m.saving)send({type:'sites',key:sites})
      send({type:'resize',...dimensions()});send({type:'mute',value:player.muted})
      if(document.hidden)send({type:'visibility',hidden:true})
      send({type:'select'})
      for(const t of tabs.values())if(t.pending)go(t)
      if(!$('direct').hidden)send({type:'direct',value:true})
      if(relaunchNotice){notify(relaunchNotice);relaunchNotice=''}
      view()
      return
    case 'created':newTab(m.url,true,m.tab,true);return
    case 'fatal':notify(m.message);for(const t of tabs.values())if(t.url)problem(t,m.message);return
    case 'notice':if(!m.tab||m.tab===active.id)notify(m.message);return
  }
  const t=tabs.get(m.tab)
  if(!t)return
  switch(m.type){
    case 'loading':
      if(!t.error)t.loading=m.value
      if(active===t)toolbar()
      return
    case 'title':if(!t.error){t.title=m.title;label(t)}return
    case 'location':{
      t.back=m.back;t.forward=m.forward
      if(t.error){if(active===t)toolbar();return}
      if(t.url!==m.url){
        if(t===active&&!$('direct').hidden&&t.draft==null&&youtubeId(t.url)!==youtubeId(m.url))closeVideo()
        t.stalled=false;t.title=''
      }
      t.url=m.url;t.pending=false
      if(m.title)t.title=m.title
      if(!t.url){t.loading=false;t.title='';if(t===active)player.clear()}
      label(t)
      if(t===active)view()
      return
    }
    case 'closed':closeTab(t,true);return
    case 'link':newTab(m.url,m.focus);return
    case 'problem':
      if(m.url&&address(m.url,false)){t.url=m.url;t.title='';label(t)}
      problem(t,m.message);return
    case 'videoIssue':
      if(m.url!==t.url)return
      t.stalled=true
      if(t===active&&$('direct').hidden){
        toolbar()
        notify('Video stalled. Try “Play on this device” in the address bar.')
      }
      return
    case 'cursor':
      if(t!==active)return
      screen.style.cursor=m.cursor
      $('typeHere').hidden=!(m.editable&&matchMedia('(pointer: coarse)').matches&&!screen.hidden)
      if(!m.editable&&document.activeElement===$('keys'))screen.focus()
      return
    case 'clipboard':if(t===active)input.copy(m.text);return
  }
}
player.onframe=()=>{if(active.url&&!active.error&&screen.hidden&&$('direct').hidden)show('screen')}
player.onerror=()=>{
  if($('quality').value!=='safe'){
    $('quality').value='safe';$('quality').onchange()
  }else problem(active,'This browser couldn’t decode the page image.')
}
function go(t){
  t.pending=false
  send({type:'go',tab:t.id,url:t.url})
}
function openURL(t,url){
  player.unlock()
  if(t===active){
    closeVideo(false)
    bar.blur();$('query').blur();setMenu(false)
    if(popup.open)popup.close()
    if(!t.url||t.error)player.clear()
  }
  Object.assign(t,{url,title:'',error:'',loading:true,pending:true,draft:null,query:'',stalled:false})
  label(t)
  if(t===active){$('query').value='';view()}
  if(ready)go(t)
  else connect()
}
function navigate(raw){
  const url=address(raw)
  if(!url){notify('Enter a search or a valid HTTP or HTTPS address.');return}
  openURL(active,url)
}
function disconnect(){
  wiping=forgetPending=false
  closeVideo(false)
  if(popup.open)popup.close()
  const socket=ws;ws=null;socket?.close()
  ready=false;active=null;tabs.clear();$('tabs').replaceChildren()
  newTab()
}
function home(){
  closeVideo(false)
  const t=active
  if(ready&&(t.url||t.loading||t.error))send({type:'home'})
  Object.assign(t,{url:'',title:'',error:'',loading:false,pending:false,draft:null,query:'',stalled:false})
  bar.blur();$('query').value=''
  player.clear();label(t);view()
}
$('bar').onsubmit=e=>{e.preventDefault();navigate(bar.value)}
$('search').onsubmit=e=>{e.preventDefault();navigate($('query').value)}
bar.onfocus=()=>bar.select()
bar.oninput=()=>{active.draft=bar.value;toolbar()}
function warmup(){
  if(playerID())return
  if(!ws&&!active.url&&(['localhost','127.0.0.1'].includes(location.hostname)||resume))connect()
}
for(const field of [bar,$('query')])field.addEventListener('input',warmup)
bar.onkeydown=e=>{if(e.key==='Escape'){active.draft=null;bar.value=active.url;bar.blur();toolbar();if(active.url)screen.focus()}}
$('home').onclick=home
$('return').onclick=home
$('retry').onclick=()=>{if(active.url)navigate(active.url);else home()}
for(const id of ['back','forward'])$(id).onclick=()=>{
  if(closeVideo())return
  active.error='';active.draft=null;active.loading=true
  send({type:id});view();screen.focus()
}
$('reload').onclick=()=>{
  if(!$('direct').hidden){$('direct').src=$('direct').src;return}
  if(active.loading){
    if(ready)send({type:'stop'})
    if(!ready||!player.video)home()
    else{active.loading=false;toolbar()}
    return
  }
  if(!active.url){$('query').focus();return}
  active.draft=null
  if(!ready||active.error)navigate(active.url)
  else{send({type:'reload'});screen.focus()}
}
$('disconnect').onclick=()=>{disconnect();remoteKey=''}
let resizeTimer
new ResizeObserver(()=>{
  clearTimeout(resizeTimer)
  resizeTimer=setTimeout(()=>{if(ready&&$('page').clientWidth&&$('page').clientHeight)send({type:'resize',...dimensions()})},90)
}).observe($('page'))
document.addEventListener('visibilitychange',()=>{
  if(document.hidden){input.reset();player.silence()}
  if(ready)send({type:'visibility',hidden:document.hidden})
})
window.addEventListener('pagehide',disconnect)
function node(tag,cls,text){
  const el=document.createElement(tag)
  if(cls)el.className=cls
  if(text)el.textContent=text
  return el
}
function shortcuts(){
  $('links').replaceChildren()
  for(const [i,link] of [...links,null].entries()){
    const button=node('button','shortcut'),disc=node('span','disc')
    const host=link?(()=>{try{return new URL(link.url).hostname.replace(/^www\./,'')}catch{return ''}})():''
    const known=host&&original.find(item=>new URL(item.url).hostname.replace(/^www\./,'')===host)
    if(!link)disc.innerHTML='<svg aria-hidden="true"><use href="#plus"/></svg>'
    else if(known){
      const img=node('img');img.src='/'+known.icon+'.svg';img.alt=''
      disc.append(img)
    }else disc.textContent=link.name[0].toUpperCase()
    button.append(disc,node('span','caption',link?link.name:'Add shortcut'))
    button.onclick=e=>{
      if(!link)edit('links',i)
      else if(e.ctrlKey||e.metaKey)newTab(link.url,e.shiftKey)
      else navigate(link.url)
    }
    if(link){
      button.onmousedown=e=>{if(e.button===1)e.preventDefault()}
      button.onauxclick=e=>{if(e.button===1){e.preventDefault();newTab(link.url,e.shiftKey)}}
    }
    if(link)button.oncontextmenu=e=>{e.preventDefault();edit('links',i)}
    if(link||links.length<11)$('links').append(button)
  }
}
let mode='',index=0
function dialog(title,next){
  mode=next
  popup.querySelector('h2').textContent=title
  $('list').replaceChildren()
  $('editor').hidden=next==='list'
  $('feedback').textContent=''
  const key=next==='key',confirm=['gpu','wipe','forget'].includes(next)
  for(const id of ['name','url']){$(id+'Field').hidden=key||confirm;$(id).disabled=key||confirm}
  $('keyField').hidden=!key
  $('prompt').hidden=!(key||confirm)
  if(key)$('prompt').textContent='Enter the four words from your PC in order, or paste them all at once.'
  for(const slot of slots)slot.disabled=!key
  $('save').textContent=key?'Connect':confirm?'Restart now':'Save'
  $('remove').hidden=true
  $('dismiss').hidden=!confirm
  if(next==='forget'||next==='wipe'){
    $('prompt').textContent=next==='wipe'?'Close all tabs, erase this viewer’s saved and current cookies and site data, then restart Web Surfer. Bookmarks stay.':'Remove the saved copy. Current tabs keep their data until the session ends.'
    $('save').textContent=next==='wipe'?'Clear & restart':'Stop saving'
  }
  if(!popup.open)popup.showModal()
  if(confirm)$('dismiss').focus()
  setMenu(false)
}
const wordCount=4
const slots=Array.from({length:wordCount},(_,i)=>{
  const slot=document.createElement('input')
  slot.placeholder=i+1
  slot.setAttribute('aria-label','Word '+(i+1))
  slot.setAttribute('autocorrect','off')
  Object.assign(slot,{required:true,disabled:true,autocomplete:'off',autocapitalize:'none',spellcheck:false,enterKeyHint:i===wordCount-1?'go':'next',maxLength:12,pattern:'[a-zA-Z]+'})
  slot.onkeydown=e=>{
    if(e.isComposing)return
    if(e.key==='Backspace'&&!slot.value&&i){e.preventDefault();slots[i-1].focus()}
    if(e.key===' '||e.key==='Enter'&&i<wordCount-1){e.preventDefault();if(slot.value)slots[i+1]?.select()}
  }
  slot.oninput=()=>{
    if(/\s$/.test(slot.value)){slot.value=slot.value.trim();if(slot.value)slots[i+1]?.select()}
  }
  slot.onpaste=e=>{
    const parts=e.clipboardData.getData('text').trim().split(/\s+/)
    e.preventDefault()
    const start=parts.length===wordCount?0:i
    if(parts.length+start>wordCount)return
    parts.forEach((word,j)=>slots[start+j].value=word)
    slots[Math.min(wordCount-1,start+parts.length)].select()
  }
  $('keyField').append(slot)
  return slot
})
popup.addEventListener('close',()=>{for(const slot of slots)slot.value=''})
function promptKey(bad,limited){
  remoteKey=''
  if(resume)remember('')
  dialog('Connect to Web Surfer','key')
  slots[0].select()
  if(limited)$('feedback').textContent='Too many attempts. Try again in 30 seconds.'
  else if(bad)$('feedback').textContent='That key didn’t match. Check the host window.'
}
function changeEngine(setting){
  gpu=!gpu
  write('gpu',gpu)
  write('relaunch','Hardware acceleration'+(gpu?' enabled.':' disabled.'),sessionStorage)
  restarting=true
  if(ws?.readyState===WebSocket.OPEN){
    send({type:'restart'})
    setTimeout(()=>{if(restarting)location.reload()},10000)
  }else{
    const socket=ws;ws=null;socket?.close()
    location.reload()
  }
}
function edit(type,i){
  const data=type==='links'?links:bookmarks
  const item=data[i]
  index=i
  const title=(item?'Edit ':'Add ')+(type==='links'?'shortcut':'bookmark')
  dialog(title,type)
  $('remove').hidden=!item
  $('name').value=item?.name||(type==='bookmarks'?new URL(active.url).hostname.replace(/^www\./,''):'')
  $('url').value=item?.url||(type==='bookmarks'?active.url:'')
  $('name').focus();$('name').select()
}
function list(type){
  const data=type==='links'?links:bookmarks
  dialog(type==='links'?'Edit shortcuts':'Bookmarks','list')
  if(!data.length)$('list').append(node('p','','Use the star in the address bar to save the page you’re viewing.'))
  data.forEach((item,i)=>{
    const row=node('div'),button=node('button')
    button.append(node('span','',item.name))
    button.title=item.url
    button.onclick=()=>type==='links'?edit(type,i):navigate(item.url)
    row.append(button)
    if(type==='bookmarks'){
      const change=node('button','','Edit')
      change.onclick=()=>edit(type,i);row.append(change)
    }
    $('list').append(row)
  })
}
$('editor').onsubmit=e=>{
  e.preventDefault()
  if(mode==='wipe'||mode==='forget'){
    popup.close()
    wiping=mode==='wipe'
    if(ready)send(wiping?{type:'restart',wipe:true,sites}:{type:'sites',key:''})
    else if(!wiping){forgetPending=true;connect()}
    else connect()
    return
  }
  if(mode==='gpu'){
    popup.close()
    changeEngine(mode)
    return
  }
  if(mode==='key'){
    remoteKey=slots.map(s=>s.value).join(' ')
    player.unlock()
    if(ws?.readyState===1)hello()
    else connect()
    return
  }
  const url=address($('url').value,false),name=$('name').value.trim()
  if(!url||!name){$('feedback').textContent='Enter a name and a valid web address.';return}
  const data=mode==='links'?links:bookmarks
  data[index]={name,url}
  write(mode,data);shortcuts();updateStar();popup.close()
}
$('remove').onclick=()=>{
  const data=mode==='links'?links:bookmarks
  data.splice(index,1);write(mode,data);shortcuts();updateStar();popup.close()
}
$('dismiss').onclick=$('cancel').onclick=()=>{if(mode==='key')disconnect();popup.close()}
popup.oncancel=()=>{if(mode==='key')disconnect()}
popup.onclick=e=>{if(e.target===popup&&(e.clientX<popup.offsetLeft||e.clientX>popup.offsetLeft+popup.offsetWidth||e.clientY<popup.offsetTop||e.clientY>popup.offsetTop+popup.offsetHeight))$('cancel').click()}
$('bookmark').onclick=()=>{
  if(!active.url)return list('bookmarks')
  const i=bookmarks.findIndex(item=>item.url===active.url)
  edit('bookmarks',i<0?bookmarks.length:i)
}
$('more').onclick=()=>setMenu(menu.hidden)
document.addEventListener('pointerdown',e=>{if(!menu.contains(e.target)&&!$('more').contains(e.target))setMenu(false)})
menu.onclick=e=>{if(e.target.closest('button'))setMenu(false)}
$('edit').onclick=()=>list('links')
$('saved').onclick=()=>list('bookmarks')
$('sound').onclick=()=>{
  player.mute(!player.muted)
  icon('sound',player.muted?'silent':'volume')
  $('sound').querySelector('span').textContent=player.muted?'Unmute audio':'Mute audio'
  if(active.url)screen.focus()
}
$('typeHere').onclick=$('kb').onclick=()=>{if(active.url)$('keys').focus();else $('query').focus()}
$('quality').onchange=()=>{
  write('quality',$('quality').value)
  if(ready)send({type:'quality',value:$('quality').value})
  setMenu(false)
}
$('wipe').onclick=()=>dialog('Clear & restart?','wipe')
$('block').onclick=()=>{
  block=!block;write('block',block);switches()
  if(ready)send({type:'block',value:block})
  notify(block?'Ad blocking on. Reload open pages to apply.':'Ad blocking off.')
}
$('gpu').onclick=()=>{
  dialog((gpu?'Disable':'Enable')+' hardware acceleration?','gpu')
  $('prompt').textContent=(gpu?'Disabling':'Enabling')+' hardware acceleration will immediately restart the browser and reload Web Surfer. Open tabs and temporary session data will be cleared.'
  $('dismiss').focus()
}

function closeVideo(resume=true){
  const box=$('direct')
  if(box.hidden)return false
  box.hidden=true;box.removeAttribute('src')
  if(active)active.draft=null
  if(resume){
    if(ready)send({type:'direct',value:false})
    view()
    if(!screen.hidden)screen.focus()
  }
  return true
}
$('tryVideo').onclick=$('device').onclick=$('watch').onclick=()=>{
  if(closeVideo())return
  const id=playerID()
  if(!id)return
  const box=$('direct')
  if(ready)send({type:'direct',value:true})
  player.silence()
  box.src='https://www.youtube-nocookie.com/embed/'+id+'?playsinline=1&autoplay=1'
  box.hidden=false
  $('typeHere').hidden=true
  $('toast').hidden=true
  toolbar()
}
function wide(value){
  document.body.classList.toggle('wide',value)
  $('leave').hidden=!value
  if(active.url&&$('direct').hidden)screen.focus()
}
$('full').onclick=$('fullscreen').onclick=async()=>{
  wide(true)
  try{await document.documentElement.requestFullscreen?.()}catch{}
}
$('leave').onclick=()=>{
  wide(false)
  if(document.fullscreenElement)document.exitFullscreen().catch(()=>{})
}
document.addEventListener('fullscreenchange',()=>wide(!!document.fullscreenElement))
window.addEventListener('keydown',e=>{
  if(popup.open)return
  if(e.key==='Escape'){
    showTabs(false)
    setMenu(false)
    if(!$('direct').hidden&&!document.body.classList.contains('wide'))closeVideo()
    if(document.body.classList.contains('wide'))$('leave').click()
  }
  if(e.key==='/'&&document.activeElement===document.body&&!active.url){e.preventDefault();$('query').focus()}
})
newTab()
shortcuts()
const dark=$('dark'),theme=window.surferTheme
dark.setAttribute('aria-checked',String(theme.get()==='dark'))
dark.onclick=()=>{theme.set(theme.get()==='dark'?'light':'dark');dark.setAttribute('aria-checked',String(theme.get()==='dark'))}
const relaunched=read('relaunch','',sessionStorage)
if(relaunched){
  write('relaunch','',sessionStorage)
  relaunchNotice=relaunched
  connect()
}
