// Small helpers shared by every part of the viewer.
export const $=id=>document.getElementById(id)
export function node(tag,cls,text){
  const el=document.createElement(tag)
  if(cls)el.className=cls
  if(text)el.textContent=text
  return el
}
export function glyph(name){
  const ns='http://www.w3.org/2000/svg',svg=document.createElementNS(ns,'svg'),use=document.createElementNS(ns,'use')
  svg.setAttribute('aria-hidden','true');use.setAttribute('href','#'+name)
  svg.append(use)
  return svg
}
export const setGlyph=(el,name)=>el.querySelector('use').setAttribute('href','#'+name)
export function iconButton(name,label,run){
  const button=node('button','tool')
  button.type='button';button.title=label;button.setAttribute('aria-label',label)
  button.append(glyph(name));button.onclick=run
  return button
}
export const hostname=url=>{try{return new URL(url).hostname.replace(/^www\./,'')}catch{return ''}}
export function bytes(n){
  if(n<1000)return n+' B'
  const units=['KB','MB','GB']
  let i=-1
  do{n/=1000;i++}while(n>=999.5&&i<2)
  return n.toFixed(n<10?1:0)+' '+units[i]
}
// Everything the viewer remembers lives in this browser, under one prefix.
export function read(key,fallback,store='localStorage'){
  try{return JSON.parse(window[store].getItem('surfer.'+key))??fallback}catch{return fallback}
}
export function write(key,value,store='localStorage'){
  try{window[store].setItem('surfer.'+key,JSON.stringify(value));return true}catch{return false}
}
const marks={'google.com':'google','youtube.com':'youtube','wikipedia.org':'wikipedia','reddit.com':'reddit','github.com':'github'}
// A site's picture: a built-in mark, the site's own icon, or its first letter.
export function siteIcon(url,icon,name=''){
  const host=hostname(url),known=marks[host]||marks[host.split('.').slice(-2).join('.')]
  if(known||icon){
    const img=node('img')
    img.alt='';img.draggable=false;img.src=known?'/'+known+'.svg':icon
    if(!known)img.onerror=()=>img.replaceWith(glyph('globe'))
    return img
  }
  return name?node('span','letter',[...name][0].toUpperCase()):glyph('globe')
}
