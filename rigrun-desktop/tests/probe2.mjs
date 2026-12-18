import { chromium } from 'playwright';
const b = await chromium.launch();
const ctx = await b.newContext({ viewport:{width:1440,height:900} });
await ctx.addInitScript(()=>{try{localStorage.setItem('rigrun_onboarding_completed','true');localStorage.setItem('onboarding_completed','true');}catch{}});
const p = await ctx.newPage();
await p.goto("http://localhost:3472/", {waitUntil:'networkidle', timeout:45000});
await p.waitForTimeout(3000);
// click Mycelium nav, retry until overlay tabs appear
let opened=false;
for(let i=0;i<12;i++){
  await p.getByRole('button',{name:/mycelium/i}).first().click().catch(()=>{});
  await p.waitForTimeout(1200);
  if(await p.getByRole('tab',{name:/convergence/i}).count().catch(()=>0)){opened=true;break;}
}
console.log('overlay_opened=',opened);
await p.waitForTimeout(4000);
await p.screenshot({path:'tests/screenshots/mycelium/live-convergence.png'});
// switch to mesh map
const mm = p.getByRole('tab',{name:/mesh map/i});
if(await mm.count().catch(()=>0)){ await mm.click(); await p.waitForTimeout(4500); await p.screenshot({path:'tests/screenshots/mycelium/live-meshmap.png'}); console.log('meshmap_captured=yes'); }
const txt = await p.locator('body').innerText().catch(()=>'');
console.log('has_LIVE=', /LIVE/.test(txt), 'state=', (/(CONVERGED|CONVERGING|DEGRADED)/.exec(txt)||[])[1]||'n/a');
await b.close();
