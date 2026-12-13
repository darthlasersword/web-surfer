// Runs before first paint so the saved theme never flashes the other one.
(function(){
  var KEY='surfer.theme',root=document.documentElement
  function saved(){try{return localStorage.getItem(KEY)}catch(e){}}
  function apply(mode){
    root.dataset.mode=mode
    var meta=document.querySelector('meta[name=theme-color]')
    if(meta)meta.content=getComputedStyle(root).getPropertyValue('--strip-bg').trim()||meta.content
  }
  function set(mode){try{localStorage.setItem(KEY,mode)}catch(e){};apply(mode)}
  window.surferTheme={get:function(){return root.dataset.mode},set:set}
  apply(saved()||(matchMedia('(prefers-color-scheme: light)').matches?'light':'dark'))
})()
