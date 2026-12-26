import {readFile,writeFile} from 'node:fs/promises';
import {chromium} from 'playwright';
const browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined});
try {
const page=await browser.newPage({viewport:{width:1280,height:1000}});
await page.route('**/*',route=>route.abort());
page.on('console',msg=>console.log(msg.text()));
await page.setContent('<!doctype html><html lang="uk"><head><style>body{font:16px system-ui;background:#101821;color:#e6edf3;margin:24px;--primary-color:#3498db;--primary-text-color:#e6edf3;--secondary-text-color:#a4b1be;--card-background-color:#1c2531;--secondary-background-color:#263544;--divider-color:#455260;--text-primary-color:#fff}mc3000-programs-card{display:block;max-width:1100px;margin:0 auto 24px}</style></head><body></body></html>');
await page.addScriptTag({content:await readFile(new URL('../../www/mc3000-programs-card.js',import.meta.url),'utf8')});
const payloads=await page.evaluate(async()=>{
const win=window;
const assert={equal:(a,b,m)=>{if(!Object.is(a,b))throw Error((m||'equality')+': '+JSON.stringify(a)+' != '+JSON.stringify(b));},deepEqual:(a,b,m)=>{if(JSON.stringify(a)!==JSON.stringify(b))throw Error(m||'deep equality');},match:(s,re)=>{if(!re.test(s))throw Error('No match: '+s)}};
const library={profiles:[],selected:{},applied:{},revision:0};
const calls=[];
const cards=[];
let rejectNext=false;
let language='uk';
const snapshot=()=>({language,states:{
  'sensor.skyrc_mc3000_programs':{state:String(library.profiles.length),attributes:structuredClone(library)},
  'switch.skyrc_mc3000_companion_app_mode':{state:'off'},
  ...Object.fromEntries([1,2,3,4].map(n=>[`sensor.skyrc_mc3000_slot_${n}_status`,{state:'standby'}]))
},callService:async(domain,service,data)=>{
  calls.push({domain,service,data:structuredClone(data)});
  if(rejectNext){rejectNext=false;throw Error('Помилка перевірки сервера');}
  if(service==='save_profile'){
    assert.equal(data.revision,library.revision);
    const id=data.profile_id||`p${library.profiles.length+1}`;
    library.profiles=library.profiles.filter(p=>p.id!==id);
    library.profiles.push({id,name:data.name,program:structuredClone(data.program)});
  }else if(service==='select_profile') library.selected[String(data.slot)]=data.profile_id;
  else if(service==='apply_profile') for(const slot of data.slots) {
    library.selected[String(slot)]=data.profile_id;
    library.applied[String(slot)]=library.profiles.find(p=>p.id===data.profile_id).name;
  }
  else if(service==='delete_profile') library.profiles=library.profiles.filter(p=>p.id!==data.profile_id);
  library.revision++;
  for(const card of cards) card.hass=snapshot();
}});
const make=(config)=>{const card=win.document.createElement('mc3000-programs-card');card.setConfig(config);win.document.body.append(card);cards.push(card);card.hass=snapshot();return card;};
const root=(card)=>card.shadowRoot;
const field=(card,name)=>root(card).getElementById(`f-${name}`);
const edit=(card,name,value)=>{const el=field(card,name);el.value=String(value);el.dispatchEvent(new win.Event('input',{bubbles:true}));el.dispatchEvent(new win.Event('change',{bubbles:true}));};
const flush=()=>new Promise(r=>setTimeout(r,0));
const editor=make({mode:'editor'});
assert.equal(field(editor,'battery_type').value,'','Chemistry must be explicit');
assert.equal(field(editor,'capacity').value,'','Capacity must be explicit');
await editor._save(); assert.equal(calls.length,0,'Empty draft must never call backend');
edit(editor,'name','18650 <img src=x onerror=alert(1)>');
edit(editor,'battery_type','liion'); edit(editor,'operation','charge');edit(editor,'capacity',3000);
const focused=field(editor,'charge_current');focused.focus();edit(editor,'charge_current',1.5);
editor.hass=snapshot();assert.equal(root(editor).activeElement,focused,'State updates must preserve focused element');assert.equal(focused.value,'1.5');
await editor._save();await flush();
assert.equal(calls.at(-1).service,'save_profile');
assert.equal(library.profiles[0].program.charge_voltage,4200,'V converts to mV');
assert.equal(library.profiles[0].program.charge_current,1.5,'Main currents stay A');
assert.equal(Object.keys(library.profiles[0].program).length,18,'Full parameter set required');
assert.equal(editor._dirty,false);assert.equal(editor._pendingSave,null);
assert.equal(root(editor).querySelector('img'),null,'Saved names cannot create HTML');
assert.equal(calls.some(c=>c.service==='apply_profile'),false,'Saving cannot touch hardware');

// The single chemistry check is bound to the displayed program and slot set.
const button=(card,action)=>root(card).querySelector('[data-action='+action+']');
const check=(card)=>root(card).getElementById('confirm-cells');
button(editor,'all').click();
assert.equal(button(editor,'apply-start').disabled,true);
check(editor).click();
root(editor).getElementById('target-2').click();
assert.equal(check(editor).checked,false,'Changing targets clears confirmation');
button(editor,'all').click();
check(editor).click();
button(editor,'apply').click();
assert.equal(editor._busy,true,'Transfer remains busy until service promise resolves');
assert.deepEqual([...editor._slots],[1,2,3,4],'Busy refresh must preserve chosen slots');
assert.equal(root(editor).getElementById('dialog').open,false,'No modal for sending programs');
assert.match(root(editor).getElementById('apply-hint').textContent,/Передавання параметрів/);
assert.equal(calls.at(-1).data.start,false);
for(const n of [1,2,3,4]){assert.equal(root(editor).getElementById(`target-${n}`).checked,true);assert.equal(root(editor).getElementById(`target-${n}`).disabled,true);}
await flush();
assert.deepEqual([...editor._slots],[1,2,3,4],'Chosen slots survive completed transfer');
for(const n of [1,2,3,4]){assert.equal(root(editor).getElementById(`target-${n}`).checked,true);assert.equal(root(editor).getElementById(`target-${n}`).disabled,false);}
const actuallyBusy=snapshot();actuallyBusy.states['sensor.skyrc_mc3000_slot_3_status'].state='charge';editor.hass=actuallyBusy;
assert.deepEqual([...editor._slots],[1,2,4],'Actual running slot is still removed from selection');
editor.hass=snapshot();

const slot=make({slot:1});const select=root(slot).getElementById('slot-profile');select.value='p1';select.dispatchEvent(new win.Event('change',{bubbles:true}));await flush();
assert.equal(calls.at(-1).service,'select_profile');
assert.equal(button(slot,'apply').disabled,true,'Apply requires the chemistry checkbox');
const revision=library.revision;
check(slot).click();button(slot,'apply').click();await flush();
assert.equal(calls.at(-1).service,'apply_profile');
assert.deepEqual(calls.at(-1).data,{slots:[1],profile_id:'p1',revision,confirmed_chemistry:'liion',start:false});
assert.equal(check(slot).checked,false);
assert.equal(calls.some(c=>c.data.start===true),false,'Apply alone never starts a program');

const phone=snapshot();phone.states['switch.skyrc_mc3000_companion_app_mode'].state='on';slot.hass=phone;assert.equal(root(slot).querySelector('[data-action=apply]').disabled,true,'Phone mode prevents apply');
const active=snapshot();active.states['sensor.skyrc_mc3000_slot_1_status'].state='charge';slot.hass=active;assert.equal(root(slot).querySelector('[data-action=apply]').disabled,true,'Active slot prevents apply');
slot.hass=snapshot();check(slot).click();
library.profiles[0].program.charge_current=.6;slot.hass=snapshot();
const before=calls.length;button(slot,'apply').click();await flush();
assert.equal(calls.length,before,'Stale confirmation cannot write changed profile');
assert.equal(check(slot).checked,false);
library.selected={1:'p1'};library.revision++;
const quick=make({mode:'quick'});
const pick=root(quick).getElementById('slot-profile');
assert.equal(pick.value,'','Mixed previous selections must not choose a program');
pick.value='p1';pick.dispatchEvent(new win.Event('change',{bubbles:true}));
assert.equal(calls.length,before,'Quick picker is local until explicitly applied');
assert.equal(root(quick).querySelectorAll('input[type=checkbox]').length,1);
assert.equal(button(quick,'apply-start').textContent,'Запустити всі');
const busyGroup=snapshot();busyGroup.states['sensor.skyrc_mc3000_slot_3_status'].state='charge';
check(quick).click();quick.hass=busyGroup;
assert.equal(check(quick).checked,false,'One busy slot blocks the entire group');
assert.equal(button(quick,'apply-start').disabled,true);
const phoneGroup=snapshot();phoneGroup.states['switch.skyrc_mc3000_companion_app_mode'].state='on';
quick.hass=phoneGroup;assert.equal(check(quick).disabled,true);
quick.hass=snapshot();check(quick).click();
const quickRevision=library.revision;
button(quick,'apply-start').click();button(quick,'apply-start').click();await flush();
assert.equal(calls.length,before+1,'One request for all slots, even on a double click');
assert.equal(calls.at(-1).service,'apply_profile');
assert.deepEqual(calls.at(-1).data,{slots:[1,2,3,4],profile_id:'p1',revision:quickRevision,confirmed_chemistry:'liion',start:true});
assert.equal(check(quick).checked,false);
check(quick).click();rejectNext=true;button(quick,'apply-start').click();await flush();
assert.equal(check(quick).checked,false,'Failure consumes the previous confirmation');
assert.match(root(quick).getElementById('notice').textContent,/Помилка/);

// The HA selection can differ from the last program reported by the charger.
// Simulate an idle charger after reconnect, with LiFePO4 still in slots 2–4.
library.profiles[0].program.charge_current=1.5;
library.applied={};library.revision++;
const mixedReport=snapshot();
for(const n of [1,2,3,4]) mixedReport.states[`sensor.skyrc_mc3000_slot_${n}_status`].attributes={chemistry_code:n===1?0:1,mode_code:0};
quick.hass=mixedReport;slot.hass=mixedReport;
assert.equal(pick.value,'p1');
assert.equal(root(quick).querySelector('label[for=slot-profile]').textContent,'Програма HA для всіх 4 слотів');
assert.match(root(quick).getElementById('slot-summary').textContent,/1,5 А/);
assert.equal(root(quick).getElementById('reported').textContent,'1 — Li-ion / Заряд · 2, 3, 4 — LiFePO₄ / Заряд');
assert.equal(root(slot).getElementById('applied').textContent,'','An HA selection is not evidence of upload');
assert.match(root(quick).getElementById('apply-hint').textContent,/передасть вибрану програму/);
const previousCalls=calls.length, uploadRevision=library.revision;
check(quick).click();button(quick,'apply-start').click();await flush();
assert.deepEqual(calls.slice(previousCalls),[{domain:'skyrc_mc3000',service:'apply_profile',data:{
  slots:[1,2,3,4],profile_id:'p1',revision:uploadRevision,confirmed_chemistry:'liion',start:true
}}],'Start all must upload the selected profile, never start the old charger program');
assert.match(root(slot).getElementById('applied').textContent,/Остання передача з HA/);
assert.equal(root(quick).getElementById('applied').textContent,root(slot).getElementById('applied').textContent);
const partialHistory=snapshot();
delete partialHistory.states['sensor.skyrc_mc3000_programs'].attributes.applied[3];
quick.hass=partialHistory;
assert.equal(root(quick).getElementById('applied').hidden,true,'Partial history must not be shown for the whole group');
const stale=structuredClone(mixedReport.states);
stale['sensor.skyrc_mc3000_connection']={state:'connected',attributes:{stale:true}};
quick.hass={...snapshot(),states:stale};
assert.equal(root(quick).getElementById('reported').textContent,'Немає даних');
const alternate=structuredClone(library.profiles[0]);
alternate.id='alternate';alternate.name='LiFePO₄';
Object.assign(alternate.program,{battery_type:'life',charge_current:0.6,charge_voltage:3600,maintenance_voltage:3550,discharge_voltage:2900});
library.profiles.push(alternate);library.revision++;quick.hass=snapshot();
const chooseAlternate=()=>{pick.value=alternate.id;pick.dispatchEvent(new win.Event('change',{bubbles:true}));};
chooseAlternate();quick.hass=snapshot();assert.equal(pick.value,alternate.id,'Telemetry must preserve a deliberate group choice');
const running=snapshot();
for(const n of [1,2,3,4]) running.states[`sensor.skyrc_mc3000_slot_${n}_status`].state='charge';
quick.hass=running;
assert.equal(root(quick).getElementById('apply-hint').textContent,'Усі чотири слоти зайняті.');
assert.equal(button(quick,'apply-start').disabled,true);
assert.equal(root(quick).getElementById('applied').textContent,'Остання передача з HA · '+library.profiles[0].name);
quick.hass=snapshot();
check(quick).click();library.selected[2]=alternate.id;library.revision++;quick.hass=snapshot();
assert.equal(pick.value,'','A change from another card invalidates the previous group choice');
assert.equal(check(quick).checked,false);assert.equal(button(quick,'apply-start').disabled,true);
chooseAlternate();check(quick).click();button(quick,'apply-start').click();await flush();
assert.equal(calls.at(-1).data.profile_id,alternate.id);assert.equal(calls.at(-1).data.confirmed_chemistry,'life');
assert.equal(button(slot,'apply-start').textContent,'Запустити');
check(slot).click();button(slot,'apply-start').click();await flush();
assert.equal(calls.at(-1).service,'apply_profile');assert.deepEqual(calls.at(-1).data.slots,[1]);
assert.equal(calls.at(-1).data.profile_id,alternate.id);assert.equal(calls.at(-1).data.start,true);
library.profiles.pop();library.selected={1:'p1',2:'p1',3:'p1',4:'p1'};library.applied={};library.revision++;
console.log('PASS: selected HA profile, charger telemetry, upload history and upload-before-start remain distinct.');
quick.remove();

editor._load('p1');edit(editor,'name','Моя чернетка');library.profiles.push({...structuredClone(library.profiles[0]),id:'p2',name:'Інший профіль'});library.revision++;editor.hass=snapshot();assert.equal(field(editor,'name').value,'Моя чернетка');assert.equal(editor._conflict,true);
const conflictCalls=calls.length;await editor._save();assert.equal(calls.length,conflictCalls,'Conflicting draft requires resolution');
editor._load(null);edit(editor,'name','NiMH формування');edit(editor,'battery_type','nimh');edit(editor,'operation','breakin');edit(editor,'capacity',100);
assert.equal(Number(field(editor,'charge_current').value),.01);assert.equal(Number(field(editor,'discharge_current').value),.02);
assert.equal(Number(field(editor,'charge_end_current').value),10);assert.equal(Number(field(editor,'discharge_end_current').value),20);
assert.equal(field(editor,'charge_current').readOnly,true);
await editor._save();await flush();assert.equal(calls.at(-1).service,'save_profile');assert.equal(library.profiles.at(-1).program.capacity,100);
editor._load(null);edit(editor,'name','Storage');edit(editor,'battery_type','liion');edit(editor,'operation','storage');edit(editor,'capacity',3000);
assert.equal(Number(field(editor,'charge_voltage').value),3.8);assert.equal(field(editor,'charge_voltage').max,'4');
rejectNext=true;await editor._save();assert.equal(editor._pendingSave,null);assert.equal(editor._dirty,true);assert.match(root(editor).getElementById('notice').textContent,/Помилка перевірки/);

editor._load('p1');library.profiles[0].program.charge_current=.8;library.revision++;editor.hass=snapshot();assert.equal(Number(field(editor,'charge_current').value),.8,'Clean editor must reload external profile changes');
const payloads=[];
for(const chemistry of ['liion','life','liion_4_35','nimh','nicd','eneloop','nizn','ram','batlto','naion']){
  editor._load(null);edit(editor,'battery_type',chemistry);
  const modes=[...field(editor,'operation').options].map(o=>o.value).filter(Boolean);
  for(const operation of modes){
    editor._load(null);edit(editor,'name',`${chemistry} ${operation}`);edit(editor,'battery_type',chemistry);edit(editor,'operation',operation);edit(editor,'capacity',2000);
    const count=calls.length;await editor._save();await flush();
    assert.equal(calls.length,count+1,`${chemistry}/${operation} must produce valid profile form`);
    payloads.push(calls.at(-1).data.program);
  }
}

console.log('PASS: explicit chemistry/capacity, validation, full payload, unit conversion, XSS escaping, dirty focus preservation, save/select/apply separation, confirmations, phone/running/stale guards, conflict handling, break-in derivation, storage voltages, service errors.');

language=undefined;
const english=make({mode:'editor'});
assert.equal(root(english).querySelector('h2').textContent,'My programs','Missing HA language defaults to English');
assert.equal(root(english).querySelector('label[for=f-charge_current]').textContent,'Charge current · A');
await english._save();assert.match(root(english).getElementById('notice').textContent,/Complete the field/);
edit(english,'name','English profile');edit(english,'battery_type','liion');edit(english,'operation','storage');edit(english,'capacity',3000);
assert.equal(field(english,'operation').selectedOptions[0].textContent,'Storage');
assert.equal(field(english,'cycle_type').options[1].textContent,'C → D → C');
assert.match(root(english).getElementById('h-maintenance_voltage').textContent,/3\.98–4\.18 V/);
await english._save();await flush();
assert.match(root(english).getElementById('notice').textContent,/Program saved in Home Assistant/);
button(english,'all').click();
assert.match(root(english).getElementById('slot-summary').textContent,/3\.8 V/);
assert.equal(button(english,'apply-start').textContent,'Apply and start all 4');
check(english).click();button(english,'apply').click();
assert.match(root(english).getElementById('apply-hint').textContent,/Transmitting parameters/);
assert.deepEqual([...english._slots],[1,2,3,4]);await flush();
assert.match(root(english).getElementById('notice').textContent,/Applied to slots 1, 2, 3, 4/);
edit(english,'name','User name Заряд must stay unchanged');
field(english,'name').focus();field(english,'name').setSelectionRange(2,5);root(english).getElementById('advanced').open=true;
english.hass={...snapshot(),language:'uk-UA'};
assert.equal(root(english).querySelector('h2').textContent,'Мої програми');
assert.equal(field(english,'name').value,'User name Заряд must stay unchanged');assert.equal(english._dirty,true);
assert.equal(root(english).activeElement,field(english,'name'));assert.equal(field(english,'name').selectionStart,2);assert.equal(root(english).getElementById('advanced').open,true);
assert.equal(field(english,'operation').selectedOptions[0].textContent,'Зберігання');
assert.match(root(english).getElementById('h-maintenance_voltage').textContent,/3,98–4,18 В/);
english.hass={...snapshot(),language:'de'};assert.equal(root(english).querySelector('h2').textContent,'My programs','Unsupported HA language falls back to English');
english.setConfig({mode:'editor',language:'uk'});english.hass={...snapshot(),language:'en'};assert.equal(root(english).querySelector('h2').textContent,'Мої програми','Ukrainian override wins over HA English');
english.setConfig({mode:'editor',language:'en'});english.hass={...snapshot(),language:'uk'};assert.equal(root(english).querySelector('h2').textContent,'My programs','English override wins over HA Ukrainian');
let invalidLanguage=false;try{english.setConfig({mode:'editor',language:'fr'});}catch(e){invalidLanguage=/language must be en or uk/.test(e.message);}assert.equal(invalidLanguage,true);
english.remove();
const renamedStatuses=[1,2,3,4].map(n=>`sensor.renamed_charger_bay_${n}`);
const renamed=make({slot:2,companion_entity:'switch.renamed_phone_access',status_entities:renamedStatuses});
const renamedHass=snapshot();delete renamedHass.states['switch.skyrc_mc3000_companion_app_mode'];
renamedHass.states['sensor.skyrc_mc3000_programs'].attributes.selected['2']='p1';
for(const n of [1,2,3,4]){delete renamedHass.states[`sensor.skyrc_mc3000_slot_${n}_status`];renamedHass.states[renamedStatuses[n-1]]={state:'standby'};}
renamedHass.states['switch.renamed_phone_access']={state:'off'};renamed.hass=renamedHass;
assert.equal(renamed._ready(2),true,'Configured status entity controls readiness');
check(renamed).click();assert.equal(root(renamed).querySelector('[data-action=apply]').disabled,false,'Renamed ready slot can be configured');
renamedHass.states[renamedStatuses[1]].state='charge';renamed.hass=renamedHass;
assert.equal(root(renamed).querySelector('[data-action=apply]').disabled,true,'Renamed running status blocks apply');
renamedHass.states[renamedStatuses[1]].state='standby';renamedHass.states['switch.renamed_phone_access'].state='on';renamed.hass=renamedHass;
const renamedCalls=calls.length;button(renamed,'apply-start').click();assert.equal(calls.length,renamedCalls,'Renamed phone mode prevents commands');assert.equal(root(renamed).getElementById('dialog').open,false);
for(const bad of [{status_entities:['sensor.one']},{status_entities:['sensor.one','sensor.two','sensor.three',null]},{companion_entity:'sensor.wrong_domain'}]){
 let failed=false;try{renamed.setConfig({slot:2,...bad});}catch(e){failed=true;}assert.equal(failed,true,'Invalid portability override must be rejected');
}
renamed.remove();
console.log('PASS: English default and save/apply-busy flow, both override directions, Ukrainian HA language prefixes, fallback language, translated errors/options/units, number locales, language changes preserve dirty draft/focus/selection/details and user names.');

window.previewEditor=editor;
editor._load(null);
edit(editor,'name','Моя програма');edit(editor,'battery_type','liion');edit(editor,'operation','charge');edit(editor,'capacity',3000);
root(editor).getElementById('advanced').open=true;
return payloads;
});
await writeFile('.test-artifacts/generated-profiles.json',JSON.stringify(payloads,null,2));
await page.screenshot({path:'.test-artifacts/editor-desktop.png',fullPage:true});
await page.setViewportSize({width:390,height:844});
await page.screenshot({path:'.test-artifacts/editor-mobile.png',fullPage:true});
const overflow=await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth);
if(overflow)throw Error('Mobile horizontal overflow');
console.log('PASS: desktop/mobile layout has no horizontal overflow.');
} finally {await browser.close();}

