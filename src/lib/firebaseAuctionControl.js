import { IPL_PLAYERS } from '../data/players.js';
import { r2, toFiniteNumber } from './auctionDisplay.js';
import { getSquadEntryId, normalizeSquad, mapRoomPlayers } from './auctionRules.js';

const indexById = new Map(IPL_PLAYERS.map((p, i) => [p.id, i]));
const values = (v) => Object.values(v || {}).filter(Boolean);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// The top-level Firebase playerOrder is the administrator's canonical queue.
// Accept existing numeric indexes, player IDs and sparse numeric-key objects.
// Object.values cannot discard index 0 (a valid player index).
export function firebasePlayerOrder(state) {
  const raw = state.playerOrder ?? state.room?.playerOrder;
  if (raw == null) return IPL_PLAYERS.flatMap((p, i) => ((state.room?.auctionType === 'legends') === (p.set === 'Legends')) ? [i] : []);
  return [...new Set(Object.values(raw).filter(v => v != null).map(v =>
    indexById.has(v) ? indexById.get(v) : /^\d+$/.test(String(v)) ? Number(v) : -1
  ).filter(i => IPL_PLAYERS[i]))];
}
export function ownedPlayerIds(state) {
  return new Set(values(state.teams).flatMap(t => normalizeSquad(t.squad).map(getSquadEntryId)).filter(Boolean));
}
export function isSoldRecord(message) {
  return message?.type === 'sold_card' || message?.type === 'sold' || Boolean(message?.metadata?.buyerId);
}
export function lotRecordMatches(message, live) {
  return Boolean(message && (message.lotVersion ?? 0) === (live.lotVersion ?? 0));
}

// Deterministic sale/unsold records survive the rolling 25-message activity
// feed. Accept older push-key sale records as well.
export function firebaseLotRecords(messages) {
  const records = {};
  for (const [key, message] of Object.entries(messages || {})) {
    const recordKey = message?.id || key;
    const id = recordKey.startsWith('lot_') ? recordKey.slice(4) : message?.metadata?.playerId;
    if (!indexById.has(id) || (!recordKey.startsWith('lot_') &&
        !isSoldRecord(message) && message?.type !== 'unsold' &&
        !(message?.type === 'log' && /UNSOLD$/.test(message.text || '')))) continue;
    const previous = records[id];
    const version = Number(message.lotVersion || 0);
    const previousVersion = Number(previous?.lotVersion || 0);
    if (!previous || version > previousVersion ||
        (version === previousVersion && Number(message.timestamp || 0) >= Number(previous.timestamp || 0))) {
      records[id] = message;
    }
  }
  return records;
}

// A manual live-player override interrupts a lot rather than completing it.
// Preserve its generation explicitly, even if an older auction attempt left
// an UNSOLD record or the administrator changed the canonical order.
function pendingInterruptedLots(state, records, owned = ownedPlayerIds(state)) {
  return Object.entries(state.room?.interruptedLots || {})
    .filter(([id, version]) => indexById.has(id) && !owned.has(id) &&
      version != null && Number.isFinite(Number(version)) &&
      !(records[id] && Number(records[id].lotVersion ?? 0) >= Number(version)))
    .sort((a, b) => Number(a[1]) - Number(b[1]) || a[0].localeCompare(b[0]));
}

function upcomingFirebasePlayers(state, currentId, records, includeLive = false) {
  const owned = ownedPlayerIds(state);
  const interrupted = new Set(pendingInterruptedLots(state, records, owned).map(([id]) => id));
  const closed = new Set([...values(state.room?.closedLotIds), ...Object.keys(records)]);
  const releasedIds = new Set([...values(state.room?.reauctionQueue),
    ...Object.keys(records).filter(id => isSoldRecord(records[id]))]);
  // A more recent unsold result supersedes an earlier release.
  for (const id of releasedIds) if (owned.has(id) || (records[id] && !isSoldRecord(records[id]))) releasedIds.delete(id);
  const pool = [...new Set([...firebasePlayerOrder(state).map(i => IPL_PLAYERS[i].id),
    ...releasedIds, ...interrupted, ...(includeLive && currentId ? [currentId] : [])])]
    .map(id => IPL_PLAYERS[indexById.get(id)]).filter(Boolean);
  const pending = pool.filter(p => !owned.has(p.id) && !closed.has(p.id) &&
    !releasedIds.has(p.id) && !interrupted.has(p.id) && p.id !== currentId);
  const currentIsLive = ['bidding', 'paused'].includes(state.live?.status);
  const released = pool.filter(p => releasedIds.has(p.id) && !interrupted.has(p.id) && (p.id !== currentId || !currentIsLive));
  const returnFirst = [...interrupted].filter(id => id !== currentId)
    .map(id => IPL_PLAYERS[indexById.get(id)]);
  const currentSet = state.live?.reauctionSet || IPL_PLAYERS[indexById.get(currentId)]?.set;
  // The first different set is the insertion point. Finish regular lots in
  // the current set, then put released players at the head of the next set.
  const boundary = pending.findIndex(p => p.set !== currentSet);
  const split = state.live?.reauctionSet ? 0 : boundary < 0 ? pending.length : boundary;
  const nextSet = state.live?.reauctionSet || pending[split]?.set || 'Re-auction';
  const queue = [...returnFirst, ...pending.slice(0, split),
    ...released.sort((a, b) => Number(a.id === currentId) - Number(b.id === currentId)).map(p => ({ ...p, reauction: true, queueGroup: nextSet })),
    ...pending.slice(split)];
  // If the very last lot was removed after settlement it is still eligible.
  if (!queue.length && releasedIds.has(currentId) && !owned.has(currentId)) {
    const player = IPL_PLAYERS[indexById.get(currentId)];
    if (player) queue.push({ ...player, reauction: true, queueGroup: 'Re-auction' });
  }
  if (includeLive && ['bidding', 'paused'].includes(state.live?.status) && !owned.has(currentId)) {
    const player = IPL_PLAYERS[indexById.get(currentId)];
    if (player) return [{ ...player, ...(releasedIds.has(currentId) ? { reauction: true, queueGroup: state.live?.reauctionSet || player.set } : {}) },
      ...queue.filter(p => p.id !== currentId)];
  }
  return queue;
}

export function chooseFirebaseNextPlayer(state, currentId = state.live?.playerId) {
  // The complete backend message collection is authoritative; derived indexes
  // may briefly lag a manual Firebase edit and must not suppress pending lots.
  const records = firebaseLotRecords(state.messages);
  return upcomingFirebasePlayers({ ...state, room: { ...state.room,
    closedLotIds: Object.keys(records), reauctionQueue: [] } }, currentId, records)[0] ?? null;
}

export function firebasePlayerCategories(state) {
  const records = firebaseLotRecords(state.messages);
  const upcoming = upcomingFirebasePlayers(state, state.live?.playerId, records, true);
  const upcomingIds = new Set(upcoming.map(p => p.id));
  const sold = [];
  const owned = new Set();
  for (const team of values(state.teams)) {
    for (const entry of normalizeSquad(team.squad)) {
      const id = getSquadEntryId(entry);
      const player = IPL_PLAYERS[indexById.get(id)];
      if (!player || owned.has(id)) continue;
      owned.add(id);
      sold.push({ ...player, bid: entry?.bid, teamId: team.teamId });
    }
  }
  const unsold = [...new Set([...values(state.room?.closedLotIds), ...Object.keys(records)])]
    .filter(id => !owned.has(id) && !upcomingIds.has(id) && !isSoldRecord(records[id]))
    .map(id => IPL_PLAYERS[indexById.get(id)]).filter(Boolean);
  return { upcoming, sold, unsold };
}

// Group consecutive lots only; grouping the entire list by original set name
// can incorrectly move later players ahead of intervening lots.
export function groupFirebaseUpcomingPlayers(players, live) {
  const groups = [];
  const currentId = ['bidding', 'paused'].includes(live?.status) ? live.playerId : null;
  for (const player of players) {
    const setName = player.id === currentId ? 'Current Live Player' : player.queueGroup || player.set || 'General Pool';
    const last = groups.at(-1);
    if (last?.setName === setName) last.players.push(player);
    else groups.push({ key: player.id, setName, players: [player] });
  }
  return groups;
}

export function newFirebaseLot(previous, playerId, now, timerSeconds) {
  return {
    playerId,
    lotPlayerId: playerId,
    lotVersion: toFiniteNumber(previous?.lotVersion, 0) + 1,
    currentBid: 0,
    highBidderId: '',
    highBidderName: 'No Bids',
    timerEndsAt: now + toFiniteNumber(timerSeconds, 10) * 1000,
    status: 'bidding',
    passes: null,
  };
}

// Rebuild derived totals from authoritative actual purchases, never by adding
// a refund repeatedly. Legacy unpriced entries cannot safely be priced at 0.
export function reconcileFirebaseTeam(team, budget, messages = {}) {
  if (!team) return team;
  const squad = normalizeSquad(team.squad);
  let spent = 0;
  for (const entry of squad) {
    const id = getSquadEntryId(entry);
    const record = messages['lot_' + id]?.metadata;
    const bid = typeof entry === 'object' ? entry?.bid : undefined;
    const price = bid ?? (record?.buyerId === team.userId ? record.bid : undefined);
    if (price == null || !Number.isFinite(Number(price)) || Number(price) < 0) return team;
    spent = r2(spent + Number(price));
  }
  const remaining = Math.max(0, r2(budget - spent));
  if (team.spent === spent && team.budgetRemaining === remaining) return team;
  return { ...team, spent, budgetRemaining: remaining };
}

// Called as a transaction on a room by the authenticated host. All sibling
// roster summaries and purse values update together, retrying on contention.
export function reconcileFirebaseRoom(state, now) {
  if (!state?.room || state.room.status !== 'active') return;
  const budget = toFiniteNumber(state.room.settings?.budget, 120);
  const teams = Object.fromEntries(Object.entries(state.teams || {}).filter(([,t]) => t).map(([key, team]) =>
    [key, reconcileFirebaseTeam(team, budget, state.messages)]));
  const players = mapRoomPlayers(state.room.players, p => {
    const t = Object.values(teams).find(t => t.userId === p.id);
    if (!t) return p;
    return { ...p, spent: t.spent ?? 0, squadCount: normalizeSquad(t.squad).length };
  });
  const room = { ...state.room, players };
  if (state.playerOrder != null || state.room.playerOrder != null) room.playerOrder = firebasePlayerOrder(state);
  const owned = ownedPlayerIds({ teams });
  const records = firebaseLotRecords(state.messages);
  const closed = Object.keys(records).sort();
  if (closed.length) room.closedLotIds = closed;
  else delete room.closedLotIds;
  const released = closed.filter(id => isSoldRecord(records[id]) && !owned.has(id));
  if (released.length) room.reauctionQueue = released;
  else delete room.reauctionQueue;
  let live = state.live;
  const interruptedLots = Object.fromEntries(pendingInterruptedLots(state, records, owned));
  if (live?.playerId && ['bidding', 'paused', 'sold', 'unsold'].includes(live.status)) {
    const valid = indexById.has(live.playerId);
    const changed = Boolean(live.lotPlayerId && live.lotPlayerId !== live.playerId);
    const alreadyOwned = ownedPlayerIds({ teams }).has(live.playerId);
    if (changed || !valid || (alreadyOwned && ['bidding', 'paused'].includes(live.status))) {
      const target = valid && !alreadyOwned ? IPL_PLAYERS[indexById.get(live.playerId)] :
        chooseFirebaseNextPlayer({ ...state, teams, room }, live.playerId);
      if (target) {
        const previousId = live.lotPlayerId;
        const previousVersion = toFiniteNumber(live.lotVersion, 0);
        if (changed && target.id !== previousId && indexById.has(previousId) &&
            ['bidding', 'paused'].includes(live.status) && !owned.has(previousId) &&
            !(records[previousId] && Number(records[previousId].lotVersion ?? 0) >= previousVersion)) {
          // The interrupted lot retains its original place as the next return.
          // Do not replace an existing earlier interruption on repeated jumps.
          interruptedLots[previousId] ??= previousVersion;
        }
        live = newFirebaseLot(live, target.id, now, room.settings?.bidTimer);
      } else live = { ...live, status: 'paused', remainingMs: 0 };
    } else if (!live.lotPlayerId) {
      live = { ...live, lotPlayerId: live.playerId };
    }
  }
  if (Object.keys(interruptedLots).length) room.interruptedLots = interruptedLots;
  else delete room.interruptedLots;
  if (same(teams, state.teams || {}) && same(room, state.room) && same(live, state.live)) return;
  return { ...state, room, ...(state.teams || Object.keys(teams).length ? { teams } : {}), ...(live ? { live } : {}) };
}

/**
 * Firebase get() temporarily populates the sync tree and then removes its
 * registration. With only child listeners, a transaction on the parent room
 * can therefore initially receive null and abort before contacting the
 * server. Keep a complete parent subscription alive until the transaction
 * settles. Never fabricate a replacement room from stale snapshot data.
 */
export async function runReadyFirebaseRoomTransaction(roomRef, updater, {
  subscribe, transact, timeoutMs = 10000,
}) {
  let unsubscribe;
  let timeout;
  try {
    const snapshot = await new Promise((resolve, reject) => {
      timeout = setTimeout(() => reject(new Error('Timed out loading Firebase auction room')), timeoutMs);
      unsubscribe = subscribe(roomRef, resolve, reject);
    });
    clearTimeout(timeout);
    if (!snapshot.exists()) return { committed: false, snapshot };

    return await transact(roomRef, current => {
      if (current == null) return undefined;
      return updater(current);
    }, { applyLocally: false });
  } finally {
    clearTimeout(timeout);
    if (typeof unsubscribe === 'function') unsubscribe();
  }
}