/* Pitch Studio: no network requests; all media stays in IndexedDB. */
(() => {
  'use strict';
  const $ = s => document.querySelector(s), $$ = s => [...document.querySelectorAll(s)];
  const MAX_BYTES = 250 * 1024 * 1024, TYPES = /\.(mp3|wav|m4a|aac|ogg|opus|flac)$/i;
  const audio = new Audio(); audio.preload = 'metadata';
  let ctx, db, current, selected = -1, history = [], redo = [], recording = [], micStream, analyser, micSource, raf, drag;
  const state = { mode: 'reference', duration: 0, notes: [], original: [], pitch: null, score: {ok:0,total:0}, objectUrl: null };
  const toast = m => { const e=$('#toast'); e.textContent=m; e.classList.add('show'); setTimeout(()=>e.classList.remove('show'),2800); };
  const clone = v => JSON.parse(JSON.stringify(v));
  const openDB = () => new Promise((resolve,reject) => { const r=indexedDB.open('pitch-studio-v1',1); r.onupgradeneeded=()=>r.result.createObjectStore('songs',{keyPath:'id'}); r.onsuccess=()=>resolve(r.result); r.onerror=()=>reject(r.error); });
  const tx = (mode, fn) => new Promise((resolve,reject)=>{const t=db.transaction('songs',mode), s=t.objectStore('songs'); fn(s); t.oncomplete=()=>resolve();t.onerror=()=>reject(t.error);});
  const allSongs = () => new Promise((resolve,reject)=>{const r=db.transaction('songs').objectStore('songs').getAll();r.onsuccess=()=>resolve(r.result.sort((a,b)=>b.updated-a.updated));r.onerror=()=>reject(r.error);});
  const noteName = midi => { const n=['C','C♯','D','D♯','E','F','F♯','G','G♯','A','A♯','B']; return n[((Math.round(midi)%12)+12)%12]+(Math.floor(Math.round(midi)/12)-1); };
  const fToMidi = f => 69 + 12*Math.log2(f/440), midiToF = m => 440*Math.pow(2,(m-69)/12);
  function ensureCtx(){ if(!ctx) ctx=new (window.AudioContext||window.webkitAudioContext)(); return ctx; }
  function supports(file){ return file.type.startsWith('audio/') || TYPES.test(file.name); }
  async function upload(file){
    if(!file || !supports(file)){ toast('音声ファイルを選択してください。'); return; }
    if(file.size>MAX_BYTES){toast('ファイルは 250 MB 以下にしてください。');return;}
    try { const buf=await file.arrayBuffer(); const decoded=await ensureCtx().decodeAudioData(buf.slice(0));
      const title=file.name.replace(/\.[^.]+$/,''); const song={id:crypto.randomUUID(),title,artist:'',blob:file,notes:[],original:[],duration:decoded.duration,created:Date.now(),updated:Date.now(),history:[]};
      await tx('readwrite',s=>s.put(song)); toast('読み込みました。音程を解析します…'); await selectSong(song,decoded);
      await analyse(decoded); await persist(); toast('お手本の音程を抽出しました。必要に応じて編集できます。');
    } catch(e) { console.warn('decode failed',e); toast('このファイルは現在のブラウザでデコードできません。M4A/ALAC はSafariの対応状況に依存します。'); }
  }
  async function selectSong(song, decoded){
    if(state.objectUrl) URL.revokeObjectURL(state.objectUrl); current=song; state.duration=song.duration; state.notes=song.notes||[];state.original=song.original||[]; history=[];redo=[];recording=[];state.score={ok:0,total:0};
    state.objectUrl=URL.createObjectURL(song.blob); audio.src=state.objectUrl; audio.volume=+$('#volume').value; $('#songTitle').textContent=song.title;$('#songArtist').textContent=song.artist||'アーティスト未設定';$('#loopEnd').value=Math.round(song.duration*10)/10;
    $('#workspace').hidden=false; $('#emptyState').hidden=true; await renderList(); draw();
    if(!decoded && !state.notes.length) { try {const b=await song.blob.arrayBuffer(); await analyse(await ensureCtx().decodeAudioData(b));}catch{} }
  }
  async function analyse(buffer){
    // Fast offline YIN analysis. It is intended for melody/voice-like material; accompaniment can reduce confidence.
    const sr=buffer.sampleRate, raw=buffer.getChannelData(0), hop=2048, size=2048, points=[];
    for(let p=0;p+size<raw.length;p+=hop){ const y=yin(raw.subarray(p,p+size),sr); if(y.conf>.72 && y.f>70 && y.f<1100) points.push({t:p/sr,m:fToMidi(y.f),c:y.conf}); }
    const notes=[]; let group=[];
    const flush=()=>{if(group.length<2)return;const ms=group.map(x=>x.m).sort((a,b)=>a-b);const m=Math.round(ms[Math.floor(ms.length/2)]);const c=group.reduce((a,x)=>a+x.c,0)/group.length;notes.push({t:group[0].t,d:Math.max(.12,group[group.length-1].t-group[0].t+hop/sr),m,c});};
    for(const x of points){if(!group.length || (x.t-group.at(-1).t<.18 && Math.abs(x.m-group.at(-1).m)<.65))group.push(x);else{flush();group=[x];}}flush();
    state.notes=notes;state.original=clone(notes); current.notes=notes;current.original=clone(notes); draw();
  }
  function yin(x,sr){ const n=Math.min(1024,Math.floor(x.length/2)), d=new Float32Array(n); let rms=0;for(let v of x)rms+=v*v;if(Math.sqrt(rms/x.length)<.008)return {f:0,conf:0};
    for(let tau=2;tau<n;tau++){let s=0;for(let i=0;i<n;i++){const z=x[i]-x[i+tau];s+=z*z;}d[tau]=s;}let run=0;for(let tau=1;tau<n;tau++){run+=d[tau];d[tau]=d[tau]*tau/(run||1);}let t=2;while(t<n-1 && d[t]>.12)t++;if(t>=n-1)return {f:0,conf:0};while(t<n-1&&d[t+1]<d[t])t++;const a=d[t-1],b=d[t],c=d[t+1], better=t+(a-c)/(2*(a-2*b+c)||1);return {f:sr/better,conf:1-b}; }
  function snapshot(){history.push(clone(state.notes));if(history.length>50)history.shift();redo=[];}
  async function persist(){if(!current)return;current.notes=clone(state.notes);current.updated=Date.now();await tx('readwrite',s=>s.put(current));renderList();}
  function pos(ev){const c=$('#roll'),r=c.getBoundingClientRect(),x=(ev.clientX-r.left)/r.width,y=(ev.clientY-r.top)/r.height;return {t:Math.max(0,Math.min(state.duration,x*state.duration)),m:84-y*36};}
  function draw(){const c=$('#roll'),wrap=$('#rollWrap');if(!c||!wrap)return;const dpr=devicePixelRatio||1,w=Math.max(800,wrap.clientWidth),h=wrap.clientHeight;c.width=w*dpr;c.height=h*dpr;c.style.width=w+'px';const g=c.getContext('2d');g.scale(dpr,dpr);g.clearRect(0,0,w,h);const low=48,high=84,toX=t=>t/state.duration*w,toY=m=>(high-m)/(high-low)*h;
    g.font='12px system-ui';for(let m=low;m<=high;m++){const y=toY(m);g.strokeStyle=m%12===0?'#334464':'#202c46';g.beginPath();g.moveTo(0,y);g.lineTo(w,y);g.stroke();if(m%12===0){g.fillStyle='#91a1bf';g.fillText(noteName(m),5,y-3);}}
    for(const n of state.notes){const x=toX(n.t), y=toY(n.m)-h/72, nw=Math.max(5,toX(n.d));g.fillStyle=selected===state.notes.indexOf(n)?'#8ac5ff':n.c<.78?'#5079ad':'#398eea';g.fillRect(x,y,nw,h/36-2);g.fillStyle='#eaf4ff'; if(nw>36)g.fillText(noteName(n.m),x+5,y+h/72+4);}
    if(recording.length){g.strokeStyle=state.mode==='review'?'#ff6f7f':'#37d79d';g.lineWidth=2;g.beginPath();recording.forEach((p,i)=>{const x=toX(p.t),y=toY(p.m);i?g.lineTo(x,y):g.moveTo(x,y)});g.stroke();}
    updateReadout();
  }
  function updateReadout(){const t=audio.currentTime||0;$('#playhead').style.left=(state.duration?t/state.duration*100:0)+'%'; $('#seek').value=state.duration?Math.round(t/state.duration*1000):0;const at=state.notes.find(n=>t>=n.t&&t<=n.t+n.d);if(state.pitch){$('#noteReadout').textContent=noteName(state.pitch.m);const cents=at?Math.round((state.pitch.m-at.m)*100):null;$('#centReadout').textContent=cents==null?'—':(cents>0?'+'+cents:cents)+' cent';}else{$('#noteReadout').textContent='—';$('#centReadout').textContent='—';}$('#scoreReadout').textContent=state.score.total?Math.round(state.score.ok/state.score.total*100)+'%':'—';}
  function hit(p){return state.notes.findIndex(n=>p.t>=n.t&&p.t<=n.t+n.d&&Math.abs(p.m-n.m)<.7)}
  $('#roll').addEventListener('pointerdown',e=>{const p=pos(e),i=hit(p);if(i<0){selected=-1;draw();return;}selected=i;const n=state.notes[i],edge=Math.abs(p.t-(n.t+n.d))<Math.min(.2,n.d*.25);drag={i,kind:edge?'resize':'move',p,n:clone(n),saved:false};e.currentTarget.setPointerCapture(e.pointerId);draw();});
  $('#roll').addEventListener('pointermove',e=>{if(!drag)return;const p=pos(e),n=state.notes[drag.i];if(!drag.saved){snapshot();drag.saved=true;}if(drag.kind==='resize')n.d=Math.max(.08,drag.n.d+p.t-drag.p.t);else{n.t=Math.max(0,Math.min(state.duration-n.d,drag.n.t+p.t-drag.p.t));n.m=Math.round(drag.n.m+(p.m-drag.p.m));}draw();});
  $('#roll').addEventListener('pointerup',async()=>{if(drag?.saved)await persist();drag=null;});
  async function startMic(){try{ensureCtx();await ctx.resume();micStream=await navigator.mediaDevices.getUserMedia({audio:{echoCancellation:false,noiseSuppression:true,autoGainControl:false}});micSource=ctx.createMediaStreamSource(micStream);analyser=ctx.createAnalyser();analyser.fftSize=2048;micSource.connect(analyser);$('#mic').textContent='■ マイク停止';$('#mic').classList.add('live');$('#micReadout').textContent='入力中';listen();}catch(e){toast(e.name==='NotAllowedError'?'マイクの許可が必要です。':'マイクを開始できませんでした。HTTPS または localhost で開いてください。');}}
  function stopMic(){if(micStream)micStream.getTracks().forEach(t=>t.stop());micStream=undefined;cancelAnimationFrame(raf);$('#mic').textContent='🎙 マイク開始';$('#mic').classList.remove('live');$('#micReadout').textContent='停止中';state.pitch=null;draw();}
  function listen(){if(!analyser)return;const x=new Float32Array(analyser.fftSize);analyser.getFloatTimeDomainData(x);const y=yin(x,ctx.sampleRate);if(y.conf>.72&&y.f>70&&y.f<1100){const m=fToMidi(y.f),t=audio.currentTime;state.pitch={m,c:y.conf};recording.push({t,m,c:y.conf});const ref=state.notes.find(n=>t>=n.t&&t<=n.t+n.d);if(ref){state.score.total++;if(Math.abs((m-ref.m)*100)<=50)state.score.ok++;}}else state.pitch=null;draw();raf=requestAnimationFrame(listen);}
  function finishReview(){if(recording.length&&current){const blocks=[];let b=[];for(const p of recording){const r=state.notes.find(n=>p.t>=n.t&&p.t<=n.t+n.d);if(r&&Math.abs(p.m-r.m)*100>50)b.push(p);else if(b.length){blocks.push(b);b=[];}}if(b.length)blocks.push(b);current.history=(current.history||[]).concat({when:Date.now(),score:state.score,total:state.score.total,weak:blocks.filter(x=>x.length>3).map(x=>({start:x[0].t,end:x.at(-1).t}))}).slice(-20);persist();}}
  function review(){const last=current?.history?.at(-1);const box=$('#phraseList');if(!last?.weak?.length){box.innerHTML='<p class="hint">苦手フレーズはまだありません。歌唱中のマイク入力を使って採点します。</p>';return;}box.innerHTML='';last.weak.forEach((x,i)=>{const b=document.createElement('button');b.textContent=`${i+1}. ${x.start.toFixed(1)}〜${x.end.toFixed(1)} 秒を反復練習`;b.onclick=()=>{audio.currentTime=x.start;$('#loopStart').value=x.start.toFixed(1);$('#loopEnd').value=x.end.toFixed(1);$('#loop').checked=true;audio.play();};box.append(b);});}
  async function renderList(){const list=$('#songList');if(!db)return;const songs=await allSongs();list.innerHTML='';if(!songs.length){list.innerHTML='<p class="hint">まだ登録曲はありません。</p>';return;}songs.forEach(s=>{const e=document.createElement('div');e.className='song';e.innerHTML=`<strong></strong><span></span>`;e.querySelector('strong').textContent=s.title;e.querySelector('span').textContent=s.artist||'アーティスト未設定';e.onclick=()=>selectSong(s);list.append(e);});}
  $$('#fileInput,#fileInput2').forEach(i=>i.onchange=e=>upload(e.target.files[0]));
  document.addEventListener('dragover',e=>e.preventDefault());document.addEventListener('drop',e=>{e.preventDefault();upload(e.dataTransfer.files[0]);});
  $$('.tab').forEach(b=>b.onclick=()=>{state.mode=b.dataset.mode;$$('.tab').forEach(x=>x.classList.toggle('active',x===b));const a={reference:['お手本の音程','青いブロックをドラッグして編集できます。端をドラッグすると長さを変えられます。'],sing:['歌唱中の音程','マイクを開始すると、あなたの声が緑（外れた場合は赤）の線で重なります。'],review:['歌唱結果','歌唱結果と苦手フレーズを確認できます。']};$('#modeTitle').textContent=a[state.mode][0];$('#modeHelp').textContent=a[state.mode][1];$('#reviewPanel').hidden=state.mode!=='review';if(state.mode==='review')review();draw();});
  $('#play').onclick=async()=>{if(audio.paused){await audio.play();}else audio.pause();};audio.onplay=()=>{$('#play').textContent='❚❚ 一時停止';tick();};audio.onpause=()=>{$('#play').textContent='▶ 再生';finishReview();};audio.ontimeupdate=()=>{if($('#loop').checked&&+$('#loopEnd').value>+$('#loopStart').value&&audio.currentTime>=+$('#loopEnd').value)audio.currentTime=+$('#loopStart').value;};function tick(){draw();if(!audio.paused)requestAnimationFrame(tick)}
  $('#seek').oninput=e=>{audio.currentTime=(+e.target.value/1000)*state.duration;draw();};$('#volume').oninput=e=>audio.volume=+e.target.value;$('#rate').onchange=e=>audio.playbackRate=+e.target.value;$('#rewind').onclick=()=>audio.currentTime=Math.max(0,audio.currentTime-10);$('#forward').onclick=()=>audio.currentTime=Math.min(state.duration,audio.currentTime+10);$('#mic').onclick=()=>micStream?stopMic():startMic();
  $('#addNote').onclick=async()=>{snapshot();const t=audio.currentTime;state.notes.push({t,d:.5,m:60,c:1});selected=state.notes.length-1;await persist();draw();};$('#removeNote').onclick=async()=>{if(selected<0)return;snapshot();state.notes.splice(selected,1);selected=-1;await persist();draw();};$('#duplicateNote').onclick=async()=>{if(selected<0)return;snapshot();const n=state.notes[selected];state.notes.push({...n,t:Math.min(state.duration-n.d,n.t+n.d)});selected=state.notes.length-1;await persist();draw();};$('#splitNote').onclick=async()=>{if(selected<0)return;const n=state.notes[selected];if(n.d<.2)return;snapshot();const d=n.d/2;n.d=d;state.notes.push({...n,t:n.t+d,d});await persist();draw();};$('#undo').onclick=async()=>{if(!history.length)return;redo.push(clone(state.notes));state.notes=history.pop();await persist();draw();};$('#redo').onclick=async()=>{if(!redo.length)return;history.push(clone(state.notes));state.notes=redo.pop();await persist();draw();};$('#restore').onclick=async()=>{if(!confirm('自動抽出結果に戻しますか？編集内容は失われます。'))return;snapshot();state.notes=clone(state.original);await persist();draw();};
  $('#editMeta').onclick=()=>{$('#metaTitle').value=current.title;$('#metaArtist').value=current.artist;$('#metaDialog').showModal();};$('#saveMeta').onclick=async()=>{current.title=$('#metaTitle').value.trim()||'無題';current.artist=$('#metaArtist').value.trim();$('#songTitle').textContent=current.title;$('#songArtist').textContent=current.artist||'アーティスト未設定';await persist();};
  $('#deleteSong').onclick=async()=>{if(!current||!confirm('この端末から音源と練習データを削除しますか？'))return;await tx('readwrite',s=>s.delete(current.id));audio.pause();if(state.objectUrl)URL.revokeObjectURL(state.objectUrl);current=null;$('#workspace').hidden=true;$('#emptyState').hidden=false;renderList();};$('#backBtn').onclick=()=>{$('#workspace').hidden=true;$('#emptyState').hidden=false;audio.pause();};
  window.addEventListener('beforeunload',()=>{stopMic();if(state.objectUrl)URL.revokeObjectURL(state.objectUrl);});
  (async()=>{try{db=await openDB();await renderList();}catch{toast('端末ストレージを初期化できませんでした。プライベートブラウズを解除して再試行してください。');}})();
})();
