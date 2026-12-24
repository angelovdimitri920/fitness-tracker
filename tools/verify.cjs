// Run with Node + Playwright installed (NODE_PATH may point to a shared installation).
// Uses a disposable browser profile: never touches the user's workout data.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { spawn } = require('node:child_process');
const { chromium } = require('playwright');
const root = path.resolve(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'pf_workout_tracker.html'), 'utf8');
for (const [i, m] of [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].entries()) {
  new vm.Script(m[1], { filename: `inline-${i}.js` });
}

let server, browser;
(async () => {
  const output=path.join(root,'.verification');fs.mkdirSync(output,{recursive:true});
  if(!process.env.APP_URL){
    server=spawn(process.execPath,[path.join(__dirname,'serve.js'),'18753'],{windowsHide:true});
    await new Promise((resolve,reject)=>{server.stdout.once('data',resolve);server.once('error',reject);server.once('exit',code=>reject(new Error(`Server exited: ${code}`)));});
  }
  browser = await chromium.launch({ headless: true, ...(process.env.CHROMIUM_PATH ? {executablePath:process.env.CHROMIUM_PATH} : {}), ...(process.env.CHROMIUM_PATH ? {} : process.env.BROWSER_CHANNEL ? {channel:process.env.BROWSER_CHANNEL} : process.platform==='win32'?{channel:'msedge'}:{}) });
  const page = await browser.newPage({ viewport: { width: 430, height: 932 } });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  // Network services are optional; tests must be deterministic and offline-capable.
  await page.route('**/*', route => new URL(route.request().url()).hostname === 'localhost' ? route.continue() : route.abort());
  await page.goto(process.env.APP_URL || 'http://localhost:18753/pf_workout_tracker.html');
  await page.waitForFunction(() => typeof FOCUS_META !== 'undefined' && document.readyState === 'complete');
  await page.waitForTimeout(2300);
  const results = await page.evaluate(() => {
    const results = [];
    const test = (name, fn) => { try { fn(); results.push({ name, pass: true }); } catch (e) { results.push({ name, pass: false, error: e.message }); } };
    const check = (ok, msg) => { if (!ok) throw new Error(msg); };
    const reset = () => {
      S = initS(); migrateState(); ROTATION_TODAY_OVERRIDE = '2000-01-01'; S.prefs.autoRotateSplits = false; S.prefs.autoTimer = false; S.prefs.timerSound=false; S.prefs.haptics=false;
      S.prefs.autoSuperset = false; _advSuggestEnabled = false;
      vDate = new Date('2026-10-01T12:00:00'); cMode = 'gym';
      S.dayConfig[dKey(vDate)] = { type: 'gym', split: 'upper' };
      document.querySelectorAll('.mo').forEach(m => m.classList.remove('show'));
    };
    const set = (weight, reps, type = 'wk', done = true) => ({ weight: String(weight), reps: String(reps), type, done });
    const history = (date, sets, name = 'Bench Press (Barbell)') => ({ id: Date.parse(date), date, type: 'gym', exercises: [{ name, sets }] });
    test('single-rep max is the actual load', () => { reset(); check(est1RM(100, 1) === 100, '100 x 1 must not become 105'); });
    test('last session excludes warmups/drops and uses calendar order', () => {
      reset(); S.weekFocus = 'muscle';
      S.history = [history('2026-09-29', [set(100,12),set(100,12),set(100,12),set(40,20,'ds'),set(45,5,'wu',false)]), history('2026-09-01',[set(60,8)])];
      const last = getLastExSession('Bench Press (Barbell)');
      check(last.weight === 100 && last.ceilingHit && last.sets === 3, JSON.stringify(last));
    });
    test('future and current sessions do not prescribe their own progression', () => {
      reset(); S.history=[history('2026-09-29',[set(100,8)]),history('2026-10-01',[set(200,12)]),history('2026-10-05',[set(300,12)])];
      check(getLastExSession('Bench Press (Barbell)').weight===100, 'must use previous calendar date');
    });
    test('muscle progress preserves earned reps instead of resetting to floor', () => {
      reset(); S.weekFocus='muscle'; S.history=[history('2026-09-29',[set(100,9),set(100,9),set(100,9)])];
      const p=getProgression('Bench Press (Barbell)',8,3,0.95);
      check(p.weight===100 && p.reps>=9,JSON.stringify(p));
    });
    test('exhausted sets do not trigger automatic load increases', () => {
      reset(); S.weekFocus='muscle'; S.history=[history('2026-09-29',Array.from({length:3},()=>({...set(100,12),rpe:10})))];
      check(getProgression('Bench Press (Barbell)',9,3,0.95).weight===100,'RPE 10 should hold load');
    });
    test('plate snapping down is inclusive of an already-loadable weight', () => { reset(); check(snapToLoadable('Bench Press (Barbell)',100,'down')===100,'100 must stay 100'); });
    test('empty equipment does not unlock barbells', () => { reset(); check(!isExerciseAvailable('Bench Press (Barbell)',[]),'empty gym allows bench press'); });
    test('unavailable substitutions fail closed', () => {
      reset(); const ex=getEquipmentSafeExercise({n:'Lat Pull-Down Machine',sets:3,reps:10},{equipment:[]},[]);
      check(!ex || isExerciseAvailable(ex.n,[]),'unavailable fallback: '+(ex&&ex.n));
    });
    test('saving a correction recomputes records', () => {
      reset(); buildTodayWorkout(); const k=dKey(vDate),g=S.sessions[k].gym;
      Object.values(g.exercises).forEach(e=>e.sets.forEach(s=>s.done=false));
      g.exercises[0].sets[0]=set(300,10); doSaveWorkout(3,'test');
      g.exercises[0].sets[0]=set(100,10); doSaveWorkout(3,'correction');
      check(S.history.length===1,'duplicate history');
      check(!Object.values(S.pbs).some(p=>Number(p.weight)>100),'stale 300 lb record');
    });
    test('warmups and rest-pause clusters cannot establish strength records', () => {
      reset(); S.history=[history('2026-09-29',[set(100,8),set(300,10,'wu'),set(200,30,'rp')])]; recomputePBs();
      check(!Object.values(S.pbs).some(p=>Number(p.weight)>100),'non-comparable record');
    });
    test('changing intensity preserves exercise identity of completed sets', () => {
      reset(); S.weekFocus='power'; S.dayConfig[dKey(vDate)].split='arms'; buildTodayWorkout();
      const k=dKey(vDate),g=S.sessions[k].gym, old=g.exList.map(e=>e.n);
      const index=old.length-1; g.exercises[index].sets[0]=set(37,9);
      setIntensity('full'); const next=S.sessions[k].gym;
      const owners=next.exList.filter((e,i)=>next.exercises[i]?.sets.some(s=>s.done&&s.weight==='37')).map(e=>e.n);
      check(owners.length===1&&owners[0]===old[index],JSON.stringify({old:old[index],owners}));
    });
    test('all 144 generated configurations render valid, unique exercises', () => {
      for(const focus of Object.keys(FOCUS_META)) for(const split of Object.keys(WTPL).filter(s=>!WTPL[s].home)) for(const intensity of ['quick','standard','full']) {
        reset(); S.weekFocus=focus; const k=dKey(vDate); S.dayConfig[k].split=split;
        S.sessions[k]={gym:{intensity,exercises:{},cardio:{}}}; buildTodayWorkout();
        const g=S.sessions[k].gym,names=g.exList.map(e=>e.n);
        check(names.length===new Set(names).size,`${focus}/${split}/${intensity}: duplicate`);
        for(const [i,e] of g.exList.entries()) {
          check(isExerciseAvailable(e.n,getActiveGym().equipment),`unavailable: ${e.n}`);
          check(e.sets>=3,`set floor: ${e.n}`);
          for(const s of g.exercises[i].sets) if(Number(s.weight)>0) check(isLoadableWeight(e.n,Number(s.weight)),`unloadable: ${e.n} ${s.weight}`);
        }
      }
    });
    test('all 144 configurations also work without equipment or with only dumbbells', () => {
      for(const equipment of [[], ['Dumbbells (5-75 lbs)']])
      for(const focus of Object.keys(FOCUS_META)) for(const split of Object.keys(WTPL).filter(s=>!WTPL[s].home)) for(const intensity of ['quick','standard','full']) {
        reset(); getActiveGym().equipment=equipment; S.weekFocus=focus;
        const k=dKey(vDate);S.dayConfig[k].split=split;S.sessions[k]={gym:{intensity,exercises:{},cardio:{}}};buildTodayWorkout();
        const g=S.sessions[k].gym;
        check(g.exList.every(e=>isExerciseAvailable(e.n,equipment)),`${equipment}/${focus}/${split}: unavailable`);
        check(!document.querySelector('#wContent .cardio-block'), 'unexpected cardio machine');
      }
    });
    test('barbells alone do not provide a bench or squat rack', () => {
      reset();check(!isExerciseAvailable('Bench Press (Barbell)',['Olympic Barbells']),'missing bench/rack');
      check(!isExerciseAvailable('Barbell Back Squat',['Olympic Barbells']),'missing rack');
    });
    test('one cardio machine cannot be duplicated', () => {
      reset();getActiveGym().equipment=['Treadmill'];
      check(getEquipmentSafeCardio({n:'Treadmill (Running)',dur:10},'upper',['Treadmill (Incline Walk)'])===null,'duplicate treadmill');
    });
    test('saving muscle progression matches next workout', () => {
      reset();S.weekFocus='muscle';buildTodayWorkout();const k=dKey(vDate),g=S.sessions[k].gym,name=g.exList[0].n;
      g.exercises[0].sets=g.exercises[0].sets.map(()=>({...set(100,8),targetReps:9}));doSaveWorkout(3,'');
      check(!window._lastSummary.progressions.some(p=>p.exercise===name),'missed target advanced');
      g.exercises[0].sets=g.exercises[0].sets.map(()=>({...set(100,9),targetReps:9}));doSaveWorkout(3,'');
      const next=window._lastSummary.progressions.find(p=>p.exercise===name);
      vDate=new Date('2026-10-02T12:00:00');check(next&&getProgression(name,9,3,0.95).weight===next.nextW,'next load disagrees');
    });
    test('quick fill and typed reps survive a render', () => {
      reset(); S.weekFocus='general';buildTodayWorkout();const g=GS(dKey(vDate)),i=g.exList.findIndex(e=>e.n==='Bench Press (Barbell)');
      check(i>=0,'fixture: choose a past bench workout');
      S.history=[history('2026-09-29',[set(100,12),set(100,12),set(100,12)])];
      g.exListPinned=true;
      quickFillExercise(i);check(g.exercises[i].sets[0].weight==='100','quick fill overwritten');
      updateSet(i,0,'reps','11');buildTodayWorkout();check(g.exercises[i].sets[0].reps==='11','typed reps overwritten');
    });
    test('logged lift cannot be erased by a swap', () => {
      reset();buildTodayWorkout();const k=dKey(vDate),g=S.sessions[k].gym,name=g.exList[0].n;g.exercises[0].sets[0]=set(100,8);
      doSwap(0,'Push-Ups','Chest');check(g.exList[0].n===name&&g.exercises[0].sets[0].done,'logged data erased');
      const before=g.exList[1].n;doSwap(1,'Push-Ups','Chest');check(g.exList[1].n==='Push-Ups','remaining exercise did not swap');
      undoSwap(1);check(g.exList[1].n===before,'undo did not restore');
    });
    test('goals count actual matching lifts, not machine substitutes or estimated maxima', () => {
      reset(); S.history=[history('2026-09-29',[set(400,10)],'Smith Machine Bench Press'),history('2026-09-30',[set(200,10)])];
      check(_gClubTotal()===200,'club credited unlifted weight or Smith bench');
    });
    test('recovery ignores unperformed and future exercises', () => {
      reset(); S.history=[history('2026-09-30',[set(100,10,'wk',false)]),history('2026-10-05',[set(100,10)])];
      check(Object.keys(getRecentMuscles(48)).length===0,'unperformed work counted');
    });
    test('assistance weight cannot be a record or automatically increase', () => {
      reset();const name='Assisted Machine Dip';S.history=[history('2026-09-30',[set(100,12),set(100,12),set(100,12)],name)];recomputePBs();
      check(Object.keys(S.pbs).length===0,'assistance PR');check(getProgression(name,10,3,1).weight===100,'legacy assistance unexpectedly changed');
      S.history[0].exercises[0].targetReps=12;
      check(getProgression(name,12,3,1).weight===95,'completed targets did not lower assistance');
    });
    test('incomplete named programs do not prescribe malformed set strings', () => {
      reset();for(const id of ['sl5x5','starting','gzclp','nsuns']){S.strengthProgram={id};check(getActiveProgramFor('Barbell Back Squat')===null,id);}
      S.strengthProgram={id:'531',week:0,tms:{bench:180}};const p=getActiveProgramFor('Bench Press (Barbell)');
      check(p.setCount===3&&p.perSet.map(s=>s.r).join(',')==='5,5,5+','531 changed');
    });
    test('kg and added-plates entry preserve stored pounds', () => {
      reset();S.profile.weightUnit='kg';buildTodayWorkout();const k=dKey(vDate),name=S.sessions[k].gym.exList[0].n;
      S.weightEntry[name]='added';updateSet(0,0,'weight','20');const w=Number(S.sessions[k].gym.exercises[0].sets[0].weight);
      check(Math.abs(w-(fromDisplayWeight(20)+getBaseWeight(name)))<0.001,'unit/base double conversion');
    });
    test('each focus trains through its own weekly program, rotating from the workouts actually done', () => {
      reset();
      const want={power:'ppl,ppl,ppl,ppl,ppl,ppl',muscle:'ppl,ppl,ppl,ppl,ppl,ppl',
        tone:'ulfull,ulfull,ulfull,ulfull,ulfull,ulfull',general:'ulfull,ulfull,ulfull,ulfull,ulfull,ulfull',
        endurance:'ulfull,ulfull,ulfull,ulfull,ulfull,ulfull'};
      for(const [f,w] of Object.entries(want)) check([2,3,4,5,6,7].map(d=>recommendedProgramKey(f,d)).join(',')===w,f+' program: '+[2,3,4,5,6,7].map(d=>recommendedProgramKey(f,d)));
      S.weekFocus='muscle';S.setup.gymDays=[1,2,3,4,5];S.setup.runDays=[];S.prefs.autoRotateSplits=true;S.dayConfig={};S.history=[];_autoSplitCache={};
      const week=['2026-09-28','2026-09-29','2026-09-30','2026-10-01','2026-10-02'].map(autoSplitFor);
      check(week.every(x=>['push','pull','lower'].includes(x)),'muscle at 5 days is not PPL: '+week);
      for(let i=1;i<week.length;i++) check(week[i]===_nextAutoSplit(week[i-1]),'PPL out of order: '+week);
      S.weekFocus='tone';_autoSplitCache={};
      const ul=['2026-09-28','2026-09-29','2026-09-30'].map(autoSplitFor);check(ul.slice().sort().join()==='fullbody,lower,upper','tone at 5 days is not Upper / Lower / Full Body: '+ul);
      S.setup.gymDays=[1,3,5];_autoSplitCache={};const d3=['2026-09-28','2026-09-30','2026-10-02'].map(autoSplitFor);check(d3.slice().sort().join()==='fullbody,lower,upper','three-day program: '+d3);
      // A missed past gym day doesn't use up its slot: the next workout follows the last one saved.
      S.weekFocus='muscle';S.setup.gymDays=[1,2,3,4,5];ROTATION_TODAY_OVERRIDE='2026-10-05';_autoSplitCache={};
      S.history=[{id:1,date:'2026-09-28',type:'gym',split:'push',exercises:[]}];
      check(autoSplitFor('2026-10-05')==='pull'&&programSplitFor('2026-10-05')==='pull','skipped Pull was dropped: '+autoSplitFor('2026-10-05'));
      check(autoSplitFor('2026-10-06')==='lower','rotation does not continue after today');
      ROTATION_TODAY_OVERRIDE='2000-01-01';
    });
    test('retired and Home-only focuses migrate to a gym focus', () => {
      reset();S.weekFocus='hybrid';S.homeFocus='hybrid';migrateState();check(S.weekFocus==='muscle'&&S.homeFocus==='muscle','Muscle + Strength not folded into Build Muscle');
      reset();S.weekFocus='chestcore';delete S.homeFocus;
      S.history=[{id:1,date:'2026-09-20',type:'gym',trainingFocus:'tone',exercises:[]},{id:2,date:'2026-09-25',type:'gym',trainingFocus:'chestcore',exercises:[]}];
      migrateState();check(S.weekFocus==='tone'&&S.homeFocus==='chestcore','Chest & Core gym focus not moved to Home: '+S.weekFocus+'/'+S.homeFocus);
      check(!buildWeekFocusRow()&&!el('weekFocusRow').querySelector('[onclick*="hybrid"]')&&!el('weekFocusRow').querySelector('[onclick*="chestcore"]'),'retired focus still offered on Plan');
      check(normalizeFocus('hybrid')==='muscle'&&exerciseProgressionRule('Dumbbell Lateral Raises','hybrid').floor===10,'old history focus not normalized');
    });
    test('restores validate first and roll back when loading fails; reset passes both confirmations', () => {
      reset(); S.history=[history('2026-09-29',[set(100,8)])]; saveS();
      _nasApplyRestore({setup:{}});
      check(S.history.length===1&&!el('confirmModal').classList.contains('show'),'incomplete NAS backup reached the confirm step');
      const before=localStorage.getItem('pf_v4'), prevS=S, good=JSON.parse(before), orig=migrateState;
      migrateState=function(){ throw new Error('boom'); };
      let ok; try{ ok=_commitRestore(good); } finally { migrateState=orig; }
      check(ok===false&&S===prevS&&localStorage.getItem('pf_v4')===before,'failed restore did not roll back');
      resetAllData(); confirmYes(); check(el('confirmModal').classList.contains('show'),'second reset confirmation never opened');
      confirmYes(); check(!S.history.length,'reset stopped at the second confirmation');
    });
    test('rotation follows the calendar day and the same saved sequence as the program', () => {
      reset(); S.weekFocus='muscle'; S.setup.gymDays=[0,1,2,3,4,5,6]; S.setup.runDays=[]; S.prefs.autoRotateSplits=true; S.dayConfig={};
      S.history=[{id:1,date:'2026-10-03',type:'gym',split:'push',exercises:[]}];
      ROTATION_TODAY_OVERRIDE='2026-10-04'; _autoSplitCache={};
      check(autoSplitFor('2026-10-06')==='push','setup: '+autoSplitFor('2026-10-06'));
      ROTATION_TODAY_OVERRIDE='2026-10-05'; // midnight passes with Sunday's Pull unsaved, no cache clear
      check(autoSplitFor('2026-10-05')==='pull'&&autoSplitFor('2026-10-06')==='lower','stale rotation after midnight: '+autoSplitFor('2026-10-06'));
      S.dayConfig['2026-10-03']={type:'rest'}; ROTATION_TODAY_OVERRIDE='2026-10-04'; _autoSplitCache={};
      check(autoSplitFor('2026-10-04')==='pull'&&programSplitFor('2026-10-04')==='pull','saved workout on a re-typed day ignored: '+autoSplitFor('2026-10-04'));
      S.dayConfig={'2026-10-05':{split:'pull'},'2026-10-04':{split:'lower',todaySwitch:{changed:{'2026-10-05':{prev:null,set:'pull'}}}}};
      check(programSplitFor('2026-10-05')==='pull','shifted day disagrees with the program');
      ROTATION_TODAY_OVERRIDE='2000-01-01';
    });
    test('Follow keeps an in-progress workout on its weekly-default split; zero gym days stays zero', () => {
      reset(); const today=dKey(new Date()), dow=new Date().getDay();
      S.weekFocus='muscle'; S.setup.gymDays=[0,1,2,3,4,5,6]; S.prefs.autoRotateSplits=false; S.dayConfig={}; S.daySched[dow]='lower';
      S.sessions[today]={gym:{intensity:'standard',exercises:{0:{sets:[{weight:'100',reps:'8',type:'wk',done:true}]}},cardio:{},cardioBlocks:{}}};
      applyRecommendedProgram();
      check(S.prefs.autoRotateSplits&&getEffTpl(today)==='lower','active workout changed split: '+getEffTpl(today));
      delete S.sessions[today]; S.setup.gymDays=[]; renderPlanProgramCard();
      check(gymDaysPerWeek()===0&&/No gym days/.test(el('planProgramCard').textContent),'empty schedule still claims gym days');
    });
    test('Strength judges history by the role it was prescribed for and re-derives load on a role change', () => {
      reset(); S.weekFocus='power'; const k=dKey(vDate);
      const row=(lead)=>({id:1,date:'2026-09-29',type:'gym',trainingFocus:'power',exercises:[{name:'Cable Low Row',lead:lead,targetReps:4,plannedWorkSets:3,sets:[set(100,4),set(100,4),set(100,4)]}]});
      S.history=[row(true)];
      S.sessions[k]={gym:{intensity:'standard',exercises:{},cardio:{},cardioBlocks:{},exList:[{n:'Bench Press (Barbell)',anchor:true,reps:4,sets:4},{n:'Cable Low Row',reps:7,sets:3}]}};
      check(getLastExSession('Cable Low Row').ceilingHit,'lead history judged against today\'s support range');
      const p=getProgression('Cable Low Row',7,3,1);
      check(p.weight<100&&/rep range/.test(p.msg),'role change progressed the load: '+JSON.stringify(p));
      S.sessions[k].gym.exList[1].lead=true;
      const q=getProgression('Cable Low Row',4,4,1); check(q.weight>100,'same role did not progress: '+JSON.stringify(q));
      S.weekFocus='muscle'; S.history=[{id:2,date:'2026-09-29',type:'gym',trainingFocus:'hybrid',exercises:[{name:'Bench Press (Barbell)',targetReps:8,plannedWorkSets:3,sets:[set(100,8),set(100,8),set(100,8)]}]}];
      check(getProgression('Bench Press (Barbell)',8,4,1).msg!=='adjusted for the new focus','hybrid history treated as a different focus');
    });
    test('rich templates keep lead roles; swaps between main lift and accessory take the new dose', () => {
      reset(); S.weekFocus='power'; const k=dKey(vDate);
      S.sessions[k]={gym:{intensity:'standard',exercises:{},cardio:{},cardioBlocks:{},exList:[{n:'Bench Press (Barbell)',anchor:true,reps:4,sets:4,rest:210},{n:'Cable Low Row',lead:true,reps:4,sets:4,rest:210},{n:'Dumbbell Lateral Raises',reps:10,sets:3,rest:90}]}};
      const cap=_captureRichTemplate(k);
      S.workoutTemplates=[{id:'t1',name:'T',exercises:cap.exercises},{id:'t2',name:'Old',baseSplit:'upper',exercises:cap.exercises.map(e=>({n:e.n,t:e.t,sets:e.sets,reps:e.reps,rest:e.rest,p:e.p}))}];
      applyWorkoutTemplate('t1'); let L=S.sessions[k].gym.exList;
      check(L[0].anchor&&L[1].lead&&!L[2].lead,'template lost lead roles');
      applyWorkoutTemplate('t2'); L=S.sessions[k].gym.exList;
      check(L[0].anchor&&L[1].lead,'old template roles not inferred');
      const sw=swapPrescription({n:'Bench Press (Barbell)',anchor:true,reps:4,sets:4,rest:210,p:1},{sets:[]},'Dumbbell Lateral Raises','Shoulders',k);
      check(sw.exercise.reps>=8&&sw.exercise.reps<=12&&sw.exercise.rest===90,'accessory inherited the lead dose: '+sw.exercise.reps+'@'+sw.exercise.rest);
    });
    test('restore is one transaction: unusable backups, quota failures and catalogue leaks are all rejected', () => {
      reset(); S.history=[history('2026-09-29',[set(100,8)])]; saveS();
      const before=localStorage.getItem('pf_v4'), prevS=S, good=JSON.parse(before);
      for(const bad of [{daySched:null},{shoes:{}},{dayConfig:[]}]){
        let msg=''; try{ validateBackupState(Object.assign(JSON.parse(before),bad)); }catch(e){ msg=e.message; }
        check(/Invalid backup/.test(msg),'unusable field accepted: '+JSON.stringify(bad));
      }
      const cat=EQUIPMENT_CATALOGUE[0], orig=migrateState, poisoned=JSON.parse(before);
      poisoned.customCatItems={[cat.id]:[{n:'Leaked Test Machine'}]};
      migrateState=function(){ rehydrateCustomCatalogues(); throw new Error('boom'); };
      try{ check(_commitRestore(poisoned)===false,'failed migration committed'); } finally { migrateState=orig; }
      check(S===prevS&&localStorage.getItem('pf_v4')===before&&!cat.items.some(i=>i.n==='Leaked Test Machine'),'rejected backup leaked into state, storage or catalogue');
      const setItem=Storage.prototype.setItem; Storage.prototype.setItem=function(k,v){ if(k==='pf_v4') throw new Error('QuotaExceededError'); return setItem.call(this,k,v); };
      try{ check(_commitRestore(JSON.parse(before))===false,'quota failure reported success'); } finally { Storage.prototype.setItem=setItem; }
      check(S===prevS&&localStorage.getItem('pf_v4')===before,'quota failure changed state');
      good.weekFocus='hybrid'; check(_commitRestore(good)&&S.weekFocus==='muscle'&&JSON.parse(localStorage.getItem('pf_v4')).weekFocus==='muscle','migrated restore not written once: '+window._lastRestoreError);
    });
    test('Strength roles survive swaps and live re-plans; role changes use one real set', () => {
      reset(); S.weekFocus='power'; const k=dKey(vDate);
      const lead3=(name,extra)=>({id:1,date:'2026-09-29',type:'gym',trainingFocus:'power',exercises:[Object.assign({name,targetReps:4,plannedWorkSets:3,sets:[set(100,4),set(100,4),set(100,4)]},extra)]});
      S.history=[lead3('Chest Press Machine',{lead:true})];
      S.sessions[k]={gym:{intensity:'standard',exercises:{},cardio:{},cardioBlocks:{},exList:[{n:'Barbell Back Squat',anchor:true,reps:4,sets:4},{n:'Plate-Loaded Incline Press',reps:7,sets:3,p:1}]}};
      const sw=swapPrescription(S.sessions[k].gym.exList[1],{sets:[]},'Chest Press Machine','Chest',k);
      check(Number(sw.data.sets[0].weight)<100,'swap into a support slot progressed lead work: '+sw.data.sets[0].weight);
      // Sets logged as lead work, saved after a re-plan put the row in a support slot
      const hist=lead3('Cable Low Row',{lead:false}); hist.exercises[0].sets.forEach(x=>x.lead=true); S.history=[hist];
      S.sessions[k].gym.exList=[{n:'Barbell Back Squat',anchor:true,reps:4,sets:4},{n:'Cable Low Row',reps:7,sets:3}];
      check(getLastExSession('Cable Low Row').lead===true,'set-level role ignored');
      const p=getProgression('Cable Low Row',7,3,1); check(p.weight<100,'re-planned lead work progressed as support: '+JSON.stringify(p));
      hist.exercises[0].sets[2].lead=false; check(!getLastExSession('Cable Low Row').ceilingHit,'mixed-role work allowed an increase');
      // Role change: the e1RM comes from one completed set, not the heaviest load with the most reps
      const sup={id:3,date:'2026-09-29',type:'gym',trainingFocus:'power',exercises:[{name:'Bench Press (Barbell)',lead:false,targetReps:7,plannedWorkSets:3,sets:[set(100,7),set(100,7),Object.assign(set(40,15),{repsEdited:true})]}]};
      S.history=[sup]; S.sessions[k].gym.exList=[{n:'Bench Press (Barbell)',anchor:true,reps:4,sets:4}];
      const q=getProgression('Bench Press (Barbell)',4,4,1); check(q.weight<=105,'role change mixed load and reps: '+JSON.stringify(q));
      check(nextProgressionWeight('Bench Press (Barbell)',100,'hybrid',true)===nextProgressionWeight('Bench Press (Barbell)',100,'muscle',true),'hybrid resave increment');
    });
    test('cross-class swaps take the destination set count; legacy templates infer from their own split', () => {
      reset(); S.weekFocus='power'; const k=dKey(vDate);
      S.sessions[k]={gym:{intensity:'standard',exercises:{},cardio:{},cardioBlocks:{},exList:[{n:'Bench Press (Barbell)',anchor:true,reps:4,sets:4,rest:210,p:1}]}};
      const sw=swapPrescription(S.sessions[k].gym.exList[0],{sets:[]},'Dumbbell Lateral Raises','Shoulders',k);
      check(sw.exercise.sets===3&&workSetRange(sw.exercise,'power')[1]<=4,'accessory kept lead volume: '+sw.exercise.sets+' / '+workSetRange(sw.exercise,'power')[1]);
      S.workoutTemplates=[{id:'p',name:'Old Pull',baseSplit:'pull',exercises:[{n:'Lat Pull-Down Machine',sets:4,reps:8},{n:'Cable Low Row',sets:4,reps:10},{n:'Dumbbell Bicep Curls',sets:3,reps:10}]},
        {id:'n',name:'New',roles:1,baseSplit:'upper',exercises:[{n:'Bench Press (Barbell)',sets:4,reps:8},{n:'Cable Low Row',sets:4,reps:10}]}];
      applyWorkoutTemplate('p'); let L=S.sessions[k].gym.exList; check(L[0].anchor&&!L[1].lead,'Pull row marked as an Upper lead');
      applyWorkoutTemplate('n'); L=S.sessions[k].gym.exList; check(!L[0].anchor&&!L[1].lead,'role-aware template re-inferred roles');
      S.setup.gymDays=[]; renderPlanProgramCard(); check(!/next:/.test(el('planProgramCard').textContent),'zero gym days still shows a next split');
      _lastSeenDayKey='2000-01-01'; window.dispatchEvent(new Event('focus')); check(_lastSeenDayKey===dKey(new Date()),'focus does not refresh a stale day');
    });
    test('restore rejects malformed workout snapshots; rollover never moves a pending save or a live workout', () => {
      reset(); buildTodayWorkout(); saveS(); const k=dKey(vDate), snap=JSON.parse(localStorage.getItem('pf_v4'));
      snap.sessions[k].gym.exList={0:{n:'Bench Press (Barbell)'}};
      let msg=''; try{ validateBackupState(snap); }catch(e){ msg=e.message; } check(/exercise list/.test(msg),'object exList accepted: '+msg);
      reset(); const g=GS(dKey(vDate))||(S.sessions[dKey(vDate)]={gym:{intensity:'standard',exercises:{},cardio:{},cardioBlocks:{}}}).gym;
      buildTodayWorkout(); const kk=dKey(vDate); GS(kk).exercises[0]={sets:[{weight:'100',reps:'8',type:'wk',done:true}]};
      openModal('saveModal'); _lastSeenDayKey='2000-01-01'; window.dispatchEvent(new Event('focus'));
      check(_lastSeenDayKey==='2000-01-01'&&dKey(vDate)===kk,'rollover ran under an open sheet');
      closeModal('saveModal'); window.dispatchEvent(new Event('focus'));
      check(_lastSeenDayKey===dKey(new Date())&&dKey(vDate)===kk,'rollover moved an unsaved workout in progress');
      _pendingSaveTarget={k:kk,mode:'gym'}; vDate=new Date('2026-10-02T12:00:00'); confirmSave();
      check(S.history.some(h=>h.date===kk&&h.type==='gym'),'save sheet saved the wrong day');
      document.querySelectorAll('.mo').forEach(m=>m.classList.remove('show'));
    });
    test('mixed-role history only informs the role being prescribed; role-only changes do not block progression', () => {
      reset(); S.weekFocus='power'; const k=dKey(vDate);
      const sx=(w,r,lead)=>Object.assign(set(w,r),lead==null?{}:{lead});
      const h=(sets)=>[{id:1,date:'2026-09-29',type:'gym',trainingFocus:'power',exercises:[{name:'Cable Low Row',targetReps:7,plannedWorkSets:3,sets}]}];
      S.sessions[k]={gym:{intensity:'standard',exercises:{},cardio:{},cardioBlocks:{},exList:[{n:'Barbell Back Squat',anchor:true,reps:4,sets:4},{n:'Cable Low Row',reps:7,sets:3}]}};
      S.history=h([sx(100,4,true),sx(80,7,false),sx(80,7,false)]);
      let p=getProgression('Cable Low Row',7,3,1); check(p.weight<=80,'support dose took the lead load: '+JSON.stringify(p));
      S.history=h([sx(100,4),sx(100,7,false),sx(100,7,false),sx(100,7,false)]);
      p=getProgression('Cable Low Row',7,3,1); check(p.weight<=100,'partly tagged history added load: '+JSON.stringify(p));
      const g=summarizeWorkSets([sx(100,10,true),sx(100,10,true),sx(100,10,false)].map(x=>Object.assign(x,{targetReps:10})),'general','Cable Low Row',3,10);
      check(g.ceilingHit,'role-only change blocked General progression');
      S.sessions[k].gym.exList=[{n:'Dumbbell Lateral Raises',anchor:true,reps:10,sets:3,p:3}];
      const sw=swapPrescription(S.sessions[k].gym.exList[0],{sets:[]},'Bench Press (Barbell)','Chest',k);
      check(sw.exercise.p===1,'new main lift kept accessory priority: '+sw.exercise.p);
      S.setup.gymDays=[]; const html=renderGymSplitFamilies((x,i)=>i.recommended?'[REC]':'',null);
      check(!/\[REC\]|recommended for/.test(html),'zero gym days still recommends in the switcher');
    });
    test('restore rejects bad orders, warm-ups and run splits; history keeps each role\'s planned sets', () => {
      reset(); buildTodayWorkout(); saveS(); const k=dKey(vDate), base=localStorage.getItem('pf_v4');
      const bad=(mut)=>{ const d=JSON.parse(base); mut(d); try{ validateBackupState(d); return ''; }catch(e){ return e.message; } };
      const n=JSON.parse(base).sessions[k].gym.exList.length;
      check(/order/.test(bad(d=>{d.sessions[k].gym.exOrder=[...Array(n).keys()];d.sessions[k].gym.exOrder[0]=999;})),'out-of-range exOrder accepted');
      check(bad(d=>{d.sessions[k].gym.exOrder=[0,1,2,3,4,5,6,7,8,9,10,11].slice(0,n+2);})==='','repairable longer order rejected');
      check(/warm-up/.test(bad(d=>{d.sessions['2026-09-20']={home:{exercises:{0:{sets:[],warmupPlan:{}}}}};})),'object warm-up accepted');
      check(/run splits/.test(bad(d=>{d.history.push({date:'2026-09-21',type:'run',splits:'1,2'});})),'string run splits accepted');
      // 3 of 4 lead sets done plus one support set: not a completed lead prescription
      S.weekFocus='power'; const sx=(w,r,lead,done=true)=>Object.assign(set(w,r,'wk',done),{lead,targetReps:lead?4:7});
      S.history=[{id:1,date:'2026-09-29',type:'gym',trainingFocus:'power',exercises:[{name:'Cable Low Row',targetReps:4,plannedWorkSets:5,
        sets:[sx(100,4,true),sx(100,4,true),sx(100,4,true),sx(100,'',true,false),sx(100,7,false)]}]}];
      S.sessions[k]={gym:{intensity:'standard',exercises:{},cardio:{},cardioBlocks:{},exList:[{n:'Cable Low Row',anchor:true,reps:4,sets:4}]}};
      const last=getLastExSession('Cable Low Row',undefined,true), p=getProgression('Cable Low Row',4,4,1);
      check(!last.ceilingHit&&p.weight<=100,'unfinished lead work counted as complete: '+JSON.stringify(p));
      // a pre-role snapshot: the set's own Strength target decides its role on re-plan
      const g={trainingFocus:'power',exercises:{1:{sets:[Object.assign(set(100,4),{targetReps:4}),Object.assign(set(100,7),{targetReps:7})]}},exList:[{n:'Bench Press (Barbell)',anchor:true},{n:'Cable Low Row'}],cardioBlocks:{}};
      _replanSession(k,g); check(g.exercises[1].sets[0].lead===true&&g.exercises[1].sets[1].lead===false,'legacy backfill ignored the set target');
    });
    test('rollover moves Today only once the shown workout is no longer under way', () => {
      reset(); const kk=dKey(vDate);
      S.sessions[kk]={gym:{intensity:'standard',exercises:{},cardio:{},cardioBlocks:{a:{timer:{running:true,startedAt:Date.now(),durMs:60000}}}}};
      _lastSeenDayKey=kk; _rolloverPending=false; window.dispatchEvent(new Event('focus'));
      check(_lastSeenDayKey===dKey(new Date())&&_rolloverPending&&dKey(vDate)===kk,'running cardio did not hold Today');
      S.sessions[kk].gym.cardioBlocks={}; window.dispatchEvent(new Event('focus'));
      check(!_rolloverPending&&dKey(vDate)===dKey(new Date()),'deferred advance never happened');
    });
    test('restore normalises numeric text, rejects bad measurements and render-checks every page', () => {
      reset(); buildTodayWorkout(); saveS(); const base=localStorage.getItem('pf_v4');
      const bad=(mut)=>{ const d=JSON.parse(base); mut(d); try{ validateBackupState(d); return ''; }catch(e){ return e.message; } };
      check(/measurement/.test(bad(d=>{d.measurements=[null];})),'null measurement accepted');
      check(/measurement waist/.test(bad(d=>{d.measurements=[{date:'2026-09-20',waist:'abc'}];})),'text measurement accepted');
      check(/distance/.test(bad(d=>{d.history.push({id:9,date:'2026-09-21',type:'run',distance:'three'});})),'non-numeric distance accepted');
      const good=JSON.parse(base);
      good.history.push({id:91,date:'2026-09-21',type:'run',day:'tue',phase:'Base',week:1,distance:'3',duration:'30'});
      good.measurements=[{date:'2026-09-20',waist:'34.5'}]; good.weights.push({date:'2026-09-20',w:'200',bf:null});
      check(_commitRestore(validateBackupState(good))===true,'numeric-text backup rejected: '+window._lastRestoreError);
      const r=S.history.find(h=>h.id===91);
      check(r.distance===3&&r.duration===30&&S.measurements[0].waist===34.5&&S.weights.slice(-1)[0].w===200,'numeric text not normalised');
      openHistDetail(91); check(/3\.0/.test(el('histMC').innerHTML),'run detail did not render'); closeModal('histModal');
      // a shape the validator misses still fails before the write, and the pages repaint live data
      const live=localStorage.getItem('pf_v4'), orig=window.buildBodyPage, poisoned=JSON.parse(live); poisoned.profile.name='POISON';
      window.buildBodyPage=function(){ if(S.profile.name==='POISON') throw new Error('body broke'); return orig.apply(this,arguments); };
      try{ check(_commitRestore(poisoned)===false&&localStorage.getItem('pf_v4')===live&&S.profile.name!=='POISON','page-breaking backup committed'); }
      finally{ window.buildBodyPage=orig; }
      check(!el('histModal').classList.contains('show'),'render check left the history sheet open');
    });
    test('restore validates nutrition, fasts and templates and renders the candidate off screen', () => {
      reset(); buildTodayWorkout(); saveS(); const k=dKey(vDate), base=localStorage.getItem('pf_v4');
      const bad=(mut)=>{ const d=JSON.parse(base); mut(d); try{ validateBackupState(d); return ''; }catch(e){ return e.message; } };
      check(/fast/.test(bad(d=>{d.fastLog=[null];})),'null fast accepted');
      check(/saved workout|workoutTemplates/.test(bad(d=>{d.workoutTemplates=[null];})),'null template accepted');
      check(/saved workout/.test(bad(d=>{d.workoutTemplates=[{name:'x'}];})),'template without exercises accepted');
      check(/distance/.test(bad(d=>{d.history.push({id:7,date:'2026-09-21',type:'run',distance:[3]});})),'array distance accepted');
      check(/food cal/.test(bad(d=>{d.nutLog[k]={lunch:[{n:'x',cal:[100]}]};})),'array calories accepted');
      { const d=JSON.parse(base); d.history.push({id:'1);alert(1',date:'2026-09-21',type:'run',distance:1});
        check(_commitRestore(validateBackupState(d))&&S.history.every(h=>Number.isSafeInteger(h.id)),'script-like history id kept'); }
      // numeric text in food rows is summed, not concatenated
      const good=JSON.parse(base); good.nutLog[k]={lunch:[{n:'A',cal:'100',pro:'10'},{n:'B',cal:'100',pro:'5'}],water:'8'};
      good.history.push({id:92,date:'2026-09-21',type:'gym',day:'Upper',focus:'<b id="mk">x</b>',exercises:[]});
      check(_commitRestore(validateBackupState(good))===true,'nutrition backup rejected: '+window._lastRestoreError);
      check(_dayNutTotals(S.nutLog[k]).cal===200&&S.nutLog[k].water===8,'food numbers not normalised: '+_dayNutTotals(S.nutLog[k]).cal);
      check(!document.getElementById('mk'),'restore check mounted imported markup');
      openHistDetail(92); check(!document.getElementById('mk')&&/&lt;b/.test(el('histMC').innerHTML),'history detail did not escape focus'); closeModal('histModal');
      renderHistory(); check(!document.getElementById('mk'),'history list did not escape focus');
      // a failed final write leaves the screen, the open sheet, timers and selection exactly as they were
      switchPage('history',null); const live=localStorage.getItem('pf_v4'), listHtml=el('page-history').innerHTML;
      openHistDetail(92); const title=el('histMT').textContent, ifBefore=_ifInterval, selBefore=selHistId;
      const cand=JSON.parse(live); cand.history=[{id:93,date:'2026-09-22',type:'run',day:'Wed',distance:2}];
      const setItem=Storage.prototype.setItem; Storage.prototype.setItem=function(){ throw new Error('quota'); };
      try{ check(_commitRestore(validateBackupState(cand))===false,'quota failure reported success'); } finally { Storage.prototype.setItem=setItem; }
      check(el('page-history').innerHTML===listHtml&&localStorage.getItem('pf_v4')===live,'failed write left the candidate on screen');
      check(el('histMT').textContent===title&&el('histModal').classList.contains('show')&&_ifInterval===ifBefore&&selHistId===selBefore,'failed restore changed the open sheet, timers or selection');
      closeModal('histModal'); switchPage('today',null);
    });
    test('imported names render as text; history ids are unique; templates and fasts are checked', () => {
      reset(); buildTodayWorkout(); saveS(); const k=dKey(vDate), base=localStorage.getItem('pf_v4');
      const bad=(mut)=>{ const d=JSON.parse(base); mut(d); try{ validateBackupState(d); return ''; }catch(e){ return e.message; } };
      check(/saved workout sets/.test(bad(d=>{d.workoutTemplates=[{name:'T',exercises:[{n:'Bench Press (Barbell)',setData:{length:2}}]}];})),'object setData accepted');
      check(/saved workout set weight/.test(bad(d=>{d.workoutTemplates=[{name:'T',exercises:[{n:'Bench Press (Barbell)',setData:[{weight:[1]}]}]}];})),'array set weight accepted');
      check(/fast/.test(bad(d=>{d.fastLog=[{start:''}];})),'blank fast start accepted');
      const mk=(id)=>'<i id="'+id+'">x</i>';
      const good=JSON.parse(base);
      good.history=[{id:5,date:'2026-09-20',type:'gym',day:'Upper',focus:'f',exercises:[{name:mk('hx'),sets:[{weight:'100',reps:'5',done:true,type:'wk'}]}]},
        {id:5,date:'2026-09-21',type:'gym',day:'Lower',focus:'g',exercises:[]},{id:'',date:'2026-09-22',type:'run',day:'Wed',distance:2}];
      good.workoutTemplates=[{name:mk('tx'),v:2,exercises:[{n:mk('tex'),sets:3,reps:8,setData:[{type:'wk',weight:'100',reps:'8'}]}]}];
      good.nutLog[k]={lunch:[{n:mk('fx'),cal:100}]};
      good.fastLog=[{start:'2026-09-22T08:00:00.000Z',end:null,protocol:'16:8'}];
      check(_commitRestore(validateBackupState(good))===true,'restore rejected: '+window._lastRestoreError);
      const ids=S.history.map(h=>h.id); check(new Set(ids).size===3&&ids.every(Number.isFinite),'history ids not unique numbers: '+JSON.stringify(ids));
      check(typeof S.fastLog[0].start==='number'&&S.fastLog[0].start===Date.parse('2026-09-22T08:00:00.000Z'),'ISO fast start not converted');
      renderHistory(); buildPlan(); buildSavedTemplates(); buildNutritionPage();
      check(!['hx','tx','tex','fx'].some(id=>document.getElementById(id)),'imported names became HTML: '+['hx','tx','tex','fx'].filter(id=>document.getElementById(id)));
      openHistDetail(ids[1]); check(/lower/i.test(el('histMT').textContent)&&!/upper/i.test(el('histMT').textContent),'second duplicate opened the first workout'); closeModal('histModal');
      selHistId=ids[1]; const n=S.history.length; deleteHist(); check(S.history.length===n-1,'one delete removed '+(n-S.history.length)+' workouts');
      closeModal('confirmModal');
    });
    test('imported fields stay text, handlers survive quotes, and every record list gets safe unique ids', () => {
      reset(); buildTodayWorkout(); saveS(); const k=dKey(vDate), base=localStorage.getItem('pf_v4');
      const mk=(id)=>'<i id="'+id+'">x</i>';
      const good=JSON.parse(base);
      good.history=[{id:1e20,date:'2026-09-20',type:'gym',day:'Upper',focus:'f',exercises:[{name:'Row',sets:[{weight:'100',reps:'5',done:true,type:mk('st')}]}]},
        {id:1e20,date:'2026-09-21',type:'gym',day:'Lower',focus:'g',exercises:[]},{id:'',date:'2026-09-22',type:'run',day:'Wed',distance:2,injuryTag:mk('inj')},{id:0,date:'2026-09-23',type:'run',day:'Thu',distance:1}];
      good.workoutTemplates=[{id:'abc',name:'T',v:2,exercises:[{n:'Bench Press (Barbell)',t:mk('tt'),sets:'3',reps:mk('rp'),rest:'90 seconds'}]}];
      good.nutLog[k]={lunch:[{n:'Oats',srv:mk('srv'),cal:100}]};
      check(_commitRestore(validateBackupState(good))===true,'restore rejected: '+window._lastRestoreError);
      const ids=S.history.map(h=>h.id); check(new Set(ids).size===4&&ids.every(i=>Number.isSafeInteger(i)&&i>0),'history ids not unique safe integers: '+JSON.stringify(ids));
      const t=S.workoutTemplates[0]; check(Number.isSafeInteger(t.id)&&t.id>0&&t.exercises[0].rest===90&&t.exercises[0].sets===3,'template id/rest not normalised: '+JSON.stringify(t));
      renderHistory(); S.history.forEach(h=>{ openHistDetail(h.id); closeModal('histModal'); }); buildSavedTemplates(); buildNutritionPage();
      check(!['st','inj','rp','srv'].some(id=>document.getElementById(id)),'imported field became HTML: '+['st','inj','rp','srv'].filter(id=>document.getElementById(id)));
      openLoadTemplate(t.id); check(el('loadTemplateModal')?el('loadTemplateModal').classList.contains('show'):true,'Load did not open'); document.querySelectorAll('.mo.show').forEach(m=>m.classList.remove('show'));
      selHistId=ids[1]; const n=S.history.length; deleteHist(); check(S.history.length===n-1,'one delete removed '+(n-S.history.length));
      // a quote in an exercise name survives the Info, Chart and Swap handlers
      check(jsArg('a"b\'c\\d')==='a&quot;b\\&#39;c\\\\d','jsArg encoding');
      reset(); S.workoutTemplates=[{id:7,name:'Q',v:2,exercises:[{n:'Curl "Pro" 12\' Bar',t:'Biceps',sets:3,reps:10,rest:60,p:1}]}];
      // an unknown name would be swapped for an available exercise; keep it as written
      const _safe=window.getEquipmentSafeExercise; window.getEquipmentSafeExercise=function(e){ return e; };
      try{ applyWorkoutTemplate(7); switchPage('today',null); buildTodayWorkout(); } finally { window.getEquipmentSafeExercise=_safe; }
      let threw=null;
      const btn=[...document.querySelectorAll('#page-today [onclick^="openExInfo"]')].find(b=>/Pro/.test(b.getAttribute('onclick')));
      const onErr=(e)=>{ threw=e.message||String(e); }; window.addEventListener('error',onErr);
      try{ btn&&btn.click(); }catch(e){ threw=e.message; } finally{ window.removeEventListener('error',onErr); }
      check(btn&&!threw,'quoted name broke the Info handler: '+(btn?threw:'no Info button for the added exercise: '+getRenderedExList(dKey(vDate)).map(e=>e.n).join('|')));
      document.querySelectorAll('.mo.show').forEach(m=>m.classList.remove('show'));
    });
    test('one delete removes one gym or food; composed labels stay text; plain text is not escaped', () => {
      reset(); buildTodayWorkout(); saveS(); const k=dKey(vDate), base=localStorage.getItem('pf_v4');
      const mk=(id)=>'<i id="'+id+'">x</i>';
      const good=JSON.parse(base); const g0=good.gymProfiles[0];
      good.gymProfiles=[g0,Object.assign({},g0,{name:'Second'}),Object.assign({},g0,{name:'Third'})];
      good.customFoods=[{n:'Bar',cal:100,pro:5},{n:'Bar',cal:200,pro:9},{n:'Bar',cal:100,pro:5}];
      check(_commitRestore(validateBackupState(good))===true,'restore rejected: '+window._lastRestoreError);
      const gids=S.gymProfiles.map(g=>g.id); check(new Set(gids).size===3&&gids[0]===g0.id,'gym ids not unique: '+gids);
      check(S.customFoods.map(f=>f.n).join('|')==='Bar|Bar (2)','duplicate foods not resolved: '+S.customFoods.map(f=>f.n));
      S.activeGymId=gids[1]; deleteActiveGym(); confirmYes&&confirmYes();
      check(S.gymProfiles.length===2,'one delete removed '+(3-S.gymProfiles.length)+' gym profiles');
      deleteCustomFood(encodeURIComponent('Bar')); confirmYes&&confirmYes();
      check(S.customFoods.length===1&&S.customFoods[0].n==='Bar (2)','one delete removed '+(2-S.customFoods.length)+' foods');
      // composed labels
      const parse=(h)=>{ const d=document.createElement('div'); d.innerHTML=h; return d; };
      check(!parse(_eqItemRow({n:'Rack',sub:'s',note:mk('eqn')},{id:'c'},getActiveGym(),{},{})).querySelector('#eqn'),'equipment note became HTML');
      S.sessions[k]=S.sessions[k]||{}; S.sessions[k].extraActivities=[{name:'Walk',duration:mk('xa'),notes:'n'}];
      const xa=buildExtraActivitiesCard(k); check(!(typeof xa==='string'?parse(xa).querySelector('#xa'):document.getElementById('xa')),'activity metadata became HTML');
      renderBevSearch(mk('bq')); check(!document.getElementById('bq'),'beverage search echoed HTML');
      // plain-text outputs keep the characters as typed
      const tk=dKey(new Date()); S.planOffset=0; S.dayConfig[tk]=Object.assign({},S.dayConfig[tk],{note:'say "hi" &quot;'}); switchPage('plan',null); buildPlanCalendar();
      const cell=[...document.querySelectorAll('[title]')].find(e=>/say/.test(e.getAttribute('title')));
      check(cell&&cell.getAttribute('title')==='say "hi" &quot;','tooltip changed the note: '+(cell&&cell.getAttribute('title')));
      document.querySelectorAll('.mo.show').forEach(m=>m.classList.remove('show'));
    });
    test('text keys keep existing names, never break references, and one delete removes one record', () => {
      reset(); buildTodayWorkout(); saveS(); const base=localStorage.getItem('pf_v4');
      const good=JSON.parse(base); const g0=good.gymProfiles[0];
      good.customFoods=[{n:'Oats',cal:100},{n:'Oats',cal:150},{n:'Oats (2)',cal:250},{n:'Oats',cal:150}];
      good.gymProfiles=[Object.assign({},g0,{id:'constructor',name:'C'}),Object.assign({},g0,{id:'my-pf',name:'A'}),Object.assign({},g0,{id:'my-pf',name:'B'}),Object.assign({},g0,{id:'my-pf-2',name:'D'})];
      good.activeGymId='constructor'; good.history=[{id:1,date:'2026-09-20',type:'gym',gymId:'constructor',exercises:[]}];
      good.customRestProtocols=[{id:'walk',name:'Walk',dur:'20 min',isCustom:true},{id:'walk',name:'Walk 2',dur:'30 min',isCustom:true}];
      good.customCatItems={freeweights:[{n:'Sandbag',sub:'a',isCustom:true},{n:'Sandbag',sub:'b',isCustom:true}]};
      good.customExCatItems={chest:[{n:'Floor Press',muscles:'Chest',isCustom:true},{n:'Floor Press',muscles:'Chest',isCustom:true}]};
      check(_commitRestore(validateBackupState(good))===true,'restore rejected: '+window._lastRestoreError);
      check(S.customFoods.map(f=>f.n+':'+f.cal).join('|')==='Oats:100|Oats (3):150|Oats (2):250','food names not stable: '+S.customFoods.map(f=>f.n+':'+f.cal));
      check(S.gymProfiles.map(g=>g.id).join('|')==='constructor|my-pf|my-pf-3|my-pf-2'&&S.activeGymId==='constructor'&&S.history[0].gymId==='constructor','gym ids or references broken: '+S.gymProfiles.map(g=>g.id)+' active='+S.activeGymId);
      check(S.customRestProtocols.map(p=>p.id).join('|')==='walk|walk-2','rest ids not unique: '+S.customRestProtocols.map(p=>p.id));
      check(S.customCatItems.freeweights.map(i=>i.n).join('|')==='Sandbag|Sandbag (2)','equipment names not unique');
      check(S.customExCatItems.chest.length===1,'exact duplicate custom exercise kept');
      deleteCustomRestActivity('walk'); confirmYes(); check(S.customRestProtocols.length===1,'rest delete removed '+(2-S.customRestProtocols.length));
      deleteCustomEquipment('Sandbag','freeweights'); check(S.customCatItems.freeweights.length===1,'equipment delete removed '+(2-S.customCatItems.freeweights.length));
      check(_withoutFirst([{n:'a'},{n:'a'}],x=>x.n==='a').length===1,'_withoutFirst');
      // text that still reached markup
      const mk=(id)=>'<i id="'+id+'">x</i>';
      const parse=(h)=>{ const d=document.createElement('div'); d.innerHTML=h; return d; };
      S.customRestProtocols[0].dur=mk('rd'); buildRestDayMgmtPage(); check(!document.getElementById('rd'),'rest duration became HTML');
      S.history=[{id:3,date:'2026-09-20',type:'gym',day:'Upper',focus:'f',exercises:[]}]; _histSearch=mk('hs'); renderHistory();
      check(!document.getElementById('hs'),'history search echoed HTML'); _histSearch='';
      S.strengthNotes={}; const sk=getStrKey('Bench Press (Barbell)'); if(sk){ S.strengthNotes[sk]=mk('sn'); buildTodayWorkout(); check(!document.getElementById('sn'),'strength note became HTML'); S.strengthNotes={}; }
      document.querySelectorAll('.mo.show').forEach(m=>m.classList.remove('show'));
    });
    test('generated names avoid every shared namespace; shared settings outlive a sibling delete; rest data is checked', () => {
      reset(); buildTodayWorkout(); saveS(); const base=localStorage.getItem('pf_v4');
      const mk=(id)=>'<i id="'+id+'">x</i>';
      const good=JSON.parse(base);
      good.customCatItems={free_weight_stations:[{n:'Synthetic Pad',sub:'a',isCustom:true},{n:'Synthetic Pad',sub:'b',isCustom:true}],functional_stations:[{n:'Synthetic Pad (2)',sub:'c',isCustom:true}]};
      good.gymProfiles[0].equipment=(good.gymProfiles[0].equipment||[]).concat(['Synthetic Pad (2)']);
      good.customExInfo=Object.assign({},good.customExInfo,{'Synthetic Pad (2)':{steps:[mk('gs')],mistakes:[mk('gm')],tips:[mk('gt')]}});
      const bi=REST_PROTOCOLS[0].id;
      good.enabledRestActivities=Object.assign({},good.enabledRestActivities,{[bi]:false});
      good.customRestProtocols=[{id:bi,name:'Mine',dur:'5 min',requiredAny:[mk('rq')],steps:['a'],isCustom:true}];
      check(_commitRestore(validateBackupState(good))===true,'restore rejected: '+window._lastRestoreError);
      const names=[].concat(S.customCatItems.free_weight_stations,S.customCatItems.functional_stations).map(i=>i.n).sort();
      check(names.join('|')==='Synthetic Pad|Synthetic Pad (2)|Synthetic Pad (3)','generated name collided: '+names);
      const gen=S.customCatItems.free_weight_stations.find(i=>i.n!=='Synthetic Pad');
      deleteCustomEquipment(gen.n,'free_weight_stations');
      check(S.gymProfiles[0].equipment.includes('Synthetic Pad (2)')&&S.customExInfo['Synthetic Pad (2)'],'sibling delete cleared another item\'s gym setting or guide');
      const cr=S.customRestProtocols[0]; check(cr.id!==bi&&S.enabledRestActivities[bi]===false,'custom rest kept a built-in id: '+cr.id);
      buildRestDayMgmtPage(); check(!document.getElementById('rq'),'rest requirement became HTML');
      openExerciseInfoModal('Synthetic Pad (2)',''); check(!['gs','gm','gt'].some(id=>document.getElementById(id)),'guide list became HTML');
      document.querySelectorAll('.mo.show').forEach(m=>m.classList.remove('show'));
      deleteCustomRestActivity(cr.id); confirmYes(); check(S.enabledRestActivities[bi]===false,'deleting the custom activity changed the built-in preference');
      const bad=(mut)=>{ const d=JSON.parse(base); mut(d); try{ validateBackupState(d); return ''; }catch(e){ return e.message; } };
      check(/rest activity name/.test(bad(d=>{d.customRestProtocols=[{id:'x',name:{a:1}}];})),'object rest name accepted');
      check(/rest activity steps/.test(bad(d=>{d.customRestProtocols=[{id:'x',name:'X',steps:[{}]}];})),'object rest step accepted');
      // the live catalogue keeps rehydrated custom items: take them out for the tests that follow
      deleteCustomEquipment('Synthetic Pad','free_weight_stations'); deleteCustomEquipment('Synthetic Pad (2)','functional_stations');
      check(!EQUIPMENT_CATALOGUE.some(c=>c.items.some(i=>/^Synthetic Pad/.test(i.n))),'custom equipment left in the catalogue');
    });
    test('equipment and exercises share one namespace; rest repair is stable; built-ins survive custom deletes', () => {
      reset(); buildTodayWorkout(); saveS(); const base=localStorage.getItem('pf_v4');
      const good=JSON.parse(base);
      good.customCatItems={free_weight_stations:[{n:'Synthetic Cross',sub:'a',isCustom:true},{n:'Synthetic Cross',sub:'b',isCustom:true}]};
      good.customExCatItems={ex_dumbbell:[{n:'Synthetic Cross (2)',muscles:'Chest',isCustom:true},{n:'Floor Press',muscles:'Chest',isCustom:true}],ex_chest_machine:[{n:'Floor Press',muscles:'Triceps',isCustom:true}]};
      good.customExInfo=Object.assign({},good.customExInfo,{'Synthetic Cross (2)':{steps:['s']}});
      good.enabledExercises=Object.assign({},good.enabledExercises,{'ex_chest_machine::Floor Press':false});
      const bi=REST_PROTOCOLS[0].id;
      good.enabledRestActivities=Object.assign({},good.enabledRestActivities,{[bi]:false});
      good.customRestProtocols=[{id:bi,name:'A',dur:12,isCustom:true},{id:bi,name:'B',isCustom:true},{id:bi,name:'A',dur:12,isCustom:true}];
      const builtinEq=EQUIPMENT_CATALOGUE[1].items[0].n;
      good.customCatItems.cables=[{n:builtinEq,sub:'mine',isCustom:true}];
      check(_commitRestore(validateBackupState(good))===true,'restore rejected: '+window._lastRestoreError);
      const eq=S.customCatItems.free_weight_stations.map(i=>i.n); check(eq.join('|')==='Synthetic Cross|Synthetic Cross (3)','equipment took an exercise name: '+eq);
      deleteCustomEquipment('Synthetic Cross (3)','free_weight_stations'); check(S.customExInfo['Synthetic Cross (2)'],'equipment delete erased an exercise guide');
      check(S.enabledExercises['ex_chest_machine::Floor Press (2)']===false&&!('ex_chest_machine::Floor Press' in S.enabledExercises),'renamed exercise lost its setting');
      const rp=S.customRestProtocols; check(rp.length===2&&rp.every(p=>p.id!==bi&&S.enabledRestActivities[p.id]!==false)&&S.enabledRestActivities[bi]===false,'rest repair wrong: '+JSON.stringify(rp.map(p=>p.id))+' '+JSON.stringify(S.enabledRestActivities));
      check(rp[0].dur==='12 min','numeric rest duration not normalised: '+rp[0].dur);
      // repair is idempotent, so a cold start (migrate, then repair once catalogues load) matches a restore
      const snap=JSON.stringify([S.customRestProtocols,S.customCatItems,S.customExCatItems,S.enabledExercises,S.enabledRestActivities]);
      migrateState(); _repairTextKeys(); check(JSON.stringify([S.customRestProtocols,S.customCatItems,S.customExCatItems,S.enabledExercises,S.enabledRestActivities])===snap,'repair is not idempotent');
      deleteCustomEquipment(builtinEq,'cables'); check(EQUIPMENT_CATALOGUE[1].items.some(i=>i.n===builtinEq),'custom delete removed the built-in row');
      // clean the live catalogues for later tests
      deleteCustomEquipment('Synthetic Cross','free_weight_stations');
      EXERCISE_CATALOGUE.forEach(c=>{ c.items=c.items.filter(i=>!(i.isCustom&&/^(Synthetic Cross|Floor Press)/.test(i.n))); });
    });
    test('every renamed exercise keeps a disabled setting; catalogue stores and rest durations are checked', () => {
      reset(); buildTodayWorkout(); saveS(); const base=localStorage.getItem('pf_v4');
      const good=JSON.parse(base);
      good.customExCatItems={ex_treadmill:[{n:'Forward Elliptical',muscles:'Legs',isCustom:true}],ex_elliptical:[{n:'Forward Elliptical',muscles:'A',isCustom:true},{n:'Forward Elliptical',muscles:'B',isCustom:true}]};
      good.enabledExercises=Object.assign({},good.enabledExercises,{'ex_elliptical::Forward Elliptical':false});
      check(_commitRestore(validateBackupState(good))===true,'restore rejected: '+window._lastRestoreError);
      const ren=S.customExCatItems.ex_elliptical.map(i=>i.n);
      check(ren.length===2&&ren.every(n=>n!=='Forward Elliptical'&&S.enabledExercises['ex_elliptical::'+n]===false),'a renamed row lost its disabled setting: '+ren+' '+JSON.stringify(S.enabledExercises));
      const builtinOwns=EXERCISE_CATALOGUE.some(c=>c.id==='ex_elliptical'&&c.items.some(i=>!i.isCustom&&i.n==='Forward Elliptical'));
      if(builtinOwns) check(S.enabledExercises['ex_elliptical::Forward Elliptical']===false,'built-in lost its disabled setting');
      EXERCISE_CATALOGUE.forEach(c=>{ c.items=c.items.filter(i=>!(i.isCustom&&/^Forward Elliptical/.test(i.n))); });
      const bad=(mut)=>{ const d=JSON.parse(base); mut(d); try{ validateBackupState(d); return ''; }catch(e){ return e.message; } };
      check(/customExCatItems retiredCategory/.test(bad(d=>{d.customExCatItems={retiredCategory:{}};})),'object category accepted');
      check(/rest activity dur/.test(bad(d=>{d.customRestProtocols=[{id:'x',name:'X',dur:-5}];})),'negative duration accepted');
      // Log Done keeps a fraction and ignores a negative text duration
      let logged='unset'; const _l=window.logRestProtocol; window.logRestProtocol=function(k,n,m){ logged=m; };
      const btn=document.createElement('button'); document.body.appendChild(btn);
      try{
        const got=(dur)=>{ S.customRestProtocols=[{id:'dtest',name:'D',dur:dur,requiredAny:[],steps:[],isCustom:true}]; logged='unset';
          btn.setAttribute('data-logprotocol','dtest'); btn.setAttribute('data-pday',dKey(new Date())); btn.click(); return logged; };
        const r=[got('12.5 min'),got('-5 min'),got(undefined),got('5-10 min')];
        check(r[0]===12.5&&r[1]===null&&r[2]===null&&r[3]===5,'Log Done minutes: '+JSON.stringify(r));
      } finally { window.logRestProtocol=_l; btn.remove(); S.customRestProtocols=[]; }
    });
    test('a second restore leaves no custom catalogue row from the first, and delete clears the last owner', () => {
      reset(); buildTodayWorkout(); saveS(); const base=localStorage.getItem('pf_v4');
      const withPad=(cat)=>{ const d=JSON.parse(base); d.customCatItems={[cat]:[{n:'Synthetic Adjustable Pad',sub:'x'}]};
        d.gymProfiles[0].equipment=(d.gymProfiles[0].equipment||[]).concat(['Synthetic Adjustable Pad']);
        d.customExInfo=Object.assign({},d.customExInfo,{'Synthetic Adjustable Pad':{steps:['s']}}); return d; };
      check(_commitRestore(validateBackupState(withPad('cardio')))===true,'first restore rejected');
      check(_commitRestore(validateBackupState(withPad('cables')))===true,'second restore rejected');
      const rows=EQUIPMENT_CATALOGUE.flatMap(c=>c.items.filter(i=>i.n==='Synthetic Adjustable Pad').map(()=>c.id));
      check(rows.join('|')==='cables','stale catalogue row after the second restore: '+rows);
      deleteCustomEquipment('Synthetic Adjustable Pad','cables');
      check(!S.gymProfiles[0].equipment.includes('Synthetic Adjustable Pad')&&!S.customExInfo['Synthetic Adjustable Pad'],'delete kept the gym setting or guide');
      check(!EQUIPMENT_CATALOGUE.some(c=>c.items.some(i=>i.n==='Synthetic Adjustable Pad')),'row left in the catalogue');
    });
    test('custom equipment and rest activities saved without isCustom still get a Delete button', () => {
      reset(); buildTodayWorkout(); saveS(); const d=JSON.parse(localStorage.getItem('pf_v4'));
      d.customCatItems={cables:[{n:'Legacy Strap',sub:'old'}]};
      d.customRestProtocols=[{id:'legacy-walk',name:'Legacy Walk',dur:'10 min',requiredAny:[],steps:[]}];
      check(_commitRestore(validateBackupState(d))===true,'restore rejected: '+window._lastRestoreError);
      const row=_eqItemRow(EQUIPMENT_CATALOGUE.find(c=>c.id==='cables').items.find(i=>i.n==='Legacy Strap'),{id:'cables'},getActiveGym(),{},{});
      check(/eq-delete-custom-btn/.test(row),'legacy custom equipment has no Delete button');
      buildRestDayMgmtPage();
      check([...document.querySelectorAll('[onclick^="deleteCustomRestActivity"]')].some(b=>/legacy-walk/.test(b.getAttribute('onclick'))),'legacy custom rest activity has no Delete button');
      deleteCustomEquipment('Legacy Strap','cables'); check(!EQUIPMENT_CATALOGUE.some(c=>c.items.some(i=>i.n==='Legacy Strap')),'legacy row left in the catalogue');
    });
    test('an untagged unfinished set withholds the increase; a picked date cancels a deferred rollover', () => {
      reset(); const k=dKey(vDate);
      S.weekFocus='power'; const sx=(w,r,lead,done=true)=>{ const s=Object.assign(set(w,r,'wk',done),{targetReps:lead?4:7}); if(lead!=null) s.lead=lead; return s; };
      S.history=[{id:1,date:'2026-09-29',type:'gym',trainingFocus:'power',exercises:[{name:'Cable Low Row',targetReps:4,plannedWorkSets:5,
        sets:[sx(100,4,true),sx(100,4,true),sx(100,4,true),sx(100,'',null,false),sx(100,7,false)]}]}];
      S.sessions[k]={gym:{intensity:'standard',exercises:{},cardio:{},cardioBlocks:{},exList:[{n:'Cable Low Row',anchor:true,reps:4,sets:4}]}};
      const last=getLastExSession('Cable Low Row',undefined,true), p=getProgression('Cable Low Row',4,4,1);
      check(!last.ceilingHit&&p.weight<=100,'untagged unfinished set allowed an increase: '+JSON.stringify(p));
      reset(); const kk=dKey(vDate);
      S.sessions[kk]={gym:{intensity:'standard',exercises:{},cardio:{},cardioBlocks:{a:{timer:{running:true,startedAt:Date.now(),durMs:60000}}}}};
      _lastSeenDayKey=kk; _rolloverPending=false; window.dispatchEvent(new Event('focus'));
      check(_rolloverPending===kk,'pending advance not bound to its workout');
      changeDate(-2); const picked=dKey(vDate); window.dispatchEvent(new Event('focus'));
      check(!_rolloverPending&&dKey(vDate)===picked,'deferred rollover overrode a picked date');
    });
    test('Strength puts 3–5 reps on the lead lift and lighter work on supporting compounds; Muscle splits compounds and accessories', () => {
      reset();
      check(prescriptionForFocus({n:'Bench Press (Barbell)',anchor:true},'power').reps===4&&prescriptionForFocus({n:'Bench Press (Barbell)',anchor:true},'power').rest===210,'strength lead');
      check(prescriptionForFocus({n:'Plate-Loaded Incline Press'},'power').reps===7&&prescriptionForFocus({n:'Plate-Loaded Incline Press'},'power').rest===150,'strength support');
      check(prescriptionForFocus({n:'Dumbbell Lateral Raises'},'power').reps===10,'strength accessory');
      check(_focusSetCount({n:'Plate-Loaded Incline Press',p:1},'standard','power')===3&&_focusSetCount({n:'Bench Press (Barbell)',p:1,anchor:true},'standard','power')===4,'strength sets by tier');
      check(prescriptionForFocus({n:'Bench Press (Barbell)',anchor:true},'muscle').reps===8&&prescriptionForFocus({n:'Bench Press (Barbell)',anchor:true},'muscle').rest===150,'muscle lead');
      check(prescriptionForFocus({n:'Plate-Loaded Incline Press'},'muscle').rest===120,'muscle compound rest');
      check(prescriptionForFocus({n:'Dumbbell Lateral Raises'},'muscle').reps===12&&prescriptionForFocus({n:'Dumbbell Lateral Raises'},'muscle').rest===90,'muscle accessory');
      reset();const k=dKey(vDate);S.dayConfig[k]={type:'gym',split:'upper'};S.sessions={};S.history=[];S.weekFocus='power';buildTodayWorkout();const g=GS(k);
      check(g.exList.filter(e=>e.reps<=5).every(e=>_isLeadSlot(e)),'a non-lead lift got 3–5 reps: '+g.exList.map(e=>e.n+' '+e.reps));
      check(g.exList.some(e=>getMG(e.n)==='back'),'strength upper day has no pulling');
    });
    test('full-body quick includes knee, hinge, chest and back', () => {
      reset();S.weekFocus='power';const k=dKey(vDate);S.dayConfig[k].split='fullbody';S.sessions[k]={gym:{intensity:'quick',exercises:{},cardio:{}}};buildTodayWorkout();
      const groups=S.sessions[k].gym.exList.map(e=>getMG(e.n));check(['quads','hamstrings','chest','back'].every(g=>groups.includes(g)),groups.join(','));
    });
    test('equipment limits and fractional increments are respected', () => {
      reset();check(snapToLoadable('Dumbbell Shoulder Press',90)===75,'rack max');
      getActiveGym().loading={'Cable Low Row':{min:7.5,step:7.5,max:97.5}};
      check(snapToLoadable('Cable Low Row',52,'up')===52.5,'custom increment');
      check(snapToLoadable('Cable Low Row',150)===97.5,'custom max');
    });
    test('backup validation rejects partial and malformed data before changing state', () => {
      reset();const before=JSON.stringify(S);let rejected=0;
      for(const bad of [{weights:[]},{...S,history:{}},{...S,history:[history('2026-09-30',[set(-1,8)])]},{...S,setup:{gymDays:[9],runDays:[]}}]){
        try{validateBackupState(bad);}catch(e){rejected++;}
      }
      check(rejected===4,'malformed backup accepted');check(JSON.stringify(S)===before,'validator changed active state');validateBackupState(JSON.parse(before));
    });
    test('strength analytics use actual exercise history, not reference aliases', () => {
      reset();S.history=[history('2026-09-28',[set(400,10)],'Chest Press Machine'),history('2026-09-29',[set(100,1)])];
      check(loggedLiftEstimate('bench')===100,'machine or profile contaminated bench');
      S.history=[];check(loggedLiftEstimate('bench')===0,'default profile pre-awarded progress');
    });
    test('rest timer restores from deadline and workout clock from wall time', () => {
      reset();buildTodayWorkout();startTimer(120,true);const deadline=_restEndAt;
      clearInterval(timerInt);timerInt=null;restoreRestTimer();check(_restEndAt===deadline&&timerSecs>0&&timerSecs<=120,'rest restore');
      const k=dKey(vDate);S.sessions[k].gym.wTimer={startedAt:Date.now()-90000,accumMs:0,running:true,active:true};
      syncWorkoutTimerFromState(k);check(_wTimerActive&&Date.now()-_wTimerStart>=89000,'workout restore');
      _stopWorkoutClock(k);clearInterval(timerInt);timerInt=null;localStorage.removeItem('pf_restTimer');
    });
    test('every focus uses its rep, rest, progression and cardio contract', () => {
      const specs={general:[10,75,12,25],power:[4,210,5,15],muscle:[8,150,10,20],tone:[12,75,14,45],endurance:[18,35,20,45]};
      for(const [focus,[reps,rest,ceiling,cap]] of Object.entries(specs)){
        reset();S.weekFocus=focus;S.prefs.autoSuperset=true;buildTodayWorkout();
        const g=S.sessions[dKey(vDate)].gym;
        const ex=g.exList.find(e=>e.n==='Bench Press (Barbell)');
        check(ex&&ex.reps===reps&&ex.rest===rest,`${focus}: rendered prescription`);
        check(g._cardioPlan.finisherMin<=cap,`${focus}: excessive cardio`);
        if(focus==='power')check(!Object.keys(g.supersets||{}).length,`${focus}: auto superset`);
        S.history=[history('2026-09-29',[set(100,ceiling),set(100,ceiling),set(100,ceiling)])];
        check(getProgression('Bench Press (Barbell)',reps,3,1).weight>100,`${focus}: ceiling not progressed`);
        const card=buildCardioBlock('finisher',{n:'Treadmill (HIIT)',tgt:'Sprint maximally',dur:20},{},0,'upper');
        check(card.includes(getCardioGuide('finisher')),`${focus}: missing cardio guidance`);
        check(!card.includes('Sprint maximally'),`${focus}: conflicting cardio instructions`);
        if(focus!=='tone')check(!card.includes('Treadmill (HIIT)'),`${focus}: HIIT card`);
      }
    });
    test('a past, unsaved started workout keeps its focus snapshot; the next day adopts the default', () => {
      reset();S.weekFocus='tone';buildTodayWorkout();const k=dKey(vDate),g=S.sessions[k].gym;
      g.exercises[0].sets[0]=set(100,12);g.supersets={0:1};buildTodayWorkout();
      const before=JSON.stringify({ex:g.exList,plan:g._cardioPlan,sets:g.exercises});
      setWeeklyFocus('power');
      check(S.weekFocus==='power'&&getWorkoutFocus()==='tone','default/session focus mixed');
      check(JSON.stringify({ex:g.exList,plan:g._cardioPlan,sets:g.exercises})===before,'started prescription changed');
      check(g.supersets[0]===1,'started superset erased');
      check(document.querySelector('#todaySub').textContent.includes('Lose & Tone'),'wrong session label');
      doSaveWorkout(3,'focus switch');check(S.history[0].trainingFocus==='tone','wrong saved focus');
      vDate=new Date('2026-10-02T12:00:00');buildTodayWorkout();check(getWorkoutFocus()==='power','new day did not adopt default');
    });
    test('completed cardio totals agree between Today and saved history', () => {
      reset();buildTodayWorkout();const k=dKey(vDate),g=S.sessions[k].gym;
      g.cardioBlocks={'warmup-0':{name:'Treadmill (Incline Walk)',duration:'',defaultDur:12,done:true},'mid-0':{name:'Bike',duration:'20',done:false},'finisher-0':{name:'Bike',duration:'8',done:true,skipped:true}};
      g.cardio={0:{name:'Bike',duration:'7',done:true}};
      updateStats();check(Number(el('st-cardio').textContent)===19,'live minutes include unperformed cardio');
      doSaveWorkout(3,'cardio regression');check(S.history[0].cardioMins===19,'saved minutes differ');
      check(S.history[0].cardio.length===2&&S.history[0].cardio.every(c=>Number(c.duration)>0),'bad saved cardio records');
    });
    test('manual cardio calories and skipped lifting agree across live and saved totals', () => {
      reset();buildTodayWorkout();const k=dKey(vDate),g=S.sessions[k].gym;
      g.exercises[0].sets[0]=set(100,10);g.exercises[0].skipped=true;
      g.cardioBlocks={0:{name:'Bike',duration:'10',calories:'123',done:true}};g.cardio={};
      updateStats();check(Number(el('st-cal').textContent)===123,'manual calories ignored live');
      check(getWorkoutCalsBurned()===123,'save calorie preview disagrees');
      doSaveWorkout(3,'');check(S.history[0].calories===123&&S.history[0].sets===0,'saved skipped work counted');
    });
    test('run edits preserve manual calories and clear stale pace', () => {
      reset();const k=dKey(vDate);S.dayConfig[k]={type:'run'};cMode='run';buildTodayWorkout();
      updateRun('distance','3');updateRun('duration','30');updateRun('calories','250');
      buildTodayWorkout();updateRun('distance','4');check(Number(S.sessions[k].run.calories)===250,'manual calorie value overwritten');
      updateRun('pace','7:45');updateRun('hr','140');check(S.sessions[k].run.pace==='7:45','manual pace overwritten by heart rate');
      updateRun('distance','');check(S.sessions[k].run.pace==='','stale pace after clearing distance');
      updateRun('distance','3');doSaveWorkout(4,'run');
      check(S.history.length===1&&S.history[0].pace==='10:00'&&S.history[0].calories===250,'run save incorrect');
      updateRun('duration','33');doSaveWorkout(4,'corrected');check(S.history.length===1&&S.history[0].pace==='11:00','duplicate/stale run correction');
      selHistId=S.history[0].id;deleteHist();check(S.history.length===0,'run history deletion failed');
    });
    test('equipment cap holds earned reps instead of promising a zero-load increase', () => {
      reset();S.weekFocus='muscle';const name='Dumbbell Shoulder Press';
      S.history=[history('2026-09-29',[set(75,12),set(75,12),set(75,12)],name)];
      // No heavier dumbbell: never a phantom load step; since round 11 (R11-2) reps keep climbing.
      const p=getProgression(name,9,3,1);check(p.weight===75&&p.reps===13&&/\+1 rep/.test(p.msg),JSON.stringify(p));
    });
    test('body weight and measurements support metric entry and same-day correction', () => {
      reset();S.profile.weightUnit='kg';buildBodyPage();const today=dKey(new Date());
      el('wInput').value='90';el('bfInput').value='20';logWeight();
      el('wInput').value='91';logWeight();check(S.weights.filter(w=>w.date===today).length===1,'duplicate daily weight');
      check(Math.abs(S.weights.find(w=>w.date===today).w-fromDisplayWeight(91))<0.01,'kg conversion');
      el('mWaist').value='90';logMeasurements();check(Math.abs(S.measurements[0].waist-90/2.54)<0.02,'cm conversion');
      deleteWeight(today);confirmYes();check(!S.weights.some(w=>w.date===today),'body-weight deletion');
    });
    test('food cart and water logging persist and remove entries', () => {
      reset();const today=dKey(new Date());_nutCart=[];
      addToCart({n:'Test meal',cal:300,pro:25,carb:35,fat:7},'lunch');commitCart();
      check(S.nutLog[today].lunch.length===1&&S.nutLog[today].lunch[0].cal===300&&!_nutCart.length,'food log');
      removeFood(today,'lunch',0);check(!S.nutLog[today].lunch.length,'food removal');
      _bevPickerMl=500;_bevPickerType='water';confirmBeverage();check(S.nutLog[today].water===500,'water log');
      removeWaterEntry(today,0);check(S.nutLog[today].water===0,'water removal');
      check(JSON.parse(localStorage.getItem(SK)).nutLog[today].water===0,'water not persisted');
    });
    // ── Vitamins and minerals. Made-up profile and foods. ──
    const near=(a,b,what)=>check(Math.abs(a-b)<=Math.abs(b)*0.011+1e-9,`${what}: ${a} not ${b}`);
    const vitReset=(age=30,gender='male')=>{ reset(); _nutCart=[]; S.nutLog={}; S.suppLog={}; S.suppConfig=[]; Object.assign(S.profile,{age,gender}); _vitOpen=true; _vitView='today'; };
    const vitRow=key=>{ renderVitaminCard(); const r=el('nutVitBody').querySelector(`[data-micro="${key}"]`); return r?r.textContent:''; };
    test('vitamins follow a food through search, cart, quantity and log', () => {
      vitReset(); const k=dKey(new Date()), milk=FOOD_DB.find(f=>f.n==='Milk (2%)');
      near(milk.mi.calcium,293,'USDA calcium in a cup of 2% milk'); near(milk.mi.vitD,2.93,'its vitamin D');
      el('unifiedMealSel').value='lunch'; unifiedAddToCartQty(encodeURIComponent(JSON.stringify(milk)),2); commitCart();
      near(S.nutLog[k].lunch[0].mi.calcium,586,'doubled'); near(milk.mi.calcium,293,'built-in food changed');
      check(/586 \/ 1,000 mg/.test(vitRow('calcium'))&&/59%/.test(vitRow('calcium'))&&!/≥/.test(vitRow('calcium')),vitRow('calcium'));
      check(/5\.86 \(234 IU\) \/ 15 mcg/.test(vitRow('vitD')),vitRow('vitD'));
      near(getRecentFoods()[0].mi.calcium,586,'recent foods'); removeFood(k,'lunch',0); check(!vitRow('calcium'),'removed food still counted');
    });
    test('every built-in food with vitamins has a full, valid row', () => {
      Object.keys(MICRO_DB).forEach(n=>{ const r=MICRO_DB[n]; check(r.length===MICRO_DEFS.length&&r.every(v=>v===null||(isFinite(v)&&v>=0)),n);
        check(FOOD_DB.some(f=>f.n===n)||BEVERAGE_DB.some(f=>f.n===n),'no such food: '+n); });
      check(FOOD_DB.every(f=>f.mi),'food without vitamins: '+FOOD_DB.filter(f=>!f.mi).map(f=>f.n));
      Object.values(PROTEIN_PRESET_MICROS).forEach(p=>check(builtinMicros(p[0]),'preset '+p[0]));
    });
    test('foods without vitamin data are named and totals become at-least', () => {
      vitReset(); const k=dKey(new Date());
      S.nutLog[k]={breakfast:[{n:'Eggs (large)',cal:78,mi:builtinMicros('Eggs (large)')}],lunch:[{n:'<b>Mystery</b> stew',cal:400},{n:'Label bar',cal:200,mi:{iron:2}}],dinner:[],snacks:[]};
      check(/≥/.test(vitRow('calcium'))&&/≥/.test(vitRow('iron')),'unknown shown as exact'); near(dayMicros(k).tot.iron,2.595,'iron');
      check(/No vitamin data for 1 of 3 foods: <b>Mystery<\/b> stew/.test(el('nutVitBody').textContent)&&!el('nutVitBody').querySelector('b'),'warning or escaping');
      S.nutLog[k].lunch=[{n:'Bad',cal:1,mi:{calcium:'<img>',iron:-5,zinc:'3',junk:9,vitC:[4]}}]; const t=dayMicros(k).tot;
      check(t.zinc===3+builtinMicros('Eggs (large)').zinc&&t.vitC===0&&!('junk' in t)&&isFinite(t.calcium)&&t.iron<1,'bad numbers counted: '+JSON.stringify(t));
    });
    test('ticked supplements count once, in the right unit, with their dose kept', () => {
      vitReset(); const k=dKey(new Date()); S.suppConfig=[{id:'vitd',enabled:true,dose:800},{id:'magnesium',enabled:true,dose:400}];
      toggleSuppToday('vitd'); check(/20 \(800 IU\) \/ 15 mcg/.test(vitRow('vitD')),vitRow('vitD'));
      S.suppConfig[0].dose=2000; near(dayMicros(k).tot.vitD,20,'past tick rewritten');
      S.suppLog[k].vitd.dose=0; near(dayMicros(k).tot.vitD,50,'old tick without a dose');
      toggleSuppToday('vitd'); check(dayMicros(k).tot.vitD===0,'untick');
      toggleSuppToday('magnesium'); check(/above the 350 mg limit for supplements/.test(vitRow('magnesium')),vitRow('magnesium'));
      check(/1 over limit/.test(el('nutVitSummary').textContent),'limit not in header');
      S.suppLog={}; S.nutLog[k]={lunch:[{n:'Beans',cal:1,mi:{magnesium:500}}]}; check(!/limit/.test(vitRow('magnesium')),'food magnesium flagged');
    });
    test('vitamin targets follow age and sex', () => {
      const goal=(age,sex,key)=>{ vitReset(age,sex); return microRows(dayMicros('x')).find(r=>r.d.k===key).goal; };
      check(goal(30,'male','magnesium')===400&&goal(31,'male','magnesium')===420,'magnesium at 31');
      check(goal(30,'female','iron')===18&&goal(51,'female','iron')===8&&goal(55,'female','calcium')===1200&&goal(71,'male','vitD')===20,'women / older adults');
    });
    test('7-day average uses only earlier logged days', () => {
      vitReset(); const day=n=>{ const d=new Date(); d.setHours(12,0,0,0); d.setDate(d.getDate()-n); return dKey(d); };
      const log=c=>({lunch:[{n:'F',cal:1,mi:{calcium:c}}]});
      setVitaminView('week'); check(/No food logged/.test(el('nutVitBody').textContent),'empty week');
      S.nutLog={[day(0)]:log(9000),[day(1)]:log(1000),[day(7)]:log(500),[day(8)]:log(9000)};
      check(weekMicros().days===2&&weekMicros().tot.calcium===750,JSON.stringify(weekMicros().tot.calcium)); check(/75%/.test(vitRow('calcium')),'view');
    });
    test('recipes and meal prep carry vitamins per serving', () => {
      vitReset(); const k=dKey(new Date()), enc=n=>encodeURIComponent(JSON.stringify(FOOD_DB.find(f=>f.n===n)));
      openRecipeBuilder(); addRBIngredientFromDB(enc('Milk (2%)')); addRBIngredientFromDB(enc('Oatmeal (dry)')); updateRBQty(0,2); el('rbServings').value='2'; saveBuiltRecipe();
      const want=(2*293+52)/2; quickLogRecipe(S.recipes[0].id); el('servingCountInp').value='1'; confirmServingLog();
      const row=S.nutLog[k][el('servingMealSel').value][0]; near(row.mi.calcium,want,'recipe'); check(!row.miPart,'complete recipe marked partial');
      openMealPrepBuilder(); addMPIngredientFromDB(enc('Milk (2%)')); _rbIngredients.push({n:'Sauce',cal:50,pro:0,carb:5,fat:1,qty:1}); el('mpPortions').value='2'; saveMealPrep();
      S.nutLog={}; buildNutritionPage(); logMealPrepPortion(0); near(S.nutLog[k].dinner[0].mi.calcium,146.5,'portion');
      check(S.nutLog[k].dinner[0].miPart===1&&/≥/.test(vitRow('calcium')),'missing ingredient not flagged');
    });
    test('created foods keep label vitamins; blanks stay unknown', () => {
      vitReset(); S.customFoods=[]; switchUnifiedTab('create'); el('createFoodName').value='Fortified bar'; el('createFoodCal').value='200'; el('createMi_calcium').value='260'; el('createMi_iron').value='0';
      saveAndAddCreatedFood(true); const f=S.customFoods[0];
      check(JSON.stringify(f.mi)==='{"calcium":260,"iron":0}',JSON.stringify(f.mi)); check(el('createMi_calcium').value==='','form not cleared');
      check(_nutCart[0].item.mi.calcium===260,'cart'); _nutCart=[];
    });
    test('USDA and Open Food Facts rows use the right units and serving', () => {
      const n=(nutrientId,value)=>({nutrientId,value}), usda=(food)=>{ let got; const f=fetch,r=renderUnifiedResults;
        window.fetch=()=>({then(a){const v=a({json:()=>({foods:[food]})}); return {then(b){b(v);return {catch(){}};}};}}); renderUnifiedResults=i=>{got=i[0];};
        try{fetchUSDAUnified('x',null);}finally{window.fetch=f;renderUnifiedResults=r;} return got; };
      const nut=[n(1008,60),n(1003,10),n(1093,33.3),n(1087,100),n(1110,40),n(1098,0.2)];
      const b=usda({description:'Yogurt',servingSize:180,servingSizeUnit:'GRM',foodNutrients:nut});
      check(b.cal===108&&b.pro===18&&b.sodium===60&&b.srv==='180g','branded row not per serving: '+JSON.stringify(b)); near(b.mi.calcium,180,'calcium'); near(b.mi.vitD,1.8,'IU to mcg'); near(b.mi.copper,360,'copper');
      const g=usda({description:'Yogurt',foodNutrients:nut}); check(g.cal===60&&g.srv==='100g'&&!('iron' in g.mi),'per 100 g row: '+JSON.stringify(g));
      const o=offMicros({calcium_serving:0.3,'vitamin-d_serving':2.5e-6,iron_100g:0.001},'_serving'); near(o.calcium,300,'OFF calcium'); near(o.vitD,2.5,'OFF vitamin D'); check(!('iron' in o),'mixed bases');
      bcRenderProduct({product_name:'Milk',serving_size:'240ml',nutriments:{'energy-kcal_serving':120,calcium_serving:0.3}},'123456'); el('bcServings').value='2'; S.nutLog={}; bcLog();
      near(S.nutLog[dKey(new Date())].snacks[0].mi.calcium,600,'barcode'); S.nutLog={};
    });
    test('recovery, check-in, goals and supplement toggles persist', () => {
      reset();const k=dKey(new Date());setRecovery(k,'energy',4);check(S.recovery[k].energy===4,'recovery');
      ciMood=4;ciSleep='good';el('checkinWeight').value='210';saveCheckin();check(S.checkins.length===1&&S.checkins[0].mood===4,'check-in');
      el('goalEditBench').value='245';el('goalEditGymFreq').value='4';saveGoalEdits();check(S.goals.bench===245&&S.goals.gymPerWeek===4,'goals');
      toggleSuppToday('creatine');check(isSuppTakenToday('creatine'),'supplement not marked');
      toggleSuppToday('creatine');check(!isSuppTakenToday('creatine'),'supplement not cleared');
    });
    test('rich workout template retains exercise identity and prefilled loads', () => {
      reset();buildTodayWorkout();const k=dKey(vDate),g=S.sessions[k].gym;
      g.exercises[0].sets[0]=set(100,9);const cap=_captureRichTemplate(k);
      S.workoutTemplates=[{id:1,name:'Regression',v:2,...cap}];
      vDate=new Date('2026-10-02T12:00:00');S.dayConfig[dKey(vDate)]={type:'gym',split:'upper'};
      applyWorkoutTemplate(1);const restored=S.sessions[dKey(vDate)].gym;
      check(restored.exList[0].n===cap.exercises[0].n,'template exercise changed');
      check(String(restored.exercises[0].sets[0].weight)==='100'&&!restored.exercises[0].sets[0].done,'load or completion changed');
    });
    test('failed storage write does not announce a saved workout', () => {
      reset();buildTodayWorkout();saveS();const stored=localStorage.getItem(SK),k=dKey(vDate);
      S.sessions[k].gym.exercises[0].sets[0]=set(100,8);
      const original=Storage.prototype.setItem,summary=showWorkoutSummary;let announced=0;
      try{
        Storage.prototype.setItem=function(key,value){if(key===SK)throw new DOMException('Test quota','QuotaExceededError');return original.call(this,key,value);};
        showWorkoutSummary=()=>{announced++;};doSaveWorkout(3,'quota test');
        check(announced===0,'false success summary');check(localStorage.getItem(SK)===stored,'failed write changed persisted state');
      }finally{Storage.prototype.setItem=original;showWorkoutSummary=summary;}
    });
    test('gym-specific history does not transfer another machine stack load', () => {
      reset();const name='Chest Press Machine';
      S.history=[{...history('2026-09-28',[set(80,10)],name),gymId:S.activeGymId},{...history('2026-09-30',[set(180,10)],name),gymId:'other-gym'}];
      check(getLastExSession(name).weight===80,'other gym prescribed the load');
    });
    // ── Live workouts follow the plan (today or later, not yet saved) ──────────
    const liveDay = () => { const d=new Date(); d.setDate(d.getDate()+3); d.setHours(12,0,0,0); return d; };
    const liveReset = (split='upper') => {
      reset(); vDate=liveDay(); const k=dKey(vDate); S.dayConfig={}; S.dayConfig[k]={type:'gym',split}; S.history=[]; S.sessions={};
      showToast=()=>{}; showConfirm=(m,yes)=>yes(); return k;
    };
    const names = g => (g.exList||[]).map(e=>e.n);
    const addDaysK = (k,n) => { const d=new Date(k+'T12:00:00'); d.setDate(d.getDate()+n); return dKey(d); };
    test('plan-page split change re-plans a started workout and keeps logged sets', () => {
      const k=liveReset('upper'); buildTodayWorkout(); const g=S.sessions[k].gym; const first=g.exList[0].n;
      g.exercises[0].sets[0]=set(100,10); g.wTimer={startedAt:Date.now(),accumMs:0,running:true,active:true}; saveS();
      openDayModal(k); setSplit('lower'); saveDayConfig();
      const n=S.sessions[k].gym; check(getEffTpl(k)==='lower','split did not change');
      check(names(n).some(x=>/squat|leg press|lunge/i.test(x)),'no lower-body work: '+names(n));
      const i=names(n).indexOf(first); check(i>=0&&n.exercises[i].sets.some(s=>s.done&&s.weight==='100'),'logged set lost');
      check(n.exList[i].carried,'kept exercise not marked as done from the earlier plan');
    });
    test('switching the split on Today any number of times shifts the week once and can switch back', () => {
      const k=liveReset('upper'); buildTodayWorkout(); const later=[];
      for(let i=1;i<=7;i++){const d=new Date(vDate);d.setDate(d.getDate()+i);later.push(dKey(d));}
      const week=()=>later.map(dk=>getDayType(dk)==='rest'?'-':getEffTpl(dk)).join(',');
      const original=week();
      confirmSplitSwitch('lower'); const once=week();
      confirmSplitSwitch('push'); check(week()===once,'second switch shifted the week again: '+once+' → '+week());
      confirmSplitSwitch('pull'); check(week()===once,'third switch shifted the week again');
      confirmSplitSwitch('upper'); check(week()===original,'switching back did not restore the week: '+original+' vs '+week());
      check(getEffTpl(k)==='upper','today not back on the planned split');
    });
    test('a split switch mid-workout is allowed and keeps logged sets', () => {
      const k=liveReset('upper'); buildTodayWorkout(); const g=S.sessions[k].gym; const first=g.exList[0].n; g.exercises[0].sets[0]=set(95,8); saveS();
      buildTodayWorkout(); check(el('swapWorkoutBanner').style.display!=='none','switcher hidden after logging');
      confirmSplitSwitch('lower'); confirmSplitSwitch('push');
      const n=S.sessions[k].gym, i=names(n).indexOf(first);
      check(getEffTpl(k)==='push','not on push'); check(i>=0&&n.exercises[i].sets.some(s=>s.done&&s.weight==='95'),'logged set lost');
    });
    test('focus changes back and forth on a live workout match a fresh build every time', () => {
      const fresh={};
      for(const f of ['tone','power','muscle','endurance','general']){ const k=liveReset('upper'); S.weekFocus=f; buildTodayWorkout(); fresh[f]=JSON.stringify(S.sessions[k].gym.exList); }
      const k=liveReset('upper'); S.weekFocus='tone'; buildTodayWorkout();
      for(const f of ['power','tone','muscle','power','endurance','tone','general']){
        setWeeklyFocus(f); const g=S.sessions[k].gym;
        check(JSON.stringify(g.exList)===fresh[f],f+': list differs from a fresh '+f+' build');
        g.exList.forEach((e,i)=>{ const work=(g.exercises[i].sets||[]).filter(s=>!s.spec&&(s.type||'wk')==='wk'); check(work.length>=e.sets&&e.sets>=3,f+': '+e.n+' has '+work.length+' work sets'); });
        check(document.querySelector('#todaySub').textContent.includes(FOCUS_META[f].lb),f+': Today label not updated');
      }
    });
    test('focus change mid-workout re-plans and keeps logged work', () => {
      const k=liveReset('upper'); S.weekFocus='tone'; buildTodayWorkout(); const g=S.sessions[k].gym; const first=g.exList[0].n; g.exercises[0].sets[0]=set(155,12); saveS();
      setWeeklyFocus('power'); const n=S.sessions[k].gym, i=names(n).indexOf(first);
      check(getWorkoutFocus(k)==='power','focus not applied mid-workout');
      check(i>=0&&n.exercises[i].sets[0].done&&n.exercises[i].sets[0].weight==='155','logged set changed');
      check(n.exercises[i].sets.filter(s=>!s.done&&!s.spec).every(s=>Number(s.reps)<=5),'remaining sets not re-prescribed for strength');
      doSaveWorkout(3,'mid-workout focus'); check(S.history[0].trainingFocus==='power','saved with stale focus');
    });
    test('intensity change mid-workout re-plans instead of refusing', () => {
      const k=liveReset('upper'); buildTodayWorkout(); const g=S.sessions[k].gym; g.exercises[0].sets[0]=set(100,10); saveS();
      setIntensity('quick'); check(S.sessions[k].gym.intensity==='quick','intensity refused');
      check(S.sessions[k].gym.exercises[0].sets[0].done,'logged set lost');
    });
    test('end without saving clears the workout and records nothing', () => {
      const k=liveReset('upper'); buildTodayWorkout(); startWorkoutTimer(); S.sessions[k].gym.exercises[0].sets[0]=set(100,10); saveS();
      discardWorkout(); const g=S.sessions[k].gym;
      check(S.history.length===0,'history written'); check(!_wTimerActive,'clock still running');
      check(!Object.values(g.exercises||{}).some(e=>(e.sets||[]).some(s=>s.done)),'logged sets kept');
    });
    test('each focus gets its own specialty sets as extras; the switch is separate from supersets', () => {
      for(const f of Object.keys(SPECIALTY_BY_FOCUS).filter(f=>!FOCUS_META[f].homeOnly)){
        const k=liveReset(f==='general'?'upper':'push'); _advSuggestEnabled=true; S.weekFocus=f; buildTodayWorkout(); const g=S.sessions[k].gym;
        const specs=[]; g.exList.forEach((e,i)=>(g.exercises[i].sets||[]).forEach(s=>{ if(s.spec) specs.push({n:e.n,t:s.type,i}); }));
        check(specs.length>0&&specs.every(x=>SPECIALTY_BY_FOCUS[f].some(r=>r.type===x.t)),f+': incorrect extras '+JSON.stringify(specs));
        for(const x of specs){ const work=g.exercises[x.i].sets.filter(s=>!s.spec&&(s.type||'wk')==='wk').length; check(work>=g.exList[x.i].sets,f+': specialty replaced a work set on '+x.n); }
        if(f==='power') check(!specs.some(x=>x.t==='ds'||x.t==='fl'),'strength got drops/failure');
      }
      const k=liveReset('push'); _advSuggestEnabled=true; S.weekFocus='tone'; S.prefs.autoSuperset=true; buildTodayWorkout();
      toggleAdvSuggest(); let g=S.sessions[k].gym; check(!Object.values(g.exercises).some(e=>e.sets.some(s=>s.spec)),'specialty sets not removed when off');
      check(S.prefs.autoSuperset===true,'specialty switch changed supersets');
      toggleAdvSuggest(); g=S.sessions[k].gym; check(Object.values(g.exercises).some(e=>e.sets.some(s=>s.spec)),'specialty sets not restored');
      _advSuggestEnabled=false;
    });
    test('specialty sets never count toward records or progression', () => {
      reset(); S.history=[history('2026-09-29',[set(100,10),set(100,10),set(100,10),{...set(300,12,'cl'),spec:true},{...set(80,10,'ds'),spec:true}])]; recomputePBs();
      check(!Object.values(S.pbs).some(p=>Number(p.weight)>100),'specialty set became a record');
      const last=getLastExSession('Bench Press (Barbell)'); check(last&&last.weight===100,'specialty set drove progression');
    });
    test('profile starting loads follow the rep target for every focus', () => {
      const e1=est1RM(S.strength.bench||185,7);
      for(const f of Object.keys(FOCUS_META)){
        const k=liveReset('push'); S.weekFocus=f; buildTodayWorkout(); const g=S.sessions[k].gym, i=names(g).indexOf('Bench Press (Barbell)'); if(i<0) continue;
        const w=Number(g.exercises[i].sets[0].weight), r=Number(g.exList[i].reps);
        check(w<=e1/(1+r/30)+5,f+': '+w+' lb x '+r+' exceeds an estimated '+r+'-rep max');
      }
    });
    test('exercises are organised into calisthenics / stations / free weights / plate-loaded / pin / cable machines', () => {
      const cases={'Push-Ups':'calisthenics','Pull-Ups':'station','TRX Row':'station','Stability Ball Crunch':'calisthenics','Plank':'calisthenics',
        'Target Abs Bench':'station',"Captain's Chair Leg Raise":'station','Back Extension Bench':'station','Decline Bench Sit-Up':'station','Dips':'station',
        'Bench Press (Barbell)':'freeweight','Dumbbell Bicep Curls':'freeweight','EZ Bar Curl':'freeweight','Kettlebell Swing':'freeweight','Landmine Press':'freeweight',
        'Plate-Loaded Leg Press':'plate','Smith Machine Squat':'plate','Hack Squat Machine':'plate','ISO-Lateral Chest Press':'plate',
        'Chest Press Machine':'pin','Lat Pull-Down Machine':'pin','Cable Tricep Push-Down':'cable','Cable Low Row':'cable','Cable Crunch':'cable','Assisted Chin-Up (Underhand)':'pin','Leg Extension Machine':'pin','Seated Row Machine':'pin',
        'Band Chest Fly':'bands','Treadmill (Running)':'cardio'};
      for(const [n,c] of Object.entries(cases)) check(exerciseCategory(n)===c,n+' → '+exerciseCategory(n)+' (want '+c+')');
      for(const n of ['Wide Push-Up','Decline Push-Up','TRX Atomic Push-Up','Stability Ball Pike']) check(getExType(n)==='bodyweight',n+' given a weight model');
      for(const g of Object.keys(ELIB)) for(const e of ELIB[g]) check(EX_CATEGORIES.some(c=>c.id===exerciseCategory(e.n)),'unclassified '+e.n);
    });
    test('library-added exercises stay through re-plans', () => {
      const k=liveReset('upper'); buildTodayWorkout(); const pick=allLibraryExercises().find(e=>e.cat==='calisthenics'&&isExerciseAvailable(e.n,getActiveGym().equipment)&&!names(S.sessions[k].gym).includes(e.n));
      addExerciseToToday(pick.n); check(names(S.sessions[k].gym).includes(pick.n),'not added');
      setWeeklyFocus('muscle'); check(names(S.sessions[k].gym).includes(pick.n),'lost on focus change');
      confirmSplitSwitch('lower'); check(names(S.sessions[k].gym).includes(pick.n),'lost on split change');
    });
    // ── Home workout ────────────────────────────────────────────────────────────
    const homeReset = (split) => { const k=liveReset('push'); switchPage('today'); cMode='gym'; buildTodayWorkout(); if(split){S.homeConfig={};S.homeConfig[k]={split};} switchMode('home'); return k; };
    test('home workout is a separate session that never touches the gym workout', () => {
      const k=homeReset(); cMode='gym'; buildTodayWorkout(); const gymBefore=JSON.stringify(S.sessions[k].gym.exList); switchMode('home');
      const h=S.sessions[k].home; check(h&&h.exList&&h.exList.length>=4,'no home workout'); check(h!==S.sessions[k].gym,'shared session');
      h.exercises[0].sets[0]={...h.exercises[0].sets[0],reps:'10',done:true}; saveS(); doSaveWorkout(4,'home');
      check(S.history.length===1&&S.history[0].type==='home','not saved as home');
      switchMode('gym'); check(JSON.stringify(S.sessions[k].gym.exList)===gymBefore,'gym workout changed'); check(!isSessionComplete(k,'gym'),'gym marked saved');
      cMode='gym';
    });
    test('home rotation avoids the muscles trained at the gym that day', () => {
      const k=liveReset('push'); check(homeSplitFor(k)!=='hpush','home push on a gym push day');
      S.dayConfig[k].split='lower'; check(homeSplitFor(k)!=='hlegs','home legs on a gym leg day');
    });
    test('every home split x focus builds a valid workout from home equipment only', () => {
      for(const sp of HOME_SPLITS) for(const f of Object.keys(FOCUS_META)) for(const it of ['quick','standard']){
        const k=homeReset(sp); S.weekFocus=f; S.sessions[k].home={exercises:{},cardio:{},cardioBlocks:{},intensity:it}; buildTodayWorkout();
        const h=S.sessions[k].home, eq=getHomeEquipment(); check(h.exList.length>=3,sp+'/'+f+': '+h.exList.length+' exercises');
        check(new Set(names(h)).size===h.exList.length,sp+'/'+f+': duplicate');
        h.exList.forEach((e,i)=>{ check(isExerciseAvailable(e.n,eq),sp+': '+e.n+' not at home'); check(e.sets>=3,'set floor '+e.n);
          for(const s of h.exercises[i].sets) if(Number(s.weight)>0) check(isLoadableWeight(e.n,Number(s.weight)),sp+'/'+f+': unloadable '+e.n+' '+s.weight); });
        if(it==='quick'){ const est=Number(el('intEstLine').getAttribute('data-est-mid')); check(est>=28&&est<=50,sp+'/'+f+': '+est+' min'); }
      }
      cMode='gym';
    });
    test('home loads are real: GMWD bumper combos, one 20 lb kettlebell, doorframe bar limits', () => {
      homeReset('hpush'); const perArm=gmwdPerArmLoads();
      check(JSON.stringify(perArm)===JSON.stringify([10,15,25,35,40,45,50,55,60,70,75,80,85,90,95,105,115,120,130]),'per-arm loads '+perArm);
      // Totals include the two ~10 lb arms: empty = 20, then 20 + 2 x (per-arm plates).
      check(getBaseWeight('GMWD Chest Press (Flat)')===20&&getBaseWeight('GMWD Single-Arm Press')===10,'arm weight not included');
      check(isLoadableWeight('GMWD Chest Press (Flat)',20)&&isLoadableWeight('GMWD Chest Press (Flat)',40)&&!isLoadableWeight('GMWD Chest Press (Flat)',30)&&!isLoadableWeight('GMWD Chest Press (Flat)',60),'two-arm totals wrong');
      check(isLoadableWeight('GMWD Single-Arm Press',55)&&!isLoadableWeight('GMWD Single-Arm Press',30),'single-arm totals wrong');
      check(snapToLoadable('Weighted Vest Push-Up',4)===20&&snapToLoadable('Weighted Vest Push-Up',40)===32,'vest range not 20-32');
      check(!getAvailableCardioOptions().some(o=>/incline/i.test(o.n)),'incline treadmill offered at home');
      check(snapToLoadable('Kettlebell Goblet Squat',45)===20,'kettlebell not fixed at 20');
      const eq=getHomeEquipment();
      check(!isExerciseAvailable('Pull-Ups',eq)&&!isExerciseAvailable('Dips',eq),'gym stations appeared in the default home inventory');
      eq.push('Pull-Up Bar (Doorframe)');
      check(isExerciseAvailable('Pull-Ups',eq)&&isExerciseAvailable('Dead Hang',eq),'configured doorframe bar unusable');
      check(!isExerciseAvailable('Muscle-Up',eq),'muscle-ups allowed on a doorframe bar');
      check(isLevelExercise('Twister Chest Squeeze')&&getExType('Twister Chest Squeeze')==='bodyweight','twister given a pound load');
      cMode='gym';
    });
    test('home swaps are kept apart from the gym workout', () => {
      const k=homeReset('hpush'); doSwap(1,'Diamond Push-Up','Triceps');
      check(S.swaps['home:'+k+':1'],'home swap not stored'); check(!S.swaps[k+':1'],'home swap leaked to gym');
      cMode='gym';
    });
    // ── Review follow-ups ────────────────────────────────────────────────────────
    test('applying a saved template on a live day stays pinned (not undone by the re-planner)', () => {
      const k=liveReset('upper'); buildTodayWorkout();
      S.workoutTemplates=[{id:1,v:2,name:'Test tpl',baseSplit:'upper',intensity:'full',focus:'tone',exercises:[{n:'Pec Deck / Fly Machine',t:'Chest',sets:3,reps:12,rest:60},{n:'Lat Pull-Down Machine',t:'Back',sets:3,reps:12,rest:60},{n:'Leg Extension Machine',t:'Quads',sets:3,reps:12,rest:60}]}];
      applyWorkoutTemplate(1); const g=S.sessions[k].gym;
      // The pec deck's rear-delt mode rides along: same machine, done back to back.
      check(g.exListPinned&&names(g).join()==='Pec Deck / Fly Machine,Pec Fly / Rear Delt (Rear),Lat Pull-Down Machine,Leg Extension Machine','template undone: '+names(g));
    });
    test('home lifts read home history for last-session, PREV and stall checks', () => {
      const k=homeReset('hpush'); const n=S.sessions[k].home.exList[0].n;
      S.history.push({id:1,date:'2026-09-01',type:'home',exercises:[{name:n,sets:[set(100,10),set(100,10),set(100,10)]}]});
      check(getLastExSessionSets(n)&&getLastExSessionSets(n).sets.length===3,'home history ignored');
      check(getPrevBest(n,0)!=null,'PREV ignores home history');
      cMode='gym';
    });
    test('changing an auto specialty set\'s type keeps the user\'s choice', () => {
      const k=liveReset('push'); _advSuggestEnabled=true; S.weekFocus='tone'; buildTodayWorkout(); const g=S.sessions[k].gym;
      const ei=g.exList.findIndex((e,i)=>g.exercises[i].sets.some(s=>s.spec)); check(ei>=0,'no specialty set');
      const si=g.exercises[ei].sets.findIndex(s=>s.spec); updateSetType(ei,si,'fl',null);
      const after=S.sessions[k].gym.exercises[ei].sets; check(after[si]&&after[si].type==='fl'&&!after[si].spec,'type change reverted');
      check(!after.some(s=>s.spec&&s.type==='ds'),'drop set re-added');
      _advSuggestEnabled=false;
    });
    test('exercise notes follow their exercise through a re-plan', () => {
      const k=liveReset('upper'); buildTodayWorkout(); const g=S.sessions[k].gym; const first=g.exList[0].n;
      g.exercises[0].sets[0]=set(100,10); saveExNote(0,'elbows in'); setWeeklyFocus('power');
      const n=S.sessions[k].gym, i=names(n).indexOf(first);
      check(n.exNotes[i]==='elbows in','note moved: '+JSON.stringify(n.exNotes));
      check(Object.values(n.exNotes).filter(v=>v==='elbows in').length===1,'note duplicated');
    });
    test('the day\'s home split stays fixed when the gym plan changes', () => {
      const k=homeReset(); const sp=wkTpl(k); const h=S.sessions[k].home; h.exercises[0].sets[0]={...h.exercises[0].sets[0],reps:'8',done:true}; saveS();
      cMode='gym'; S.dayConfig[k].split=sp==='hlegs'?'push':'lower'; buildTodayWorkout(); switchMode('home');
      check(wkTpl(k)===sp,'home split changed '+sp+' → '+wkTpl(k)); check(!S.sessions[k].home.exList.some(e=>e.carried),'home workout re-planned');
      cMode='gym';
    });
    test('a saved day cannot be wiped by End Without Saving', () => {
      const k=liveReset('upper'); buildTodayWorkout(); S.sessions[k].gym.exercises[0].sets[0]=set(100,10); doSaveWorkout(3,'saved');
      const before=JSON.stringify(S.sessions[k].gym.exercises); discardWorkout();
      check(JSON.stringify(S.sessions[k].gym.exercises)===before,'saved session wiped'); check(S.history.length===1,'history changed');
    });
    test('the Home tab keeps its session while other pages see the real gym', () => {
      const k=homeReset('hpush'); switchPage('equipment'); check(getActiveGym().id!==HOME_PROFILE_ID,'equipment page sees the home profile');
      check(GS(k)===S.sessions[k].home,'home session lost while parked');
      switchPage('today'); check(cMode==='home'&&getActiveGym().id===HOME_PROFILE_ID,'home not restored');
      cMode='gym';
    });
    // ── Codex review (PR #4 @ cc74234) regressions ──────────────────────────────
    const laterDays = (k,n=7) => { const out=[]; for(let i=1;i<=n;i++){const d=new Date(k+'T12:00:00');d.setDate(d.getDate()+i);out.push(dKey(d));} return out; };
    test('Today split switching works with Auto-Rotate Splits on', () => {
      const k=liveReset('upper'); delete S.dayConfig[k].split; S.prefs.autoRotateSplits=true; _autoSplitCache={};
      buildTodayWorkout(); const later=laterDays(k), week=()=>{_autoSplitCache={};return later.map(dk=>getDayType(dk)==='rest'?'-':getEffTpl(dk)).join(',');};
      const orig=getEffTpl(k), original=week(), alt=['push','pull','lower','arms'].filter(x=>x!==orig);
      confirmSplitSwitch(alt[0]); check(getEffTpl(k)===alt[0],'today did not switch with auto-rotate on');
      const nextGym=later.find(dk=>getDayType(dk)==='gym'||getDayType(dk)==='both'); check(getEffTpl(nextGym)===orig,'skipped '+orig+' not moved to the next gym day ('+getEffTpl(nextGym)+')');
      const once=week(); confirmSplitSwitch(alt[1]); check(week()===once,'second switch shifted the week again');
      check(names(S.sessions[k].gym).length>0&&getEffTpl(k)===alt[1],'exercises not rebuilt for the new split');
      confirmSplitSwitch(orig); check(week()===original,'switching back did not restore the auto-rotated week: '+original+' vs '+week());
      check(getEffTpl(k)===orig,'today not back on the rotated split');
    });
    test('a future Plan edit made between two Today switches survives', () => {
      const k=liveReset('upper'); buildTodayWorkout(); const later=laterDays(k);
      confirmSplitSwitch('lower');
      const target=later.filter(dk=>getDayType(dk)==='gym'||getDayType(dk)==='both')[1]; check(target,'no second upcoming gym day');
      openDayModal(target); setSplit('arms'); saveDayConfig(); check(getEffTpl(target)==='arms','plan edit not applied');
      vDate=new Date(k+'T12:00:00');
      confirmSplitSwitch('push'); check(getEffTpl(target)==='arms','second switch overwrote the plan edit: '+getEffTpl(target));
      confirmSplitSwitch('upper'); check(getEffTpl(target)==='arms','switching back overwrote the plan edit: '+getEffTpl(target));
    });
    test('the Home workout clock shows on a scheduled rest day', () => {
      const k=liveReset('upper'); S.dayConfig[k]={type:'rest'}; switchPage('today'); cMode='gym'; buildTodayWorkout(); switchMode('home');
      renderTimerBar(); check(el('workoutTimerBar').style.display!=='none','timer bar hidden for home on a rest day');
      check(S.sessions[k].home&&S.sessions[k].home.exList.length>=3,'no home workout on the rest day');
      startWorkoutTimer(); check(_wTimerActive,'clock did not start'); discardWorkout(); cMode='gym';
    });
    test('a home cardio countdown alone keeps the screen awake', () => {
      const k=liveReset('upper'); S.prefs.keepAwake=true; const sv=[_wTimerActive,timerInt];
      try{ _wTimerActive=false; timerInt=null; S.sessions[k]={home:{exercises:{},cardioBlocks:{f0:{timer:{running:true,endAt:Date.now()+60000}}}}};
        check(wakeLockWanted(),'home-only cardio timer did not request the wake lock');
        S.sessions[k].home.cardioBlocks.f0.timer.running=false; check(!wakeLockWanted(),'wake lock wanted with nothing running');
      } finally { _wTimerActive=sv[0]; timerInt=sv[1]; }
    });
    test('GMWD warm-up rows are loadable for every valid working load', () => {
      homeReset('hpush');
      for(const n of ['GMWD Chest Press (Flat)','GMWD Single-Arm Press']) for(const f of Object.keys(FOCUS_META)){
        S.weekFocus=f; const base=getBaseWeight(n), per=gmwdPerArmLoads(), arms=/Single-Arm/.test(n)?1:2;
        for(const p of per){ const L=base+arms*p; check(isLoadableWeight(n,L),n+' '+L+' not loadable');
          for(const w of getWarmupSets(L,n)){ check(isLoadableWeight(n,w.weight),f+': '+n+' @'+L+' warm-up '+w.weight+' unloadable'); check(w.weight<L&&w.weight>=base,f+': '+n+' @'+L+' warm-up '+w.weight+' out of range'); }
        }
      }
      cMode='gym';
    });
    test('home workouts feed recovery and rest-day suggestions', () => {
      reset(); const tk=dKey(new Date());
      S.history=[{id:1,date:tk,type:'home',split:'hpush',exercises:[{name:'Push-Ups',sets:[set(0,15),set(0,15),set(0,15)]},{name:'Diamond Push-Up',sets:[set(0,12),set(0,12),set(0,12)]}]}];
      check(/× (trained|solid|volume)/.test(buildWeeklyMuscleStatusCard()),'weekly muscle load ignores the home session');
      check(!/Log some workouts first/.test(buildRestDayRecovery()),'rest-day recovery ignores the home session');
      const recs=getSmartRestRecommendations(tk); S.history=[]; const none=getSmartRestRecommendations(tk);
      check(JSON.stringify(recs)!==JSON.stringify(none),'smart rest recommendations ignore the home session');
    });
    test('weekly plan completion never exceeds 100% and lists home sessions separately', () => {
      reset(); const now=new Date(),dow=now.getDay(),mon=new Date(now); mon.setDate(now.getDate()-((dow===0?7:dow)-1)); S.history=[];
      for(let i=0;i<7;i++){ const d=new Date(mon); d.setDate(mon.getDate()+i); const dk=dKey(d);
        S.history.push({id:i*3+1,date:dk,type:'gym',exercises:[],volume:0,sets:0},{id:i*3+2,date:dk,type:'run',distance:3},{id:i*3+3,date:dk,type:'home',exercises:[]}); }
      updateProgress(); const pct=parseInt(el('wkPct').textContent,10);
      check(pct<=100,'weekly completion '+pct+'%'); check(/\+7 home/.test(el('wkLbl').textContent),'home sessions not listed: '+el('wkLbl').textContent);
      S.history=[];
    });
    test('live Home calories use home exercises even while the Gym tab shows', () => {
      const k=homeReset('hpush'); const h=S.sessions[k].home;
      const met=n=>{const t=getExType(n);return (t==='compound'||t==='plate_machine')?5:(t==='cable'||t==='bodyweight')?4:3.5;};
      const hi=0; (h.exercises[hi].sets||[]).forEach(s=>{s.done=true;s.reps='10';s.type='wk';});
      const gymName=['Leg Extension Machine','Cable Lateral Raise','Bench Press (Barbell)'].find(n=>met(n)!==met(h.exList[hi].n));
      const asHome=getWorkoutCalsBurned(); check(asHome>0,'no home calories'); cMode='gym'; buildTodayWorkout();
      S.swaps[k+':'+hi]={n:gymName,t:'x',sets:3,reps:8};   // a gym-only identity at the same index
      check(getWorkoutCalsBurned('home')===asHome,'home calories changed with the gym tab: '+asHome+' vs '+getWorkoutCalsBurned('home'));
      delete S.swaps[k+':'+hi];
    });
    test('turning supersets off leaves a saved Home session untouched', () => {
      const k=homeReset('hpush'); S.prefs.autoSuperset=true; buildTodayWorkout(); const h=S.sessions[k].home;
      h.supersets={0:1,1:0}; h.exercises[0].sets[0]={...h.exercises[0].sets[0],reps:'10',done:true}; saveS(); doSaveWorkout(4,'home saved');
      const before=JSON.stringify(S.sessions[k].home.supersets); S.prefs.autoSuperset=false; applySupersetPrefToSession();
      check(JSON.stringify(S.sessions[k].home.supersets)===before&&!S.sessions[k].home.userUnlinkedSupersets,'saved home session mutated');
      cMode='gym';
    });
    test('specialty techniques rotate by focus and date, with bounded extras and supported movements', () => {
      for(const f of Object.keys(SPECIALTY_BY_FOCUS).filter(f=>f!=='chestcore')){
        const k=liveReset('push'); _advSuggestEnabled=true; S.weekFocus=f; buildTodayWorkout();
        const g=GS(k), quick=new Set(), standard=new Set(), start=new Date(vDate);
        for(let day=0;day<6;day++){
          vDate=new Date(start); vDate.setDate(vDate.getDate()+day);
          for(const [intensity,types,cap] of [['quick',quick,1],['standard',standard,2]]){
            const planned=planSpecialtySets(g.exList,f,intensity);
            check(Object.keys(planned).length>0&&Object.keys(planned).length<=cap,f+' '+intensity+' size');
            for(const [i,type] of Object.entries(planned)){
              types.add(type);
              const lift=g.exList[i].n;
              check(type==='cl'||['cable','machine','plate_machine'].includes(getExType(lift)),type+' on '+lift);
            }
          }
        }
        check(quick.size>=2&&standard.size>=2,f+' did not vary techniques');
      }
      _advSuggestEnabled=false;
    });
    test('EZ / trap-bar / landmine / Smith / plate-loaded starting loads are plausible and loadable', () => {
      reset(); S.history=[];
      const pool=[...new Set(Object.values(ELIB).flat().map(e=>e.n))].filter(n=>/\bez\b|trap bar|landmine|smith|plate-loaded|hack|t-bar/i.test(n)&&getExType(n)!=='bodyweight'&&!/carry|march|jump|twist|rotation|clean|thruster/i.test(n));
      check(pool.length>80,'pool too small: '+pool.length);
      const light=/curl|raise|extension|skull|tate|pullover|jm press|wrist|jefferson/i;
      for(const n of pool) for(const f of Object.keys(FOCUS_META)){
        S.weekFocus=f; const reps=Array.isArray(FOCUS_META[f].reps)?FOCUS_META[f].reps:[8,12]; const w=getProgression(n,reps,3,focusLoadFactor(f,reps)).weight, b=getBaseWeight(n);
        check(w>0&&w>=b,f+': '+n+' starts at '+w+' (base '+b+')'); check(isLoadableWeight(n,w),f+': '+n+' '+w+' not loadable');
        check(w<=(light.test(n)&&!/calf|leg curl/i.test(n)?80:400),f+': '+n+' starts implausibly heavy at '+w);
      }
      check(getProgression('EZ Bar Wrist Curl',[10,14],3,1).weight<=40,'wrist curl starts too heavy');
      check(getProgression('Landmine Lateral Raise',[10,14],3,1).weight<=30,'landmine lateral raise starts too heavy');
    });
    // ── Codex re-review (PR #4 @ 30e18e0) regressions ───────────────────────────
    // A live Monday with Monday–Friday gym days on upper / lower / push / pull / fullbody.
    const monReset = (autoRotate, todaySplit) => {
      reset(); const d=new Date(); d.setDate(d.getDate()+3); while(d.getDay()!==1) d.setDate(d.getDate()+1); d.setHours(12,0,0,0);
      vDate=d; const k=dKey(d); S.setup.gymDays=[1,2,3,4,5]; S.setup.runDays=[]; S.daySched={1:'upper',2:'lower',3:'push',4:'pull',5:'fullbody'};
      S.dayConfig={}; S.dayConfig[k]={type:'gym'}; if(todaySplit) S.dayConfig[k].split=todaySplit; S.history=[]; S.sessions={};
      S.prefs.autoRotateSplits=autoRotate; _autoSplitCache={}; showToast=()=>{}; showConfirm=(m,yes)=>yes(); buildTodayWorkout(); return k;
    };
    const addDays = (k,n) => { const d=new Date(k+'T12:00:00'); d.setDate(d.getDate()+n); return dKey(d); };
    const reloadState = () => { saveS(); S=loadS(); _autoSplitCache={}; };
    const toggleAR = () => { S.prefs.autoRotateSplits=!S.prefs.autoRotateSplits; _autoSplitCache={}; };
    test('a Plan edit stays protected through every later Today switch (with reload and Auto-Rotate toggles)', () => {
      for(const ar of [false,true]) for(const flip of [false,true]){
        const k=monReset(ar), wed=addDays(k,2), orig=getEffTpl(k), sw=['lower','push','pull','core','arms'].filter(x=>x!==orig);
        confirmSplitSwitch(sw[0]);
        openDayModal(wed); setSplit('glutes'); saveDayConfig(); vDate=new Date(k+'T12:00:00');
        if(flip) toggleAR();
        const ctx='AR '+ar+(flip?' toggled':'');
        confirmSplitSwitch(sw[1]); check(getEffTpl(wed)==='glutes',ctx+': 2nd switch overwrote the edit');
        reloadState();
        confirmSplitSwitch(sw[2]); check(getEffTpl(wed)==='glutes',ctx+': 3rd switch overwrote the edit ('+getEffTpl(wed)+')');
        confirmSplitSwitch(sw[3]); check(getEffTpl(wed)==='glutes',ctx+': 4th switch overwrote the edit ('+getEffTpl(wed)+')');
        confirmSplitSwitch(orig); check(getEffTpl(wed)==='glutes',ctx+': returning to the original overwrote the edit');
      }
    });
    test('switching back to the planned split keeps a Plan edit protected from the next switch', () => {
      // Hits the path the test above only reaches on some dates: a switch that lands back on
      // the original split used to drop the record of protected (edited) days.
      for(const ar of [false,true]){
        const k=monReset(ar), wed=addDays(k,2), orig=getEffTpl(k), sw=['lower','push','pull','core','arms'].filter(x=>x!==orig);
        confirmSplitSwitch(sw[0]);
        openDayModal(wed); setSplit('glutes'); saveDayConfig(); vDate=new Date(k+'T12:00:00');
        confirmSplitSwitch(sw[1]); confirmSplitSwitch(orig); check(getEffTpl(k)===orig,'AR '+ar+': not back on '+orig);
        check(getEffTpl(wed)==='glutes','AR '+ar+': return to original overwrote the edit');
        reloadState(); confirmSplitSwitch(sw[2]); check(getEffTpl(wed)==='glutes','AR '+ar+': switch after returning overwrote the edit ('+getEffTpl(wed)+')');
      }
    });
    test('Today gets the requested split after Auto-Rotate is toggled, in both directions', () => {
      for(const ar of [false,true]){
        const k=monReset(ar); S.daySched[1]='push'; _autoSplitCache={}; buildTodayWorkout(); const a=getEffTpl(k), b=['push','pull','core'].find(x=>x!==a);
        S.prefs.autoRotateSplits=!ar; _autoSplitCache={}; const other=getEffTpl(k); S.prefs.autoRotateSplits=ar; _autoSplitCache={};
        check(other!==a,'precondition: both settings give '+a+' for Monday');
        confirmSplitSwitch(b); reloadState(); toggleAR();
        confirmSplitSwitch(a); check(getEffTpl(k)===a,'AR '+ar+'→'+!ar+': asked for '+a+', got '+getEffTpl(k));
        check(wkTpl(k)===a&&S.sessions[k].gym.planKey&&S.sessions[k].gym.planKey.indexOf(a+'|')===0,'workout not rebuilt for '+a);
      }
    });
    test('undoing a switch never rewrites a shifted day that has since been trained and saved', () => {
      const k=monReset(true,'upper'), tue=addDays(k,1), wed=addDays(k,2), thu=addDays(k,3);
      S.dayConfig[tue]={type:'gym',split:'arms'}; S.dayConfig[thu]={type:'gym',split:'pull'};
      S.history.push({id:7,date:thu,type:'gym',split:'push',exercises:[{name:'Bench Press (Barbell)',sets:[set(100,8)]}]});  // logged before the switch, override differs
      _autoSplitCache={};
      confirmSplitSwitch('lower'); check(getEffTpl(tue)==='upper','upper not shifted to Tuesday');
      vDate=new Date(tue+'T12:00:00'); buildTodayWorkout(); S.sessions[tue].gym.exercises[0].sets[0]=set(100,8); doSaveWorkout(3,'tuesday upper');
      const hist=JSON.stringify(S.history);
      vDate=new Date(k+'T12:00:00'); confirmSplitSwitch('upper');
      check(JSON.stringify(S.history)===hist,'history changed');
      check(S.dayConfig[tue].split==='upper','saved day\'s override restored to '+S.dayConfig[tue].split);
      _autoSplitCache={}; check(autoSplitFor(tue)==='upper'&&getEffTpl(tue)==='upper','Tuesday no longer reads as the upper it trained');
      check(getEffTpl(wed)===_nextAutoSplit('upper'),'Wednesday does not rotate on from the logged upper: '+getEffTpl(wed));
      check(S.dayConfig[thu].split==='pull'&&autoSplitFor(thu)==='push','already-logged Thursday touched');
      confirmSplitSwitch('push'); check(S.dayConfig[tue].split==='upper','a later switch shifted the saved day');
    });
    test('inferred starting loads follow the right reference lift and ignore unrelated ones', () => {
      reset(); S.history=[];
      const want={'Barbell Z-Press':'ohp','Barbell Bradford Press':'ohp','Behind-the-Neck Barbell Press':'ohp','Log Press':'ohp',
        'EZ Bar Standing Overhead Curl-Grip Extension':'skullcrush','EZ Bar Wrist Curl':'ezcurl','EZ Bar Drag Curl':'ezcurl','Barbell Pullover':'skullcrush',
        'Trap Bar Deadlift':'deadlift','Barbell Block Pull':'deadlift','Landmine Lateral Raise':'dblateral','Smith Machine Split Squat':'squat',
        'Trap Bar Romanian Deadlift':'bbrdl','Trap Bar Hip Thrust':'hipthrust','Trap Bar Calf Raise':'calfstand','Landmine Meadows Row':'bbrow','Barbell Floor Press':'bench'};
      const keys=Object.keys(S.strength).filter(x=>typeof S.strength[x]==='number');
      for(const [n,key] of Object.entries(want)){
        check(!getStrKey(n)&&!EX_TO_STRENGTH[n],n+' already has a mapped reference');
        const r=inferStrengthRef(n); check(r&&r.key===key,n+' → '+(r&&r.key)+' (want '+key+')');
        const w0=getProgression(n,10,3,1).weight, saved={...S.strength};
        keys.filter(x=>x!==key).forEach(x=>S.strength[x]*=3); check(getProgression(n,10,3,1).weight===w0,n+' moved with an unrelated lift');
        S.strength={...saved}; S.strength[key]*=3; check(getProgression(n,10,3,1).weight>w0,n+' ignores '+key);
        S.strength=saved;
      }
      // Every inferred reference belongs to the exercise's own movement family.
      const fam={shoulders:['ohp','dblateral','deadlift'],triceps:['skullcrush','bench','ohp'],biceps:['ezcurl'],chest:['bench','skullcrush'],back:['bbrow','deadlift','skullcrush'],
        quads:['squat'],glutes:['hipthrust','squat','deadlift'],hamstrings:['bbrdl','deadlift'],calves:['calfstand'],lowerback:['deadlift','bbrdl']};
      for(const g of Object.keys(fam)) for(const e of ELIB[g]){ const r=inferStrengthRef(e.n); if(r&&!getStrKey(e.n)&&!EX_TO_STRENGTH[e.n]) check(fam[g].includes(r.key),e.n+' ('+g+') → '+r.key); }
      for(const n of [...new Set(Object.values(ELIB).flat().map(e=>e.n))]) if(/^(dumbbell|db |cable)/i.test(n)) check(!inferStrengthRef(n),n+' got an inferred barbell reference');
    });
    test('Auto-Rotate keeps rotating before its epoch and joins the epoch seamlessly', () => {
      reset(); S.setup.gymDays=[1,2,3,4,5]; S.setup.runDays=[]; S.dayConfig={}; S.history=[]; S.prefs.autoRotateSplits=true;
      const days=[]; for(let d=new Date('2023-12-18T12:00:00');dKey(d)<='2024-01-12';d.setDate(d.getDate()+1)) days.push(dKey(d));
      const gym=days.filter(dk=>getDayType(dk)==='gym');
      _autoSplitCache={}; const warm=gym.map(dk=>autoSplitFor(dk));
      const cold=gym.map(dk=>{_autoSplitCache={};return autoSplitFor(dk);});
      check(JSON.stringify(warm)===JSON.stringify(cold),'cold and warm caches disagree');
      for(let i=1;i<warm.length;i++) check(warm[i]===_nextAutoSplit(warm[i-1]),gym[i]+' '+warm[i]+' does not follow '+gym[i-1]+' '+warm[i-1]);
      S.dayConfig['2023-12-26']={type:'gym',split:'arms'}; _autoSplitCache={}; check(autoSplitFor('2023-12-26')==='arms','pre-epoch override ignored');
    });
    // ── Codex round 3 (PR #4 @ 9f0ddaa) regressions ─────────────────────────────
    test('backups with Home workouts validate; malformed Home data is rejected and changes nothing', () => {
      const k=homeReset('hpush'); const h=S.sessions[k].home; h.exercises[0].sets[0]={...h.exercises[0].sets[0],reps:'10',done:true}; doSaveWorkout(4,'home');
      cMode='gym'; buildTodayWorkout(); S.sessions[k].gym.exercises[0].sets[0]=set(100,8); doSaveWorkout(3,'gym');
      S.history.push({id:99,date:k,type:'run',distance:3,duration:27}); S.nutLog[k]={lunch:[{n:'Meal',cal:300,pro:25,carb:30,fat:8}]};
      const good=JSON.parse(JSON.stringify({...S,_version:4}));
      check(['gym','home','run'].every(t=>good.history.some(x=>x.type===t)),'fixture missing a session type');
      validateBackupState(JSON.parse(JSON.stringify(good)));   // must not throw
      const bad=[
        d=>{d.history.find(x=>x.type==='home').exercises='x';},
        d=>{d.history.find(x=>x.type==='home').exercises[0].sets[0].reps='-4';},
        d=>{d.history.find(x=>x.type==='home').exercises[0]=null;},
        d=>{d.sessions[k].home.exercises=5;},
        d=>{d.sessions[k].home='x';},
        d=>{Object.values(d.sessions[k].home.exercises)[0].sets[0].weight='-20';},
        d=>{d.history.push({date:k,type:'yoga'});}];
      bad.forEach((mut,i)=>{ const d=JSON.parse(JSON.stringify(good)); mut(d); let threw=false; try{validateBackupState(d);}catch(e){threw=true;} check(threw,'malformed case '+i+' accepted'); });
      // the paste path validates too and leaves the saved state alone
      saveS(); const stored=localStorage.getItem(SK); const prompt=showTextPrompt, conf=showConfirm; let asked=0;
      try{
        const d=JSON.parse(JSON.stringify(good)); d.history.find(x=>x.type==='home').exercises='x';
        showTextPrompt=(t,m,cb)=>cb(JSON.stringify(d)); showConfirm=()=>{asked++;}; importFromText();
        check(asked===0&&localStorage.getItem(SK)===stored,'malformed paste reached the restore step');
        showTextPrompt=(t,m,cb)=>cb(JSON.stringify(good)); importFromText(); check(asked===1,'valid Home backup refused by Paste Backup');
      } finally { showTextPrompt=prompt; showConfirm=conf; }
      cMode='gym';
    });
    test('custom-suffixed names keep their movement reference, independent of unrelated lifts', () => {
      reset(); S.history=[];
      const want={'Landmine Lateral Raise (Slow)':'dblateral','Plate-Loaded Shoulder Press (Paused)':'ohp','Landmine Shoulder Press (Paused)':'ohp',
        'EZ Bar Standing Overhead Curl-Grip Extension (Slow)':'skullcrush','Barbell Z-Press (Tempo)':'ohp','Trap Bar Romanian Deadlift (Paused)':'bbrdl','My Landmine Lateral Raise':'dblateral'};
      const keys=Object.keys(S.strength).filter(x=>typeof S.strength[x]==='number');
      for(const [n,key] of Object.entries(want)){
        if(getStrKey(n)||EX_TO_STRENGTH[n]) continue;
        const r=inferStrengthRef(n); check(r&&r.key===key,n+' → '+(r&&r.key)+' (want '+key+')');
        const w0=getProgression(n,10,3,1).weight, saved={...S.strength};
        keys.filter(x=>x!==key).forEach(x=>S.strength[x]*=3); check(getProgression(n,10,3,1).weight===w0,n+' moved with an unrelated lift');
        S.strength={...saved}; S.strength[key]*=3; check(getProgression(n,10,3,1).weight>w0,n+' ignores '+key); S.strength=saved;
      }
      // rendered: a General Fitness template at a gym with a landmine station
      const k=liveReset('upper'); S.weekFocus='general'; const gp=getActiveGym(); if(!gp.equipment.includes('Landmine Station')) gp.equipment.push('Landmine Station'); buildTodayWorkout();
      S.workoutTemplates=[{id:2,v:2,name:'Slow raise',baseSplit:'upper',intensity:'standard',focus:'general',exercises:[{n:'Landmine Lateral Raise (Slow)',t:'Shoulders',sets:3,reps:10,rest:60},{n:'Lat Pull-Down Machine',t:'Back',sets:3,reps:10,rest:60},{n:'Chest Press Machine',t:'Chest',sets:3,reps:10,rest:60}]}];
      applyWorkoutTemplate(2); const g=S.sessions[k].gym, i=names(g).indexOf('Landmine Lateral Raise (Slow)'); check(i>=0,'template exercise missing');
      const w=Number(g.exercises[i].sets[0].weight); check(w>0&&w<=30,'slow landmine raise suggested at '+w+' lb');
    });
    test('a saved split rules the day even without a session snapshot (Plan, Today and rotation agree)', () => {
      const k=monReset(true), tue=addDays(k,1), wed=addDays(k,2);
      S.history.push({id:5,date:tue,type:'gym',split:'upper',exercises:[{name:'Bench Press (Barbell)',sets:[set(100,8)]}]});
      S.dayConfig[tue]={type:'gym',split:'arms'}; delete S.sessions[tue]; reloadState();
      const hist=JSON.stringify(S.history);
      check(getEffTpl(tue)==='upper','getEffTpl shows the override '+getEffTpl(tue)); check(autoSplitFor(tue)==='upper','rotation anchor differs');
      check(getEffTpl(wed)===_nextAutoSplit('upper'),'Wednesday does not follow the saved upper');
      vDate=new Date(tue+'T12:00:00'); switchPage('today'); cMode='gym'; buildTodayWorkout();
      check(wkTpl(tue)==='upper'&&el('todaySub').textContent.indexOf(WTPL.upper.focus)>=0,'Today shows '+el('todaySub').textContent);
      S.planView='month'; S.planOffset=0; switchPage('plan'); buildPlanCalendar();
      const cell=document.querySelector('.pcell[onclick*="\''+tue+'\'"]'); check(cell&&cell.classList.contains('done-c'),'Plan cell for '+tue+' not shown as done');
      openDayModal(tue); check(el('dayPreviewArea').textContent.indexOf(WTPL.upper.focus)>=0,'Plan day view shows '+el('dayPreviewArea').textContent.slice(0,60)); closeModal('dayModal');
      check(JSON.stringify(S.history)===hist,'history changed'); switchPage('today');
    });
    // ── Codex round 4 (PR #4 @ 1a42daa) regressions ─────────────────────────────
    test('a suffix that names a movement keeps its meaning; neutral tempo suffixes still inherit', () => {
      reset(); S.history=[];
      const want={'Smith Machine Squat (Calf Raise)':'calfstand','Deadlifts (Barbell) (Romanian)':'bbrdl','Hack Squat Machine (Calf Raise)':'calfstand',
        'Landmine Lateral Raise (Slow)':'dblateral','Landmine Lateral Raise (Slow) (Paused)':'dblateral','Barbell Z-Press (Tempo (3 seconds))':'ohp',
        'Barbell Z-Press (3-1-1 tempo)':'ohp','Trap Bar Romanian Deadlift (Paused)':'bbrdl','EZ Bar Standing Overhead Curl-Grip Extension (Slow)':'skullcrush'};
      const keys=Object.keys(S.strength).filter(x=>typeof S.strength[x]==='number');
      for(const [n,key] of Object.entries(want)){
        check(!getStrKey(n)&&!EX_TO_STRENGTH[n],n+' unexpectedly has a mapped reference');
        const r=inferStrengthRef(n); check(r&&r.key===key,n+' → '+(r&&r.key)+' (want '+key+')');
        const w0=getProgression(n,10,3,1).weight, saved={...S.strength};
        keys.filter(x=>x!==key).forEach(x=>S.strength[x]*=3); check(getProgression(n,10,3,1).weight===w0,n+' moved with an unrelated lift');
        S.strength={...saved}; S.strength[key]*=3; check(getProgression(n,10,3,1).weight>w0,n+' ignores '+key); S.strength=saved;
      }
      check(isNeutralExerciseSuffix('Slow')&&isNeutralExerciseSuffix('3-1-1 tempo')&&isNeutralExerciseSuffix('Paused, 2 sec'),'neutral annotations not recognised');
      check(!isNeutralExerciseSuffix('Calf Raise')&&!isNeutralExerciseSuffix('Romanian')&&!isNeutralExerciseSuffix('Slow Romanian')&&!isNeutralExerciseSuffix(''),'a movement word treated as neutral');
      // rendered: General Fitness template at a gym with a Smith machine, squat 400 / standing calf 130
      const k=liveReset('lower'); S.weekFocus='general'; S.strength.squat=400; S.strength.calfstand=130;
      const gp=getActiveGym(); if(!gp.equipment.includes('Smith Machine')) gp.equipment.push('Smith Machine'); buildTodayWorkout();
      S.workoutTemplates=[{id:3,v:2,name:'Smith calves',baseSplit:'lower',intensity:'standard',focus:'general',exercises:[{n:'Smith Machine Squat (Calf Raise)',t:'Calves',sets:3,reps:10,rest:60},{n:'Leg Extension Machine',t:'Quads',sets:3,reps:10,rest:60},{n:'Leg Curl Machine',t:'Hamstrings',sets:3,reps:10,rest:60}]}];
      applyWorkoutTemplate(3); const g=S.sessions[k].gym, i=names(g).indexOf('Smith Machine Squat (Calf Raise)'); check(i>=0,'template exercise missing');
      const w=Number(g.exercises[i].sets[0].weight); check(w>0&&w<=130,'Smith calf raise prescribed at '+w+' lb from a 400 lb squat');
    });
    // ── Codex comprehensive review (PR #4 @ d7f5029) regressions ────────────────
    test('a saved Home workout keeps its split: the banner locks and a resave keeps the history identity', () => {
      const k=homeReset('hpush'); const h=S.sessions[k].home; const first=h.exList[0].n;
      h.exercises[0].sets[0]={...h.exercises[0].sets[0],weight:'40',reps:'10',done:true}; doSaveWorkout(3,'home push');
      buildTodayWorkout();
      check(!document.querySelector('#swapWorkoutBanner button[onclick*="setHomeSplit"]'),'split buttons still offered on a saved Home workout');
      setHomeSplit('hlegs'); buildTodayWorkout();
      check(wkTpl(k)==='hpush'&&el('todaySub').textContent.indexOf(HOME_SPLIT_META.hlegs.nm)<0,'saved Home relabelled: '+wkTpl(k)+' / '+el('todaySub').textContent);
      S.homeConfig[k]={split:'hlegs'}; buildTodayWorkout(); check(wkTpl(k)==='hpush','homeConfig outranks the saved split');
      doSaveWorkout(3,'home push correction'); const e=S.history.find(x=>x.type==='home');
      check(e.split==='hpush'&&e.exercises[0].name===first,'resave changed the identity: '+e.split+' / '+e.exercises[0].name);
      // history-only (an imported backup): no session object, conflicting config, after reload
      delete S.sessions[k].home; S.homeConfig[k]={split:'hcore'}; saveS(); S=loadS();
      check(homeSplitFor(k)==='hpush','history-only Home day reads its config instead of its saved split');
      cMode='gym';
    });
    test('ending Home without saving leaves the Gym rest countdown running', () => {
      const k=liveReset('upper'); switchPage('today'); cMode='gym'; buildTodayWorkout(); stopTimer();
      startTimer(180,true); const deadline=_restEndAt; check(deadline>Date.now(),'rest timer did not start');
      switchMode('home'); discardWorkout();
      check(_restEndAt===deadline&&JSON.parse(localStorage.getItem('pf_restTimer')||'{}').e===deadline,'Home discard cancelled the Gym rest timer');
      startTimer(90,true); check(_restOwner===k+'|home','home rest not owned by Home'); discardWorkout();
      check(!_restEndAt&&!localStorage.getItem('pf_restTimer'),'Home discard kept its own rest timer');
      // an older saved timer with no owner is left alone
      localStorage.setItem('pf_restTimer',JSON.stringify({e:Date.now()+60000,l:null,t:60})); restoreRestTimer(); const legacy=_restEndAt;
      switchMode('gym'); discardWorkout(); check(_restEndAt===legacy&&legacy>0,'discard stopped an unowned legacy timer');
      stopTimer(); cMode='gym';
    });
    test('Workouts CSV and the printable report include Home workouts', () => {
      reset(); const today=dKey(new Date()); let csv=null; const dl=_downloadFile;
      try{
        _downloadFile=(n,c)=>{csv=c;return true;};
        S.history=[{id:1,date:today,day:'Monday',type:'home',focus:'Home · Push',split:'hpush',intensity:'quick',sets:3,volume:400,calories:90,duration:35,notes:'a "quoted", note',exercises:[]}];
        exportCSV('workouts'); check(csv&&/Home/.test(csv.split('\r\n')[1]),'Home-only CSV missing: '+csv);
        check(csv.indexOf('"a ""quoted"", note"')>=0,'CSV escaping broken');
        S.history.push({id:2,date:today,day:'Monday',type:'gym',focus:'Upper',split:'upper',intensity:'standard',sets:9,volume:5000,exercises:[]},{id:3,date:today,type:'run',distance:3,duration:27});
        csv=null; exportCSV('workouts'); const rows=csv.split('\r\n');
        check(rows[0].split(',')[2]==='Type'&&rows.length===3&&rows.some(r=>/,Gym,/.test(r))&&rows.some(r=>/,Home,/.test(r)),'mixed CSV wrong: '+csv);
        csv=null; exportCSV('runs'); check(csv&&csv.split('\r\n').length===2,'runs CSV changed');
      } finally { _downloadFile=dl; }
      printReport(); const rep=el('printReport').textContent;
      check(/Workouts \(1 home\)/.test(rep)&&rep.indexOf('🏠')>=0,'printable report leaves out Home');
      S.history=[];
    });
    test('weekly volume bars add up to the weekly total, Home included', () => {
      reset(); const now=new Date(),dow=now.getDay(),mon=new Date(now); mon.setDate(now.getDate()-((dow===0?7:dow)-1)); const d0=dKey(mon), d1=dKey(new Date(mon.getTime()+864e5));
      S.history=[{id:1,date:d0,type:'home',volume:400,sets:1,exercises:[]},{id:2,date:d1,type:'gym',volume:1000,sets:3,exercises:[]},{id:3,date:d1,type:'home',volume:250,sets:2,exercises:[]}];
      const db=drawBar; let bars=null;
      try{ drawBar=function(id,data){ if(id==='volChart') bars=data; return db.apply(this,arguments); }; updateProgress(); } finally { drawBar=db; }
      const sum=bars.reduce((a,b)=>a+b,0); check(bars[0]===400&&bars[1]===1250,'bars '+JSON.stringify(bars));
      check(sum===1650,'bars sum '+sum+' ≠ weekly total 1650');
      S.prefs.weightUnit='kg'; if(S.profile) S.profile.weightUnit='kg'; bars=null;
      try{ drawBar=function(id,data){ if(id==='volChart') bars=data; return db.apply(this,arguments); }; updateProgress(); } finally { drawBar=db; }
      check(Math.abs(bars[1]-toDisplayWeight(1250))<0.01,'kg bars not converted on the summed value: '+bars[1]);
      S.history=[];
    });
    test('history detail shows levels for level gear and seconds for timed holds', () => {
      reset(); check(isLevelExercise('Hand Gripper Squeeze')&&isTimedHold('Side Plank'),'fixture names changed');
      S.history=[{id:77,date:'2026-10-05',day:'Monday',type:'home',split:'hcore',focus:'Home · Core',volume:0,sets:3,exercises:[
        {name:'Hand Gripper Squeeze',sets:[{weight:'',reps:'15',level:'5',type:'wk',done:true}]},
        {name:'Side Plank',sets:[{weight:'',reps:'30',type:'wk',done:true}]},
        {name:'Bench Press (Barbell)',sets:[{weight:'135',reps:'8',type:'wk',done:true}]}]}];
      saveS(); S=loadS(); openHistDetail(77); const t=document.querySelector('.mo.show').textContent;
      check(/Level 5 × 15 reps/.test(t),'level missing: '+t.slice(0,300)); check(/30 sec/.test(t)&&!/0 lbs × 30/.test(t),'hold shown as reps');
      check(/135 lbs × 8 reps/.test(t),'loaded set formatting changed');
      document.querySelectorAll('.mo').forEach(m=>m.classList.remove('show')); S.history=[];
    });
    test('Home can be saved as a template on every day type', () => {
      for(const type of ['rest','run','gym','both']){
        const k=liveReset('upper'); S.dayConfig[k]={type}; switchPage('today'); cMode='gym'; buildTodayWorkout(); switchMode('home');
        check(el('saveTemplateBtn').style.display==='block','Save as Template hidden for Home on a '+type+' day');
      }
      cMode='gym';
    });
    test('every Home Quick session is planned within 30–45 min (48 with specialty sets), with or without supersets', () => {
      const bad=[];
      for(const sp of HOME_SPLITS) for(const f of Object.keys(FOCUS_META)) for(const adv of [false,true]) for(const ss of [false,true]){
        const k=homeReset(sp); S.prefs.autoSuperset=ss; _advSuggestEnabled=adv; S.weekFocus=f; S.sessions[k].home={exercises:{},cardio:{},cardioBlocks:{},intensity:'quick'}; buildTodayWorkout();
        const est=Number(el('intEstLine').getAttribute('data-est-mid')), n=S.sessions[k].home.exList.length;
        // Quick keeps three exercises and may run a little long (the user's choice); a cluster
        // set costs its full rest, so specialty days get a few minutes' grace.
        if(!(est>=30&&est<=(adv?48:45))||n<3) bad.push(sp+'/'+f+(adv?'/spec':'')+(ss?'/ss':'')+': '+est+' min, '+n+' ex');
      }
      _advSuggestEnabled=false; cMode='gym'; check(!bad.length,bad.join('; '));
    });
    test('a past day with no Home workout yet can still pick its split (backfilling)', () => {
      reset(); const d=new Date(); d.setDate(d.getDate()-2); d.setHours(12,0,0,0); vDate=d; const k=dKey(d);
      S.dayConfig={}; S.dayConfig[k]={type:'rest'}; S.history=[]; S.sessions={}; S.homeConfig={}; showToast=()=>{};
      switchPage('today'); cMode='gym'; buildTodayWorkout(); switchMode('home');
      check(document.querySelector('#swapWorkoutBanner button[onclick*="setHomeSplit"]'),'split buttons hidden on an empty past day');
      check(!/Saved/.test(el('swapWorkoutBanner').textContent),'empty past day labelled as saved');
      setHomeSplit('hcore'); check(wkTpl(k)==='hcore','past-day split pick refused');
      cMode='gym';
    });
    // ── Codex re-review 6 (PR #4 @ 07be11e) regressions ─────────────────────────
    test('exercise charts open for the location they came from and chart levels and seconds', () => {
      const k=homeReset('hpush'); const h=S.sessions[k].home, n=h.exList[0].n;
      h.exercises[0].sets[0]={...h.exercises[0].sets[0],weight:'20',reps:'10',done:true}; doSaveWorkout(3,'home chart');
      saveS(); S=loadS(); const id=S.history.find(x=>x.type==='home').id;
      openHistDetail(id); const btn=document.querySelector('.mo.show button[data-ty="home"][data-nm]'); check(btn,'history detail chart button has no location');
      btn.click(); let st=el('exStats').textContent;
      check(/Sessions at home: 1/.test(st)&&/20 lbs/.test(st),'Home chart empty or wrong: '+st);
      check(/HOME/.test(el('exModalTitle').textContent),'chart title does not say Home');
      // same name at the gym is charted separately, never mixed
      S.history.push({id:9001,date:'2026-09-20',type:'gym',exercises:[{name:n,sets:[set(300,5)]}]});
      openExChart(n,'gym'); st=el('exStats').textContent; check(/Sessions at the gym: 1/.test(st)&&/300 lbs/.test(st),'gym chart: '+st);
      openExChart(n,'home'); st=el('exStats').textContent; check(/Sessions at home: 1/.test(st)&&!/300/.test(st),'home chart mixed in gym data: '+st);
      cMode='home'; openExChart(n); check(/at home/.test(el('exStats').textContent),'Today (Home tab) chart not Home');
      // level gear and timed holds
      S.history.push({id:9002,date:'2026-09-21',type:'home',exercises:[{name:'Hand Gripper Squeeze',sets:[{weight:'',reps:'15',level:'5',type:'wk',done:true}]},{name:'Side Plank',sets:[{weight:'',reps:'30',type:'wk',done:true}]}]});
      saveS(); S=loadS();
      openExChart('Hand Gripper Squeeze','home'); st=el('exStats').textContent; check(/Level 5/.test(st)&&document.querySelector('.exc-tab').textContent==='Level','level chart: '+st);
      openExChart('Side Plank','home'); st=el('exStats').textContent; check(/30 sec/.test(st)&&document.querySelectorAll('.exc-tab')[1].textContent==='Seconds','hold chart: '+st);
      document.querySelectorAll('.mo').forEach(m=>m.classList.remove('show')); cMode='gym';
    });
    test('the LAST line shows levels, seconds and unloaded reps; loaded sets stay compact', () => {
      const k=homeReset('hcore'); const prev=new Date(k+'T12:00:00'); prev.setDate(prev.getDate()-1); const pk=dKey(prev);
      const h0=S.sessions[k].home, loaded=h0.exList.find(e=>!isLevelExercise(e.n)&&!isTimedHold(e.n)&&getExType(e.n)!=='bodyweight');
      S.history.push({id:4242,date:pk,type:'home',split:'hcore',exercises:[
        {name:'Hand Gripper Squeeze',sets:[{weight:'',reps:'15',level:'5',type:'wk',done:true}]},
        {name:'Side Plank',sets:[{weight:'',reps:'30',type:'wk',done:true}]},
        {name:'Push-Ups',sets:[{weight:'',reps:'12',type:'wk',done:true}]}].concat(loaded?[{name:loaded.n,sets:[{weight:'40',reps:'10',type:'wk',done:true}]}]:[])});
      ['Hand Gripper Squeeze','Side Plank','Push-Ups'].forEach(n=>{ if(!names(S.sessions[k].home).includes(n)) addExerciseToToday(n); });
      buildTodayWorkout(); const t=el('wContent').textContent;
      check(/Level 5 × 15 reps/.test(t),'level LAST missing'); check(/(^|[^0-9])30 sec/.test(t)&&!/0x30/.test(t),'hold LAST shown as 0x30');
      check(fmtLoggedSet('Side Plank',{weight:'24',reps:'40'})==='24 lbs · 40 sec','loaded hold format'); check(/12 reps/.test(t)&&!/0x12/.test(t),'unloaded LAST shown as 0x12');
      if(loaded) check(/40x10/.test(t),'loaded LAST lost its compact form');
      cMode='gym';
    });
    // ── Codex re-review 7 (PR #4 @ 441169f) regressions ─────────────────────────
    test('a blank level is never charted as Level 0, and the Reps tab shows reps', () => {
      const k=homeReset('hcore'); if(!names(S.sessions[k].home).includes('Hand Gripper Squeeze')) addExerciseToToday('Hand Gripper Squeeze');
      const ei=names(S.sessions[k].home).indexOf('Hand Gripper Squeeze'); check(ei>=0,'gripper not added');
      updateSet(ei,0,'reps','20'); toggleSet(ei,0,document.createElement('button'));
      const st0=S.sessions[k].home.exercises[ei].sets[0]; check(st0.done&&!st0.level,'fixture: set not completed with a blank level');
      doSaveWorkout(3,'blank level'); saveS(); S=loadS();
      openExChart('Hand Gripper Squeeze','home'); let st=el('exStats').textContent;
      check(!/Level 0/.test(st),'blank level charted as Level 0: '+st);
      // mixed history: Level 5 × 15 on one day, blank level × 20 on a later day
      S.history=[{id:1,date:'2026-10-01',type:'home',exercises:[{name:'Hand Gripper Squeeze',sets:[{weight:'',reps:'15',level:'5',type:'wk',done:true}]}]},
                 {id:2,date:'2026-10-03',type:'home',exercises:[{name:'Hand Gripper Squeeze',sets:[{weight:'',reps:'20',level:'',type:'wk',done:true}]}]}];
      openExChart('Hand Gripper Squeeze','home'); st=el('exStats').textContent;
      check(/Sessions at home: 1/.test(st)&&/Level 5/.test(st)&&!/-5/.test(st),'level stats invent a drop: '+st);
      document.querySelectorAll('.exc-tab')[1].click(); st=el('exStats').textContent;
      check(/Best: 20 reps/.test(st)&&/\+5 reps/.test(st),'Reps tab kept level stats: '+st);
      document.querySelectorAll('.mo').forEach(m=>m.classList.remove('show')); cMode='gym';
    });
    test('chart Best is the highest value, and every tab shows its own stats', () => {
      reset(); S.history=[{id:1,date:'2026-09-01',type:'gym',exercises:[{name:'Bench Press (Barbell)',sets:[set(100,8),set(100,8)]}]},
        {id:2,date:'2026-09-02',type:'gym',exercises:[{name:'Bench Press (Barbell)',sets:[set(80,10),{...set(60,12,'ds'),spec:true},set(135,3,'wu')]}]}];
      openExChart('Bench Press (Barbell)','gym'); let st=el('exStats').textContent;
      check(/Best: 100 lbs/.test(st)&&/Change: -20 lbs/.test(st),'weight stats: '+st);
      document.querySelectorAll('.exc-tab')[1].click(); st=el('exStats').textContent;
      check(/Best: 10 reps/.test(st)&&/\+2 reps/.test(st),'reps stats: '+st);
      document.querySelectorAll('.exc-tab')[2].click(); st=el('exStats').textContent;
      // volume = all completed non-warm-up sets (drop set included, warm-up excluded): 1600 then 1520
      check(/Best: 1600 lbs vol/.test(st)&&/Change: -80 lbs vol/.test(st),'volume stats: '+st);
      document.querySelectorAll('.mo').forEach(m=>m.classList.remove('show'));
    });
    test('low-volume chart labels show real numbers, not 0k', () => {
      const want={0:'0',460:'460',999:'999',1000:'1k',1550:'1.6k',12000:'12k',1049:'1k',1050:'1.1k'};
      for(const [v,out] of Object.entries(want)) check(fmtVolLabel(Number(v))===out,v+' → '+fmtVolLabel(Number(v))+' (want '+out+')');
      reset(); S.history=[{id:1,date:'2026-10-01',type:'gym',exercises:[{name:'Bench Press (Barbell)',sets:[set(20,10),set(20,13)]}]}];
      openExChart('Bench Press (Barbell)','gym'); document.querySelectorAll('.exc-tab')[2].click();
      check(/Best: 460 lbs vol/.test(el('exStats').textContent),'volume stats changed: '+el('exStats').textContent);
      document.querySelectorAll('.mo').forEach(m=>m.classList.remove('show'));
    });
    // ── Gym Quick fits 30–45 min: short-end rests, then skip the finisher ────────
    const g_hasPair=()=>(GS(dKey(vDate)).exList||[]).some(e=>e.pair);
    test('every Gym Quick session is planned within 30–45 min with ≥3 work sets and in-range rests', () => {
      const bad=[];
      for(const sp of ['push','pull','lower','upper','fullbody','glutes','arms','core']) for(const f of Object.keys(FOCUS_META).filter(f=>!FOCUS_META[f].homeOnly)) for(const adv of [false,true]) for(const ss of [false,true]){
        const k=liveReset(sp); S.prefs.autoSuperset=ss; _advSuggestEnabled=adv; S.weekFocus=f; S.sessions[k]={gym:{exercises:{},cardio:{},cardioBlocks:{},intensity:'quick'}}; buildTodayWorkout();
        const g=S.sessions[k].gym, est=Number(el('intEstLine').getAttribute('data-est-mid')), ctx=sp+'/'+f+(adv?'/spec':'')+(ss?'/ss':'');
        // Full Body Strength keeps four heavy lifts at 3-min rests plus its cluster set:
        // documented to run over.
        // A same-machine pair adds its second movement whatever the length (user rule).
        // Full Body keeps four movement patterns AND the core exercise every gym day must have
        // (user rule, December 2026), so its Quick days may run a few minutes long.
        const cap=sp==='fullbody'?(f==='power'?56:50):g_hasPair(sp,f)?52:45;
        if(!(est>=30&&est<=cap)) bad.push(ctx+': '+est+' min');
        g.exList.forEach(e=>{ if(e.sets<3) bad.push(ctx+': '+e.n+' '+e.sets+' sets'); if(e.rest>QUICK_REST_BY_FOCUS[f]) bad.push(ctx+': '+e.n+' rest '+e.rest); });
        if(f==='tone'&&g.exList.some(e=>e.rest<60)) bad.push(ctx+': tone rest under 60 s');
      }
      _advSuggestEnabled=false; check(!bad.length,bad.slice(0,12).join('; '));
    });
    test('Standard and Home keep their normal rests; the rest timer follows the exercise', () => {
      let k=liveReset('push'); S.weekFocus='muscle'; S.sessions[k]={gym:{exercises:{},cardio:{},cardioBlocks:{},intensity:'standard'}}; buildTodayWorkout();
      let g=S.sessions[k].gym, mi=g.exList.findIndex(e=>isMainStrengthMovement(e.n)); check(mi>=0&&g.exList[mi].rest===150,'standard muscle lead lift rest changed: '+(mi>=0&&g.exList[mi].rest));
      const ai=g.exList.findIndex(e=>!isMainStrengthMovement(e.n)); if(ai>=0) check(getSupersetRestForExercise(ai,k,g.exList)===g.exList[ai].rest,'rest timer ignores the exercise rest');
      k=homeReset('hpush'); S.weekFocus='muscle'; S.sessions[k].home={exercises:{},cardio:{},cardioBlocks:{},intensity:'quick'}; buildTodayWorkout();
      g=S.sessions[k].home; check(g.exList.some(e=>e.rest>QUICK_REST_BY_FOCUS.muscle),'Home Quick got Gym Quick rests: '+g.exList.map(e=>e.rest));
      cMode='gym';
    });
    test('a skipped Quick finisher is not rendered, never blocks completion, and a started one stays', () => {
      const k=liveReset('fullbody'); S.weekFocus='power'; S.sessions[k]={gym:{exercises:{},cardio:{},cardioBlocks:{},intensity:'quick'}}; buildTodayWorkout();
      const g=S.sessions[k].gym; check(g._cardioPlan.finisherMin===0,'fixture: finisher not skipped ('+g._cardioPlan.finisherMin+')');
      check(/Skipped to fit this Quick session/.test(el('wContent').textContent),'no skip note');
      check(!Object.keys(g.cardioBlocks||{}).some(x=>/^finisher-/.test(x)),'skipped finisher still has a block');
      g.exList.forEach((e,i)=>(g.exercises[i].sets||[]).forEach(s=>{ if((s.type||'wk')!=='wu'){ s.done=true; s.reps=s.reps||'5'; s.weight=s.weight||'100'; } }));
      Object.values(g.cardioBlocks||{}).forEach(b=>{ b.done=true; });
      check(isWorkoutFullyComplete(k),'skipped finisher blocks "workout complete"');
      g.cardioBlocks['finisher-0']={duration:'10',done:true}; buildTodayWorkout();
      check(!/Skipped to fit/.test(el('wContent').textContent),'a finisher already done was hidden');
    });
    test('a squat with a split-stance bracket starts at the split-squat scale', () => {
      reset(); S.history=[];
      const split=['Smith Machine Squat (Split)','Smith Machine Squat (Split Stance)','Smith Machine Squat (Bulgarian)','Smith Machine Squat (Rear-Foot Elevated)','Barbell Squat (RFE)','Smith Machine Squat (Single-Leg)','Smith Machine Squat (Slow, Split Stance)'];
      const bilateral=['Smith Machine Squat (Slow)','Smith Machine Squat (Front)','Smith Machine Squat (Wide)','Trap Bar Squat (Splitter Grip)'];
      for(const n of split){ const r=inferStrengthRef(n); check(r&&r.key==='squat'&&r.scale===0.45,n+' → '+JSON.stringify(r)); }
      for(const n of bilateral){ const r=inferStrengthRef(n); check(r&&r.key==='squat'&&r.scale===0.7,n+' → '+JSON.stringify(r)); }
      check(inferStrengthRef('Landmine Split Press').key==='ohp','Landmine Split Press left the overhead-press family');
      check(inferStrengthRef('Smith Machine Squat (Calf Raise)').key==='calfstand','calf-raise suffix lost its meaning');
      // the split variant starts lighter than the bilateral one, and follows only the squat field
      const sw=getProgression('Smith Machine Squat (Split)',10,3,1).weight, bw=getProgression('Smith Machine Squat (Slow)',10,3,1).weight;
      check(sw<bw,'split '+sw+' not lighter than bilateral '+bw);
      const saved={...S.strength}; Object.keys(S.strength).filter(x=>x!=='squat'&&typeof S.strength[x]==='number').forEach(x=>S.strength[x]*=3);
      check(getProgression('Smith Machine Squat (Split)',10,3,1).weight===sw,'split squat moved with an unrelated lift'); S.strength=saved;
    });
    // ── Post-merge follow-ups to the Gym Quick change ───────────────────────────
    const quickFinisherFixture = () => {
      const k=liveReset('fullbody'); S.weekFocus='power'; S.sessions[k]={gym:{exercises:{},cardio:{},cardioBlocks:{},intensity:'standard'}}; buildTodayWorkout();
      const g=S.sessions[k].gym, b=g.cardioBlocks['finisher-0'], mins=Number(b&&b.defaultDur);
      check(mins>0,'fixture: Standard has no finisher'); return {k,mins};
    };
    test('a running finisher survives Standard → Quick and still credits its minutes', () => {
      const {k,mins}=quickFinisherFixture(); startCardioTimer('finisher',0,mins); setIntensity('quick');
      const g=S.sessions[k].gym, b=g.cardioBlocks['finisher-0'];
      check(g.intensity==='quick','intensity did not change');
      check(b&&b.timer&&b.timer.running,'running finisher timer dropped');
      check(Number(b.defaultDur)===mins,'finisher duration changed '+mins+' → '+(b&&b.defaultDur));
      check(!!document.getElementById('cardio-block-finisher-0'),'running finisher card not rendered');
      toggleCardioBlock('finisher',0,document.createElement('button'));
      const c=completedCardioBlocks({cardioBlocks:{'finisher-0':g.cardioBlocks['finisher-0']}})[0];
      check(c&&c.duration===mins,'finisher credited '+(c&&c.duration)+' min, not '+mins);
      clearAllCardioTimers();
    });
    test('a paused finisher survives Standard → Quick and can be resumed', () => {
      const {k,mins}=quickFinisherFixture(); startCardioTimer('finisher',0,mins); pauseCardioTimer('finisher',0); setIntensity('quick');
      const g=S.sessions[k].gym, b=g.cardioBlocks['finisher-0'];
      check(g.intensity==='quick','intensity did not change');
      check(b&&b.timer&&_cardioIsActive(b.timer)&&!b.timer.running&&b.timer.leftMs>0,'paused finisher timer dropped');
      check(Number(b&&b.defaultDur)===mins,'paused finisher duration changed');
      check(!!document.getElementById('cardio-block-finisher-0'),'paused finisher card not rendered');
      check(!/Skipped to keep/.test(el('wContent').textContent),'paused finisher reported as skipped');
      resumeCardioTimer('finisher',0); check(b.timer.running,'paused finisher could not resume');
      clearAllCardioTimers();
    });
    test('a superset done in the highlighted order rests after each round', () => {
      const k=liveReset('push'); S.weekFocus='muscle'; S.prefs.autoSuperset=false; S.prefs.autoTimer=true;
      const toasts=[]; showToast=m=>toasts.push(m);
      buildTodayWorkout(); const g=S.sessions[k].gym; g.supersets={1:2,2:1}; g.activeSuperset=undefined; saveS(); buildTodayWorkout();
      const rests=[];
      const doSet=ei=>{ const sets=S.sessions[k].gym.exercises[ei].sets, si=sets.findIndex(s=>!s.done&&(s.type||'wk')==='wk');
        sets[si].weight=sets[si].weight||'50'; sets[si].reps=sets[si].reps||'10'; stopTimer();
        toggleSet(ei,si,document.createElement('button')); rests.push(_restEndAt?1:0); stopTimer(); };
      for(let r=0;r<2;r++){ const a=S.sessions[k].gym.activeSuperset===undefined?1:S.sessions[k].gym.activeSuperset; doSet(a); doSet(S.sessions[k].gym.activeSuperset); }
      check(rests.join('')==='0101','rest timer pattern '+rests.join('')+' (want no rest mid-round, rest after each round)');
      check(toasts.filter(t=>/^Round done/.test(t)).length===2,'rounds never completed: '+toasts.join(' | '));
      S.prefs.autoTimer=false;
    });
    test('a pinned template is estimated from its own saved rests', () => {
      const est=rest=>{ const k=liveReset('upper'); S.weekFocus='muscle';
        S.workoutTemplates=[{id:1,name:'R'+rest,intensity:'quick',exercises:['Lat Pulldown','Seated Cable Row','Leg Extension'].map(n=>({n,t:'',sets:3,reps:'10',rest,p:3}))}];
        buildTodayWorkout(); applyWorkoutTemplate(1); buildTodayWorkout();
        check(S.sessions[k].gym.exListPinned&&S.sessions[k].gym.exList[0].rest===rest,'fixture: template not pinned with rest '+rest);
        return Number(el('intEstLine').getAttribute('data-est-mid')); };
      const short=est(60), long=est(240);
      // 3 exercises × 2 between-set rests × 180 s × 1.15 slop ≈ 21 min apart
      check(long-short>=15,'estimates ignore the saved rests: 60 s → '+short+' min, 240 s → '+long+' min');
    });
    test('a finisher stopped early keeps its logged minutes through Standard → Quick', () => {
      const {k}=quickFinisherFixture(); startCardioTimer('finisher',0,10);
      const t=S.sessions[k].gym.cardioBlocks['finisher-0'].timer; t.startedAt-=180000; t.endAt-=180000; stopCardioTimer('finisher',0);
      const b0=S.sessions[k].gym.cardioBlocks['finisher-0']; check(b0.done&&b0.duration==='3','stop did not complete the block with 3 min: '+JSON.stringify({done:b0.done,duration:b0.duration}));
      setIntensity('quick');
      const g=S.sessions[k].gym, c=completedCardioBlocks({cardioBlocks:{'finisher-0':g.cardioBlocks['finisher-0']}})[0];
      check(c&&c.duration===3,'stopped finisher credited '+(c&&c.duration)+' min after the re-plan, not 3');
      check(!!document.getElementById('cardio-block-finisher-0'),'stopped finisher card not rendered');
    });
    test('consecutive sets on one superset card still get the exercise rest', () => {
      const k=liveReset('push'); S.weekFocus='muscle'; S.prefs.autoSuperset=false; S.prefs.autoTimer=true; showToast=()=>{};
      buildTodayWorkout(); const g=S.sessions[k].gym; g.supersets={1:2,2:1}; g.activeSuperset=undefined; saveS(); buildTodayWorkout();
      const rests=[];
      const doSet=ei=>{ const sets=S.sessions[k].gym.exercises[ei].sets, si=sets.findIndex(s=>!s.done&&(s.type||'wk')==='wk');
        sets[si].weight=sets[si].weight||'50'; sets[si].reps=sets[si].reps||'10'; stopTimer();
        toggleSet(ei,si,document.createElement('button')); rests.push(_restEndAt?1:0); stopTimer(); };
      [1,1,2,2].forEach(doSet);
      check(rests.join('')==='0111','A, A, B, B rest pattern '+rests.join('')+' (want 0111: only the opening set skips rest)');
      S.prefs.autoTimer=false;
    });
    test('a finisher carried into Quick is counted in the estimate', () => {
      const {k,mins}=quickFinisherFixture(); startCardioTimer('finisher',0,mins); setIntensity('quick');
      const m=/cardio (\d+)m/.exec(el('intEstLine').textContent), cardio=m?Number(m[1]):-1;
      check(S.sessions[k].gym._cardioPlan.finisherMin===0,'fixture: Quick plan kept a finisher');
      check(cardio>=mins,'estimate shows cardio '+cardio+'m with a '+mins+'-min finisher on screen');
      clearAllCardioTimers();
    });
    test('a running mid-workout block stays on screen and in the estimate through Standard → Quick', () => {
      const k=liveReset('push'); S.weekFocus='tone'; S.sessions[k]={gym:{exercises:{},cardio:{},cardioBlocks:{},intensity:'standard'}}; buildTodayWorkout();
      check(!!document.getElementById('cardio-block-mid-0'),'fixture: Standard Tone push has no mid block');
      startCardioTimer('mid',0,6); setIntensity('quick');
      const g=S.sessions[k].gym, b=g.cardioBlocks['mid-0'];
      check(b&&b.timer&&b.timer.running,'running mid block dropped');
      check(!!document.getElementById('cardio-block-mid-0'),'running mid block kept but not rendered');
      const m=/cardio (\d+)m/.exec(el('intEstLine').textContent); check(m&&Number(m[1])>=(Number(b.duration)||b.defaultDur)+(g._cardioPlan.warmupMin||0),'estimate leaves out the mid block: '+(m&&m[0]));
      stopCardioTimer('mid',0); clearAllCardioTimers();
    });
    test('logging the first set never changes the estimate (gym and home)', () => {
      const bad=[], est=()=>Number(el('intEstLine').getAttribute('data-est-mid'));
      const logOne=g=>{ const sets=g.exercises[0].sets, si=sets.findIndex(x=>(x.type||'wk')!=='wu'); sets[si]={...sets[si],weight:sets[si].weight||'50',reps:sets[si].reps||'10',done:true}; saveS(); buildTodayWorkout(); };
      for(const sp of ['push','pull','lower','upper','fullbody','glutes','arms','core']) for(const f of Object.keys(FOCUS_META)) for(const int of ['quick','standard']){
        const k=liveReset(sp); S.weekFocus=f; S.sessions[k]={gym:{exercises:{},cardio:{},cardioBlocks:{},intensity:int}}; buildTodayWorkout();
        const before=est(); logOne(S.sessions[k].gym); const after=est();
        if(Math.abs(after-before)>1) bad.push(sp+'/'+f+'/'+int+': '+before+' → '+after);
      }
      for(const sp of ['hpush','hpull','hlegs','hcore']){
        const k=homeReset(sp); const before=est(); logOne(S.sessions[k].home); const after=est();
        if(Math.abs(after-before)>1) bad.push('home '+sp+': '+before+' → '+after);
      }
      cMode='gym'; check(!bad.length,bad.slice(0,12).join('; '));
    });
    // ── October 31 requests: rest timer, set ranges, 5-min cardio, clocks, gym-first ──
    const logSet = (k,ei,si) => { const sets=GS(k).exercises[ei].sets; sets[si].weight=sets[si].weight||'50'; sets[si].reps=sets[si].reps||'10'; toggleSet(ei,si,document.createElement('button')); };
    test('the rest timer shows after every logged set, on every page and every day view', () => {
      const k=liveReset('push'); S.prefs.autoTimer=true; buildTodayWorkout();
      const w=el('timerWrap');
      logSet(k,0,0); check(w.classList.contains('active')&&timerInt,'not shown after a set');
      check(w.parentNode===document.body&&getComputedStyle(w).position==='fixed','rest bar not pinned on screen');
      switchPage('history'); check(getComputedStyle(w).display!=='none','hidden on another page');
      switchPage('today');
      // Viewing a rest day, then coming back, used to hide it for good while it kept counting.
      S.dayConfig[addDaysK(k,1)]={type:'rest'}; vDate=new Date(addDaysK(k,1)+'T12:00:00'); buildTodayWorkout();
      check(w.classList.contains('active'),'hidden on a rest-day view');
      vDate=new Date(k+'T12:00:00'); buildTodayWorkout(); check(w.classList.contains('active'),'not back on the workout day');
      // GO! hide must not take down a countdown started straight after.
      _restFinish(true); startTimer(60,true); _restGoUntil=0; syncRestTimerUI(); check(w.classList.contains('active'),'new countdown hidden');
      pauseTimer(); check(w.classList.contains('active')&&w.classList.contains('paused'),'paused timer hidden');
      pauseTimer(); stopTimer(); check(!w.classList.contains('active'),'stopped timer still shown');
      // The last set of an exercise starts it too, naming the next exercise.
      const sets=GS(k).exercises[0].sets; sets.forEach((x,i)=>{ if(i<sets.length-1){x.done=true;x.reps='10';} });
      logSet(k,0,sets.length-1); check(timerInt&&/next/i.test(el('timerNext').textContent),'no rest after the final set: '+el('timerNext').textContent);
      stopTimer(); S.prefs.autoTimer=false; switchPage('today');
    });
    test('a drop set or rest-pause extra follows its work set after a few seconds, not a full rest', () => {
      const k=liveReset('push'); S.prefs.autoTimer=true; S.weekFocus='tone'; _advSuggestEnabled=true; buildTodayWorkout();
      const g=GS(k), ei=g.exList.findIndex((e,i)=>(g.exercises[i].sets||[]).some(x=>x.spec&&x.type==='ds'));
      check(ei>=0,'no drop set planned on Tone');
      const sets=g.exercises[ei].sets, di=sets.findIndex(x=>x.spec);
      for(let i=0;i<di-1;i++){sets[i].done=true;sets[i].reps='12';}
      logSet(k,ei,di-1); check(_restTotal===REST_BEFORE_SPECIAL.ds,'rest before drop set '+_restTotal);
      stopTimer(); _advSuggestEnabled=false; S.prefs.autoTimer=false;
    });
    test('every focus prescribes its own reps/rest, 3+ sets within its maximum, and its specialty set', () => {
      const bad=[];
      for(const f of Object.keys(FOCUS_META).filter(f=>!FOCUS_META[f].homeOnly)) for(const sp of ['push','pull','lower','upper','fullbody','glutes','arms','core']) for(const int of ['quick','standard','full']){
        const k=liveReset(sp); _advSuggestEnabled=true; S.weekFocus=f; S.sessions[k]={gym:{exercises:{},cardio:{},cardioBlocks:{},intensity:int}}; buildTodayWorkout();
        const g=GS(k), ctx=f+'/'+sp+'/'+int;
        g.exList.forEach((e,i)=>{ const r=workSetRange(e,f); if(e.sets<3||e.sets>r[1]) bad.push(ctx+': '+e.n+' '+e.sets+' sets (max '+r[1]+')');
          const rule=exerciseProgressionRule(e.n,f); if(getExType(e.n)!=='bodyweight'&&!isTimedHold(e.n)&&(e.reps<rule.floor||e.reps>rule.ceil)) bad.push(ctx+': '+e.n+' '+e.reps+' reps'); });
        const types=Object.values(g.exercises).flatMap(d=>(d.sets||[]).filter(x=>x.spec).map(x=>x.type));
        const want=(SPECIALTY_BY_FOCUS[f]||[]).map(r=>r.type);
        const hasSupported=g.exList.some(e=>['cable','machine','plate_machine'].includes(getExType(e.n))&&!isAssistanceExercise(e.n));
        if((f!=='chestcore'&&!types.length&&hasSupported&&want.length&&!g._cardioPlan.skipSpecialty)||!types.every(t=>want.includes(t))) bad.push(ctx+': specialty '+types.join(',')+' (want '+want.join('/')+')');
      }
      _advSuggestEnabled=false; check(!bad.length,bad.slice(0,12).join('; '));
    });
    test('any number of work sets can be added by hand, up to ten', () => {
      const k=liveReset('push'); S.weekFocus='tone'; buildTodayWorkout(); const g=GS(k);
      for(let i=0;i<12;i++) addExtraSet(1,'wk');
      const wk=g.exercises[1].sets.filter(x=>(x.type||'wk')==='wk'&&!x.spec).length; check(wk===USER_MAX_WORK_SETS,'work sets '+wk+' (max '+USER_MAX_WORK_SETS+')');
      check(g.exList[1].sets===USER_MAX_WORK_SETS,'added sets undone on render');
      check(workSetRange({n:'Bench Press (Barbell)',p:1},'power')[1]>workSetRange({n:'Dumbbell Lateral Raises',p:3},'endurance')[1],'max does not depend on focus/type');
    });
    test('Full sessions add a set to the main lifts on the strength and muscle focuses', () => {
      for(const f of ['power','muscle']) check(_focusSetCount({n:'Bench Press (Barbell)',p:1,anchor:true},'full',f)>_focusSetCount({n:'Bench Press (Barbell)',p:1,anchor:true},'standard',f),f);
      check(_focusSetCount({n:'Bench Press (Barbell)',p:1,sets:4},'full','tone')===4,'tone primary lift');
      check(_focusSetCount({n:'Dumbbell Lateral Raises',p:2,sets:3},'full','tone')===3,'tone accessory');
    });
    test('planned cardio is always whole 5-minute blocks', () => {
      const bad=[];
      for(const f of Object.keys(FOCUS_META)) for(const sp of ['push','lower','fullbody','core']) for(const int of ['quick','standard','full']){
        const k=liveReset(sp); S.weekFocus=f; S.sessions[k]={gym:{exercises:{},cardio:{},cardioBlocks:{},intensity:int}}; buildTodayWorkout();
        const pl=GS(k)._cardioPlan; [pl.warmupMin,pl.midEachMin,pl.finisherMin].forEach(m=>{ if(m%5) bad.push(f+'/'+sp+'/'+int+': '+JSON.stringify(pl)); });
        Object.values(GS(k).cardioBlocks||{}).forEach(b=>{ if(Number(b.defaultDur)%5) bad.push(f+'/'+sp+'/'+int+': block '+b.name+' '+b.defaultDur); });
      }
      check(!bad.length,bad.slice(0,8).join('; '));
    });
    test('Standard and Full plans fit their time bands, rests and cardio included', () => {
      const bad=[];
      for(const f of Object.keys(FOCUS_META)) for(const sp of ['push','pull','lower','upper','fullbody','glutes','arms','core']) for(const int of ['standard','full']){
        const k=liveReset(sp); _advSuggestEnabled=true; S.weekFocus=f; S.sessions[k]={gym:{exercises:{},cardio:{},cardioBlocks:{},intensity:int}}; buildTodayWorkout();
        const est=Number(el('intEstLine').getAttribute('data-est-mid')), band=INTENSITY_BANDS[int];
        if(est>band[1]) bad.push(f+'/'+sp+'/'+int+': '+est+' min');
      }
      _advSuggestEnabled=false; check(!bad.length,bad.slice(0,12).join('; '));
    });
    test('saved workouts calibrate the estimate to your own pace', () => {
      const k=liveReset('push'); S.weekFocus='tone'; buildTodayWorkout(); const base=Number(el('intEstLine').getAttribute('data-est-mid'));
      const ex=[{name:'Lat Pull-Down Machine',sets:[set(100,12),set(100,12),set(100,12)]},{name:'Leg Extension Machine',sets:[set(100,12),set(100,12),set(100,12)]},{name:'Chest Press Machine',sets:[set(100,12),set(100,12),set(100,12)]},{name:'Seated Leg Curl Machine',sets:[set(100,12),set(100,12),set(100,12)]}];
      const model=_historyLiftModelMin({trainingFocus:'tone',intensity:'standard',exercises:ex});
      const today=dKey(new Date());
      S.history=[1,2,3,4].map(i=>({id:i,date:addDaysK(today,-i-1),type:'gym',trainingFocus:'tone',intensity:'standard',duration:Math.round(model*1.4)+20+5,cardioMins:20,exercises:ex}));
      check(Math.abs(personalPaceFactor('gym')-1.4)<0.06,'pace '+personalPaceFactor('gym'));
      buildTodayWorkout(); check(/your pace ×1\.[34]/.test(el('intEstLine').textContent),'pace not shown');
      const slow=GS(k).exList.length; S.history=[]; _paceCache.key=''; buildTodayWorkout();
      check(GS(k).exList.length>=slow,'slower pace planned more exercises');
      S.history=[];
    });
    test('clocks read in minutes until 90, then hours', () => {
      check(fmtClock(59*60+59)==='59:59'&&fmtClock(60*60)==='60:00'&&fmtClock(75*60+30)==='75:30'&&fmtClock(89*60+59)==='89:59','minutes');
      check(fmtClock(90*60)==='1:30:00'&&fmtClock(125*60+5)==='2:05:05','hours');
      check(_fmtWTimer(80*60*1000)==='80:00','workout clock');
      check(fmtDurShort(75)==='75m'&&fmtDurShort(112)==='1h 52m','durations');
    });
    test('at the gym, gym equipment is planned before calisthenics on every split and focus', () => {
      const bad=[];
      for(const f of Object.keys(FOCUS_META)) for(const sp of ['push','pull','lower','upper','fullbody','glutes','arms','core']) for(const int of ['quick','standard','full']){
        const k=liveReset(sp); S.weekFocus=f; S.sessions[k]={gym:{exercises:{},cardio:{},cardioBlocks:{},intensity:int}}; buildTodayWorkout();
        const tiers=GS(k).exList.map(e=>gymEquipmentTier(e.n));
        for(let i=1;i<tiers.length;i++) if(tiers[i]<tiers[i-1]) { bad.push(f+'/'+sp+'/'+int+': '+GS(k).exList.map(e=>e.n).join(', ')); break; }
        if(sp==='core'&&GS(k).exList.some(e=>exerciseCategory(e.n)==='calisthenics')) bad.push(f+'/core/'+int+': calisthenics while ab machines are free: '+GS(k).exList.map(e=>e.n).join(', '));
      }
      check(!bad.length,bad.slice(0,6).join('; '));
      // Substitution for missing equipment also offers machines before bodyweight work.
      const g={equipment:getActiveGym().equipment,isHome:false};
      const sub2=getEquipmentSafeExercise({n:'Push-Ups',t:'Chest'},g,['Push-Ups']);
      check(!sub2||gymEquipmentTier(sub2.n)===0,'gym substitute for push-ups was '+(sub2&&sub2.n));
    });
    test('cable, pin-select and bench/station equipment have their own groups', () => {
      check(equipmentCategory('Cable Crossover Machine','cables')==='cable','cable station');
      check(equipmentCategory('Leg Extension Machine','leg_machines')==='pin','pin machine');
      check(equipmentCategory('Target Abs Bench','core_machines')==='station','ab bench');
      check(equipmentCategory("Captain's Chair",'core_machines')==='station','captain');
      check(EX_CATEGORIES.map(c=>c.id).indexOf('calisthenics')>EX_CATEGORIES.map(c=>c.id).indexOf('station'),'calisthenics listed before stations');
    });
    test('editable warm-ups survive reload and follow corrected equipment base until logged', () => {
      const k=liveReset('lower'); buildTodayWorkout(); const g=GS(k),i=g.exList.findIndex(e=>e.n==='Barbell Back Squat');
      check(i>=0,'no squat');
      const data=g.exercises[i];
      const inputs=()=>Array.from(document.querySelectorAll('#exCard_'+i+' input[aria-label^="Warm-up"]'));
      check(inputs().length===2&&inputs().every(x=>!x.readOnly),'editable ramp missing');
      const repInputs=Array.from(document.querySelectorAll('#exCard_'+i+' input[aria-label^="Reps for warm-up"]'));
      check(repInputs.length===2&&repInputs.every(x=>!x.readOnly),'warm-up reps not editable');
      setWeightEntryMode('Barbell Back Squat','added');buildTodayWorkout();
      inputs()[0].value='10';inputs()[0].dispatchEvent(new Event('input'));
      inputs()[1].value='35';inputs()[1].dispatchEvent(new Event('input'));
      check(data.warmupPlan[0].weight===55&&data.warmupPlan[1].weight===80,'added plates misread');
      document.querySelector('#exCard_'+i+' .wu-check').click();
      const promptBefore=window.prompt;window.prompt=()=> '47';
      try{editBaseWeight(i);}finally{window.prompt=promptBefore;}
      check(data.warmupPlan[0].weight===55&&data.warmupPlan[0].done,'logged warm-up was rewritten');
      check(data.warmupPlan[1].weight===82&&inputs()[1].value==='35','edited warm-up did not follow base');
      S=loadS();buildTodayWorkout();
      check(GS(k).exercises[i].warmupPlan[1].weight===82,'warm-up lost on reload');
      updateSet(i,0,'reps','8'); GS(k).exercises[i].sets[0].done=true; doSaveWorkout(3,'');
      check(S.history[0].exercises.find(e=>e.name==='Barbell Back Squat').warmups[0].weight===55,'logged warm-up absent from history');
    });
    test('busy squat swap inherits the work dose, warm-up and main role with leg press loading', () => {
      const k=liveReset('lower');S.weekFocus='power';buildTodayWorkout();const g=GS(k);
      const i=g.exList.findIndex(e=>e.n==='Barbell Back Squat'), name='Plate-Loaded Leg Press';
      check(i>=0&&!g.exList.some(e=>e.n===name),'leg press should be available as an alternative');
      const old=g.exercises[i];updateSet(i,0,'reps','5');
      const reps=old.sets.filter(isStraightWorkSet).map(x=>x.reps),warmups=old.warmupPlan.length;
      openSwap(i,'Barbell Back Squat'); toggleSwapBusyFilter();
      const swapList=el('swapList');
      const choice=Array.from(swapList.querySelectorAll('.sopt[data-n]')).find(x=>swapList._list[Number(x.dataset.n)].n===name);
      check(choice,'leg press omitted by busy filter'); choice.click();
      const replaced=g.exercises[i];
      check(g.exList[i].n===name&&g.exList[i].main&&g.exList[i].replaces==='Barbell Back Squat','main role or identity lost');
      check(JSON.stringify(replaced.sets.filter(isStraightWorkSet).map(x=>x.reps))===JSON.stringify(reps),'work reps changed');
      check(replaced.warmupPlan.length===warmups&&replaced.warmupPlan.every(w=>w.weight>=getBaseWeight(name)),'warm-up ramp missing or below sled');
      check(replaced.sets.every(x=>Number(x.weight)>=getBaseWeight(name)&&isLoadableWeight(name,Number(x.weight))),'replacement load is unusable');
      undoSwap(i);check(g.exercises[i].sets[0].reps==='5','undo lost original edits');
      doSwap(i,name,'Quads · Glutes');g.exercises[i].sets.forEach(x=>x.done=true);doSaveWorkout(3,'');
      check(S.history[0].exercises.some(e=>e.name===name&&e.main&&e.replaces==='Barbell Back Squat'),'swap absent from main-lift history');
      check(!Object.values(S.pbs).some(x=>x.exercise==='Barbell Back Squat'),'leg press became a squat record');
    });
    test('set edits stay on their own exercise and day; weight and reps carry forward', () => {
      const k=liveReset('push');S.weekFocus='muscle';S.prefs.autoSuperset=true;buildTodayWorkout();const g=GS(k);
      const i=g.exList.findIndex(e=>e.n==='Bench Press (Barbell)'),data=g.exercises[i],name=g.exList[i].n;
      const count=()=>data.sets.filter(isStraightWorkSet).length, countOf=j=>(g.exercises[j].sets||[]).filter(isStraightWorkSet).length;
      const before=g.exList.map((e,j)=>countOf(j));
      check(count()===4,'expected four work sets');
      removeExtraSet(i,3);check(count()===3&&g.exList[i].sets===3,'removal was undone on render');
      removeExtraSet(i,2);removeExtraSet(i,1);check(count()===1,'could not go below three work sets');
      removeExtraSet(i,0);check(count()===1,'removed the last work set');
      check(g.exList.every((e,j)=>j===i||countOf(j)===before[j]),'another exercise changed: '+g.exList.map((e,j)=>countOf(j)));
      // A superset partner keeps its own count when one half changes.
      const a=Object.keys(g.supersets||{}).map(Number)[0];
      if(a!=null&&!isNaN(a)){ const b=g.supersets[a], nb=countOf(b); addExtraSet(a,'wk'); check(countOf(b)===nb,'superset partner gained a set'); }
      addExtraSet(i,'wk');addExtraSet(i,'wk');check(count()===3,'sets not re-added');
      updateSet(i,0,'weight','155');updateSet(i,0,'reps','7');
      updateSet(i,2,'weight','135');updateSet(i,2,'reps','5');
      data.sets.forEach(s=>s.done=true);
      doSaveWorkout(3,'');
      vDate.setDate(vDate.getDate()+1);
      const next=getProgression(name,9,3,1);
      // The edited weight carries; the aim never sits below the range floor (6 on Muscle).
      check(next.weight===135&&next.reps===6,JSON.stringify(next));
      check(_focusSetCount(WTPL.push.exercises[0],'standard','muscle')===4,'a set edit carried into the next workout');
      check(_focusSetCount(WTPL.push.exercises[0],'full','muscle')===5,'length stopped affecting sets');
    });
    test('same-machine movements are always planned together, back to back', () => {
      const bad=[];
      for(const f of Object.keys(FOCUS_META).filter(f=>!FOCUS_META[f].homeOnly)) for(const sp of ['push','pull','lower','upper','fullbody','glutes','arms','core']) for(const int of ['quick','standard','full']){
        const k=liveReset(sp); S.prefs.autoSuperset=true; S.weekFocus=f; S.sessions[k]={gym:{exercises:{},cardio:{},cardioBlocks:{},intensity:int}}; buildTodayWorkout();
        const g=GS(k), list=g.exList.map(e=>e.n), order=g.exOrder.map(x=>list[x]);
        for(const p of SAME_MACHINE_PAIRS){
          const at=p.modes.map(m=>order.indexOf(m));
          if(at.some(x=>x>=0)&&(at.some(x=>x<0)||Math.abs(at[0]-at[1])!==1)) bad.push(f+'/'+sp+'/'+int+': '+order.join(', '));
          if(p.combined.some(c=>list.includes(c))) bad.push(f+'/'+sp+'/'+int+': combined listing kept');
          p.modes.forEach(m=>{ const ix=list.indexOf(m); if(ix>=0&&g.supersets&&g.supersets[ix]!=null&&list[g.supersets[ix]]!==p.modes[0]&&list[g.supersets[ix]]!==p.modes[1]) bad.push(f+'/'+sp+'/'+int+': pair split by a superset'); });
        }
      }
      check(!bad.length,bad.slice(0,6).join('; '));
      // A swap onto one movement brings its partner, placed right after it.
      const k=liveReset('push'); S.weekFocus='general'; buildTodayWorkout(); const g=GS(k);
      const j=g.exList.findIndex(e=>e.n==='Dumbbell Lateral Raises');
      if(j>=0){ doSwap(j,'Pec Deck / Fly Machine','Chest'); const list=g.exList.map(e=>e.n), order=g.exOrder.map(x=>list[x]);
        check(order[order.indexOf('Pec Deck / Fly Machine')+1]==='Pec Fly / Rear Delt (Rear)','swap did not bring the rear-delt mode: '+order.join(', ')); }
    });
    test('warm-ups can be removed or given other reps on one exercise only', () => {
      const k=liveReset('lower'); buildTodayWorkout(); const g=GS(k), i=g.exList.findIndex(e=>e.n==='Barbell Back Squat');
      check(i>=0,'no squat'); const data=g.exercises[i], n0=countExerciseWarmups(data)[0];
      const rin=()=>Array.from(document.querySelectorAll('#exCard_'+i+' input[aria-label^="Reps for warm-up"]'));
      rin()[0].value='7'; rin()[0].dispatchEvent(new Event('input')); buildTodayWorkout();
      check(rin()[0].value==='7'&&data.warmupPlan[0].reps===7,'warm-up reps not kept');
      removeWarmup(i,1); check(countExerciseWarmups(data)[0]===n0-1&&rin().length===n0-1,'warm-up not removed');
      buildTodayWorkout(); check(countExerciseWarmups(data)[0]===n0-1,'removed warm-up came back');
      data.sets.forEach(x=>{ if(isStraightWorkSet(x)){ x.done=true; x.reps=x.reps||'5'; } }); doSaveWorkout(3,'');
      const saved=S.history[0].exercises.find(e=>e.name==='Barbell Back Squat');
      check(saved.warmups.length===n0-1&&saved.warmups[0].reps===7,'history warm-ups wrong: '+JSON.stringify(saved.warmups));
    });
    test('the first logged set or cardio of today\'s workout starts the workout clock', () => {
      const k=liveReset('push'); vDate=new Date(); vDate.setHours(12,0,0,0); const t=dKey(vDate); S.dayConfig={}; S.dayConfig[t]={type:'gym',split:'push'};
      buildTodayWorkout(); check(!_wTimerActive,'clock started before anything was logged');
      const g=GS(t), btn=document.querySelector('#exCard_0 .sdone:not(.wu-check)')||document.createElement('button');
      g.exercises[0].sets[0].reps=g.exercises[0].sets[0].reps||'8'; toggleSet(0,0,btn);
      check(_wTimerActive&&!_wTimerPaused&&g.wTimer&&g.wTimer.running,'set did not start the clock');
      discardWorkout(); buildTodayWorkout(); check(!_wTimerActive,'fixture: clock still running');
      const cb=Object.keys(GS(t).cardioBlocks||{})[0]; check(cb,'fixture: no cardio block');
      const [type,idx]=cb.split('-'); startCardioTimer(type,Number(idx),5);
      check(_wTimerActive,'cardio did not start the clock');
      discardWorkout();
      // another day never starts it
      vDate=liveDay(); const k2=dKey(vDate); S.dayConfig[k2]={type:'gym',split:'push'}; buildTodayWorkout(); const g2=GS(k2); g2.exercises[0].sets[0].reps='8';
      toggleSet(0,0,document.createElement('button')); check(!_wTimerActive,'clock started on a future day');
    });
    test('cardio counts toward the completion percentage', () => {
      const k=liveReset('push'); buildTodayWorkout(); const g=GS(k);
      g.exList.forEach((e,i)=>(g.exercises[i].sets||[]).forEach(s=>{ s.done=true; s.reps=s.reps||'8'; }));
      Object.values(g.exercises).forEach(d=>(d.warmupPlan||[]).forEach(w=>w.done=true));
      updateStats(); const pct=parseInt(el('cmpPct').textContent);
      check(Object.keys(g._cardioBySlot||{}).length>0,'fixture: no cardio');
      check(pct<100,'lifting alone reached 100% with cardio left: '+pct);
      Object.keys(g._cardioBySlot).forEach(key=>{ g.cardioBlocks[key]=Object.assign(g.cardioBlocks[key]||{},{done:true}); });
      updateStats(); check(el('cmpPct').textContent==='100%','cardio done but not 100%: '+el('cmpPct').textContent);
    });
    test('reps past the target add more load, capped at 10%', () => {
      reset(); S.weekFocus='general'; const name='Bench Press (Barbell)';
      const rows=n=>Array.from({length:4},()=>({...set(150,n),targetReps:8}));
      S.history=[history('2026-09-29',rows(8))]; Object.assign(S.history[0].exercises[0],{targetReps:8,plannedWorkSets:4});
      check(getProgression(name,8,4,1).weight===155,'normal step changed: '+getProgression(name,8,4,1).weight);
      S.history=[history('2026-09-29',rows(10))]; Object.assign(S.history[0].exercises[0],{targetReps:8,plannedWorkSets:4});
      check(getProgression(name,8,4,1).weight===160,'2 extra reps: '+getProgression(name,8,4,1).weight);
      S.history=[history('2026-09-29',rows(20))]; Object.assign(S.history[0].exercises[0],{targetReps:8,plannedWorkSets:4});
      check(getProgression(name,8,4,1).weight<=165,'over the 10% cap: '+getProgression(name,8,4,1).weight);
    });
    test('meeting every target still progresses after a focus switch', () => {
      reset(); const name='Bench Press (Barbell)';
      const rows=Array.from({length:4},()=>({...set(150,10),targetReps:8}));
      S.history=[{...history('2026-09-29',rows),trainingFocus:'general'}]; Object.assign(S.history[0].exercises[0],{targetReps:8,plannedWorkSets:4});
      for(const f of ['muscle','power','tone']){ S.weekFocus=f; const r=getProgression(name,f==='power'?4:f==='tone'?12:8,4,1);
        const e1=est1RM(150,10), tr=f==='power'?4:f==='tone'?12:8, eq=snapToLoadable(name,e1/(1+(tr+FOCUS_RIR[f])/30),'down');
        check(r.badge==='prog'&&r.weight>eq,f+': no progression after the switch '+JSON.stringify(r)); }
      rows[3].reps='6'; S.weekFocus='muscle'; check(getProgression(name,8,4,1).badge!=='prog','missed target still progressed');
    });
    test('double progression: reps climb through the range, load only at the top', () => {
      reset(); S.weekFocus='general'; const name='Bench Press (Barbell)';
      const put=(reps,aim)=>{ const rows=reps.map(n=>({...set(150,n),targetReps:aim,repTop:12}));
        S.history=[{...history('2026-09-29',rows),trainingFocus:'general'}]; Object.assign(S.history[0].exercises[0],{targetReps:aim,plannedWorkSets:rows.length}); };
      put([10,10,10,10],8); let r=getProgression(name,10,4,1);
      // December 8: a compound lift whose next step is small earns it at 10 on every set.
      check(r.weight===155&&r.reps===8&&r.range&&r.range.join()==='8,12','10s on an 8–12 range: '+JSON.stringify(r));
      put([11,10,9,9],10); r=getProgression(name,10,4,1);
      check(r.weight===150&&r.reps===10,'weakest set sets the aim (next rung): '+JSON.stringify(r));
      put([8,8,8,8],8); r=getProgression(name,10,4,1);
      check(r.weight===150&&r.reps===10,'8s climb two reps: '+JSON.stringify(r));
      put([12,12,12,12],12); r=getProgression(name,10,4,1);
      check(r.weight===155&&r.reps===8&&r.badge==='prog','top of the range on every set: '+JSON.stringify(r));
      put([14,14,14,14],12); r=getProgression(name,10,4,1);
      check(r.weight>155&&r.weight<=165,'reps past the top add more load: '+JSON.stringify(r));
      put([7,7,6,6],8); r=getProgression(name,10,4,1);
      check(r.weight===150&&r.reps===8,'below the floor aims at the floor: '+JSON.stringify(r));
      // Saved before ranges: the old single target still earns the increase.
      const old=[10,10,10,10].map(n=>({...set(150,n),targetReps:8})); S.history=[{...history('2026-09-29',old),trainingFocus:'general'}];
      Object.assign(S.history[0].exercises[0],{targetReps:8,plannedWorkSets:4}); check(getProgression(name,10,4,1).weight===160,'old contract lost');
      // The card shows the range and the aim; open sets carry the top.
      const k=liveReset('push'); S.weekFocus='general'; buildTodayWorkout(); const g=GS(k), i=g.exList.findIndex(e=>e.n===name);
      if(i>=0){ const card=document.querySelector('#exCard_'+i).textContent;
        check(/× 8–12 reps/.test(card)&&/Aim: \d+\+ reps/.test(card),'card missing range/aim: '+card.slice(0,200));
        check(g.exercises[i].sets.filter(isStraightWorkSet).every(x=>x.repTop===12),'open sets lack repTop'); }
    });
    test('Codex F1/F8: focus-switch loads use a repeatable estimate and ignore a short session', () => {
      reset(); const name='Bench Press (Barbell)';
      const mk=(reps,date)=>({...history(date,reps.map(n=>({...set(150,n),targetReps:12,repTop:12}))),trainingFocus:'general'});
      const put=(...hs)=>{ S.history=hs; hs.forEach(h=>Object.assign(h.exercises[0],{targetReps:12,plannedWorkSets:h.exercises[0].sets.length})); };
      S.weekFocus='power';
      put(mk([12,12,12],'2026-09-29')); const even=getProgression(name,4,4,1,true).weight;
      put(mk([25,12,12],'2026-09-29')); const outlier=getProgression(name,4,4,1,true).weight;
      check(even>150&&outlier===even,'one high-rep set moved the switch load: '+outlier+' vs '+even);
      S.weekFocus='endurance';
      put(mk([12,12,12],'2026-09-22')); const qual=getProgression(name,15,3,1).weight;
      put(mk([10,10],'2026-09-29'),mk([12,12,12],'2026-09-22')); const both=getProgression(name,15,3,1).weight;
      check(both===qual,'a two-set session replaced the qualifying one: '+both+' vs '+qual);
      put(mk([10,10],'2026-09-29')); check(getProgression(name,15,3,1).weight>0,'short session alone gives no load');
    });
    test('Codex F6/F7/F9/F10: ranges on swaps, mixed sessions, floor aims, shared next step', () => {
      reset(); S.weekFocus='general'; const name='Bench Press (Barbell)';
      const one=(rows)=>{ S.history=[{...history('2026-09-29',rows),trainingFocus:'general'}]; Object.assign(S.history[0].exercises[0],{targetReps:8,plannedWorkSets:rows.length}); };
      one([{...set(150,12),targetReps:8,repTop:12},{...set(150,8),targetReps:8},{...set(150,8),targetReps:8}]);
      check(getProgression(name,10,3,1).weight===150,'mixed session earned an increase below 12');
      one([6,6,6].map(n=>({...set(150,n),targetReps:8,repTop:12,repsEdited:true})));
      check(getProgression(name,10,3,1).reps===8,'aim below the range floor: '+getProgression(name,10,3,1).reps);
      const sum=summarizeWorkSets([17,17,17].map(n=>({...set(100,n),targetReps:10,repTop:12})),'general','Leg Extension Machine',3,10);
      check(earnedNextWeight('Leg Extension Machine',sum,'general')>nextProgressionWeight('Leg Extension Machine',100,'general',false),'surplus missing from the shared next step');
      // A plain swap onto a loaded lift carries the range, and a capped machine says so.
      const k=liveReset('push'); S.weekFocus='general'; buildTodayWorkout(); const g=GS(k), pd='Pec Deck / Fly Machine';
      const j=g.exList.findIndex(e=>!machinePairOf(e.n)&&!isMainStrengthMovement(e.n)&&getExType(e.n)!=='bodyweight');
      check(j>=0&&!g.exList.some(e=>e.n===pd),'fixture'); doSwap(j,pd,'Chest');
      check(g.exList[j].n===pd&&g.exercises[j].sets.filter(isStraightWorkSet).every(x=>x.repTop===12),'swapped sets lack the range top');
      const w=Number(g.exercises[j].sets[0].weight), gym=getActiveGym(), keep=gym.loading;
      gym.loading=Object.assign({},keep,{[pd]:{min:Math.min(5,w),step:5,max:w}}); buildTodayWorkout();
      check(/heaviest setting/.test(document.querySelector('#exCard_'+j).textContent),'capped machine still promises more weight');
      gym.loading=keep;
    });
    test('Codex F2–F5/F11: pairs through templates, swaps, drags, undo and cardio; edits stay put', () => {
      let k=liveReset('pull'); S.weekFocus='general';
      S.workoutTemplates=[{id:'tp',name:'Pair T',roles:1,supersets:{1:2,2:1},exercises:[
        {n:'Rear Delt / Pec Fly Machine',t:'',sets:3,reps:12,rest:60,p:2,setData:[{weight:'90',reps:'12'},{weight:'90',reps:'12'},{weight:'90',reps:'12'}]},
        {n:'Lat Pull-Down Machine',t:'',sets:3,reps:10,rest:75,p:1},{n:'Leg Extension Machine',t:'',sets:3,reps:12,rest:60,p:2}]}];
      applyWorkoutTemplate('tp'); let g=GS(k), nm=names(g);
      check(!nm.includes('Rear Delt / Pec Fly Machine')&&nm.includes('Pec Deck / Fly Machine')&&nm.includes('Pec Fly / Rear Delt (Rear)'),'template not expanded: '+nm);
      const lat=nm.indexOf('Lat Pull-Down Machine'), ext=nm.indexOf('Leg Extension Machine');
      check(g.supersets[lat]===ext&&g.supersets[ext]===lat&&Object.keys(g.supersets).length===2,'template links moved: '+JSON.stringify(g.supersets)+' '+nm);
      check(Object.values(g.exNotes||{}).some(t=>/90×12/.test(t)),'combined card\'s load lost');
      const adjacent=(g)=>SAME_MACHINE_PAIRS.every(p=>{ const a=names(g).indexOf(p.modes[0]), b=names(g).indexOf(p.modes[1]);
        if(a<0||b<0) return true; return Math.abs(g.exOrder.indexOf(a)-g.exOrder.indexOf(b))===1; });
      // Swap to the combined listing → its two movements; drag apart → rejoined; undo → partner gone.
      k=liveReset('push'); S.weekFocus='general'; buildTodayWorkout(); g=GS(k); const n0=g.exList.length;
      const j=g.exList.findIndex(e=>!isMainStrengthMovement(e.n)&&getExType(e.n)!=='bodyweight');
      doSwap(j,'Rear Delt / Pec Fly Machine','Shoulders'); nm=names(g);
      check(!nm.includes('Rear Delt / Pec Fly Machine')&&machinePairOf(nm[j])&&g.exList.length===n0+1&&adjacent(g),'combined swap: '+nm);
      const partner=n0, pos=g.exOrder.indexOf(partner); _dragSrcRenderPos=pos; onExDrop({preventDefault(){},currentTarget:null},pos>1?0:g.exOrder.length-1);
      check(adjacent(g),'drag separated the pair: '+g.exOrder);
      g.exOrder=g.exOrder.filter(x=>x!==partner); g.exOrder.splice(g.exOrder.indexOf(j)>0?0:g.exOrder.length,0,partner); buildTodayWorkout();
      check(adjacent(g),'render did not rejoin a separated pair: '+g.exOrder);
      undoSwap(j); nm=names(g);
      check(g.exList.length===n0&&!nm.some(n=>machinePairOf(n)),'undo left pair cards: '+nm);
      // Mid-workout cardio never lands between the two movements.
      for(const split of ['arms','upper','pull','lower']) for(const f of ['tone','endurance','general']) for(const it of ['standard','full']){
        k=liveReset(split); S.weekFocus=f; buildTodayWorkout(); GS(k).intensity=it; buildTodayWorkout(); g=GS(k);
        const seq=Array.from(document.querySelectorAll('#wContent .exrow, #wContent .cardio-block')).map(e=>e.classList.contains('cardio-block')?'C':(g.exList[Number((e.id.match(/exCard_(\d+)/)||[])[1])]||{}).n);
        SAME_MACHINE_PAIRS.forEach(p=>{ const a=seq.indexOf(p.modes[0]), b=seq.indexOf(p.modes[1]);
          if(a>=0&&b>=0) check(Math.abs(a-b)===1,split+'/'+f+'/'+it+': cardio between a pair: '+seq.join(' > ')); });
      }
      // Swapping an edited superset half leaves its partner's count alone.
      k=liveReset('lower'); S.weekFocus='general'; S.prefs.autoSuperset=true; buildTodayWorkout(); g=GS(k);
      const ka=Object.keys(g.supersets||{}).map(Number).find(a=>!isMainStrengthMovement(g.exList[a].n));
      check(ka!=null,'fixture: no accessory superset on lower'); if(ka!=null){ const kb=g.supersets[ka], cnt=i=>g.exercises[i].sets.filter(isStraightWorkSet).length, before=cnt(kb);
        for(let s=0;s<4;s++) addExtraSet(ka,'wk');
        const dest=['Cable Tricep Push-Down','Dumbbell Bicep Curls','Seated Leg Curl Machine','Leg Extension Machine'].find(n=>!names(g).includes(n)&&isExerciseAvailable(n,getActiveGym().equipment));
        doSwap(ka,dest,''); buildTodayWorkout();
        check(cnt(kb)===before,'swapping an edited half padded its partner: '+cnt(kb)+' vs '+before); }
      S.prefs.autoSuperset=false;
      // A block's own minutes count when the plan has none.
      k=liveReset('push'); buildTodayWorkout(); g=GS(k); const fin=Object.keys(g._cardioBySlot||{}).find(x=>/^finisher/.test(x));
      check(fin,'fixture: no finisher'); if(fin){ g._cardioPlan={}; g.cardioBlocks[fin]=Object.assign(g.cardioBlocks[fin]||{},{defaultDur:20}); const t20=workoutCompletionCounts(k).total;
        g.cardioBlocks[fin].defaultDur=5; check(t20-workoutCompletionCounts(k).total===3,'block minutes ignored'); }
    });
    test('Codex round 2: undo, combined swaps, short sessions, caps, summary, swap edits, drag', () => {
      const cnt=(g,i)=>g.exercises[i].sets.filter(isStraightWorkSet).length;
      // R2-1: undo with logged work elsewhere takes back the partner the swap added.
      let k=liveReset('push'); S.weekFocus='general';
      S.workoutTemplates=[{id:'t3',name:'Three',roles:1,exercises:[{n:'Bench Press (Barbell)',t:'',sets:3,reps:10,rest:90,p:1},
        {n:'Lat Pull-Down Machine',t:'',sets:3,reps:10,rest:75,p:1},{n:'Leg Extension Machine',t:'',sets:3,reps:12,rest:60,p:2}]}];
      applyWorkoutTemplate('t3'); let g=GS(k); Object.assign(g.exercises[0].sets[0],{weight:'135',reps:'10',done:true}); buildTodayWorkout();
      const orig=names(g).join('|'); doSwap(1,'Rear Delt / Pec Fly Machine','');
      check(names(g).length===4&&g.exList[3].pairFor===1,'partner ownership lost: '+names(g)+' '+JSON.stringify(g.exList[3]));
      undoSwap(1); buildTodayWorkout(); check(names(g).join('|')===orig,'undo left fly cards: '+names(g));
      doSwap(1,'Rear Delt / Pec Fly Machine',''); Object.assign(g.exercises[3].sets[0],{weight:'60',reps:'12',done:true}); undoSwap(1); buildTodayWorkout();
      check(names(g).includes('Pec Fly / Rear Delt (Rear)'),'worked partner was removed');
      // R2-2: combined swap into a workout that has both movements is refused; a link on the slot is cleared.
      k=liveReset('pull'); S.weekFocus='general'; buildTodayWorkout(); g=GS(k); const before=names(g).join('|');
      const li=g.exList.findIndex(e=>!machinePairOf(e.n)&&!isMainStrengthMovement(e.n)&&getExType(e.n)!=='bodyweight');
      doSwap(li,'Rear Delt / Pec Fly Machine',''); check(names(g).join('|')===before,'combined swap duplicated the pair: '+names(g));
      k=liveReset('push'); S.weekFocus='general'; buildTodayWorkout(); g=GS(k);
      const [x,y]=g.exList.map((e,i)=>i).filter(i=>!isMainStrengthMovement(g.exList[i].n)&&getExType(g.exList[i].n)!=='bodyweight');
      g.supersets={[x]:y,[y]:x}; doSwap(x,'Pec Deck / Fly Machine','Chest');
      check(g.supersets[x]==null&&g.supersets[y]==null,'link survived on a pair slot: '+JSON.stringify(g.supersets));
      // R2-3: a stronger short workout can't lower the qualifying prescription.
      reset(); const bn='Bench Press (Barbell)';
      const mk=(reps,date)=>{ const h={...history(date,reps.map(n=>({...set(150,n),targetReps:12,repTop:12}))),trainingFocus:'general'}; Object.assign(h.exercises[0],{targetReps:12,plannedWorkSets:reps.length}); return h; };
      S.weekFocus='endurance'; S.history=[mk([12,12,12],'2026-09-22')]; const q=getProgression(bn,15,3,1).weight;
      S.history=[mk([13,13],'2026-09-29'),mk([12,12,12],'2026-09-22')]; check(getProgression(bn,15,3,1).weight===q,'short session lowered the load: '+getProgression(bn,15,3,1).weight+' vs '+q);
      S.weekFocus='general'; S.history=[mk([13,13],'2026-09-29'),mk([12,12,12],'2026-09-22')]; check(getProgression(bn,10,3,1).weight===155,'qualifying step lost in the same focus');
      // R2-4 / R2-8: coarse stack steps.
      const le='Leg Extension Machine', gym=getActiveGym(), keep=gym.loading;
      gym.loading=Object.assign({},keep,{[le]:{min:10,step:10,max:180}});
      const s50=summarizeWorkSets([23,23,23].map(n=>({...set(50,n),targetReps:12,repTop:12})),'general',le,3,12);
      check(earnedNextWeight(le,s50,'general')<=55,'surplus beat the 10% cap: '+earnedNextWeight(le,s50,'general'));
      check(hasHeavierSetting(le,100)&&!hasHeavierSetting(le,180),'heavier-setting check wrong');
      gym.loading=keep;
      // R2-5: the save summary counts cardio.
      k=liveReset('push'); S.weekFocus='general'; buildTodayWorkout(); g=GS(k);
      g.exList.forEach((e,i)=>g.exercises[i].sets.forEach(s=>{ s.done=true; s.reps=s.reps||'8'; s.weight=s.weight||'50'; }));
      Object.values(g.exercises).forEach(d=>(d.warmupPlan||[]).forEach(w=>w.done=true));
      check(Object.keys(g._cardioBySlot||{}).length>0,'fixture: no cardio'); doSaveWorkout(3,'');
      check(window._lastSummary&&window._lastSummary.compPct<100,'summary 100% with cardio left: '+(window._lastSummary||{}).compPct);
      // R2-6: a swap keeps a reduced count on the replacement; the partner is untouched.
      k=liveReset('lower'); S.weekFocus='general'; S.prefs.autoSuperset=true; buildTodayWorkout(); g=GS(k);
      const ka=Object.keys(g.supersets||{}).map(Number).find(a=>!isMainStrengthMovement(g.exList[a].n)); check(ka!=null,'fixture: no superset');
      const kb=g.supersets[ka], nb=cnt(g,kb);
      for(let r=0;r<2;r++){ const last=g.exercises[ka].sets.map((s,i)=>i).filter(i=>isStraightWorkSet(g.exercises[ka].sets[i])).pop(); removeExtraSet(ka,last); }
      check(cnt(g,ka)===1,'fixture: removal');
      const dest=['Cable Tricep Push-Down','Dumbbell Bicep Curls','Seated Leg Curl Machine','Leg Extension Machine','Low Foot Placement Press'].find(n=>!names(g).includes(n)&&isExerciseAvailable(n,getActiveGym().equipment));
      doSwap(ka,dest,''); buildTodayWorkout(); check(cnt(g,ka)===1&&cnt(g,kb)===nb,'counts after swap: '+cnt(g,ka)+'/'+cnt(g,kb));
      S.prefs.autoSuperset=false;
      // R2-7: a swap's aim follows the replacement's range.
      k=liveReset('push'); S.weekFocus='general'; buildTodayWorkout(); g=GS(k);
      const ri=g.exList.findIndex(e=>!isMainStrengthMovement(e.n)&&getExType(e.n)!=='bodyweight'&&!machinePairOf(e.n));
      g.exercises[ri].sets[0].reps='5'; g.exercises[ri].sets[0].repsEdited=true;
      const d2=['Smith Machine Overhead Press','Seated Dumbbell Shoulder Press','Cable Tricep Push-Down'].find(n=>!names(g).includes(n)&&isExerciseAvailable(n,getActiveGym().equipment));
      doSwap(ri,d2,''); const first=g.exercises[ri].sets.find(isStraightWorkSet);
      check(Number(first.targetReps)>=6&&Number(first.reps)>=6,'swap kept a below-range aim: '+JSON.stringify(first));
      // R2-9: a saved snapshot's drag moves only the dragged card.
      k=liveReset('pull'); S.weekFocus='general'; buildTodayWorkout(); g=GS(k);
      g.exList.forEach((e,i)=>g.exercises[i].sets.forEach(s=>{ s.done=true; s.reps=s.reps||'8'; s.weight=s.weight||'50'; }));
      doSaveWorkout(3,''); check(!isLiveSession(k),'fixture: still live');
      const second=names(g).indexOf('Pec Deck / Fly Machine'), ord=g.exOrder.slice(), from=ord.indexOf(second);
      _dragSrcRenderPos=from; onExDrop({preventDefault(){},currentTarget:null},0);
      const want=ord.slice(); [want[0],want[from]]=[want[from],want[0]];
      check(g.exOrder.join()===want.join(),'saved drag moved an extra card: '+g.exOrder+' vs '+want);
    });
    test('a same-machine pair is swapped, undone and skipped together', () => {
      let k=liveReset('pull'); S.weekFocus='general'; buildTodayWorkout(); let g=GS(k);
      const pd='Pec Deck / Fly Machine', rd='Pec Fly / Rear Delt (Rear)';
      const a=names(g).indexOf(pd), b=names(g).indexOf(rd); check(a>=0&&b>=0,'fixture: pull lacks the pair');
      const n0=names(g).join('|'), dest=pairPartnerReplacement(pd,names(g)); check(dest,'fixture: no chest alternative');
      doSwap(a,dest.n,dest.t);
      check(!names(g).includes(pd)&&!names(g).includes(rd)&&names(g).length===n0.split('|').length,'pair not swapped together: '+names(g));
      check(g.exList[b].replaces===rd&&isPairSubstitute(rd,g.exList[b].n),'partner replacement is not a rear-delt movement: '+g.exList[b].n);
      undoSwap(a); check(names(g).join('|')===n0,'undo did not restore both: '+names(g));
      toggleSkipExercise(b); check(g.exercises[a].skipped&&g.exercises[b].skipped,'skip did not cover both');
      toggleSkipExercise(a); check(!g.exercises[a].skipped&&!g.exercises[b].skipped,'restore did not cover both');
      Object.assign(g.exercises[b].sets[0],{weight:'60',reps:'12',done:true}); doSwap(a,dest.n,dest.t);
      check(names(g).join('|')===n0,'swapped a movement whose partner is logged');
    });
    test('Codex round 3: pair-swap state, linked undo, overlap, skipped partners, same movement, captions', () => {
      const pd='Pec Deck / Fly Machine', rd='Pec Fly / Rear Delt (Rear)';
      const live=(split)=>{ const k=liveReset(split); S.weekFocus='general'; buildTodayWorkout(); return [k,GS(k)]; };
      // R3-5: the automatic replacement trains the partner's own movement.
      let [k,g]=live('pull'); let a=names(g).indexOf(pd), b=names(g).indexOf(rd);
      doSwap(a,'Dumbbell Lateral Raises','Shoulders');
      check(names(g)[a]==='Dumbbell Lateral Raises'&&isPairSubstitute(rd,g.exList[b].n),'rear delt replaced by '+g.exList[b].n);
      for(const m of Object.keys(PAIR_MOVEMENT_MATCH)){ const r=pairPartnerReplacement(m,[]); check(!r||isPairSubstitute(m,r.n),m+' replaced by '+(r&&r.n)); }
      // R3-2: a logged replacement blocks the linked undo on both sides.
      Object.assign(g.exercises[b].sets[0],{weight:'40',reps:'12',done:true}); const mid=names(g).join('|');
      undoSwap(a); check(names(g).join('|')===mid&&g.swapLinked[a]===b,'linked undo split the pair: '+names(g));
      // R3-1: a re-plan clears pair-swap state; later swaps undo on their own.
      [k,g]=live('pull'); a=names(g).indexOf(pd); doSwap(a,'Dumbbell Lateral Raises','Shoulders');
      S.dayConfig[k].split='lower'; buildTodayWorkout(); g=GS(k);
      check(!Object.keys(g.swapLinked||{}).length&&!Object.keys(g.swapPairAdded||{}).length,'re-plan kept pair-swap state');
      const plain=g.exList.map((e,i)=>i).filter(i=>!machinePairOf(g.exList[i].n)&&!isMainStrengthMovement(g.exList[i].n)&&getExType(g.exList[i].n)!=='bodyweight').slice(0,2);
      check(plain.length===2,'fixture: two plain lower exercises'); if(plain.length===2){ const pool=allLibraryExercises().filter(e=>e.cat!=='cardio'&&!machinePairOf(e.n)&&!names(g).includes(e.n)&&isExerciseAvailable(e.n,getActiveGym().equipment)&&getExType(e.n)!=='bodyweight');
        doSwap(plain[0],pool[0].n,pool[0].t); doSwap(plain[1],pool[1].n,pool[1].t); undoSwap(plain[0]);
        check(names(g)[plain[1]]===pool[1].n,'undo reset an unrelated swap'); }
      // R3-3: a second pair change on a slot inside a pending pair swap is refused.
      [k,g]=live('pull'); a=names(g).indexOf(pd);
      check(isExerciseAvailable('Seated Hip Adduction Machine',getActiveGym().equipment),'fixture: adduction unavailable'); {
        doSwap(a,'Seated Hip Adduction Machine','Adductors'); const ab=names(g).indexOf('Seated Hip Abduction Machine'), snap=names(g).join('|');
        check(ab>=0,'fixture: abduction not appended'); doSwap(ab,'Cable Tricep Push-Down','Triceps');
        check(names(g).join('|')===snap,'overlapping pair swap went through: '+names(g)); }
      // R3-4: logged work on a skipped partner still blocks the swap.
      [k,g]=live('pull'); a=names(g).indexOf(pd); b=names(g).indexOf(rd);
      Object.assign(g.exercises[b].sets[0],{weight:'40',reps:'12',done:true}); g.exercises[b].skipped=true; buildTodayWorkout();
      const n4=names(g).join('|'); doSwap(a,'Dumbbell Lateral Raises','Shoulders'); check(names(g).join('|')===n4,'swapped beside a logged, skipped partner');
      // R3-6: captions follow the real next setting and the progression rule.
      const le='Leg Extension Machine', gym=getActiveGym(), keep=gym.loading;
      gym.loading=Object.assign({},keep,{[le]:{min:50,step:200,max:250}});
      check(!/heaviest/.test(loadProgressCaption(le,50,'general',12)),'sparse settings called a cap');
      gym.loading=Object.assign({},keep,{[le]:{min:10,step:10,max:180}});
      check(/over a 10% jump/.test(loadProgressCaption(le,50,'general',12)),'50 on a 10-lb stack: '+loadProgressCaption(le,50,'general',12));
      check(/^\d+ on all sets/.test(loadProgressCaption(le,100,'general',12)),'100 on a 10-lb stack: '+loadProgressCaption(le,100,'general',12));
      check(/heaviest/.test(loadProgressCaption(le,180,'general',12)),'true cap not called the heaviest');
      gym.loading=keep;
    });
    test('Codex round 4: reserved swap originals, appended partners, movement names, earned-load caption', () => {
      const pd='Pec Deck / Fly Machine', rd='Pec Fly / Rear Delt (Rear)';
      const live=(split)=>{ const k=liveReset(split); S.weekFocus='general'; buildTodayWorkout(); return [k,GS(k)]; };
      const dup=g=>names(g).filter((n,i,a)=>a.indexOf(n)!==i);
      // R4-1: a pending swap's originals can't be re-added, swapped in, or duplicated by undo.
      let [k,g]=live('pull'); let a=names(g).indexOf(pd);
      doSwap(a,'Dumbbell Lateral Raises','Shoulders'); const sw=names(g).join('|');
      addExerciseToToday(pd); check(names(g).join('|')===sw,'library re-added a reserved original: '+names(g));
      addExerciseToToday(rd); check(names(g).join('|')===sw,'library re-added the reserved partner: '+names(g));
      const other=g.exList.findIndex((e,i)=>i!==a&&g.swapLinked[a]!==i&&!machinePairOf(e.n)&&!isMainStrengthMovement(e.n));
      check(other>=0,'fixture: no plain slot'); doSwap(other,pd,'Chest'); check(names(g).join('|')===sw,'a reserved original was swapped in elsewhere: '+names(g));
      undoSwap(a); check(!dup(g).length&&names(g).includes(pd)&&names(g).includes(rd),'undo duplicated: '+names(g));
      // …and if a card holding an original exists anyway (older data), undo refuses rather than duplicate.
      [k,g]=live('pull'); a=names(g).indexOf(pd); doSwap(a,'Dumbbell Lateral Raises','Shoulders');
      g.exList.push({n:pd,t:'Chest',sets:3,reps:12,rest:60,p:2,added:true}); g.exercises[g.exList.length-1]={sets:[]}; g.exOrder.push(g.exList.length-1);
      const pre=names(g).join('|'); undoSwap(a); check(names(g).join('|')===pre,'undo duplicated an existing card: '+names(g));
      // R4-2: a logged partner the swap appended keeps the swap; no extra card appears.
      [k,g]=live('push'); const li=g.exList.findIndex(e=>!machinePairOf(e.n)&&!isMainStrengthMovement(e.n)&&getExType(e.n)!=='bodyweight');
      doSwap(li,'Seated Hip Adduction Machine','Adductors'); const ab=names(g).indexOf('Seated Hip Abduction Machine');
      check(ab>=0&&g.exList[ab].pairFor===li,'fixture: abduction not appended'); if(ab>=0){
        Object.assign(g.exercises[ab].sets[0],{weight:'90',reps:'12',done:true}); const n2=names(g).join('|');
        undoSwap(li); buildTodayWorkout(); check(names(g).join('|')===n2&&!dup(g).length,'undo beside a logged appended partner: '+names(g)); }
      // R4-3: compounds that merely list the pair's muscles are never substitutes.
      for(const [m,n] of [[rd,'Barbell Seal Row'],[rd,'Barbell Push Press'],[rd,'Bent-Over Barbell Row'],['Seated Hip Adduction Machine','Dumbbell Sumo Squat'],['Seated Hip Adduction Machine','Barbell Box Squat'],['Seated Hip Abduction Machine','Barbell Box Squat'],[pd,'Reverse Pec Deck']])
        check(!isPairSubstitute(m,n),n+' accepted for '+m);
      for(const [m,n] of [[rd,'Face Pull'],[pd,'Cable Crossover'],['Seated Hip Abduction Machine','Banded Lateral Walk']]) check(isPairSubstitute(m,n),n+' refused for '+m);
      for(const m of Object.keys(PAIR_MOVEMENT_MATCH)){ const r=pairPartnerReplacement(m,[]); check(!r||isPairSubstitute(m,r.n),m+' replaced by '+(r&&r.n)); }
      // R4-4: the caption names the rep count that really earns load.
      const le='Leg Extension Machine', gym=getActiveGym(), keep=gym.loading;
      gym.loading=Object.assign({},keep,{[le]:{min:10,step:10,max:180}});
      const cap=loadProgressCaption(le,100,'general',12), r=Number((cap.match(/^(\d+) on all sets/)||[])[1]);
      const earn=n=>earnedNextWeight(le,summarizeWorkSets([n,n,n].map(x=>({...set(100,x),targetReps:12,repTop:12})),'general',le,3,12),'general');
      check(r>12&&earn(r)>100&&earn(r-1)<=100,'caption '+cap+' vs earned '+earn(r)+'/'+earn(r-1));
      gym.loading=Object.assign({},keep,{[le]:{min:5,step:5,max:300}});
      check(/^12 on all sets → add weight$/.test(loadProgressCaption(le,100,'general',12))&&earn(12)>100,'fine stack: '+loadProgressCaption(le,100,'general',12));
      gym.loading=keep;
    });
    test('Codex round 5: reserved partner picks, combined listings, chest-fly names, short-set caption', () => {
      const pd='Pec Deck / Fly Machine', rd='Pec Fly / Rear Delt (Rear)', combo='Rear Delt / Pec Fly Machine';
      const live=(split)=>{ const k=liveReset(split); S.weekFocus='general'; buildTodayWorkout(); return [k,GS(k)]; };
      const avail=n=>isExerciseAvailable(n,getActiveGym().equipment);
      // R5-1: the automatic partner never takes a name an earlier reset will restore.
      let [k,g]=live('pull'); const crf='Cable Reverse Fly (Bilateral)';
      check(avail(crf)&&isPairSubstitute(rd,crf),'fixture: '+crf+' unavailable');
      addExerciseToToday(crf); const ci=names(g).indexOf(crf); check(ci>=0,'fixture: library add failed');
      doSwap(ci,'Dumbbell Front Raise','Shoulders'); check(names(g)[ci]==='Dumbbell Front Raise','fixture: front-raise swap');
      doSwap(names(g).indexOf(pd),'Dumbbell Lateral Raises','Shoulders');
      check(!names(g).includes(crf),'partner pick took a reserved original: '+names(g));
      undoSwap(ci); check(names(g)[ci]===crf&&!names(g).filter((n,i,a)=>a.indexOf(n)!==i).length,'earlier reset blocked: '+names(g));
      // R5-2: a combined listing is refused while either mode is reserved; undo sees an old combined card.
      [k,g]=live('pull'); doSwap(names(g).indexOf(pd),'Dumbbell Lateral Raises','Shoulders'); const s2=names(g).join('|');
      check(_reservedFor(g,k,combo)===pd||_reservedFor(g,k,combo)===rd,'combined listing not reserved');
      addExerciseToToday(combo); check(names(g).join('|')===s2,'combined listing added: '+names(g));
      [k,g]=live('pull'); const a2=names(g).indexOf(pd); doSwap(a2,'Dumbbell Lateral Raises','Shoulders');
      g.exList.push({n:combo,t:'',sets:3,reps:12,rest:60,p:2,added:true}); g.exercises[g.exList.length-1]={sets:[]}; g.exOrder.push(g.exList.length-1);
      const s3=names(g).join('|'); undoSwap(a2); check(names(g).join('|')===s3,'undo restored modes beside a combined card: '+names(g));
      // R5-3 / R5-4: chest-fly names.
      for(const n of ['TRX W-Fly','TRX T-Fly','TRX Y-Fly','Reverse Pec Deck','Incline Dumbbell Press','Seated Cable Row']) check(!isPairSubstitute(pd,n),n+' accepted as a chest fly');
      for(const n of ['Cable Pec Fly (Bench Press Angle)','Dumbbell Chest Fly','Cable Incline Fly','Single-Arm Cable Crossover']) check(isPairSubstitute(pd,n),n+' refused as a chest fly');
      // R5-5: fewer than three work sets never promise load.
      const le='Leg Extension Machine';
      check(/3\+ work sets/.test(loadProgressCaption(le,100,'general',12,2))&&!/add weight/.test(loadProgressCaption(le,100,'general',12,2)),'2-set caption: '+loadProgressCaption(le,100,'general',12,2));
      check(/add weight/.test(loadProgressCaption(le,100,'general',12,3)),'3-set caption: '+loadProgressCaption(le,100,'general',12,3));
      [k,g]=live('lower'); const li=names(g).indexOf(le); check(li>=0,'fixture: lower lacks '+le); if(li>=0){
        const wk=()=>g.exercises[li].sets.map((s,i)=>i).filter(i=>isStraightWorkSet(g.exercises[li].sets[i]));
        while(wk().length>2) removeExtraSet(li,wk().pop()); buildTodayWorkout();
        const aim=(document.querySelector('#exCard_'+li+' .sugg-aim')||{}).textContent||'';
        check(/3\+ work sets/.test(aim)&&!/add weight/.test(aim),'2-set card: '+aim); }
    });
    test('Codex round 6: combined listing add, manual supersets on pairs, coarse-stack aim', () => {
      const pd='Pec Deck / Fly Machine', rd='Pec Fly / Rear Delt (Rear)', combo='Rear Delt / Pec Fly Machine';
      const live=(split)=>{ const k=liveReset(split); S.weekFocus='general'; buildTodayWorkout(); return [k,GS(k)]; };
      const adjacent=g=>{ const a=names(g).indexOf(pd), b=names(g).indexOf(rd); return a>=0&&b>=0&&Math.abs(g.exOrder.indexOf(a)-g.exOrder.indexOf(b))===1; };
      // R6-1: adding the combined listing to a started workout never adds a third card.
      let [k,g]=live('pull'); Object.assign(g.exercises[0].sets[0],{weight:'100',reps:'10',done:true}); buildTodayWorkout();
      const n1=names(g).join('|'); addExerciseToToday(combo); check(names(g).join('|')===n1,'combined add duplicated: '+names(g));
      [k,g]=live('push'); Object.assign(g.exercises[0].sets[0],{weight:'100',reps:'10',done:true}); buildTodayWorkout();
      check(!names(g).includes(pd),'fixture: push already has the pec deck');
      addExerciseToToday(combo); buildTodayWorkout();
      check(!names(g).includes(combo)&&names(g).includes(pd)&&names(g).includes(rd)&&adjacent(g),'combined add on push: '+names(g));
      // R6-2: pair members are neither offered nor accepted as manual superset partners.
      [k,g]=live('pull'); const a=names(g).indexOf(pd), cu=g.exList.findIndex(e=>!machinePairOf(e.n)&&!isMainStrengthMovement(e.n));
      check(cu>=0,'fixture: no plain slot'); openLinkModal(cu);
      check(!/Pec Deck|Rear Delt \(Rear\)/.test(el('supersetLinkBody').innerHTML),'pair offered as a superset partner');
      closeModal('supersetLinkModal'); linkSuperset(cu,a); buildTodayWorkout();
      check(g.supersets[cu]==null&&g.supersets[a]==null&&adjacent(g),'manual link split the pair: '+JSON.stringify(g.supersets)+' '+g.exOrder);
      openLinkModal(a); check(/back to back/.test(el('supersetLinkBody').innerHTML),'pair card offered partners'); closeModal('supersetLinkModal');
      // R6-3: on a coarse stack the aim climbs toward the reps that earn the next setting.
      reset(); S.weekFocus='general'; const le='Leg Extension Machine', gym=getActiveGym(), keep=gym.loading;
      gym.loading=Object.assign({},keep,{[le]:{min:10,step:10,max:180}});
      const h=(reps,date)=>{ const x={...history(date,reps.map(n=>({...set(100,n),targetReps:12,repTop:12})),le),trainingFocus:'general'}; Object.assign(x.exercises[0],{targetReps:12,plannedWorkSets:3}); return x; };
      S.history=[h([12,12,12],'2026-09-29')]; let p=getProgression(le,10,3,1);
      check(p.weight===100&&p.reps===13,'aim after 3×12: '+JSON.stringify(p));
      S.history=[h([16,16,16],'2026-09-29')]; p=getProgression(le,10,3,1);
      check(p.weight===100&&p.reps===17,'aim after 3×16: '+JSON.stringify(p));
      S.history=[h([17,17,17],'2026-09-29')]; p=getProgression(le,10,3,1);
      check(p.weight===110,'17 did not earn the next setting: '+JSON.stringify(p));
      k=liveReset('lower'); S.weekFocus='general'; getActiveGym().loading=Object.assign({},keep,{[le]:{min:10,step:10,max:180}});
      S.history=[h([12,12,12],'2026-09-29')]; buildTodayWorkout(); g=GS(k); const li=names(g).indexOf(le);
      check(li>=0,'fixture: lower lacks '+le); if(li>=0){
        const aim=(document.querySelector('#exCard_'+li+' .sugg-aim')||{}).textContent||'', wk=g.exercises[li].sets.filter(isStraightWorkSet);
        check(/Aim: 13\+ reps/.test(aim)&&/17 on all sets/.test(aim),'card aim: '+aim);
        check(wk.length>=3&&wk.every(s=>Number(s.reps)===13),'prefilled reps: '+wk.map(s=>s.reps)); }
      getActiveGym().loading=keep;
    });
    test('Codex round 7: template links on pairs, combined Repeat Last, add beside a swap, above-range aims', () => {
      const pd='Pec Deck / Fly Machine', rd='Pec Fly / Rear Delt (Rear)';
      const live=(split)=>{ const k=liveReset(split); S.weekFocus='general'; buildTodayWorkout(); return [k,GS(k)]; };
      const adj=(g,a,b)=>{ const i=names(g).indexOf(a), j=names(g).indexOf(b); return i>=0&&j>=0&&Math.abs(g.exOrder.indexOf(i)-g.exOrder.indexOf(j))===1; };
      // R7-1: a template link on a pair movement is dropped; unrelated links stay.
      let k=liveReset('pull'); S.weekFocus='general';
      S.workoutTemplates=[{id:'t7',name:'Old',exercises:[{n:'Dumbbell Bicep Curls',t:'',sets:3,reps:10,rest:60,p:2},{n:'Cable Tricep Push-Down',t:'',sets:3,reps:10,rest:60,p:2},
        {n:rd,t:'',sets:3,reps:12,rest:60,p:2},{n:pd,t:'',sets:3,reps:12,rest:60,p:2},{n:'Lat Pull-Down Machine',t:'',sets:3,reps:10,rest:75,p:1},{n:'Leg Extension Machine',t:'',sets:3,reps:12,rest:60,p:2}],
        supersets:{0:3,3:0,4:5,5:4}}];
      applyWorkoutTemplate('t7'); let g=GS(k);
      check(g.supersets[0]==null&&g.supersets[3]==null&&g.supersets[4]===5&&g.supersets[5]===4,'template links: '+JSON.stringify(g.supersets));
      const seq=Array.from(document.querySelectorAll('#wContent .exrow')).map(e=>(g.exList[Number((e.id.match(/exCard_(\d+)/)||[])[1])]||{}).n);
      check(Math.abs(seq.indexOf(pd)-seq.indexOf(rd))===1,'template split the pair: '+seq.join(' > '));
      // R7-2: an old combined entry reuses the hip pair and doesn't prefill either movement.
      const ad='Seated Hip Adduction Machine', ab='Seated Hip Abduction Machine', hc='Hip Abductor / Adductor Machine';
      check(machinePairOf(hc)&&machinePairOf(hc).combined,'fixture: '+hc+' is not a combined listing');
      k=liveReset('lower'); S.weekFocus='general';
      S.history=[{...history('2026-09-29',[set(150,12),set(150,12),set(150,12)],hc),split:'lower'}]; S.sessions[k]={gym:{exercises:{},cardio:{},intensity:'full'}}; buildTodayWorkout(); g=GS(k);
      check(names(g).includes(ad)&&names(g).includes(ab),'fixture: lower lacks the hip pair: '+names(g));
      const before=names(g).join('|'), adW=JSON.stringify(g.exercises[names(g).indexOf(ad)].sets.map(s=>s.weight));
      Object.assign(g.exercises[0].sets[0],{weight:'135',reps:'8',done:true}); buildTodayWorkout();
      window.showConfirm=(m,cb)=>cb(); repeatLastSession();
      check(names(g).join('|')===before&&!names(g).includes(hc),'Repeat Last added a combined card: '+names(g));
      check(JSON.stringify(g.exercises[names(g).indexOf(ad)].sets.map(s=>s.weight))===adW,'combined load prefilled a mode');
      // R7-3: adding the combined listing next to an unrelated pending swap shows both modes.
      [k,g]=live('push'); const lr=names(g).findIndex(n=>/Lateral Raise/i.test(n)&&!/Cable/.test(n));
      check(lr>=0,'fixture: push lacks a lateral raise'); if(lr>=0){
        doSwap(lr,'Cable Lateral Raise','Shoulders'); check(names(g)[lr]==='Cable Lateral Raise','fixture: swap');
        addExerciseToToday('Rear Delt / Pec Fly Machine'); g=GS(k);
        check(names(g).includes(pd)&&names(g).includes(rd)&&adj(g,pd,rd)&&names(g)[lr]==='Cable Lateral Raise','add beside a swap: '+names(g)); }
      // R7-4: above-range aims come from the weakest set; hard or missed sessions hold.
      reset(); S.weekFocus='general'; const le='Leg Extension Machine', gym=getActiveGym(), keep=gym.loading;
      gym.loading=Object.assign({},keep,{[le]:{min:10,step:10,max:180}});
      const h=(reps,aim,rpe)=>{ const x={...history('2026-09-29',reps.map((n,i)=>({...set(100,n),targetReps:aim,repTop:12,...(rpe&&i===0?{rpe:rpe}:{})})),le),trainingFocus:'general'};
        Object.assign(x.exercises[0],{targetReps:aim,plannedWorkSets:3}); return x; };
      const aim=(reps,a,rpe)=>{ S.history=[h(reps,a,rpe)]; const p=getProgression(le,10,3,1); return p.weight+'×'+p.reps; };
      check(aim([13,12,15],12)==='100×13','13/12/15: '+aim([13,12,15],12));
      check(aim([14,14,14],14,9.5)==='100×14','14s at RPE 9.5: '+aim([14,14,14],14,9.5));
      check(aim([13,13,14],14)==='100×14','13/13/14 vs 14: '+aim([13,13,14],14));
      check(aim([10,10,10],12)==='100×12','in-range (8 → 10 → 12): '+aim([10,10,10],12));
      gym.loading=keep;
    });
    test('Codex round 8: legacy combined card on Repeat Last, hard session at the heaviest setting', () => {
      const ad='Seated Hip Adduction Machine', ab='Seated Hip Abduction Machine', hc='Hip Abductor / Adductor Machine';
      // R8-1: a started workout holding the old combined card keeps it and gets no mode cards.
      let k=liveReset('lower'); S.weekFocus='general';
      S.history=[{...history('2026-09-29',[set(150,12),set(150,12),set(150,12)],hc),split:'lower'}]; S.sessions[k]={gym:{exercises:{},cardio:{},intensity:'full'}}; buildTodayWorkout(); let g=GS(k);
      const lg=g.exList.findIndex(e=>e.n===ad||e.n===ab); check(lg>=0,'fixture: no hip mode');
      // Recreate a pre-update snapshot: one combined card with logged work, no mode cards.
      g.exList=g.exList.filter(e=>e.n!==ad&&e.n!==ab).concat([{n:hc,t:'',sets:3,reps:12,rest:60,p:3}]);
      g.exercises={}; g.exOrder=null; const ci=g.exList.length-1;
      g.exercises[ci]={sets:[{type:'wk',weight:'150',reps:'12',done:true},{type:'wk',weight:'',reps:'',done:false},{type:'wk',weight:'',reps:'',done:false}]};
      buildTodayWorkout(); const before=names(g).join('|');
      window.showConfirm=(m,cb)=>cb(); repeatLastSession();
      check(names(g).join('|')===before&&!names(g).includes(ad)&&!names(g).includes(ab),'Repeat Last added modes beside a legacy card: '+names(g));
      check(g.exercises[ci].sets[0].done&&g.exercises[ci].sets[0].weight==='150','legacy log changed');
      // R8-2: a hard session at the heaviest setting holds its reps.
      reset(); S.weekFocus='general'; const le='Leg Extension Machine', gym=getActiveGym(), keep=gym.loading;
      gym.loading=Object.assign({},keep,{[le]:{min:10,step:10,max:180}});
      const h=(rpe)=>{ const x={...history('2026-09-29',[14,14,14].map((n,i)=>({...set(180,n),targetReps:14,repTop:12,...(rpe&&i===0?{rpe:rpe}:{})})),le),trainingFocus:'general'};
        Object.assign(x.exercises[0],{targetReps:14,plannedWorkSets:3}); return x; };
      // Hard: hold 14. Not hard: one rep more (round 11, R11-2).
      for(const [rpe,want] of [[9.5,14],[0,15]]){ S.history=[h(rpe)]; const p=getProgression(le,10,3,1); check(p.weight===180&&p.reps===want,'at max, rpe '+rpe+': '+JSON.stringify(p)); }
      gym.loading=keep;
    });
    test('Codex round 9: library beside a legacy combined card, early finish at the heaviest setting', () => {
      const ad='Seated Hip Adduction Machine', ab='Seated Hip Abduction Machine', hc='Hip Abductor / Adductor Machine';
      // R9-1: a legacy combined card occupies its station for the library.
      let k=liveReset('lower'); S.weekFocus='general'; buildTodayWorkout(); let g=GS(k);
      g.exList=g.exList.filter(e=>e.n!==ad&&e.n!==ab).concat([{n:hc,t:'',sets:3,reps:12,rest:60,p:3}]);
      g.exercises={}; g.exOrder=null; const ci=g.exList.length-1;
      g.exercises[ci]={sets:[{type:'wk',weight:'150',reps:'12',done:true},{type:'wk',weight:'',reps:'',done:false},{type:'wk',weight:'',reps:'',done:false}]};
      buildTodayWorkout(); const before=names(g).join('|');
      addExerciseToToday(ad); addExerciseToToday(ab);
      check(names(g).join('|')===before&&g.exercises[ci].sets[0].done,'library added a mode beside a legacy card: '+names(g));
      // R9-2: an early finish above the range at the heaviest setting keeps the reps.
      reset(); S.weekFocus='general'; const le='Leg Extension Machine', gym=getActiveGym(), keep=gym.loading;
      gym.loading=Object.assign({},keep,{[le]:{min:10,step:10,max:180}});
      for(const rpe of [9.5,0]){
        const sets=[14,14,14].map((n,i)=>({...set(180,n),targetReps:14,repTop:12,...(rpe&&i===0?{rpe:rpe}:{})})).concat([{...set(180,14),done:false,targetReps:14,repTop:12}]);
        const x={...history('2026-09-29',sets,le),trainingFocus:'general'}; Object.assign(x.exercises[0],{targetReps:14,plannedWorkSets:4});
        S.history=[x]; const p=getProgression(le,10,4,1); check(p.weight===180&&p.reps===14,'early finish at max, rpe '+rpe+': '+JSON.stringify(p));
      }
      gym.loading=keep;
    });
    test('Codex round 10: swaps beside a legacy combined card, early finish below an over-10% step', () => {
      const pd='Pec Deck / Fly Machine', rd='Pec Fly / Rear Delt (Rear)', combo='Rear Delt / Pec Fly Machine';
      // R10-1: a logged legacy combined card keeps its station from swaps on other cards.
      let k=liveReset('upper'); S.weekFocus='general'; buildTodayWorkout(); let g=GS(k);
      const other=g.exList.findIndex(e=>!machinePairOf(e.n)&&!isMainStrengthMovement(e.n)&&getExType(e.n)!=='bodyweight');
      check(other>=0,'fixture: no plain slot');
      g.exList=g.exList.filter(e=>!machinePairOf(e.n)).concat([{n:combo,t:'',sets:3,reps:12,rest:60,p:3}]);
      g.exercises={}; g.exOrder=null; const ci=g.exList.length-1, oi=g.exList.findIndex(e=>!machinePairOf(e.n)&&!isMainStrengthMovement(e.n)&&getExType(e.n)!=='bodyweight');
      g.exercises[ci]={sets:[{type:'wk',weight:'90',reps:'12',done:true},{type:'wk',weight:'',reps:'',done:false},{type:'wk',weight:'',reps:'',done:false}]};
      buildTodayWorkout(); const before=names(g).join('|');
      openSwap(oi,g.exList[oi].n); const offered=(el('swapList')._list||[]).map(e=>e.n); closeModal('swapModal');
      check(!offered.includes(pd)&&!offered.includes(rd),'swap offered a mode beside a legacy card');
      doSwap(oi,pd,'Chest'); doSwap(oi,combo,'Chest');
      check(names(g).join('|')===before&&g.exercises[ci].sets[0].done,'swap added a mode beside a legacy card: '+names(g));
      // R10-2: an early finish holds above-range reps when the next setting is over the 10% cap.
      reset(); S.weekFocus='general'; const le='Leg Extension Machine', gym=getActiveGym(), keep=gym.loading;
      gym.loading=Object.assign({},keep,{[le]:{min:10,step:10,max:180}});
      const sets=[14,14,14].map(n=>({...set(50,n),targetReps:14,repTop:12})).concat([{...set(50,14),done:false,targetReps:14,repTop:12}]);
      const x={...history('2026-09-29',sets,le),trainingFocus:'general'}; Object.assign(x.exercises[0],{targetReps:14,plannedWorkSets:4});
      S.history=[x]; let p=getProgression(le,10,4,1); check(p.weight===50&&p.reps===14,'early finish at 50: '+JSON.stringify(p));
      S.history=[{...x,exercises:[{...x.exercises[0],sets:sets.map((s,i)=>i===0?{...s,rpe:9.5}:s).slice(0,3)}]}]; p=getProgression(le,10,3,1);
      check(p.weight===50&&p.reps===14,'hard full session at 50: '+JSON.stringify(p));
      gym.loading=keep;
    });
    test('Codex round 11: combined original pending reset, reps climb when no weight step fits', () => {
      const pd='Pec Deck / Fly Machine', rd='Pec Fly / Rear Delt (Rear)', combo='Rear Delt / Pec Fly Machine';
      // R11-1: a combined card waiting to be restored holds both modes; reset never makes three cards.
      let k=liveReset('upper'); S.weekFocus='general'; buildTodayWorkout(); let g=GS(k);
      g.exList=g.exList.filter(e=>!machinePairOf(e.n)).concat([{n:combo,t:'',sets:3,reps:12,rest:60,p:3}]);
      g.exercises={}; g.exOrder=null; const ci=g.exList.length-1;
      Object.assign((g.exercises[0]={sets:[{type:'wk',weight:'100',reps:'8',done:true}]}).sets[0],{});
      buildTodayWorkout();
      const dest=['Dumbbell Chest Fly','Cable Chest Fly (High)','Incline Dumbbell Press','Push-Ups'].find(n=>!names(g).includes(n)&&isExerciseAvailable(n,getActiveGym().equipment));
      doSwap(ci,dest,'Chest'); check(names(g)[ci]===dest,'fixture: combined card not swapped: '+names(g));
      addExerciseToToday(pd); check(!names(g).includes(pd)&&!names(g).includes(rd),'mode added while the combined card is pending reset: '+names(g));
      // Older data that already holds a mode: reset refuses rather than restore beside it.
      g.exList.push({n:pd,t:'Chest',sets:3,reps:12,rest:60,p:2,added:true}); g.exercises[g.exList.length-1]={sets:[]}; g.exOrder&&g.exOrder.push(g.exList.length-1);
      const pre=names(g).join('|'); undoSwap(ci); check(names(g).join('|')===pre&&!names(g).includes(combo),'reset restored the combined card beside a mode: '+names(g));
      // R11-2: complete, not-hard sessions add a rep when no heavier setting can be earned.
      reset(); S.weekFocus='general'; const le='Leg Extension Machine', gym=getActiveGym(), keep=gym.loading;
      gym.loading=Object.assign({},keep,{[le]:{min:10,step:10,max:180}});
      const h=(w,reps)=>{ const x={...history('2026-09-29',reps.map(n=>({...set(w,n),targetReps:reps[0],repTop:12})),le),trainingFocus:'general'}; Object.assign(x.exercises[0],{targetReps:reps[0],plannedWorkSets:3}); return x; };
      for(const [w,r,want] of [[50,12,13],[50,14,15],[180,12,13],[100,12,13],[50,20,20]]){ S.history=[h(w,[r,r,r])]; const p=getProgression(le,10,3,1);
        check(p.weight===w&&p.reps===want,w+'×'+r+': '+JSON.stringify(p)); }
      gym.loading=keep;
    });
    test('Codex round 12: Repeat Last beside a live combined card, caption at the rep ceiling', () => {
      const ad='Seated Hip Adduction Machine', ab='Seated Hip Abduction Machine', hc='Hip Abductor / Adductor Machine';
      // R12-1: separate-mode history entries are skipped while a combined card holds the station.
      let k=liveReset('lower'); S.weekFocus='general';
      S.history=[{...history('2026-09-29',[set(90,12),set(90,12),set(90,12)],ad),split:'lower'}];
      S.history[0].exercises.push({name:ab,sets:[set(80,12),set(80,12),set(80,12)]});
      buildTodayWorkout(); let g=GS(k);
      g.exList=g.exList.filter(e=>e.n!==ad&&e.n!==ab).concat([{n:hc,t:'',sets:3,reps:12,rest:60,p:3}]);
      g.exercises={}; g.exOrder=null; const ci=g.exList.length-1;
      g.exercises[ci]={sets:[{type:'wk',weight:'150',reps:'12',done:true},{type:'wk',weight:'',reps:'',done:false},{type:'wk',weight:'',reps:'',done:false}]};
      buildTodayWorkout(); const before=names(g).join('|');
      window.showConfirm=(m,cb)=>cb(); repeatLastSession();
      check(names(g).join('|')===before&&g.exercises[ci].sets[0].done,'Repeat Last added modes beside a live combined card: '+names(g));
      // R12-2: at the automatic rep ceiling the caption says the aim holds.
      reset(); S.weekFocus='general'; const le='Leg Extension Machine', gym=getActiveGym(), keep=gym.loading;
      gym.loading=Object.assign({},keep,{[le]:{min:10,step:10,max:180}});
      for(const w of [180,50]){
        const below=loadProgressCaption(le,w,'general',12,3,15), at=loadProgressCaption(le,w,'general',12,3,20);
        check(/keep adding reps/.test(below)&&!/holds/.test(below),w+' below ceiling: '+below);
        check(/automatic progression holds at 20 reps/.test(at)&&!/keep adding/.test(at),w+' at ceiling: '+at);
      }
      gym.loading=keep;
    });
    test('Codex round 13: Repeat Last keeps edited set counts, re-plan keeps a logged combined card', () => {
      const ad='Seated Hip Adduction Machine', ab='Seated Hip Abduction Machine', hc='Hip Abductor / Adductor Machine';
      // R13-1: a one-set edit survives Repeat Last.
      let k=liveReset('upper'); S.weekFocus='general'; buildTodayWorkout(); let g=GS(k);
      const bi=g.exList.findIndex(e=>isMainStrengthMovement(e.n)&&getExType(e.n)!=='bodyweight'); check(bi>=0,'fixture: no main lift');
      const bn=g.exList[bi].n;
      S.history=[{...history('2026-09-29',[set(135,8),set(135,8),set(135,8)],bn),split:getEffTpl(k)}];
      const wk=()=>g.exercises[bi].sets.map((s,i)=>i).filter(i=>isStraightWorkSet(g.exercises[bi].sets[i]));
      while(wk().length>1) removeExtraSet(bi,wk().pop()); buildTodayWorkout();
      check(wk().length===1,'fixture: removal');
      window.showConfirm=(m,cb)=>cb(); repeatLastSession();
      check(wk().length===1&&g.exercises[bi].sets[wk()[0]].weight==='135','Repeat Last restored removed sets: '+wk().length);
      // R13-2: a length change keeps the logged combined card and adds no mode cards.
      k=liveReset('lower'); S.weekFocus='general'; buildTodayWorkout(); g=GS(k);
      g.exList=g.exList.filter(e=>e.n!==ad&&e.n!==ab).concat([{n:hc,t:'',sets:3,reps:12,rest:60,p:3}]);
      g.exercises={}; g.exOrder=null; const ci=g.exList.length-1;
      g.exercises[ci]={sets:[{type:'wk',weight:'150',reps:'12',done:true},{type:'wk',weight:'',reps:'',done:false},{type:'wk',weight:'',reps:'',done:false}]};
      buildTodayWorkout(); g.intensity='full'; buildTodayWorkout(); g=GS(k);
      const hi=names(g).indexOf(hc);
      check(hi>=0&&!names(g).includes(ad)&&!names(g).includes(ab),'re-plan scheduled modes beside a logged combined card: '+names(g));
      check(hi>=0&&!g.exList[hi].carried&&g.exercises[hi].sets.some(s=>s.done&&s.weight==='150'),'combined card or its log lost: '+JSON.stringify(g.exList[hi]));
    });
    test('the workout picked in the switcher is highlighted green', () => {
      const k=liveReset('upper'); vDate=new Date(); vDate.setHours(12,0,0,0); S.dayConfig={}; S.dayConfig[dKey(vDate)]={type:'gym',split:'upper'}; buildTodayWorkout();
      const confirm=showConfirm; showConfirm=()=>{}; openSplitSwitcher();
      const opt=Array.from(document.querySelectorAll('#splitSwitcherList .split-opt')).find(o=>!o.classList.contains('selected'));
      opt.click(); const css=getComputedStyle(opt).borderTopColor;
      check(opt.classList.contains('selected')&&document.querySelectorAll('#splitSwitcherList .split-opt.selected').length===1,'tapped workout not selected');
      check(/34, 197, 94/.test(css),'selected border not green: '+css);
      showConfirm=confirm; closeModal('splitSwitcherModal');
    });
    test('automatic progression needs all planned ceiling sets and uses focus-sized loadable steps', () => {
      reset();const name='Bench Press (Barbell)';
      S.history=[history('2026-09-29',[set(100,12),set(100,12),set(100,12)])];
      S.history[0].exercises[0].plannedWorkSets=4;S.weekFocus='muscle';
      check(getProgression(name,9,4,1).weight===100,'three of four sets increased load');
      S.history[0].exercises[0].sets.push(set(100,12));
      check(getProgression(name,9,4,1).weight===105,'successful lift did not increase');
      getActiveGym().loading={'Cable Low Row':{min:5,max:120,step:2.5}};
      check(nextProgressionWeight('Cable Low Row',100,'endurance')===105,'endurance increment');
      check(nextProgressionWeight('Cable Low Row',100,'power')===105,'strength increment');
      check(nextProgressionWeight('Cable Low Row',120,'power')===120,'stack cap');
    });
    test('bodyweight adds two reps after meeting every target and up to five after easy sets', () => {
      reset();const name='Pull-Ups';S.weekFocus='muscle';
      const rows=[set(0,5),set(0,5),set(0,4)];
      S.history=[history('2026-09-29',rows,name)];
      Object.assign(S.history[0].exercises[0],{targetReps:5,plannedWorkSets:3});
      check(getProgression(name,5,3,1).reps===4,'missed target earned an increase');
      rows[2].reps='5';
      check(getProgression(name,5,3,1).reps===7,'bodyweight did not add two reps');
      const easy=Array.from({length:3},()=>({...set(0,25),rpe:7,targetReps:25}));
      S.history.push(history('2026-09-30',easy,'Push-Ups'));
      check(getProgression('Push-Ups',12,3,1).reps===30,'easy push-ups did not add five reps');
      rows[2].done=false;
      check(getProgression(name,5,3,1).reps===5,'unchecked set earned an increase');
    });
    test('specialized workouts and gym stations are selectable, and gym variation uses past history only', () => {
      const k=liveReset('pull'),gym=getActiveGym();buildTodayWorkout();
      openSplitSwitcher();
      for(const t of ['Workouts by program','Push / Pull / Legs','Upper / Lower','Full Body','Add-on days']) check(el('splitSwitcherList').textContent.includes(t),'Today picker missing '+t);
      openDayModal(k);
      check(el('splitGrid').textContent.includes('Workouts by program')&&el('splitGrid').textContent.includes('Add-on days'),'Plan group headings missing');
      for(const [name,gear] of [['Dips','Dip Station / Parallel Bars'],['Pull-Ups','Pull-Up Bar'],['Decline Bench Sit-Up','Decline Bench']]){
        check(gym.equipment.includes(gear)&&isExerciseAvailable(name,[gear])&&!isExerciseAvailable(name,[]),name+' does not require its station');
      }
      const lift=(tpl)=>_buildSplitPool(tpl,gym)[0].n;
      check(lift('pull')==='Lat Pull-Down Machine','unexpected first pull day');
      const earlier=new Date(vDate); earlier.setDate(earlier.getDate()-1);
      S.history=[history(dKey(earlier),[set(100,12)],'Lat Pull-Down Machine')];
      check(lift('pull')==='Lat Pull-Down Machine','an unused station displaced the main pulldown');
      check(sharesEquipment('Lat Pull-Down Machine','Single-Arm Lat Pull-Down'),'same station not recognized');
      check(_buildSplitPool('chest',gym).some(e=>e.n==='Dips'),'dip station missing from chest workout');
      check(_buildSplitPool('core',gym).some(e=>e.n==='Decline Bench Sit-Up'),'decline bench missing from core workout');
      S.history=[history(k,[set(100,12)],'Lat Pull-Down Machine')];
      check(lift('pull')==='Lat Pull-Down Machine','same-day history changed selection');
    });
    test('equipment filters show variations and distinct muscle targets across the catalog', () => {
      reset();
      const cases=[
        ['Lat Pull-Down Machine',['Lat Pull-Down Machine','Single-Arm Lat Pull-Down','Neutral-Grip Lat Pull-Down']],
        ['Rear Delt / Pec Fly Machine',['Pec Deck / Fly Machine','Pec Fly / Rear Delt (Rear)']],
        ['Plate-Loaded Leg Press',['High Foot Placement Press','Low Foot Placement Press','Leg Press Calf Raise']],
        ['Smith Machine',['Smith Machine Squat','Smith Machine Bench Press','Smith Machine Hip Thrust']],
        ['Dumbbells (5-75 lbs)',['Dumbbell Shoulder Press','Dumbbell Reverse Lunge','Dumbbell Bicep Curls']],
        ['Cable Crossover Machine',['Cable Chest Fly (Low to High)','Cable Face Pull','Cable Pallof Press','Cable Glute Kickback']],
        ['Dip Station / Parallel Bars',['Chest Dip (Forward Lean)','Tricep Dip']],
        ['Pull-Up Bar',['Pull-Ups','Hanging Knee Raise','Hanging Leg Raise']],
        ['Decline Bench',['Decline Bench Sit-Up','Weighted Decline Crunch']],
        ['Hip Abductor / Adductor Machine',['Seated Hip Adduction Machine','Seated Hip Abduction Machine']],
        ['TRX Suspension Trainer',['TRX Row','TRX Chest Press','TRX Hamstring Curl']],
        ['GMWD Chest Press Machine',['GMWD Chest Press (Flat)','GMWD Shoulder Press']],
        ['Treadmill',['Incline Walk','Reverse Treadmill Walk']]
      ];
      buildEquipmentPage();
      const row=Array.from(el('equipContent').querySelectorAll('.eq-variants-btn')).find(b=>decodeURIComponent(b.dataset.exname)==='Lat Pull-Down Machine');
      check(row,'equipment row has no exercise button');row.click();
      check(el('exLibEquipment').value==='Lat Pull-Down Machine','equipment button did not scope the library');
      const catalog=EQUIPMENT_CATALOGUE.flatMap(section=>section.items.map(e=>e.n));
      const filter=Array.from(el('exLibEquipment').options,x=>x.value);
      check(catalog.every(name=>filter.includes(name)),'equipment omitted from filter');
      const library=allLibraryExercises();
      const uncovered=catalog.filter(name=>name!=='Weight Storage Tree'&&
        !library.some(e=>exerciseUsesEquipment(e.n,name))&&!equipmentGuideExercises(name).length);
      check(uncovered.length===0,'equipment has no linked exercise or guide: '+uncovered.join(', '));
      for(const [equipment,exercises] of cases){
        el('exLibEquipment').value=equipment;
        el('exLibEquipment').dispatchEvent(new Event('change'));
        const result=el('exLibList').textContent;
        check(exercises.every(name=>result.includes(name)),equipment+' missing '+exercises.filter(name=>!result.includes(name)).join(', '));
      }
      check(!exerciseUsesEquipment('Tricep Dip','Dip Belt (Weighted)'),'belt matched as a dip station');
      check(!exerciseUsesEquipment('Cable Chest Fly (Low to High)','Cable Low Row'),'dedicated low row matched a cable fly');
    });
    test('same equipment swaps expose cross-muscle variations while busy swaps stay in the target group', () => {
      const k=liveReset('pull');buildTodayWorkout();
      const g=GS(k), i=g.exList.findIndex(e=>e.n==='Lat Pull-Down Machine');
      check(i>=0,'pulldown fixture missing');
      const excluded=new Set(g.exList.map(e=>e.n));
      const availableBarMove=ELIB.back.find(e=>/pull-up|chin-up/i.test(e.n)&&!excluded.has(e.n)&&isExerciseAvailable(e.n,getActiveGym().equipment)&&!sharesEquipment(e.n,'Lat Pull-Down Machine'));
      check(availableBarMove,'different-station fixture missing');
      openSwap(i,'Lat Pull-Down Machine');
      const list=el('swapList');
      const shown=(name)=>Array.from(list.querySelectorAll('.sopt[data-n]')).some(row=>list._list[Number(row.dataset.n)].n===name);
      check(shown('Single-Arm Lat Pull-Down'),'same-muscle variant missing');
      document.querySelector('#swapScope button:last-child').click();
      check(shown('Single-Arm Lat Pull-Down')&&!shown(availableBarMove.n),'same-equipment filter wrong');
      toggleSwapBusyFilter();
      check(!shown('Single-Arm Lat Pull-Down')&&shown(availableBarMove.n),'busy filter did not switch back to same-muscle alternatives');
      openSwap(i,'Pec Deck / Fly Machine');
      document.querySelector('#swapScope button:last-child').click();
      check(list._list.some(e=>e.n==='Pec Fly / Rear Delt (Rear)'&&e.sameStation&&e.g==='shoulders')||g.exList.some(e=>e.n==='Pec Fly / Rear Delt (Rear)'),'rear-delt variation missing');
      openSwap(i,'Plate-Loaded Leg Press');
      document.querySelector('#swapScope button:last-child').click();
      for(const [name,group] of [['High Foot Placement Press','glutes'],['Low Foot Placement Press','quads'],['Leg Press Calf Raise','calves']]){
        check(list._list.some(e=>e.n===name&&e.sameStation&&e.g===group),name+' missing from station or wrong muscle');
      }
      openSwap(i,'Dips');
      document.querySelector('#swapScope button:last-child').click();
      check(list._list.some(e=>e.n==='Tricep Dip'&&e.sameStation&&e.g==='triceps'),'triceps dip missing');
    });
    test('the workout planner rotates catalog variations in the same muscle slot', () => {
      liveReset('push');
      const gym=getActiveGym(), previous=new Date(vDate);previous.setDate(previous.getDate()-1);
      const lift='Dumbbell Lateral Raises';
      const older=new Date(previous);older.setDate(older.getDate()-3);
      const other='Cable Lateral Raise';
      S.history=[history(dKey(previous),[set(15,12)],lift)];
      check(_buildSplitPool('push',gym).some(e=>e._src==='tpl'&&e.n===lift),'unused shoulder variation displaced a good fit');
      S.history.push(history(dKey(older),[set(15,12)],'Dumbbell Front Raise'));
      check(_buildSplitPool('push',gym).some(e=>e._src==='tpl'&&e.n===lift),'front-delt raise displaced the side-delt slot');
      S.history.push(history(dKey(older),[set(15,12)],other));
      const pool=selectWorkoutForDuration(WTPL.push.exercises,'full',FOCUS_META.general,{},'push',gym).exercises;
      check(pool.some(e=>e.n===other),'familiar shoulder variation did not rotate');
      check(_buildSplitPool('quads',gym).some(e=>e.n==='Low Foot Placement Press'),'quad emphasis absent from quad workout');
      check(_buildSplitPool('glutes',gym).some(e=>e.n==='High Foot Placement Press'),'glute emphasis absent from glute workout');
      check(_buildSplitPool('calves',gym).some(e=>e.n==='Leg Press Calf Raise'),'calf emphasis absent from calf workout');
      check(getLastExSession('Single-Arm Lat Pull-Down')===null,'unlogged variant inherited another lift history');
    });
    test('movement families nest standard choices and variations across the exercise catalog', () => {
      reset();const library=allLibraryExercises();
      const examples=[
        ['Chest Press Machine',['Chest Press Machine','Single-Arm Chest Press Machine','Wide-Grip Chest Press Machine','Close-Grip Chest Press Machine']],
        ['Lat Pull-Down Machine',['Lat Pull-Down Machine','Single-Arm Lat Pull-Down','Neutral-Grip Lat Pull-Down']],
        ['Plate-Loaded Leg Press',['Plate-Loaded Leg Press','High Foot Placement Press','Leg Press Calf Raise']],
        ['Smith Machine Squat',['Smith Machine Squat','Smith Machine Front Squat','Smith Machine Box Squat']],
        ['Smith Machine Bench Press',['Smith Machine Bench Press','Smith Machine Incline Press','Smith Machine Reverse-Grip Bench Press']],
        ['Pec Deck / Fly Machine',['Pec Deck / Fly Machine','Single-Arm Pec Deck Fly','Pec Fly / Rear Delt (Rear)']],
        ['Cable Low Row',['Cable Low Row','Single-Arm Seated Cable Row','Rope Seated Cable Row']],
        ['Cable Chest Fly',['Cable Chest Fly (High to Low)','Cable Chest Fly (Low to High)']],
        ['Leg Extension Machine',['Leg Extension Machine','Single-Leg Leg Extension','Toes-Out Leg Extension']],
        ['Dips',['Dips','Chest Dip (Forward Lean)','Tricep Dip']],
        ['Pull-Ups',['Pull-Ups','Chin-Ups','Neutral-Grip Pull-Up']],
        ['Push-Ups',['Push-Ups','Diamond Push-Up','Wide Push-Up']],
        ['Barbell Back Squat',['Barbell Back Squat','Barbell Pause Squat']],
        ['Dumbbell Bicep Curls',['Dumbbell Bicep Curls','Incline Dumbbell Curl']],
        ['TRX Row',['TRX Row','TRX Single-Arm Row']]
      ];
      const grouped=groupExerciseChoices(library);
      check(grouped.flatMap(g=>g.items).length===library.length,'catalog lost options');
      for(const [parent,children] of examples){
        const family=grouped.find(g=>g.name===parent);
        check(family&&children.every(name=>family.items.some(e=>e.n===name)),parent+' has an ungrouped variation');
      }
      openExerciseLibrary('browse','all','Plate-Loaded Leg Press');
      const family=Array.from(el('exLibList').querySelectorAll('details')).find(x=>x.querySelector('summary').textContent.includes('Plate-Loaded Leg Press'));
      check(family&&!family.open,'leg press variations should start collapsed');
      check(family.querySelector('.exlib-info[data-n="'+encodeURIComponent('Leg Press Calf Raise')+'"]'),'calf variation escaped the leg press parent');
      openExerciseLibrary('browse','all','Treadmill');
      check(el('exLibList').querySelector('details')?.textContent.includes('Reverse Treadmill Walk'),'cardio modes are not nested');
    });
    test('expand and search exercise variations, then save the chosen identity', () => {
      const k=liveReset('push');buildTodayWorkout();const gym=GS(k);
      const i=gym.exList.findIndex(e=>e.n==='Bench Press (Barbell)');
      check(i>=0,'fixture missing barbell bench');
      openSwap(i,gym.exList[i].n);
      const list=el('swapList');
      const chest=()=>Array.from(list.querySelectorAll('.movement-family')).find(x=>x.querySelector('.movement-family-title').textContent==='Chest Press Machine');
      const variant='Single-Arm Chest Press Machine';
      const swap=()=>Array.from(list.querySelectorAll('.sopt[data-n]')).find(x=>list._list[Number(x.dataset.n)].n===variant);
      check(chest()&&!chest().open&&swap().closest('details')===chest(),'single-arm press is not under a collapsed chest press');
      check(chest().querySelector('.sname').textContent==='Standard','standard press is not the first option');
      chest().querySelector('summary').click();
      check(chest().open,'chest press could not expand');
      el('swapFilter').value='single-arm chest';
      el('swapFilter').dispatchEvent(new Event('input'));
      check(chest().open&&swap().closest('details')===chest(),'search did not open the matching parent');
      swap().click();
      check(gym.exList[i].n===variant,'swap saved the family name');
      gym.exercises[i].sets[0].done=true;
      doSaveWorkout(3,'');
      check(S.history.find(h=>h.date===k).exercises.some(e=>e.name===variant&&e.sets[0].done),'logged variation lost its identity');
    });
    test('workout pickers group workouts by program, the focus\'s program first', () => {
      const k=liveReset('lower');S.weekFocus='muscle';S.setup.gymDays=[1,2,3,4,5];buildTodayWorkout();openSplitSwitcher();
      const fams=Array.from(el('splitSwitcherList').querySelectorAll('details.split-family'));
      check(fams[0]&&fams[0].querySelector('summary').textContent.includes('Push / Pull / Legs')&&fams[0].open,'recommended program not first and open');
      check(fams[0].textContent.includes('Legs'),'PPL lower day not labelled Legs');
      check(fams.some(f=>f.querySelector('summary').textContent.includes('Add-on days')),'add-on days missing');
      check(!el('splitSwitcherList').textContent.includes('Quads & Calves'),'retired single-muscle day still listed');
      check(el('splitSwitcherList').textContent.includes('in your program'),'program recommendation missing');
      closeModal('splitSwitcherModal');
      openDayModal(k);
      const add=Array.from(el('splitGrid').querySelectorAll('details')).find(x=>x.querySelector('summary').textContent.includes('Add-on days'));
      add.querySelector('summary').click();
      add.querySelector('button[onclick*="glutes"]').click();
      check(mDaySplit==='glutes'&&el('splitGrid').querySelector('details[open] button.active'),'Plan did not keep the selected add-on open');
      saveDayConfig();
      check(getEffTpl(k)==='glutes','add-on workout did not save');
      S.dayConfig[k].split='quads';openDayModal(k);
      check(el('splitGrid').querySelector('button.active[onclick*="quads"]'),'a legacy single-muscle day is hidden while selected');
      closeModal('dayModal');
      S.weekFocus='tone';S.dayConfig={};S.dayConfig[k]={type:'gym'};S.prefs.autoRotateSplits=false;
      const fut=addDaysK(k,1);S.dayConfig[fut]={type:'gym',split:'arms'};buildWeekFocusRow();
      check(el('planProgramCard').textContent.includes('Upper / Lower'),'Plan program card missing');
      applyRecommendedProgram();
      check(S.prefs.autoRotateSplits===true&&!S.dayConfig[fut].split&&S.dayConfig[fut].type==='gym','Follow program did not clear the upcoming manual split');
    });
    test('chest and core is selectable for Gym and Home with independent targets', () => {
      const k=liveReset('fullbody');
      buildWeekFocusRow();check(!el('weekFocusRow').querySelector('[onclick*="chestcore"]'),'Chest & Core offered as a gym focus');
      const gymFocus=S.weekFocus;setWeeklyFocus('chestcore');
      check(S.weekFocus===gymFocus&&S.homeFocus==='chestcore','Home-only focus became the gym focus');
      check(getWorkoutFocus(k)===gymFocus&&GS(k).trainingFocus!=='chestcore','gym day took the Home focus');
      setWeeklyFocus('general');delete S.homeFocus;switchMode('home');
      el('swapWorkoutBanner').querySelector('button[onclick*="hchestcore"]').click();
      const select=el('swapWorkoutBanner').querySelector('[aria-label="Home focus"]');
      select.value='chestcore';select.dispatchEvent(new Event('change'));
      check(getWorkoutFocus(k)==='chestcore'&&S.weekFocus==='general','Home focus affected Gym');
      check(GS(k).split==='hchestcore'&&GS(k).trainingFocus==='chestcore','Home session metadata');
      check(GS(k).exList.some(e=>getMG(e.n)==='chest')&&GS(k).exList.some(e=>getMG(e.n)==='core'),'home chest or core missing');
      check(GS(k).exList.every(e=>isExerciseAvailable(e.n,getHomeEquipment())),'unavailable Home equipment');
      el('swapWorkoutBanner').querySelector('button[onclick*="openFocusModal"]').click();
      check(el('focusDetailModal').textContent.includes('Localized fat loss review'),'Home focus details missing research links');
      closeModal('focusDetailModal');
      const first=GS(k).exercises[0].sets[0];first.done=true;
      doSaveWorkout(3,'');
      check(S.history.some(h=>h.type==='home'&&h.trainingFocus==='chestcore'&&h.split==='hchestcore'),'Home focus history lost');
      switchMode('gym');
      check(getWorkoutFocus(k)==='general','Gym focus did not remain independent');
    });
    test('known focus anchors lead even after recent use and alternatives require fit', () => {
      const k=liveReset('chest'), gym=getActiveGym(), prev=new Date(vDate);prev.setDate(prev.getDate()-1);
      S.history=[history(dKey(prev),[set(100,10)]),history(dKey(prev),[set(80,10)],'Chest Press Machine')];
      for(const f of Object.keys(FOCUS_META)) for(const intensity of ['quick','standard','full']){
        S.weekFocus=f;
        const result=selectWorkoutForDuration(WTPL.chest.exercises,intensity,FOCUS_META[f],{},'chest',gym);
        check(result.exercises[0]?.n==='Bench Press (Barbell)',f+'/'+intensity+' displaced bench');
        check(result.exercises.every(e=>e.sets>=3),f+'/'+intensity+' dropped below minimum work sets');
      }
      gym.equipment=gym.equipment.filter(n=>n!=='Olympic Barbells'&&n!=='Fixed Barbells');
      check(_buildSplitPool('chest',gym)[0]?.n==='Chest Press Machine','bench fallback did not prefer the appropriate familiar press');
    });
    test('Home Chest & Core adapts to an empty equipment inventory and records bodyweight effort', () => {
      const k=liveReset('push'); switchMode('home');
      getHomeProfile().equipment=[];
      S.prefs.trackRPE=true;
      setHomeFocus('chestcore');setHomeSplit('hchestcore');setIntensity('quick');
      const g=GS(k), i=g.exList.findIndex(e=>e.n==='Push-Ups');
      check(i>=0&&g.exList.some(e=>e.n==='Reverse Crunch'||e.n==='Dead Bug'),'missing equipment-free press or direct core work');
      check(g.exList.some(e=>e.n==='Prone W Raise')&&!isExerciseAvailable('Inverted Row (Bodyweight)',[]),'missing floor-based upper-back exercise');
      check(g.exList.every(e=>isExerciseAvailable(e.n,[])),'unavailable equipment in bodyweight plan');
      check(g.cardioBlocks['warmup-0']?.name==='Walking','equipment-free cardio missing');
      g.exercises[i].sets.forEach(s=>{s.done=true;s.reps='25';});
      buildTodayWorkout();
      const card=el('exCard_'+i);
      check(card.querySelector('[onclick^="setSetRPE"]'),'bodyweight effort control unavailable');
      for(let j=0;j<3;j++) el('exCard_'+i).querySelector('[onclick="setSetRPE('+i+','+j+',7)"]').click();
      doSaveWorkout(3,'');
      check(S.history.find(h=>h.type==='home')?.exercises.find(e=>e.name==='Push-Ups').sets.every(s=>Number(s.rpe)===7),'bodyweight effort not saved');
      vDate.setDate(vDate.getDate()+1);
      check(getProgression('Push-Ups',12,3,1).reps===30,'bodyweight workout did not earn the next five reps');
      const movement={n:'Push-Ups',sets:3,reps:12,rest:75};
      const earned=_exLiftSecondsRaw(movement,'quick',FOCUS_META.chestcore,'chestcore',false,true);
      S.history=[];
      check(_exLiftSecondsRaw(movement,'quick',FOCUS_META.chestcore,'chestcore',false,true)<earned,'extra reps omitted from duration model');
      switchMode('gym');
    });
    test('all Gym splits keep an available first lift across focuses and times with recent history', () => {
      const splits=['upper','lower','fullbody','glutes','arms','push','pull','core',...Object.keys(SPECIALIZED_GYM_SPLITS)];
      liveReset('upper');const gym=getActiveGym(), prev=new Date(vDate);prev.setDate(prev.getDate()-1);
      for(const f of Object.keys(FOCUS_META)) for(const intensity of ['quick','standard','full']) for(const split of splits){
        const anchor=WTPL[split].exercises[0].n;
        S.history=[history(dKey(prev),[set(100,10)],anchor)];
        const plan=selectWorkoutForDuration(WTPL[split].exercises,intensity,FOCUS_META[f],{[getMG(anchor)]:1},split,gym);
        check(plan.exercises[0]?.n===anchor,f+'/'+intensity+'/'+split+' changed anchor to '+plan.exercises[0]?.n);
        check(plan.exercises.every(e=>e.sets>=3),f+'/'+intensity+'/'+split+' dropped a work set');
      }
    });
    test('renderable supporting slots rotate without swapping the anchor or a different target', () => {
      liveReset('lower');const gym=getActiveGym(), prev=new Date(vDate);
      prev.setDate(prev.getDate()-1);
      const earlier=new Date(prev);earlier.setDate(earlier.getDate()-8);
      const fixtures=[
        ['pull','Cable Low Row','Seated Row Machine'],
        ['lower','Dumbbell Reverse Lunge','Smith Machine Reverse Lunge'],
        ['push','Plate-Loaded Incline Press','Incline Chest Press Machine'],
        ['fullbody','Cable Low Row','Seated Row Machine'],
        ['chest','Plate-Loaded Incline Press','Incline Chest Press Machine'],
        ['core','Rotary Torso Machine','Rotary Torso Twist (Standing)']
      ];
      for(const [split,base,alt] of fixtures){
        const plan=()=>selectWorkoutForDuration(WTPL[split].exercises,'standard',FOCUS_META.general,{},split,gym).exercises.map(e=>e.n);
        S.history=[history(dKey(prev),[set(80,12)],base)];
        check(plan().includes(base),split+' without history lost '+base);
        S.history.push(history(dKey(earlier),[set(80,12)],alt));
        let moves=plan();
        check(moves.includes(alt)&&!moves.includes(base),split+' did not rotate '+base+' to '+alt+' in '+moves);
        check(moves[0]===WTPL[split].exercises[0].n,split+' changed anchor');
        S.history=[history(dKey(earlier),[set(80,12)],base),history(dKey(prev),[set(80,12)],alt)];
        check(plan().includes(base),split+' did not return to its repeatable choice');
      }
    });
    test('work targets progress on barbell, plate, cable, pin stack and dumbbell loads', () => {
      reset();S.weekFocus='chestcore';
      const gym=getActiveGym();
      gym.loading={
        'Plate-Loaded Leg Press':{min:160,max:300,step:10},
        'Lat Pull-Down Machine':{min:10,max:200,step:10},
        'Cable Low Row':{min:5,max:155,step:2.5}
      };
      const loads=[
        ['Bench Press (Barbell)',150,8,155],
        ['Plate-Loaded Leg Press',270,7,280],
        ['Plate-Loaded Leg Press',300,7,300],
        ['Lat Pull-Down Machine',100,7,110],
        ['Cable Low Row',150,8,155],
        ['Chest Press Machine',85,8,90],
        ['Dumbbell Bench Press',55,8,60],
        ['Dumbbell Bench Press',75,7,75]
      ];
      for(const [name,weight,rpe,next] of loads){
        S.history=[history('2026-09-28',Array.from({length:3},()=>({...set(weight,8),targetReps:8,rpe})),name)];
        const plan=getProgression(name,8,3,1);
        check(plan.weight===next&&isLoadableWeight(name,next),name+' '+weight+' yielded '+plan.weight+' expected '+next);
      }
      check(getBaseWeight('Leg Press Machine')===0&&!isExerciseAvailable('Plate-Loaded Leg Press',['Leg Press Machine']),'pin press treated as a plate-loaded sled');
      for(const [plate,pin] of [['Plate-Loaded Shoulder Press','Shoulder Press Machine'],['Plate-Loaded Seated Row','Seated Row Machine'],['Plate-Loaded Seated Calf','Seated Calf Raise Machine']]){
        check(!isExerciseAvailable(plate,[pin]),pin+' treated as '+plate);
      }
      check(getWarmupSets(280,'Plate-Loaded Leg Press','chestcore').every(w=>w.weight>=160&&w.weight<280&&isLoadableWeight('Plate-Loaded Leg Press',w.weight)),'plate warm-ups ignored the configured load');
    });
    test('next session refreshes working sets, warm-up ramp and controlled specialty set', () => {
      let k=liveReset('chest'); S.weekFocus='muscle'; _advSuggestEnabled=true;
      buildTodayWorkout();
      let g=GS(k);
      const bench='Bench Press (Barbell)', fly='Pec Deck / Fly Machine';
      for(const [n,load] of [[bench,150],[fly,100]]){
        const i=g.exList.findIndex(e=>e.n===n);
        check(i>=0,n+' missing from the chest workout');
        g.exercises[i].sets.filter(isStraightWorkSet).forEach(row=>Object.assign(row,{weight:String(load),done:true,rpe:'8',reps:String(row.repTop||row.targetReps)}));
      }
      doSaveWorkout(3,'');
      const saved=S.history.find(h=>h.type==='gym'&&h.date===k);
      check(saved.exercises.filter(e=>[bench,fly].includes(e.name)).every(e=>e.ceilingHit),'saved results did not qualify');
      vDate.setDate(vDate.getDate()+7); k=dKey(vDate); S.dayConfig[k]={type:'gym',split:'chest'};
      buildTodayWorkout();g=GS(k);
      const bi=g.exList.findIndex(e=>e.n===bench), fi=g.exList.findIndex(e=>e.n===fly);
      const benchData=g.exercises[bi], flyData=g.exercises[fi];
      check(benchData.sets.filter(isStraightWorkSet).every(row=>Number(row.weight)===155),'progressed work not seeded');
      check(benchData.warmupPlan.length>0&&benchData.warmupPlan.every(row=>row.weight===warmupWeightFor(bench,155,row.pct)),'old weight used for the next warm-up ramp');
      check(flyData.sets.filter(isStraightWorkSet).every(row=>Number(row.weight)===105),'progressed accessory not seeded');
      const specs=[];g.exList.forEach((e,i)=>(g.exercises[i].sets||[]).forEach(row=>{ if(row.spec) specs.push({e,i,row}); }));
      check(specs.length>=1&&specs.length<=2,'expected one or two extras, got '+specs.length);
      for(const {e,i,row} of specs){ const w=Number(g.exercises[i].sets.find(isStraightWorkSet).weight), want=specialtySetTarget(row.type,e,w,'muscle');
        if(want&&want.w!=null) check(Number(row.weight)===want.w,row.type+' on '+e.n+' based on the wrong load'); }
      const quick=planSpecialtySets(g.exList,'muscle','quick',g.exercises);
      check(Object.keys(quick).length<=1,'Quick got more than one specialty extra');
      toggleAdvSuggest();
      check(!Object.values(GS(k).exercises).some(e=>e.sets.some(s=>s.spec)),'specialty switch did not remove the extra');
    });
    test('Home Chest & Core rotates board positions and schedules high-rep tool work', () => {
      let k=liveReset('chest'); switchMode('home'); setHomeFocus('chestcore'); setHomeSplit('hchestcore');
      const board=new Set(), tools=new Set();
      for(let week=0;week<3;week++){
        if(week){vDate.setDate(vDate.getDate()+7);k=dKey(vDate);setHomeSplit('hchestcore');}
        setIntensity('standard'); const g=GS(k);
        check(g.exList.some(e=>e.n==='Chest Expander Pull-Apart'&&e.reps>=15),'expander missing');
        g.exList.filter(e=>e.reps>=15).forEach(e=>{if(/^Push-Up Board /.test(e.n))board.add(e.n);if(HOME_CHEST_TOOLS.includes(e.n))tools.add(e.n);});
        check(g._cardioPlan.finisherMin>=10,'steady cardio was squeezed out');
      }
      check(board.size===3&&tools.has('Twister Chest Squeeze')&&tools.has('Power Twister Chest Bend'),'weekly rotation missed equipment '+[...board,...tools]);
      const n='Twister Chest Squeeze';
      const completed=Array.from({length:3},()=>({...set(0,20),level:'3',targetReps:15,rpe:7}));
      S.history=[{...history(addDaysK(k,-1),completed,n),type:'home',trainingFocus:'chestcore'}];
      const next=getProgression(n,15,3,1);
      check(next.reps===24&&next.level==='3','reps or dial level did not carry: '+JSON.stringify(next));
      completed[1].level='4';
      check(getProgression(n,15,3,1).reps===20,'mixed levels advanced');
      switchMode('gym');
    });
    test('Chest & Core respects bench angle and offers focused Home defaults and manual volume', () => {
      const k=liveReset('chest');
      S.weekFocus='chestcore';_advSuggestEnabled=true;
      buildTodayWorkout();
      const gym=GS(k);
      check(gym.exList.some(e=>e.n==='Plate-Loaded Incline Press'),'Planet Fitness incline machine not programmed');
      check(!isExerciseAvailable('Incline Dumbbell Press',['Flat Bench','Dumbbells (5-75 lbs)']),'a flat bench satisfied an incline press');
      check(isExerciseAvailable('Incline Dumbbell Press',['Adjustable FID Bench','Dumbbells (5-75 lbs)']),'an adjustable bench failed to qualify');
      check(workSetRange(gym.exList[0],'chestcore').join('/')==='3/6','main work-set limits');
      check(workSetRange({n:'Pec Deck / Fly Machine',p:2},'chestcore').join('/')==='3/5','accessory work-set limits');
      switchMode('home');setHomeFocus('chestcore');
      check(GS(k).split==='hchestcore','Home focus kept a generic automatic split');
      check(GS(k).exList.some(e=>/^Push-Up Board /.test(e.n)),'Home focus lost the board');
      setHomeFocus('general');
      check(GS(k).split!=='hchestcore','changing focus kept the focus-selected split');
      setHomeSplit('hpull');setHomeFocus('chestcore');
      check(GS(k).split==='hpull','Home focus overwrote the chosen workout');
      switchMode('gym');
    });
    test('the rendered estimate follows edited reps, extra sets, and skipped cardio', () => {
      const k=liveReset('chest');S.weekFocus='chestcore';_advSuggestEnabled=true;
      buildTodayWorkout();const estimate=()=>Number(el('intEstLine').getAttribute('data-est-mid'));
      const gym=GS(k), extraIndex=gym.exList.findIndex((_,i)=>gym.exercises[i].sets.some(s=>s.spec));
      check(extraIndex>=0,'no Chest & Core specialty set');
      const extraRow=gym.exercises[extraIndex].sets.findIndex(s=>s.spec), originalEstimate=estimate();
      updateSet(extraIndex,extraRow,'reps','60');
      check(estimate()>=originalEstimate+2,'edited specialty reps did not change the time estimate');
      const base=estimate(), ex=GS(k).exercises[0], slot=ex.sets.findIndex(isStraightWorkSet);
      updateSet(0,slot,'reps','60');
      check(estimate()>=base+2,'edited reps did not change the time estimate');
      const edited=estimate();
      addExtraSet(0,'wk');
      check(estimate()>edited,'extra set not included in the time estimate');
      const extra=estimate();
      toggleSkipExercise(0);
      check(estimate()<extra,'skipped lift still counted in the time estimate');
      const beforeCardio=estimate();
      const finisher=GS(k).cardioBlocks['finisher-0'];
      updateCardioBlock('finisher',0,'duration',String(finisher.defaultDur+5));
      check(estimate()===beforeCardio+5,'rendered cardio minutes did not update');
      toggleCardioSkip('finisher',0);
      check(estimate()<beforeCardio,'skipped cardio still counted in the time estimate');
    });
    test('adaptive load steps obey saved targets, effort and equipment limits', () => {
      reset(); S.weekFocus='chestcore';
      const name='Bench Press (Barbell)',rows=Array.from({length:4},()=>({...set(150,8),targetReps:8,rpe:7}));
      S.history=[history('2026-09-29',rows,name)];
      S.history[0].exercises[0].plannedWorkSets=4;
      const next=()=>getProgression(name,8,4,1).weight;
      check(next()===160,'easy compound should gain 10 lb');
      rows[3].rpe=8;check(next()===155,'normal effort should gain 5 lb');
      rows[3].rpe=10;check(next()===150,'RPE 10 should hold');
      rows[3].rpe=7;rows[3].weight='145';check(next()===150,'mixed loads advanced');
      rows[3].weight='150';rows[3].done=false;check(next()===150,'incomplete exercise advanced');
      getActiveGym().loading={'Cable Low Row':{min:5,step:15,max:200}};
      check(nextProgressionWeight('Cable Low Row',95,'chestcore',true)===95,'coarse stack overshot sensible increment');
    });
    // December 7: removing a specialty extra on one card re-planned the day's extras, so the
    // technique moved to the next card up (the athlete's backup showed rest-pause removed on
    // three cards in a row). Every card change must stay on that card.
    test('a card\'s specialty or set change never moves, adds or removes extras on another card', () => {
      const snap=g=>g.exList.map((e,i)=>JSON.stringify([e.n,!!(g.exercises[i]||{}).skipped,((g.exercises[i]||{}).sets||[]).map(s=>[s.type||'wk',!!s.spec,!!s.done])]));
      const actions={
        remove:(g,i)=>{const si=g.exercises[i].sets.findIndex(s=>s.spec&&!s.done);if(si<0)return false;removeExtraSet(i,si);},
        drop:(g,i)=>{const si=g.exercises[i].sets.findIndex(s=>s.spec&&s.type==='ds');if(si<0)return false;removeDropSet(i,si);},
        retype:(g,i)=>{const si=g.exercises[i].sets.findIndex(s=>s.spec);if(si<0)return false;updateSetType(i,si,g.exercises[i].sets[si].type==='fl'?'ds':'fl',null);},
        skip:(g,i)=>toggleSkipExercise(i),
        add:(g,i)=>addExtraSet(i,'wk'),
        weight:(g,i)=>updateSet(i,0,'weight','5'),
      };
      let specCards=0;
      for(const [split,focus] of [['upper','general'],['lower','general'],['push','muscle'],['pull','tone'],['fullbody','endurance']]){
        const k=liveReset(split); S.weekFocus=focus; _advSuggestEnabled=true; buildTodayWorkout();
        const base=JSON.stringify(S), n=S.sessions[k].gym.exList.length;
        for(const [an,fn] of Object.entries(actions)) for(let i=0;i<n;i++){
          S=JSON.parse(base); buildTodayWorkout(); let g=S.sessions[k].gym; const before=snap(g);
          if(fn(g,i)===false) continue; if(an==='remove') specCards++;
          buildTodayWorkout(); g=S.sessions[k].gym; const after=snap(g);
          const mp=machinePairOf(g.exList[i].n), partner=mp&&!mp.combined?g.exList.findIndex(e=>e.n===mp.partner):-1;
          after.forEach((a,j)=>{ if(j!==i&&j!==partner) check(a===before[j],split+'/'+focus+' '+an+' on '+g.exList[i].n+' changed '+g.exList[j].n+': '+before[j]+' -> '+a); });
        }
      }
      check(specCards>=5,'too few specialty extras exercised: '+specCards);
      _advSuggestEnabled=false;
    });
    test('specialty extras are decided once per plan and re-decided only for a new plan', () => {
      const k=liveReset('upper'); S.weekFocus='general'; _advSuggestEnabled=true; buildTodayWorkout();
      let g=S.sessions[k].gym; const slots=JSON.stringify(g.specPlan&&g.specPlan.slots);
      check(slots&&slots!=='{}','no stored assignments');
      const ei=g.exList.findIndex((e,i)=>g.exercises[i].sets.some(s=>s.spec)), si=g.exercises[ei].sets.findIndex(s=>s.spec);
      removeExtraSet(ei,si); buildTodayWorkout(); g=S.sessions[k].gym;
      check(JSON.stringify(g.specPlan.slots)===slots,'assignments changed after a removal');
      check(!g.exercises[ei].sets.some(s=>s.spec),'removed extra came back');
      toggleAdvSuggest(); toggleAdvSuggest(); g=S.sessions[k].gym;
      check(JSON.stringify(g.specPlan.slots)===slots&&!g.exercises[ei].sets.some(s=>s.spec),'switch off/on re-decided the day');
      setIntensity('full'); g=S.sessions[k].gym;
      check(g.specPlan&&g.specPlan.key===sessionPlanKey(k),'a new plan kept the old assignments');
      // A session started before assignments were stored keeps what its cards show.
      const k2=liveReset('upper'); S.weekFocus='general'; _advSuggestEnabled=true; buildTodayWorkout(); g=S.sessions[k2].gym;
      const held=g.exList.findIndex((e,i)=>g.exercises[i].sets.some(s=>s.spec)); delete g.specPlan;
      const t=g.exercises[held].sets.find(s=>s.spec).type;
      buildTodayWorkout(); g=S.sessions[k2].gym;
      check(g.specPlan.slots[t]===g.exList[held].n,'legacy session re-decided its extras');
      _advSuggestEnabled=false;
    });
    test('a workout started on the previous build keeps every extra it shows', () => {
      // Previous build after "skip push-down, remove Pec Deck's drop set, unskip": Pec Deck
      // shows rest-pause and carries a drop-set removal marker; the push-down shows the drop set.
      const k=liveReset('upper'); S.weekFocus='general'; _advSuggestEnabled=true; buildTodayWorkout();
      let g=S.sessions[k].gym; const a=g.exList.length-2, b=g.exList.length-1;
      Object.values(g.exercises).forEach(d=>{d.sets=d.sets.filter(s=>!s.spec);delete d.specRemoved;});
      g.exercises[a].sets.push({weight:'',reps:'',done:false,type:'rp',spec:true,auto:true,autoR:true}); g.exercises[a].specRemoved='ds';
      g.exercises[b].sets.push({weight:'',reps:'',done:false,type:'ds',spec:true,auto:true,autoR:true});
      delete g.specPlan; saveS(); buildTodayWorkout(); g=S.sessions[k].gym;
      check(g.exercises[a].sets.some(s=>s.spec&&s.type==='rp'),'rest-pause lost on '+g.exList[a].n);
      check(g.exercises[b].sets.some(s=>s.spec&&s.type==='ds'),'visible drop set removed from '+g.exList[b].n);
      check(g.exList.every((e,i)=>i===a||i===b||!g.exercises[i].sets.some(s=>s.spec)),'an extra appeared elsewhere');
      _advSuggestEnabled=false;
    });
    test('an unstarted workout that loses an exercise on its own still gets its extras', () => {
      let tried=0;
      for(const split of ['pull','upper','lower','push']){
        const k=liveReset(split); S.weekFocus='general'; _advSuggestEnabled=true; buildTodayWorkout();
        let g=S.sessions[k].gym; const count=g=>g.exList.reduce((t,e,i)=>t+(g.exercises[i].sets||[]).filter(s=>s.spec).length,0);
        const before=count(g);
        const i=g.exList.findIndex((e,j)=>g.exercises[j].sets.some(s=>s.spec)&&!machinePairOf(e.n)&&EXERCISE_CATALOGUE.some(c=>c.items.some(x=>x.n===e.n)));
        if(i<0) continue; const name=g.exList[i].n, cat=EXERCISE_CATALOGUE.find(c=>c.items.some(x=>x.n===name));
        S.enabledExercises=S.enabledExercises||{}; S.enabledExercises[cat.id+'::'+name]=false; buildTodayWorkout(); g=S.sessions[k].gym;
        if(g.exList.some(e=>e.n===name)) continue; tried++;
        check(count(g)===before,split+': disabling '+name+' left '+count(g)+' extras (was '+before+')');
      }
      check(tried>0,'no exercise could be disabled');
      _advSuggestEnabled=false;
    });
    // Every technique the day assigns must be visible on its card (or removed there by the athlete).
    const assignedShown=(g,ctx)=>Object.entries((g.specPlan&&g.specPlan.slots)||{}).forEach(([t,n])=>{
      const i=g.exList.findIndex(e=>e.n===n); if(i<0) return; const d=g.exercises[i]||{sets:[]};
      check(d.skipped||d.specRemoved===t||d.sets.some(x=>x.spec&&x.type===t),ctx+': '+t+' assigned to '+n+' but not shown');
    });
    test('a Quick day that loses the exercise holding its extra still gets one extra', () => {
      let tried=0;
      for(let off=0;off<6;off++){
        const k0=liveReset('lower'); const k=addDaysK(k0,off); vDate=new Date(k+'T12:00:00'); S.dayConfig={}; S.dayConfig[k]={type:'gym',split:'lower'};
        S.weekFocus='power'; _advSuggestEnabled=true; S.sessions[k]={gym:{exercises:{},cardio:{},intensity:'quick'}}; buildTodayWorkout();
        let g=S.sessions[k].gym; const count=g=>g.exList.reduce((t,e,i)=>t+(g.exercises[i].sets||[]).filter(s=>s.spec).length,0);
        const before=count(g), i=g.exList.findIndex((e,j)=>g.exercises[j].sets.some(s=>s.spec)); if(i<0) continue;
        const name=g.exList[i].n, cat=EXERCISE_CATALOGUE.find(c=>c.items.some(x=>x.n===name)); if(!cat) continue;
        S.enabledExercises={}; S.enabledExercises[cat.id+'::'+name]=false; buildTodayWorkout(); g=S.sessions[k].gym;
        if(g.exList.some(e=>e.n===name)) continue; tried++;
        check(count(g)===before,k+': disabling '+name+' left '+count(g)+' extras (was '+before+')');
        buildTodayWorkout(); check(count(S.sessions[k].gym)===before,k+': extras changed on a later rebuild');
      }
      check(tried>0,'no Quick day could lose its extra exercise');
      S.enabledExercises={}; _advSuggestEnabled=false;
    });
    test('a new technique never lands on a card that already holds a logged extra', () => {
      const k=liveReset('upper'); S.weekFocus='muscle'; _advSuggestEnabled=true; S.sessions[k]={gym:{exercises:{},cardio:{},intensity:'full'}}; buildTodayWorkout();
      let g=S.sessions[k].gym; g.exList.forEach((e,i)=>{const sp=g.exercises[i].sets.find(x=>x.spec);if(sp){sp.weight='40';sp.reps='10';sp.done=true;}}); saveS();
      setWeeklyFocus('power'); buildTodayWorkout(); g=S.sessions[k].gym; assignedShown(g,'muscle→power');
      const open=g.exList.map((e,x)=>(g.exercises[x].sets||[]).filter(s=>s.spec&&!s.done).map(s=>s.type)).flat();
      check(open.length>=2,'Strength got '+JSON.stringify(open)+' after the logged extras');
      // Pull: disable Pec Deck while its partner card holds an extra.
      const k2=liveReset('pull'); S.weekFocus='general'; _advSuggestEnabled=true; buildTodayWorkout(); g=S.sessions[k2].gym;
      const before=g.exList.reduce((t,e,i)=>t+g.exercises[i].sets.filter(x=>x.spec).length,0);
      const cat=EXERCISE_CATALOGUE.find(c=>c.items.some(x=>x.n==='Pec Deck / Fly Machine'));
      if(cat&&g.exList.some(e=>e.n==='Pec Deck / Fly Machine')){ S.enabledExercises=S.enabledExercises||{}; S.enabledExercises[cat.id+'::Pec Deck / Fly Machine']=false; buildTodayWorkout(); g=S.sessions[k2].gym;
        assignedShown(g,'pull disable'); check(g.exList.reduce((t,e,i)=>t+g.exercises[i].sets.filter(x=>x.spec).length,0)===before,'pull lost an extra after disabling Pec Deck'); }
      _advSuggestEnabled=false;
    });
    test('after a new length or focus, a logged extra stays and the new plan gets its own extras', () => {
      for(const change of [()=>{setIntensity('quick');setIntensity('standard');},()=>{setWeeklyFocus('power');setWeeklyFocus('general');},()=>setWeeklyFocus('power')]){
        const k=liveReset('upper'); S.weekFocus='general'; _advSuggestEnabled=true; buildTodayWorkout();
        let g=S.sessions[k].gym; const i=g.exList.findIndex((e,j)=>g.exercises[j].sets.some(s=>s.spec)); const name=g.exList[i].n;
        const sp=g.exercises[i].sets.find(s=>s.spec); sp.weight='50'; sp.reps='10'; sp.done=true; saveS();
        change(); buildTodayWorkout(); g=S.sessions[k].gym;
        const j=g.exList.findIndex(e=>e.n===name); check(j>=0&&g.exercises[j].sets.some(s=>s.spec&&s.done),'logged extra lost');
        const want=SPECIALTY_BY_FOCUS[getWorkoutFocus(k)].map(r=>r.type);
        const open=g.exList.map((e,x)=>(g.exercises[x].sets||[]).filter(s=>s.spec&&!s.done).map(s=>s.type)).flat();
        check(open.length>0&&open.every(t=>want.includes(t)),'new plan has no extras of its own: '+JSON.stringify(open)+' want '+want); assignedShown(g,'replan');
      }
      _advSuggestEnabled=false;
    });
    test('program days keep their built-in core, arm and glute work at Standard', () => {
      // Build Muscle's long rests leave room for one built-in movement at Standard (Full has the
      // rest), and none on Full Body, whose four movement patterns already fill it.
      const want={upper:[['biceps','triceps']],lower:['core','glutes'],push:['triceps','core'],pull:['biceps','core'],fullbody:['core']};
      for(const focus of ['general','muscle','tone']) for(const split of Object.keys(want)){
        const k=liveReset(split); S.weekFocus=focus; buildTodayWorkout(); S.sessions[k].gym.intensity='standard'; buildTodayWorkout();
        const groups=S.sessions[k].gym.exList.map(e=>getMG(e.n));
        (focus==='muscle'?(split==='fullbody'?[]:[want[split].flat()]):want[split]).forEach(gr=>check([].concat(gr).some(x=>groups.includes(x)),split+'/'+focus+' has no '+gr+': '+names(S.sessions[k].gym).join(', ')));
      }
    });
    test('a first selectorized incline press starts like the chest press machine', () => {
      reset(); S.history=[];
      const p=getProgression('Incline Chest Press Machine',10,3,1), flat=getProgression('Chest Press Machine',10,3,1);
      check(p.weight===flat.weight&&p.weight>=80,'incline machine estimate '+p.weight+' vs flat '+flat.weight);
    });
    // ── December 7 (second request): core every gym day, exercises shared across days ──
    test('every gym day plans at least one core exercise, at every focus and length', () => {
      const bad=[];
      for(const sp of ['upper','lower','fullbody','push','pull','core','arms','glutes']) for(const f of Object.keys(FOCUS_META).filter(f=>!FOCUS_META[f].homeOnly)) for(const int of ['quick','standard','full']){
        const k=liveReset(sp); S.weekFocus=f; S.sessions[k]={gym:{exercises:{},cardio:{},cardioBlocks:{},intensity:int}}; buildTodayWorkout();
        const ex=S.sessions[k].gym.exList;
        if(!ex.some(e=>getMG(e.n)==='core')) bad.push(sp+'/'+f+'/'+int+': '+ex.map(e=>e.n).join(', '));
        if(sp!=='core'&&ex.filter(e=>getMG(e.n)==='core').length>2) bad.push(sp+'/'+f+'/'+int+': more than two core exercises');
      }
      check(!bad.length,bad.slice(0,6).join('; '));
    });
    test("other days' exercises are offered on days that train the same muscles, and only those", () => {
      reset(); vDate=new Date('2026-10-01T12:00:00');
      const pool=sp=>_buildSplitPool(sp,getActiveGym(),'general','full').map(e=>e.n);
      const lower=pool('lower'), full=pool('fullbody'), pull=pool('pull'), push=pool('push'), upper=pool('upper');
      check(lower.includes('Glute Kickback Machine'),'Glutes-day kickback not offered on Legs: '+lower);
      check(full.includes('Dumbbell Bicep Curls')||full.includes('Cable Tricep Push-Down'),'no arm work offered on Full Body: '+full);
      check(pull.includes('Abdominal Crunch Machine'),'Lower-day ab machine not offered on Pull: '+pull);
      check(push.includes('Pec Fly / Rear Delt (Rear)')||push.includes('Dumbbell Shoulder Press'),'no shoulder work from other days on Push: '+push);
      check(upper.includes('Dumbbell Shoulder Press')||upper.includes('Plate-Loaded Shoulder Press'),'no overhead press offered on Upper: '+upper);
      const wrong=[];
      [['upper',upper],['push',push],['pull',pull]].forEach(([sp,l])=>l.forEach(n=>{ const g=getMG(n); if(['quads','hamstrings','glutes','calves'].includes(g)||movementPattern(n)==='Hip hinge') wrong.push(sp+': '+n); }));
      push.forEach(n=>{ if(getMG(n)==='biceps'||getMG(n)==='back') wrong.push('push: '+n); });
      pull.forEach(n=>{ if(['chest','triceps'].includes(getMG(n))) wrong.push('pull: '+n); });
      lower.forEach(n=>{ if(['chest','back','shoulders','biceps','triceps'].includes(getMG(n))) wrong.push('lower: '+n); });
      check(!wrong.length,wrong.join('; '));
    });
    test('Home pools keep their core fillers (the two-core cap is gym only)', () => {
      const k=homeReset('hcore'); S.sessions[k].home={exercises:{},cardio:{},cardioBlocks:{},intensity:'full'}; buildTodayWorkout();
      const ex=S.sessions[k].home.exList, core=ex.filter(e=>getMG(e.n)==='core').length;
      cMode='gym'; check(core>=3,'Home Core Full has only '+core+' core exercises: '+ex.map(e=>e.n));
    });
    test("the gym day's core card doesn't steer Home away from its core day", () => {
      const k=liveReset('upper'); S.sessions[k]={gym:{exercises:{},cardio:{},cardioBlocks:{},intensity:'standard'}}; buildTodayWorkout();
      check(S.sessions[k].gym.exList.some(e=>getMG(e.n)==='core'),'fixture: no core on the gym day');
      const day=Math.floor(new Date(k+'T12:00:00').getTime()/864e5), start=((day%4)+4)%4;
      // Shift the date so the rotation starts on the core day, then check it is kept.
      const off=(HOME_SPLITS.indexOf('hcore')-start+4)%4, k2=addDaysK(k,off);
      S.dayConfig[k2]={type:'gym',split:'upper'}; vDate=new Date(k2+'T12:00:00'); S.sessions[k2]={gym:{exercises:{},cardio:{},cardioBlocks:{},intensity:'standard'}}; buildTodayWorkout();
      const pick=homeSplitFor(k2); check(pick==='hcore','home split on an Upper gym day: '+pick);
    });
    test('core trained yesterday still steers Home off its core day on a Full Body gym day', () => {
      const k=liveReset('fullbody');
      const day=Math.floor(new Date(k+'T12:00:00').getTime()/864e5), start=((day%4)+4)%4;
      const off=(HOME_SPLITS.indexOf('hcore')-start+4)%4, k2=addDaysK(k,off);
      S.dayConfig[k2]={type:'gym',split:'fullbody'}; vDate=new Date(k2+'T12:00:00');
      S.history=[{id:1,date:addDaysK(k2,-1),type:'home',exercises:[{name:'Abdominal Crunch',sets:[set(0,15),set(0,15),set(0,15)]}]}];
      S.sessions[k2]={gym:{exercises:{},cardio:{},cardioBlocks:{},intensity:'standard'}}; buildTodayWorkout();
      check((getRecentMuscles(48)||{}).core>0,'fixture: yesterday\'s core not counted');
      const pick=homeSplitFor(k2); check(pick!=='hcore','Home lands on its core day the day after core: '+pick);
    });
    test('drop / rest-pause / failure extras stay off the core card when a muscle exercise can take them', () => {
      const bad=[];
      for(const sp of ['upper','lower','fullbody','push','pull']) for(const f of ['muscle','power','general','tone']) for(const int of ['quick','standard','full']){
        const k=liveReset(sp); _advSuggestEnabled=true; S.weekFocus=f; S.sessions[k]={gym:{exercises:{},cardio:{},cardioBlocks:{},intensity:int}}; buildTodayWorkout();
        const g=S.sessions[k].gym;
        const onCore=g.exList.some((e,i)=>getMG(e.n)==='core'&&((g.exercises[i]||{}).sets||[]).some(x=>x&&x.spec));
        // The core card is the fallback only when no other card can take an extra at all.
        if(onCore&&Object.keys(planSpecialtySets(g.exList.filter(x=>getMG(x.n)!=='core'),f,int)).length) bad.push(sp+'/'+f+'/'+int+': '+names(g));
      }
      _advSuggestEnabled=false; check(!bad.length,bad.slice(0,6).join('; '));
    });
    test('General rotates Upper / Lower / Full Body; Muscle and Strength train only Push / Pull / Legs', () => {
      reset();
      [2,3,4,5,6,7].forEach(d=>{
        check(TRAINING_PROGRAMS[recommendedProgramKey('general',d)].rotation.join()==='upper,lower,fullbody','general at '+d+' days');
        ['muscle','power'].forEach(f=>check(TRAINING_PROGRAMS[recommendedProgramKey(f,d)].rotation.join()==='push,pull,lower',f+' at '+d+' days'));
      });
      // The rotation walks Upper → Lower → Full Body from the last saved workout.
      S.weekFocus='general'; S.history=[{id:1,date:'2026-09-30',type:'gym',split:'lower',exercises:[]}];
      check(programSplitFor('2026-10-01')==='fullbody','after Lower: '+programSplitFor('2026-10-01'));
      S.history[0].split='fullbody'; check(programSplitFor('2026-10-01')==='upper','after Full Body: '+programSplitFor('2026-10-01'));
    });
    test('split pickers: one Upper / Lower / Full Body group, recommendation on its own line', () => {
      reset(); S.setup.gymDays=[1,3,5];
      const groups=f=>{ S.weekFocus=f; const d=document.createElement('div'); d.innerHTML=renderGymSplitFamilies((s,i)=>'<i>'+s+'</i>',null);
        return Array.from(d.querySelectorAll('details')).map(x=>({title:x.querySelector('.movement-family-title').childNodes[0].textContent,sub:(x.querySelector('.movement-family-sub')||{}).textContent||''})); };
      const gen=groups('general');
      check(gen.map(g=>g.title).join('|')==='Upper / Lower / Full Body|Push / Pull / Legs|Add-on days','groups: '+gen.map(g=>g.title).join('|'));
      check(gen.every(g=>!/recommended/i.test(g.title)),'recommendation is part of a group name');
      check(gen[0].sub==='Recommended for General Fitness'&&!gen[1].sub,'General recommendation line: '+JSON.stringify(gen));
      const mus=groups('muscle'); check(mus[0].title==='Push / Pull / Legs'&&mus[0].sub==='Recommended for Build Muscle','Muscle: '+JSON.stringify(mus));
      const tone=groups('tone'); check(tone[0].title==='Upper / Lower / Full Body'&&tone[0].sub==='Recommended for Lose & Tone','Tone: '+JSON.stringify(tone));
    });
    test('8–12 ranges climb 8 → 10 → 12; compound lifts with a small step add load at 10', () => {
      reset(); S.weekFocus='general';
      const run=(name,w,reps)=>{ S.history=[{id:1,date:'2026-09-29',type:'gym',gymId:S.activeGymId,trainingFocus:'general',exercises:[{name,targetReps:8,plannedWorkSets:3,
        sets:reps.map(r=>Object.assign(set(w,r),{targetReps:8,repTop:12}))}]}]; return getProgression(name,10,3,1); };
      let p=run('Leg Extension Machine',100,[8,8,8]); check(p.weight===100&&p.reps===10,'8 → 10: '+JSON.stringify(p));
      p=run('Leg Extension Machine',100,[10,10,10]); check(p.weight===100&&p.reps===12,'10 → 12 (isolation): '+JSON.stringify(p));
      p=run('Leg Extension Machine',100,[12,12,12]); check(p.weight>100&&p.reps===8,'12 on all sets adds load: '+JSON.stringify(p));
      p=run('Leg Extension Machine',100,[9,10,10]); check(p.weight===100&&p.reps===10,'9 → 10: '+JSON.stringify(p));
      p=run('Bench Press (Barbell)',135,[10,10,10]); check(p.weight===140&&p.reps===8,'compound at 10 adds load: '+JSON.stringify(p));
      p=run('Bench Press (Barbell)',60,[10,10,10]); check(p.weight===60&&p.reps===12,'a big relative step still needs 12: '+JSON.stringify(p));
      check(nextRepAim({floor:10,ceil:14},10)===11&&nextRepAim({floor:6,ceil:10},7)===8,'other ranges changed');
      check(/^10 on all sets/.test(loadProgressCaption('Bench Press (Barbell)',135,'general',12,3,10)),'compound caption');
    });
    test('lifts filed outside their muscle group are planned and swapped with it', () => {
      reset();
      check(trainingGroupOf('Deadlifts (Barbell)')==='hamstrings'&&trainingGroupOf('Barbell Front Squat')==='quads'&&trainingGroupOf('Trap Bar Deadlift')==='hamstrings'&&trainingGroupOf('Landmine Squat')==='quads','training groups');
      check(trainingGroupOf('Barbell Power Clean')==='functional'&&trainingGroupOf('Barbell Bent-Over Row')==='back','power moves / rows changed group');
      const gym=getActiveGym();
      ['upper','push','pull','arms'].forEach(t=>{ const h=_buildSplitPool(t,gym,'general','full').filter(e=>movementPattern(e.n)==='Hip hinge').map(e=>e.n); check(!h.length,t+' pool has hinges: '+h); });
      check(!_buildSplitPool('pull',gym,'general','full').some(e=>/\bjerk\b/i.test(e.n)),'pull pool has a jerk');
      ['Barbell','Trap Bar','Squat Rack','Landmine'].forEach(x=>{ if(!gym.equipment.includes(x)) gym.equipment.push(x); });
      buildTodayWorkout();
      const swaps=n=>{ openSwap(0,n); const l=el('swapList')._list.map(e=>e.n); closeModal('swapModal'); return l; };
      const rdl=swaps('Romanian Deadlift (Dumbbell)'); check(['Deadlifts (Barbell)','Trap Bar Deadlift'].every(n=>rdl.includes(n)),'RDL swap misses deadlifts');
      const sq=swaps('Barbell Back Squat'); check(sq.includes('Barbell Front Squat'),'squat swap misses front squat');
    });
    // ── Custom calorie target. Made-up profile: 200 lb, 5'10", 40, moderate activity. ──
    const calProfile=(goal=180)=>{
      reset(); S.weights=[{date:dKey(new Date()),w:200}];
      Object.assign(S.profile,{heightIn:70,age:40,gender:'male',activityLevel:'moderate',goalWeight:goal,weightUnit:'lbs'});
      S.nutLog={[dKey(new Date())]:{breakfast:[{n:'Test meal',cal:900,pro:60,carb:80,fat:30}],lunch:[],dinner:[],snacks:[]}};
    };
    // Every number the app shows as the calorie target, read from the rendered pages.
    const shownTargets=()=>{
      buildHomePage(); buildNutritionPage(); buildNutHistBar(); buildBodyPage(); buildNutritionProgressTab(); openCalBudgetModal();
      const num=(id,re)=>{ const m=el(id).textContent.match(re); return m?+m[1]:'missing in '+id; };
      const out={
        home:num('page-home',/900 \/ (\d+) cal/), ring:num('nr-cal-goal',/(\d+)/), bar:num('nutMacroBars',/900 \/ (\d+) cal/),
        budget:num('tdeeBreakdownContent',/^(\d+)TODAY/), row:num('tdeeBreakdownCard',/Daily target: (\d+)/), week:num('nutHistBar',/Goal: (\d+)/),
        score:num('nutScoreBreakdown',/900 \/ (\d+) cal/), chart:num('calDeficitChart',/Target: (\d+)/), explainer:num('calBudgetModalBody',/Your target: (\d+)/),
      };
      openMetaModal('deficit'); out.body=num('metaModalTitle',/\((\d+) cal target/);
      ['calBudgetModal','metaInfoModal'].forEach(closeModal);
      return out;
    };
    const allShow=(n)=>{ const s=shownTargets(), off=Object.keys(s).filter(k=>s[k]!==n); check(!off.length,`expected ${n}: `+JSON.stringify(s)); };
    test('automatic calorie target is unchanged and the same on every screen', () => {
      calProfile(180); const m=getEffectiveTDEE();
      check(m===2826,'maintenance formula moved: '+m);
      check(getCalTarget()===2326,'cut target: '+getCalTarget()); allShow(2326);
      S.profile.goalWeight=200; check(getCalTarget()===m,'at goal: '+getCalTarget());
      S.weights[0].w=100; S.profile.goalWeight=90; Object.assign(S.profile,{heightIn:60,age:80,activityLevel:'sedentary'});
      check(getCalTarget()===1400,'1400 floor: '+getCalTarget());
    });
    test('own calorie target reaches every screen and goes back to automatic', () => {
      calProfile(); openCalTargetModal(); check(el('calTargetAutoBtn').style.display==='none','reset offered with nothing to reset');
      el('calTargetInp').value='1950'; updateCalTargetWarning();
      check(el('calTargetWarn').style.display==='none','1950 warned: '+el('calTargetWarn').textContent);
      el('calTargetSaveBtn').click();
      check(JSON.parse(localStorage.getItem('pf_v4')).calTarget===1950,'not saved'); allShow(1950);
      check(el('nr-pro-goal').textContent.includes(getMacroGoals(1950).pro+'g'),'macros ignore the target');
      S.weights.push({date:dKey(new Date()),w:170}); allShow(1950);
      openCalTargetModal(); el('calTargetAutoBtn').click();
      check(!('calTarget' in JSON.parse(localStorage.getItem('pf_v4'))),'still stored'); allShow(getAutoCalTarget());
    });
    test('own target wins over the adaptive engine, which stops claiming it', () => {
      calProfile(); S.prefs.adaptiveTDEE=true; const real=getAdaptiveTDEE;
      getAdaptiveTDEE=()=>({ready:true,tdee:2600,delta:0,confidence:'high',lbsPerWeek:0,intakeDays:20,avgIntake:2600});
      try{
        allShow(2100); check(el('nutAdaptiveBadge').style.display==='inline','adaptive badge missing');
        S.calTarget=1900; allShow(1900);
        check(el('nutAdaptiveBadge').style.display==='none'&&el('nutCustomCalBadge').style.display==='inline','badges');
        check(!/now follows this estimate/.test(el('adaptiveTdeeContent').textContent),'adaptive card claims the target');
        check(!/Adaptive target in use/.test(el('page-home').textContent),'home claims adaptive');
      } finally { getAdaptiveTDEE=real; }
    });
    test('unsafely low targets warn; impossible ones are refused', () => {
      calProfile(); openCalTargetModal(); const type=v=>{ el('calTargetInp').value=v; updateCalTargetWarning(); return el('calTargetWarn').style.display==='block'?el('calTargetWarn').textContent:''; };
      check(/under 1500/.test(type('1499')),'no warning under 1500'); check(/anyway/.test(el('calTargetSaveBtn').textContent),'button unchanged');
      check(/below your estimated maintenance/.test(type('1825')),'deep cut not flagged'); check(type('1826')==='','1000 below flagged');
      S.profile.gender='female'; check(!/under/.test(type('1300')),'female floor'); check(/under 1200/.test(type('1199')),'female warning'); S.profile.gender='male';
      ['','0','-1900','799','6001','abc'].forEach(v=>{ el('calTargetInp').value=v; saveCalTarget(); check(S.calTarget===undefined,'accepted '+v); });
      type('1300'); saveCalTarget(); check(S.calTarget===1300,'low target clamped'); allShow(1300);
      check(/under 1500/.test(el('tdeeBreakdownCard').textContent),'warning gone after saving');
    });
    test('restore keeps a calorie target, treats blank as automatic, refuses nonsense', () => {
      calProfile(); S.calTarget=1900; saveS(); const base=localStorage.getItem('pf_v4');
      const load=v=>{ const d=JSON.parse(base); d.calTarget=v; return validateBackupState(d); };
      check(_commitRestore(load('1850'))&&S.calTarget===1850,'text number: '+S.calTarget);
      ['',0,null].forEach(v=>check(_commitRestore(load(v))&&S.calTarget===undefined&&getCalTarget()===getAutoCalTarget(),'blank '+v));
      const live=localStorage.getItem('pf_v4');
      ['lots',-5,300,99999,[1900],true,{}].forEach(v=>{ let ok=true; try{load(v);}catch(e){ok=false;} check(!ok,'accepted '+JSON.stringify(v)); });
      check(localStorage.getItem('pf_v4')===live,'refused backup changed data');
    });
    // ── Coach plan import. Made-up plan. ──
    const planFood=(n,cal,extra)=>Object.assign({n,srv:'1 bowl',cal,pro:30,carb:40,fat:10,fiber:5},extra);
    const testPlan=o=>JSON.stringify(Object.assign({_type:'pf_plan',v:1,name:'Test plan',
      settings:{calories:2300,macroPreset:'balanced',activityLevel:'light',focus:'muscle',workoutLength:'standard',autoRotate:true,gymDays:[1,3,5],runDays:[2,6],runProgram:'casual',trackRPE:true,reminders:true},
      supplements:{vitd:800},days:{'2099-01-03':'run','2099-01-02':'rest'},
      meals:[{name:'Coach Monday',meals:{breakfast:[planFood('Test oats',500,{mi:{vitC:12,calcium:300},miPart:1})],dinner:[planFood('Test chili',700)]}}]},o));
    const usePlan=txt=>{ openPlanImport(); previewPlanText(txt); const b=el('planImportApply'); if(b) b.click(); return !!b; };
    const planErr=()=>el('planImportError').style.display==='none'?'':el('planImportError').textContent;
    const planLogs=()=>({history:S.history,weights:S.weights,pbs:S.pbs,strength:S.strength,measurements:S.measurements,
      food:Object.entries(S.nutLog).map(([k,d])=>[k,...['breakfast','lunch','dinner','snacks'].map(m=>d[m]||[])]),
      sets:Object.entries(S.sessions).flatMap(([k,x])=>Object.entries((x.gym||{}).exercises||{}).flatMap(([i,e])=>e.sets.filter(s=>s.done).map(s=>[k,x.gym.exList[i].n,s.weight,s.reps])))});
    const planUser=()=>{ calProfile(); buildTodayWorkout(); const g=S.sessions[dKey(vDate)].gym; g.exercises[0].sets[0]=set(135,8);
      S.history=[history('2026-09-29',[set(100,8)])]; S.mealPlans=[{name:'My own day',meals:{breakfast:[],lunch:[],dinner:[],snacks:[]},created:'2026-01-01'}];
      S.dayConfig['2099-01-05']={type:'rest',split:'auto',note:'mine'}; migrateState(); saveS(); };
    test('coach plan previews first, then changes only the plan', () => {
      planUser(); const stored=localStorage.getItem('pf_v4'), logs=planLogs();
      openPlanImport(); previewPlanText('Here is your plan:\n'+testPlan()+'\nEnjoy');
      check(localStorage.getItem('pf_v4')===stored&&!S.calTarget,'preview saved something');
      const text=el('planImportPreview').textContent;
      ['Automatic → 2300 cal','Build Muscle','Tue, Sat','800 IU','Sat, Jan 3','Coach Monday'].forEach(x=>check(text.includes(x),'preview lacks '+x+': '+text));
      el('planImportApply').click(); const d=JSON.parse(localStorage.getItem('pf_v4'));
      Object.keys(logs).forEach(x=>check(JSON.stringify(planLogs()[x])===JSON.stringify(logs[x]),x+' changed: '+JSON.stringify(logs[x])+' -> '+JSON.stringify(planLogs()[x]))); check(logs.sets.length===1,'no logged set in the fixture');
      check(d.calTarget===2300&&getCalTarget()===2300&&d.weekFocus==='muscle'&&d.macroPreset==='balanced'&&d.prefs.trackRPE&&d.prefs.remindersOff===false,'settings: '+JSON.stringify(d.prefs));
      check(String(d.setup.gymDays)==='1,3,5'&&getDayType('2099-01-03')==='run'&&getDayType('2099-01-02')==='rest','schedule');
      check(String(getSuppEnabled())==='vitd'&&d.suppConfig.find(c=>c.id==='vitd').dose===800,'supplements');
      check(d.mealPlans.length===2&&d.mealPlans[0].meals.breakfast[0].mi.calcium===300&&d.mealPlans[0].meals.breakfast[0].miPart===1,'menus: '+JSON.stringify(d.mealPlans));
      check(d.dayConfig['2099-01-05'].note==='mine'&&getDayType('2099-01-05')==='rest','own day lost');
    });
    test('importing a plan again adds nothing twice and takes back only its own dates', () => {
      planUser(); check(usePlan(testPlan()),'nothing to apply');
      check(!usePlan(testPlan())&&/already matches/.test(el('planImportPreview').textContent),'same plan still offers changes: '+el('planImportPreview').textContent);
      S.dayConfig['2099-01-02'].type='gym';
      const next=JSON.stringify({_type:'pf_plan',v:1,days:{'2099-01-10':'run'},meals:[{name:'New Monday',meals:{lunch:[planFood('Test rice',400)]}}]});
      usePlan(next);
      check(getDayType('2099-01-02')==='gym','changed day overwritten'); check(!S.dayConfig['2099-01-03'],'old plan date kept'); check(getDayType('2099-01-10')==='run','new date missing');
      check(S.mealPlans.map(p=>p.name).join()==='New Monday,My own day','menus '+S.mealPlans.map(p=>p.name)); check(S.calTarget===2300,'a part left out of the plan was changed');
      usePlan(JSON.stringify({_type:'pf_plan',v:1,days:{'2001-01-03':'run'}})); check(!S.dayConfig['2001-01-03'],'past date changed');
    });
    test('a meal logged between preview and apply survives', () => {
      planUser(); openPlanImport(); previewPlanText(testPlan());
      S.nutLog[dKey(new Date())].lunch.push({n:'Late lunch',cal:300,pro:20,carb:30,fat:8}); saveS();
      el('planImportApply').click(); check(S.nutLog[dKey(new Date())].lunch.length===1&&S.calTarget===2300,'lost the late lunch');
    });
    test('bad plans are refused in plain words and change nothing', () => {
      planUser(); const stored=localStorage.getItem('pf_v4'), good=JSON.parse(testPlan());
      const meal=f=>({meals:[{name:'X',meals:{breakfast:[f]}}]});
      const bad=[['',/No plan/],[testPlan().slice(0,-9)+'}',/incomplete/],['{"a":1}',/not a coach plan/],[JSON.stringify(S),/backup/],[testPlan({v:2}),/newer version/],
        ...[{calories:300},{calories:'2100'},{focus:'chestcore'},{focus:'constructor'},{gymDays:[1,9]},{gymDays:[1,1]},{runStart:'2026-02-31'},{trackRPE:1}].map(x=>[testPlan({settings:x}),/not a valid/]),
        [testPlan({supplements:{vitd:-1}}),/dose/],[testPlan({days:{'2099-02-30':'run'}}),/date/],[testPlan({days:{'2099-01-03':'swim'}}),/date/],
        [testPlan(meal({n:'No numbers'})),/missing cal/],[testPlan(meal(planFood('Neg',-5))),/bad number/],[testPlan(meal(planFood('Bad mi',5,{mi:{vitC:'1'}}))),/vitamin/],[testPlan({meals:[{name:'Y',meals:{brunch:[]}}]}),/unknown meal/]];
      bad.forEach(([t,re])=>{ openPlanImport(); previewPlanText(t); check(re.test(planErr()),t.slice(0,90)+' gave: '+planErr()); check(el('planImportPreview').style.display==='none'&&!_planPending,'still offered'); });
      check(localStorage.getItem('pf_v4')===stored,'a refused plan was saved'); check(good.v===1);
      openPlanImport(); previewPlanText(testPlan({name:'<img src=x onerror=1>',settings:{calories:1300,mystery:1},extra:1}));
      check(!el('planImportPreview').querySelector('img'),'name not escaped'); check(/under 1500/.test(el('planImportPreview').textContent),'no low-calorie warning'); check(/extra, mystery/.test(el('planImportPreview').textContent),'ignored parts not named');
    });
    test('a plan applied mid-workout keeps the logged sets and says the rest may be re-planned', () => {
      planUser(); vDate=new Date(); vDate.setHours(12); const k=dKey(vDate); S.dayConfig[k]={type:'gym',split:'upper'}; buildTodayWorkout();
      S.sessions[k].gym.exercises[0].sets[0]=set(135,8); const logs=planLogs(); check(logs.sets.length===2,'fixture'); saveS();
      openPlanImport(); previewPlanText(testPlan()); check(/may be re-planned/.test(el('planImportPreview').textContent),'no notice');
      el('planImportApply').click(); check(JSON.stringify(planLogs().sets)===JSON.stringify(logs.sets),JSON.stringify(planLogs().sets)); check(S.sessions[k].gym.trainingFocus==='muscle','not re-planned');
    });
    test('one meal of a saved menu can be logged on its own', () => {
      planUser(); usePlan(testPlan()); const k=dKey(new Date()); S.nutLog[k]={breakfast:[],lunch:[],dinner:[],snacks:[],water:0,waterLog:[]};
      openMealPlanner(); document.querySelector('[data-plan-meal="0-breakfast"]').click();
      check(S.nutLog[k].breakfast.length===1&&S.nutLog[k].breakfast[0].mi.vitC===12&&!S.nutLog[k].dinner.length,JSON.stringify(S.nutLog[k])); check(!el('mealPlannerModal').classList.contains('show'),'left open');
      applyMealPlan(0,k); check(S.nutLog[k].breakfast.length===1&&S.nutLog[k].dinner.length===1,'whole day');
    });
    // Streaks and weekly scores. Dates are relative to today, with the week's rest days placed
    // relative to it too, so the checks give the same result on any day.
    const ago = n => { const d=new Date(); d.setHours(12,0,0,0); d.setDate(d.getDate()-n); return dKey(d); };
    const dowAgo = n => new Date(ago(n)+'T12:00:00').getDay();
    const trained = (n, type='gym') => ({ id: 1000+n*10+type.length, date: ago(n), type, exercises: [], distance: type==='run'?3:0, duration: 30 });
    // Train every day of the week except the weekdays that fall `restAgo` days ago.
    const planWeek = (restAgo, extra) => {
      reset(); S.dayConfig={}; S.prefs.runMode=false; S.setup.runDays=[];
      S.setup.gymDays=[0,1,2,3,4,5,6].filter(d=>!restAgo.some(n=>dowAgo(n)===d)); Object.assign(S,extra||{}); S.schedLog=[]; noteSchedule();
    };
    test('streak: planned rest days neither break nor add to it, on every streak card', () => {
      planWeek([2,3]);
      S.history=[0,1,4,5].map(n=>trained(n)); updateStreak();
      check(S.streak===4&&el('streakRing').textContent==='4','ring '+S.streak);
      buildStreakDetails(); check(/^4BEST STREAK \(days\)4CURRENT/.test(el('streakDetails').textContent),el('streakDetails').textContent);
      buildAllTimeStats(); check(/Best streak: 4 training days/.test(el('allTimeStats').textContent),'all-time');
      buildStreakDisplay(); check(/4OVERALL DAYS.*4GYM \+ HOME DAYS/.test(el('streakDisplay').textContent),el('streakDisplay').textContent);
      check(_gLongestStreak()===4,'achievement streak');
      // Today still open: nothing is lost yet.
      S.history=[1,4,5].map(n=>trained(n)); updateStreak(); check(S.streak===3,'today counted as missed: '+S.streak);
    });
    test('streak: a missed planned day still breaks it', () => {
      planWeek([2]);
      S.history=[0,1,4,5].map(n=>trained(n)); updateStreak(); // 2 days ago = rest, 3 days ago = missed
      check(S.streak===2,'missed day ignored: '+S.streak);
      S.history=[2,3].map(n=>trained(n)); updateStreak(); check(S.streak===0,'missed yesterday: '+S.streak);
    });
    test('streak: a day set to Rest in time is planned, one marked Rest afterwards is not', () => {
      planWeek([]);
      S.history=[0,1,3,4].map(n=>trained(n)); S.dayConfig[ago(2)]={type:'rest'};
      check(trainingStreak().current===4,'rest set on the day itself: '+trainingStreak().current);
      S.dayConfig={}; openDayModal(ago(2)); setDType('rest'); saveDayConfig();
      check(getDayType(ago(2))==='rest','the calendar must show the edit');
      check(trainingStreak().current===2,'late rest saved the streak: '+trainingStreak().current);
      // Today through the same buttons is in time.
      openDayModal(ago(0)); setDType('rest'); saveDayConfig(); check(plannedDayType(ago(0))==='rest'&&!S.dayConfig[ago(0)].planned,'today');
    });
    test('streak: changing the weekly schedule does not re-judge past days', () => {
      planWeek([2]);
      S.schedLog=[{from:'',gym:S.setup.gymDays.slice().sort(),run:[]}];
      S.history=[0,1,3,4].map(n=>trained(n)); check(trainingStreak().current===4,'before');
      const old=S.setup.gymDays.slice();
      S.setup.gymDays=[0,1,2,3,4,5,6]; saveS();
      check(S.schedLog.length===2&&S.schedLog[1].from===ago(0),'change not recorded: '+JSON.stringify(S.schedLog));
      check(trainingStreak().current===4,'old rest day became a miss');
      S.setup.gymDays=old; saveS(); check(S.schedLog.length===1,'changing back must leave no entry');
      // The reverse: a day that was missed stays missed after it leaves the schedule.
      planWeek([]); S.history=[0,1,3,4].map(n=>trained(n));
      S.setup.gymDays=[0,1,2,3,4,5,6].filter(d=>d!==dowAgo(2)); saveS();
      check(trainingStreak().current===2,'missed day excused: '+trainingStreak().current);
    });
    test('streak: gym and run streaks each follow their own planned days', () => {
      planWeek([]); S.prefs.runMode=true; S.setup.gymDays=[dowAgo(0),dowAgo(2)]; S.setup.runDays=[dowAgo(1),dowAgo(3)]; S.schedLog=[]; noteSchedule();
      S.history=[trained(0,'home'),trained(1,'run'),trained(2),trained(3,'run')];
      check(trainingStreak('gym').current===2&&trainingStreak('run').current===2&&trainingStreak().current===4,JSON.stringify([trainingStreak('gym'),trainingStreak('run')]));
      S.history=S.history.filter(h=>h.date!==ago(1)); check(trainingStreak('run').current===0,'missed run ignored');
    });
    test('history and saved state survive the streak update; old saves gain only the schedule log', () => {
      planWeek([2]); S.history=[0,1,3].map(n=>trained(n)).concat(trained(1,'home')); delete S.schedLog;
      const before=JSON.stringify([S.history,S.dayConfig,S.setup]);
      migrateState(); updateStreak(); buildGoalsPage(); saveS();
      check(JSON.stringify([S.history,S.dayConfig,S.setup])===before,'state rewritten');
      check(S.schedLog.length===1&&S.schedLog[0].from==='','baseline entry');
      S.schedLog='broken'; noteSchedule(); check(S.schedLog.length===1,'malformed log not repaired');
    });
    test('week score counts home workouts, one per day', () => {
      planWeek([]); S.setup.gymDays=[1,2,3,4]; S.nutLog={};
      const score=()=>{ buildWeeklyScorecard(); const t=el('weeklyScorecard').textContent; return t.match(/(\d+\/4)GYM \+ HOME.*?(\d+)Week Score/).slice(1).join(' '); };
      S.history=[trained(0)]; const gym=score(); check(gym==='1/4 14','gym: '+gym);
      S.history=[trained(0,'home')]; check(score()===gym,'home: '+score());
      S.history=[trained(0),trained(0,'home')]; check(score()===gym,'same day counted twice: '+score());
      S.history=[trained(0,'run')]; check(score()==='0/4 0','a run counted as lifting: '+score());
      S.setup.gymDays=[dowAgo(0)]; S.history=[trained(0,'home')]; buildActiveGoals();
      check(/1 \/ 1 sessions/.test(el('goalsActiveList').textContent),'Goals weekly schedule');
    });
    reset(); saveS();
    return results;
  });
  for (const id of ['home','today','plan','equipment','marathon','body','nutrition','goals','progress','history']) {
    await page.evaluate(id=>{document.querySelectorAll('.mo').forEach(m=>m.classList.remove('show'));switchPage(id);},id);
    await page.waitForTimeout(120);
    const overflow=await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1);
    results.push({name:`phone page ${id}`,pass:!overflow,error:overflow?'horizontal overflow':undefined});
  }
  // Weekly coach summary. Every number here is made up.
  results.push(...await page.evaluate(async () => {
    const results = [], keep = S, share = navigator.share, clip = navigator.clipboard;
    const test = async (name, fn) => { try { await fn(); results.push({ name, pass: true }); } catch (e) { results.push({ name, pass: false, error: e.message }); } };
    const check = (ok, msg) => { if (!ok) throw new Error(msg); };
    const today = '2026-10-22'; // a Thursday: weeks start Sep 28, Oct 5, Oct 12, Oct 19
    const fresh = () => {
      S = initS(); migrateState(); S.weights = []; S.weekFocus = 'tone'; S.setup.gymDays = [1,2,4,5]; S.setup.runDays = [6];
      S.profile.goalWeight = 170; S.dayConfig = {}; S.sessions = {}; S.schedLog = []; noteSchedule();
    };
    const week = (text, label) => { const t = text.split('\n\n').find(b => b.startsWith('WEEK OF ' + label)); check(t, 'no week ' + label + ' in:\n' + text); return t; };
    const has = (text, line) => check(text.split('\n').includes(line), `missing "${line}" in:\n${text}`);
    const set = (weight, reps, extra) => ({ weight: String(weight), reps: String(reps), type: 'wk', done: true, ...extra });
    const lift = (date, sets, extra) => ({ id: Date.parse(date), date, type: 'gym', gymId: S.activeGymId, cardioMins: 20, exercises: [{ name: 'Bench Press (Barbell)', sets }], ...extra });
    const food = (cal, pro) => ({ lunch: [{ n: 'Test meal', cal, pro }] });

    await test('coach summary: weekly averages count only logged days', () => {
      fresh();
      S.weights = [{date:'2026-10-05',w:201},{date:'2026-10-12',w:200},{date:'2026-10-14',w:199},{date:'2026-10-18',w:198}];
      S.measurements = [{date:'2026-10-13',waist:38.5}];
      S.nutLog = {'2026-10-12':food(2000,150),'2026-10-13':food(2200,170),'2026-10-14':food(300,20)};
      S.recovery = {'2026-10-12':{sleepH:7,energy:4},'2026-10-13':{sleepH:8,soreness:2}};
      const w = week(buildCoachSummary(today), 'OCT 12');
      has(w, 'Weight: 199 lbs average, 3 weigh-ins (-2 from the week before)');
      has(w, 'Waist: 38.5 in (Oct 13)');
      has(w, 'Food: 2,100 cal and 160 g protein a day, 2 of 7 days logged (1 day under 500 cal left out)');
      has(w, 'Sleep: 7.5 h a night, 2 of 7 nights logged');
      has(w, 'Recovery check-ins, 1 to 5 (soreness 5 is worst): energy 4 (1 day), soreness 2 (1 day)');
    });
    await test('coach summary: missing data reads as missing, never zero', () => {
      fresh(); const text = buildCoachSummary(today), w = week(text, 'OCT 5');
      ['Weight: not logged','Waist: not measured','Food: not logged','Workouts: 0 done, 4 planned','Runs: 0 done, 1 planned','Cardio: none logged','Sleep: not logged','Recovery check-ins, 1 to 5 (soreness 5 is worst): not logged'].forEach(l => has(w, l));
      has(text, 'No main lifts logged'); check(text.includes('Daily targets: '+getAutoCalTarget().toLocaleString('en-US')+' cal (automatic), '), text);
      check(!/NaN|undefined|null|Infinity/.test(text), text);
      ['Steps a day (not tracked in the app): ____','Energy, 1 to 5: ____','Hunger, 1 to 5: ____','Soreness, 1 to 5 (5 is worst): ____','Pain, where and how bad: ____'].forEach(l => has(text, l));
    });
    await test('coach summary: the week in progress is marked and today\'s food waits', () => {
      fresh(); S.nutLog = {'2026-10-21':food(2000,150),'2026-10-22':food(900,40)};
      const w = week(buildCoachSummary(today), 'OCT 19 (so far)');
      has(w, 'Food: 2,000 cal and 150 g protein a day, 1 of 3 days logged');
      has(w, 'Workouts: 0 done, 4 planned (3 up to today)');
      has(week(buildCoachSummary('2026-10-19'), 'OCT 19 (so far)'), 'Food: no finished days yet');
    });
    await test('coach summary: workouts, day changes, runs and unsaved sessions', () => {
      fresh(); S.dayConfig['2026-10-16'] = { type: 'rest' };
      S.history = [lift('2026-10-12',[set(150,8)]), lift('2026-10-13',[set(100,8)],{type:'home',gymId:'home',cardioMins:10}),
        {id:1,date:'2026-10-17',type:'run',distance:3.1,duration:30,status:'completed'},{id:2,date:'2026-10-18',type:'run',distance:9,duration:90,status:'skipped'}];
      S.sessions['2026-10-15'] = { gym: { exercises: { 0: { sets: [set(150,8)] } } } };
      const w = week(buildCoachSummary(today), 'OCT 12');
      has(w, 'Workouts: 2 done, 3 planned, 1 at home, 1 started but not saved');
      has(w, 'Runs: 1 done, 1 planned'); has(w, 'Cardio: 30 min in workouts, running 3.1 mi in 30 min');
      S.prefs.runMode = false; S.history = [];
      check(!/^Runs:/m.test(buildCoachSummary(today)), 'run line shown with running off');
    });
    await test('coach summary: main lifts use comparable work sets, gym and home apart', () => {
      fresh();
      S.history = [lift('2026-09-29',[set(150,8),set(300,5,{type:'wu'})]), lift('2026-10-13',[set(155,8),set(155,9),set(400,3,{spec:true}),set(400,3,{done:false})]),
        lift('2026-10-14',[set(100,10)],{type:'home',gymId:'home'}), lift('2026-10-23',[set(500,5)])];
      const text = buildCoachSummary(today);
      has(text, 'Bench Press (Barbell): 150 x 8 | none | 155 x 9 | none');
      has(text, 'Bench Press (Barbell) (home): none | none | 100 x 10 | none');
    });
    await test('coach summary: an imported plan sets the target and leaves past weeks as planned', () => {
      fresh(); S.schedLog = []; S.setup.gymDays = [1,2,4,5]; S.setup.runDays = [6]; noteSchedule();
      const now = dKey(new Date()), weekAgo = coachWeeks(now, 2)[0][0], label = _coachDate(weekAgo).toUpperCase();
      openPlanImport(); previewPlanText(JSON.stringify({_type:'pf_plan',v:1,settings:{calories:2300,macroPreset:'balanced',gymDays:[1,3],runDays:[2,4,6]}}));
      el('planImportApply').click();
      check(S.schedLog.length === 2 && S.schedLog[1].from === now, 'schedule change not dated: ' + JSON.stringify(S.schedLog));
      const text = buildCoachSummary(now), w = week(text, label);
      has(w, 'Workouts: 0 done, 4 planned'); has(w, 'Runs: 0 done, 1 planned');
      has(text, 'Daily targets: 2,300 cal (set by you), ' + getMacroGoals(2300).pro + ' g protein');
    });
    await test('coach summary: kg and cm follow the unit setting', () => {
      fresh(); S.profile.weightUnit = 'kg'; S.weights = [{date:'2026-10-12',w:200}]; S.measurements = [{date:'2026-10-12',waist:40}];
      const w = week(buildCoachSummary(today), 'OCT 12');
      has(w, 'Weight: 90.7 kg average, 1 weigh-in'); has(w, 'Waist: 101.6 cm (Oct 12)');
    });
    await test('coach summary: labs, blood pressure, medication, notes and name stay out', () => {
      fresh(); S.profile.name = 'ZZNAME'; S.health = [{date:'2026-10-12',sys:987,dia:876,a1c:76.5}];
      S.suppLog = {'2026-10-12':{ZZMED:true}}; S.suppConfig = [{id:'ZZMED',name:'ZZMED'}]; S.workoutNotes = {'2026-10-12':'ZZNOTE'};
      S.history = [lift('2026-10-12',[set(150,8)],{notes:'ZZNOTE'})]; S.checkins = [{week:'2026-10-12',mood:3,soreness:3,sleep:'ok',notes:'ZZNOTE'}];
      const text = buildCoachSummary(today);
      check(!/ZZ|987|876|76\.5|blood|medic/i.test(text), text);
    });
    await test('coach summary: building it changes no saved data', () => {
      fresh(); S.history = [lift('2026-10-12',[set(150,8)])]; const before = JSON.stringify(S);
      buildCoachSummary(today); check(JSON.stringify(S) === before, 'state changed');
    });
    const setNav = (key, value) => Object.defineProperty(navigator, key, { value, configurable: true });
    const settle = () => new Promise(r => setTimeout(r, 20));
    await test('coach summary: buttons open it, share edits, and a cancelled share stays quiet', async () => {
      fresh(); let shared = null, copied = null;
      const buttons = [...document.querySelectorAll('button[onclick="openCoachSummary()"]')];
      check(buttons.length === 2, 'expected the Settings and Goals buttons');
      setNav('clipboard', { writeText: t => { copied = t; return Promise.resolve(); } });
      setNav('share', d => { shared = d; return Promise.resolve(); });
      buttons[0].click(); check(el('coachModal').classList.contains('show'), 'not opened');
      check(el('coachText').value.startsWith('WEEKLY COACH SUMMARY'), 'empty text');
      el('coachText').value += '\nEDITED'; el('coachModal').querySelector('.btn-p').click(); await settle();
      check(shared && shared.text.endsWith('EDITED') && copied === null, 'edit not shared');
      setNav('share', () => Promise.reject(Object.assign(new Error('x'), { name: 'AbortError' }))); shareCoachSummary(); await settle();
      check(copied === null, 'cancelled share copied');
      setNav('share', () => Promise.reject(new Error('blocked'))); shareCoachSummary(); await settle();
      check(copied && copied.endsWith('EDITED'), 'failed share did not copy');
      copied = null; setNav('share', undefined); shareCoachSummary(); await settle();
      check(copied && copied.endsWith('EDITED'), 'no share sheet: did not copy');
      closeModal('coachModal');
    });
    delete navigator.share; delete navigator.clipboard;
    if (navigator.share !== share || navigator.clipboard !== clip) results.push({ name: 'coach summary: browser share and copy restored', pass: false });
    S = keep;
    return results;
  }));
  const modalResults=await page.evaluate(()=>{
    const results=[];
    for(const m of document.querySelectorAll('.mo')){
      m.classList.add('show');const box=m.querySelector('.modal')||m.firstElementChild;
      const overflow=box&&box.scrollWidth>box.clientWidth+2;
      results.push({name:`modal ${m.id}`,pass:!overflow,error:overflow?`${box.scrollWidth} > ${box.clientWidth}`:undefined});m.classList.remove('show');
    }
    return results;
  });
  results.push(...modalResults);
  await page.evaluate(()=>{switchPage('today');document.querySelectorAll('.mo').forEach(m=>m.classList.remove('show'));});
  await page.screenshot({path:path.join(output,'phone.png'),fullPage:true});
  await page.evaluate(()=>{document.querySelector('#wContent details').open=true;document.querySelector('#wContent details').scrollIntoView();});
  await page.screenshot({path:path.join(output,'guidance.png')});
  // Persist a real save, reload, then restore via the actual JSON-file import UI.
  await page.evaluate(()=>{
    const k=dKey(vDate);S.sessions[k].gym.exercises[0].sets[0]={weight:'100',reps:'8',type:'wk',done:true};
    doSaveWorkout(3,'backup regression');
    // A real Home save on a live day, plus a run, so the backup holds every session type.
    const d=new Date();d.setDate(d.getDate()+3);d.setHours(12,0,0,0);vDate=d;const hk=dKey(d);
    switchPage('today');cMode='gym';buildTodayWorkout();switchMode('home');
    const h=S.sessions[hk].home;h.exercises[0].sets[0]={...h.exercises[0].sets[0],reps:'10',done:true};doSaveWorkout(4,'home backup');
    switchMode('gym');vDate=new Date(k+'T12:00:00');
    S.history.push({id:Date.now()+7,date:k,type:'run',distance:3.1,duration:28,status:'completed'});
    S.nutLog[k]={lunch:[{n:'Backup meal',cal:300,pro:25,carb:35,fat:7}],water:500};
    saveS();
  });
  await page.reload();await page.waitForTimeout(2300);
  results.push({name:'reload retains selected goal',pass:await page.evaluate(()=>S.weekFocus==='tone')});
  // Export through the app's own Export button path and keep the downloaded file.
  await page.evaluate(()=>{S.calTarget=1900;saveS();});
  const downloadPromise=page.waitForEvent('download');await page.evaluate(()=>exportData());
  const exported=fs.readFileSync(await (await downloadPromise).path(),'utf8');
  results.push({name:'export holds gym, home and run history',pass:['gym','home','run'].every(t=>JSON.parse(exported).history.some(h=>h.type===t))});
  // A malformed Home entry is refused by the file picker and leaves the saved state alone.
  const before=await page.evaluate(()=>localStorage.getItem(SK));
  const badFile=JSON.parse(exported);badFile.history.find(h=>h.type==='home').exercises='broken';
  let chooserPromise=page.waitForEvent('filechooser');await page.evaluate(()=>importData());
  await (await chooserPromise).setFiles({name:'bad-backup.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(badFile))});
  await page.waitForTimeout(300);
  results.push({name:'malformed Home backup refused without touching saved data',pass:await page.evaluate(b=>!document.querySelector('#confirmModal.show')&&localStorage.getItem(SK)===b,before)});
  await page.evaluate(()=>{S.history=[];S.nutLog={};delete S.calTarget;saveS();});
  chooserPromise=page.waitForEvent('filechooser');await page.evaluate(()=>importData());
  const chooser=await chooserPromise;await chooser.setFiles({name:'test-backup.json',mimeType:'application/json',buffer:Buffer.from(exported)});
  const confirmShown=await page.waitForSelector('#confirmModal.show',{timeout:5000}).then(()=>true,()=>false);
  if(confirmShown){await page.locator('#confirmModal button').filter({hasText:/confirm|yes|restore/i}).last().click();await page.waitForTimeout(200);}
  else results.push({name:'exported backup accepted by import',pass:false,error:await page.evaluate(()=>(el('toast')||{}).textContent||'restore prompt never shown')});
  results.push({name:'backup with Gym + Home + Run restored through real file picker',pass:await page.evaluate(()=>S.weekFocus==='tone'&&S.history.length===3&&['gym','home','run'].every(t=>S.history.some(h=>h.type===t))&&S.history.find(h=>h.type==='gym').notes==='backup regression'&&S.history.find(h=>h.type==='gym').exercises[0].sets[0].weight==='100'&&S.history.find(h=>h.type==='home').notes==='home backup'&&Object.values(S.nutLog).some(d=>d&&d.lunch&&d.lunch[0]&&d.lunch[0].n==='Backup meal'))});
  results.push({name:'own calorie target survives export and import',pass:await page.evaluate(()=>S.calTarget===1900&&getCalTarget()===1900&&el('nr-cal-goal').textContent==='/ 1900')});
  await page.evaluate(()=>navigator.serviceWorker.ready);
  await page.context().setOffline(true);await page.reload();
  await page.waitForFunction(()=>typeof S!=='undefined'&&S.weekFocus==='tone');
  results.push({name:'offline service worker reload retains workout state',pass:true});
  await page.context().setOffline(false);
  if(!process.env.APP_URL){
    for(const [route,status] of [['/.git/config',404],['/ANTHROPIC_KEY_LOCAL.txt',404],['/%ZZ',400]]){
      const response=await fetch('http://localhost:18753'+route);
      results.push({name:`development server rejects ${route}`,pass:response.status===status});
    }
  }
  fs.writeFileSync(path.join(output,'results.json'),JSON.stringify({results,errors},null,2));
  for (const r of results) console.log(`${r.pass ? 'PASS' : 'FAIL'} ${r.name}${r.error ? ': '+r.error : ''}`);
  console.log('Browser errors:', JSON.stringify(errors));
  assert.equal(results.filter(r=>!r.pass).length + errors.length, 0, 'verification failures');
})().catch(e=>{console.error(e.stack);process.exitCode=1;}).finally(async()=>{if(browser)await browser.close();if(server)server.kill();});
