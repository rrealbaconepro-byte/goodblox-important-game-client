/* ============================================================
 * main.js  boot & glue: the 2007 "play solo" flow
 * (extra/Scripts/PlaySolo.lua + engine LoadCharacter):
 *   pick a bundled place → parse XML → build world/player →
 *   StarterPack/HopperBin hotbar → 60Hz Stepped loop + render.
 * Everything engine-specific lives in the other modules; where a
 * constant is not in the decomp it is flagged in AGENTS.md.
 * ============================================================ */
(function(){
"use strict";

const ui=new window.RBLXui();
window.RBLXui_instance_open=ui;           // menu onclicks target this instance

/* lightweight frame instrumentation (F3-style debug + FPS benchmarks) */
const perf=window.__perf={
  frames:0, stepMs:0, renderMs:0, lastStepMs:0, lastRenderMs:0,
  dynMs:0, charMs:0, toolsMs:0, sjobsMs:0, luaMs:0, uiMs:0,
  cameraMs:0, frameUpdateMs:0, drawMs:0,
  reset(){ this.frames=0; this.stepMs=0; this.renderMs=0; this.lastStepMs=0; this.lastRenderMs=0;
    this.dynMs=0; this.charMs=0; this.toolsMs=0; this.sjobsMs=0; this.luaMs=0; this.uiMs=0;
    this.cameraMs=0; this.frameUpdateMs=0; this.drawMs=0; },
  snapshot(){
    const info=renderer&&renderer.info&&renderer.info.render;
    const n=this.frames||1;
    return { frames:this.frames,
      avgStepMs:this.frames?+(this.stepMs/this.frames).toFixed(3):0,
      avgRenderMs:this.frames?+(this.renderMs/this.frames).toFixed(3):0,
      avgDynMs:+(this.dynMs/n).toFixed(3), avgCharMs:+(this.charMs/n).toFixed(3),
      avgToolsMs:+(this.toolsMs/n).toFixed(3), avgSjobsMs:+(this.sjobsMs/n).toFixed(3),
      avgLuaMs:+(this.luaMs/n).toFixed(3), avgUiMs:+(this.uiMs/n).toFixed(3),
      avgCameraMs:+(this.cameraMs/n).toFixed(3), avgFrameUpdateMs:+(this.frameUpdateMs/n).toFixed(3),
      avgDrawMs:+(this.drawMs/n).toFixed(3),
      lastStepMs:+this.lastStepMs.toFixed(3), lastRenderMs:+this.lastRenderMs.toFixed(3),
      calls:info?info.calls:0, tris:info?info.triangles:0 };
  },
  get world(){ return world; }, get scene(){ return scene; }, get renderer(){ return renderer; }
};

let renderer, scene, camera, world=null, character=null, controller=null, tools=null, sjobs=null, netgame=null;
/* Shared by the 60 Hz loop. Do not keep this only inside joinPlace(): step()
 * runs outside that function and must know whether the local client is host or joiner. */
let activeNetMode=null;
let tagCanvas=null, tagCtx=null;  /* screen-space overhead tags (FUN_005a59f0) */
let localMuteUntil=0, localStopTimer=0;
const MAX_PLACE_BYTES = 32 * 1024 * 1024;
const MAX_PLACE_INSTANCES = 50000;
let clock=new THREE.Clock();
let loginEl=null;                 /* cached start-page overlay (loop idles on it) */
let canRender=true;               /* false while unfocused/hidden (skip the GPU) */
let mouse={ leftDown:false, rightDown:false, leftPressed:false, x:0, y:0 };
let cam={ yaw:0, pitch:0.42, distance:14 };
let input={ moveDir:new THREE.Vector3(), jump:false };
let firstPerson=false;
let renderDebug=false, renderDebugPanel=null, renderDebugCube=null;

/* -------------------------------- boot -------------------------------- */
function webglSupported(){
  try {
    const c=document.createElement('canvas');
    return !!(window.WebGLRenderingContext &&
              (c.getContext('webgl')||c.getContext('experimental-webgl')));
  } catch(_){ return false; }
}
function showWebGLWarning(err){
  const warn=document.getElementById('webglWarn');
  if (warn){
    warn.style.display='block';
    const d=document.getElementById('webglWarnDetail');
    if (d) d.textContent=err? (err.message||String(err)) : 'No WebGL context could be created.';
  }
  try {
    ui.notify('WebGL is disabled or unavailable. Enable hardware acceleration/WebGL, then reload.');
  } catch(_){}
}
function buildPlaceList(){
  const list=document.getElementById('placeList');
  if (!list) return;
  list.innerHTML='';
  for (const name of (window.PLACE_REGISTRY||[])){
    const el=document.createElement('div');
    el.className='pl';
    el.textContent=name;
    el.onclick=()=>{
      if (window.RBLXmultiplayer && window.RBLXmultiplayer.chooseMode)
        window.RBLXmultiplayer.chooseMode(name, ()=>joinPlace(name));
      else
        joinPlace(name);
    };
    list.appendChild(el);
  }
  if (!(window.PLACE_REGISTRY||[]).length){
    list.innerHTML='<div class="pl" style="cursor:default">No embedded places found</div>';
  }
}
function boot(){
  const canvas=document.createElement('canvas');
  canvas.className='viewport';
  document.getElementById('view').appendChild(canvas);
  buildPlaceList();
  let gpuErr=null;
  if (webglSupported()){
    try {
      /* The 2007 client renders through G3D's fixed-function OpenGL
       * RenderDevice.  RBLXg3d is the literal state-layer port; it owns
       * the GL context and consumes the same three.js scene graph.
       * preserveDrawingBuffer lets callers extract pixels. */
      const opts={ canvas, antialias:true, preserveDrawingBuffer:true,
                   powerPreference:'high-performance' };
      /* Use Three.js's complete WebGL renderer for the scene graph.
       * The custom G3D renderer is retained as a module, but its independent
       * scene traversal/draw path is the suspect path for the reported
       * sky-only failure. */
      renderer=new THREE.WebGLRenderer(opts);
    } catch(e){ gpuErr=e; renderer=null; }
  } else {
    gpuErr=new Error('WebGL is not available: the browser did not create a WebGL context.');
  }
  window.__webglAvailable=!!renderer;
  if (!renderer){
    showWebGLWarning(gpuErr);
    const retry=document.getElementById('webglRetry');
    if (retry) retry.onclick=()=>location.reload();
    return;
  }
  /* Explicit canvas-data extraction API.  Renders the current frame first
   * when a world is live so the capture is not a stale/blank buffer. */
  window.RBLXcanvas=canvas;
  window.RBLXcaptureCanvas=(type, quality)=>{
    try {
      if (world&&scene&&camera) renderer.render(scene,camera);
      return canvas.toDataURL(type||'image/png', quality);
    } catch(e){ return null; }
  };
  window.RBLXcaptureCanvasBlob=(cb, type, quality)=>{
    try {
      if (world&&scene&&camera) renderer.render(scene,camera);
      canvas.toBlob(b=>{ if (cb) cb(b); }, type||'image/png', quality);
    } catch(e){ if (cb) cb(null); }
  };
  renderer.setPixelRatio(Math.min(window.devicePixelRatio||1, 2));
  scene=new THREE.Scene();
  camera=new THREE.PerspectiveCamera(70, 1, 0.4, 6000);
  window.__camera=camera;          // world.rayFromCamera fallback

  /* Opt-in on-screen renderer diagnostics. Open with ?renderdebug=1.
   * The camera-attached wireframe cube is a renderer-only test object:
   * if it appears, WebGL drawing works independently of Workspace meshes. */
  renderDebug=new URLSearchParams(location.search).get('renderdebug')==='1';
  if (renderDebug){
    renderDebugPanel=document.createElement('pre');
    renderDebugPanel.id='gbRenderDiagnostics';
    renderDebugPanel.style.cssText=[
      'position:fixed','left:8px','top:8px','z-index:2147483647',
      'max-width: min(94vw, 430px)','max-height:42vh','overflow:auto',
      'margin:0','padding:9px','border:1px solid #00ff66',
      'background:rgba(0,0,0,.88)','color:#baffcb',
      'font:12px/1.35 monospace','white-space:pre-wrap',
      'pointer-events:none'
    ].join(';');
    renderDebugPanel.textContent='GoodBlox renderer diagnostics starting…';
    document.body.appendChild(renderDebugPanel);
    renderDebugCube=new THREE.Mesh(
      new THREE.BoxGeometry(1.5,1.5,1.5),
      new THREE.MeshBasicMaterial({
        color:0x00ff55, wireframe:true, depthTest:false,
        depthWrite:false, transparent:false
      })
    );
    renderDebugCube.name='GoodBloxRendererTestCube';
    renderDebugCube.position.set(0,0,-7);
    renderDebugCube.renderOrder=1000000;
    scene.add(renderDebugCube);
  }
  window.__gbRenderDebug=()=>({
    renderer:renderer&&renderer.constructor?renderer.constructor.name:'none',
    worldParts:world&&world.partLook?world.partLook.size:0,
    sceneChildren:scene?scene.children.length:0,
    camera:camera?{x:+camera.position.x.toFixed(2),y:+camera.position.y.toFixed(2),z:+camera.position.z.toFixed(2)}:null,
    render:renderer&&renderer.info&&renderer.info.render?{
      calls:renderer.info.render.calls,triangles:renderer.info.render.triangles
    }:null
  });
  tagCanvas=document.getElementById('tagLayer');
  tagCtx=tagCanvas&&tagCanvas.getContext?tagCanvas.getContext('2d'):null;
  window.addEventListener('resize', resize);
  resize();
  /* Render only while this window is focused and visible.  A blurred window
   * still fires requestAnimationFrame at 60 Hz; skipping renderer.render
   * there cuts GPU submission/work to zero (the simulation keeps running).
   * A minimized/hidden tab already pauses RAF, this also covers it and
   * releases the renderer's per-frame lists. */
  refreshRenderGate();
  window.addEventListener('focus', refreshRenderGate);
  window.addEventListener('blur', refreshRenderGate);
  window.addEventListener('pageshow', refreshRenderGate);
  window.addEventListener('pagehide', refreshRenderGate);
  document.addEventListener('visibilitychange', refreshRenderGate);

  const open=document.getElementById('openFile');
  open.onchange=e=>loadLocalPlace(open.files[0]);
  const login=document.getElementById('login');
  loginEl=login;
  login.addEventListener('dragover', e=>e.preventDefault());
  login.addEventListener('drop', e=>{
    e.preventDefault();
    loadLocalPlace(e.dataTransfer.files[0]);
  });
  bindInput(canvas);
  bindCameraControls();
  bindReportButton();
  bindChrome();
  bindSafeOnly();
  requestAnimationFrame(loop);
}

function resize(){
  const w=window.innerWidth, h=window.innerHeight;
  renderer.setSize(w, h, false);
  camera.aspect=w/h;
  camera.updateProjectionMatrix();
  if (tagCanvas&&tagCtx){
    const dpr=Math.min(window.devicePixelRatio||1, 2);
    tagCanvas.width=Math.round(w*dpr);
    tagCanvas.height=Math.round(h*dpr);
    tagCtx.setTransform(dpr,0,0,dpr,0,0);
  }
}

/* Skip all drawing while the window is blurred or the tab is hidden.  The
 * browser keeps RAF alive for a blurred-but-visible window, so without this
 * the GPU was still drawing the scene at 60 Hz behind another app. */
function refreshRenderGate(){
  const focused=(typeof document.hasFocus!=='function')||document.hasFocus();
  const on=!document.hidden && document.visibilityState!=='hidden' && focused;
  if (on===canRender) return;
  canRender=on;
  if (!on && renderer && renderer.renderLists){
    try { renderer.renderLists.dispose(); } catch(_){ }
  }
  if (on) clock.getDelta();       /* drop the paused interval */
}

/* --------------------------- lazy place loading --------------------------- */
function ensurePlaceScript(name){
  const list=Array.isArray(window.PLACE_REGISTRY)? window.PLACE_REGISTRY : [];
  if (list.indexOf(name)<0) return Promise.reject(new Error('unknown place'));
  const file=(window.PLACE_FILES&&window.PLACE_FILES[name])||name;
  if (!/^[A-Za-z0-9 _-]+$/.test(file)) return Promise.reject(new Error('bad place name'));
  return new Promise((res, rej)=>{
    const s=document.createElement('script');
    s.src='places/'+file+'.rbxl.js';
    s.onload=()=>res();
    s.onerror=()=>rej(new Error('missing places/'+file+'.rbxl.js'));
    document.head.appendChild(s);
  });
}

/* A dropped/opened place is untrusted code: its Lua scripts run locally.
 * Keep the read bounded and warn before handing it to the parser. */
function loadLocalPlace(f){
  if (!f) return;
  if (f.size > MAX_PLACE_BYTES) {
    ui.notify('Place file is too large (limit '+Math.round(MAX_PLACE_BYTES/1024/1024)+' MB).');
    return;
  }
  ui.notify('Opening a place runs its embedded scripts. Only open files you trust.');
  const r=new FileReader();
  r.onloadend=()=>{
    if (typeof r.result!=='string'){ ui.notify('Could not read that place file.'); return; }
    joinPlace(f.name.replace(/\.(rbxlx|rbxl|xml)$/i,''), r.result);
  };
  r.readAsText(f, 'latin1');
}

async function joinPlace(name, providedText, netOpts){
  if (!window.__webglAvailable){
    showWebGLWarning();
    return;
  }
  const netMode = netOpts && (netOpts.mode === 'host' || netOpts.mode === 'client')
    ? netOpts.mode : null;
  activeNetMode=netMode;
  const headlessHost = netMode === 'host' && !!(netOpts && netOpts.headless);
  if (netgame) {
    try { netgame.dispose(); } catch (_) { /* already gone */ }
    netgame = null;
  }
  if (window.RBLXnetgame) window.RBLXnetgame.active = null;
  document.getElementById('login').style.display='none';
  document.getElementById('loadingBar').style.display='flex';
  ui.notify('Joining game... (from '+(providedText!=null?'file':'bundled place')+')');
  await new Promise(r=>setTimeout(r, 30));
  try {
    let text=providedText;
    if (text==null){
      await ensurePlaceScript(name);
      text=(window.PLACE_XML||{})[name];
      if (text==null) throw new Error('place text missing');
    }
    ui.notify('Parsing XML...');
    if (/^\s*<roblox!/i.test(String(text))){
      ui.notify('That file is a BINARY place  this 2007 port loads XML (rbxlx/2007 format).');
      throw new Error('binary rbxl not supported (re-save the place as XML)');
    }
    const parsed=window.RBLXxml.parseRbx(text);
    if (parsed.instances.length > MAX_PLACE_INSTANCES) {
      throw new Error('Place has too many instances (limit '+MAX_PLACE_INSTANCES+').');
    }
    while (scene.children.length) scene.remove(scene.children[0]);
    if (renderDebugCube) scene.add(renderDebugCube);
    world=new window.RBLXworld.WorldBuilder(scene);
    world.setCamera(camera);
    const stats=world.build(parsed);
    ui.notify('Built '+stats.parts+' parts ('+world.colliders.length+' colliders)...');

    /* A joiner needs the bridge state for applying replicated parts, but
     * must not run the place's server Scripts. forPlace(..., null) sets up
     * the DataModel map without a local scripted character. */
    if (netMode === 'client' && window.RBLXenv && window.RBLXenv.forPlace){
      window.RBLXenv.forPlace(parsed, world, ui, null);
      window.RBLXenv.state.netEnabled = false;
    }

    // camera defaults from any Camera instance in file (2007 files carry one)
    const camInst=parsed.instances.find(i=>i.cls==='Camera' && i.props.CFrame);
    if (camInst){
      const o=camInst.props.CFrame.rot;
      const look=new THREE.Vector3(-o[2], -o[5], -o[8]);   // LookVector = -col3
      cam.yaw=Math.atan2(-look.x, -look.z);
      cam.pitch=0.42;
    }

    // classic Backpack hotbar: StarterPack contents were replicated into
    // Player.Backpack by rbxenv.buildGameTree; world.inventory keeps the
    // .rbxl traversal order (HopperBins and generic Tools).
    const binNames={0:'Script',1:'GameTool',2:'Grab',3:'Clone',4:'Hammer',5:'Slingshot',6:'Rocket',7:'Laser'};
    const inv=(world.inventory&&world.inventory.length)? world.inventory
              : world.hoppers.concat(world.tools||[]);
    const toolList=inv.map(h=>{
      const isBin=h.cls==='HopperBin';
      const bt=isBin? (('BinType' in h.props)? h.props.BinType : 1) : null;
      const tid=h.props.TextureId;
      const texUrl=(tid && (tid.url||tid.binary)) || null;
      const nm=h.props.Name||(isBin? (binNames[bt]||('Bin '+bt)) : 'Tool');
      /* decomp BackpackItem draw: try the TextureId first; when it does
       * not load, FUN_005e8100 is called and draws the item's Name as the
       * slot text.  No generic icon fallback. */
      return { inst:h, kind:h.cls, name:nm, binType:bt,
               icon: texUrl || null };
    });
    ui.setTools(toolList);

    ui.onSelectTool=(i, t)=>{
      if (netMode === 'client' && netgame){
        netgame.equipTool(t);
        return;
      }
      if (!tools) return;
      if (!t){
        tools.unequip();
        if (netgame && netgame.mode === 'host') netgame.localTool = null;
        return;
      }
      tools.equip(t.inst, character);
      if (netgame && netgame.mode === 'host') netgame.localTool = t.binType || null;
      ui.chat('Equipped: '+t.name, null, '#ffff00');   // tips = yellow (class 6 switch, decomp FUN_005b8060)
    };

    if (!headlessHost) {
      await spawn(parsed, netMode);
    } else {
      /* Host without a local character: the local tab is the dedicated
       * authority. It still runs place scripts and remote simulations. */
      if (character){ scene.remove(character.group); character=null; }
      controller=null;
      tools=null;
      world.character=null;
      if (window.RBLXdyn){
        if (!window.RBLXdyn._ready || window.RBLXdyn.world!==world)
          window.RBLXdyn.init(world);
        if (world.refreshControllerFlags) world.refreshControllerFlags();
      }
    }

    if (netMode !== 'client') {
      sjobs=new window.RBLXscript.PlaceScriptRunner(world, ui, character);
      sjobs.init(parsed);
      /* PlaySolo creates the local Player first, then runs the place scripts;
       * the engine's scripts are already running when the player enters, so
       * `game.Players.ChildAdded` fires for it.  Replay that ordering here:
       * launch the script bodies, fire the join event, then let the handlers
       * (Haunted / Rocket Car Rally spawn scripts) place the character before
       * the first frame is shown. */
      if (window.RBLXenv&&window.RBLXenv.firePlayerAdded){
        window.RBLXenv.tickScripts(0);
        window.RBLXenv.firePlayerAdded();
        window.RBLXenv.tickScripts(0);
      }
    } else {
      sjobs=null;
    }

    if (netMode !== 'host' && window.RBLXenv && window.RBLXenv.state){
      window.RBLXenv.state.netEnabled=false;
    }

    if (netMode && window.RBLXnetgame) {
      netgame=new window.RBLXnetgame.NetGame({
        mode:netMode,
        session:netOpts.session,
        scene, world, ui, character, controller, parsed
      });
      window.RBLXnetgame.active=netgame;
      netgame.start();
    }

    const quickPlayStartedAt = Number(window.__gbQuickPlayStartedAt || 0);
    const quickPlayRemaining = quickPlayStartedAt ? Math.max(0, 4000 - (Date.now() - quickPlayStartedAt)) : 0;
    if (quickPlayRemaining) await new Promise(resolve => setTimeout(resolve, quickPlayRemaining));
    window.__gbQuickPlayStartedAt = 0;
    document.getElementById('loadingBar').style.display='none';
    ui.showInGameHUD();
    if (headlessHost){
      if (ui.$hotbar) ui.$hotbar.style.display='none';
      const hh=document.getElementById('healthHud');
      if (hh) hh.style.display='none';
      ui.notify('Hosting without a local player. Keep this tab open and visible; joiners can play.');
    }
    /* high-part-count places can stutter on older hardware; the banner
     * carries the actual Workspace part total (threshold in ui.js) */
    ui.warnIfHighPartCount(stats.parts);
    if (window.RBLXsafechat) window.RBLXsafechat.mount();
    ui.chat(headlessHost
      ? 'Hosting without a local player · joiners can play'
      : 'WASD move · Space jump · right-drag camera · wheel zoom · / chat · 1-0 tools' +
        (netMode === 'client' ? ' · peer-hosted room' : ''), null, '#ffff00');
  } catch (err){
    console.error(err);
    ui.notify('Join failed: '+(err.message||err));
    if (netOpts && netOpts.session && netOpts.session.close){
      try { netOpts.session.close(); } catch (_) { /* already closed */ }
    }
    document.getElementById('login').style.display='block';
    document.getElementById('login').scrollTop=0;     // the site opens at the very top
    document.getElementById('loadingBar').style.display='none';
  }
}

/* --------------------------- PlaySolo.lua flow --------------------------- */
async function spawn(parsed, netMode){
  if (character){ scene.remove(character.group); character=null; }
  let name=(window.RBLXplayer&&window.RBLXplayer.name)||'Player1';
  if (window.RBLXnamepolicy) name=window.RBLXnamepolicy.clean(name);
  character=new window.RBLXcharacter.Character(scene, world, name);
  world.character=character;
  firstPerson=false;      /* a respawn after a first-person death must re-hide the rig */
  await character.load();
  /* start-page body colors (startpage.js)  recolor on every LoadCharacter */
  character.applyBodyColors(window.RBLXplayer&&window.RBLXplayer.colors);
  if (ui.setPlayers) ui.setPlayers([{name:name, self:true}]);
  ui.health(1);
  /* LoadCharacter spawn selection  RBX::SpawnerService (decomp
   * FUN_005a06d0): a uniformly random SpawnLocation from the registry;
   * the spawn point is the pad's CFrame position + 7 studs in Y (it is the
   * character's PrimaryPart/Torso position, so the feet start ~3 studs
   * above the pad and gravity settles the rig).  With no SpawnLocation the
   * service returns (0, 100, 0), the classic "fall into the map" spawn.
   * `rand() % count` is the engine's shuffle, including the first join. */
  const pads=world.spawnPoints.filter(s=>!s.destroyed);
  if (pads.length){
    const sp=(window.RBLXenv&&window.RBLXenv.chooseSpawnPad)
      ? window.RBLXenv.chooseSpawnPad(pads, parsed)
      : pads[Math.floor(Math.random()*pads.length)];
    const P=sp.cf.pos, R=sp.cf.rot;
    character.group.position.set(P.x, P.y + 7.0, P.z);
    // face the pad's front (LookVector = -col3); camera looks the same way
    const look=new THREE.Vector3(-R[2], -R[5], -R[8]);
    cam.yaw=Math.atan2(-look.x, -look.z);
  } else {
    character.group.position.set(0, 100, 0);
    ui.notify('No SpawnLocation found  spawning at (0, 100, 0), like PlaySolo.');
  }
  /* humanoidSound: the Jumping event plays button.wav (one per jump req) */
  character.onJumped=()=>window.Sounds.sound('button.wav', {volume:0.4});
  character.onDeath=()=>{
    ui.notify('You died.' + (netMode ? ' Respawning in 5 seconds...' : ''));
    if (!netMode) {
      if (sjobs) sjobs.registerWipeout();
      setTimeout(spawnAll, 5000);      // PlaySolo: Died:connect → wait(5) → LoadCharacter
    }
  };
  controller=new window.RBLXphysics.Humanoid(character, world);
  if (netMode !== 'client' && window.RBLXdyn){
    /* assembly physics picks up where the load-weld left off; the
     * character rides moving assemblies (beacon pads) */
    if (!window.RBLXdyn._ready || window.RBLXdyn.world!==world)
      window.RBLXdyn.init(world);
    /* the load-time flag pass only knows Anchored; now that the weld/glue
     * graph exists, drop flags on static scenery (HQ castle/trees) */
    if (world.refreshControllerFlags) world.refreshControllerFlags();
    window.RBLXdyn.setCharacter(character);
  }
  if (netMode === 'client') {
    tools=null;
  } else {
    tools=new window.RBLXtools.ToolManager(scene, world, camera);
    tools.setCharacter(character);
  }
}
function spawnAll(){
  if (!world) return;
  if (window.RBLXnetgame) window.RBLXnetgame.active = null;
  if (tools && tools.unequip) tools.unequip();   // drop tool selection from the old rig
  tools=null;
  if (ui.clearToolSelection) ui.clearToolSelection();
  if (character){ scene.remove(character.group); character=null; }
  spawn().then(()=>{
    /* PlaySolo: LoadCharacter sets Player.Character; fire the classic
     * Changed("Character") so the place's own respawn scripts run.  They
     * relocate the new rig within this tick, before it is rendered. */
    if (sjobs) sjobs.setCharacter(character);
    if (window.RBLXenv&&window.RBLXenv.firePlayerChanged){
      window.RBLXenv.firePlayerChanged('Character');
      window.RBLXenv.tickScripts(0);
    }
  });
}

/* ---------- Lua translation layer driver (fires Stepped + scripts) ---------- */
function luaTick(dt){
  const E=window.RBLXenv;
  if (!E||!window.RBLXlua||!E.state||!E.state.gameInst) return;
  try {
    E.fireStepped(dt);              /* movers integrate + Touched/Stepped/Died fire */
    window.RBLXlua.sched.tick(dt);  /* scripts resume: waiters, handlers, loops */
  } catch (err){
    if (!E.state.luaErrShown){
      E.state.luaErrShown=true;
      console.error('[rbxenv] scheduler error: '+(err&&err.stack||err));
    }
  }
}

/* --------------------------- classic input --------------------------- */
function bindInput(canvas){
  canvas.addEventListener('mousedown', e=>{
    window.Sounds.resume();
    if (e.button===0){ mouse.leftDown=true; mouse.leftPressed=true; }
    else if (e.button===2){ mouse.rightDown=true; }
    mouse.x=e.clientX; mouse.y=e.clientY;
  });
  window.addEventListener('mouseup', e=>{
    if (e.button===0) mouse.leftDown=false;
    else if (e.button===2) mouse.rightDown=false;
  });
  /* Touch camera: drag anywhere on the right side of the viewport.
   * The left side is reserved for the movement joystick. Use pointer capture
   * and non-passive touch handling so Safari does not scroll/zoom the page. */
  let touchCameraPointer=null;
  let touchCameraX=0, touchCameraY=0;
  canvas.style.touchAction='none';
  canvas.style.webkitUserSelect='none';
  canvas.addEventListener('pointerdown', e=>{
    if (e.pointerType!=='touch') return;
    const startPage=document.getElementById('login');
    if (startPage && getComputedStyle(startPage).display!=='none') return;
    if (e.clientX < window.innerWidth*0.36) return;
    if (touchCameraPointer!==null) return;
    touchCameraPointer=e.pointerId;
    touchCameraX=e.clientX; touchCameraY=e.clientY;
    try { canvas.setPointerCapture(e.pointerId); } catch(_){}
    e.preventDefault();
  }, {passive:false});
  canvas.addEventListener('pointermove', e=>{
    if (e.pointerType!=='touch' || e.pointerId!==touchCameraPointer) return;
    const dx=e.clientX-touchCameraX, dy=e.clientY-touchCameraY;
    touchCameraX=e.clientX; touchCameraY=e.clientY;
    cam.yaw-=dx*0.0052;
    cam.pitch=Math.max(-1.25, Math.min(1.25, cam.pitch+dy*0.0035));
    e.preventDefault();
  }, {passive:false});
  const endTouchCamera=e=>{
    if (e.pointerId!==touchCameraPointer) return;
    touchCameraPointer=null;
  };
  canvas.addEventListener('pointerup', endTouchCamera);
  canvas.addEventListener('pointercancel', endTouchCamera);
  canvas.addEventListener('lostpointercapture', endTouchCamera);
  window.addEventListener('blur', ()=>{ touchCameraPointer=null; });

  canvas.addEventListener('contextmenu', e=>e.preventDefault());
  window.addEventListener('mousemove', e=>{
    const dx=e.movementX||0, dy=e.movementY||0;
    mouse.x=e.clientX; mouse.y=e.clientY;
    if (mouse.rightDown){
      cam.yaw  -= dx*0.0052;
      /* cam.pitch is the boom elevation: mouse-up (dy<0) lowers the boom
       * and tilts the view up, matching the CameraTiltUp HUD button. */
      cam.pitch+= dy*0.0035;
      cam.pitch=Math.max(-1.25, Math.min(1.25, cam.pitch));
    }
  });
  window.addEventListener('wheel', e=>{
    // start page visible → the site's own scroller handles the wheel natively;
    // only in-game is the wheel bound to camera zoom
    if (document.getElementById('login').style.display!=='none') return;
    cam.distance=Math.max(3, Math.min(60, cam.distance+Math.sign(e.deltaY)*2));
    e.preventDefault();
  }, { passive:false });

  const keys=new Set();
  window.RBLXkeys=keys;           /* Controller input bridge (dynamics.js) */
  window.addEventListener('keydown', e=>{
    if (e.target===ui.$chatInput) return;
    if (e.target && e.target.tagName==='INPUT') return;   // typing on the start page (username box)
    const k=(e.key.length===1)? e.key.toLowerCase() : e.key;
    if (k==='/'){
      e.preventDefault();
      if (window.RBLXsafeOnlyMode){
        if (ui.notify) ui.notify('Safe Chat only: use the speech bubble.');
      } else {
        ui.showChatInput();
      }
      return;
    }
    if (e.key===' '){ e.preventDefault(); }
    keys.add(k);
    if (tools) tools.keyDown(k);
    if (/^[0-9]$/.test(k)) ui.selectTool(k==='0'?9:(+k-1));
  });
  window.addEventListener('keyup', e=>{
    const k=(e.key.length===1)? e.key.toLowerCase() : e.key;
    keys.delete(k);
    if (tools) tools.keyUp(k);
  });
  window.addEventListener('blur', ()=>{ keys.clear(); if (tools) tools.releaseKeys(); });
  input.keys=keys;

  ui.$chatInput.addEventListener('keydown', e=>{
    if (e.key==='Enter'){
      if (window.RBLXsafeOnlyMode){
        ui.$chatInput.value='';
        ui.notify('Safe Chat only: use the speech bubble.');
        e.preventDefault();
        return;
      }
      const t=ui.$chatInput.value.trim();
      if (t){
        if (netgame && netgame.chat) netgame.chat(t);
        else if (performance.now() < localMuteUntil) {
          ui.notify('Muted for ' + Math.ceil((localMuteUntil - performance.now()) / 1000) + 's.');
        } else {
          var result = window.RBLXchatfilter
            ? window.RBLXchatfilter.clean(t)
            : { ok: true, text: t };
          if (!result.ok) ui.notify(result.error);
          else if (result.slur) {
            localMuteUntil = performance.now() + 60000;
            ui.showSystemMessage('Stop');
            clearTimeout(localStopTimer);
            localStopTimer = setTimeout(()=>ui.hideSystemMessage(), 2000);
          } else ui.chat(result.text, (character&&character.playerName)||'Player1');
        }
      }
      ui.$chatInput.value='';
      ui.hideChatInput();
      window.Sounds.sound('clickfast.wav', {volume:0.4});
      e.preventDefault();
    } else if (e.key==='Escape'){
      ui.$chatInput.value='';
      ui.hideChatInput();
      e.preventDefault();
    }
  });
  /* clicking the chat fold opens the native-style prompt */
  if (ui.$chatList){
    ui.$chatList.addEventListener('mousedown', e=>{
      e.preventDefault();
      if (window.RBLXsafeOnlyMode){
        ui.notify('Safe Chat only: use the speech bubble.');
        return;
      }
      ui.showChatInput();
    });
  }
}

/* The client's Report button (shipped ReportAbuse art) above the camera
 * pad.  Hover/press swap the shipped _ovr/_dn frames. */
function bindReportButton(){
  const b=document.getElementById('reportBtn');
  if (!b) return;
  const img=b.querySelector&&b.querySelector('img');
  const set=s=>{ if (img) img.src='content/textures/ReportAbuse'+s+'.PNG'; };
  b.addEventListener('mouseenter',()=>set('_ovr'));
  b.addEventListener('mouseleave',()=>set(''));
  b.addEventListener('mousedown',()=>set('_dn'));
  b.addEventListener('mouseup',()=>set('_ovr'));
}

/* The index chrome used inline onclick handlers; CSP now blocks those, so
 * bind the same actions here. */
function bindChrome(){
  const bind=(id,fn)=>{
    const el=document.getElementById(id);
    if (el) el.addEventListener('click',fn);
  };
  bind('menuToolbox',()=>ui.notify('Toolbox is part of the studio build, not this play client.'));
  bind('menuEdit',()=>ui.notify('This is the play client.'));
  bind('menuHelp',()=>ui.notify('WASD move · Space jump · right-drag camera · wheel zoom · / chat · 1-0 tools'));
  bind('menuFullscreen',()=>{
    try {
      if (document.documentElement.requestFullscreen)
        document.documentElement.requestFullscreen().catch(()=>{});
    } catch(_){}
  });
  bind('menuExit',()=>{ if (window.__leaveGame) window.__leaveGame(); });
  bind('perfWarn',()=>ui.hidePerfWarning());
  bind('reportBtn',()=>ui.notify('Report Abuse is unavailable in this offline port.'));
  bind('downloadCta',()=>ui.notify('Nothing to download  you are already playing the 2007 client in your browser. Pick a place above!'));
}

/* Per-player chat policy: when on, the typed box is disabled and only the
 * Super Safe Chat phrasebook can send; received messages are accepted only
 * if they are exact phrases from the shipped tree. */
function applySafeOnly(on, announce){
  on=!!on;
  window.RBLXsafeOnlyMode=on;
  try { localStorage.setItem('RBLXsafeOnly', on?'1':'0'); } catch(_){}
  const input=document.getElementById('chatInput');
  if (input){
    input.disabled=on;
    if (on) input.value='';
    input.placeholder=on
      ? 'Safe Chat only: use the speech bubble'
      : 'To chat click here or press "/" key';
    if (on) input.blur();
  }
  if (on){
    const log=document.getElementById('chatLog');
    if (log) log.innerHTML='';
  }
  const btn=document.getElementById('safeOnlyBtn');
  if (btn){
    btn.setAttribute('aria-pressed', on?'true':'false');
    btn.textContent=on?'Safe Chat: ON':'Safe Chat: OFF';
    btn.title=on
      ? 'Safe Chat only: send and see Super Safe Chat phrases. Click for free chat.'
      : 'Free chat. Click to allow only Super Safe Chat phrases.';
  }
  if (netgame && netgame.setSafeOnly) netgame.setSafeOnly(on);
  if (announce) ui.notify(on
    ? 'Safe Chat only: use the speech bubble.'
    : 'Free chat enabled.');
}
function bindSafeOnly(){
  let on=false;
  try { on=localStorage.getItem('RBLXsafeOnly')==='1'; } catch(_){}
  applySafeOnly(on, false);
  const btn=document.getElementById('safeOnlyBtn');
  if (btn) btn.addEventListener('click',()=>applySafeOnly(!window.RBLXsafeOnlyMode, true));
}
/* The client's lower-right camera pad (CameraTiltUp/ZoomIn/TiltDown/ZoomOut
 * circle icons, two columns).  Each press is one step, like the toolbar
 * buttons: tilt 0.12 rad, zoom 2 studs (the wheel step). */
function bindCameraControls(){
  const box=document.getElementById('cameraControls');
  if (!box) return;
  const actions={
    tiltUp:  ()=>{ cam.pitch=Math.max(-1.25, cam.pitch-0.12); },
    tiltDown:()=>{ cam.pitch=Math.min( 1.25, cam.pitch+0.12); },
    zoomIn:  ()=>{ cam.distance=Math.max(3, cam.distance-2); },
    zoomOut: ()=>{ cam.distance=Math.min(60, cam.distance+2); }
  };
  box.addEventListener('mousedown', e=>{
    const img=e.target.closest&&e.target.closest('img[data-cam]');
    if (!img) return;
    e.preventDefault();
    const f=actions[img.dataset.cam];
    if (f) f();
  });
  box.addEventListener('dragstart', e=>e.preventDefault());
}

/* --------------------------- 2007 main loop --------------------------- */
const STEP=1/60;
let acc=0;
/* scratch vectors: avoid four Vector3 allocations per step/frame (pure GC
 * churn at 60 Hz) */
const _fdir=new THREE.Vector3(), _rdir=new THREE.Vector3();
const _camTarget=new THREE.Vector3(), _camBack=new THREE.Vector3(), _camFwd=new THREE.Vector3();
function loop(){
  requestAnimationFrame(loop);
  /* Nothing in the 3D world needs updating while the start page (which is
   * an opaque DOM overlay) is up: skip the step/render work entirely and
   * just discard elapsed time so joining does not run a catch-up burst. */
  if (!world || (loginEl && loginEl.style.display!=='none')){
    clock.getDelta(); acc=0; return;
  }
  const t0=performance.now();
  const dt=Math.min(0.05, clock.getDelta());
  acc+=dt;
  let n=0;
  try {
    while (acc>=STEP && n<4){ step(STEP); acc-=STEP; n++; }
  } catch (err) {
    console.error('[GoodBlox simulation tick]', err);
    acc=0; // discard the failed tick; keep the render loop alive for diagnosis/recovery
  }
  const t1=performance.now();
  if (canRender) {
    try { render(dt); }
    catch (err) { console.error('[GoodBlox render]', err); }
  }
  const t2=performance.now();
  perf.frames++;
  perf.stepMs+=t1-t0; perf.renderMs+=t2-t1;
  perf.lastStepMs=t1-t0; perf.lastRenderMs=t2-t1;
}

function step(dt){
  const keys=(input.keys)||new Set();
  const fwd=(keys.has('w')?1:0)-(keys.has('s')?1:0);
  const side=(keys.has('d')?1:0)-(keys.has('a')?1:0);
  input.jump=keys.has(' ');
  input.climbAxis=fwd;   /* on a ladder W climbs up, S climbs down */
  let t=performance.now();
  if (window.RBLXdyn&&window.RBLXdyn._ready) window.RBLXdyn.step(dt);   /* assembly physics */
  let t2=performance.now(); perf.dynMs+=t2-t; t=t2;
  if (character && controller){
    // camera-relative move basis: forward = (-sin yaw, 0, -cos yaw)
    const cy=Math.cos(cam.yaw), sy=Math.sin(cam.yaw);
    input.moveDir.copy(_fdir.set(-sy, 0, -cy)).multiplyScalar(fwd)
                .addScaledVector(_rdir.set(cy, 0, -sy), side);
    /* In multiplayer join mode, the host owns Humanoid physics. Do not
     * run a second local solver that can fight the host snapshots. */
    if (activeNetMode !== 'client') controller.step(dt, input);
    character.step(dt, input);
  }
  t2=performance.now(); perf.charMs+=t2-t; t=t2;
  if (tools){
    tools.update(dt, mouse, character);
  }
  t2=performance.now(); perf.toolsMs+=t2-t; t=t2;
  if (netgame){
    netgame.setMouse(mouse, camera);
    netgame.step(dt, input, character, controller);
  }
  t2=performance.now(); perf.toolsMs+=t2-t; t=t2;
  /* leftPressed is a per-tick edge (like Input.IsPressed): consume it each
   * step so a single click can't leak into later tool equips (the "gears
   * auto-fire on equip" bug) */
  mouse.leftPressed=false;
  if (sjobs){
    sjobs.step(dt);
    if (sjobs.character!==character) sjobs.setCharacter(character);
    t2=performance.now(); perf.sjobsMs+=t2-t; t=t2;
    luaTick(dt);
  }
  t2=performance.now(); perf.luaMs+=t2-t; t=t2;
  if (character) ui.health(character.health/character.maxHealth);
  perf.uiMs+=performance.now()-t;
}

function render(dt){
  const rt0=performance.now();
  const target=_camTarget;
  if (character && character.rigReady){
    const p=character.group.position;
    target.set(p.x, p.y+2.2, p.z);
    const cp=Math.cos(cam.pitch), sp2=Math.sin(cam.pitch);
    const back=_camBack.set(Math.sin(cam.yaw)*cp, sp2, Math.cos(cam.yaw)*cp);
    /* Classic camera boom: pull in before the view crosses solid geometry
     * instead of rendering through walls.  rayHit skips CanCollide=false
     * parts and is exact against each part's OBB. */
    let dist=cam.distance;
    if (world && world.rayHit && dist>0.01){
      const hit=world.rayHit(target, back, dist+0.4);
      if (hit) dist=Math.max(1.2, hit.distance-0.35);
    }
    camera.position.copy(target).addScaledVector(back, dist);
    camera.lookAt(target);
    // first person under 6 studs: hide the rig like the classic client
    const fp=dist<6;
    if (fp!==firstPerson){
      firstPerson=fp;
      character.group.visible=!fp;
    }
  } else if (world){
    const t=performance.now()*0.0001;
    camera.position.set(Math.cos(t)*60, 30, Math.sin(t)*60);
    camera.lookAt(0, 10, 0);
  }
  /* FMOD listener follows the camera (positional Sound instances) */
  if (window.Sounds && window.Sounds.setListener){
    camera.getWorldDirection(_camFwd);
    window.Sounds.setListener(camera.position, _camFwd, camera.up);
  }
  /* overhead tags are screen-space 2D text drawn after the camera pose is
   * final (FUN_005a59f0 projects Head+1.5 and draws, never a 3D sprite) */
  if (tagCtx && window.RBLXcharacter){
    const C=window.RBLXcharacter.Character;
    if (C && C.renderTags) C.renderTags(tagCtx, camera, window.innerWidth, window.innerHeight);
  }
  if (renderDebugCube){
    camera.getWorldDirection(_camFwd);
    renderDebugCube.position.copy(camera.position).addScaledVector(_camFwd, 7);
    renderDebugCube.quaternion.copy(camera.quaternion);
  }
  if (world && world.skyMesh) world.skyMesh.position.copy(camera.position);
  if (world && world.billboardCelestial) world.billboardCelestial(camera);
  const rt1=performance.now();
  if (world && world.frameUpdate) world.frameUpdate();   /* merged static batches */
  const rt2=performance.now();
  renderer.render(scene, camera);
  const rt3=performance.now();
  if (renderDebugPanel){
    let sceneMeshes=0, visibleMeshes=0, partObjects=0, attachedParts=0, visibleParts=0;
    scene.traverse(o=>{
      if (o.isMesh){ sceneMeshes++; if (o.visible) visibleMeshes++; }
    });
    if (world&&world.partLook){
      for (const look of world.partLook.values()){
        if (!look||!look.obj||look.destroyed) continue;
        partObjects++;
        if (look.obj.parent===scene) attachedParts++;
        if (look.obj.visible) visibleParts++;
      }
    }
    const info=renderer.info&&renderer.info.render?renderer.info.render:{};
    const cp=camera.position;
    renderDebugPanel.textContent=[
      'GOODBLOX RENDER DIAGNOSTICS',
      'Renderer: '+(renderer.constructor&&renderer.constructor.name||'unknown'),
      'World part records: '+partObjects,
      'Part meshes attached directly to scene: '+attachedParts,
      'Part meshes marked visible: '+visibleParts,
      'All scene meshes: '+sceneMeshes+' (visible '+visibleMeshes+')',
      'Scene children: '+scene.children.length,
      'Draw calls: '+(info.calls==null?'n/a':info.calls),
      'Triangles: '+(info.triangles==null?'n/a':info.triangles),
      'Camera: '+cp.x.toFixed(1)+', '+cp.y.toFixed(1)+', '+cp.z.toFixed(1),
      'GREEN WIREFRAME CUBE = renderer test',
      'Send a screenshot of this panel and the game view.'
    ].join('\\n');
  }
  perf.cameraMs+=rt1-rt0; perf.frameUpdateMs+=rt2-rt1; perf.drawMs+=rt3-rt2;
}

window.addEventListener('load', boot);
/* The relay lobby calls this after welcome. Host & Play enters the world;
 * a joiner loads the same static place and receives host snapshots. */
window.RBLXstartNetworkGame = async function (payload) {
  if (!payload || !payload.session) return;
  const params = new URLSearchParams(window.location.search);
  const gameId = params.get('game');
  if (gameId && !gameId.startsWith('builtin:')) {
    const response = await fetch('/api/games/' + encodeURIComponent(gameId) + '/content',
      { credentials: 'same-origin', cache: 'no-store' });
    if (!response.ok) throw new Error('Could not download this community game (HTTP ' + response.status + ').');
    const placeXml = await response.text();
    if (!placeXml || !/<roblox[\s>]/i.test(placeXml)) throw new Error('The uploaded game file is not valid XML place data.');
    await joinPlace(payload.session.place, placeXml, payload);
    return;
  }
  await joinPlace(payload.session.place, null, payload);
};
/* Outage handling is deliberately separate from the Exit action.
 * A Wi-Fi/server outage gets a 30-second grace period; Exit never waits. */
let outageTimer = null;
let outageDeadline = 0;
let outagePanel = null;

function clearOutageCountdown(){
  if (outageTimer !== null) {
    clearInterval(outageTimer);
    outageTimer = null;
  }
  outageDeadline = 0;
  if (outagePanel && outagePanel.parentNode) outagePanel.parentNode.removeChild(outagePanel);
  outagePanel = null;
}

function scheduleDisconnectRedirect(reason){
  if (outageTimer !== null) return;
  outageDeadline = Date.now() + 30000;

  outagePanel = document.createElement('div');
  outagePanel.id = 'goodbloxConnectionCountdown';
  outagePanel.setAttribute('role', 'alert');
  outagePanel.style.cssText =
    'position:fixed;z-index:2147483647;inset:0;display:flex;align-items:center;' +
    'justify-content:center;background:rgba(0,0,0,.72);font:16px Arial,sans-serif;color:#111;';
  const card = document.createElement('div');
  card.style.cssText =
    'width:min(420px,calc(100vw - 40px));box-sizing:border-box;padding:24px;' +
    'background:#fff;border:2px solid #222;border-radius:8px;text-align:center;' +
    'box-shadow:0 8px 32px rgba(0,0,0,.35);';
  const heading = document.createElement('div');
  heading.style.cssText = 'font-size:20px;font-weight:700;margin-bottom:10px;';
  heading.textContent = 'Connection lost';
  const detail = document.createElement('div');
  detail.id = 'goodbloxConnectionCountdownText';
  detail.style.cssText = 'line-height:1.5;';
  card.append(heading, detail);
  outagePanel.appendChild(card);
  document.body.appendChild(outagePanel);

  const update = () => {
    const seconds = Math.max(0, Math.ceil((outageDeadline - Date.now()) / 1000));
    detail.textContent = (reason === 'hostLeft'
      ? 'The host or server disconnected.'
      : 'Your Wi-Fi connection or game server is unavailable.') +
      ' Returning to Games in ' + seconds + ' seconds.';
    if (seconds <= 0) {
      clearOutageCountdown();
      window.location.replace('https://goodblox.xyz.ci/Games.html');
    }
  };
  update();
  outageTimer = setInterval(update, 250);
}
window.__scheduleDisconnectRedirect = scheduleDisconnectRedirect;

window.addEventListener('offline', () => {
  if (world) scheduleDisconnectRedirect('offline');
});
window.addEventListener('online', () => {
  /* Cancel only if the multiplayer session has not already closed. */
  if (netgame && netgame.active) clearOutageCountdown();
});

window.__leaveGame = () => {
  clearOutageCountdown();
  if (netgame) {
    try { netgame.dispose(); } catch (err) {
      console.warn('[GoodBlox exit cleanup]', err);
    }
    netgame = null;
  }
  activeNetMode = null;
  window.location.replace('https://goodblox.xyz.ci/Games.html');
};
})();
