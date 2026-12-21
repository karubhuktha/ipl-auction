import { r2, toFiniteNumber } from './auctionDisplay.js';
import { newFirebaseLot, ownedPlayerIds, lotRecordMatches, reconcileFirebaseRoom, chooseFirebaseNextPlayer } from './firebaseAuctionControl.js';
import { getNextBidAmount, mapRoomPlayers, normalizeSquad } from './auctionRules.js';

/**
 * Pure update functions for the Realtime Database transactions used by the
 * cloud auction. Returning `undefined` aborts the transaction, exactly like the
 * inline functions they replaced. Tests import these directly.
 */

export function transactBid(currentData, {
  userId,
  userName,
  teamId,
  playerId,
  now,
  timerMs,
  budget,
  basePrice,
  targetBid,
}) {
  if (!currentData) return currentData;
  if (currentData.status !== 'bidding') return;
  if (currentData.lotPlayerId && currentData.lotPlayerId !== currentData.playerId) return;
  // The user clicked on a specific lot; never apply that click to the next one.
  if (playerId && currentData.playerId !== playerId) return;
  if (currentData.highBidderId === userId) return;
  if (currentData.timerEndsAt && now >= currentData.timerEndsAt) return;

  const currentBid = toFiniteNumber(currentData.currentBid, 0);
  const minNextBid = currentBid === 0
    ? toFiniteNumber(basePrice, 0)
    : getNextBidAmount({ basePrice }, currentBid);

  const requestedBid = typeof targetBid === 'number' && Number.isFinite(targetBid)
    ? toFiniteNumber(targetBid, 0)
    : null;
  if (requestedBid != null && requestedBid < minNextBid) return;

  const nextBid = requestedBid != null ? r2(requestedBid) : minNextBid;

  if (nextBid > toFiniteNumber(budget, 0)) return;

  return {
    ...currentData,
    currentBid: nextBid,
    highBidderId: userId,
    highBidderName: userName,
    highBidderTeamId: teamId,
    timerEndsAt: now + timerMs,
    passes: null,
  };
}

export function transactSale(currentData, now) {
  if (!currentData) return currentData;
  if (currentData.status !== 'bidding') return;
  if (currentData.lotPlayerId && currentData.lotPlayerId !== currentData.playerId) return;
  if (currentData.timerEndsAt && now < currentData.timerEndsAt) return;

  return {
    ...currentData,
    status: currentData.highBidderId ? 'sold' : 'unsold',
  };
}

export function transactTeamSale(currentTeam, {
  roomId,
  playerId,
  bid,
  winnerId,
  winnerTeamId,
  winnerName,
  initialBudget = 120,
}) {
  const baseTeam = currentTeam || {
    auctionId: roomId,
    userId: winnerId,
    teamId: winnerTeamId || '',
    teamName: winnerName || 'Unknown',
    squad: [],
    spent: 0,
    budgetRemaining: toFiniteNumber(initialBudget, 120),
  };

  const currentSquad = normalizeSquad(baseTeam.squad);

  // A delayed recovery for an older lot must not rewrite a newer squad/purse.
  if (
    !playerId ||
    currentSquad.some((entry) =>
      (typeof entry === 'string' ? entry : entry?.id) === playerId,
    )
  ) {
    return currentTeam;
  }

  const squad = [...currentSquad, { id: playerId, bid: toFiniteNumber(bid, 0) }];
  const spent = squad.reduce(
    (sum, entry) => r2(sum + toFiniteNumber(typeof entry === 'object' ? entry.bid : 0, 0)),
    0,
  );

  return {
    ...baseTeam,
    teamId: winnerTeamId || baseTeam.teamId || '',
    teamName: winnerName || baseTeam.teamName || 'Unknown',
    budgetRemaining: Math.max(0, r2(toFiniteNumber(initialBudget, 120) - spent)),
    spent,
    squad,
  };
}

export function transactRoomPlayersSale(currentRoom, {
  winnerId,
  totalSpent,
  squadCount,
}) {
  if (!currentRoom?.players) return currentRoom;

  return {
    ...currentRoom,
    players: mapRoomPlayers(currentRoom.players, (player) => player).map((player) => (
      player.id === winnerId
        ? {
            ...player,
            spent: Math.max(toFiniteNumber(player.spent, 0), toFiniteNumber(totalSpent, 0)),
            squadCount: Math.max(toFiniteNumber(player.squadCount, 0), toFiniteNumber(squadCount, 0)),
          }
        : player
    )),
  };
}

export function transactAdvance(currentLive, {
  currentPlayerId,
  nextPlayerId,
  timerEndsAt,
  expectedLotVersion,
  reauctionSet,
}) {
  if (!currentLive) return currentLive;
  if (currentLive.playerId !== currentPlayerId) return;
  if (currentLive.lotPlayerId && currentLive.lotPlayerId !== currentLive.playerId) return;
  if (expectedLotVersion != null && (currentLive.lotVersion ?? 0) !== expectedLotVersion) return;
  if (currentLive.status !== 'sold' && currentLive.status !== 'unsold') return;

  if (!nextPlayerId) return { ...currentLive, status: 'completed' };
  return { ...newFirebaseLot(currentLive, nextPlayerId, timerEndsAt, 0), ...(reauctionSet ? { reauctionSet } : {}) };
}

// Reconcile ownership and select the next lot in the same transaction. An
// administrator's concurrent Firebase edit therefore cannot be missed at the
// transition between sets.
export function transactFirebaseAdvance(state, { settledLive, now }) {
  const live = state?.live;
  if (state?.room?.status !== 'active' || !live ||
      live.playerId !== settledLive.playerId ||
      (live.lotVersion ?? 0) !== (settledLive.lotVersion ?? 0) ||
      !lotRecordMatches(state.messages?.['lot_' + live.playerId], live)) return;
  const next = chooseFirebaseNextPlayer(state);
  const advanced = transactAdvance(live, {
    currentPlayerId: live.playerId, expectedLotVersion: live.lotVersion ?? 0,
    nextPlayerId: next?.id, reauctionSet: next?.reauction ? next.queueGroup : undefined,
    timerEndsAt: now + (state.room.settings?.bidTimer || 10) * 1000,
  });
  if (!advanced) return;
  const reconciled = reconcileFirebaseRoom(state, now) ?? state;
  return { ...reconciled, live: advanced,
    room: { ...reconciled.room, ...(!next ? { status: 'completed' } : {}) } };
}

// Host-only Firebase room transaction: finalizes a specific generation, with
// squad ownership, purse, and settlement record committed in one operation.
export function transactFirebaseFinalization(state, { lot, player, teamName, roomId, now }) {
  const live = state?.live;
  if (state?.room?.status !== 'active' || !live || !player ||
      live.playerId !== lot.playerId || (live.lotVersion ?? 0) !== (lot.lotVersion ?? 0) ||
      !['sold', 'unsold'].includes(live.status) ||
      (live.lotPlayerId && live.lotPlayerId !== live.playerId)) return;
  const key = `lot_${player.id}`;
  const previous = state.messages?.[key];
  if (lotRecordMatches(previous, live) || (previous?.lotVersion ?? 0) > (live.lotVersion ?? 0)) return;
  const teams = { ...state.teams };
  const otherOwner = Object.values(teams).some(t => t?.userId !== live.highBidderId &&
    ownedPlayerIds({ teams: { t } }).has(player.id));
  const sold = live.status === 'sold' && Boolean(live.highBidderId) && !otherOwner;
  if (sold) {
    const teamKey = `${roomId}_${live.highBidderId}`;
    teams[teamKey] = transactTeamSale(teams[teamKey], {
      roomId, playerId: player.id, bid: live.currentBid, winnerId: live.highBidderId,
      winnerTeamId: live.highBidderTeamId, winnerName: teamName || live.highBidderName,
      initialBudget: toFiniteNumber(state.room.settings?.budget, 120),
    });
  }
  const message = {
    lotVersion: live.lotVersion ?? 0,
    userId: 'system', userName: 'System',
    text: otherOwner ? `${player.name} already belongs to a team; duplicate sale skipped` :
      sold ? `${player.name} SOLD to ${teamName || live.highBidderName} for ₹${live.currentBid} Cr` :
      `${player.name} UNSOLD`,
    type: sold ? 'sold_card' : 'log',
    metadata: sold ? {
      playerId: player.id, teamId: live.highBidderTeamId, bid: live.currentBid,
      buyerId: live.highBidderId, buyerName: live.highBidderName,
    } : null,
    timestamp: now,
  };
  const next = { ...state, teams, messages: { ...state.messages, [key]: message } };
  return reconcileFirebaseRoom(next, now) ?? next;
}
