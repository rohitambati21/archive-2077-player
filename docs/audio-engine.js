/* Two native streaming decks. DSP is opt-in; UI animation never gates audio. */
(()=>{
 'use strict';
 const ENGINE_BUILD=new URL(document.currentScript.src).searchParams.get('build')||'local';
 const T=ArchiveAudioTools,C=ArchiveAudioCache,clamp=(n,a,b)=>Math.min(b,Math.max(a,n));
 const MIME={mp3:'audio/mpeg',m4a:'audio/mp4',aac:'audio/aac',wav:'audio/wav',flac:'audio/flac'};
 const defaults={leveling:false,headroom:false,crossfade:false,fadeSeconds:4,smartCache:false,cacheNext:3,cacheMiB:512,volume:1};
 let settings={...defaults};try{settings={...defaults,...JSON.parse(localStorage.getItem('archive2077.audio.v1')||'{}')};}catch{}
 settings.fadeSeconds=clamp(Number(settings.fadeSeconds)||4,1,12);settings.cacheNext=clamp(Number(settings.cacheNext)||3,1,10);settings.cacheMiB=clamp(Number(settings.cacheMiB)||512,128,2048);settings.volume=clamp(Number(settings.volume)||0,0,1);
 const hashMemo=new WeakMap(),metaMemo=new WeakMap(),jobs=new Map();let worker=null,serial=0,hashQueue=Promise.resolve();
 try{const script=new URL(document.currentScript.src);worker=new Worker(new URL('./audio-worker.js'+script.search,script));worker.onmessage=e=>{const j=jobs.get(e.data.id);if(j){jobs.delete(e.data.id);e.data.error?j.reject(Error(e.data.error)):j.resolve(e.data.hash);}};worker.onerror=()=>{for(const j of jobs.values())j.reject(Error('Audio integrity worker stopped. Retry the track.'));jobs.clear();worker.terminate();worker=null;};}catch{}
 function hashFile(file){if(!hashMemo.has(file)){const job=()=>worker?new Promise((resolve,reject)=>{const id=++serial;jobs.set(id,{resolve,reject});worker.postMessage({id,file});}):T.hashBlob(file);const p=hashQueue.then(job,job);hashQueue=p.catch(()=>{});hashMemo.set(file,p);p.catch(()=>hashMemo.delete(file));}return hashMemo.get(file);}
 function inspect(file){if(!metaMemo.has(file))metaMemo.set(file,T.inspect(file));return metaMemo.get(file);}
 function bounded(promise,ms,message){let timer;return Promise.race([Promise.resolve(promise),new Promise((_,reject)=>{timer=setTimeout(()=>reject(new DOMException(message,'TimeoutError')),ms);})]).finally(()=>clearTimeout(timer));}
 function emit(target,name,detail={}){target.dispatchEvent(new CustomEvent(name,{detail}));}
 class Engine extends EventTarget{
  constructor({resolve,next,onInvalid}={}){
   super();this.resolve=resolve;this.next=next;this.onInvalid=onInvalid;this.settings=settings;this.decks=[];this.prepareTokens=[0,0];this.activeIndex=0;this.ticket=0;this.preloadToken=0;this.reserved=null;this.loading=false;this.wantPlaying=false;this.userPaused=true;this.fade=null;this.urlCount=0;this.sinkId='';this.muted=false;this.cacheGeneration=0;this.lastCacheTask=Promise.resolve();this.destroyed=false;this.context=null;this.contextRequestedRate=null;this.contextsCreated=0;this.fadeBlockedTrack=null;this.lastFadeFailure=null;
   this.decks=[this.makeDeck(document.querySelector('#archive-audio'),0),this.makeDeck(null,1)];
   this.visibility=()=>{if(document.hidden)this.completeOutputRefresh();else{this.recover();this.tick();}};this.pageshow=()=>this.recover();this.devicechange=()=>{emit(this,'devices');this.recover();};
   document.addEventListener('visibilitychange',this.visibility);window.addEventListener('pageshow',this.pageshow);navigator.mediaDevices?.addEventListener('devicechange',this.devicechange);
   this.timer=setInterval(()=>this.tick(),500);try{if(navigator.audioSession)navigator.audioSession.type='playback';}catch{}
  }
  get audio(){return this.decks[this.activeIndex].el;}
  get active(){return this.decks[this.activeIndex];}
  get standby(){return this.decks[1-this.activeIndex];}
  get direct(){return !this.settings.leveling&&!this.settings.headroom&&!this.settings.crossfade;}
  makeDeck(el,index){el=el||document.createElement('audio');if(!el.isConnected){el.hidden=true;document.body.append(el);}el.id=index===0?'archive-audio':'archive-audio-b';el.preload='metadata';el.playsInline=true;el.setAttribute('playsinline','');el.playbackRate=1;el.defaultPlaybackRate=1;for(const key of ['preservesPitch','webkitPreservesPitch','mozPreservesPitch'])if(key in el)el[key]=false;const d={el,index,generation:0,url:null,object:false,track:null,metadata:null,context:null,source:null,gain:null,envelope:1,handlers:[],loaded:false};
   const on=(name,fn)=>{el.addEventListener(name,fn);d.handlers.push([name,fn]);};
   for(const name of ['playing','pause','waiting','timeupdate','loadedmetadata','durationchange','seeked','volumechange'])on(name,()=>{if(d!==this.active)return;if((name==='pause'&&!el.paused)||(name==='playing'&&el.paused))return;if(name==='playing'){this.wantPlaying=true;this.userPaused=false;}if(name==='pause'&&!el.ended&&!this.loading&&!this.fade&&!document.hidden&&d.context?.state!=='interrupted'){this.wantPlaying=false;this.userPaused=true;}emit(this,name,{track:d.track});if(['timeupdate','loadedmetadata','durationchange','seeked'].includes(name))this.tick();});
   on('ended',()=>{if(d!==this.active)return;if(this.fade?.starting){this.abortFade();if(this.wantPlaying&&!this.userPaused)this.advance();return;}if(this.fade){this.finishFade();return;}if(this.wantPlaying&&!this.userPaused)this.advance();});
   on('error',()=>{if(d!==this.active||this.loading||!d.track)return;this.wantPlaying=false;emit(this,'failure',{error:Error('The browser could not decode this source. The file may use an unsupported codec or be incomplete.')});});
   this.applyVolume(d);return d;
  }
  // One context is unlocked by the enabling tap and reused for both decks.
  ensureContext(sampleRate){
   if(this.context&&this.context.state!=='closed')return this.context;
   const AC=window.AudioContext||window.webkitAudioContext;
   if(!AC)throw Error('Optional gain/crossfade is unavailable in this browser. Use Direct mode.');
   const requested=sampleRate||this.active.metadata?.sampleRate||this.active.track?.technical.sampleRate;
   try{this.context=new AC({latencyHint:'playback',...(requested?{sampleRate:requested}:{})});}
   catch{this.context=new AC({latencyHint:'playback'});}
   this.contextRequestedRate=requested||null;this.contextsCreated++;return this.context;
  }
  unlockFromGesture({force=false,sampleRate}={}){
   if(this.direct&&!force)return Promise.resolve();
   try{const context=this.ensureContext(sampleRate);if(context.state==='running')return Promise.resolve();
    // resume() is issued synchronously, before queued configuration / file reads.
    const pending=bounded(context.resume(),1800,'Audio processing needs a tap. Press Play to resume.');
    pending.catch(()=>{});return pending;
   }catch(e){const failed=Promise.reject(e);failed.catch(()=>{});return failed;}
  }
  async running(d){
   if(!d.context||d.context.state==='running')return;
   await bounded(d.context.resume(),1800,'Audio processing was blocked. Press Play to resume.');
   if(d.context.state!=='running')throw new DOMException('Audio processing remains interrupted.','NotAllowedError');
  }
  async startDeck(d){
   const el=d.el,generation=d.generation,attempt=(d.playAttempt||0)+1;d.playAttempt=attempt;let expired=false;
   const pending=Promise.resolve(el.play());
   pending.then(()=>{if(expired&&generation===d.generation&&attempt===d.playAttempt)el.pause();},()=>{});
   try{return await bounded(pending,2500,'The browser did not start the next track.');}catch(e){expired=true;throw e;}
  }
  completeOutputRefresh(){if(this.outputRefresh){clearTimeout(this.outputRefresh.timer);this.outputRefresh.finish();}}
  refreshPlaybackSession(reason,{immediate=false}={}){
   // WebKit can render silently with a stale native session category. A distinct
   // category transition reasserts the output route. Remote/hidden recovery must
   // finish synchronously: a locked PWA may never run a pending timer.
   // This never reloads/seeks media, creates DSP, or starts audio by itself.
   const session=navigator.audioSession;if(!session)return Promise.resolve();
   if(this.outputRefresh){const pending=this.outputRefresh.promise;if(immediate)this.completeOutputRefresh();return pending;}
   const request={reason};request.promise=new Promise(resolve=>{request.resolve=resolve;});
   const finish=()=>{
    if(request.finished)return;request.finished=true;
    try{session.type='playback';if(session.type!=='playback')throw Error('The browser did not accept the playback session category.');this.outputRefreshes=(this.outputRefreshes||0)+1;this.lastOutputRefreshError=null;}
    catch(e){this.lastOutputRefreshError=e.message;}
    this.outputRefresh=null;request.resolve();
   };
   request.finish=finish;this.outputRefresh=request;
   try{session.type='ambient';if(immediate)finish();else request.timer=setTimeout(finish,0);}
   catch(e){this.lastOutputRefreshError=e.message;finish();}
   return request.promise;
  }
  async closeProcessing(){
   const context=this.context;this.context=null;this.contextRequestedRate=null;
   if(context&&context.state!=='closed')try{await bounded(context.close(),1500,'Audio output close timed out.');}catch{}
  }
  unloadSource(d,{keepPreparation=false}={}){
   if(!keepPreparation)this.prepareTokens[d.index]++;d.generation++;d.el.pause();d.el.removeAttribute('src');d.el.load();
   if(d.object&&d.url){URL.revokeObjectURL(d.url);this.urlCount--;}
   d.url=null;d.object=false;d.track=null;d.metadata=null;d.loaded=false;d.file=null;d.key=null;
  }
  async release(d,{replace=false,keepPreparation=false}={}){
   this.unloadSource(d,{keepPreparation});
   if(d.context){try{d.source?.disconnect();d.gain?.disconnect();}catch{}d.context=null;d.gain=null;d.source=null;replace=true;}
   // Detaching a captured element does not restore its native output route.
   if(replace){for(const[n,f]of d.handlers)d.el.removeEventListener(n,f);const old=d.el,result=this.makeDeck(null,d.index);old.remove();this.decks[d.index]=result;return result;}
   return d;
  }
  async graph(d){
   if(this.direct)return;const context=this.ensureContext(d.metadata?.sampleRate);
   d.context=context;d.source=context.createMediaElementSource(d.el);d.gain=context.createGain();d.source.connect(d.gain).connect(context.destination);
   if(this.sinkId){if(typeof context.setSinkId!=='function')throw Error('Processing cannot use this selected output here. Use Direct mode or system output.');await context.setSinkId(this.sinkId);}
   this.applyVolume(d);
  }
  applyVolume(d){if(!d?.el)return;d.el.muted=this.muted;const base=T.gainFor(d.metadata,this.settings).linear;if(d.gain){d.el.volume=1;const g=d.gain.gain;try{g.cancelScheduledValues(d.context.currentTime);g.setValueAtTime(this.muted?0:base*this.settings.volume*d.envelope,d.context.currentTime);}catch{g.value=this.muted?0:base*this.settings.volume*d.envelope;}}else d.el.volume=this.settings.volume;}
  async setOutput(id){const old=this.sinkId;try{for(const d of this.decks){if(d.context){if(!d.context.setSinkId)throw Error('Output routing for processing is unavailable. Switch to Direct mode.');await d.context.setSinkId(id);}else{if(!d.el.setSinkId)throw Error('Use your device’s system output control in this browser.');await d.el.setSinkId(id);}}this.sinkId=id;emit(this,'settings');}catch(e){for(const d of this.decks)try{await(d.context?d.context.setSinkId(old):d.el.setSinkId(old));}catch{}throw e;}}
  async prepare(d,t){const index=d.index,token=++this.prepareTokens[index];d=await this.release(this.decks[index],{keepPreparation:true});if(token!==this.prepareTokens[index])return null;const desc=await this.resolve(t);if(token!==this.prepareTokens[index])return null;let meta=desc.metadata;if(desc.file){const actual=await hashFile(desc.file);if(t.technical.sha256&&actual!==t.technical.sha256){this.onInvalid?.(t);throw Error('This copy differs from the verified archive. Reconnect the current music folder.');}if(token!==this.prepareTokens[index])return null;meta=await inspect(desc.file);if(token!==this.prepareTokens[index])return null;d.url=URL.createObjectURL(desc.file);d.object=true;this.urlCount++;d.file=desc.file;d.key=actual;}else if(desc.url){d.url=desc.url;d.object=false;d.file=null;d.key=t.technical.sha256;}else throw Error('No local audio source is connected.');d.track=t;d.metadata=meta||{};d.label=desc.label;d.loaded=true;d.envelope=1;try{await this.graph(d);if(token!==this.prepareTokens[index])return null;if(this.sinkId&&!d.context)await d.el.setSinkId(this.sinkId);d.el.preload='auto';d.el.src=d.url;d.el.load();return d;}catch(e){if(token===this.prepareTokens[index])await this.release(d);throw e;}}
  cancelPreload(){this.preloadToken++;this.reserved=null;this.preparing=null;if(this.standby.track&&!this.fade)this.release(this.standby).catch(()=>{});}
  reserve(){if(!this.reserved)this.reserved=this.next?.()||null;return this.reserved;}
  async preload(){if(this.preparing||this.fade||!this.active.track)return;const t=this.reserve();if(!t||this.standby.track?.id===t.id)return;const token=this.preloadToken;this.preparing=(async()=>{try{const d=await this.prepare(this.standby,t);if(token!==this.preloadToken){if(d&&d!==this.active)await this.release(d);return;}if(d)emit(this,'preloaded',{track:t});}catch(e){if(token===this.preloadToken)emit(this,'preloaderror',{error:e});}finally{if(token===this.preloadToken)this.preparing=null;}})();return this.preparing;}
  adoptNativeSource(prepared){
   // Keep the same native media session for Direct-mode skips and natural endings.
   // The second deck still verifies/preloads, but never becomes another audio owner.
   const active=this.active,source={};
   for(const key of ['url','object','track','metadata','file','key','label','loaded'])source[key]=prepared[key];
   prepared.url=null;prepared.object=false; // Transfer the URL lease; release must not revoke it.
   this.unloadSource(prepared);this.unloadSource(active);
   Object.assign(active,source,{envelope:1});this.applyVolume(active);
   active.el.preload='auto';active.el.src=active.url;active.el.load();
   return active;
  }
  async play(t,{automatic=false,startPaused=false}={}){if(!t)return false;if(!startPaused)this.unlockFromGesture({sampleRate:t.technical.sampleRate});const ticket=++this.ticket;this.userPaused=startPaused;this.wantPlaying=!startPaused;this.loading=true;this.abortFade();try{if(this.active.track?.id===t.id&&!this.audio.ended){if(!startPaused)await Promise.all([this.running(this.active),this.startDeck(this.active)]);return true;}if(this.preparing&&this.reserved?.id===t.id)await this.preparing;if(ticket!==this.ticket)return false;let target=this.standby;if(target.track?.id!==t.id)target=await this.prepare(target,t);if(!target||ticket!==this.ticket)return false;
    const old=this.active;
    if(this.direct)target=this.adoptNativeSource(target);else old.el.pause();
    const generation=target.generation;
    if(!startPaused)await Promise.all([this.running(target),this.startDeck(target)]);
    // A superseded play promise must never pause a newer source on this element.
    if(ticket!==this.ticket){if(generation===target.generation&&target!==this.active)target.el.pause();return false;}this.activeIndex=target.index;this.reserved=null;this.preparing=null;this.preloadToken++;this.fadeBlockedTrack=null;emit(this,'trackchange',{track:t,automatic});if(!startPaused)emit(this,'playing',{track:t});if(old!==target)await this.release(old);this.smartCache();return true;
   }catch(e){if(ticket!==this.ticket)return false;if(automatic&&!this.direct&&['NotAllowedError','TimeoutError'].includes(e.name))return this.restoreDirect(t);this.wantPlaying=false;this.userPaused=true;emit(this,'failure',{error:e.name==='NotAllowedError'?Error('The browser paused automatic playback. Tap Play to continue.'):e});return false;}finally{if(ticket===this.ticket){this.loading=false;emit(this,'state');this.tick();}}}
  pause(){++this.ticket;this.loading=false;this.userPaused=true;this.wantPlaying=false;this.abortFade();this.audio.pause();this.release(this.standby).catch(()=>{});this.reserved=null;this.preloadToken++;this.preparing=null;emit(this,'state');}
  async resume({refresh=false,remote=false}={}){
   if(!this.active.track)return false;this.userPaused=false;this.wantPlaying=true;
   const ticket=this.ticket,active=this.active,generation=active.generation,unlocked=this.unlockFromGesture();
   const output=active.el.paused||refresh||remote?this.refreshPlaybackSession(remote?'remote resume':'resume',{immediate:remote||document.hidden}):Promise.resolve();
   this.applyVolume(active);
   // Issue play() inside the original tap/remote action, before awaiting recovery.
   try{await Promise.all([output,unlocked,this.running(active),this.startDeck(active)]);return ticket===this.ticket&&active===this.active&&generation===active.generation&&!this.userPaused;}
   catch(e){if(ticket!==this.ticket||active!==this.active||generation!==active.generation)return false;this.wantPlaying=false;emit(this,'failure',{error:e});return false;}
  }
  async restoreDirect(t){
   Object.assign(this.settings,{crossfade:false,leveling:false,headroom:false});this.persist();this.abortFade();
   this.cancelPreload();for(const d of [...this.decks])await this.release(d,{replace:true});await this.closeProcessing();
   emit(this,'settings');emit(this,'notice',{message:'The browser blocked processing. Direct playback restored; crossfade and gain are Off.'});
   return this.play(t,{automatic:true});
  }
  async advance(){if(this.loading)return false;this.finishFade();const t=this.reserve();if(!t){this.pause();return false;}return this.play(t,{automatic:true});}
  seek(time){this.abortFade();if(!Number.isFinite(time)||!Number.isFinite(this.audio.duration))return;this.audio.currentTime=clamp(time,0,this.audio.duration);this.tick();}
  restart({remote=false}={}){this.seek(0);return this.resume({refresh:true,remote});}
  tick(){
   if(this.destroyed||this.loading||!this.active.track)return;
   if(this.fade){const f=this.fade;if(f.starting){if(f.old.el.ended||performance.now()>f.deadline){this.abortFade();if(this.wantPlaying&&!this.userPaused)this.advance();}return;}
    if(this.active.el.currentTime-f.start>=f.seconds||f.old.el.ended)this.finishFade();return;}
   const a=this.audio;if(!Number.isFinite(a.duration)||a.paused||a.ended)return;const left=a.duration-a.currentTime;
   if(left<=15)this.preload();
   if(this.settings.crossfade&&this.fadeBlockedTrack!==this.active.track.id&&!document.hidden&&left>0&&left<=this.settings.fadeSeconds&&this.standby.loaded&&this.standby.el.readyState>=2)
    this.beginFade(Math.min(this.settings.fadeSeconds,left,a.duration/2,Number.isFinite(this.standby.el.duration)?this.standby.el.duration/2:12));
  }
  async beginFade(seconds){
   if(this.fade||this.loading||seconds<.15)return;const old=this.active,next=this.standby,ticket=this.ticket;
   if(!next.track||!old.gain||!next.gain)return;
   const f={old,next,seconds,start:0,starting:true,playAttempt:(next.playAttempt||0)+1,deadline:performance.now()+2600};this.fade=f;
   try{
    next.envelope=0;this.applyVolume(next);
    await Promise.all([this.running(next),this.startDeck(next)]);
    if(this.fade!==f||ticket!==this.ticket){if(next!==this.active&&next.playAttempt===f.playAttempt)next.el.pause();return;}
    if(next.el.paused)throw new DOMException('The next media element was paused by the browser.','NotAllowedError');
    const overlap=!old.el.paused&&!old.el.ended;
    this.activeIndex=next.index;f.start=next.el.currentTime;f.starting=false;
    const now=next.context.currentTime;
    for(const[d,from,to]of [[old,1,0],[next,0,1]]){const gain=T.gainFor(d.metadata,this.settings).linear*this.settings.volume;d.gain.gain.cancelScheduledValues(now);d.gain.gain.setValueAtTime(this.muted?0:gain*from,now);d.gain.gain.linearRampToValueAtTime(this.muted?0:gain*to,now+seconds);d.envelope=to;}
    this.reserved=null;this.preparing=null;this.preloadToken++;this.fadeBlockedTrack=null;
    emit(this,'trackchange',{track:next.track,automatic:true,crossfade:overlap});emit(this,'playing',{track:next.track});
    if(overlap)emit(this,'crossfade',{seconds});else{this.finishFade();emit(this,'notice',{message:'This browser paused the outgoing track. Playback continued with a normal handoff.'});}
   }catch(e){
    if(this.fade!==f)return;this.fade=null;next.el.pause();next.envelope=1;old.envelope=1;this.applyVolume(old);this.applyVolume(next);
    this.fadeBlockedTrack=old.track?.id;this.lastFadeFailure=e.message;
    emit(this,'notice',{message:'Crossfade skipped: '+e.message+' Normal next-track handoff remains active.'});
    if(this.wantPlaying&&!this.userPaused){if(next.context?.state!=='running'&&['NotAllowedError','TimeoutError'].includes(e.name))this.restoreDirect(next.track);else if(old.el.ended||old.el.paused)this.advance();}
   }
  }
  finishFade(){if(!this.fade||this.fade.starting)return;const f=this.fade;this.fade=null;f.next.envelope=1;this.applyVolume(f.next);this.release(f.old).catch(()=>{});this.smartCache();emit(this,'state');}
  abortFade(){if(!this.fade)return;const f=this.fade;this.fade=null;if(f.starting){f.next.el.pause();f.old.envelope=1;f.next.envelope=1;this.applyVolume(f.old);this.applyVolume(f.next);}else{f.next.envelope=1;this.applyVolume(f.next);this.release(f.old).catch(()=>{});}}
  configure(values){
   const merged={...this.settings,...values};if(!values.direct&&(merged.crossfade||merged.headroom||merged.leveling))this.unlockFromGesture({force:true});
   this.configuration=(this.configuration||Promise.resolve()).catch(()=>{}).then(()=>this.configureNow(values));return this.configuration;
  }
  async configureNow(values){
   const wasDirect=this.direct,t=this.active.track,time=this.audio.currentTime,playing=this.wantPlaying&&!this.userPaused;
   this.abortFade();Object.assign(this.settings,values);if(values.direct)Object.assign(this.settings,{leveling:false,headroom:false,crossfade:false});
   this.settings.fadeSeconds=clamp(Number(this.settings.fadeSeconds)||4,1,12);this.persist();this.fadeBlockedTrack=null;
   if(wasDirect!==this.direct){
    this.loading=true;++this.ticket;this.cancelPreload();for(const d of [...this.decks])await this.release(d,{replace:true});if(this.direct)await this.closeProcessing();this.loading=false;
    if(t){const loaded=await this.play(t,{startPaused:!playing});if(loaded&&Number.isFinite(time)&&time>0){if(this.audio.readyState<1)await Promise.race([new Promise(r=>this.audio.addEventListener('loadedmetadata',r,{once:true})),new Promise(r=>setTimeout(r,10000))]);this.seek(time);}}
   }else{this.cancelPreload();for(const d of this.decks)this.applyVolume(d);}
   this.smartCache();emit(this,'settings');
  }
  setVolume(v){this.settings.volume=clamp(v,0,1);this.abortFade();this.decks.forEach(d=>this.applyVolume(d));this.persist();emit(this,'state');}
  setMuted(v){this.muted=!!v;this.abortFade();this.decks.forEach(d=>this.applyVolume(d));emit(this,'state');}
  persist(){try{localStorage.setItem('archive2077.audio.v1',JSON.stringify(this.settings));}catch{}}
  async recover(){
   if(this.userPaused||!this.wantPlaying||this.loading)return;
   try{await this.running(this.active);}catch{emit(this,'notice',{message:'Audio was interrupted. Tap Play to resume processing.'});return;}
   if(this.audio.ended)await this.advance();else if(this.audio.paused)try{await this.startDeck(this.active);}catch{emit(this,'notice',{message:'Playback was interrupted by the device. Tap Play to resume.'});}
  }
  async pin(track,pinned=true){const key=track.technical.sha256;if(!pinned){await C.patch(key,{pinned:false});emit(this,'cache');return;}const desc=await this.resolve(track);if(!desc.file){if(desc.cached){await C.patch(key,{pinned:true});emit(this,'cache');return;}throw Error('Connect the music folder before pinning this track.');}const hash=await hashFile(desc.file);if(key&&hash!==key)throw Error('Only a verified archive copy can be pinned.');await C.store(desc.file,hash,{pinned,track,metadata:await inspect(desc.file),budget:this.settings.cacheMiB*1024*1024,protectedKeys:()=>this.decks.map(d=>d.key).filter(Boolean),progress:(done,total)=>emit(this,'cacheprogress',{done,total})});try{await navigator.storage?.persist();}catch{}emit(this,'cache');}
  smartCache(){this.smartAbort?.abort();this.smartAbort=new AbortController();const signal=this.smartAbort.signal,gen=++this.cacheGeneration;if(!this.settings.smartCache)return;this.lastCacheTask=this.lastCacheTask.catch(()=>{}).then(async()=>{const queue=this.cacheQueue?.(this.settings.cacheNext)||[];for(const t of queue){if(gen!==this.cacheGeneration||!this.settings.smartCache)return;try{const desc=await this.resolve(t);if(!desc.file)continue;const hash=await hashFile(desc.file);if(hash!==t.technical.sha256)continue;await C.store(desc.file,hash,{signal,track:t,metadata:await inspect(desc.file),budget:this.settings.cacheMiB*1024*1024,protectedKeys:()=>this.decks.map(d=>d.key).filter(Boolean)});emit(this,'cache');}catch(e){if(e.name!=='AbortError')emit(this,'notice',{message:'Smart cache: '+e.message});return;}}});}
  async cachedTracks(){return(await C.list()).filter(x=>x.complete);}
  diagnostics(){return {direct:this.direct,contexts:this.context?[{requested:this.contextRequestedRate,actual:this.context.sampleRate,state:this.context.state}]:[],contextsCreated:this.contextsCreated,sharedProcessingContext:true,outputSession:{supported:!!navigator.audioSession,type:navigator.audioSession?.type||'unavailable',state:navigator.audioSession?.state||'unavailable',refreshes:this.outputRefreshes||0,lastError:this.lastOutputRefreshError||null},lastFadeFailure:this.lastFadeFailure,active:this.active.track?.id||null,preloaded:this.standby.track?.id||null,objectURLs:this.urlCount,volume:this.settings.volume,gain:T.gainFor(this.active.metadata,this.settings),crossfade:this.settings.crossfade,settings:{...this.settings},metadata:this.active.metadata,sinkId:this.sinkId,hardwareSampleRate:'Not exposed by browser',gapless:'Best-effort native deck handoff; not sample-accurate',cacheDatabase:C.NAME};}
  async destroy(){this.destroyed=true;this.wantPlaying=false;clearInterval(this.timer);if(this.outputRefresh){clearTimeout(this.outputRefresh.timer);this.outputRefresh.finish();}document.removeEventListener('visibilitychange',this.visibility);window.removeEventListener('pageshow',this.pageshow);navigator.mediaDevices?.removeEventListener('devicechange',this.devicechange);this.cacheGeneration++;this.smartAbort?.abort();for(const d of [...this.decks])await this.release(d);await this.closeProcessing();}
 }
 window.ArchiveAudioEngine={Engine,hashFile,inspect,MIME,build:ENGINE_BUILD};
})();
