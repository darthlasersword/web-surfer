import {address,engines,youtubeId,youtubeHost} from './navigation.mjs'
import {Player} from './player.mjs'
import {controls} from './controls.mjs'
import {Transfer,dropped} from './transfer.mjs'
import {$,node,glyph,setGlyph,siteIcon,hostname,read,write} from './dom.mjs'
import {pickers} from './pickers.mjs'
import {asks} from './asks.mjs'
import {library} from './library.mjs'
import {suggest} from './suggest.mjs'
import {floating} from './orb.mjs'

const MAX_TABS=24,SESSION='sessionStorage'
const original=[
  ['Google','https://www.google.com/'],
  ['YouTube','https://www.youtube.com/'],
  ['Wikipedia','https://www.wikipedia.org/'],
  ['Reddit','https://www.reddit.com/'],
  ['GitHub','https://github.com/']
].map(([name,url])=>({name,url}))
const items=(key,fallback)=>{const v=read(key,fallback);return Array.isArray(v)?v.filter(i=>i?.name&&address(i.url,false)):fallback}
const links=items('links',original),bookmarks=items('bookmarks',[])
const popup=$('popup'), screen=$('screen'), menu=$('menu'), bar=$('address')
const icon=(id,value)=>setGlyph($(id),value)
const coarse=matchMedia('(pointer: coarse)')
// The same test as the phone layout in style.css.
const phone=matchMedia('(pointer:coarse) and (max-width:760px),(pointer:coarse) and (max-height:540px) and (max-width:1024px)')
const theme=window.surferTheme
const tabs=new Map()
const orb=floating($('orb'),$('orbOpen'),()=>document.body.classList.contains('small')&&phone.matches,()=>shrink(false))
let timer,ws,videoWs,active,sequence=0,ready=false,restarting=false,relaunchNotice='',gpu=!!read('gpu',true)
let resume=read('resume','',SESSION),closedTabs=[]
const ackBuf=new ArrayBuffer(9),ackView=new DataView(ackBuf)
function sendAck(tab,serial,kind){
  if(videoWs?.readyState===WebSocket.OPEN){
    ackView.setUint8(0,kind==='J'?65:kind.charCodeAt(0))
    ackView.setUint32(1,tab,false)
    ackView.setUint32(5,serial,false)
    videoWs.send(ackBuf)
  }else send({type:'ack',tab,serial,kind})
}
const player=new Player(screen,send,sendAck)
const transfer=new Transfer(send,notify)
const input=controls(screen,$('keys'),send,player,notify,transfer,{hotkey,zoom:stepZoom,tapped})
const picker=pickers(screen,send,()=>input.at)
const ask=asks(send,screen)
const shelf=library({bookmarks,send,notify,
  open(url,background){
    if(background)return newTab(url,false)
    if(coarse.matches)shelf.hide()
    openURL(active,url)
  },
  edit:i=>edit('bookmarks',i)})
const quality=value=>value==='ultra'?'best':value
$('quality').value=quality(read('quality','auto'))
if(!$('quality').value)$('quality').value='auto'
let block=!!read('block',true),hd=!!read('adaptive',true),smooth=!!read('smooth',true),sites=read('sites',''),wiping=false,forgetPending=false
let darken=!!read('darken',false),engine=engines[read('engine','')]?read('engine',''):'google'
player.setSmooth(smooth)
const allowed=new Set(read('allow',[])),zooms=read('zooms',{})
function switches(){
  for(const [id,value] of Object.entries({gpu,smooth,block,hd,darken,sites:!!sites,remember:shelf.keep,dark:theme.get()==='dark'}))$(id).setAttribute('aria-checked',String(value))
}
switches()
$('smooth').onclick=()=>{
  smooth=!smooth;write('smooth',smooth);player.setSmooth(smooth);switches()
  notify(smooth?'Videos play a moment behind, for fewer stutters.':'Videos play with as little delay as possible.')
}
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
function notify(value,action){
  $('toast').textContent=value;$('toast').hidden=false
  if(action){
    const button=node('button','',action.label)
    button.onclick=()=>{$('toast').hidden=true;action.run()}
    $('toast').append(button)
  }
  clearTimeout(timer)
  timer=setTimeout(()=>$('toast').hidden=true,action?12000:4200)
}
function playerID(){
  if(!active)return ''
  return youtubeId(active.draft!=null?address(active.draft,false):active.url)
}
function setMenu(open){
  $('watch').hidden=$('direct').hidden&&!playerID()
  $('watch').textContent=$('direct').hidden?'Play on this device':'Return to website'
  $('sound').hidden=$('kb').hidden=$('replay').hidden=!$('direct').hidden
  $('replay').disabled=!active?.url||!ready||!$('direct').hidden||(!player.replaying&&!player.canReplay())
  $('replay').querySelector('span').textContent=player.replaying?'Return to live':'Replay last 5s'
  for(const id of ['findOpen','pdf','shot'])$(id).disabled=!active?.url||!ready||!$('direct').hidden
  if(open)showSite(false)
  menu.hidden=!open
  $('more').setAttribute('aria-expanded',String(open))
}
function updateStar(){
  const on=!!active.url&&bookmarks.some(b=>b.url===active.url)
  $('bookmark').classList.toggle('active',on)
  $('bookmark').title=!active.url?'Bookmarks':on?'Edit bookmark':'Bookmark this page'
  $('bookmark').setAttribute('aria-label',$('bookmark').title)
}
function show(view){
  if(view!=='screen')typing(false)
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
  const secure=t.url.startsWith('https:')
  icon('site',!t.url?'globe':secure?'lock':'unlocked')
  $('site').classList.toggle('open',!!t.url&&!secure)
  $('site').disabled=!t.url
  const zoom=Math.round((t.zoom||1)*100)
  $('zoomed').hidden=zoom===100||!t.url;$('zoomed').textContent=$('zoomReset').textContent=zoom+'%'
  updateStar()
  orb.show(t)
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
    $('waiting').textContent=ready?'Opening page…':stage
    show('wait')
  }
  if(active.ask)ask.show(active)
}
function send(msg){
  if(ws?.readyState===WebSocket.OPEN)ws.send(JSON.stringify({tab:active?.id,...msg}))
}
function label(t){
  const host=hostname(t.url),text=t.title||host||'New tab'
  t.label.textContent=text
  t.button.title=text+(t.url?'\n'+t.url:'')
  t.close.setAttribute('aria-label','Close '+text)
  const key=host+'|'+(t.icon||'')
  if(t.shownIcon===key)return
  t.shownIcon=key
  let img
  if(host)img=siteIcon(t.url,t.icon)
  else{img=node('img');img.src='/wave.svg';img.alt='';img.draggable=false}
  t.button.firstChild.replaceWith(img)
}
function mark(t,selected){
  t.row.classList.toggle('selected',selected)
  t.button.setAttribute('aria-selected',String(selected))
  t.button.tabIndex=selected?0:-1
}
function activate(t,focus=false){
  if(!t||!tabs.has(t.id))return
  showTabs(false);showContext();picker.close()
  if(active===t){if(t.url&&!screen.hidden)screen.focus();return}
  if(active){
    active.query=$('query').value
    closeVideo(false);closeFind()
    if(active.ask){$('ask').hidden=true;active.row.classList.add('asking')}
    mark(active,false)
    if(ready&&tabs.has(active.id))send({type:'release'})
  }
  input.reset()
  player.clear()
  fields=[];typing(false)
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
  if(t.pending&&t.asleep&&ready)go(t)
  if(!t.ask)$('ask').hidden=true
  view()
  if(focus&&!t.url)bar.focus()
  else if(t.url&&!t.error)document.activeElement?.blur()
}
function newTab(url='',foreground=true,id=++sequence,adopted=false,focus=false){
  if(tabs.size>=MAX_TABS){
    if(adopted)send({type:'close',tab:id})
    notify('Close a tab before opening another.')
    return
  }
  const row=node('div','tab'),button=node('button'),close=node('button','close')
  const t={id,row,button,close,label:node('span'),url,title:'',error:'',loading:!!url,icon:'',zoom:1}
  tabs.set(id,t)
  countTabs()
  button.id='tab-'+id
  button.setAttribute('role','tab')
  button.setAttribute('aria-controls','page')
  button.append(node('img'),t.label)
  button.onclick=()=>{if(!t.dragged)activate(t)}
  row.oncontextmenu=e=>{e.preventDefault();showTabMenu(t,e)}
  row.onpointerdown=e=>{if(e.button===1)e.preventDefault();else drag(t,e)}
  button.onkeydown=e=>{
    const values=Array.from(tabs.values()),at=values.indexOf(t)
    if(e.key==='Delete'){e.preventDefault();closeTab(t);active.button.focus();return}
    const next={ArrowLeft:(at+values.length-1)%values.length,ArrowRight:(at+1)%values.length,Home:0,End:values.length-1}[e.key]
    if(next===undefined)return
    e.preventDefault();activate(values[next]);active.button.focus()
  }
  close.append(glyph('x'))
  close.title='Close tab (Alt+W)'
  close.onclick=()=>closeTab(t)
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
  if(active===t){closeVideo(false);closeFind();picker.close()}
  ask.drop(t)
  if(t.url){closedTabs.push({url:t.url,title:t.title});closedTabs=closedTabs.slice(-25)}
  if(!byServer&&ready)send({type:'close',tab:t.id})
  t.row.remove()
  tabs.delete(t.id)
  countTabs();stash()
  if(active===t){
    if(!tabs.size)newTab()
    else activate(order[at+1]||order[at-1])
  }else active.row.scrollIntoView({block:'nearest',inline:'nearest'})
}
// Drag a tab along the strip to move it. Touch keeps scrolling the strip instead.
function drag(t,e){
  t.dragged=false
  if(e.button||e.pointerType==='touch'||e.target.closest('.close'))return
  const start=e.clientX
  let moved=false
  const move=e=>{
    if(!moved&&Math.abs(e.clientX-start)<8)return
    moved=t.dragged=true
    t.row.classList.add('dragging')
    for(const other of tabs.values()){
      if(other===t)continue
      const r=other.row.getBoundingClientRect(),after=!!(t.row.compareDocumentPosition(other.row)&Node.DOCUMENT_POSITION_FOLLOWING)
      if(after&&e.clientX>r.left+r.width/2){other.row.after(t.row)}
      else if(!after&&e.clientX<r.left+r.width/2){other.row.before(t.row);break}
    }
  }
  const stop=()=>{
    removeEventListener('pointermove',move);removeEventListener('pointerup',stop);removeEventListener('pointercancel',stop)
    if(!moved)return
    t.row.classList.remove('dragging')
    const order=[...$('tabs').children],all=[...tabs.values()].sort((a,b)=>order.indexOf(a.row)-order.indexOf(b.row))
    tabs.clear()
    for(const tab of all)tabs.set(tab.id,tab)
    stash()
    setTimeout(()=>{t.dragged=false})
  }
  addEventListener('pointermove',move);addEventListener('pointerup',stop);addEventListener('pointercancel',stop)
}
function reopen(){
  const last=closedTabs.pop()
  if(last)newTab(last.url)
  else notify('No closed tabs to reopen.')
}
let menuTab
function showTabMenu(t,e){
  const box=$('tabMenu')
  menuTab=t
  box.hidden=false
  $('tabReload').disabled=$('tabDuplicate').disabled=!t.url
  $('tabOthers').disabled=tabs.size<2;$('tabReopen').disabled=!closedTabs.length
  box.style.left=Math.max(4,Math.min(e.clientX,innerWidth-box.offsetWidth-4))+'px'
  box.style.top=Math.max(4,Math.min(e.clientY,innerHeight-box.offsetHeight-4))+'px'
}
$('tabMenu').onclick=()=>{$('tabMenu').hidden=true}
$('tabReload').onclick=()=>{activate(menuTab);$('reload').click()}
$('tabDuplicate').onclick=()=>newTab(menuTab.url)
$('tabClose').onclick=()=>closeTab(menuTab)
$('tabOthers').onclick=()=>{activate(menuTab);for(const t of [...tabs.values()])if(t!==menuTab)closeTab(t)}
$('tabReopen').onclick=reopen
// Enough to open the same pages again if the PC restarts or a session runs out.
function stash(){
  if(wiped)return
  write('tabs',[...tabs.values()].filter(t=>t.url).map(t=>({url:t.url,title:t.title,on:t===active})),SESSION)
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
  if(dy>18&&dy>Math.abs(dx)*2){if(e.cancelable)e.preventDefault();showTabs(false);shrink(true);return}
  if(Math.abs(dx)<46||Math.abs(dx)<Math.abs(dy)*2)return
  if(e.cancelable)e.preventDefault()
  const order=[...tabs.values()]
  activate(order[order.indexOf(active)-Math.sign(dx)])
}
function keyboardInset(){
  const v=window.visualViewport
  const lift=Math.max(0,innerHeight-v.height-v.offsetTop)
  header.style.setProperty('--lift',lift+'px')
  // iPhones lay the keyboard over the page. Give the remote page only what is left.
  $('page').style.marginBottom=lift>80&&document.activeElement===$('keys')?lift+'px':''
}
for(const type of ['focus','blur'])$('keys').addEventListener(type,()=>keyboardInset())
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
  if(k==='t'&&e.shiftKey){e.preventDefault();e.stopImmediatePropagation();if(!e.repeat)reopen();return}
  if(k==='r'&&!e.shiftKey){
    e.preventDefault();e.stopImmediatePropagation()
    if(!e.repeat)toggleReplay()
    return
  }
  if(!['t','w','d','1','2','3','4','5','6','7','8','9'].includes(k))return
  e.preventDefault();e.stopImmediatePropagation()
  if(e.repeat)return
  if(document.body.classList.contains('wide'))$('leave').click()
  if(k==='d')shrink(false)
  if(k==='t')$('newTab').click()
  else if(k==='w')closeTab(active)
  else if(k==='d')bar.focus()
  else activate([...tabs.values()].at(k==='9'?-1:Number(k)-1))
},true)
function dimensions(){return {w:$('page').clientWidth,h:$('page').clientHeight,hd}}
// Describes this device to the host window when it asks for approval.
let deviceHint={model:/iPad/.test(navigator.userAgent)?'iPad':/iPhone/.test(navigator.userAgent)?'iPhone':''}
navigator.userAgentData?.getHighEntropyValues(['model','platform','platformVersion']).then(v=>{
  deviceHint={model:v.model||deviceHint.model,platform:[v.platform,v.platformVersion].filter(Boolean).join(' ')}
}).catch(()=>{})
function preferredVideoCodec(){
  return !player.webcodecsFailed&&typeof VideoDecoder==='function'&&typeof EncodedVideoChunk==='function'?'h264':''
}
function hello(){send({type:'hello',...dimensions(),device:deviceHint,quality:$('quality').value,gpu,block,allow:[...allowed],theme:theme.get(),darken,touch:coarse.matches,muted:player.muted,sites,wipe:wiping,audio:'qoa',video:preferredVideoCodec(),resume:wiping?'':resume})}
let relane
function closeVideoSocket(){
  clearTimeout(relane)
  const v=videoWs
  videoWs=null
  if(v)try{v.close()}catch{}
}
function connectVideo(token){
  closeVideoSocket()
  if(!token||!ws||ws.readyState!==WebSocket.OPEN)return
  const url=new URL('/video',location.href)
  url.protocol=location.protocol==='https:'?'wss:':'ws:'
  const sock=videoWs=new WebSocket(url)
  sock.binaryType='arraybuffer'
  sock.onopen=()=>{
    if(sock===videoWs&&sock.readyState===WebSocket.OPEN){
      sock.send(JSON.stringify({type:'video',resume:token}))
    }
  }
  sock.onmessage=e=>{
    if(sock!==videoWs)return
    heard=performance.now()
    if(typeof e.data!=='string')player.packet(e.data,$('direct').hidden?active.id:0)
  }
  // Without its own lane, video would hold up everything else. Get it back.
  sock.onclose=()=>{
    if(videoWs!==sock)return
    videoWs=null
    clearTimeout(relane)
    relane=setTimeout(()=>{if(!videoWs&&ready&&resume===token)connectVideo(token)},1500)
  }
}
function problem(t,message){
  t.error=message;t.loading=false;t.pending=false
  if(t===active)view()
}
// A phone that slept or changed networks can leave a connection that never
// answers and never closes. Give each step a time limit and try again.
let stage='Connecting…',tries=0,heard=0,checked=0,deadline,redial
// Set once a session is running. While it is, a lost connection is retried quietly.
let returning=false,failures=0,wiped=false,reviving=[]
function limit(ms){
  clearTimeout(deadline)
  deadline=ms&&setTimeout(()=>drop(ws),ms)
}
function drop(socket){
  if(!socket||ws!==socket)return
  lost(socket,1006)
  socket.close()
}
function setStage(text){
  stage=text
  if(!ready)$('waiting').textContent=text
}
setInterval(()=>{
  const now=performance.now(),slept=now-checked>12000
  checked=now
  if(!heard||ws?.readyState!==WebSocket.OPEN||document.hidden)return
  // Timers stop while a phone sleeps. Ask again before calling it dead.
  if(slept)heard=now-9000
  if(now-heard>15000)drop(ws)
  else if(now-heard>4000){
    send({type:'ping'})
    if(videoWs?.readyState===WebSocket.OPEN)videoWs.send('{"type":"ping"}')
  }
},4000)
function connect(){
  if(ws&&ws.readyState<2)return
  closeVideoSocket()
  clearTimeout(redial)
  ready=false;heard=0
  if(returning)away(true)
  setStage(tries?'Still trying to reach your PC…':'Connecting…')
  const url=new URL('/live',location.href)
  url.protocol=location.protocol==='https:'?'wss:':'ws:'
  const socket=ws=new WebSocket(url)
  socket.binaryType='arraybuffer'
  limit(8000)
  socket.onopen=()=>{if(socket===ws){limit(15000);hello()}}
  socket.onmessage=e=>{
    if(socket!==ws)return
    if(!heard){tries=0;limit(0)}
    heard=performance.now()
    if(typeof e.data!=='string')player.packet(e.data,$('direct').hidden?active.id:0)
    else message(JSON.parse(e.data))
  }
  socket.onclose=e=>lost(socket,e.code)
}
function away(on){
  $('link').hidden=!on
  document.querySelector('main').classList.toggle('away',on)
}
function lost(socket,code){
  if(ws!==socket)return
  closeVideoSocket()
  const reached=!!heard
  transfer.token='';cancelJob();showContext();picker.close()
  limit(0)
  ready=false;ws=null;heard=0
  if(wiping){wiping=false;notify('Reset unconfirmed. Check the host and retry.')}
  if(restarting){restarting=false;location.reload();return}
  forgetPending=false
  const waitingRoom=popup.open&&mode==='access'
  // 1008: not allowed. 1011: the browser itself failed. 1013: no room.
  if(resume&&returning&&!waitingRoom&&![1008,1011,1013].includes(code)&&failures<40){
    player.silence()
    const wait=[150,500,1000,2000,3000][failures++]||5000
    away(true)
    redial=setTimeout(connect,document.hidden?Math.max(wait,3000):wait)
    return
  }
  away(false);returning=false;failures=0
  player.clear()
  if(!reached&&code===1006&&!waitingRoom&&++tries<3){
    setStage('Still trying to reach your PC…')
    redial=setTimeout(connect,700)
    return
  }
  tries=0
  if(waitingRoom){if(waiting)setTimeout(()=>{if(!ws&&waiting)connect()},3000);return}
  for(const t of tabs.values()){
    t.back=t.forward=false
    if(t.url&&!t.error)problem(t,code===1013?'Close an unused Web Surfer session and try again.':reached?'Connection lost. Check that Web Surfer is running on your PC.':'Couldn’t reach your PC. Check that Web Surfer is running there and that Tailscale is connected on both devices.')
  }
}
// The page may have moved on while this device was away. The host's list is right.
function rejoin(m){
  const theirs=new Map(m.tabs.map(t=>[t.id,t]))
  for(const t of m.tabs)if(!tabs.has(t.id)&&t.id<0x80000000)sequence=Math.max(sequence,t.id)
  const blank=active&&!active.url&&!active.pending&&!theirs.has(active.id)?active:null
  for(const h of m.tabs){
    const t=tabs.get(h.id)||newTab(h.url,false,h.id,true)
    if(!t)continue
    ask.drop(t)
    if(t.pending)continue
    if(!t.error||t.url!==h.url)Object.assign(t,{url:h.url,title:h.title,error:''})
    Object.assign(t,{icon:h.icon,loading:h.loading,zoom:h.zoom})
    label(t)
  }
  for(const t of tabs.values())if(!theirs.has(t.id)&&t.url&&!t.pending)Object.assign(t,{pending:true,asleep:true})
  const target=tabs.get(m.active)
  if(blank&&target){
    activate(target)
    tabs.delete(blank.id);blank.row.remove();countTabs()
  }
}
function message(m){
  switch(m.type){
    case 'pong':return
    case 'auth':return access(m)
    case 'restarted':
      wiping=false
      if(m.error){restarting=false;disconnect();notify(m.error);return}
      forgetSession()
      if(m.wipe){
        write('sites','');wiped=true;write('tabs',[],SESSION)
        restarting=true
      }
      return
    case 'sites':
      if(!m.enabled){sites='';write('sites','');switches()}
      notify(m.error||(m.enabled?'Site data saving enabled.':'Saved data removed. Current tabs keep their cookies until closed.'))
      return
    case 'starting':
      if(popup.open&&mode==='access'){waiting=false;popup.close();bar.blur();$('query').blur()}
      setStage('Starting browser…')
      limit(45000)
      return
    case 'ready':{
      const fresh=!m.resumed
      ready=true;limit(0);failures=0
      transfer.token=m.transfer;transfer.limit=m.limit
      if(wiping){send({type:'restart',wipe:true,sites});return}
      resume=m.resume;returning=true;write('resume',resume,SESSION)
      connectVideo(resume)
      away(false)
      shelf.restore(m.downloads)
      if(forgetPending){forgetPending=false;send({type:'sites',key:''})}
      else if(sites&&!m.saving)send({type:'sites',key:sites})
      if(!fresh)rejoin(m)
      else if(reviving.length)revive()
      else for(const t of tabs.values()){
        // The old session is gone. Load the page in view now and the others when opened.
        if(!t.url||t.pending)continue
        Object.assign(t,{pending:true,asleep:t!==active,error:'',back:false,forward:false,loading:t===active})
      }
      reviving=[]
      player.clear()
      send({type:'resize',...dimensions()});send({type:'mute',value:player.muted})
      if(document.hidden)send({type:'visibility',hidden:true})
      send({type:'select'})
      for(const t of tabs.values())if(t.pending&&(!t.asleep||t===active))go(t)
      if(!$('direct').hidden)send({type:'direct',value:true})
      if(relaunchNotice){notify(relaunchNotice);relaunchNotice=''}
      view()
      return
    }
    case 'moved':
      forgetSession()
      closeVideoSocket()
      for(const t of tabs.values())if(t.url)problem(t,'This session is open in another window. Choose “Try again” to start a new one here.')
      { const socket=ws;ws=null;ready=false;socket?.close() }
      return
    case 'download':shelf.download(m);return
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
    case 'title':
      if(t.error||!m.title&&t.title)return
      t.title=m.title;label(t);stash()
      if(t.url)shelf.visit(t.url,t.title,t.icon)
      return
    case 'icon':
      t.icon=m.icon;label(t)
      for(const [key,list] of [['links',links],['bookmarks',bookmarks]]){
        // Remember small icons for the home screen and bookmarks.
        const item=list.find(i=>hostname(i.url)===hostname(t.url))
        if(item&&m.icon&&m.icon.length<20000&&item.icon!==m.icon){item.icon=m.icon;write(key,list);if(key==='links')shortcuts()}
      }
      if(t.url)shelf.visit(t.url,t.title,t.icon)
      return
    case 'location':{
      t.back=m.back;t.forward=m.forward
      if(t.error){if(active===t)toolbar();return}
      if(t.url!==m.url){
        if(t===active&&!$('direct').hidden&&t.draft==null&&youtubeId(t.url)!==youtubeId(m.url))closeVideo()
        t.stalled=false;t.title=''
        if(hostname(t.url)!==hostname(m.url)){
          t.icon=''
          const zoom=zooms[hostname(m.url)]||1
          if(zoom!==t.zoom){t.zoom=zoom;send({type:'zoom',tab:t.id,value:zoom})}
        }
        if(t===active)closeFind()
      }
      t.url=m.url;t.pending=false
      if(m.title)t.title=m.title
      if(!t.url){t.loading=false;t.title='';if(t===active)player.clear()}
      label(t);stash()
      if(t.url)shelf.visit(t.url,t.title,t.icon)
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
      return
    case 'editing':
      if(t!==active)return
      clearTimeout(guess)
      typing(m.on&&coarse.matches&&!screen.hidden)
      $('keys').inputMode=m.mode||''
      if(m.on&&m.tapped&&coarse.matches&&!screen.hidden&&navigator.userActivation?.isActive!==false)keyboard()
      if(!m.on&&document.activeElement===$('keys'))screen.focus()
      return
    case 'fields':if(t===active)fields=m.boxes;return
    case 'clipboard':if(t===active)transfer.copy(m).catch(()=>notify('Couldn’t copy from the page.'));return
    case 'dialog':case 'signin':
      ask.receive(t,m,t===active)
      if(t!==active)notify((t.title||hostname(t.url)||'A tab')+' has a question.',{label:'Show',run:()=>activate(t)})
      return
    case 'pick':if(t===active)picker.open(m);else send({type:'pick',tab:t.id,request:m.request});return
    case 'found':
      if(t===active&&m.query===$('findText').value)$('findCount').textContent=!m.query.trim()?'':m.count?m.index+' of '+(m.count>=5000?'5000+':m.count):'No matches'
      return
    case 'context':if(t===active&&!screen.hidden)showContext(m);return
    case 'choose':
      if(t===active)choose(m)
      else send({type:'files',tab:t.id,request:m.request})
      return
  }
}
player.onframe=()=>{if(active?.url&&!active.error&&screen.hidden&&$('direct').hidden)show('screen')}
player.onerror=()=>{
  if($('quality').value!=='safe'){
    $('quality').value='safe';$('quality').onchange()
  }else problem(active,'This browser couldn’t decode the page image.')
}
function go(t){
  t.pending=t.asleep=false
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
  ask.drop(t);picker.close();suggestions.close()
  if(hostname(url)!==hostname(t.url))t.icon=''
  Object.assign(t,{url,title:'',error:'',loading:true,asleep:false,pending:true,draft:null,query:'',stalled:false})
  label(t)
  if(t===active){$('query').value='';view()}
  if(ready)go(t)
  else connect()
}
function navigate(raw){
  const url=address(raw,true,engine)
  if(!url){notify('Enter a search or a valid HTTP or HTTPS address.');return}
  openURL(active,url)
}
// Opens the pages from before a reload. Only the one in view loads right away.
function revive(){
  const list=reviving.slice(0,MAX_TABS-1),first=active
  let target
  reviving=[]
  for(const {url,title,on} of list){
    if(!address(url,false))continue
    const t=newTab('',false)
    Object.assign(t,{url,title,pending:true,asleep:!on});label(t)
    if(on||!target)target=t
  }
  if(!target||first.url)return
  target.asleep=false;target.loading=true
  tabs.delete(first.id);first.row.remove();countTabs()
  active=null;activate(target)
}
function forgetSession(){resume='';returning=false;failures=0;write('resume','',SESSION)}
function disconnect(){
  wiping=forgetPending=false
  closeVideo(false);closeFind();picker.close();shelf.hide()
  if(popup.open)popup.close()
  if($('settings').open)$('settings').close()
  clearTimeout(redial);limit(0);tries=heard=0
  if(ready)send({type:'end'})
  forgetSession();away(false)
  closeVideoSocket()
  const socket=ws;ws=null;socket?.close()
  transfer.token='';cancelJob();showContext()
  $('ask').hidden=true;shelf.restore([])
  ready=false;active=null;tabs.clear();$('tabs').replaceChildren();closedTabs=[]
  newTab();stash()
}
function home(){
  closeVideo(false);closeFind();ask.drop(active)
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
  if(!ws&&!active.url)connect()
}
for(const field of [bar,$('query')])field.addEventListener('input',warmup)
bar.onkeydown=e=>{if(e.key==='Escape'){active.draft=null;bar.value=active.url;bar.blur();toolbar();if(active.url)screen.focus()}}
$('home').onclick=home
$('return').onclick=home
$('retry').onclick=()=>{if(active.url)navigate(active.url);else home()}
for(const id of ['back','forward'])$(id).onclick=()=>{
  if(closeVideo())return
  if(!ready)return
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
$('disconnect').onclick=()=>disconnect()
let resizeTimer
new ResizeObserver(()=>{
  clearTimeout(resizeTimer)
  resizeTimer=setTimeout(()=>{if(ready&&$('page').clientWidth&&$('page').clientHeight)send({type:'resize',...dimensions()})},90)
}).observe($('page'))
document.addEventListener('visibilitychange',()=>{
  if(document.hidden){input.reset();player.silence()}
  if(ready)send({type:'visibility',hidden:document.hidden})
})
// Leaving the page keeps the session for a few minutes, in case it is only a reload.
window.addEventListener('pagehide',()=>{stash();clearTimeout(redial);closeVideoSocket();const socket=ws;ws=null;ready=false;socket?.close()})
window.addEventListener('pageshow',e=>{if(e.persisted&&returning)connect()})
for(const type of ['online','focus'])window.addEventListener(type,()=>{if(returning&&!ws){failures=0;connect()}})
document.addEventListener('visibilitychange',()=>{if(!document.hidden&&returning&&!ws){failures=0;connect()}})
$('linkNow').onclick=()=>{failures=0;closeVideoSocket();if(ws){const socket=ws;ws=null;socket.close()}connect()}
$('ask').addEventListener('declined',e=>{if(e.detail.loading||!player.video)problem(e.detail,'This site needs a user name and password.')})
$('askClose').onclick=()=>closeTab(active)
function shortcuts(){
  $('links').replaceChildren()
  for(const [i,link] of [...links,null].entries()){
    const button=node('button','shortcut'),disc=node('span','disc')
    if(link)disc.append(siteIcon(link.url,link.icon,link.name))
    else disc.append(glyph('plus'))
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
  if($('settings').open)$('settings').close()
  popup.querySelector('h2').textContent=title
  $('list').replaceChildren()
  $('editor').hidden=next==='list'
  $('feedback').textContent=''
  $('dismiss').textContent='Cancel'
  const info=next==='access',confirm=['gpu','wipe','forget','files'].includes(next)
  for(const id of ['name','url']){$(id+'Field').hidden=info||confirm;$(id).disabled=info||confirm}
  $('prompt').hidden=!(info||confirm)
  $('save').hidden=info
  $('save').textContent=confirm?'Restart now':'Save'
  $('remove').hidden=$('sent').hidden=true
  $('dismiss').hidden=!(confirm||info)
  if(next==='forget'||next==='wipe'){
    $('prompt').textContent=next==='wipe'?'Close all tabs, erase this viewer’s saved and current cookies and site data, then restart Web Surfer. Bookmarks stay.':'Remove the saved copy. Current tabs keep their data until the session ends.'
    $('save').textContent=next==='wipe'?'Clear & restart':'Stop saving'
  }
  if(!popup.open)popup.showModal()
  if(confirm)$('dismiss').focus()
  setMenu(false)
}
let waiting=false
function access(m){
  waiting=!!m.waiting
  dialog(m.waiting?'Waiting for your PC':'No access','access')
  $('prompt').textContent=m.waiting?'Allow this device in the Web Surfer window on your PC.':m.revoked?'Access for this device was turned off on your PC.':'Your PC didn’t allow this device. Restart Web Surfer on the PC to ask again.'
  $('dismiss').textContent=m.waiting?'Cancel':'Close'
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
  $('name').value=item?.name||(type==='bookmarks'?active.title.slice(0,80)||hostname(active.url):'')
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
  if(mode==='files')return $('pick').click()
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
  const url=address($('url').value,false),name=$('name').value.trim()
  if(!url||!name){$('feedback').textContent='Enter a name and a valid web address.';return}
  const data=mode==='links'?links:bookmarks
  data[index]={name,url,...(hostname(url)===hostname(active.url)&&active.icon&&active.icon.length<20000?{icon:active.icon}:hostname(url)===hostname(data[index]?.url)&&data[index].icon?{icon:data[index].icon}:{})}
  write(mode,data);shortcuts();updateStar();shelf.render();popup.close()
}
$('remove').onclick=()=>{
  const data=mode==='links'?links:bookmarks
  data.splice(index,1);write(mode,data);shortcuts();updateStar();shelf.render();popup.close()
}
$('dismiss').onclick=$('cancel').onclick=()=>{if(mode==='access'){waiting=false;disconnect()}popup.close()}
popup.oncancel=()=>{if(mode==='access'){waiting=false;disconnect()}}
popup.onclick=e=>{if(e.target===popup&&(e.clientX<popup.offsetLeft||e.clientX>popup.offsetLeft+popup.offsetWidth||e.clientY<popup.offsetTop||e.clientY>popup.offsetTop+popup.offsetHeight))$('cancel').click()}
$('bookmark').onclick=()=>{
  if(!active.url)return shelf.show('bookmarks')
  const i=bookmarks.findIndex(item=>item.url===active.url)
  edit('bookmarks',i<0?bookmarks.length:i)
}
$('more').onclick=()=>setMenu(menu.hidden)
document.addEventListener('pointerdown',e=>{if(!menu.contains(e.target)&&!$('more').contains(e.target))setMenu(false)})
menu.onclick=e=>{if(e.target.closest('button')&&!e.target.closest('.zoom'))setMenu(false)}
$('edit').onclick=()=>list('links')
$('saved').onclick=()=>shelf.show('bookmarks')
$('historyOpen').onclick=()=>shelf.show('history')
$('downloadsOpen').onclick=()=>shelf.show('downloads')
for(const type of ['pdf','shot'])$(type).onclick=()=>{send({type});notify(type==='pdf'?'Making a PDF…':'Taking a screenshot…')}
function toggleReplay(){
  if(!active?.url||!ready||!$('direct').hidden)return
  if(player.replaying){
    player.stopReplay(true)
    notify('Returned to live stream.')
    return
  }
  player.unlock()
  if(player.replay(5))notify('Replaying last 5s of downloaded frames…',{label:'Live',run:()=>player.stopReplay(true)})
  else notify('Play a moment of video first to fill the replay buffer.')
}
player.onreplay=on=>{if(!menu.hidden)$('replay').querySelector('span').textContent=on?'Return to live':'Replay last 5s'}
$('replay').onclick=()=>toggleReplay()
$('sound').onclick=()=>{
  player.mute(!player.muted)
  icon('sound',player.muted?'silent':'volume')
  $('sound').querySelector('span').textContent=player.muted?'Unmute audio':'Mute audio'
  if(active.url)screen.focus()
}
$('typeHere').onclick=$('orbKeys').onclick=$('kb').onclick=()=>{if(active.url)keyboard();else $('query').focus()}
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

// Files for the page. A job lasts from its request until they're sent or cancelled.
let job
function choose(m){
  cancelJob()
  const pick=$('pick'),many=m.multiple||m.folder
  job={tab:m.tab,request:m.request,folder:m.folder,abort:new AbortController()}
  pick.value='';pick.multiple=m.multiple;pick.accept=m.accept;pick.webkitdirectory=m.folder
  dialog(m.folder?'Upload a folder':many?'Upload files':'Upload a file','files')
  $('prompt').textContent='The page is asking for '+(m.folder?'a folder':many?'files':'a file')+' from this device.'
  $('save').textContent=m.folder?'Choose folder':many?'Choose files':'Choose file'
  $('save').focus()
  // Skips a step where the click that led here still counts as permission.
  if(navigator.userActivation?.isActive)pick.click()
}
function cancelJob(){
  if(popup.open&&mode==='files')popup.close()
  if(!job)return
  const {tab,request,abort}=job
  job=null
  abort.abort()
  if(request)send({type:'files',tab,request})
}
async function sendFiles(files,finish){
  const current=job
  $('save').hidden=true;$('sent').hidden=false;$('sent').value=0
  $('prompt').textContent='Sending '+(files.length===1?files[0].name:files.length+' files')+' to the page…'
  try{
    const batch=await transfer.upload(files,{folder:current.folder,signal:current.abort.signal,onprogress:v=>{if(job===current)$('sent').value=v}})
    if(job!==current)return
    job=null
    finish(batch)
  }catch(e){
    if(job!==current)return
    cancelJob()
    notify(e.message)
  }
  if(popup.open&&mode==='files')popup.close()
  if(!screen.hidden)screen.focus()
}
$('pick').onchange=()=>{
  const {tab,request,folder}=job||{}
  const files=[...$('pick').files].map(f=>({name:folder&&f.webkitRelativePath||f.name,data:f}))
  if(request&&files.length)sendFiles(files,batch=>send({type:'files',tab,request,batch}))
}
$('pick').oncancel=()=>{if(mode==='files')popup.close()}
popup.addEventListener('close',()=>{if(mode==='files')cancelJob()})
// A file dropped anywhere else would replace Web Surfer with that file.
for(const type of ['dragover','drop'])window.addEventListener(type,e=>{
  if(!e.dataTransfer?.types.includes('Files'))return
  e.preventDefault()
  const ok=e.target===screen&&ready&&!popup.open
  e.dataTransfer.dropEffect=ok?'copy':'none'
  if(type==='dragover'||!ok)return
  const files=dropped(e.dataTransfer),{x,y}=input.point(e),tab=active.id
  if(!files)return notify('Folders can’t be dropped here. Use the page’s upload button.')
  if(!files.length)return
  job={abort:new AbortController()}
  dialog(files.length===1?'Upload a file':'Upload files','files')
  sendFiles(files,batch=>send({type:'drop',tab,batch,x,y}))
})
let linkAt='',chosen=''
function showContext(m){
  const box=$('context')
  box.hidden=!m
  if(!m)return
  linkAt=m.link||'';chosen=m.text||''
  $('openLink').hidden=$('copyLink').hidden=!linkAt
  $('lookUp').hidden=!chosen;$('lookUp').textContent='Search for “'+(chosen.length>18?chosen.slice(0,17)+'…':chosen)+'”'
  $('saveImage').hidden=!m.image
  $('copy').hidden=!m.selection
  $('cut').hidden=!m.selection||!m.editable
  $('copyImage').hidden=!m.image
  const {x,y}=input.at
  box.style.left=Math.max(4,Math.min(x,innerWidth-box.offsetWidth-4))+'px'
  box.style.top=Math.max(4,Math.min(y,innerHeight-box.offsetHeight-4))+'px'
}
// Keep the focus, and a phone's keyboard, where they were.
$('context').onmousedown=e=>e.preventDefault()
$('context').onclick=e=>{if(e.target.closest('button'))showContext()}
for(const type of ['copy','cut','copyImage','saveImage'])$(type).onclick=()=>send({type})
$('openLink').onclick=()=>newTab(linkAt,false)
$('copyLink').onclick=()=>navigator.clipboard.writeText(linkAt).then(()=>notify('Link copied'),()=>notify('Your browser blocked clipboard access.'))
$('lookUp').onclick=()=>newTab(address(chosen.includes('.')&&!chosen.includes(' ')?chosen+' ':chosen,true,engine)||'')
$('paste').onclick=()=>input.paste()
document.addEventListener('pointerdown',e=>{if(!$('context').contains(e.target))showContext()},true)
screen.addEventListener('wheel',()=>showContext(),{passive:true})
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
  typing(false)
  $('toast').hidden=true
  toolbar()
}
function wide(value){
  document.body.classList.toggle('wide',value)
  $('leave').hidden=!value
  if(active.url&&$('direct').hidden)screen.focus()
}
$('full').onclick=$('fullscreen').onclick=async()=>{
  if(phone.matches)shrink(true)
  else wide(true)
  try{await document.documentElement.requestFullscreen?.()}catch{}
}
$('leave').onclick=()=>{
  wide(false)
  if(document.fullscreenElement)document.exitFullscreen().catch(()=>{})
}
document.addEventListener('fullscreenchange',()=>wide(!!document.fullscreenElement&&!phone.matches))
// On a phone the bar can drop down into a small circle that goes anywhere.
function shrink(value){
  document.body.classList.toggle('small',value)
  write('small',value)
  orb.place()
  if(value){bar.blur();setMenu(false);showTabs(false);showSite(false)}
}
// A phone only opens its keyboard during the tap itself, which is over before the page can
// answer. So go by where it last said its text fields are, and put the keyboard away again
// if the tap turns out to have done something else.
let fields=[],guess
function keyboard(){
  if(document.activeElement!==$('keys'))$('keys').focus({preventScroll:true})
}
function tapped({x,y}){
  if(!coarse.matches||!active?.url||!ready)return
  if(!fields.some(([l,t,w,h])=>x>=l&&x<=l+w&&y>=t&&y<=t+h))return
  if(document.activeElement===$('keys'))return
  keyboard()
  clearTimeout(guess)
  guess=setTimeout(()=>{if(document.activeElement===$('keys'))screen.focus()},2500)
}
function typing(on){$('typeHere').hidden=$('orbKeys').hidden=!on}
$('shrink').onclick=()=>shrink(true)
phone.addEventListener('change',()=>orb.place())
shrink(read('small',false)===true)
window.addEventListener('keydown',e=>{
  if(popup.open||$('settings').open)return
  showContext();$('tabMenu').hidden=true
  if(!e.defaultPrevented&&e.target!==screen&&e.target!==$('keys')&&hotkey(e)){e.preventDefault();return}
  if(e.key==='Escape'){
    showTabs(false)
    if(!menu.hidden||!$('siteInfo').hidden){setMenu(false);showSite(false);return}
    if(shelf.hide())return
    if(!$('direct').hidden&&!document.body.classList.contains('wide'))closeVideo()
    if(document.body.classList.contains('wide'))$('leave').click()
  }
  if(e.key==='/'&&document.activeElement===document.body&&!active.url){e.preventDefault();$('query').focus()}
})

// Zoom, remembered for each site.
const steps=[25,33,50,67,75,80,90,100,110,125,150,175,200,250,300,400,500]
function setZoom(percent){
  if(!active.url)return
  active.zoom=Math.max(25,Math.min(500,percent))/100
  const host=hostname(active.url)
  if(active.zoom===1)delete zooms[host]
  else zooms[host]=active.zoom
  write('zooms',zooms)
  send({type:'zoom',value:active.zoom});toolbar()
}
function stepZoom(by){
  const now=Math.round((active.zoom||1)*100)
  setZoom((by>0?steps.find(s=>s>now):steps.findLast(s=>s<now))??now)
}
$('zoomIn').onclick=()=>stepZoom(1);$('zoomOut').onclick=()=>stepZoom(-1)
$('zoomReset').onclick=$('zoomed').onclick=()=>setZoom(100)

// Find in page.
function openFind(){
  if(!active.url||!ready||!$('direct').hidden)return
  $('find').hidden=false
  $('findText').focus();$('findText').select()
  if($('findText').value)search(0)
}
function closeFind(focus){
  if($('find').hidden)return
  $('find').hidden=true;$('findCount').textContent=''
  if(ready)send({type:'find',query:'',step:0})
  if(focus&&!screen.hidden)screen.focus()
}
const search=step=>send({type:'find',query:$('findText').value,step})
let findTimer
$('findText').oninput=()=>{clearTimeout(findTimer);findTimer=setTimeout(()=>search(0),120)}
$('find').onsubmit=e=>{e.preventDefault();search(1)}
$('findPrev').onclick=()=>search(-1)
$('findClose').onclick=()=>closeFind(true)
$('findOpen').onclick=openFind
$('find').onkeydown=e=>{
  if(e.key==='Escape'){e.stopPropagation();closeFind(true)}
  else if(e.key==='Enter'&&e.shiftKey){e.preventDefault();search(-1)}
}

// Browser shortcuts, wherever the focus is. Returns true if the key was one.
const isMac=/Mac|iPhone|iPad/.test(navigator.platform)
function hotkey(e){
  const main=isMac?e.metaKey&&!e.ctrlKey:e.ctrlKey&&!e.metaKey,key=e.key.toLowerCase()
  if(e.getModifierState?.('AltGraph'))return false
  if(main&&!e.altKey&&!e.shiftKey){
    if(key==='f'){if(!active.url)return false;openFind();return true}
    if(key==='l'){bar.focus();return true}
    if(key==='r'){$('reload').click();return true}
    if(key==='j'){shelf.isOpen?shelf.hide():shelf.show('downloads');return true}
    if(key==='h'&&!isMac){shelf.isOpen?shelf.hide():shelf.show('history');return true}
  }
  if(main&&!e.altKey&&active.url){
    if(key==='='||key==='+'){stepZoom(1);return true}
    if(key==='-'){stepZoom(-1);return true}
    if(key==='0'){setZoom(100);return true}
  }
  if(key==='f3'||main&&key==='g'){
    if(!active.url)return false
    if($('find').hidden)openFind();else search(e.shiftKey?-1:1)
    return true
  }
  if(key==='f5'){$('reload').click();return true}
  if(e.altKey&&!e.ctrlKey&&!isMac&&(key==='arrowleft'||key==='arrowright')){$(key==='arrowleft'?'back':'forward').click();return true}
  return false
}

// About this site.
function showSite(open){
  const box=$('siteInfo')
  box.hidden=!open
  $('site').setAttribute('aria-expanded',String(open))
  if(!open)return
  const host=new URL(active.url).hostname,secure=active.url.startsWith('https:')
  $('siteName').textContent=host
  $('siteState').textContent=secure?'The connection from your PC to this site is encrypted.':'This connection isn’t encrypted. Don’t enter passwords or card numbers here.'
  $('siteBlock').disabled=!block
  $('siteBlock').setAttribute('aria-checked',String(block&&!allowed.has(host)))
  const r=$('site').getBoundingClientRect()
  box.style.left=r.left+'px';box.style.top=r.bottom+6+'px'
}
$('site').onclick=()=>{const open=$('siteInfo').hidden;setMenu(false);showSite(open)}
$('siteBlock').onclick=()=>{
  const host=new URL(active.url).hostname
  if(!allowed.delete(host))allowed.add(host)
  write('allow',[...allowed])
  send({type:'allow',hosts:[...allowed]});send({type:'reload'})
  showSite(false)
}
document.addEventListener('pointerdown',e=>{
  if(!e.target.closest('#siteInfo,#site'))showSite(false)
  if(!e.target.closest('#tabMenu'))$('tabMenu').hidden=true
},true)

// Settings.
for(const [key,[name]] of Object.entries(engines))$('engine').append(new Option(name,key))
$('engine').value=engine
$('engine').onchange=()=>{engine=$('engine').value;write('engine',engine)}
$('settingsOpen').onclick=()=>{switches();$('settings').showModal()}
$('settingsClose').onclick=()=>$('settings').close()
$('settings').onclick=e=>{if(e.target===$('settings')){const r=e.target.getBoundingClientRect();if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)e.target.close()}}
$('dark').onclick=()=>{theme.set(theme.get()==='dark'?'light':'dark');switches();if(ready)send({type:'theme',value:theme.get()})}
$('darken').onclick=()=>{darken=!darken;write('darken',darken);switches();if(ready)send({type:'darken',value:darken})}
$('remember').onclick=()=>{shelf.setKeep(!shelf.keep);switches()}
const ctrl=isMac?'⌘':'Ctrl+'
for(const [keys,what] of [['Alt+T','New tab'],['Alt+W','Close tab'],['Alt+Shift+T','Reopen closed tab'],['Alt+R','Replay last 5s'],['Alt+1 to 9','Go to a tab'],[ctrl+'L','Address bar'],[ctrl+'F','Find in page'],
  [ctrl+'+ / − / 0','Zoom in, out, reset'],[ctrl+'R','Reload'],...(isMac?[]:[['Alt+← / →','Back, forward'],['Ctrl+H','History']]),[ctrl+'J','Downloads']])$('keyList').append(node('dt','',keys),node('dd','',what))
$('export').onclick=()=>{
  const data={app:'Web Surfer',version:1,links,bookmarks,settings:{engine,darken,block,adaptive:hd,smooth,quality:$('quality').value,theme:theme.get(),allow:[...allowed],zooms}}
  const a=node('a')
  a.href=URL.createObjectURL(new Blob([JSON.stringify(data,null,2)],{type:'application/json'}))
  a.download='web-surfer-backup.json';a.click()
  setTimeout(()=>URL.revokeObjectURL(a.href),10000)
}
$('import').onclick=()=>{$('restore').value='';$('restore').click()}
$('restore').onchange=async()=>{
  try{
    const data=JSON.parse(await $('restore').files[0].text())
    if(data.app!=='Web Surfer')throw 0
    const good=list=>(Array.isArray(list)?list:[]).filter(i=>typeof i?.name==='string'&&i.name&&address(i.url,false)).map(i=>({name:i.name.slice(0,80),url:address(i.url,false),...(/^data:image\//.test(i.icon)?{icon:i.icon}:{})}))
    const known=new Set(bookmarks.map(b=>b.url)),added=good(data.bookmarks).filter(b=>!known.has(b.url)),home=good(data.links)
    bookmarks.push(...added);write('bookmarks',bookmarks)
    if(home.length){links.splice(0,links.length,...home.slice(0,11));write('links',links)}
    const o=data.settings||{}
    if(Object.hasOwn(engines,o.engine)){engine=$('engine').value=o.engine;write('engine',engine)}
    if(Array.isArray(o.allow)){for(const h of o.allow)if(typeof h==='string')allowed.add(h);write('allow',[...allowed]);send({type:'allow',hosts:[...allowed]})}
    if(o.zooms&&typeof o.zooms==='object'){for(const [h,z] of Object.entries(o.zooms))if(z>=.25&&z<=5)zooms[h]=z;write('zooms',zooms)}
    if(['best','auto','fast','clear','safe'].includes(quality(o.quality))&&quality(o.quality)!==$('quality').value){$('quality').value=quality(o.quality);$('quality').onchange()}
    for(const [id,now,want] of [['darken',darken,o.darken],['block',block,o.block],['hd',hd,o.adaptive],['smooth',smooth,o.smooth],['dark',theme.get()==='dark',o.theme&&o.theme==='dark']])if(typeof want==='boolean'&&now!==want)$(id).click()
    shortcuts();updateStar();shelf.render()
    $('settings').close();notify('Backup restored. '+added.length+(added.length===1?' bookmark':' bookmarks')+' added.')
  }catch{notify('That isn’t a Web Surfer backup.')}
}

const suggestions=suggest({
  search:value=>address(value,false)?'Open':'Search '+engines[engine][0],
  sources:()=>[
    {kind:'tab',weight:45,items:[...tabs.values()].filter(t=>t!==active&&t.url)},
    {kind:'bookmark',weight:40,items:bookmarks},
    {kind:'link',weight:35,items:links},
    {kind:'history',weight:15,items:shelf.history}
  ],
  open({kind,item,text,background}){
    if(kind==='tab')return activate(item)
    const url=item?item.url:address(text,true,engine)
    if(!url)return notify('Enter a search or a valid HTTP or HTTPS address.')
    if(background)newTab(url,false)
    else openURL(active,url)
  }
})
suggestions.watch(bar);suggestions.watch($('query'))

switches()
const relaunched=read('relaunch','',SESSION),before=read('tabs',[],SESSION)
shortcuts()
// Copying a browser tab copies its session key too. Only one window can hold it.
async function sole(){
  if(!resume||!window.BroadcastChannel)return
  const taken=await new Promise(done=>{
    const line=new BroadcastChannel('surfer.sessions')
    line.onmessage=e=>{if(e.data.held===resume)done(true)}
    line.postMessage({asking:resume})
    setTimeout(()=>{done(false);line.close()},120)
  })
  if(taken)forgetSession()
}
newTab()
await sole()
if(window.BroadcastChannel){
  const line=new BroadcastChannel('surfer.sessions')
  line.onmessage=e=>{if(resume&&e.data.asking===resume)line.postMessage({held:resume})}
}
if(relaunched){
  write('relaunch','',SESSION)
  relaunchNotice=relaunched
}
if(resume||relaunched){
  reviving=Array.isArray(before)?before:[]
  returning=!!resume
  if(resume&&!relaunched)setStage('Returning to your tabs…')
  connect()
}
