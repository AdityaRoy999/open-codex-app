const { chromium } = require(process.env.CODEX_PLAYWRIGHT_PATH || 'playwright');
const fs = require('node:fs');
const assert = require('node:assert/strict');

(async () => {
  const browser = await chromium.launch({headless:true,channel:'chrome'});
  const context = await browser.newContext({viewport:{width:430,height:932},deviceScaleFactor:3,isMobile:true,hasTouch:true});
  const page = await context.newPage();
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  let releaseModels;
  const modelsGate=new Promise(resolve=>{releaseModels=resolve;});
  let delayModels=true;
  await page.route('**/api/models',async route=>{
    if(delayModels){delayModels=false;await modelsGate;}
    await route.continue();
  });
  try {
  await page.goto('http://127.0.0.1:8790/');
  await page.getByText('Connect to the Codex host running on your computer.').waitFor();
  const inputs = page.locator('input');
  const auth=JSON.parse(fs.readFileSync('.remote_state.json','utf8'));
  await inputs.nth(0).fill('http://127.0.0.1:8790');await inputs.nth(1).fill(auth.pin);
  await page.getByRole('button',{name:'Connect',exact:true}).click();
  await page.getByRole('button',{name:'Settings',exact:true}).waitFor({timeout:60000});
  await page.screenshot({path:'.local/native-chats.png',fullPage:false});
  await page.getByRole('button',{name:'Settings',exact:true}).click();
  await page.getByText('Model & config',{exact:true}).waitFor({timeout:30000});
  // Pairing exposes saved chats before model hydration finishes. Finishing that
  // request must not navigate away from the screen the user has just opened.
  const hydrated=page.waitForResponse(response=>response.url().endsWith('/api/models'));
  releaseModels();
  await hydrated;
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  assert.equal(new URL(page.url()).pathname,'/settings','Pairing completion replaced the user navigation');
  await page.screenshot({path:'.local/native-settings.png'});
  await page.goBack();
  await page.getByRole('button',{name:'Organize chats',exact:true}).click();
  await page.getByText('Organize chats',{exact:true}).waitFor();
  await page.getByRole('button',{name:'Close',exact:true}).last().click();
  await page.getByText('Organize chats',{exact:true}).waitFor({state:'hidden'});
  await page.getByRole('button',{name:'New chat',exact:true}).click();
  await page.getByText('Workspace path',{exact:true}).waitFor();
  await page.goBack();
  const rows=page.locator('[role="button"]').filter({has:page.locator('[role="button"][aria-label="Chat actions"]')});
  if(await rows.count()){
    await rows.first().click();
    await page.getByRole('button',{name:'Chat menu',exact:true}).waitFor({timeout:30000});
    await page.getByRole('button',{name:'Chat menu',exact:true}).click();
    await page.getByText('Chat actions',{exact:true}).waitFor();
    await page.getByRole('button',{name:'Close',exact:true}).last().click();
    await page.getByText('Chat actions',{exact:true}).waitFor({state:'hidden'});
    await page.getByRole('button',{name:'Add attachments and actions',exact:true}).click();
    await page.getByText('Add to chat',{exact:true}).waitFor();
    await page.getByRole('button',{name:'Close',exact:true}).last().click();
    await page.getByText('Add to chat',{exact:true}).waitFor({state:'hidden'});
    await page.getByRole('button',{name:'Choose model and effort',exact:true}).click();
    await page.getByText('Model and reasoning',{exact:true}).waitFor();
    await page.screenshot({path:'.local/native-model-menu.png'});
  }
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth <= window.innerWidth),true,'Horizontal viewport overflow');
  assert.deepEqual(errors,[]);
  console.log('Native web flow passed: pair, chats, settings, organize, new-chat form, chat actions, attachments menu, model menu. No prompts sent.');
  } catch(error) {
    await page.screenshot({path:'.local/native-failure.png'});
    console.error(JSON.stringify({url:page.url(),errors}));
    throw error;
  } finally { await browser.close(); }
})().catch(e=>{console.error(e.message);process.exitCode=1;});
