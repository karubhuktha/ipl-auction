import test from 'node:test';
import assert from 'node:assert/strict';
import { IPL_PLAYERS } from '../src/data/players.js';
import { firebasePlayerOrder, chooseFirebaseNextPlayer, reconcileFirebaseRoom,
  reconcileFirebaseTeam, newFirebaseLot, lotRecordMatches } from '../src/lib/firebaseAuctionControl.js';
import { transactAdvance, transactBid, transactSale } from '../src/lib/auctionTransactions.js';
const [a,b,c] = IPL_PLAYERS;
const d = IPL_PLAYERS.find(p => p.set !== a.set);
const idx = p => IPL_PLAYERS.indexOf(p);
const sold = (p, bid=10) => ({ type: 'sold_card', lotVersion: 1, metadata: { playerId:p.id, buyerId:'u', bid } });
const unsold = { type:'log', lotVersion: 1, text:'UNSOLD' };
const base = () => ({
  room: { hostId:'u', status:'active', settings:{budget:120,bidTimer:10}, players:[{id:'u',spent:30,squadCount:2}], playerOrder:[idx(a),idx(b),idx(c),idx(d)] },
  playerOrder:[idx(a),idx(b),idx(c),idx(d)],
  teams: { team: { userId:'u', spent:30,budgetRemaining:90,squad:[{id:b.id,bid:20}] } },
  live: { playerId:b.id, lotPlayerId:b.id, lotVersion:2,status:'sold' },
  messages: { ['lot_'+a.id]:sold(a), ['lot_'+b.id]:sold(b,20) }
});
test('Firebase deletion recalculates purse and room count exactly once', () => {
  const repaired = reconcileFirebaseRoom(base(), 1000);
  assert.equal(repaired.teams.team.spent,20);
  assert.equal(repaired.teams.team.budgetRemaining,100);
  assert.equal(repaired.room.players[0].spent,20);
  assert.equal(repaired.room.players[0].squadCount,1);
  assert.equal(reconcileFirebaseRoom(repaired, 1000),undefined);
});
test('removing final player refunds whole purse; sparse roster supported', () => {
  assert.equal(reconcileFirebaseTeam({spent:30,budgetRemaining:90,squad:{}},120).budgetRemaining,120);
  assert.equal(reconcileFirebaseTeam({spent:30,budgetRemaining:90,squad:{4:{id:b.id,bid:20}}},120).budgetRemaining,100);
});
test('released player returns after current set, before next set', () => {
  const state=base();
  assert.equal(chooseFirebaseNextPlayer(state).id,c.id);
  state.messages['lot_'+c.id]=unsold;
  state.live.playerId=c.id;
  assert.equal(chooseFirebaseNextPlayer(state).id,a.id);
  state.messages['lot_'+a.id]=unsold;
  state.live.playerId=a.id;
  assert.equal(chooseFirebaseNextPlayer(state).id,d.id);
});
test('Firebase direct player ID override clears old bidder and timer', () => {
  const state=base();
  state.live={...state.live, playerId:d.id,status:'bidding',currentBid:50,highBidderId:'u',passes:{u:true}};
  const next=reconcileFirebaseRoom(state,1000).live;
  assert.equal(next.playerId,d.id);
  assert.equal(next.lotPlayerId,d.id);
  assert.equal(next.currentBid,0);
  assert.equal(next.highBidderId,'');
  assert.equal(next.timerEndsAt,11000);
  assert.equal(next.lotVersion,3);
  assert.equal(transactSale(state.live,12000),undefined);
});
test('already purchased player is never selected after manual ID change', () => {
  const state=base();
  state.live={...state.live,playerId:b.id,lotPlayerId:a.id,status:'bidding'};
  assert.notEqual(reconcileFirebaseRoom(state,1000).live.playerId,b.id);
});
test('mixed index and ID order including zero and sparse entries, deduplicated', () => {
  assert.deepEqual(firebasePlayerOrder({playerOrder:{0:0,2:b.id,4:0,7:'bad'}}),[0,idx(b)]);
});
test('out-of-order player completion skips all sold and unsold entries', () => {
  const state=base();
  state.teams.team.squad.push({id:a.id,bid:10});
  state.messages['lot_'+c.id]=unsold;
  state.live.playerId=d.id;
  assert.equal(chooseFirebaseNextPlayer(state),null);
});
test('same player on a new lot has distinct generation; stale advance aborts', () => {
  const old=newFirebaseLot(null,a.id,0,10);
  const fresh=newFirebaseLot(old,a.id,100,10);
  assert.equal(lotRecordMatches({lotVersion:old.lotVersion},fresh),false);
  assert.equal(transactAdvance({...fresh,status:'sold'},{currentPlayerId:a.id,expectedLotVersion:old.lotVersion,nextPlayerId:b.id,timerEndsAt:100}),undefined);
});
test('invalid live ID never resets to already-owned player', () => {
  const state=base();
  state.live={...state.live,playerId:'invalid',status:'bidding'};
  assert.notEqual(reconcileFirebaseRoom(state,1000).live.playerId,b.id);
});
test('legacy roster without verifiable bid is not silently refunded', () => {
  const team={userId:'u',squad:[a.id],spent:30,budgetRemaining:90};
  assert.equal(reconcileFirebaseTeam(team,120),team);
});

test('host settlement is atomic and retries cannot restore a manually removed purchase', async () => {
  const { transactFirebaseFinalization } = await import('../src/lib/auctionTransactions.js');
  const state=base();
  const lot = { playerId:c.id,lotPlayerId:c.id,lotVersion:3,status:'sold',highBidderId:'u',highBidderTeamId:'CSK',highBidderName:'User',currentBid:5 };
  state.live=lot;
  // match the actual Firebase team key
  state.teams={ R_u:state.teams.team };
  const next=transactFirebaseFinalization(state,{lot,player:c,teamName:'CSK',roomId:'R',now:5000});
  assert.equal(next.teams.R_u.budgetRemaining,95);
  assert.equal(next.messages['lot_'+c.id].lotVersion,3);
  next.teams.R_u.squad=next.teams.R_u.squad.filter(x=>x.id!==c.id);
  const refunded=reconcileFirebaseRoom(next,6000);
  assert.equal(refunded.teams.R_u.budgetRemaining,100);
  assert.equal(transactFirebaseFinalization(refunded,{lot,player:c,roomId:'R',now:7000}),undefined);
});
test('host settlement refuses to add the same player to another team', async () => {
  const { transactFirebaseFinalization } = await import('../src/lib/auctionTransactions.js');
  const state=base();
  const lot={playerId:b.id,lotPlayerId:b.id,lotVersion:3,status:'sold',highBidderId:'v',highBidderTeamId:'MI',highBidderName:'V',currentBid:25};
  state.live=lot;
  const next=transactFirebaseFinalization(state,{lot,player:b,roomId:'R',now:5000});
  assert.equal(next.teams.R_v,undefined);
  assert.equal(next.messages['lot_'+b.id].type,'log');
});

test('Firebase room transaction waits for complete parent cache and retains it until settlement', async () => {
  const { runReadyFirebaseRoomTransaction } = await import('../src/lib/firebaseAuctionControl.js');
  const { transactFirebaseFinalization } = await import('../src/lib/auctionTransactions.js');
  let subscribed = false;
  let cacheReady = false;
  let cleaned = false;
  let state = base();
  const lot = { playerId:c.id,lotPlayerId:c.id,lotVersion:3,status:'sold',highBidderId:'u',highBidderTeamId:'CSK',highBidderName:'User',currentBid:5 };
  state.live = lot;
  state.teams = { R_u:state.teams.team };
  const snapshot = () => ({ exists: () => true, val: () => state });
  const result = await runReadyFirebaseRoomTransaction('R', current =>
    transactFirebaseFinalization(current, { lot, player:c, teamName:'CSK', roomId:'R', now:5000 }), {
    subscribe: (ref, next) => {
      subscribed = true;
      queueMicrotask(() => { cacheReady = true; next(snapshot()); });
      return () => { subscribed = false; cleaned = true; cacheReady = false; };
    },
    transact: async (ref, updater, options) => {
      assert.equal(subscribed && cacheReady, true);
      assert.deepEqual(options, { applyLocally:false });
      const next = updater(cacheReady ? state : null);
      assert.ok(next, 'cold cache would abort the previous implementation');
      state = next;
      return { committed:true, snapshot:snapshot() };
    },
  });
  assert.equal(result.committed, true);
  assert.equal(cleaned,true);
  assert.equal(state.teams.R_u.budgetRemaining,95);
  assert.equal(state.messages['lot_'+c.id].lotVersion,3);
  const nextPlayer = chooseFirebaseNextPlayer(state);
  const advanced = transactAdvance(state.live, {
    currentPlayerId:c.id, expectedLotVersion:3, nextPlayerId:nextPlayer.id, timerEndsAt:15000,
  });
  assert.equal(advanced.status,'bidding');
  assert.equal(advanced.lotVersion,4);
  assert.notEqual(advanced.playerId,c.id);
});

test('Firebase room transaction releases listener on errors and does not write a deleted room', async () => {
  const { runReadyFirebaseRoomTransaction } = await import('../src/lib/firebaseAuctionControl.js');
  let unsubscribed = 0;
  const subscriber = (exists) => (ref,next) => {
    next({exists:()=>exists});
    return () => { unsubscribed++; };
  };
  const skipped = await runReadyFirebaseRoomTransaction('R', () => assert.fail('deleted room'), {
    subscribe:subscriber(false), transact:()=>assert.fail('deleted room must not be written'),
  });
  assert.equal(skipped.committed,false);
  await assert.rejects(runReadyFirebaseRoomTransaction('R', () => {}, {
    subscribe:subscriber(true), transact:async()=>{ throw new Error('permission denied'); },
  }), /permission denied/);
  assert.equal(unsubscribed,2);
});

test('Firebase room transaction releases listener when initial parent snapshot times out', async () => {
  const { runReadyFirebaseRoomTransaction } = await import('../src/lib/firebaseAuctionControl.js');
  let cleaned = false;
  await assert.rejects(runReadyFirebaseRoomTransaction('R', ()=>{}, {
    subscribe:()=>()=>{cleaned=true;},
    transact:()=>assert.fail('transaction must wait for parent snapshot'),
    timeoutMs:5,
  }), /Timed out/);
  assert.equal(cleaned,true);
});
