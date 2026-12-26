// The parts of following a finger that need no browser.
import test from 'node:test'
import {strict as assert} from 'node:assert'
import {Pace,Ease} from '../pace.mjs'
import {difference} from '../public/controls.mjs'

// A connection with a given delay and speed. Returns how late each picture was confirmed.
function stream(pace,{seconds=6,trip=40,mbps,size=rate=>rate/480}){
  const late=[],coming=[]
  let free=0,serial=0,held=0
  for(let now=0;now<seconds*1000;now++){
    while(coming[0]?.at<=now){
      const f=coming.shift()
      late.push({now,ms:now-f.sent-trip});pace.ack(f.serial,now)
      pace.adapt(now,pace.full(now))
    }
    if(now%16)continue
    const full=pace.full(now)
    pace.adapt(now,full)
    if(full){held++;continue}
    const bytes=size(pace.rate)
    free=Math.max(free,now)+bytes*8/(mbps*1000)
    pace.sent(++serial,bytes,now);coming.push({serial,sent:now,at:Math.ceil(free+trip)})
  }
  return {held,late:late.filter(l=>l.now>seconds*500).map(l=>l.ms).sort((a,b)=>a-b)}
}

test('A fast connection keeps full quality and holds nothing back',()=>{
  const pace=new Pace(),{held,late}=stream(pace,{mbps:100})
  assert.equal(held,0);assert.equal(pace.rate,9_500_000);assert.equal(pace.level,1080)
  assert(late.at(-1)<5)
})

test('A slow connection gets a lighter picture instead of a queue',()=>{
  for(const mbps of [6,3,1.5]){
    const pace=new Pace(),{late}=stream(pace,{mbps,seconds:10})
    assert(pace.rate<mbps*1.25e6,`${mbps} Mbps was given ${pace.rate}`)
    const usual=late[late.length>>1]
    assert(usual<60,`${mbps} Mbps runs ${usual} ms late`)
  }
})

test('A computer that cannot keep up gets fewer pixels, not a starved picture',()=>{
  const pace=new Pace(),coming=[]
  // The connection is quick, but each picture takes the viewer's processor a while.
  let serial=0,free=0
  for(let now=0;now<12000;now++){
    while(coming[0]?.at<=now){pace.ack(coming.shift().serial,now);pace.adapt(now,pace.full(now))}
    if(now%16)continue
    const full=pace.full(now)
    pace.adapt(now,full)
    if(full)continue
    // Mostly small changes, with a larger one now and then.
    const bytes=serial%6?6000:30000
    free=Math.max(free,now+20)+(pace.level===1080?24:9)
    pace.sent(++serial,bytes,now);coming.push({serial,at:Math.ceil(free+20)})
  }
  assert(pace.level<1080,'level '+pace.level);assert(pace.rate>=3_000_000,'kept '+pace.rate)
})

// Plays a video for some seconds. `skipped` gives the share of frames lost at a size.
function watch(ease,skipped,{start=0,seconds=12,full=1080,least=390}={}){
  const sizes=[]
  for(let s=0;s<seconds;s++){ease.film({frames:60,dropped:60*skipped(ease.level||full)},start+s*1000,full,least);sizes.push(ease.level||full)}
  return sizes
}

test('A video that skips frames is painted smaller, and the page is sharp again after it',()=>{
  const ease=new Ease(),slow=size=>({1080:.76,720:.53,540:.23})[size]
  const sizes=watch(ease,slow)
  assert.equal(sizes[0],1080,'one bad second is no reason');assert.equal(sizes[2],540);assert.equal(sizes.at(-1),540)
  assert.equal(ease.over(),true);assert.equal(ease.level,0)
  assert.equal(watch(ease,slow,{start:60_000})[0],540,'the next video starts at the size that worked')
})

test('Painting smaller is given up if it does not help',()=>{
  const ease=new Ease(),sizes=watch(ease,()=>.5,{seconds:60})
  assert(sizes.includes(720));assert.equal(sizes.at(-1),1080);assert(sizes.filter(s=>s<1080).length<5)
})

test('A video that plays well, or a page that would blur, keeps its size',()=>{
  assert(watch(new Ease(),()=>.1).every(s=>s===1080))
  assert(watch(new Ease(),()=>.9,{least:722}).every(s=>s===1080))
  assert(watch(new Ease(),()=>.9,{least:700}).every(s=>s>=720))
})

test('A lost answer does not hold the picture back forever',()=>{
  const pace=new Pace()
  for(let i=1;i<=5;i++){pace.sent(i,9000,i*16);pace.ack(i,i*16+40)}
  pace.sent(6,9000,100)
  assert.equal(pace.full(110),false);assert.equal(pace.full(400),true);assert.equal(pace.full(4200),false)
})

test('Phone typing sends only what changed',()=>{
  assert.deepEqual(difference('te','teh'),{remove:0,add:'h'})
  assert.deepEqual(difference('teh','the '),{remove:2,add:'he '})
  assert.deepEqual(difference('cat','ca'),{remove:1,add:''})
  assert.deepEqual(difference('ok 👍','ok 👎'),{remove:1,add:'👎'})
  assert.deepEqual(difference('same','same'),{remove:0,add:''})
})
