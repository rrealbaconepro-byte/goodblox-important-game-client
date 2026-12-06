/* GoodBlox mobile touch controls. Loaded after main.js so RBLXkeys exists. */
(function(){
  'use strict';
  const root=document.getElementById('mobileControls');
  const pad=document.getElementById('mobileJoystick');
  const stick=document.getElementById('mobileStick');
  const jump=document.getElementById('mobileJump');
  if(!root||!pad||!stick||!jump) return;

  const active=new Set();
  let joyPointer=null;
  let jumpPointer=null;
  let centerX=0, centerY=0;
  const maxRadius=42;
  const keys=()=>window.RBLXkeys;
  function setKey(key,on){
    const k=keys(); if(!k) return;
    if(on) k.add(key); else k.delete(key);
  }
  function clearMove(){
    for(const k of ['w','a','s','d']) setKey(k,false);
    active.clear();
    stick.style.transform='translate(0px,0px)';
  }
  function updateMove(e){
    const dx=e.clientX-centerX, dy=e.clientY-centerY;
    const len=Math.hypot(dx,dy), scale=len>maxRadius?maxRadius/len:1;
    const x=dx*scale, y=dy*scale;
    stick.style.transform=`translate(${x}px,${y}px)`;
    const next=new Set();
    if(y < -11) next.add('w');
    if(y > 11) next.add('s');
    if(x < -11) next.add('a');
    if(x > 11) next.add('d');
    for(const k of ['w','a','s','d']) setKey(k,next.has(k));
    active.clear(); next.forEach(k=>active.add(k));
    e.preventDefault();
  }
  pad.addEventListener('pointerdown',e=>{
    if(joyPointer!==null) return;
    joyPointer=e.pointerId;
    const r=pad.getBoundingClientRect();
    centerX=r.left+r.width/2; centerY=r.top+r.height/2;
    try{pad.setPointerCapture(e.pointerId);}catch(_){}
    updateMove(e);
  },{passive:false});
  pad.addEventListener('pointermove',e=>{
    if(e.pointerId===joyPointer) updateMove(e);
  },{passive:false});
  function endJoy(e){
    if(e.pointerId!==joyPointer) return;
    joyPointer=null; clearMove();
  }
  pad.addEventListener('pointerup',endJoy);
  pad.addEventListener('pointercancel',endJoy);
  pad.addEventListener('lostpointercapture',endJoy);

  jump.addEventListener('pointerdown',e=>{
    if(jumpPointer!==null) return;
    jumpPointer=e.pointerId;
    try{jump.setPointerCapture(e.pointerId);}catch(_){}
    setKey(' ',true); e.preventDefault();
  },{passive:false});
  function endJump(e){
    if(e.pointerId!==jumpPointer) return;
    jumpPointer=null; setKey(' ',false);
  }
  jump.addEventListener('pointerup',endJump);
  jump.addEventListener('pointercancel',endJump);
  jump.addEventListener('lostpointercapture',endJump);

  function updateVisibility(){
    const start=document.getElementById('login');
    const inGame=!!(start && getComputedStyle(start).display==='none');
    root.style.display=(inGame && matchMedia('(pointer:coarse)').matches)?'block':'none';
    if(!inGame){ clearMove(); setKey(' ',false); joyPointer=null; jumpPointer=null; }
  }
  const start=document.getElementById('login');
  if(start){ new MutationObserver(updateVisibility).observe(start,{attributes:true,attributeFilter:['style','class']}); }
  window.addEventListener('resize',updateVisibility);
  window.addEventListener('orientationchange',updateVisibility);
  window.addEventListener('blur',()=>{clearMove();setKey(' ',false);joyPointer=null;jumpPointer=null;});
  updateVisibility();
})();
