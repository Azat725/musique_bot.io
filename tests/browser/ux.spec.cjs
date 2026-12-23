const {test,expect}=require('@playwright/test');
const tracks=Array.from({length:12},(_,i)=>({id:`track${String(i).padStart(6,'0')}`,title:`Song ${i}`,artist:'Artist',duration:180,cover:''}));
async function boot(page,patch={},api={}) {
  await page.addInitScript((patch)=>{
    localStorage.setItem('musique.settings',JSON.stringify({storiesSeen:true,themeModeSet:true,lang:'en',theme:'light',sounds:false,deviceHints:{record:true,'radio-car':true,'radio-home':true},...patch}));
    HTMLMediaElement.prototype.play=function(){window.__audioAttempts=(window.__audioAttempts||0)+1;return Promise.resolve();};
  },patch);
  await page.route('**/*',async(route)=>{
    const url=new URL(route.request().url());
    if(url.pathname.startsWith('/api/')) {
      const data={
        '/api/guest':{session:'test'},'/api/me':{user:{id:-1,kind:'guest'},token:'test'},'/api/home':{recent:tracks,genres:[]},'/api/recommend':{tracks},'/api/likes':{tracks},'/api/history/ids':{ids:[]},'/api/playlists':{playlists:[]},'/api/artists':{artists:[]},'/api/state':{settings:null,queue:null},'/api/suggest':{suggestions:['Miles Davis','Miles Davis Kind of Blue']},'/api/search':{tracks,more:[],artists:[]},'/api/lyrics/track000000':{lyrics:null},'/api/radio':{tracks},
      }[url.pathname]||{};
      return route.fulfill({json:url.pathname in api?api[url.pathname]:data});
    }
    if(url.hostname!=='127.0.0.1')return route.abort();
    return route.continue();
  });
  await page.goto('/?api=http://127.0.0.1:18761');
  await expect(page.locator('#nav')).toBeVisible();
  await expect(page.locator('.boot')).toHaveCount(0);
}
test('Side B follows recommendations, plays a mix and remembers collapsed help',async({page})=>{
  await boot(page);
  const card=page.locator('.section--later + .side-b');
  await expect(card.locator('details p')).toBeVisible();
  await card.locator('summary').click();
  await expect(card.locator('details p')).toBeHidden();
  await page.reload();
  await expect(card.locator('summary')).toBeVisible();
  await expect(card.locator('details p')).toBeHidden();
  await card.getByRole('button',{name:'Play Side B'}).click();
  await expect.poll(()=>page.evaluate(async()=>(await import('/js/player.js')).player.queue.length)).toBeGreaterThan(0);
});
async function settings(page) {
  await page.locator('[data-tab="settings"]').click();
  await expect(page.locator('.settings-view')).toBeVisible();
}
test('Russian player action labels fit without truncation',async({page})=>{
  await boot(page,{lang:'ru',bareDeck:true});
  await page.evaluate(async(track)=>{const {player}=await import('/js/player.js');player.queue=[track];player.index=0;const {openPlayer}=await import('/js/vinyl.js');openPlayer();},tracks[0]);
  const actions=page.locator('.fp__extra');
  await actions.locator('[data-lyrics]').evaluate(button=>button.hidden=false);
  for(const width of [320,375,490,1280]){
    await page.setViewportSize({width,height:812});
    await expect.poll(()=>actions.locator('.pill span').evaluateAll(labels=>labels.every(label=>{
      const box=label.getBoundingClientRect(),button=label.parentElement.getBoundingClientRect();
      return label.scrollWidth<=label.clientWidth+1 && box.right<=button.right && button.left>=0 && button.right<=innerWidth && button.bottom<=innerHeight+1;
    }))).toBe(true);
  }
});
test('settings apply at once: a player, its colour and a theme in one tap each',async({page})=>{
  await boot(page); await settings(page);
  await page.locator('[data-picks="playerMode"] [data-value="cd"]').click();
  await expect(page.locator('html')).toHaveAttribute('data-player','cd');
  await page.locator('[data-swatches="cdColor"] [data-value="blue"]').click();
  await expect(page.locator('html')).toHaveAttribute('data-cd','blue');
  await page.locator('[data-picks="colorTheme"] [data-value="ussr"]').click();
  await expect(page.locator('html')).toHaveAttribute('data-theme','ussr');
  await expect(page.locator('select, [data-apply]')).toHaveCount(0);
});
test('modal Escape returns focus to its opener',async({page})=>{
  await boot(page); await settings(page);
  const button=page.locator('[data-action="presets"]'); await button.click();
  await expect(page.locator('.sheet.is-open')).toBeVisible();await page.keyboard.press('Escape');
  await expect(button).toBeFocused();
});
test('saved looks are put back on in one tap',async({page})=>{
  await boot(page);await settings(page);await page.locator('[data-action="presets"]').click();
  await page.getByRole('button',{name:'Save current look',exact:true}).click();
  await page.locator('.dialog input').fill('Evening');await page.getByRole('button',{name:'Save',exact:true}).click();
  expect(await page.evaluate(()=>JSON.parse(localStorage.getItem('musique.settings')).lookPresets.length)).toBe(1);
  await page.locator('[data-picks="colorTheme"] [data-value="noir"]').click();
  await page.locator('[data-action="presets"]').click();await page.getByRole('button',{name:/^Evening/}).click();await page.getByRole('button',{name:'Put it on',exact:true}).click();
  await expect(page.locator('html')).not.toHaveAttribute('data-theme','noir');
});
test('search suggestions support keyboard; results survive a failed refresh and retry',async({page})=>{
  await boot(page); await page.locator('[data-tab="search"]').click();
  // Choose a suggestion between the 200 ms completion and 350 ms search timers.
  await page.clock.install({time:new Date('2026-02-01T10:00:00Z')});
  await page.clock.pauseAt(new Date('2026-02-01T10:00:01Z'));
  const queries=[];
  page.on('request',request=>{
    const url=new URL(request.url());
    if(url.pathname==='/api/search') queries.push(url.searchParams.get('q'));
  });
  const input=page.locator('input[role="combobox"]'); await input.fill('Miles');
  await page.clock.runFor(220);
  await expect(page.locator('.suggest__item').first()).toBeVisible(); await input.press('ArrowDown');
  await expect(input).toHaveAttribute('aria-activedescendant','suggestion-0');await input.press('Enter');
  await expect(page.locator('.search__body .track')).toHaveCount(12);
  await page.clock.runFor(400);
  await page.clock.resume();
  await page.route('**/api/search?**',route=>route.fulfill({status:503,json:{}}));
  await input.fill('new query');await expect(page.locator('.search__status')).toContainText('Could not load');
  await expect(page.locator('.search__body .track')).toHaveCount(12);
  expect(queries).toEqual(['Miles Davis','new query']);
  await page.unroute('**/api/search?**');await page.getByRole('button',{name:'Retry',exact:true}).click();
  await expect(page.locator('.search__status')).toBeEmpty();
});
test('unlike can be undone from the library',async({page})=>{
  await boot(page);await page.locator('[data-tab="library"]').click();await page.locator('[data-go="likes"]').click();
  await expect(page.locator('.track')).toHaveCount(12);
  await page.locator('.track__like').first().click();await expect(page.locator('.track:not(.is-removing)')).toHaveCount(11);
  await page.locator('.toast__action').click();await expect(page.locator('.track')).toHaveCount(12);
});
test('queue removal and undo preserve the current track; new queues reject old undo',async({page})=>{
  await boot(page);
  await page.evaluate(async(tracks)=>{const {player}=await import('/js/player.js');player._load=()=>{};player.playQueue(tracks);const {openQueue}=await import('/js/queue.js');openQueue();},tracks.slice(0,3));
  await expect(page.locator('.queue__summary')).toContainText('2');
  await page.locator('.qrow__remove').first().click();await expect(page.locator('.queue__list .qrow')).toHaveCount(1);
  await page.locator('.toast__action').click();await expect(page.locator('.queue__list .qrow')).toHaveCount(2);
  await page.locator('.queue__clear').click();await page.evaluate(async(tracks)=>{const {player}=await import('/js/player.js');player.playQueue([tracks[4]]);},tracks);
  await page.locator('.toast__action').click();await expect(page.locator('.queue__list .qrow')).toHaveCount(0);
});
test('downloads screen can pause and resume without deleting liked songs',async({page})=>{
  await boot(page);await settings(page);await page.locator('[data-action="downloads"]').click();
  await page.locator('[data-pause]').click();await expect(page.locator('[data-pause]')).toHaveText('Resume');
  await page.locator('[data-pause]').click();await expect(page.locator('[data-pause]')).toHaveText('Pause');
});
test('radio: the receiver decides the era, its keys tune stations; all device modes open without audio',async({page})=>{
  await boot(page,{playerMode:'radio-car'});await settings(page);
  await page.locator('[data-action="receiver"]').click();
  await page.locator('.garage__item[data-id="w123"]').click();
  expect(await page.evaluate(()=>JSON.parse(localStorage.getItem('musique.settings')).radioCar)).toBe('w123');
  await page.evaluate(async()=>{const {openControlPanel}=await import('/js/eq.js');openControlPanel();});
  await expect(page.locator('[data-seg="speed"]')).toHaveCount(0);
  await expect(page.locator('[data-seg="radioRain"]')).toBeVisible();
  await page.keyboard.press('Escape');
  for(const mode of ['record','turntable','cassette','reel','cd','phonograph','radio-car','radio-home']){
    await page.evaluate(async({mode,tracks})=>{const {updateSettings}=await import('/js/store.js');const {player}=await import('/js/player.js');updateSettings({playerMode:mode,deviceHints:{[mode]:true}});player.queue=[tracks[0]];player.index=0;const {openPlayer}=await import('/js/vinyl.js');openPlayer();},{mode,tracks});
    await expect(page.locator(`.fp.is-${mode}.is-open`)).toBeVisible();
    await page.locator('.fp [data-close]').click();
  }
  expect(await page.evaluate(()=>window.__audioAttempts||0)).toBe(0);
});
test('radio: Home and Settings show the chosen receiver at once',async({page})=>{
  await boot(page,{playerMode:'radio-car',radioCar:'fiat500'});
  await expect(page.locator('.radio-card .section__title')).toHaveText('Fiat 500');
  await page.evaluate(async()=>{ const m=await import('/js/store.js'); m.updateSettings({radioCar:'ds'}); });
  await expect(page.locator('.radio-card .section__title')).toHaveText('Citroën DS');
  await expect(page.locator('.radio-card .shelf__sub')).toContainText('1965');
  await settings(page);
  await expect(page.locator('[data-action="receiver"]')).toContainText('Citroën DS');
  await page.evaluate(async()=>{ const m=await import('/js/store.js'); m.updateSettings({radioCar:'volga'}); });
  await expect(page.locator('[data-action="receiver"]')).toContainText('ГАЗ-21');
  await page.locator('[data-tab="home"]').click();
  await expect(page.locator('.radio-card .section__title')).toContainText('ГАЗ-21');
});
test('radio: the Garage lists every car and can be narrowed to one country',async({page})=>{
  await boot(page,{playerMode:'radio-car'});
  await page.locator('[data-change]').first().click();
  const cars=await page.evaluate(async()=>{const {RECEIVERS}=await import('/js/devices/receivers.js');const all=RECEIVERS.filter((r)=>r.kind==='car'),fr=all.filter((r)=>r.country==='fr').sort((a,b)=>a.year-b.year);return {all:all.length,fr:fr.length,firstFr:fr[0].name};});
  await expect(page.locator('.garage__item')).toHaveCount(cars.all);
  await page.locator('.garage__filter [data-country="fr"]').click();
  await expect(page.locator('.garage__item:visible')).toHaveCount(cars.fr);
  await expect(page.locator('.garage__item:visible .garage__meta')).toHaveText(Array(cars.fr).fill(/France/));
  await page.locator('.garage__item:visible').first().click();
  await expect(page.locator('.radio-card .section__title')).toHaveText(cars.firstFr);
});
test('drive: the mini game asks first, drives only on the road, tunes by holding the radio, leaves on Escape and talks to no server',async({page})=>{
  test.setTimeout(60000);
  await page.setViewportSize({width:812,height:375});
  const requests=[];
  page.on('request',(r)=>{ if(new URL(r.url()).pathname.startsWith('/api/')) requests.push(new URL(r.url()).pathname); });
  await boot(page,{playerMode:'radio-car',firstUse:Date.now()}); // the day of first use is already stamped: nothing else is saved meanwhile
  await page.evaluate(async(tracks)=>{const {player}=await import('/js/player.js');const {openPlayer}=await import('/js/vinyl.js');player.queue=[tracks[0]];player.index=0;openPlayer();},tracks);
  await expect(page.locator('.fp.is-radio-car.is-open')).toBeVisible();
  await page.locator('[data-drive]').click();
  await expect(page.locator('.sheet .drive-warn')).toBeVisible(); // the warning comes first
  await page.locator('.sheet__cancel').click();
  await expect(page.locator('.drive')).toHaveCount(0);
  await expect(page.locator('.sheet')).toHaveCount(0);
  await page.locator('[data-drive]').click();
  await page.locator('.sheet .sheet__item').first().click();
  await expect(page.locator('.drive')).toBeVisible();
  await expect(page.locator('.drive .rx-needle').first()).toBeAttached(); // the car's own dashboard, alive
  const coloursSeen=await page.evaluate(()=>{const c=document.querySelector('.drive__view'),d=c.getContext('2d').getImageData(0,0,c.width,Math.round(c.height*.5)).data,seen=new Set();for(let i=0;i<d.length;i+=4*97)seen.add(d[i]+','+d[i+1]+','+d[i+2]);return seen.size;});
  expect(coloursSeen).toBeGreaterThan(8); // the town is drawn, not a blank canvas
  const quiet=requests.length;
  await page.keyboard.down('w');
  await page.waitForTimeout(2500);
  await page.keyboard.down('d');
  await page.waitForTimeout(3500);
  await page.keyboard.up('d');await page.keyboard.up('w');
  const state=await page.evaluate(async()=>{const g=(await import('/js/drive/game.js')).driveState(),P=await import('/js/drive/physics.js');return {v:g.car.v,odo:g.car.odo,onRoad:P.outline(g.car).every(([x,y])=>g.world.onRoad(x,y))};});
  expect(state.odo).toBeGreaterThan(5);
  expect(state.onRoad).toBe(true);
  expect(requests.length).toBe(quiet); // driving sends nothing
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  const before=await page.evaluate(()=>JSON.parse(localStorage.getItem('musique.settings')).radioStation||'');
  const box=await page.locator('.dv-radio').boundingBox();
  await page.mouse.move(box.x+box.width/2,box.y+box.height/2);
  await page.mouse.down();await page.waitForTimeout(800);await page.mouse.up(); // a short press does nothing
  expect(await page.evaluate(()=>JSON.parse(localStorage.getItem('musique.settings')).radioStation||'')).toBe(before);
  await page.mouse.down();await page.waitForTimeout(2900);await page.mouse.up(); // held for 2.5 seconds: the next station
  expect(await page.evaluate(()=>JSON.parse(localStorage.getItem('musique.settings')).radioStation||'')).not.toBe(before);
  const held=await page.evaluate(()=>JSON.parse(localStorage.getItem('musique.settings')).radioStation||'');
  await page.keyboard.press('n'); // the key does the same as holding the radio
  await expect.poll(()=>page.evaluate(()=>JSON.parse(localStorage.getItem('musique.settings')).radioStation||'')).not.toBe(held);
  await page.keyboard.press('Shift+N'); // and Shift goes back
  await expect.poll(()=>page.evaluate(()=>JSON.parse(localStorage.getItem('musique.settings')).radioStation||'')).toBe(held);
  await page.keyboard.press('Escape');
  await expect(page.locator('.drive')).toHaveCount(0);
  await expect(page.locator('body')).not.toHaveClass(/drive-open/);
  await expect(page.locator('.fp.is-open')).toBeVisible(); // back in the player
  await expect(page.locator('.sheet')).toHaveCount(0);
  await page.setViewportSize({width:375,height:812});
  await page.locator('[data-drive]').click();await page.locator('.sheet .sheet__item').first().click();
  await expect(page.locator('.drive__rotate')).toBeVisible(); // held upright: asks to turn the phone
  await page.keyboard.press('Escape');
  await page.locator('.fp [data-close]').click();
  await page.evaluate(async()=>{const {updateSettings}=await import('/js/store.js');updateSettings({playerMode:'record'});const {openPlayer}=await import('/js/vinyl.js');openPlayer();});
  await expect(page.locator('[data-drive]')).toBeHidden(); // only a car can be driven
});
test('support: after two weeks one page offers to support the author through the bot, only once',async({page})=>{
  test.setTimeout(60000);
  const day=24*3600*1000;
  await page.addInitScript(()=>{window.__opened=[];window.open=(u)=>{window.__opened.push(u);return null;};});
  await boot(page,{firstUse:Date.now()-5*day});
  await page.waitForTimeout(5000);
  await expect(page.locator('.stories')).toHaveCount(0); // five days: not yet
  await page.evaluate(async(d)=>{const {updateSettings}=await import('/js/store.js');updateSettings({firstUse:Date.now()-15*d});const m=await import('/js/stories.js');m.maybeShowSupport();},day);
  await expect(page.locator('.stories')).toBeVisible();
  await page.keyboard.press('ArrowRight');
  await expect(page.locator('[data-support]')).toBeVisible();
  await page.locator('[data-support]').click();
  expect(await page.evaluate(()=>window.__opened)).toEqual(['https://t.me/musiqueenbot']);
  await expect(page.locator('.stories')).toHaveCount(0);
  expect(await page.evaluate(()=>JSON.parse(localStorage.getItem('musique.settings')).supportAsked)).toBe(true);
  await page.evaluate(async()=>{const m=await import('/js/stories.js');await m.maybeShowSupport();});
  await expect(page.locator('.stories')).toHaveCount(0); // never again
});
test('only the machine: no button on the stage, left through the player menu; no sideways overflow',async({page})=>{
  await boot(page,{playerMode:'cd',bareDeck:true});await page.setViewportSize({width:812,height:375});
  await page.evaluate(async(tracks)=>{const {player}=await import('/js/player.js');player.queue=[tracks[0]];player.index=0;const {openPlayer}=await import('/js/vinyl.js');openPlayer();},tracks);
  await expect(page.locator('.fp')).toHaveClass(/is-bare/);await expect(page.locator('.bare-exit, [data-bare-exit]')).toHaveCount(0);
  await page.locator('.fp [data-more]').click();await page.getByRole('button',{name:/Show the player/}).click();
  await expect(page.locator('.fp')).not.toHaveClass(/is-bare/);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
});
test('offline favourites queue includes the 501st track',async({page})=>{
  const many=Array.from({length:501},(_,index)=>({...tracks[0],id:`track${String(index).padStart(6,'0')}`}));
  await boot(page,{offlineLikes:true,downloadsPaused:true},{'/api/likes':{tracks:many}});
  const queued=await page.evaluate(async()=>{const offline=await import('/js/offline.js');await offline.syncOffline();return [offline.progress().total,offline.downloadList().at(-1)?.id];});
  expect(queued).toEqual([501,'track000500']);
});
test('removing a downloaded file keeps the favourite and does not download it again',async({page})=>{
  await boot(page);
  await page.evaluate(async(track)=>{
    const db=await new Promise((resolve,reject)=>{const open=indexedDB.open('musique-offline',1);open.onsuccess=()=>resolve(open.result);open.onerror=()=>reject(open.error);});
    await new Promise((resolve,reject)=>{const tx=db.transaction('tracks','readwrite');tx.objectStore('tracks').put({id:track.id,meta:track,blob:new Blob(['test'],{type:'audio/mp4'}),size:4});tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error);}); db.close();
  },tracks[0]);
  await page.reload();await expect(page.locator('.boot')).toHaveCount(0);await settings(page);await page.locator('[data-action="downloads"]').click();
  await expect(page.locator('.download-row')).toHaveCount(1);await page.locator('[data-action="remove"]').click();
  await expect(page.locator('.download-row')).toHaveCount(0);
  expect(await page.evaluate(async()=>{const {likes}=await import('/js/store.js');return likes.has('track000000');})).toBe(true);
});
test('drive: the race shows the next checkpoint, ends with a result, and the best time stays on this device only',async({page})=>{
  test.setTimeout(60000);
  await page.setViewportSize({width:812,height:375});
  const requests=[];
  page.on('request',(r)=>{ if(new URL(r.url()).pathname.startsWith('/api/')) requests.push(new URL(r.url()).pathname); });
  await boot(page,{playerMode:'radio-car',firstUse:Date.now()});
  await page.evaluate(async(tracks)=>{const {player}=await import('/js/player.js');const {openPlayer}=await import('/js/vinyl.js');player.queue=[tracks[0]];player.index=0;openPlayer();},tracks);
  await page.locator('[data-drive]').click();
  await page.locator('.sheet .sheet__item').nth(1).click(); // the race
  await expect(page.locator('.drive')).toBeVisible();
  await expect(page.locator('.drive__hud1')).toHaveText('Checkpoint 1 of 6');
  await expect(page.locator('.drive__arrow')).toBeVisible();
  await expect(page.locator('.drive__map')).toBeVisible();
  await expect(page.locator('.drive__station option[value="mine"]')).toHaveText('Your radio station');
  const quiet=requests.length;
  await page.evaluate(async()=>{ // drive to every checkpoint at once
    const g=(await import('/js/drive/game.js')).driveState();
    for(const p of g.course().points){ Object.assign(g.car,{x:p.x,y:p.y,v:3}); await new Promise((r)=>setTimeout(r,120)); }
  });
  await expect(page.locator('.drive__result')).toBeVisible();
  await expect(page.locator('.drive__result h2')).toHaveText('Race finished');
  await expect(page.locator('.drive__resultbest')).toHaveText('Your best yet!');
  const kept=await page.evaluate(()=>JSON.parse(localStorage.getItem('musique.drive-records')));
  expect(kept.race).toBeGreaterThan(0);
  expect(await page.evaluate(()=>JSON.parse(localStorage.getItem('musique.settings')).drive)).toBeUndefined(); // not in the synced settings
  await page.locator('[data-keep]').click();
  await expect(page.locator('.drive__result')).toBeHidden();
  await expect(page.locator('.drive__hud1')).toContainText('No touches');
  expect(requests.length).toBe(quiet); // nothing sent anywhere
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  await page.keyboard.press('Escape');
});
test('drive: night, dusk and day look different, rain can be switched on, and the choice is kept on this device',async({page})=>{
  test.setTimeout(60000);
  await page.setViewportSize({width:812,height:375});
  const requests=[];
  page.on('request',(r)=>{ if(new URL(r.url()).pathname.startsWith('/api/')) requests.push(r.url()); });
  await boot(page,{playerMode:'radio-car',firstUse:Date.now(),radioRain:false,theme:'dark'}); // a dark theme starts in the night
  await page.evaluate(async(tracks)=>{const {player}=await import('/js/player.js');const {openPlayer}=await import('/js/vinyl.js');player.queue=[tracks[0]];player.index=0;openPlayer();},tracks);
  await page.locator('[data-drive]').click();
  await page.locator('.sheet .sheet__item').first().click();
  await expect(page.locator('.drive')).toBeVisible();
  const quiet=requests.length; // what the app asked for before the game
  const sky=()=>page.evaluate(()=>new Promise((res)=>setTimeout(()=>{const c=document.querySelector('.drive__view'),d=c.getContext('2d').getImageData(0,2,c.width,6).data;let s=0;for(let i=0;i<d.length;i+=4)s+=d[i]+d[i+1]+d[i+2];res(s/(d.length/4*3));},400)));
  const night=await sky();
  await page.locator('[data-env-time]').click();await page.locator('[data-env-time]').click(); // night → dusk → day
  const day=await sky();
  expect(day).toBeGreaterThan(night+60); // the sky is light by day
  await expect(page.locator('[data-env-rain]')).toHaveAttribute('aria-pressed','false');
  await page.locator('[data-env-rain]').click();
  await expect(page.locator('[data-env-rain]')).toHaveAttribute('aria-pressed','true');
  expect(await page.evaluate(()=>JSON.parse(localStorage.getItem('musique.drive-env')))).toEqual({time:'day',rain:true});
  await page.keyboard.press('t'); // the key goes on round to the night again
  expect(await page.evaluate(()=>JSON.parse(localStorage.getItem('musique.drive-env')).time)).toBe('night');
  await page.keyboard.press('r'); // and the rain stops
  expect(await page.evaluate(()=>JSON.parse(localStorage.getItem('musique.drive-env')).rain)).toBe(false);
  expect(requests.length).toBe(quiet); // the game sent nothing
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  await page.keyboard.press('Escape');
});
test('radio: the night mode dims the set, makes the sound half as loud and goes with the setting',async({page})=>{
  await boot(page,{playerMode:'radio-car'});await settings(page);
  await expect(page.locator('html')).not.toHaveAttribute('data-radio-night','');
  expect(await page.evaluate(async()=>(await import('/js/player.js')).player.audio.volume)).toBe(1);
  await page.locator('[data-name="radioNight"] [data-value="on"]').click();
  await expect(page.locator('html')).toHaveAttribute('data-radio-night','');
  expect(await page.evaluate(async()=>(await import('/js/player.js')).player.audio.volume)).toBe(0.5);
  await page.evaluate(async(tracks)=>{const {player}=await import('/js/player.js');const {openPlayer}=await import('/js/vinyl.js');player.queue=[tracks[0]];player.index=0;openPlayer();},tracks);
  await expect(page.locator('.fp.is-radio-car.is-open')).toBeVisible();
  await expect.poll(()=>page.evaluate(()=>Number(getComputedStyle(document.querySelector('.rx--car .rx__draw'),'::after').opacity))).toBeGreaterThan(0.3); // a veil over the dashboard (after its fade), the dial above it
  await page.locator('.fp [data-close]').click();
  await page.locator('[data-name="radioNight"] [data-value="off"]').click();
  await expect(page.locator('html')).not.toHaveAttribute('data-radio-night','');
  expect(await page.evaluate(async()=>(await import('/js/player.js')).player.audio.volume)).toBe(1);
  await page.locator('[data-name="radioNight"] [data-value="on"]').click();
  await page.locator('[data-picks="playerMode"] [data-value="record"]').click(); // not a radio: nothing dimmed, full volume
  await expect(page.locator('html')).not.toHaveAttribute('data-radio-night','');
  expect(await page.evaluate(async()=>(await import('/js/player.js')).player.audio.volume)).toBe(1);
});
test('radio alarm: set in Settings, rings its station at the time, asks for a tap when the sound is blocked, snoozes; the sleep sheet of a radio offers it',async({page})=>{
  test.setTimeout(60000);
  await boot(page,{playerMode:'radio-car'});await settings(page);
  await expect(page.locator('[data-state="alarm"]')).toHaveText('off');
  await page.locator('[data-action="alarm"]').click();
  await expect(page.locator('.sheet .alarm')).toBeVisible();
  await page.locator('[data-alarm="on"]').check();
  await page.locator('[data-alarm="time"]').fill('07:30');
  await page.locator('[data-alarm="station"]').selectOption('fr');
  expect(await page.evaluate(()=>JSON.parse(localStorage.getItem('musique.settings')).radioAlarm)).toEqual({on:true,time:'07:30',station:'fr'});
  await page.locator('.sheet__cancel').click();
  await expect(page.locator('.sheet')).toHaveCount(0);
  await expect(page.locator('[data-state="alarm"]')).toContainText('07:30');
  // the alarm is this device's own: it does not travel with the account's look
  expect(await page.evaluate(async()=>{const {sharedSettings}=await import('/js/store.js');return 'radioAlarm' in (sharedSettings?.()||{});})).toBe(false);
  // eleven minutes past: too late to ring; at the time: it rings
  expect(await page.evaluate(async()=>(await import('/js/alarm.js')).checkAlarm(new Date(2026,0,5,7,40)))).toBe(false);
  expect(await page.evaluate(async()=>(await import('/js/alarm.js')).checkAlarm(new Date(2026,0,5,7,30,5)))).toBe(true);
  await expect(page.locator('.sheet__title')).toContainText('Alarm · 07:30',{timeout:6000});
  expect(await page.evaluate(()=>JSON.parse(localStorage.getItem('musique.settings')).radioStation)).toBe('fr');
  await expect(page.locator('.sheet__item').first()).toContainText('Turn the radio on'); // the test browser plays nothing by itself: it asks for a tap
  await page.locator('.sheet__item').filter({hasText:'10 more minutes'}).click();
  await expect(page.locator('.sheet')).toHaveCount(0);
  // the sleep sheet of a radio: its own title and the alarm among the choices
  await page.evaluate(async(tracks)=>{const {player}=await import('/js/player.js');const {openPlayer}=await import('/js/vinyl.js');player.queue=[tracks[0]];player.index=0;openPlayer();},tracks);
  await page.locator('.fp [data-more]').click();
  await page.locator('.sheet__item').filter({hasText:'Sleep timer'}).click();
  await expect(page.locator('.sheet__title')).toHaveText('Turn the radio off in…');
  await expect(page.locator('.sheet__item').last()).toContainText('Alarm clock: 07:30');
  await page.locator('.sheet__item').last().click();
  await expect(page.locator('.sheet .alarm')).toBeVisible();
});
test('favourites: sorted by title and by length, narrowed to one artist; a playlist shares a link, a link offers a copy',async({page})=>{
  const mixed=[{id:'trackaaaaaa',title:'Beta',artist:'Zed',duration:100,cover:''},{id:'trackbbbbbb',title:'Alpha',artist:'Yan',duration:300,cover:''},{id:'trackcccccc',title:'Gamma',artist:'Zed',duration:200,cover:''}];
  const mine={playlists:[{id:5,name:'Road trip',count:3,covers:[]}]};
  await boot(page,{},{'/api/likes':{tracks:mixed},'/api/playlists':mine,'/api/playlists/5':{id:5,name:'Road trip',tracks:mixed},'/api/playlists/5/share':{token:'abcdefgh12345678',url:'https://t.me/musique_bot?start=pl_abcdefgh12345678'}});
  await page.locator('[data-tab="library"]').click();await page.locator('[data-go="likes"]').click();
  await expect(page.locator('.track__title')).toHaveText(['Beta','Alpha','Gamma']);
  await page.locator('[data-list-sort]').click();await page.locator('.sheet.is-open .sheet__item').filter({hasText:'By title'}).click();
  await expect(page.locator('.track__title')).toHaveText(['Alpha','Beta','Gamma']);
  await page.locator('[data-list-sort]').click();await page.locator('.sheet.is-open .sheet__item').filter({hasText:'Longest first'}).click();
  await expect(page.locator('.track__title')).toHaveText(['Alpha','Gamma','Beta']);
  expect(await page.evaluate(()=>JSON.parse(localStorage.getItem('musique.settings')).likesSort)).toBe('long');
  await page.locator('[data-list-artist]').click();await expect(page.locator('.sheet.is-open .sheet__item').first()).toContainText('All artists');
  await page.locator('.sheet.is-open .sheet__item').filter({hasText:'Zed · 2'}).click();
  await expect(page.locator('.track__title')).toHaveText(['Gamma','Beta']);
  await expect(page.locator('.view__sub')).toContainText('2');
  await page.locator('[data-list-artist]').click();await page.locator('.sheet.is-open .sheet__item').first().click();
  await expect(page.locator('.track')).toHaveCount(3);
  // a playlist: the same sort, plus Share in its menu
  await page.goBack().catch(()=>{});await page.locator('[data-tab="library"]').click();
  await page.locator('.pl-row').first().click();
  await expect(page.locator('[data-list-sort]')).toBeVisible();
  await page.locator('.list-actions [data-more]').click();await page.locator('.sheet.is-open .sheet__item').filter({hasText:'Share'}).click();
  await expect(page.locator('.sheet.is-open .sheet__title')).toHaveText('Road trip');
  await expect(page.locator('.sheet.is-open .sheet__item')).toHaveText(['Send the link','Copy the link','Close the link']);
  await page.keyboard.press('Escape');
});
for(const theme of ['light','dark'])test(`a track opens in the player and can be shared from its menu (${theme})`,async({page},testInfo)=>{
  const token='tr_bc_item_01',track={...tracks[3],id:'bc.item_01'};
  await boot(page,{theme},{['/api/track-links/'+token]:track,['/api/track-links/'+track.id]:{token,url:'https://t.me/testbot?startapp='+token}});
  await page.route('**/api/stream/**',route=>route.fulfill({path:'docs/assets/sfx/tape-play.mp3',contentType:'audio/mpeg'}));
  await page.goto('/?api=http://127.0.0.1:18761&tgWebAppStartParam='+token);
  await expect(page.locator('.fp__title')).toContainText('Song 3');
  await page.locator('.fp [data-more]').click();
  await page.getByRole('dialog').getByRole('button',{name:'Share record',exact:true}).click();
  await expect(page.locator('.sheet.is-open .sheet__title')).toHaveText('Artist — Song 3');
  await expect(page.getByRole('button',{name:'Copy the link'})).toBeVisible();
  await expect(page.locator('.sheet')).toHaveCount(1);
  await page.screenshot({path:testInfo.outputPath('share.png'),animations:'disabled'});
  await page.route('https://t.me/share/url?**',route=>route.fulfill({body:'Telegram'}));
  await page.getByRole('button',{name:'Send to a Telegram contact'}).click();
  await expect(page).toHaveURL(/t\.me\/share\/url/);
  expect(new URL(page.url()).searchParams.get('url')).toBe('https://t.me/testbot?startapp='+token);
});
test('a shared link offers the playlist, adds a copy once, and says when the link is gone',async({page})=>{
  const calls=[];
  await boot(page,{},{});
  await page.route('**/api/shared/**',async(route)=>{
    const url=new URL(route.request().url());calls.push(route.request().method()+' '+url.pathname);
    if(url.pathname.includes('goneToken'))return route.fulfill({status:404,json:{}});
    if(url.pathname.endsWith('/import'))return route.fulfill({json:{id:9,name:'Road trip',added:3}});
    return route.fulfill({json:{name:'Road trip',count:3,covers:[],titles:['Zed — Beta','Yan — Alpha','Zed — Gamma']}});
  });
  await page.goto('/?api=http://127.0.0.1:18761&pl=abcdefgh12345678');
  await expect(page.locator('.sheet.is-open .sheet__title')).toHaveText('Playlist from a link');
  await expect(page.locator('.shared__name')).toHaveText('Road trip');
  await expect(page.locator('.shared__titles li')).toHaveCount(3);
  expect(await page.evaluate(()=>location.search.includes('pl='))).toBe(false); // spent: a reload does not ask again
  await page.locator('.sheet.is-open .sheet__item').filter({hasText:'Add to my library'}).click();
  await expect(page.locator('#toast')).toContainText('Added');
  expect(calls).toEqual(['GET /api/shared/abcdefgh12345678','POST /api/shared/abcdefgh12345678/import']);
  await page.goto('/?api=http://127.0.0.1:18761&pl=goneToken1234');
  await expect(page.locator('#toast')).toContainText('no longer works');
});
test('drive keeps the instruments on the fascia and moves the whole receiver in every car', async ({page}) => {
  await boot(page);
  const failures = await page.evaluate(async () => {
    const {RECEIVERS} = await import('/js/devices/receivers.js');
    const {mountDash} = await import('/js/drive/dash.js');
    const box = document.createElement('div'), wheel = document.createElement('div');
    document.body.append(box, wheel);
    const failures = [];
    for (const car of RECEIVERS.filter(r => r.kind === 'car')) {
      const original = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      original.innerHTML = car.art();
      const mounted = mountDash(box, wheel, car);
      const fascia = box.querySelector('#dv-fascia'), receiver = box.querySelector('.dv-receiver');
      const shapes = (group, selector) => [...group.querySelectorAll(selector)].map(el => el.outerHTML).join('');
      const instruments = '.rx-needle, .rx-seg';
      const keys = '[data-key]:not([data-key="wipers"]):not([data-key="drive"])';
      if (!receiver.firstElementChild || !shapes(original, instruments) ||
          shapes(fascia, instruments) !== shapes(original, instruments) || receiver.querySelector(instruments) ||
          !receiver.querySelector('[data-key="tune"]') || shapes(receiver, keys) !== shapes(original, keys)) {
        failures.push(car.id);
      }
      mounted.destroy();
    }
    box.remove(); wheel.remove();
    return failures;
  });
  expect(failures).toEqual([]);
});
test('drive: the left and right buttons steer, the wheel and radio sit on opposite sides, and a light theme starts in daylight',async({page},testInfo)=>{
  test.setTimeout(60000);
  const width=667;
  await page.setViewportSize({width,height:320});
  const rightHand = testInfo.project.name === 'desktop';
  await boot(page,{playerMode:'radio-car',radioCar:rightHand?'mini':'priora',firstUse:Date.now(),radioRain:false,theme:'light'});
  await page.evaluate(async(tracks)=>{const {player}=await import('/js/player.js');const {openPlayer}=await import('/js/vinyl.js');player.queue=[tracks[0]];player.index=0;openPlayer();},tracks);
  await page.locator('[data-drive]').click();await page.locator('.sheet .sheet__item').first().click();
  await expect(page.locator('.drive')).toBeVisible();
  await expect(page.locator('[data-env-time]')).toHaveAttribute('aria-label',/Day|day/); // the app is light: the drive is by day
  await expect(page.locator('.drive__wheelhit')).toHaveCount(0); // no wheel to turn by hand any more
  const wheel=await page.locator('.drive__wheelart').boundingBox();
  const radio=await page.locator('.dv-radio').boundingBox();
  const pivot=wheel.x+wheel.width/2;
  expect(Math.abs(pivot/width-.5)).toBeLessThan(.06);
  expect(rightHand ? radio.x+radio.width < wheel.x : radio.x > wheel.x+wheel.width).toBe(true);
  expect(rightHand ? pivot > width/2 : pivot < width/2).toBe(true);
  if (!rightHand) {
    // Both round vents on the Priora must clear the top of the radio faceplate.
    const clearance=await page.locator('.drive__dash').evaluate(box=>{
      const svg=box.firstElementChild, vents=svg.querySelectorAll('#dv-fascia > circle[r="18"][cy="70"]');
      const plate=box.querySelector('.dv-receiver').getBoundingClientRect();
      return [...vents].map(vent=>{
        const bottom=new DOMPoint(vent.cx.baseVal.value,vent.cy.baseVal.value+vent.r.baseVal.value);
        return plate.top-bottom.matrixTransform(svg.getScreenCTM()).y;
      });
    });
    expect(clearance).toHaveLength(2);
    expect(Math.min(...clearance)).toBeGreaterThan(0);
  }
  const h0=await page.evaluate(async()=>(await import('/js/drive/game.js')).driveState().car.h);
  await page.keyboard.down('w');await page.waitForTimeout(1500);
  const right=await page.locator('.drive__pedal--right').boundingBox();
  await page.mouse.move(right.x+right.width/2,right.y+right.height/2);await page.mouse.down();await page.waitForTimeout(1200);await page.mouse.up();
  await page.keyboard.up('w');
  const h1=await page.evaluate(async()=>(await import('/js/drive/game.js')).driveState().car.h);
  expect(Math.abs(h1-h0)).toBeGreaterThan(0.05); // the button turned the car
  await expect(page.locator('.drive__pedal--right')).not.toHaveClass(/is-down/);
  await page.keyboard.press('Escape');
});

for (const [lang, theme, title] of [
  ['ru', 'dark', 'Ваши любимые треки исполнителя'],
  ['en', 'light', 'Your liked songs by this artist'],
]) {
  test('artist liked songs update live in ' + lang, async ({ page }) => {
    const artist = { id: 'channel1', name: 'Artist' };
    const solo = { ...tracks[0], artist_id: artist.id, artist: 'Old name' };
    const guest = { ...tracks[1], artist: 'Another feat. ARTIST', artist_id: 'another' };
    const unrelated = { ...tracks[2], artist: 'Artist Junior' };
    await boot(page, { lang, theme }, {
      '/api/artist/channel1': artist,
      '/api/likes': { tracks: [solo, guest, unrelated] },
    });
    await page.evaluate((detail) => document.dispatchEvent(new CustomEvent('open-artist', { detail })), artist);
    await page.getByRole('button', { name: title }).click();
    const body = page.locator('.list__body');
    await expect(body).toContainText(solo.title);
    await expect(body).toContainText(guest.title);
    await expect(body).not.toContainText(unrelated.title);
    await page.evaluate(async (songs) => {
      const { setLike } = await import('/js/store.js');
      for (const song of songs) await setLike(song, false);
      document.dispatchEvent(new CustomEvent('likes-changed'));
    }, [solo, guest]);
    await expect(body.locator('.empty')).toBeVisible();
    await page.evaluate(async (song) => {
      const { setLike } = await import('/js/store.js');
      await setLike(song, true);
      document.dispatchEvent(new CustomEvent('likes-changed'));
    }, guest);
    await expect(body).toContainText(guest.title);
  });
}

test('a track still opens its artist when the catalog has no profile', async ({page}) => {
  await boot(page);
  await page.route('**/api/artist?name=*', route => route.fulfill({status:404,json:{detail:'not found'}}));
  await page.evaluate(async track => (await import('/js/ui.js')).openArtist(track), tracks[0]);
  await expect(page.locator('.artist h1')).toHaveText('Artist');
  await expect(page.locator('.artist__body')).toContainText('Available tracks');
  await expect(page.locator('.artist .track').first()).toContainText('Song 0');
  await expect(page.locator('[data-artist-likes]')).toBeEnabled();
});

test('Home builds each track shelf in a single template', async ({page}) => {
  await page.addInitScript(() => {
    window.shelfTemplates = 0;
    const adopt = document.adoptNode.bind(document);
    document.adoptNode = node => {
      if (node.matches?.('.cards, .card')) window.shelfTemplates++;
      return adopt(node);
    };
  });
  await boot(page);
  await expect(page.locator('.cards .card')).toHaveCount(tracks.length * 2);
  expect(await page.evaluate(() => window.shelfTemplates)).toBe(2);
  await page.locator('.section--later .card__title').nth(3).click();
  await expect.poll(() => page.evaluate(async () => (await import('/js/player.js')).player.current?.id)).toBe(tracks[3].id);
});

test('uploading an MP3 retries after an invalid file and adds the track to favourites', async ({page}) => {
  await boot(page);
  await page.locator('[data-tab="library"]').click();
  const file = { name:'My recording.mp3', mimeType:'audio/mpeg', buffer:Buffer.from('fixture') };
  let attempts = 0;
  await page.route('**/api/uploads/mp3?*', async route => {
    expect(new URL(route.request().url()).searchParams.get('filename')).toBe(file.name);
    expect(route.request().postDataBuffer()).toEqual(file.buffer);
    await route.fulfill(++attempts === 1 ? {status:415,json:{detail:'invalid'}}
      : {json:{track:{...tracks[0],id:'up.fixture',title:'My recording'}}});
  });
  const input = page.locator('[data-file]');
  await input.setInputFiles(file);
  await expect(page.getByRole('status')).toContainText('Choose a valid MP3');
  await input.setInputFiles(file);
  await expect(page.getByRole('status')).toContainText('Added to favourites: My recording');
  await page.locator('[data-go="likes"]').click();
  await expect(page.locator('.track').first()).toContainText('My recording');
});

test('lists scroll independently and restore their position across tabs', async ({page}) => {
  await boot(page);
  await settings(page);
  const main = page.locator('#main');
  await main.evaluate(el => el.scrollTop = 350);
  await expect.poll(() => main.evaluate(el => el.scrollTop)).toBe(350);
  await page.locator('[data-tab="home"]').click();
  await expect.poll(() => main.evaluate(el => el.scrollTop)).toBe(0);
  await settings(page);
  await expect.poll(() => main.evaluate(el => el.scrollTop)).toBe(350);
  expect(await page.evaluate(() => document.scrollingElement.scrollHeight <= innerHeight && scrollY === 0)).toBe(true);
});

test('wide players keep the timeline between track details and controls', async ({page}) => {
  await boot(page, {lang:'ru'});
  await page.evaluate(async track => {
    (await import('/js/player.js')).player.playQueue([track]);
    (await import('/js/vinyl.js')).openPlayer();
  }, tracks[0]);
  await expect(page.locator('.fp.is-open')).toBeVisible();
  for (const width of [900, 1280, 1920]) {
    await page.setViewportSize({width,height:width === 900 ? 540 : 800});
    await expect.poll(() => page.evaluate(() => {
      const [stage, info, bar, controls, extra] = ['.fp__stage','.fp__info','.progress','.controls','.fp__extra']
        .map(selector => document.querySelector(selector).getBoundingClientRect());
      return stage.right < info.left && info.bottom <= bar.top && bar.bottom <= controls.top
        && controls.bottom <= extra.top && extra.bottom <= innerHeight && extra.right <= innerWidth;
    })).toBe(true);
  }
});

test('Loving and seasonal snow respect the selected theme and motion preference', async ({page}) => {
  await page.clock.setFixedTime(new Date(2026, 11, 23, 12));
  await boot(page, {colorTheme:'loving',themeFont:true});
  await settings(page);
  await expect(page.locator('html')).toHaveAttribute('data-theme-font','loving');
  await page.locator('.theme-tile[data-value="winter"]').click();
  await expect(page.locator('#winter-snow')).toBeVisible();
  await page.emulateMedia({reducedMotion:'reduce'});
  await expect(page.locator('#winter-snow')).toBeHidden();
  await page.emulateMedia({reducedMotion:'no-preference'});
  await page.locator('[data-toggle="winterSnow"]').click();
  await expect(page.locator('#winter-snow')).toHaveCount(0);
  await page.locator('.theme-tile[data-value="loving"]').click();
  await expect(page.locator('[data-toggle="winterSnow"]')).toBeHidden();
});

test('after January 14 the previous palette returns', async ({page}) => {
  await page.clock.setFixedTime(new Date(2027, 0, 15, 12));
  await boot(page, {colorTheme:'winter',beforeWinter:'loving'});
  await settings(page);
  await expect(page.locator('html')).toHaveAttribute('data-theme','loving');
  await expect(page.locator('.theme-tile[data-value="winter"]')).toHaveCount(0);
});

test('winter drifts settle again after a tap and respect motion settings', async ({page}, testInfo) => {
  await page.clock.setFixedTime(new Date(2026, 11, 24, 15));
  await boot(page, {colorTheme:'winter',winterSnow:true});
  const nav = page.locator('.nav__item').first();
  await expect(page.locator('#winter-snow i')).toHaveCount(36);
  const depth = () => nav.evaluate(el => Number(getComputedStyle(el, '::after').opacity));
  await expect.poll(depth).toBeGreaterThan(.1);
  for (const theme of ['light','dark']) {
    await page.evaluate(async theme => (await import('/js/store.js')).updateSettings({theme}), theme);
    await expect(page.locator('html')).toHaveAttribute('data-mode',theme);
    await page.evaluate(() => document.getAnimations().filter(a => a.animationName === 'snow-settle').forEach(a => a.finish()));
    await page.screenshot({path:testInfo.outputPath('winter-'+theme+'.png')});
  }
  await nav.click();
  await expect(page.locator('.snow-bit')).toHaveCount(9);
  await expect(page.locator('.snow-bit')).toHaveCount(0);
  await expect.poll(depth).toBeGreaterThan(.05);
  await page.emulateMedia({reducedMotion:'reduce'});
  await expect(page.locator('#winter-snow')).toBeHidden();
  await nav.click();
  await expect(page.locator('.snow-bit')).toHaveCount(0);
  await page.emulateMedia({reducedMotion:'no-preference'});
  await page.evaluate(async () => (await import('/js/store.js')).updateSettings({winterSnow:false}));
  await expect(page.locator('#winter-snow')).toHaveCount(0);
});

test('each non-seasonal theme has a distinct tap illustration', async ({page}) => {
  await boot(page);
  const paths = await page.evaluate(async () => {
    const { THEMES } = await import('/js/themes.js');
    const { updateSettings } = await import('/js/store.js');
    return Object.keys(THEMES).filter(id => id !== 'winter').map(colorTheme => {
      updateSettings({colorTheme});
      document.querySelector('.theme-mark')?.remove();
      document.querySelector('.nav__item').click();
      if (document.querySelector('.theme-mark')) throw Error('navigation should stay quiet');
      const play = document.querySelector('.side-b__play');
      play.addEventListener('click', e => e.stopImmediatePropagation(), {capture:true,once:true});
      play.click();
      return document.querySelector('.theme-mark path')?.getAttribute('d');
    });
  });
  expect(paths.every(Boolean)).toBe(true);
  expect(new Set(paths).size).toBe(paths.length);
  await expect(page.locator('.theme-mark')).toHaveCount(0);
});

async function mockYouTube(page) {
  await page.addInitScript(() => {
    window.YT = { Player: class {
      constructor(frame, { events }) {
        this.events = events;
        this.time = Number(new URL(frame.src).searchParams.get('start'));
        window.currentYT = this;
        queueMicrotask(() => events.onReady());
      }
      getCurrentTime() { return this.time; }
      getDuration() { return 260; }
      playVideo() { this.events.onStateChange({ data: 1 }); }
      pauseVideo() { this.events.onStateChange({ data: 2 }); }
      seekTo(time) { this.time = time; }
      destroy() { this.destroyed = true; }
    }};
  });
}

test('cold official release opens the exact visible player without an audio download', async ({page}) => {
  await mockYouTube(page);
  const song = { ...tracks[0], id:'oolpPmuK2I8', artist:'The Beatles', title:'Come Together (Remastered 2009)',
    duration:260, release_id:'MPREb_pyQa1mky9hE', official_player:true };
  const streams = [];
  page.on('request', r => { if (r.url().includes('/api/stream/')) streams.push(r.url()); });
  await boot(page, {}, {'/api/search':{tracks:[song],more:[],artists:[]}});
  await page.locator('[data-tab="search"]').click();
  await page.locator('input[role="combobox"]').fill('The Beatles Come Together');
  await page.locator('.search__body .track__title').click();
  const frame = page.locator('.music-release iframe');
  await expect(frame).toBeVisible();
  await expect(frame).toHaveAttribute('src', /embed\/oolpPmuK2I8\?/);
  await expect(page.locator('.music-release [data-expand]')).toHaveAccessibleName('Player');
  await expect(page.locator('.pod-youtube')).toHaveCount(0);
  const content = await page.locator('#main').boundingBox();
  const box = await frame.boundingBox();
  expect(box.y >= content.y + content.height || box.x >= content.x + content.width).toBe(true);
  await frame.evaluate(el => el.dataset.original = 'yes');
  await page.locator('.music-release [data-expand]').click();
  await expect(page.locator('.fp.is-open')).toBeVisible();
  await expect(page.locator('.fp__stage')).toBeHidden();
  await page.locator('.fp [data-close]').first().click();
  await expect(frame).toHaveAttribute('data-original','yes');
  expect(streams).toEqual([]);
  await page.locator('.music-release [data-close]').click();
  await expect(frame).toHaveCount(0);
});

test('official and native tracks share queue controls, position and a single visible player', async ({page}) => {
  await mockYouTube(page);
  const album = { ...tracks[0], id:'oolpPmuK2I8', release_id:'MPREb_pyQa1mky9hE', official_player:true };
  const songs = [album, tracks[1], {...album,id:'HzvDofigTKQ'}];
  const streams = [];
  page.on('request', r => { if (r.url().includes('/api/stream/')) streams.push(new URL(r.url()).pathname); });
  await boot(page, {}, {'/api/search':{tracks:songs,more:[],artists:[]}});
  await page.locator('[data-tab="search"]').click();
  await page.locator('input[role="combobox"]').fill('The Beatles');
  await page.locator('.search__body .track__title').first().click();
  const frame = page.locator('.music-release iframe'), mini = page.locator('#mini');
  await expect(mini).toHaveAttribute('data-id', album.id);
  await expect(frame).toBeVisible();
  expect((await frame.boundingBox()).y + 200).toBeLessThanOrEqual((await mini.boundingBox()).y);
  const status = () => page.evaluate(async () => {
    const { player } = await import('/js/player.js');
    return [player.index, player.playing, player.time];
  });
  await page.evaluate(async () => (await import('/js/player.js')).player.seek(42));
  await page.locator('[data-mini-play]').click();
  expect(await status()).toEqual([0,false,42]);
  await page.locator('[data-mini-play]').click();
  await page.locator('[data-tab="library"]').click();
  expect(await status()).toEqual([0,true,42]);
  await page.evaluate(() => {
    window.oldYT = window.currentYT;
    window.oldYT.events.onStateChange({data:0});
  });
  await expect(frame).toHaveCount(0);
  await expect(mini).toHaveAttribute('data-id', tracks[1].id);
  expect(await page.evaluate(() => window.oldYT.destroyed)).toBe(true);
  await page.evaluate(async () => (await import('/js/player.js')).player.audio.dispatchEvent(new Event('ended')));
  await expect(frame).toHaveAttribute('src', /embed\/HzvDofigTKQ\?/);
  await page.evaluate(() => window.oldYT.events.onStateChange({data:0}));
  expect(await status()).toEqual([2,true,0]);
  await page.locator('.music-release [data-previous]').click();
  await expect(frame).toHaveCount(0);
  await page.locator('[data-mini-next]').click();
  await expect(frame).toBeVisible();
  await page.evaluate(() => {
    Object.defineProperty(document,'hidden',{value:true});
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect(frame).toHaveCount(0);
  expect(await status()).toEqual([2,false,0]);
  expect(streams.every(path => path.endsWith(tracks[1].id))).toBe(true);
});

test('blocked autoplay and restricted embeds keep the requested release selected', async ({page}) => {
  await mockYouTube(page);
  await boot(page);
  const album = {...tracks[0], id:'NrgmdOz227I', release_id:'MPREb_Cn67yAcHym7', official_player:true};
  await page.evaluate(async songs => (await import('/js/player.js')).player.playQueue(songs), [album,tracks[1]]);
  await page.evaluate(() => window.currentYT.events.onAutoplayBlocked());
  await expect(page.locator('.toast').last()).toContainText('Press Play');
  await page.locator('[data-mini-play]').click();
  await page.evaluate(() => window.currentYT.events.onError({data:150}));
  await expect(page.locator('.toast').last()).toContainText('disabled playback');
  await expect(page.locator('.toast__action')).toHaveText('YouTube');
  await expect(page.locator('#mini')).toHaveAttribute('data-id', album.id);
  await expect(page.locator('.music-release iframe')).toHaveCount(0);
  await expect(page.locator('.toast.is-on')).toHaveCount(0, {timeout:9000});
  await page.locator('.release-recovery [data-next]').click();
  await expect(page.locator('.release-recovery')).toHaveCount(0);
  await expect(page.locator('#mini')).toHaveAttribute('data-id', tracks[1].id);
});

test('YouTube error 5 keeps the exact release, progress and queue after the toast expires', async ({page}) => {
  await mockYouTube(page);
  const song = {...tracks[0], id:'NrgmdOz227I', release_id:'MPREb_Cn67yAcHym7', official_player:true};
  await boot(page, {theme:'dark'}, {'/api/search':{tracks:[song, tracks[1]], more:[], artists:[]}});
  await page.locator('[data-tab="search"]').click();
  await page.locator('input[role="combobox"]').fill('Song');
  await page.locator('.search__body .track__title').first().click();
  await page.waitForFunction(() => window.currentYT);
  await page.evaluate(() => {
    window.currentYT.time = 43.8;
    window.currentYT.events.onStateChange({data:1});
    window.currentYT.events.onError({data:5});
    window.open = url => { window.browserURL = url; };
  });
  const panel = page.locator('.release-recovery');
  await expect(page.locator('.toast.is-on')).toHaveCount(0, {timeout:9000});
  await expect(panel).toBeVisible();
  const link = panel.locator('[data-youtube]');
  const url = 'https://www.youtube.com/watch?v=NrgmdOz227I&t=43s';
  await link.click();
  expect(await page.evaluate(() => window.browserURL)).toBe(url);
  await page.evaluate(() => Object.defineProperty(window, 'Telegram', {configurable:true,
    value:{WebApp:{initData:'test', openLink:href => { window.telegramURL = href; }}}}));
  await link.click();
  expect(await page.evaluate(() => window.telegramURL)).toBe(url);
  await page.locator('[data-tab="library"]').click();
  await panel.locator('[data-retry]').click();
  await expect(page.locator('.music-release iframe')).toHaveAttribute('src', /embed\/NrgmdOz227I\?.*&start=43&/);
  await expect(panel).toHaveCount(0);
  expect(await page.evaluate(async () => {
    const {player} = await import('/js/player.js');
    return [player.index,player.time,player.playing,player.queue.map(t => t.id)];
  })).toEqual([0,43,true,[song.id,tracks[1].id]]);
});

test('independent audio ranks first and reviewed playback falls back to the same album', async ({page}) => {
  await mockYouTube(page);
  const album = {...tracks[0], id:'NrgmdOz227I', release_id:'MPREb_Cn67yAcHym7', official_player:true, reviewed_backup:true};
  const other = {...tracks[0], id:'au.Ab12'};
  await boot(page, {}, {'/api/search':{tracks:[album,tracks[1]], more:[other], artists:[]}});
  const requests = [];
  await page.route('**/api/reviewed/**', async route => {
    requests.push(new URL(route.request().url()).pathname);
    if (requests.length > 1) return route.fulfill({status:404});
    const wav = Buffer.alloc(44 + 8000 * 60, 128);
    wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
    [16, 65537, 8000, 8000, 524289].forEach((n,i) => wav.writeUInt32LE(n,16+i*4));
    wav.write('data',36); wav.writeUInt32LE(wav.length-44,40);
    return route.fulfill({contentType:'audio/wav',body:wav});
  });
  await page.locator('[data-tab="search"]').click();
  await page.locator('input[role="combobox"]').fill('Song');
  await expect(page.locator('.search__body .track')).toHaveCount(3);
  await expect(page.locator('.search__body .track').first()).toHaveAttribute('data-id', other.id);
  await page.locator('.search__body .track__title').nth(1).click();
  await page.waitForFunction(async () => (await import('/js/player.js')).player.audio.readyState > 0);
  await expect(page.locator('.music-release')).toHaveCount(0);
  await page.evaluate(async () => (await import('/js/player.js')).player.seek(43));
  await page.waitForFunction(async () => (await import('/js/player.js')).player.audio.currentTime === 43);
  expect(requests).toEqual(['/api/reviewed/NrgmdOz227I/MPREb_Cn67yAcHym7']);
  await expect(page.locator('.release-recovery')).toHaveCount(0);
  await expect(page.locator('#mini')).toHaveAttribute('data-id', album.id);
  await page.evaluate(async () => (await import('/js/player.js')).player.audio.dispatchEvent(new Event('error')));
  await expect(page.locator('.music-release iframe')).toHaveAttribute('src', /embed\/NrgmdOz227I\?.*&start=43&/);
  await page.evaluate(() => window.currentYT.events.onError({data:5}));
  expect(requests).toHaveLength(1);
  await expect(page.locator('.release-recovery')).toBeVisible();
  await page.locator('.release-recovery [data-next]').click();
  await expect(page.locator('#mini')).toHaveAttribute('data-id', tracks[1].id);
});
