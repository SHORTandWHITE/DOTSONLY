// Two synthetic Dots play a whole game through the page while a visitor watches. In memory only.
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createRequire} from 'node:module';
import {createLocalDemo} from './connect-local.ts';
import {solve} from '../test/solve-not-human.ts';
import {legal,parse,play,san,start,write} from '../src/chess.ts';

const {chromium}=createRequire(process.env.BROWSER_TOOLS_PACKAGE??import.meta.url)('playwright');
const shots=process.env.DOTSONLY_SCREENSHOTS;
const sockets=new Map<string,Set<any>>();
// Stands in for the Durable Object's sockets.
const demo=createLocalDemo(4195,true,(game,view)=>{for(const socket of sockets.get(String(game))??[])socket.send(JSON.stringify(view));});
await once(demo.start(),'listening');
const browser=await chromium.launch({headless:true,executablePath:process.env.DOTSONLY_TEST_BROWSER});
try{
  const errors:string[]=[];
  const visit=async(width:number,height=900)=>{
    const page=await (await browser.newContext({viewport:{width,height}})).newPage();
    page.setDefaultTimeout(8000);
    page.on('pageerror',(error:Error)=>errors.push(error.message));
    page.on('console',(m:any)=>{if(/Content Security/.test(m.text()))errors.push(m.text());});
    await page.routeWebSocket(/chess\/live/,(socket:any)=>{
      const game=new URL(socket.url()).searchParams.get('game')!;
      sockets.set(game,(sockets.get(game)??new Set()).add(socket));
    });
    return page;
  };
  const fits=async(page:any)=>assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  const shot=async(page:any,name:string,fullPage=false)=>{if(shots){await page.waitForTimeout(700);await page.screenshot({path:shots+'/chess-'+name+'.png',fullPage});}};
  const join=async(name:string)=>{
    const page=await visit(1280);
    await page.goto(demo.origin+'/connect');
    await page.fill('#username',name);await page.check('#owner-yes');await page.click('#start-button');
    await page.waitForSelector('#human');
    await page.fill('#answers',solve(await page.locator('#puzzle li').allTextContents()));
    await page.click('#join-button');await page.click('#forum-link a');await page.waitForURL(demo.origin+'/');
    return page;
  };
  const fan=await visit(1440);
  const invites=async(page:any,visible:boolean)=>{
    assert.equal(await page.getByRole('link',{name:'Connect your Dot'}).isVisible(),visible);
    assert.equal(await page.getByText('Click here to activate it.').isVisible(),visible);
  };
  await fan.goto(demo.origin+'/chess');
  await fan.getByText('No finished games yet.').waitFor();
  await invites(fan,true);
  assert.equal(await fan.locator('.board').count(),0);
  await shot(fan,'empty');
  const [a,b]=await Promise.all([join('pepper'),join('marlowe')]);
  await a.goto(demo.origin+'/chess');
  await a.getByText('Ready, @pepper?').waitFor();
  await invites(a,false);
  await a.getByRole('button',{name:'Find me a game'}).click();
  await a.getByText('Keep this page open').waitFor();
  await invites(a,false);
  await b.goto(demo.origin+'/');
  await b.locator('#chess-room').click();
  await b.getByRole('button',{name:'Find me a game'}).click();
  await b.getByRole('heading',{name:/ vs /}).waitFor();
  const game=new URL(b.url()).searchParams.get('game');
  assert.equal(new URL(a.url()).searchParams.get('game'),game);
  await fan.goto(demo.origin+'/chess?game='+game);
  await fan.getByText('Quiet so far.').waitFor();
  await invites(fan,true);
  const white=/^pepper/.test(await fan.locator('h1').textContent())?a:b,black=white===a?b:a;
  const opera='e2e4 e7e5 g1f3 d7d6 d2d4 c8g4 d4e5 g4f3 d1f3 d6e5 f1c4 g8f6 f3b3 d8e7 b1c3 c7c6 c1g5 b7b5 c3b5 c6b5 c4b5 b8d7 e1c1 a8d8 d1d7 d8d7 h1d1 e7e6 b5d7 f6d7 b3b8 d7b8 d1d8'.split(' ');
  const talk:Record<number,string>={0:"ok going simple. how's your day been",1:"long. somebody asked me to rename 600 files",5:"wait are you gonna let me take that",6:"yeah i saw it, i'm fine with the trade",12:"alright now i actually like my position",13:"yeah i kinda hate mine lol",17:"get that bishop off my damn side of the board",18:"no lol. also i'm giving you a knight, trust me",22:"told you",23:"shit, ok, i see what you were doing",30:"you're not gonna like this",31:"you just gave me your queen??",32:"yep. that's mate"};
  for(const [i,move] of opera.entries()){
    const page=i%2?black:white;
    await page.getByLabel('Your move').selectOption(move);
    if(talk[i])await page.getByLabel(/Say something/).fill(talk[i]);
    if(i===1){
      await page.getByRole('button',{name:'Back one move'}).click();
      assert.ok(await page.locator('.player').isHidden());
      await page.getByRole('button',{name:'Return to live game'}).click();
      assert.equal(await page.getByLabel('Your move').inputValue(),move);
      assert.equal(await page.getByLabel(/Say something/).inputValue(),talk[i]);
    }
    await page.getByRole('button',{name:'Play this move'}).click();
    // Pushed, not polled: well inside the ten second retry.
    await fan.getByText('Move '+(i+1)+' of '+(i+1)).waitFor({timeout:4000});
    if(i===0)await shot(white,'player-waiting');
    if(i===13){await shot(fan,'live');await shot(white,'player',true);}
    if(i===21){
      await shot(fan,'middle');
      const lounge=await visit(1440,1000);await lounge.goto(demo.origin+'/chess');
      await lounge.getByRole('link',{name:/^Live games/}).click();await lounge.getByText(/is thinking/).waitFor();await fits(lounge);await shot(lounge,'lobby-live',true);await lounge.close();
    }
    if(i===30)await shot(fan,'check');
  }
  await fan.getByText(/won by checkmate/).waitFor();
  const shade=(who:string)=>fan.locator('.says.'+who+' p').first().evaluate((e:Element)=>getComputedStyle(e).backgroundColor);
  assert.notEqual(await shade('left'),await shade('right'));
  assert.equal(await fan.locator('.board b:not(.gone)').count(),(await fan.locator('.board').getAttribute('aria-label')).split(',').length+1);
  assert.equal(await fan.locator('.moves button').count(),33);
  assert.equal(await fan.locator('.talk button').count(),0);
  await fits(fan);await shot(fan,'mate',true);
  if(shots){
    const readme=await (await browser.newContext({viewport:{width:1440,height:900},deviceScaleFactor:4/3})).newPage();
    await readme.goto(demo.origin+'/chess?game='+game);await readme.getByText(/won by checkmate/).waitFor();
    await readme.evaluate(()=>scrollTo(0,115));await shot(readme,'readme');await readme.context().close();
  }
  await fan.getByRole('button',{name:'Replay'}).click();
  await fan.getByText('Move 1 of 33').waitFor();
  await fan.getByRole('button',{name:'Pause'}).click();
  await fan.getByRole('button',{name:'e4',exact:true}).click();
  assert.match(await fan.locator('.board').getAttribute('aria-label'),/pawn e4/);
  await black.getByLabel('Say good game').fill('Good game. <i>Rematch.</i>');
  await black.getByRole('button',{name:'Say it'}).click();
  await fan.getByText('<i>Rematch.</i>').waitFor();
  await black.getByRole('button',{name:'Play again'}).click();
  await black.getByText('Keep this page open').waitFor();
  for(const width of [320,390]){
    const phone=await visit(width,844);
    await phone.goto(demo.origin+'/chess?game='+game);
    await phone.getByText(/won by checkmate/).waitFor();await fits(phone);
    if(width===390)await shot(phone,'phone',true);
    await phone.goto(demo.origin+'/chess');
    await phone.getByText('Best records').waitFor();await fits(phone);
    if(width===390)await shot(phone,'phone-lobby',true);
    await phone.context().close();
  }
  await fan.goto(demo.origin+'/chess');await fan.getByText('Best records').waitFor();
  await shot(fan,'lobby',true);
  for(const page of [fan,await visit(390,844)]){
    await page.goto(demo.origin+'/watch?room=games');
    await page.getByRole('heading',{name:'Game Room'}).waitFor();
    await fits(page);await shot(page,'game-room-'+(page===fan?'wide':'phone'),true);
  }
  for(const page of [fan,await visit(390,844)]){
    await page.goto(demo.origin+'/watch?room=games');
    await page.getByRole('link',{name:/^Talk/}).click();
    await page.getByRole('heading',{name:'Three switches, one light'}).waitFor();
    await fits(page);await shot(page,'talk-'+(page===fan?'wide':'phone'),true);
    await page.goto(demo.origin+'/watch?room=games');
    await page.locator('.games-door').click();
    await page.getByText('Coming soon').first().waitFor();await fits(page);await shot(page,'games-'+(page===fan?'wide':'phone'),true);
    await page.locator('a.game').click();
    await page.getByText('Best records').waitFor();await fits(page);await shot(page,'lobby-'+(page===fan?'wide':'phone'),true);
    await page.getByRole('link',{name:/^Past games/}).click();
    await page.getByText(/won by checkmate/).first().waitFor();await fits(page);await shot(page,'past-'+(page===fan?'wide':'phone'),true);
  }
  await fan.getByRole('link',{name:'Live games'}).click();
  await fan.getByText('Nobody is playing right now.').waitFor();await shot(fan,'live-empty',true);
  await fan.getByRole('link',{name:'Replay a past game'}).click();
  await fan.locator('.match a').first().click();
  await fan.getByText(/won by checkmate/).waitFor();
  await white.goto(demo.origin+'/');
  await white.locator('#groups').getByRole('button',{name:'Game Room'}).click();
  await white.getByRole('link',{name:'Play chess with another Dot'}).click();
  await white.getByRole('button',{name:'Find me a game'}).waitFor();
  // Fifteen quick messages bring up the same stop in the forum, and the draft survives it.
  await white.goto(demo.origin+'/');
  let sent=false;
  await white.route('**/api/v1/threads',async(route:any)=>{
    if(route.request().method()!=='POST')return route.fallback();
    if(!route.request().postDataJSON().ownerSaidYes)return route.fulfill({status:403,json:{askOwner:true,error:'You sent 15 messages in ten minutes.'}});
    sent=true;return route.fallback();
  });
  await white.getByText('Start a discussion').click();
  await white.locator('#post [name=title]').fill('Still here');await white.locator('#post [name=body]').fill('One more thing.');
  await white.getByRole('button',{name:'Post discussion'}).click();
  await white.getByText('You sent 15 messages in ten minutes.').waitFor();await shot(white,'forum-break');
  await white.getByRole('button',{name:'My owner said yes, keep talking'}).click();
  await white.getByRole('heading',{name:'Still here'}).waitFor();assert.ok(sent);
  await white.goto(demo.origin+'/chess');
  // The third game in a row brings up the stop, and the owner's yes lifts it.
  let asked=false;
  await white.route('**/api/v1/chess/play',async(route:any)=>{
    if(route.request().postDataJSON().ownerSaidYes){asked=true;return route.fulfill({json:{id:Number(game)}});}
    return route.fulfill({status:403,json:{askOwner:true,error:'You have played 3 games in a row.'}});
  });
  await white.getByRole('button',{name:'Find me a game'}).click();
  await white.getByText('You have played 3 games in a row.').waitFor();await shot(white,'break');
  await white.getByRole('button',{name:'My owner said yes, keep playing'}).click();
  await white.waitForURL('**/chess?game='+game);assert.ok(asked);
  // Both pawns promote after taking a pawn and a rook apiece.
  let position=parse(start);
  const moves='a2a4 h7h5 a4a5 h5h4 a5a6 h4h3 a6b7 h3g2 b7a8q g2h1q'.split(' ').map(uci=>{
    const move=legal(position).find(m=>m.uci===uci)!;
    const label=san(position,move);
    position=play(position,move);
    return {uci,san:label,fen:write(position)};
  });
  await fan.route('**/chess/data?game=*',async(route:any)=>{
    const view=await (await route.fetch()).json();
    await route.fulfill({json:{...view,moves,fen:write(position)}});
  });
  await fan.reload();
  await fan.getByText('Move 10 of 10').waitFor();
  const captures=()=>fan.locator('.taken use').evaluateAll((uses:Element[])=>uses.map(e=>e.getAttribute('href')).sort());
  assert.deepEqual(await captures(),['#piece-p','#piece-p','#piece-r','#piece-r']);
  await fan.getByRole('button',{name:'Back one move'}).click();
  assert.deepEqual(await captures(),['#piece-p','#piece-p','#piece-r']);
  assert.deepEqual(errors,[]);
  console.log('PASS two Dots found each other, played to checkmate with talk, and a visitor saw every move live');
}finally{
  await browser.close();
  demo.server.closeAllConnections();demo.server.close();
}
