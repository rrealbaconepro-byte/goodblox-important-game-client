(()=>{'use strict';
const $=id=>document.getElementById(id);
const canvas=$('scene'), viewport=$('viewport');
if(!window.THREE||!window.RBLXg3d||!window.RBLXxml||!window.RBLXworld){$('status').textContent='Studio engine failed to load. Check /web/js engine files.';return;}
let renderer,scene,camera,parsed,world,selected=null,tool='select',preview=false,drag=null,orbit={yaw:.75,pitch:.48,distance:58},target=new THREE.Vector3(0,0,0),gizmo=null;
let testCharacter=null,testController=null,testKeys=Object.create(null),testJump=false,testAccumulator=0,testLast=0,editorCamera=null,joystick={x:0,y:0,active:false,pointerId:null},touchPinch=null,interactable=null;
const raycaster=new THREE.Raycaster(),pointer=new THREE.Vector2(),undoStack=[];
for(let n=1;n<=16;n++)$('maxPlayers').add(new Option(String(n),String(n)));$('maxPlayers').value='16';
const axes={x:new THREE.Vector3(1,0,0),y:new THREE.Vector3(0,1,0),z:new THREE.Vector3(0,0,1)};
function setStatus(s){$('status').textContent=s;$('tabStatus').textContent=s;$('bottomMessage').textContent=s;}
function blankXml(){return `<?xml version="1.0" encoding="utf-8"?>\n<roblox version="4"><Item class="Workspace" referent="RBX0"><Properties><string name="Name">Workspace</string></Properties><Item class="Part" referent="BASEPLATE"><Properties><string name="Name">Baseplate</string><Vector3 name="size"><X>512</X><Y>1</Y><Z>512</Z></Vector3><CoordinateFrame name="CFrame"><X>0</X><Y>-0.5</Y><Z>0</Z><R00>1</R00><R01>0</R01><R02>0</R02><R10>0</R10><R11>1</R11><R12>0</R12><R20>0</R20><R21>0</R21><R22>1</R22></CoordinateFrame><Color3 name="Color">4281558732</Color3><bool name="Anchored">true</bool><bool name="CanCollide">true</bool><token name="TopSurface">3</token><token name="BottomSurface">0</token><token name="LeftSurface">0</token><token name="RightSurface">0</token><token name="FrontSurface">0</token><token name="BackSurface">0</token></Properties></Item></Item></roblox>`;}
function initRenderer(){renderer=new RBLXg3d.Renderer({canvas,antialias:true,preserveDrawingBuffer:true,powerPreference:'high-performance'});renderer.setPixelRatio(Math.min(devicePixelRatio||1,2));scene=new THREE.Scene();camera=new THREE.PerspectiveCamera(70,1,.1,6000);}
function cameraUpdate(){const cp=Math.cos(orbit.pitch);camera.position.set(target.x+orbit.distance*Math.sin(orbit.yaw)*cp,target.y+orbit.distance*Math.sin(orbit.pitch),target.z+orbit.distance*Math.cos(orbit.yaw)*cp);camera.lookAt(target);camera.updateProjectionMatrix();}
function resize(){if(!renderer)return;const r=viewport.getBoundingClientRect();renderer.setSize(Math.max(1,r.width),Math.max(1,r.height),false);camera.aspect=Math.max(1,r.width)/Math.max(1,r.height);camera.updateProjectionMatrix();}
function workspaceInst(){return parsed.instances.find(i=>i.cls==='Workspace')||null;}
function instanceName(i){return i?.props?.Name||i?.cls||'Object';}
function buildWorld(xmlText,keepRef){try{parsed=RBLXxml.parseRbx(xmlText);scene=new THREE.Scene();world=new RBLXworld.WorldBuilder(scene);world.build(parsed);selected=keepRef?parsed.instances.find(i=>i.ref===keepRef)||null:null;cameraUpdate();makeGizmo();renderExplorer();renderProperties();updateCounts();setStatus('Place loaded · '+world.partLook.size+' parts');}catch(e){console.error(e);setStatus('Could not load place: '+e.message);alert('Could not load this place: '+e.message);}}
function currentXml(){return new XMLSerializer().serializeToString(parsed.doc);}
function findItemElement(ref){return [...parsed.doc.querySelectorAll('Item')].find(el=>el.getAttribute('referent')===ref)||null;}
function propElement(item,name,tag){let p=item.querySelector(':scope > Properties');if(!p){p=parsed.doc.createElement('Properties');item.appendChild(p);}let el=[...p.children].find(e=>e.getAttribute('name')===name);if(!el){el=parsed.doc.createElement(tag);el.setAttribute('name',name);p.appendChild(el);}else if(el.tagName!==tag){const n=parsed.doc.createElement(tag);n.setAttribute('name',name);el.replaceWith(n);el=n;}return el;}
function setVec(el,v){for(const k of ['X','Y','Z']){let n=el.querySelector(k);if(!n){n=parsed.doc.createElement(k);el.appendChild(n);}n.textContent=String(Number(v[k.toLowerCase()]));}}
function saveTransformToXml(){if(!selected||!selected.ref)return;const item=findItemElement(selected.ref),look=world.partLook.get(selected);if(!item||!look)return;const obj=look.obj;obj.updateMatrix();const rotM=new THREE.Matrix4().makeRotationFromQuaternion(obj.quaternion);const e=rotM.elements;const cf=propElement(item,'CFrame','CoordinateFrame');const vals={X:obj.position.x,Y:obj.position.y,Z:obj.position.z,R00:e[0],R01:e[4],R02:e[8],R10:e[1],R11:e[5],R12:e[9],R20:e[2],R21:e[6],R22:e[10]};for(const [k,v] of Object.entries(vals)){let n=cf.querySelector(k);if(!n){n=parsed.doc.createElement(k);cf.appendChild(n);}n.textContent=String(v);}const base=look.size||selected.props.size||{x:4,y:1,z:2};const size={x:base.x*obj.scale.x,y:base.y*obj.scale.y,z:base.z*obj.scale.z};setVec(propElement(item,'size','Vector3'),size);selected.props.CFrame={pos:{x:obj.position.x,y:obj.position.y,z:obj.position.z},rot:[e[0],e[4],e[8],e[1],e[5],e[9],e[2],e[6],e[10]]};selected.props.size=size;}
function updateCounts(){const n=world?.partLook?.size||0;$('objectCount').textContent=n+' parts';}
function createGizmo(){if(gizmo)scene.remove(gizmo);gizmo=new THREE.Group();gizmo.name='StudioTransformGizmo';if(!selected||!world)return;const look=world.partLook.get(selected);if(!look)return;const origin=look.obj.position.clone();gizmo.position.copy(origin);const colors={x:0xe33b35,y:0x35a853,z:0x3478dc};for(const axis of ['x','y','z']){const dir=axes[axis],mat=new THREE.MeshBasicMaterial({color:colors[axis]});if(tool==='rotate'){const ring=new THREE.Mesh(new THREE.TorusGeometry(2.1,.055,8,64),mat);ring.userData={handle:true,axis,mode:'rotate'};if(axis==='x')ring.rotation.y=Math.PI/2;if(axis==='y')ring.rotation.x=Math.PI/2;gizmo.add(ring);}else{const shaft=new THREE.Mesh(new THREE.CylinderGeometry(.045,.045,3.2,8),mat);shaft.position.copy(dir.clone().multiplyScalar(1.8));shaft.quaternion.setFromUnitVectors(new THREE.Vector3(0,1,0),dir);shaft.userData={handle:true,axis,mode:tool};gizmo.add(shaft);const tip=tool==='scale'?new THREE.Mesh(new THREE.BoxGeometry(.28,.28,.28),mat):new THREE.Mesh(new THREE.ConeGeometry(.16,.42,10),mat);tip.position.copy(dir.clone().multiplyScalar(3.65));if(tool!=='scale')tip.quaternion.setFromUnitVectors(new THREE.Vector3(0,1,0),dir);tip.userData={handle:true,axis,mode:tool};gizmo.add(tip);}}scene.add(gizmo);}
function makeGizmo(){createGizmo();}
function select(inst){selected=inst||null;const look=selected&&world.partLook.get(selected);if(look){target.copy(look.obj.position);}$('selectionLabel')&&($('selectionLabel').textContent=selected?instanceName(selected):'No selection');makeGizmo();renderExplorer();renderProperties();}
function descendants(inst,out=[]){for(const c of inst.children||[]){out.push(c);descendants(c,out);}return out;}
function renderExplorer(){const root=$('explorer');root.replaceChildren();const ws=workspaceInst();if(!ws)return;const add=(inst,depth)=>{const b=document.createElement('button');b.className='treeItem'+(inst===selected?' selected':'');b.style.paddingLeft=(5+depth*13)+'px';const icon=document.createElement('span');icon.className='treeIcon';icon.textContent=inst.cls==='Workspace'?'▣':inst.cls==='Model'?'▱':inst.cls==='Script'?'▤':'▧';b.append(icon,document.createTextNode(instanceName(inst)));b.onclick=()=>select(inst);root.append(b);for(const c of inst.children||[])add(c,depth+1);};add(ws,0);updateCounts();}
function row(label,control){const d=document.createElement('div');d.className='propRow';const l=document.createElement('label');l.textContent=label;d.append(l,control);return d;}
function addPropGroup(root,name){const d=document.createElement('div');d.className='propGroup';d.textContent=name;root.append(d);}
function makeVecInput(v,onchange){const wrap=document.createElement('div');wrap.className='vecInputs';for(const k of ['x','y','z']){const inp=document.createElement('input');inp.type='number';inp.step='.1';inp.value=Number(v[k]||0).toFixed(2);inp.title=k.toUpperCase();inp.onchange=()=>onchange(k,Number(inp.value)||0);wrap.append(inp);}return wrap;}
function renderProperties(){const root=$('properties');root.replaceChildren();if(!selected){root.innerHTML='<p class="muted">Select a part in the 3D view or Explorer.</p>';return;}const look=world.partLook.get(selected);const name=document.createElement('input');name.value=instanceName(selected);name.onchange=()=>{selected.props.Name=name.value;const item=findItemElement(selected.ref),el=item?.querySelector(':scope > Properties > string[name="Name"]');if(el)el.textContent=name.value;renderExplorer();};root.append(row('Name',name));if(!look){root.innerHTML+='<p class="muted">This object has no editable 3D geometry.</p>';return;}const obj=look.obj;addPropGroup(root,'Transform');root.append(row('Position',makeVecInput(obj.position,(k,v)=>{obj.position[k]=v;saveTransformToXml();makeGizmo();})));root.append(row('Size',makeVecInput({x:look.size.x*obj.scale.x,y:look.size.y*obj.scale.y,z:look.size.z*obj.scale.z},(k,v)=>{obj.scale[k]=Math.max(.05,v/Math.max(.001,look.size[k]));saveTransformToXml();makeGizmo();})));const color=document.createElement('input');color.type='color';const mat=Array.isArray(obj.material)?obj.material[0]:obj.material;color.value='#'+(mat?.color?.getHexString()||'888888');color.oninput=()=>{for(const m of (Array.isArray(obj.material)?obj.material:[obj.material]))if(m?.color)m.color.set(color.value);};color.onchange=()=>syncColor(color.value);root.append(row('Color',color));const anchored=document.createElement('input');anchored.type='checkbox';anchored.checked=selected.props.Anchored!==false;anchored.onchange=()=>{selected.props.Anchored=anchored.checked;const item=findItemElement(selected.ref),el=item?.querySelector('bool[name="Anchored"]');if(el)el.textContent=String(anchored.checked);};root.append(row('Anchored',anchored));}
function syncColor(hex){if(!selected)return;const item=findItemElement(selected.ref);if(!item)return;const rgb=parseInt(hex.slice(1),16),v=(0xff000000|rgb)>>>0;const p=propElement(item,'Color','Color3');p.textContent=String(v);const brick=item.querySelector(':scope > Properties > int[name="BrickColor"]');if(brick)brick.remove();selected.props.Color={r:((rgb>>16)&255)/255,g:((rgb>>8)&255)/255,b:(rgb&255)/255,a:1};}
function rayFromEvent(e){const r=canvas.getBoundingClientRect();pointer.set(((e.clientX-r.left)/r.width)*2-1,-((e.clientY-r.top)/r.height)*2+1);raycaster.setFromCamera(pointer,camera);}
function screenAxis(axis,origin){const a=origin.clone().project(camera),b=origin.clone().add(axes[axis].clone().multiplyScalar(4)).project(camera),r=canvas.getBoundingClientRect();return {x:(b.x-a.x)*r.width/2,y:-(b.y-a.y)*r.height/2,len:Math.max(1,Math.hypot((b.x-a.x)*r.width/2,(b.y-a.y)*r.height/2))};}
function mobileMode(){return window.matchMedia('(pointer:coarse)').matches||window.innerWidth<760;}
function startTestPlay(){
  if(preview)return;
  if(!window.RBLXcharacter?.Character||!window.RBLXphysics?.Humanoid){setStatus('Play test unavailable: character/physics engine modules are missing.');return;}
  editorCamera={target:target.clone(),orbit:{...orbit}};
  preview=true;testKeys=Object.create(null);testJump=false;testAccumulator=0;testLast=performance.now();
  const pads=(world.spawnPoints||[]).filter(x=>!x.destroyed);
  testCharacter=new window.RBLXcharacter.Character(scene,world,'TestPlayer');world.character=testCharacter;
  testCharacter.load().then(()=>{
    const spawn=pads.length?pads[Math.floor(Math.random()*pads.length)]:null;
    if(spawn){const p=spawn.cf.pos;testCharacter.group.position.set(p.x,p.y+7,p.z);}
    else {const g=world.tallestGroundAt?.(0,0,8);testCharacter.group.position.set(0,(g?.y??0)+3.05,0);}
    testCharacter.velocity.set(0,0,0);
    testController=new window.RBLXphysics.Humanoid(testCharacter,world);
    testController.onGround=false;
    target.copy(testCharacter.group.position).add(new THREE.Vector3(0,2.1,0));
    orbit.distance=Math.min(24,Math.max(12,editorCamera.orbit.distance*.42));orbit.pitch=.18;
    world.setCamera(camera);cameraUpdate();
    $('mobileControls').hidden=!mobileMode();$('playReticle').hidden=false;$('testOverlay').hidden=false;
    $('testBtn').textContent='■';$('testHint').textContent=mobileMode()?'Use the joystick to move · Jump · Interact':'WASD / arrows to move · Space to jump · E to interact';
    setStatus('Test Play · Character ready');
  }).catch(err=>{console.error('[Studio test character]',err);stopTestPlay();setStatus('Could not load test character: '+err.message);});
}
function stopTestPlay(){
  if(!preview)return;
  preview=false;testKeys=Object.create(null);testJump=false;joystick.x=0;joystick.y=0;joystick.active=false;
  $('moveNub').style.transform='translate(0,0)';$('mobileControls').hidden=true;$('playReticle').hidden=true;$('testOverlay').hidden=true;$('testBtn').textContent='▶';
  if(testCharacter){scene.remove(testCharacter.group);if(world?.character===testCharacter)world.character=null;testCharacter=null;}testController=null;interactable=null;
  if(editorCamera){target.copy(editorCamera.target);orbit={...editorCamera.orbit};editorCamera=null;}
  cameraUpdate();setStatus('Returned to Studio edit mode');
}
function getMoveInput(){
  let x=joystick.active?joystick.x:0,z=joystick.active?joystick.y:0;
  if(testKeys.KeyA||testKeys.ArrowLeft)x-=1;if(testKeys.KeyD||testKeys.ArrowRight)x+=1;
  if(testKeys.KeyW||testKeys.ArrowUp)z-=1;if(testKeys.KeyS||testKeys.ArrowDown)z+=1;
  const f=new THREE.Vector3(-Math.sin(orbit.yaw),0,-Math.cos(orbit.yaw));
  const r=new THREE.Vector3(Math.cos(orbit.yaw),0,-Math.sin(orbit.yaw));
  const v=r.multiplyScalar(x).add(f.multiplyScalar(-z));if(v.lengthSq()>1)v.normalize();return v;
}
function currentInteractable(){
  if(!preview||!world||!camera)return null;
  camera.updateMatrixWorld(true);const dir=new THREE.Vector3();camera.getWorldDirection(dir);
  const hit=world.rayHit(camera.position,dir,18);
  return hit?.look?.part?{look:hit.look,part:hit.look.part,distance:hit.distance}:null;
}
function doInteract(){
  const targetHit=currentInteractable();
  if(!targetHit){setStatus('Nothing nearby to interact with.');return;}
  const name=instanceName(targetHit.part);
  const prompt=(targetHit.part.children||[]).find(c=>c.cls==='ProximityPrompt'||c.cls==='ClickDetector');
  const action=prompt?.props?.ActionText||'Interact';
  setStatus(action+': '+name);
  $('mobileInteract').disabled=false;
  // A ClickDetector/ProximityPrompt is recognized and surfaced. Actual custom
  // Script event execution remains disabled until the sandboxed script runtime is connected.
}
function testFrame(dt){
  if(!preview||!testCharacter||!testController||!testCharacter.rigReady)return;
  const moveDir=getMoveInput();
  testController.step(dt,{moveDir,jump:testJump||!!testKeys.Space});
  testCharacter.onGround=testController.onGround;testCharacter.climbing=testController.climbing;
  testCharacter.step(dt,{});
  target.copy(testCharacter.group.position).add(new THREE.Vector3(0,2.1,0));
  cameraUpdate();
  interactable=currentInteractable();$('mobileInteract').disabled=!interactable;
}
function setZoom(next){orbit.distance=THREE.MathUtils.clamp(next,3,900);cameraUpdate();}
function pointerDown(e){if(preview||e.button===2||e.button===1||e.altKey||e.shiftKey){drag={kind:'camera',x:e.clientX,y:e.clientY,startX:e.clientX,startY:e.clientY,button:e.button,shift:e.shiftKey};canvas.setPointerCapture(e.pointerId);return;}if(e.pointerType==='touch'){rayFromEvent(e);if(gizmo){const hs=raycaster.intersectObjects(gizmo.children,true).filter(h=>h.object.userData.handle);if(hs.length&&selected){const h=hs[0].object,look=world.partLook.get(selected),obj=look.obj;drag={kind:'transform',mode:h.userData.mode,axis:h.userData.axis,x:e.clientX,y:e.clientY,obj,origin:obj.position.clone(),rotation:obj.rotation.clone(),scale:obj.scale.clone(),screen:screenAxis(h.userData.axis,obj.position)};canvas.setPointerCapture(e.pointerId);return;}}drag={kind:'touch-edit',x:e.clientX,y:e.clientY,startX:e.clientX,startY:e.clientY,moved:false};canvas.setPointerCapture(e.pointerId);return;}rayFromEvent(e);if(gizmo){const hs=raycaster.intersectObjects(gizmo.children,true).filter(h=>h.object.userData.handle);if(hs.length&&selected){const h=hs[0].object,look=world.partLook.get(selected),obj=look.obj;drag={kind:'transform',mode:h.userData.mode,axis:h.userData.axis,x:e.clientX,y:e.clientY,obj,origin:obj.position.clone(),rotation:obj.rotation.clone(),scale:obj.scale.clone(),screen:screenAxis(h.userData.axis,obj.position)};canvas.setPointerCapture(e.pointerId);return;}}
const selectable=[...world.partLook.values()].map(l=>l.obj);const hits=raycaster.intersectObjects(selectable,true);let hit=hits[0]?.object,inst=null;while(hit&&!inst){for(const [i,l] of world.partLook)if(l.obj===hit){inst=i;break;}hit=hit.parent;}if(inst){select(inst);}else select(null);drag={kind:'click',x:e.clientX,y:e.clientY};canvas.setPointerCapture(e.pointerId);}
function pointerMove(e){if(!drag)return;const dx=e.clientX-drag.x,dy=e.clientY-drag.y;if(drag.kind==='touch-edit'){if(Math.hypot(e.clientX-drag.startX,e.clientY-drag.startY)>3){drag.kind='camera';drag.shift=false;drag.button=0;drag.x=e.clientX;drag.y=e.clientY;}else return;}if(drag.kind==='camera'){if(drag.shift){const right=new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld,0);const up=new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld,1);target.addScaledVector(right,-dx*.035);target.addScaledVector(up,dy*.035);}else{orbit.yaw-=dx*.008;orbit.pitch=Math.max(-1.35,Math.min(1.35,orbit.pitch+dy*.008));}drag.x=e.clientX;drag.y=e.clientY;cameraUpdate();return;}if(drag.kind!=='transform')return;const axis=drag.axis,look=world.partLook.get(selected);if(!look)return;const s=drag.screen,delta=(dx*s.x+dy*s.y)/s.len*4;if(drag.mode==='move'){drag.obj.position.copy(drag.origin).addScaledVector(axes[axis],delta);}else if(drag.mode==='scale'){drag.obj.scale.copy(drag.scale);drag.obj.scale[axis]=Math.max(.05,drag.scale[axis]+delta*.25);}else if(drag.mode==='rotate'){drag.obj.rotation.copy(drag.rotation);drag.obj.rotation[axis]=drag.rotation[axis]+(dx-dy)*.012;}makeGizmo();}
function pointerUp(e){if(drag?.kind==='transform'){saveTransformToXml();renderProperties();makeGizmo();setStatus(tool.toUpperCase()+' applied');}else if(drag?.kind==='touch-edit'&&e){rayFromEvent(e);const hits=raycaster.intersectObjects([...world.partLook.values()].map(l=>l.obj),true);let hit=hits[0]?.object,inst=null;while(hit&&!inst){for(const [i,l] of world.partLook)if(l.obj===hit){inst=i;break;}hit=hit.parent;}select(inst);}else if(preview&&drag?.kind==='camera'&&e&&drag.button===0&&Math.hypot(e.clientX-drag.startX,e.clientY-drag.startY)<7){doInteract();}drag=null;}
canvas.addEventListener('pointerdown',pointerDown);canvas.addEventListener('pointermove',pointerMove);canvas.addEventListener('pointerup',pointerUp);canvas.addEventListener('pointercancel',pointerUp);canvas.addEventListener('contextmenu',e=>e.preventDefault());canvas.addEventListener('wheel',e=>{e.preventDefault();setZoom(orbit.distance*Math.exp(e.deltaY*.001));},{passive:false});
canvas.addEventListener('touchstart',e=>{if(e.touches.length===2){touchPinch={distance:Math.hypot(e.touches[0].clientX-e.touches[1].clientX,e.touches[0].clientY-e.touches[1].clientY)};e.preventDefault();}},{passive:false});
canvas.addEventListener('touchmove',e=>{if(e.touches.length===2&&touchPinch){const d=Math.hypot(e.touches[0].clientX-e.touches[1].clientX,e.touches[0].clientY-e.touches[1].clientY);if(d>0)setZoom(orbit.distance*(touchPinch.distance/d));touchPinch.distance=d;e.preventDefault();}},{passive:false});
canvas.addEventListener('touchend',e=>{if(e.touches.length<2)touchPinch=null;});
$('zoomIn').onclick=()=>setZoom(orbit.distance*.82);$('zoomOut').onclick=()=>setZoom(orbit.distance*1.22);
function appendPartXml(type){const wsEl=[...parsed.doc.querySelectorAll('Item')].find(e=>e.getAttribute('class')==='Workspace');if(!wsEl)throw new Error('Workspace missing from place');const ref='GBX'+Math.random().toString(36).slice(2,12).toUpperCase();const isSphere=type==='Sphere';const shape=isSphere?0:1;const size=type==='Baseplate'?{x:512,y:1,z:512}:{x:4,y:1,z:2};const color=0xff6da9df;const xml=`<Item class="Part" referent="${ref}"><Properties><string name="Name">${type==='Sphere'?'Sphere':'Part'}</string><Vector3 name="size"><X>${size.x}</X><Y>${size.y}</Y><Z>${size.z}</Z></Vector3><CoordinateFrame name="CFrame"><X>0</X><Y>4</Y><Z>0</Z><R00>1</R00><R01>0</R01><R02>0</R02><R10>0</R10><R11>1</R11><R12>0</R12><R20>0</R20><R21>0</R21><R22>1</R22></CoordinateFrame><Color3 name="Color">${color>>>0}</Color3><int name="shape">${shape}</int><bool name="Anchored">true</bool><bool name="CanCollide">true</bool><token name="TopSurface">3</token></Properties>${type==='WedgePart'?`<Item class="SpecialMesh" referent="${ref}_M"><Properties><token name="MeshType">2</token></Properties></Item>`:''}</Item>`;const temp=RBLXxml.parseRbx(`<roblox version="4">${xml}</roblox>`);const item=temp.root.querySelector('Item');wsEl.appendChild(parsed.doc.importNode(item,true));buildWorld(currentXml(),ref);}
function deleteSelected(){if(!selected||selected.cls==='Workspace')return;const item=findItemElement(selected.ref);if(item){item.remove();buildWorld(currentXml(),null);setStatus('Object deleted');}}
function saveFile(){const blob=new Blob([currentXml()],{type:'application/xml'}),url=URL.createObjectURL(blob),a=document.createElement('a');a.href=url;a.download='GoodBlox-Place.rbxlx';a.click();setTimeout(()=>URL.revokeObjectURL(url),1200);setStatus('Saved .rbxlx file');}
function loadFile(file){if(!file)return;const reader=new FileReader();reader.onload=()=>buildWorld(String(reader.result),null);reader.onerror=()=>setStatus('Could not read selected file');reader.readAsText(file);}
function validYoutube(v){if(!v)return '';try{const u=new URL(v);if(u.hostname==='youtu.be')return u.pathname.slice(1);if(['youtube.com','www.youtube.com','m.youtube.com'].includes(u.hostname)){if(u.pathname==='/watch')return u.searchParams.get('v')||'';const m=u.pathname.match(/^\/(embed|shorts)\/([\w-]+)/);return m?m[2]:'';}}catch(_){}throw new Error('Enter a valid YouTube video URL.');}
function publishOpen(){$('publishStatus').textContent='';$('publishDialog').showModal();}
$('publishForm').onsubmit=async e=>{e.preventDefault();const status=$('publishStatus');try{const title=$('gameName').value.trim();if(!title)throw new Error('Enter a game name.');const body=new FormData();body.append('game',new Blob([currentXml()],{type:'application/xml'}),title.replace(/[^\w-]+/g,'_')+'.rbxlx');body.append('title',title);body.append('description',$('gameDescription').value);body.append('maxPlayers',$('maxPlayers').value);body.append('youtubeVideoId',validYoutube($('youtubeUrl').value.trim()));status.textContent='Publishing…';const res=await fetch('/api/games',{method:'POST',credentials:'same-origin',body});const data=await res.json();if(!res.ok)throw new Error(data.error||'Publish failed');const thumb=$('gameThumbnail').files[0];if(thumb){const fd=new FormData();fd.append('thumbnail',thumb);const tr=await fetch('/api/games/'+encodeURIComponent(data.id)+'/thumbnail',{method:'PUT',credentials:'same-origin',body:fd});const td=await tr.json();if(!tr.ok)throw new Error(td.error||'Thumbnail upload failed');}status.textContent='Published! Game ID: '+data.id;setStatus('Published '+title);}catch(err){status.textContent=err.message;}};
function setTool(t){tool=t;document.querySelectorAll('[data-tool]').forEach(b=>b.classList.toggle('active',b.dataset.tool===t));makeGizmo();setStatus(t[0].toUpperCase()+t.slice(1)+' tool selected');}
document.querySelectorAll('[data-tool]').forEach(b=>b.onclick=()=>setTool(b.dataset.tool));$('newPart').onclick=()=>appendPartXml('Part');$('newSphere').onclick=()=>appendPartXml('Sphere');$('newWedge').onclick=()=>appendPartXml('WedgePart');$('openBtn').onclick=()=>$('openFile').click();$('openFile').onchange=e=>{loadFile(e.target.files[0]);e.target.value='';};$('saveBtn').onclick=saveFile;$('publishBtn').onclick=publishOpen;$('cancelPublish').onclick=()=>$('publishDialog').close();$('testBtn').onclick=startTestPlay;$('stopTest').onclick=stopTestPlay;$('refreshExplorer').onclick=renderExplorer;$('explorerSearch').oninput=e=>{const q=e.target.value.toLowerCase();for(const b of $('explorer').querySelectorAll('.treeItem'))b.hidden=!b.textContent.toLowerCase().includes(q);};$('undoBtn').onclick=()=>setStatus('Undo history is not available in this build yet');$('redoBtn').onclick=()=>setStatus('Redo history is not available in this build yet');$('mobileDockToggle').onclick=()=>document.querySelector('.dock').classList.toggle('mobile-open');$('fullscreenBtn').onclick=()=>{if(!document.fullscreenElement)document.documentElement.requestFullscreen?.();else document.exitFullscreen?.();};$('exitBtn').onclick=()=>location.href='/web/';$('toolboxToggle').onclick=()=>setStatus('Toolbox panel is not connected yet');$('editMode').onclick=()=>setStatus('Edit mode active');$('helpBtn').onclick=()=>alert('Select a part, choose Move/Rotate/Scale, then drag the coloured axis handles. Right-drag or Alt-drag to orbit. Shift-drag to pan. Mouse wheel to zoom.');
window.addEventListener('keydown',e=>{if(preview){testKeys[e.code]=true;if(e.code==='KeyE'&&!e.repeat)doInteract();if(['Space','ArrowUp','ArrowDown','ArrowLeft','ArrowRight'].includes(e.code))e.preventDefault();return;}if((e.key==='Delete'||e.key==='Backspace')&&!['INPUT','TEXTAREA'].includes(document.activeElement.tagName))deleteSelected();if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='s'){e.preventDefault();saveFile();}});
window.addEventListener('keyup',e=>{testKeys[e.code]=false;});
window.addEventListener('blur',()=>{testKeys=Object.create(null);testJump=false;});
const pad=$('movePad'),nub=$('moveNub');function updateJoystick(e){const r=pad.getBoundingClientRect(),cx=r.left+r.width/2,cy=r.top+r.height/2,dx=e.clientX-cx,dy=e.clientY-cy,max=38,len=Math.hypot(dx,dy),k=len>max?max/len:1;joystick.x=dx*k/max;joystick.y=dy*k/max;nub.style.transform=`translate(${dx*k}px,${dy*k}px)`;}
pad.addEventListener('pointerdown',e=>{if(!preview)return;joystick.active=true;joystick.pointerId=e.pointerId;pad.setPointerCapture(e.pointerId);updateJoystick(e);e.preventDefault();});pad.addEventListener('pointermove',e=>{if(joystick.active&&e.pointerId===joystick.pointerId)updateJoystick(e);});function releasePad(e){if(joystick.active&&(!e||e.pointerId===joystick.pointerId)){joystick.active=false;joystick.x=0;joystick.y=0;joystick.pointerId=null;nub.style.transform='translate(0,0)';}}pad.addEventListener('pointerup',releasePad);pad.addEventListener('pointercancel',releasePad);
$('mobileJump').addEventListener('pointerdown',e=>{if(preview){testJump=true;e.preventDefault();}});['pointerup','pointercancel','pointerleave'].forEach(ev=>$('mobileJump').addEventListener(ev,()=>testJump=false));$('mobileInteract').onclick=doInteract;
function frame(now){requestAnimationFrame(frame);if(renderer&&scene&&camera){try{const dt=Math.min(.05,Math.max(0,(now-(testLast||now))/1000));testLast=now;if(preview&&testCharacter?.rigReady){testAccumulator+=dt;const step=1/60;let n=0;while(testAccumulator>=step&&n++<4){testFrame(step);testAccumulator-=step;}}if(world?.frameUpdate)world.frameUpdate();renderer.render(scene,camera);}catch(e){console.error('[GoodBlox Studio render]',e);setStatus('Render error: '+e.message);}}}
try{
  initRenderer();
  resize();
  if (window.ResizeObserver) new ResizeObserver(resize).observe(viewport);
  window.addEventListener('resize',resize);
  buildWorld(blankXml(),null);
  if (!world || !world.partLook || world.partLook.size < 1) throw new Error('The GoodBlox world loader did not create the starter baseplate.');
  world.setCamera(camera);
  cameraUpdate();
  $('engineStatus').textContent='GoodBlox G3D engine · '+world.partLook.size+' part(s)';
  setStatus('Ready · GoodBlox engine loaded · '+world.partLook.size+' part(s)');
  frame();
}catch(e){
  console.error('[GoodBlox Studio startup]',e);
  $('engineStatus').textContent='ENGINE ERROR';
  setStatus('Preview could not start: '+(e&&e.message?e.message:String(e)));
  const note=document.createElement('div');
  note.style.cssText='position:absolute;inset:12px auto auto 12px;max-width:560px;padding:10px 14px;background:#fff4d6;border:1px solid #9a6b22;color:#241900;font:12px Tahoma;z-index:20';
  note.textContent='GoodBlox preview failed to initialize: '+(e&&e.message?e.message:String(e))+'. Open Safari Develop → Show JavaScript Console for the full error.';
  viewport.appendChild(note);
}
})();
