/* 专业监控工具连接器 1.4.10 -- automatic local bridge, no codes, no remote code and no cookies. */
"use strict";
importScripts('extractor.js');
const DEFAULT_PORT = 17831;
const PROTOCOL = 1;
const CONNECTOR_BUILD = '20261125';  // 构建号：同一版本号的不同构建靠它区分（桌面端按构建号比对）。
let socket = null, pingTimer = null, reconnectTimer = null;
let connecting = false, pairedReady = false;
// rev120 1.4.9: concurrent collect tasks, one per tab. Keyed by job_id;
// maxSlots comes from the desktop in each collect message (1..5, default 3).
const tasks = new Map();
let maxSlots = 3;
let generation = 0, initPromise = null;
let portCursor=0, failures=0, duplicateRetries=0;
let configQueue=Promise.resolve();
const sleep = ms => new Promise(resolve => setTimeout(resolve,ms));
const tr = {
  offline:'\u81ea\u52a8\u68c0\u6d4b\u4e2d\uff0c\u8bf7\u6253\u5f00\u914d\u5957\u7684\u684c\u9762\u8f6f\u4ef6',
  connected:'\u5df2\u81ea\u52a8\u8fde\u63a5\uff0c\u7b49\u5f85\u4f60\u5728\u8f6f\u4ef6\u4e2d\u542f\u52a8\u5de1\u68c0',
  disconnected:'\u5df2\u6682\u505c\u8fde\u63a5\uff0c\u70b9\u51fb\u201c\u6062\u590d\u8fde\u63a5\u201d\u53ef\u7ee7\u7eed'
};

async function state(extra) {
  await chrome.storage.local.set({status:{...extra,at:Date.now()}});
}
// Toolbar state: a single full-bleed icon (logo centered) plus Chrome's native
// badge, same approach as the earlier connector that displayed correctly.
//   离 offline: not connected / paused / connection error (popup text keeps the reason)
//   闲 idle:    connected and waiting for an inspection to start
//   执 busy:    a collect task is running
const TOOLBAR_BADGE = {
  offline: {text:'\u79bb', color:'#66758D'},
  idle:    {text:'\u95f2', color:'#20A58F'},
  busy:    {text:'\u6267', color:'#5B5FEF'}
};
async function setToolbarState(state) {
  try {
    const b = TOOLBAR_BADGE[state] || TOOLBAR_BADGE.offline;
    await chrome.action.setBadgeText({text:b.text});
    await chrome.action.setBadgeBackgroundColor({color:b.color});
    if (chrome.action.setBadgeTextColor) await chrome.action.setBadgeTextColor({color:'#FFFFFF'});
  } catch (_) {}
}
function send(message) {
  if(socket?.readyState===WebSocket.OPEN)socket.send(JSON.stringify(message));
}
async function identity(cfg) {
  const p=await chrome.runtime.getPlatformInfo();
  let brand='Chromium',version=(navigator.userAgent.match(/(?:Chrome|Chromium)\/([\d.]+)/)||[])[1]||'';
  try {
    const data=await navigator.userAgentData.getHighEntropyValues(['fullVersionList']);
    const found=data.fullVersionList.find(x=>x.brand==='Google Chrome') || data.fullVersionList.find(x=>x.brand==='Chromium');
    if(found){brand=found.brand;version=found.version;}
  } catch (_) {}
  return {profile_name:cfg.profile_name||('Chrome '+cfg.instance_id.slice(0,6)), profile_directory:cfg.profile_directory||'',
    profile_path:cfg.profile_path||'', channel_label:cfg.channel_label||'',
    browser_brand:brand,browser_version:version,os:p.os,arch:p.arch,
    extension_version:chrome.runtime.getManifest().version,
    build:CONNECTOR_BUILD};
}
function newToken() {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)),b=>b.toString(16).padStart(2,'0')).join('');
}
function modifyConfig(change) {
  const op=configQueue.then(async()=> {
    const old=(await chrome.storage.local.get(['config'])).config||{};
    let cfg={...old};
    if(!cfg.auto_connect_schema) {
      // A never-paired old install defaulted to disabled. Migrate that case to auto on.
      // Respect a previously connected user's explicit pause.
      cfg.enabled=cfg.token?cfg.enabled!==false:true;
      cfg.auto_connect_schema=1;
    }
    if(!cfg.instance_id)cfg.instance_id=crypto.randomUUID();
    if(!cfg.token)cfg.token=newToken();
    if(change)cfg=change(cfg);
    if(JSON.stringify(cfg)!==JSON.stringify(old))await chrome.storage.local.set({config:cfg});
    return cfg;
  });
  configQueue=op.catch(()=>{});return op;
}
async function config(){return modifyConfig(null);}


// The owned-tab map is read-modify-write in storage.session; with several
// tasks running at once the updates must queue, or one task's tab entry can
// be lost and its tab never closed.
let ownedQueue=Promise.resolve();
function withOwned(fn){ const op=ownedQueue.then(fn); ownedQueue=op.catch(()=>{}); return op; }
async function registerOwnedTab(tabId, jobId) {
  return withOwned(async()=>{
    const owned=(await chrome.storage.session.get('owned')).owned||{};
    owned[String(tabId)]=jobId;
    await chrome.storage.session.set({owned});
  });
}
async function closeOwnTab(tabId, jobId) {
  // A tab ID is saved before collection. Never query or close the user's ordinary tabs.
  if(!Number.isInteger(tabId))return;
  return withOwned(async()=>{
    try {
      const stored=(await chrome.storage.session.get('owned')).owned||{};
      if(stored[String(tabId)]!==jobId)return;
      try {await chrome.tabs.remove(tabId);} catch (_) {}
      delete stored[String(tabId)];await chrome.storage.session.set({owned:stored});
    } catch (_) {}
  });
}
async function abortTask(jobId) {
  const task=tasks.get(jobId);
  if(task){task.cancelled=true;await closeOwnTab(task.tabId,task.job_id);}
}
async function abortAllTasks() {
  for(const task of [...tasks.values()]){task.cancelled=true;await closeOwnTab(task.tabId,task.job_id);}
}
async function recoverOwnedTabs() {
  const owned=(await chrome.storage.session.get('owned')).owned||{};
  for(const [id,job] of Object.entries(owned))await closeOwnTab(Number(id),job);
}
function check(task) {
  if(task.cancelled || task.generation!==generation || !pairedReady)throw new Error('Task cancelled or connector disconnected');
  if(Date.now()>task.deadline)throw new Error('Facebook task exceeded its time limit');
}
async function waitForTab(task) {
  while(true) {
    check(task);
    const tab=await chrome.tabs.get(task.tabId);
    if(tab.status==='complete')break;
    await sleep(250);
  }
  await sleep(2200);check(task);
}
async function extract(task,posts) {
  check(task);
  const entries=await chrome.scripting.executeScript({target:{tabId:task.tabId},func:extractPageDom,args:[task.page_id,posts]});
  const result=entries?.[0]?.result;
  if(!result || result.page_id!==task.page_id)throw new Error('Page extraction returned an invalid identity');
  return result;
}
async function load(task,url) {
  check(task);await chrome.tabs.update(task.tabId,{url});await waitForTab(task);
}
function usableName(rows) {
  // A notification-count title such as "(20+) Facebook" is not a name:
  // strip the count prefix and a trailing brand suffix before judging.
  const clean = t => String(t || '').replace(/^\s*[\(\uFF08]\d+\+?[\)\uFF09]\s*/, '')
    .replace(/\s*[|\-\u2013\u2014\u00b7]\s*Facebook\s*$/i, '').trim();
  return (rows||[]).some(r => {
    const text = clean(r.text);
    return text && !/^(?:facebook|log in|login|sign up|[0-9]+|(?:page|profile|\u4e3b\u9875)\s*[0-9]+)/i.test(text) &&
      !/(?:followers?|following|likes?|\u7c89\u4e1d|\u5173\u6ce8|\u767b\u5f55|\u6ce8\u518c)/i.test(text);
  });
}
function allowedImage(url) {
  try {
    const u=new URL(url);return u.protocol==='https:' && !u.username && !u.password &&
      (u.hostname.endsWith('.fbcdn.net') || u.hostname==='fbcdn.net' || u.hostname.endsWith('.fbsbx.com'));
  } catch (_) {return false;}
}
// Avatar target: the original picture, up to 1290px (the largest size
// Facebook serves for these pictures). A small picture is never upscaled:
// the canvas edge is min(1290, the bitmap's shortest side).
// __AVATAR_URLS_BEGIN__
const AVATAR_TARGET_PX=1290;
const AVATAR_SIZE_STEPS=[1290,960,480];
function biggerAvatarUrls(url) {
  const m=String(url||'').match(/\/[ps](\d+)x\d+\//);
  if(!m)return [String(url)];
  const cur=parseInt(m[1],10);
  const out=[];
  for(const size of AVATAR_SIZE_STEPS) {
    if(size>cur)out.push(String(url).replace(/\/[ps]\d+x\d+\//,'/p'+size+'x'+size+'/'));
  }
  out.push(String(url));
  return out;
}
// __AVATAR_URLS_END__
async function avatarData(candidates,task) {
  for(const candidate of (candidates||[]).slice(0,3)) {
    check(task);
    if(!allowedImage(candidate.url))continue;
    for(const url of biggerAvatarUrls(candidate.url)) {
    try {
      const response=await fetch(url,{credentials:'omit',referrerPolicy:'no-referrer',signal:AbortSignal.timeout(7000)});
      if(!response.ok || !/^image\//i.test(response.headers.get('content-type')||''))continue;
      if(Number(response.headers.get('content-length')||0)>2000000)continue;
      const reader=response.body.getReader();let size=0;const chunks=[];
      while(true){const {done,value}=await reader.read();if(done)break;size+=value.length;
        if(size>2000000){await reader.cancel();throw new Error('Avatar exceeds byte limit');}chunks.push(value);}
      const blob=new Blob(chunks,{type:response.headers.get('content-type')});
      const bitmap=await createImageBitmap(blob);
      if(Math.min(bitmap.width,bitmap.height)<32 || Math.max(bitmap.width,bitmap.height)/Math.min(bitmap.width,bitmap.height)>1.55 || bitmap.width*bitmap.height>24000000){bitmap.close();continue;}
      const edge=Math.min(AVATAR_TARGET_PX,bitmap.width,bitmap.height);
      const canvas=new OffscreenCanvas(edge,edge),ctx=canvas.getContext('2d');
      ctx.drawImage(bitmap,(bitmap.width-edge)/2,(bitmap.height-edge)/2,edge,edge,0,0,edge,edge);bitmap.close();
      const png=await canvas.convertToBlob({type:'image/png'});
      const bytes=new Uint8Array(await png.arrayBuffer());
      if(bytes.length>200000)continue;
      let binary='';for(const byte of bytes)binary+=String.fromCharCode(byte);
      return 'data:image/png;base64,'+btoa(binary);
    } catch (_) {}
    }
  }
  return '';
}

async function hoverPostTooltips(task, urls) {
  // Best effort: a page that ignores synthetic hover events yields no
  // tooltip text, and collection continues exactly as before.
  const found = [];
  let checked = 0;
  for (const url of urls) {
    check(task);
    checked++;
    try {
      const entries = await chrome.scripting.executeScript({target:{tabId:task.tabId}, func:hoverPostTooltip, args:[url]});
      for (const text of (entries?.[0]?.result || [])) {
        if (typeof text === 'string' && text.trim()) {
          found.push({raw:text.trim().slice(0, 180), authored:true, url, source:'主页贴文悬停提示'});
        }
      }
    } catch (_) {}
  }
  return {checked, found};
}

async function collect(message) {
  if(!pairedReady)return;
  if(!/^[0-9]{5,25}$/.test(message.page_id||'') || !/^[a-f0-9]{32}$/.test(message.job_id||'') ||
      !['monitor','metadata'].includes(message.purpose))return;
  // Slots come from the desktop (the user setting, 1..5, default 3). The
  // same job is never run twice; when every slot is busy the desktop is
  // told so and hands the page to another browser.
  const slots=Math.min(5,Math.max(1,parseInt(message.slots,10)||3));
  maxSlots=slots;
  if(tasks.has(message.job_id))return;
  if(tasks.size>=maxSlots) {
    send({type:'result',job_id:message.job_id,payload:{page_id:message.page_id,error:'Connector busy: all slots in use'}});return;
  }
  const task={...message,generation,cancelled:false,tabId:null,
    deadline:Date.now()+Math.min(110000,Math.max(5000,Number(message.timeout_ms)||100000))};
  tasks.set(task.job_id,task);
  let payload={page_id:task.page_id};
  try {
    await state({text:'\u5de1\u68c0 '+task.page_id,connected:true});await setToolbarState('busy');
    // Fail instead of opening a new visible browser window without the user's consent.
    // rev121 1.4.10: report what this Chrome profile actually sees, so a
    // "webpage is open but nothing is read" report can be pinned down instead
    // of guessed at. A window in another Chrome profile does not count here
    // (each profile runs its own connector); neither does a popup, app or
    // incognito window. windowTypes must be listed explicitly: with it unset
    // Chrome only returns normal+popup windows, hiding app/devtools ones.
    const allWindows=await chrome.windows.getAll({windowTypes:['normal','popup','panel','app','devtools']});
    const _n=(type)=>allWindows.filter(w=>w.type===type).length;
    const _normalWindows=allWindows.filter(w=>w.type==='normal'&&!w.incognito);
    const normal=_normalWindows.find(w=>w.focused)||_normalWindows[0];
    if(!normal)throw new Error('Open a normal window in this Chrome Profile before inspecting [实际窗口：普通'+_normalWindows.length+'个，无痕普通'+(_n('normal')-_normalWindows.length)+'个，弹窗'+_n('popup')+'个，应用'+_n('app')+'个，其他'+(allWindows.length-_n('normal')-_n('popup')-_n('app'))+'个，共'+allWindows.length+'个]');
    const tab=await chrome.tabs.create({windowId:normal.id,url:'https://www.facebook.com/'+task.page_id,active:false});
    task.tabId=tab.id;
    await registerOwnedTab(tab.id,task.job_id);
    await waitForTab(task);
    payload={...payload,...await extract(task,!!task.posts)};
    if(payload.error)throw new Error(payload.error);
    if(task.growth && !payload.follower_text){await sleep(1000);payload={...payload,...await extract(task,!!task.posts)};}
    // The title is readable before the SPA renders the page identity, so a
    // first extraction can return only a generic title. One re-extract
    // after a short wait lets the h1/profile name arrive (same pattern as
    // the follower-text retry above); check() enforces the deadline.
    if(!usableName(payload.name_candidates)){await sleep(1000);payload={...payload,...await extract(task,!!task.posts)};}
    if(task.posts) {
      const postCandidates=[...(payload.post_candidates||[])];
      for(let i=0;i<2;i++) {
        check(task);await chrome.scripting.executeScript({target:{tabId:task.tabId},func:()=>{window.scrollBy(0,650);}});
        await sleep(750);const p=await extract(task,true);
        postCandidates.push(...(p.post_candidates||[]));
      }
      // Exact timestamps live one hover away ("2026年11月3日周二13:48");
      // labels alone only give hour/day precision. Hover the newest
      // authored permalinks; hover results go first so the 160 cap
      // cannot drop them.
      const hoverUrls=[...new Set(postCandidates.filter(c=>c && c.authored && c.url).map(c=>c.url))].slice(0,3);
      const hover=await hoverPostTooltips(task,hoverUrls);
      payload.hover_checked=hover.checked;
      payload.hover_found=hover.found.length;
      payload.post_candidates=[...hover.found, ...postCandidates].slice(0,160);
    }
    payload.avatar_data=await avatarData(payload.avatar_candidates,task);
    if(!usableName(payload.name_candidates)) {
      for(const url of ['https://www.facebook.com/profile.php?id='+task.page_id,'https://www.facebook.com/'+task.page_id+'/about']) {
        try {
          await load(task,url);const more=await extract(task,false);
          if(more.error)continue;
          payload.name_candidates=[...(payload.name_candidates||[]),...(more.name_candidates||[])].slice(0,160);
          if(!payload.avatar_data)payload.avatar_data=await avatarData(more.avatar_candidates,task);
          if(usableName(more.name_candidates))break;
        } catch(err){check(task);}
      }
    }
    delete payload.avatar_candidates; // Only the bounded PNG leaves this extension, not arbitrary CDN requests.
    payload.observed_at=Date.now()/1000;
  } catch(err) {payload.error=String(err.message||err).slice(0,350);}
  finally {
    await closeOwnTab(task.tabId,task.job_id);
    if(!task.cancelled && task.generation===generation && pairedReady)send({type:'result',job_id:task.job_id,payload});
    tasks.delete(task.job_id);
    if(pairedReady){
      if(tasks.size){await setToolbarState('busy');}
      else {await setToolbarState('idle');await state({text:tr.connected,connected:true});}
    }
  }
}

function candidatePorts(cfg) {
  return [...new Set([cfg.last_port,DEFAULT_PORT,...Array.from({length:9},(_,i)=>DEFAULT_PORT+i+1),cfg.port]
    .map(Number).filter(p=>Number.isInteger(p)&&p>=1024&&p<=65535))];
}
function scheduleReconnect(gen, delay) {
  if(gen!==generation)return;
  clearTimeout(reconnectTimer);
  reconnectTimer=setTimeout(()=>connect().catch(reportError),delay);
}
async function reportError(err) {
  connecting=false;
  await state({text:String(err.message||err),connected:false,error:true});
}
async function connect() {
  if(connecting || socket?.readyState===WebSocket.OPEN)return;
  connecting=true;
  const gen=++generation;
  let cfg;
  try {cfg=await config();} catch(err) {connecting=false;throw err;}
  if(gen!==generation)return;
  if(!cfg.enabled){connecting=false;await setToolbarState('offline');return;}
  const ports=candidatePorts(cfg),port=ports[portCursor%ports.length];
  let ws;
  try {ws=new WebSocket('ws://127.0.0.1:'+port+'/connector/v1');}
  catch(err){connecting=false;scheduleReconnect(gen,5000);throw err;}
  socket=ws;
  let wasReady=false,lastRx=Date.now(),delayOverride=0;
  const attemptTimeout=setTimeout(()=>{if(gen===generation&&!pairedReady)ws.close();},3500);
  state({text:tr.offline,connected:false,port,auto:true}).catch(()=>{});
  ws.onopen=async()=> {
    if(gen!==generation)return;
    try {
      const data={protocol:PROTOCOL,product:'PageOperationsMonitor',instance_id:cfg.instance_id,
        identity:await identity(cfg),type:'auto_hello',token:cfg.token};
      if(gen===generation && socket===ws && ws.readyState===WebSocket.OPEN)ws.send(JSON.stringify(data));
    } catch(err){await reportError(err);ws.close();}
  };
  ws.onmessage=async event=> {
    if(gen!==generation)return;
    try {
      if(typeof event.data!=='string'||event.data.length>1048576)throw new Error('Message exceeds limit');
      const msg=JSON.parse(event.data);lastRx=Date.now();
      if(msg.type==='ready') {
        if(msg.protocol!==PROTOCOL || msg.instance_id!==cfg.instance_id || msg.product!=='PageOperationsMonitor' || msg.connection_mode!=='auto') {
          await state({text:'\u8bf7\u9000\u51fa\u65e7\u7248\u8f6f\u4ef6\uff0c\u6253\u5f00\u672c\u6b21\u914d\u5957\u7684\u81ea\u52a8\u8fde\u63a5\u7248',connected:false,error:true});ws.close();return;
        }
        clearTimeout(attemptTimeout);
        pairedReady=true;wasReady=true;connecting=false;failures=0;duplicateRetries=0;portCursor=0;
        await modifyConfig(c=>({...c,last_port:port}));
        if(gen!==generation)return;
        clearInterval(pingTimer);
        pingTimer=setInterval(()=> {
          if(Date.now()-lastRx>65000){ws.close();return;}
          send({type:'ping'});
        },20000);
        await setToolbarState('idle');await state({text:tr.connected,connected:true,port,auto:true});
      } else if(msg.type==='error') {
        const messages={
          BLOCKED:'\u8be5\u6d4f\u89c8\u5668\u5df2\u5728\u8f6f\u4ef6\u4e2d\u505c\u7528\uff0c\u8bf7\u5141\u8bb8\u540e\u6062\u590d\u8fde\u63a5',
          AUTH_MISMATCH:'\u8fde\u63a5\u8eab\u4efd\u4e0d\u5339\u914d\uff0c\u8bf7\u5728\u63d2\u4ef6\u8bbe\u7f6e\u4e2d\u70b9\u51fb\u201c\u91cd\u5efa\u8fde\u63a5\u8eab\u4efd\u201d',
          UPGRADE_REQUIRED:'\u8bf7\u9000\u51fa\u65e7\u7248\u8f6f\u4ef6\u5e76\u542f\u52a8\u914d\u5957\u7684\u81ea\u52a8\u8fde\u63a5\u7248',
          INSTANCE_IN_USE:'\u6b63\u5728\u533a\u5206\u590d\u5236\u7684\u6d4f\u89c8\u5668\u8eab\u4efd',
          LIMIT:'\u672c\u673a\u5df2\u4fdd\u5b58\u7684\u6d4f\u89c8\u5668\u8fde\u63a5\u8fbe\u5230\u4e0a\u9650'
        };
        if(msg.code==='INSTANCE_IN_USE') {
          duplicateRetries++;
          if(duplicateRetries>=2) {
            await modifyConfig(c=>({...c,instance_id:crypto.randomUUID(),token:newToken()}));
            duplicateRetries=0;
          }
          delayOverride=2200;
        } else if(['BLOCKED','AUTH_MISMATCH','LIMIT'].includes(msg.code)) {
          await modifyConfig(c=>({...c,enabled:false}));
        }
        await state({text:messages[msg.code]||('\u8fde\u63a5\u6682\u672a\u6210\u529f\uff1a'+String(msg.message||'')),connected:false,error:true});
        await setToolbarState('offline');ws.close();
      } else if(!pairedReady) {
        ws.close();
      } else if(msg.type==='ping')send({type:'pong'});
      else if(msg.type==='pong'){}
      else if(msg.type==='collect')collect(msg);
      else if(msg.type==='cancel') {await abortTask(msg.job_id);}
      else if(msg.type==='identify') {
        await setToolbarState('idle');
        await state({text:'这是当前选中的浏览器连接器',connected:true,port,auto:true});
        setTimeout(async()=>{if(pairedReady){await setToolbarState('idle');await state({text:tr.connected,connected:true,port,auto:true});}},5000);
      } else if(msg.type==='revoked') {
        await modifyConfig(c=>({...c,enabled:false}));
        await state({text:'\u8f6f\u4ef6\u5df2\u505c\u7528\u6b64\u8fde\u63a5',connected:false,error:true});ws.close();
      }
    } catch(err) {
      await state({text:String(err.message||err),connected:false,error:true});ws.close();
    }
  };
  ws.onerror=()=>{};
  ws.onclose=async()=> {
    clearTimeout(attemptTimeout);
    if(gen!==generation)return;
    pairedReady=false;connecting=false;clearInterval(pingTimer);socket=null;
    await abortAllTasks();
    if(gen!==generation)return;
    await setToolbarState('offline');
    const st=(await chrome.storage.local.get('status')).status;
    if(!st?.error)await state({text:tr.offline,connected:false,auto:true});
    const latest=await config();
    if(gen!==generation||!latest.enabled)return;
    if(wasReady){portCursor=0;failures=0;scheduleReconnect(gen,1500);return;}
    if(!delayOverride){portCursor++;failures++;}
    const delay=delayOverride || (failures>=ports.length?5000:120);
    if(failures>=ports.length)failures=0;
    scheduleReconnect(gen,delay);
  };
}

async function disconnect(disable=true) {
  if(disable)await modifyConfig(c=>({...c,enabled:false}));
  generation++;pairedReady=false;connecting=false;clearTimeout(reconnectTimer);clearInterval(pingTimer);
  await abortAllTasks();
  if(socket)socket.close();socket=null;
  await setToolbarState('offline');await state({text:tr.disconnected,connected:false});
}
chrome.runtime.onMessage.addListener((msg,sender,reply)=> {
  if(sender.id!==chrome.runtime.id || !sender.url?.startsWith(chrome.runtime.getURL('')))return false;
  (async()=> {
    if(msg.type==='save') {
      if(tasks.size)throw new Error('\u8bf7\u7b49\u5f85\u5f53\u524d\u4e3b\u9875\u5de1\u68c0\u5b8c\u6210\u540e\u4fee\u6539\u5907\u6ce8');
      const v=msg.config||{},allowed={};
      const limits={profile_name:80,profile_directory:100,profile_path:800,channel_label:100};
      for(const [key,limit] of Object.entries(limits)) {
        if(!Object.prototype.hasOwnProperty.call(v,key))continue;
        const value=String(v[key]??'').trim();
        if(value.length>limit||/[\x00-\x1f]/.test(value))throw new Error('Invalid identity field: '+key);
        allowed[key]=value;
      }
      if(allowed.profile_directory&&!/^(?:Default|Profile [0-9]{1,6})$/.test(allowed.profile_directory))throw new Error('Profile directory: Default / Profile 201');
      if(allowed.profile_path) {
        if(!/^(?:[a-zA-Z]:[\\/]|\/)/.test(allowed.profile_path))throw new Error('\u8def\u5f84\u9700\u4e3a\u5b8c\u6574\u7edd\u5bf9\u8def\u5f84');
        const tail=allowed.profile_path.replace(/[\\/]+$/,'').split(/[\\/]/).at(-1);
        if(!/^(?:Default|Profile [0-9]{1,6})$/.test(tail)||allowed.profile_directory&&tail!==allowed.profile_directory)throw new Error('\u8def\u5f84\u4e0e Profile \u76ee\u5f55\u4e0d\u4e00\u81f4');
      }
      await disconnect(false);await modifyConfig(c=>({...c,...allowed}));
      await connect();return {ok:true};
    }
    if(msg.type==='disconnect'){await disconnect();return {ok:true};}
    if(msg.type==='reconnect') {
      await disconnect(false);await modifyConfig(c=>({...c,enabled:true}));
      portCursor=0;failures=0;await connect();return {ok:true};
    }
    if(msg.type==='reset') {
      await disconnect(false);
      await modifyConfig(c=>({...c,instance_id:crypto.randomUUID(),token:newToken(),enabled:true}));
      portCursor=0;failures=0;await connect();return {ok:true};
    }
    if(msg.type==='status') {
      const cfg=await config();const {token,...safe}=cfg;
      return {config:safe,status:(await chrome.storage.local.get('status')).status};
    }
    return {ok:false,error:'Unsupported request'};
  })().then(reply).catch(err=>reply({ok:false,error:String(err.message||err)}));
  return true;
});
chrome.alarms.onAlarm.addListener(alarm=>{if(alarm.name==='pom-reconnect')connect().catch(reportError);});
chrome.runtime.onStartup.addListener(()=>init().then(()=>connect()).catch(reportError));
chrome.runtime.onInstalled.addListener(()=>init().catch(reportError));
async function init() {
  if(initPromise)return initPromise;
  initPromise=initialize();return initPromise;
}
async function initialize() {
  await chrome.storage.local.setAccessLevel({accessLevel:'TRUSTED_CONTEXTS'});
  await chrome.alarms.create('pom-reconnect',{periodInMinutes:0.5});
  await recoverOwnedTabs();await config();await setToolbarState('offline');await connect();
}
init().catch(reportError);
