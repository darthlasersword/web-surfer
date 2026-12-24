// Questions from a page: alerts, confirmations, prompts, “leave this page?” and
// sign-in. Each belongs to its tab, so the other tabs stay usable meanwhile.
import {$} from './dom.mjs'

export function asks(send,screen){
  const box=$('ask'),form=$('askForm'),yes=$('askYes'),no=$('askNo'),text=$('askText'),user=$('askUser'),pass=$('askPass')
  let shown
  function finish(ok){
    const tab=shown
    if(!tab)return
    const m=tab.ask
    tab.ask=null
    hide();tab.row.classList.remove('asking')
    if(m.type==='signin'){
      if(ok)send({type:'signin',tab:tab.id,url:m.url,user:user.value,pass:pass.value})
      else box.dispatchEvent(new CustomEvent('declined',{detail:tab}))
    }else send({type:'answer',tab:tab.id,request:m.request,ok,value:text.value})
    pass.value=''
    if(!screen.hidden)screen.focus({preventScroll:true})
  }
  function hide(){shown=null;box.hidden=true}
  function show(tab){
    const m=tab.ask
    if(!m)return hide()
    if(shown===tab&&!box.hidden)return
    shown=tab
    const sign=m.type==='signin',leave=m.kind==='beforeunload'
    $('askTitle').textContent=sign?'Sign in to '+m.host:leave?'Leave this page?':(m.host||'This page')+' says'
    $('askBody').textContent=sign?(m.again?'That name or password didn’t work. ':'')+(m.secure?'':'This connection isn’t private. Others on the network could read what you enter.'):
      leave?'Changes you made may not be saved.':m.message
    $('askBody').hidden=!$('askBody').textContent
    text.hidden=m.kind!=='prompt';text.value=m.value||''
    user.hidden=pass.hidden=!sign
    no.hidden=m.kind==='alert'
    no.textContent=leave?'Stay':'Cancel';yes.textContent=sign?'Sign in':leave?'Leave':'OK'
    // A page can ask again and again. Offer a way out after a few.
    $('askClose').hidden=sign||tab.asked<3
    box.hidden=false
    const first=sign?user:m.kind==='prompt'?text:yes
    first.focus({preventScroll:true})
    if(first===text)text.select()
  }
  form.onsubmit=e=>{e.preventDefault();finish(true)}
  no.onclick=()=>finish(false)
  box.onkeydown=e=>{if(e.key==='Escape'){e.preventDefault();finish(shown?.ask.kind==='alert')}e.stopPropagation()}
  return {
    receive(tab,m,active){
      tab.ask=m;tab.asked=(tab.asked||0)+1
      tab.row.classList.toggle('asking',!active)
      if(active)show(tab)
    },
    show(tab){tab.row.classList.remove('asking');show(tab)},
    // The question itself is over, for example because the page went away.
    drop(tab){tab.ask=null;tab.row.classList.remove('asking');if(shown===tab)hide()},
    get visible(){return !box.hidden}
  }
}
