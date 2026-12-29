const canvas=$('#world'),atlas=$('#atlas'),pen=canvas.getContext('2d'),base=document.createElement('canvas'),paint=base.getContext('2d');
const pts=[
 [-122.3,47.6,8],[-122.42,37.77,16,1],[-87.6,41.88,12],[-79.4,43.6,8],[-74,40.7,16],[-46.6,-23.55,8,1],[-77,-12,4],[-99.1,19.43,8],
 [-.13,51.51,8],[8.68,50.1,16,1],[18.06,59.3,8],[-3.7,40.4,8],[3.38,6.52,4],[18.42,-33.93,8],[36.82,-1.29,8],[55.27,25.2,16],[77.59,12.97,8],[103.82,1.35,16,1],[126.98,37.57,16,1],[139.7,35.7,8],[151.2,-33.9,8,1],[106.8,-6.2,4],[121.56,25,8],[115.86,-31.95,4],[-73.56,45.5,8],[10.7,59.9,4],[21,52.2,8],[29,41,8],[-70.7,-33.5,4],[-123.12,49.28,8],[100.5,13.75,4],[174.7,-36.8,8]
];
const routes=[[18,9,119],[18,16,66],[18,17,55],[18,20,74],[1,4,58],[4,8,112],[1,5,101],[5,9,89],[9,15,48],[9,13,55],[14,17,79],[17,20,39],[2,10,133],[0,2,37],[5,13,62],[1,7,23],[15,16,28],[19,20,46],[12,14,36]];
const jobs=[9,16,17,20],endAt=[12,8,15,11],easing=matchMedia('(prefers-reduced-motion: reduce)').matches;
let W,H,sy,sx,clock=4.5,paused=easing,focused=false,locked=-1,hovered=-1,lines=[],last=performance.now(),seen=true;
const point=(lon,lat)=>[(600+lon*3.14)*sx,(22+(84-lat)*2.79)*sy];
const cores=p=>D.cores({n:p[2]});
function label(i){return D.cities[i]}
function bubble(i){
 const el=$('#bubble');all('.pin.ischosen').forEach(p=>p.classList.remove('ischosen'));
 if(paused&&W)draw();
 if(i<0){el.hidden=true;return}
 const p=pts[i],x=p.x,y=p.y;el.hidden=false;p.btn.classList.add('ischosen');
 el.style.left=Math.min(W-116,Math.max(116,x))+'px';
 el.style.top=(y<87?y+20:y-20)+'px';el.classList.toggle('below',y<87);
 const idx=jobs.indexOf(i);
 el.innerHTML='<strong>'+label(i)+'</strong><span>Linux · '+cores(p)+'</span><span>'+(i===18?D.request:idx>=0?D.shard({n:idx+1}):D.community)+'</span>';
}
pts.forEach((p,i)=>{
 const pin=document.createElement('button');p.btn=pin;
 pin.className='pin'+(p[3]?' key':'')+(i>20||[3,8,0].includes(i)?' dim':'')+([1,9,18].includes(i)?' mobile':'');
 pin.onclick=()=>{locked=locked===i?-1:i;bubble(locked)};
 pin.onmouseenter=()=>{hovered=i;bubble(i)};
 pin.onmouseleave=()=>{hovered=-1;bubble(locked)};
 pin.onfocus=()=>{if(pin.matches(':focus-visible'))bubble(i)};pin.onblur=()=>bubble(locked);
 $('#pins').append(pin)
});
document.addEventListener('click',e=>{if(!e.target.closest('.pin')){locked=-1;bubble(-1)}});
document.addEventListener('keydown',e=>{if(e.key==='Escape'){locked=-1;bubble(-1);$('#nav').classList.remove('open');document.querySelector('.hamburger')?.setAttribute('aria-expanded','false')}});
function circle(ctx,x,y,r,fill){ctx.beginPath();ctx.arc(x,y,r,0,Math.PI*2);ctx.fillStyle=fill;ctx.fill()}
function drawBase(){
 const dpr=Math.min(atlas.clientWidth<680?2:2.5,Math.max(1.5,devicePixelRatio));
 const width=canvas.clientWidth,height=canvas.clientHeight;
 if(width===W&&height===H&&canvas.width===Math.round(width*dpr))return;
 W=width;H=height;sx=W/1200;sy=H/442;
 for(const c of [canvas,base]){c.width=Math.round(W*dpr);c.height=Math.round(H*dpr);c.getContext('2d').setTransform(dpr,0,0,dpr,0,0)}
 let seed=7;function random(){seed=seed*16807%2147483647;return seed/2147483647}
 for(let i=0;i<280;i++)circle(paint,random()*W,random()*H,random()*.8+.25,'rgba(77,145,229,'+(random()*.4)+')');
 for(let y=0;y<land.length;y++)for(let x=0;x<240;x++){
 if(land[y][x]==='0')continue;
 const [a,b]=point((x+.5)*1.5-180,84-(y+.5)*1.5);
 const k=Math.max(.13,Math.min(1,(b/H-.03)*5,(1.03-b/H)*4,(a/W)*7,(1-a/W)*7));
 const tone=(.42+random()*.39)*k;
 circle(paint,a,b,Math.max(.66,1.48*sx),'rgba(83,125,175,'+tone+')')
 }
 pts.forEach((p,i)=>{
 p.btn.hidden=[11,21,22,24,29].includes(i)||(W<985&&i===7)||(W<820&&[25,26,27].includes(i));
});
 for(const p of pts){[p.x,p.y]=point(p[0],p[1]);p.btn.style.left=p.x+'px';p.btn.style.top=p.y+'px'}
 lines=routes.map(([a,b,v],j)=>{
 let p=pts[a],q=pts[b],mx=(p.x+q.x)/2,my=(p.y+q.y)/2-v*sy;
 if(Math.abs(p.x-q.x)<105*sx){mx+=(j%2===0?-1:1)*v*sx;my+=v*.65*sy}
 const path=new Path2D();path.moveTo(p.x,p.y);path.quadraticCurveTo(mx,my,q.x,q.y);
 const pos=f=>[(1-f)*(1-f)*p.x+2*(1-f)*f*mx+f*f*q.x,(1-f)*(1-f)*p.y+2*(1-f)*f*my+f*f*q.y];
 return {path,pos,a,b}
 });
 bubble(locked);if(!paused)draw()
}
function draw(){
 if(!W)return;
 pen.clearRect(0,0,W,H);pen.drawImage(base,0,0,W,H);
 const current=hovered>=0?hovered:locked;
 lines.forEach(({path,pos,a,b},j)=>{
 if(pts[a].btn.hidden||pts[b].btn.hidden)return;
 const selected=current===a||current===b, muted=current>=0?!selected:focused&&j>=4;
 pen.globalAlpha=muted?.15:1;
 const active=j<4,finished=active&&clock>=endAt[j];
 const color=finished?'#49dbb2':selected?'#b1eeff':active?'#4cabff':'#358eff';
 pen.strokeStyle=color;pen.lineWidth=(selected?2:active?1.35:1.08)*Math.max(.69,sx);pen.globalAlpha*=selected?1:active?.96:.75;
 pen.shadowColor=color;pen.shadowBlur=W<680?0:5;pen.stroke(path);pen.shadowBlur=0;
 if(!muted&&!finished){
 const f=(clock/(2.8+(j%5)*.51)+j*.273)%1;
 for(let k=14;k>0;k-=W<680?2:1){
 const [x,y]=pos(Math.max(0,f-k*.0045));circle(pen,x,y,Math.max(.66,1.32*sx),'rgba(159,228,255,'+((15-k)/16)+')')
 }
 const [x,y]=pos(f);pen.shadowColor='#64baff';pen.shadowBlur=W<680?0:8;circle(pen,x,y,Math.max(1,2.2*sx),'#ebfbff');pen.shadowBlur=0;
 }
 pen.globalAlpha=1;
 });
 for(const [i,p] of pts.entries()){
 if(!p[3])continue;
 let f=(clock*.46+i*.34)%1;
 pen.globalAlpha=.55*(1-f);pen.strokeStyle='#54bbff';pen.lineWidth=1;pen.beginPath();pen.arc(p.x,p.y,(11+f*16)*sx,0,Math.PI*2);pen.stroke();pen.globalAlpha=1;
 }
}
function refresh(){
 const n=endAt.filter(x=>clock>=x).length;
 const state=clock<1?D.dispatching:n===4?D.allPassed:D.runningOf({n:4-n});
 if($('#state').textContent!==state)$('#state').textContent=state;
 jobs.forEach((i,j)=>{
 const d=clock>=endAt[j],el=$('#segments').children[j];
 const pct=Math.max(0,Math.min(100,100*(clock-.8)/(endAt[j]-.8)));
 el.style.setProperty('--amount',pct+'%');el.classList.toggle('done',d);pts[i].btn.classList.toggle('done',d);
 let info=$('#jobList').children[j].querySelector('small');
 let msg=i18n.text.run.status[d?'passed':clock<1?'queued':'running'];
 if(info.textContent!==msg)info.textContent=msg;
 });
}
function translate(){
 pts.forEach((p,i)=>{p.btn.setAttribute('aria-label',label(i)+' · '+cores(p));if(p[3])p.btn.innerHTML='<span class="city">'+label(i)+'</span>'});
 $('#jobList').innerHTML=jobs.map((i,j)=>'<div class="detail"><b>'+label(i)+'</b><small></small><span>'+D.tests({n:j+1})+' · '+cores(pts[i])+'</span></div>').join('');
 $('#watch span').textContent=focused?D.close:D.open;
 $('#watch').setAttribute('aria-expanded',String(focused));
 $('#pause').setAttribute('aria-label',paused?D.play:D.pause);
 $('#pause').innerHTML='<svg viewBox="0 0 18 18" fill="currentColor" aria-hidden="true"><path d="'+(paused?'M4 2L16 9L4 16Z':'M4 3H7V15H4ZM11 3H14V15H11Z')+'"/></svg>';
 refresh()
}
$('#segments').innerHTML='<b></b>'.repeat(4);
let rafId=0,ready=false;
function stop(){if(rafId){cancelAnimationFrame(rafId);rafId=0}}
function schedule(){if(!ready||!seen||paused||document.hidden||rafId)return;last=performance.now();rafId=requestAnimationFrame(frame)}
$('#watch').onclick=()=>{
 focused=!focused;$('#jobList').hidden=!focused;
 if(focused){clock=0;paused=false;$('#network').scrollIntoView({block:'start'})}
 translate();draw();schedule()
};
$('#pause').onclick=()=>{paused=!paused;translate();if(paused)stop();else schedule()};
translate();new ResizeObserver(drawBase).observe(atlas);
new IntersectionObserver(entries=>{seen=entries[0].isIntersecting;if(seen)schedule();else stop()}).observe(atlas);
document.addEventListener('visibilitychange',()=>{if(document.hidden)stop();else schedule()});
function frame(now){
 rafId=0;
 if(!seen||paused||document.hidden)return;
 if(now-last>(W<680?62:32)){
 clock=(clock+Math.min(.12,(now-last)/1000))%19;draw();refresh();
 last=now
 }
 rafId=requestAnimationFrame(frame)
}
// Draw the first map via ResizeObserver; keep animation off the initial font/layout path.
document.fonts.ready.then(()=>{ready=true;drawBase();schedule()})
