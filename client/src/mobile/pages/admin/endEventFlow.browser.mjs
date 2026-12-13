import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { chromium } from '@playwright/test';
const browser = await chromium.launch({ channel: process.env.REVIEW_BROWSER_CHANNEL ?? 'msedge' });
try {
 const page = await browser.newPage({viewport:{width:390,height:844}});
 await page.addInitScript(() => localStorage.setItem('CapacitorStorage.orienteering.event_admin.session.v1', JSON.stringify({eventId:1,adminToken:'isolated',expiresAt:Date.now()+3600000})));
 const preview = (v=1) => ({event_id:1,status:'PUBLISHED',state_version:v,pending_reruns:0,can_normal_end:false,can_force_end:true,review_window_seconds:120,not_finished:[],incomplete_upload:[],verifying:[],pending_appeals:[],in_review_window:[],pending_clock_reviews:[{run_id:v,player_name:`选手${v}`,bib:String(v),phase:'SUBMITTED',upload_state:'READY',outcome:'VALID',appeal_state:'NONE',clock_review_state:'PENDING',uploaded_count:3,expected_count:3}]});
 let hold=false, current=preview(), posts=0, body, releasePost, ended=false, succeed=false, previewCalls=0, holdPost=false;
 const pending=[];
 // 关赛后真实服务端预览接口返回 EVENT_NOT_PUBLISHED；ended 复现该边界。
 await page.route('**/api/v1/events/1/end-preview',async route => {previewCalls++; if(ended) return route.fulfill({status:409,json:{code:'EVENT_NOT_PUBLISHED',message:'Event is not published'}}); if(hold) pending.push(route); else await route.fulfill({json:current});});
 // holdPost 默认关闭：仅 G1 并发回归挂起成功关赛请求，既有场景语义不变。
 await page.route('**/api/v1/events/1/end',async route => {posts++; body=route.request().postDataJSON(); if(succeed){ if(holdPost) await new Promise(r=>{releasePost=r;}); ended=true; return route.fulfill({json:{event_id:1,status:'ENDED',ended_at:1710000000000,state_version:4,dnf_count:0,incomplete_upload_count:0,rejected_clock_review_count:1,auto_locked_count:0}});} await new Promise(r=>{releasePost=r;}); await route.fulfill({status:409,json:{code:'STATE_VERSION_CONFLICT',message:'版本变化'}});});
 const url=process.env.REVIEW_URL ?? 'http://127.0.0.1:5186/admin/events/1/end';
 await page.goto(url);
 const force=page.getByRole('button',{name:'强制关赛',exact:true}), dialog=page.getByRole('dialog');
 const wait=async f=>{for(let i=0;i<150;i++){if(await f())return;await new Promise(r=>setTimeout(r,20));}throw Error('状态等待超时');};
 const open=async()=>{await force.click();await dialog.waitFor();};
 const fill=async()=>{await dialog.getByRole('checkbox').check();await dialog.getByRole('textbox').fill('验证说明');};
 // Programmatic refresh also exercises handlers when the modal intercepts pointer events.
 const refresh=()=>page.evaluate(()=>document.querySelector('[aria-label="刷新关赛预览"]').click());
 await open();await fill();hold=true;
 await page.evaluate(()=>{
   const submit=[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='确认强制关赛');
   document.querySelector('[aria-label="刷新关赛预览"]').click();
   submit.click(); // Same render: synchronous gate must reject the old confirmation.
 });
 await wait(()=>pending.length===1);
 assert.equal(await dialog.count(),0);assert.equal(await force.isDisabled(),true);assert.equal(posts,0);
 await pending.shift().fulfill({json:current});await wait(()=>force.isEnabled());await open();
 assert.equal(await dialog.getByRole('checkbox').isChecked(),false);assert.equal(await dialog.getByRole('textbox').inputValue(),'');
 await refresh();await wait(()=>pending.length===1);await pending.shift().fulfill({status:503,json:{code:'UNAVAILABLE',message:'刷新失败'}});
 await page.getByText('关赛预览刷新失败，当前展示的名单可能已过期。',{exact:false}).waitFor();assert.equal(await force.isDisabled(),true);
 hold=false;await refresh();await wait(()=>force.isEnabled());hold=true;
 await page.evaluate(()=>{const b=document.querySelector('[aria-label="刷新关赛预览"]');b.click();b.click();});
 await wait(()=>pending.length===2);const old=pending.shift();
 current=preview(3);await pending.shift().fulfill({json:current});await wait(()=>force.isEnabled());
 await old.fulfill({json:preview(2)});await open();await fill();
 await page.screenshot({path:process.env.REVIEW_SNAPSHOT ?? path.join(os.tmpdir(), 'm4-2-r3-confirmation.png'),fullPage:true});
 await dialog.getByRole('button',{name:'确认强制关赛',exact:true}).evaluate(b=>{b.click();b.click();});await wait(()=>posts===1);
 assert.equal(body.expected_state_version,3);assert.equal(body.reject_pending_clock_reviews,true);
 current=preview(4);hold=false;releasePost();await wait(async()=>await dialog.count()===0 && await force.isEnabled());assert.equal(posts,1);
 await open();assert.equal(await dialog.getByRole('checkbox').isChecked(),false);assert.equal(await dialog.getByRole('textbox').inputValue(),'');
 // 成功关赛回归：成功后不得再刷新预览，避免 EVENT_NOT_PUBLISHED 与成功提示同屏。
 await fill();succeed=true;current=preview(4);
 const beforePreview=previewCalls;
 await dialog.getByRole('button',{name:'确认强制关赛',exact:true}).click();
 await page.getByText('赛事已结束，排行榜已锁定。').waitFor();
 await page.getByRole('heading',{name:'已结束'}).waitFor();
 assert.equal(previewCalls,beforePreview);assert.equal(await page.getByRole('alert').count(),0);
 assert.equal(await force.count(),0);assert.equal(posts,2);
 // G1 并发回归：提交在途时取消并刷新，晚到的预览响应必须被丢弃（409 与 200 两条分支）。
 const endSuccess='赛事已结束，排行榜已锁定。';
 const lateAsserts=async()=>{
   // 晚到响应处理完毕的信号：load 的 finally 清掉加载卡片（卡片已在放行前确认在场）。
   await wait(async()=>(await page.getByText('正在读取关赛预览…').count())===0);
   assert.equal(await page.getByText(endSuccess).count(),1);
   await page.getByRole('heading',{name:'已结束'}).waitFor();
   assert.equal(await page.getByRole('alert').count(),0);
   assert.equal(await page.getByText('关赛预览刷新失败',{exact:false}).count(),0);
   assert.equal(await page.getByRole('heading',{name:'关赛快照'}).count(),0);
   assert.equal(await force.count(),0);
 };
 const startInFlightSubmit=async(v)=>{
   ended=false;succeed=true;holdPost=true;hold=false;pending.length=0;posts=0;current=preview(v);
   await page.goto(url);
   await open();await fill();
   await dialog.getByRole('button',{name:'确认强制关赛',exact:true}).click();
   await wait(()=>posts===1);
   await dialog.getByRole('button',{name:'取消',exact:true}).click();
   await wait(async()=>(await dialog.count())===0);
   hold=true;await refresh();await wait(()=>pending.length===1);
   releasePost();
   await page.getByText(endSuccess).waitFor();
   // 成功后预览已清空而刷新仍在途：加载卡片在场，此时才放行晚到响应，避免竞态。
   await page.getByText('正在读取关赛预览…').waitFor();
 };
 // 晚到 409：服务端在关赛后处理预览，真实返回 EVENT_NOT_PUBLISHED，不得与成功提示同屏。
 await startInFlightSubmit(5);
 await pending.shift().fulfill({status:409,json:{code:'EVENT_NOT_PUBLISHED',message:'Event is not published'}});
 await lateAsserts();
 await page.screenshot({path:process.env.REVIEW_SNAPSHOT_LATE ?? path.join(os.tmpdir(), 'm4-gate4-ux-late409.png'),fullPage:true});
 // 晚到 200：预览先于关赛被处理，返回旧 PUBLISHED 快照，不得让快照与强制关赛按钮重现。
 await startInFlightSubmit(6);
 await pending.shift().fulfill({json:current});
 await lateAsserts();
 assert.equal(posts,1);
 console.log('PASS: 刷新挂起、相同快照清空、刷新失败、旧响应晚到、快照请求、重复提交、409换名单、成功后无误报、在途取消刷新晚到409/200丢弃');
} finally {await browser.close();}
