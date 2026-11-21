import React, { useState, useMemo, useEffect, useCallback } from 'react';
import { Users, Loader2, RefreshCw, Sparkles } from 'lucide-react';
import { motion } from 'framer-motion';
import { IPL_PLAYERS } from '../data/players';
import { TEAMS } from '../data/teams';
import { getAuctionAiRating, generateAuctionAiRating } from '../lib/directoryApi';
import { computeSquadDepartmentBalance } from '../lib/auctionDisplay';

// Increment this whenever the qualification rules change. This prevents old
// browser/D1 analysis results from being treated as current ratings.
const AI_RATING_RULES_VERSION = 2;

/**
 * Qualification order:
 * 1. Check the minimum squad size for the auction format.
 * 2. For Mega Auctions only, check the minimum role composition.
 */
function getSquadDisqualificationReason(
  players,
  auctionType,
  minPlayers,
  squadSize = players.length
) {
  if (squadSize < minPlayers) {
    return `Only ${squadSize} players – minimum ${minPlayers} required.`;
  }

  // The four department minimums are specific to Mega Auctions.
  if (auctionType !== 'mega') return null;

  const counts = {
    keepers: 0,
    batsmen: 0,
    bowlers: 0,
    allRounders: 0,
  };

  (Array.isArray(players) ? players : []).forEach((player) => {
    const role = String(player?.role || player?.type || '')
      .toLowerCase()
      .replace(/[^a-z]/g, '');

    if (role === 'wk' || role === 'keeper' || role === 'wicketkeeper' || role === 'wicketkeeperbatsman') {
      counts.keepers += 1;
    } else if (role === 'batsman' || role === 'batter' || role === 'batswoman') {
      counts.batsmen += 1;
    } else if (role === 'bowler') {
      counts.bowlers += 1;
    } else if (role === 'allrounder') {
      counts.allRounders += 1;
    }
  });

  if (counts.keepers < 2) {
    return `Only ${counts.keepers} Wicket-Keeper(s) – minimum 2 required.`;
  }
  if (counts.batsmen < 4) {
    return `Only ${counts.batsmen} Batsmen – minimum 4 required.`;
  }
  if (counts.bowlers < 4) {
    return `Only ${counts.bowlers} Bowlers – minimum 4 required.`;
  }
  if (counts.allRounders < 4) {
    return `Only ${counts.allRounders} All-Rounders – minimum 4 required.`;
  }

  return null;
}

function generateTacticalScoutAnalysis(eligibleTeams, mode) {
  const scoredTeams = eligibleTeams.map((team) => {
    const players = team.playersWithInfo || [];
    const count = players.length;
    const avgRating = count > 0
      ? players.reduce((sum, player) => sum + (player.rating || 75), 0) / count
      : 75;

    const bowlers = players.filter((player) => player.role === 'Bowler').length;
    const allRounders = players.filter((player) => player.role === 'All-Rounder').length;
    const batsmen = players.filter((player) => player.role === 'Batsman').length;
    const keepers = players.filter((player) => player.role === 'Wicket-Keeper').length;

    let balanceBonus = 0;
    if (keepers >= 1) balanceBonus += 2;
    if (bowlers + allRounders >= 4) balanceBonus += 3;
    if (batsmen >= 3) balanceBonus += 2;

    const rawScore = Math.round(avgRating * 0.95 + balanceBonus);
    const score = Math.min(98, Math.max(55, rawScore));

    let grade = 'B';
    if (score >= 90) grade = 'A+';
    else if (score >= 82) grade = 'A';
    else if (score >= 75) grade = 'B+';
    else if (score >= 68) grade = 'B';
    else grade = 'C';

    let title = 'Balanced Contender';
    let verdict = `Solid squad depth with dependable balance for ${mode}.`;

    if (bowlers >= 4 && bowlers > batsmen) {
      title = 'Bowling Powerhouse';
      verdict = 'Formidable bowling lineup with genuine wicket-takers and death-over specialists.';
    } else if (batsmen >= 4 && batsmen > bowlers) {
      title = 'Batting Heavyweights';
      verdict = 'Explosive batting depth capable of chasing or setting tournament-winning totals.';
    } else if (allRounders >= 3) {
      title = 'Dynamic All-Round XI';
      verdict = 'Outstanding tactical flexibility with multi-dimensional match-winners.';
    } else if (score >= 85) {
      title = 'Tournament Favorites';
      verdict = 'Complete roster balance with match-winners across powerplay, middle, and death phases.';
    }

    return {
      teamId: team.teamId,
      score,
      grade,
      title,
      verdict,
    };
  });

  scoredTeams.sort((a, b) => b.score - a.score);
  const best = scoredTeams[0];
  const winner = best
    ? {
        teamId: best.teamId,
        score: best.score,
        badge: 'Best Overall Squad',
        title: 'Tournament Champions',
        verdict: `${best.teamId} assembled the highest-rated squad for ${mode}, combining star power with complete tactical balance.`,
      }
    : null;

  return {
    winner,
    teams: scoredTeams,
    generatedAt: Date.now(),
  };
}

const SquadRating = ({ roomTeams = [], currentAuction, auctionId: propAuctionId, isHost = false }) => {
  const [aiAnalysis, setAiAnalysis] = useState(null);
  const [aiLoading, setAiLoading] = useState(false);
  const [cooldown, setCooldown] = useState(0);
  const [ratingMode, setRatingMode] = useState('normal');

  const auctionId = propAuctionId || currentAuction?.id;
  const auctionType = currentAuction?.auctionType || 'mega';
  const aiCacheKey = `crickauction_ai_v${AI_RATING_RULES_VERSION}_${auctionId}`;

  useEffect(() => {
    if (cooldown <= 0) return undefined;
    const timer = setInterval(() => {
      setCooldown((value) => Math.max(0, value - 1));
    }, 1000);
    return () => clearInterval(timer);
  }, [cooldown]);

  const minPlayers = useMemo(() => {
    if (auctionType === 'mega') return 18;
    if (auctionType === 'sprint11' || auctionType === 'legends') return 11;
    if (auctionType === 'sprint5') return 5;
    return currentAuction?.settings?.minPlayers || 18;
  }, [auctionType, currentAuction?.settings?.minPlayers]);

  const loadAiAnalysis = useCallback(async (force = false) => {
    if (!auctionId || roomTeams.length === 0) return;

    if (!force) {
      // Only load browser cache created with the current qualification rules.
      try {
        const localCached = localStorage.getItem(aiCacheKey);
        if (localCached) {
          const parsed = JSON.parse(localCached);
          if (parsed?.qualificationVersion === AI_RATING_RULES_VERSION && Array.isArray(parsed.teams)) {
            setAiAnalysis(parsed);
            return;
          }
        }
      } catch (error) {
        console.warn('[SquadRating] Could not read local AI cache', error);
      }
    }

    setAiLoading(true);
    try {
      if (!force) {
        // Ignore older server analyses that do not carry the current rule version.
        try {
          const cachedRes = await getAuctionAiRating(auctionId);
          const cachedAnalysis = cachedRes?.analysis;
          if (
            cachedAnalysis?.qualificationVersion === AI_RATING_RULES_VERSION &&
            Array.isArray(cachedAnalysis.teams)
          ) {
            try {
              localStorage.setItem(aiCacheKey, JSON.stringify(cachedAnalysis));
            } catch (error) {
              console.warn('[SquadRating] Could not save local AI cache', error);
            }
            setAiAnalysis(cachedAnalysis);
          }
        } catch (error) {
          console.warn('[SquadRating] Could not load cached AI analysis', error);
        }

        // AI generation remains host-triggered. A host can generate fresh ratings
        // when the previous server cache was created under older rules.
        return;
      }

      const mode =
        auctionType === 'legends'
          ? 'Legends XI (11 players per team. All-time T20/IPL legends dream XI: Requires iconic top order, legendary keeper, and ATG bowling attack.)'
          : auctionType === 'sprint11'
          ? '11-Classic (11 players per team, no bench. Requires balanced playing XI: solid top order, reliable keeper, and at least 5 bowling options.)'
          : auctionType === 'sprint5'
          ? '5-Sprint (5 players per team. High-octane sprint: Requires explosive hitters, 1 keeper, and lethal strike/death bowlers. High individual impact matters most.)'
          : 'Mega Auction (18-25 players per team. Full IPL squad: Requires starting XI excellence plus dependable bench depth and variety.)';

      const allTeamsData = roomTeams.map((team) => {
        const teamId = team.teamId || team.team_id;
        const squad = team.squad || [];
        const squadArr = Array.isArray(squad) ? squad : squad ? Object.values(squad) : [];
        const teamInfo = TEAMS.find((item) => item.id === teamId);

        const playersWithInfo = squadArr
          .map((soldPlayer) => {
            const playerId = typeof soldPlayer === 'string'
              ? soldPlayer
              : soldPlayer?.id || soldPlayer?.playerId;
            const info = IPL_PLAYERS.find((player) => player.id === playerId);
            return {
              name: info?.name || playerId,
              role: info?.role || 'Player',
              rating: info?.rating || 0,
            };
          })
          .filter((player) => player.name);

        const roster = playersWithInfo
          .map((player) => `${player.name} (${player.role}${player.rating ? ` ${player.rating}` : ''})`)
          .join(', ');

        // Use the actual signed squad count for the first (18-player) check.
        // Role counts use the known player records and fail safely for unknown roles.
        const disqualificationReason = getSquadDisqualificationReason(
          playersWithInfo,
          auctionType,
          minPlayers,
          squadArr.length
        );

        return {
          teamId,
          teamName: teamInfo?.name || teamId,
          spent: team.spent || 0,
          playerCount: squadArr.length,
          isDisqualified: Boolean(disqualificationReason),
          disqualificationReason,
          roster: roster || 'None',
          playersWithInfo,
        };
      });

      // Disqualified teams are never sent to the AI service.
      const eligibleTeams = allTeamsData.filter((team) => !team.isDisqualified);
      const disqualifiedTeams = allTeamsData
        .filter((team) => team.isDisqualified)
        .map((team) => ({
          teamId: team.teamId,
          score: 0,
          grade: 'F',
          title: 'Disqualified',
          verdict: `Disqualified: ${team.disqualificationReason}`,
        }));

      if (eligibleTeams.length === 0) {
        const allDisqualifiedAnalysis = {
          winner: null,
          generatedAt: Date.now(),
          qualificationVersion: AI_RATING_RULES_VERSION,
          teams: disqualifiedTeams,
        };
        try {
          localStorage.setItem(aiCacheKey, JSON.stringify(allDisqualifiedAnalysis));
        } catch (error) {
          console.warn('[SquadRating] Could not save AI analysis', error);
        }
        setAiAnalysis(allDisqualifiedAnalysis);
        return;
      }

      let resolvedAnalysis = null;
      let remoteCooldown = 0;

      try {
        const genRes = await generateAuctionAiRating(auctionId, {
          mode,
          teams: eligibleTeams,
          force,
        });

        if (genRes?.analysis && genRes.analysis.winner) {
          resolvedAnalysis = genRes.analysis;
          remoteCooldown = genRes.cooldown || 60;
        }
      } catch (cloudError) {
        console.warn('[SquadRating] Cloud AI unreachable, using tactical scout engine', cloudError);
      }

      if (!resolvedAnalysis || !resolvedAnalysis.winner) {
        resolvedAnalysis = generateTacticalScoutAnalysis(eligibleTeams, mode);
        remoteCooldown = 10;
      }

      const aiTeams = resolvedAnalysis.teams || [];
      const mergedTeams = [
        ...aiTeams,
        ...disqualifiedTeams.filter(
          (disqualifiedTeam) => !aiTeams.some(
            (aiTeam) => String(aiTeam.teamId || '').toUpperCase() ===
              String(disqualifiedTeam.teamId || '').toUpperCase()
          )
        ),
      ];

      const finalAnalysis = {
        ...resolvedAnalysis,
        qualificationVersion: AI_RATING_RULES_VERSION,
        teams: mergedTeams,
      };

      try {
        localStorage.setItem(aiCacheKey, JSON.stringify(finalAnalysis));
      } catch (error) {
        console.warn('[SquadRating] Could not save AI analysis', error);
      }
      setAiAnalysis(finalAnalysis);
      if (remoteCooldown > 0) setCooldown(remoteCooldown);
    } catch (error) {
      console.warn('[SquadRating] AI analysis unavailable', error);
    } finally {
      setAiLoading(false);
    }
  }, [auctionId, aiCacheKey, roomTeams, auctionType, minPlayers]);

  useEffect(() => {
    loadAiAnalysis(false);
  }, [loadAiAnalysis]);

  const calculatedLeaderboard = useMemo(() => {
    return roomTeams.map((team) => {
      const teamId = team.teamId || team.team_id;
      const userId = team.userId || team.user_id;
      const userName = team.userName || team.teamName || team.team_name;
      const squad = team.squad || [];
      const squadArr = Array.isArray(squad) ? squad : squad ? Object.values(squad) : [];

      let totalRating = 0;
      const normalizedPlayers = squadArr.map((player) => (
        typeof player === 'string' ? player : (player?.id || player?.playerId || player)
      ));
      const playersWithInfo = [];

      normalizedPlayers.forEach((playerId) => {
        const playerInfo = IPL_PLAYERS.find((player) => player.id === playerId);
        if (playerInfo?.rating) totalRating += playerInfo.rating;
        if (playerInfo) playersWithInfo.push(playerInfo);
      });

      const teamInfo = TEAMS.find((item) => item.id === teamId);
      const disqualificationReason = getSquadDisqualificationReason(
        playersWithInfo,
        auctionType,
        minPlayers,
        normalizedPlayers.length
      );
      const isDisqualified = Boolean(disqualificationReason);
      const departmentBalance = computeSquadDepartmentBalance(playersWithInfo, isDisqualified);
      const aiTeam = aiAnalysis?.teams?.find(
        (item) => String(item.teamId || '').toUpperCase() === String(teamId || '').toUpperCase()
      );

      return {
        userId,
        userName: userName || (teamInfo ? teamInfo.name : teamId),
        teamId,
        teamName: teamInfo?.name || teamId,
        teamLogo: teamInfo?.logo || null,
        totalRating,
        avgRating: normalizedPlayers.length > 0
          ? Number((totalRating / normalizedPlayers.length).toFixed(1))
          : 0,
        playerCount: normalizedPlayers.length,
        isDisqualified,
        disqualificationReason,
        ...departmentBalance,
        aiScore: isDisqualified ? (aiAnalysis ? 0 : undefined) : aiTeam?.score,
        aiGrade: isDisqualified ? (aiAnalysis ? 'F' : undefined) : aiTeam?.grade,
        aiTitle: isDisqualified ? 'Disqualified' : aiTeam?.title,
        aiVerdict: isDisqualified
          ? `Disqualified: ${disqualificationReason}`
          : aiTeam?.verdict,
      };
    }).sort((a, b) => {
      if (a.isDisqualified !== b.isDisqualified) return a.isDisqualified ? 1 : -1;

      if (ratingMode === 'normal') {
        if (b.balancedRating !== a.balancedRating) return b.balancedRating - a.balancedRating;
        if (b.rawAvgRating !== a.rawAvgRating) return b.rawAvgRating - a.rawAvgRating;
        if (b.totalRating !== a.totalRating) return b.totalRating - a.totalRating;
        return a.teamName.localeCompare(b.teamName);
      }

      if (a.aiScore !== undefined && b.aiScore !== undefined) return b.aiScore - a.aiScore;
      return (b.balancedRating || 0) - (a.balancedRating || 0);
    });
  }, [roomTeams, minPlayers, aiAnalysis, ratingMode, auctionType]);

  const winnerTeam = useMemo(() => {
    if (!aiAnalysis?.winner?.teamId) return null;
    return TEAMS.find((team) => team.id === aiAnalysis.winner.teamId) || {
      name: aiAnalysis.winner.teamId,
    };
  }, [aiAnalysis]);

  const topNormalTeam = useMemo(() => (
    calculatedLeaderboard.find((team) => !team.isDisqualified && team.balancedRating > 0) || null
  ), [calculatedLeaderboard]);

  if (roomTeams.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center p-8 text-center h-full">
        <Users className="w-16 h-16 text-gray-600 mb-4" />
        <h3 className="text-xl font-bold text-gray-300">No Squads Yet</h3>
        <p className="text-gray-500 mt-2">Squad ratings will appear once franchises start buying players.</p>
      </div>
    );
  }

  return (
    <div className="space-y-4 sm:space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 px-1 sm:px-0">
        <div>
          <h2 className="text-xl sm:text-2xl font-pixel uppercase tracking-tight text-white">
            Franchise Strength
          </h2>
          <p className="text-xs sm:text-sm font-sans text-slate-400 mt-0.5">
            {ratingMode === 'normal'
              ? 'Squad strength calculated from player dataset ratings'
              : 'Full squad evaluation based on AI scout analysis'}
          </p>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <div className="flex items-center gap-1 bg-white/5 border border-white/10 p-1 rounded-xl shrink-0">
            <button
              type="button"
              onClick={() => setRatingMode('normal')}
              className={`px-3 py-1.5 rounded-lg font-pixel text-[9px] sm:text-[10px] uppercase tracking-wider transition-all cursor-pointer flex items-center gap-1.5 ${
                ratingMode === 'normal'
                  ? 'bg-white text-black font-black shadow-md'
                  : 'text-slate-400 hover:text-white hover:bg-white/5'
              }`}
            >
              <span>Player Data</span>
            </button>
            <button
              type="button"
              onClick={() => setRatingMode('ai')}
              className={`px-3 py-1.5 rounded-lg font-pixel text-[9px] sm:text-[10px] uppercase tracking-wider transition-all cursor-pointer flex items-center gap-1.5 ${
                ratingMode === 'ai'
                  ? 'bg-white text-black font-black shadow-md'
                  : 'text-slate-400 hover:text-white hover:bg-white/5'
              }`}
            >
              <Sparkles size={11} className={ratingMode === 'ai' ? 'text-black' : 'text-slate-400'} />
              <span>AI Scout</span>
            </button>
          </div>

          {ratingMode === 'ai' && isHost && aiAnalysis && (
            <button
              type="button"
              onClick={() => loadAiAnalysis(true)}
              disabled={aiLoading || cooldown > 0}
              className="px-3 sm:px-4 py-2 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 text-white font-pixel text-[9px] sm:text-[10px] uppercase tracking-wider transition-all flex items-center gap-2 shrink-0 disabled:opacity-40 active:scale-[0.98] touch-manipulation cursor-pointer"
              title="Regenerate AI analysis with current squad qualification rules"
            >
              <RefreshCw size={12} className={aiLoading ? 'animate-spin text-white' : 'text-slate-400'} />
              <span className="hidden sm:inline">
                {aiLoading ? 'Analyzing...' : cooldown > 0 ? `Wait ${cooldown}s` : 'Re-analyze AI'}
              </span>
              <span className="sm:hidden">
                {aiLoading ? '...' : cooldown > 0 ? `${cooldown}s` : 'Refresh'}
              </span>
            </button>
          )}
        </div>
      </div>

      {ratingMode === 'normal' && topNormalTeam && topNormalTeam.balancedRating > 0 && (
        <motion.div
          initial={{ opacity: 0, y: -10 }}
          animate={{ opacity: 1, y: 0 }}
          className="relative overflow-hidden rounded-2xl sm:rounded-[2rem] bg-[#0c0d10] border border-white/15 p-5 sm:p-7 shadow-[0_24px_60px_-15px_rgba(0,0,0,0.85)] group"
        >
          {topNormalTeam.teamLogo && (
            <div className="absolute -right-8 -bottom-8 w-44 sm:w-64 h-44 sm:h-64 opacity-[0.05] group-hover:opacity-[0.08] transition-opacity pointer-events-none grayscale">
              <img src={topNormalTeam.teamLogo} alt="" className="w-full h-full object-contain" />
            </div>
          )}
          <div className="relative z-10">
            <div className="flex items-center justify-between gap-2 mb-3">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="px-3 py-1 rounded-full bg-white/10 text-white border border-white/20 font-pixel text-[8px] sm:text-[9px] uppercase tracking-wider">
                  Highest Rated Squad
                </span>
                <span className="font-pixel text-[8px] sm:text-[9px] text-slate-400 uppercase tracking-wider">
                  Player Data &amp; Balance Leader
                </span>
              </div>
              <span className="font-pixel font-bold text-[9px] sm:text-[10px] text-black bg-white px-3 py-1 rounded-full uppercase tracking-wider shrink-0 shadow-lg shadow-white/10">
                Rating {topNormalTeam.balancedRating} / 100
              </span>
            </div>
            <h3 className="text-lg sm:text-2xl font-pixel uppercase tracking-tight text-white drop-shadow-[0_2px_12px_rgba(255,255,255,0.08)]">
              {topNormalTeam.teamName}
            </h3>
            <p className="font-sans text-xs sm:text-sm text-slate-300 mt-2 leading-relaxed font-normal">
              Assembled the top squad rating ({topNormalTeam.balancedRating}/100 across {topNormalTeam.playerCount} players), rewarded for strong department balance across batting and bowling.
            </p>
          </div>
        </motion.div>
      )}

      {ratingMode === 'ai' && !aiLoading && !aiAnalysis && isHost && (
        <motion.div
          initial={{ opacity: 0, y: -6 }}
          animate={{ opacity: 1, y: 0 }}
          className="p-6 sm:p-7 rounded-2xl sm:rounded-3xl bg-[#0c0d10] border border-white/15 text-center relative overflow-hidden"
        >
          <div className="max-w-md mx-auto space-y-3">
            <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-white/5 border border-white/10 text-[8px] sm:text-[9px] font-pixel uppercase tracking-widest text-slate-400">
              Host Controls
            </div>
            <h3 className="text-base sm:text-xl font-pixel uppercase tracking-tight text-white">
              Generate AI Squad Ratings
            </h3>
            <p className="text-xs font-sans text-slate-400 leading-relaxed">
              Run the AI Scout to evaluate eligible squads, score franchise strength (0–100), and crown the winner. Disqualified squads are excluded.
            </p>
            <div className="pt-1">
              <button
                type="button"
                onClick={() => loadAiAnalysis(true)}
                disabled={aiLoading || cooldown > 0}
                className="px-6 py-2.5 rounded-xl bg-white hover:bg-slate-200 text-black font-pixel text-xs uppercase tracking-wider transition-all cursor-pointer shadow-lg active:scale-[0.98] disabled:opacity-40 inline-flex items-center gap-2"
              >
                {aiLoading ? 'Analyzing...' : cooldown > 0 ? `Wait ${cooldown}s` : 'Generate AI Ratings'}
              </button>
            </div>
          </div>
        </motion.div>
      )}

      {ratingMode === 'ai' && !aiLoading && !aiAnalysis && !isHost && (
        <motion.div
          initial={{ opacity: 0, y: -6 }}
          animate={{ opacity: 1, y: 0 }}
          className="p-6 sm:p-7 rounded-2xl sm:rounded-3xl bg-[#0c0d10] border border-white/10 text-center relative overflow-hidden"
        >
          <div className="max-w-md mx-auto space-y-2.5">
            <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-white/5 border border-white/10 text-[8px] sm:text-[9px] font-pixel uppercase tracking-widest text-slate-400">
              <span className="w-1.5 h-1.5 rounded-full bg-slate-400 animate-pulse" />
              Awaiting Host Generation
            </div>
            <h3 className="text-base sm:text-lg font-pixel uppercase tracking-tight text-white">
              AI Squad Ratings Pending
            </h3>
            <p className="text-xs font-sans text-slate-400 leading-relaxed">
              AI rating generation belongs to the room host. Please ask the host to generate the AI squad ratings.
            </p>
          </div>
        </motion.div>
      )}

      {ratingMode === 'ai' && aiAnalysis?.winner && (
        <motion.div
          initial={{ opacity: 0, y: -10 }}
          animate={{ opacity: 1, y: 0 }}
          className="relative overflow-hidden rounded-2xl sm:rounded-[2rem] bg-[#0c0d10] border border-white/15 p-5 sm:p-7 shadow-[0_24px_60px_-15px_rgba(0,0,0,0.85)] group"
        >
          {winnerTeam?.logo && (
            <div className="absolute -right-8 -bottom-8 w-44 sm:w-64 h-44 sm:h-64 opacity-[0.04] group-hover:opacity-[0.06] transition-opacity pointer-events-none grayscale">
              <img src={winnerTeam.logo} alt="" className="w-full h-full object-contain" />
            </div>
          )}
          <div className="relative z-10">
            <div className="flex items-center justify-between gap-2 mb-3">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="px-3 py-1 rounded-full bg-white/10 text-white border border-white/20 font-pixel text-[8px] sm:text-[9px] uppercase tracking-wider">
                  AI Scout Winner
                </span>
                <span className="font-pixel text-[8px] sm:text-[9px] text-slate-400 uppercase tracking-wider">
                  {aiAnalysis.winner.badge || 'Best Overall Squad'}
                </span>
              </div>
              {aiAnalysis.winner.score !== undefined && (
                <span className="font-pixel font-bold text-[9px] sm:text-[10px] text-black bg-white px-3 py-1 rounded-full uppercase tracking-wider shrink-0 shadow-lg shadow-white/10">
                  Rating {aiAnalysis.winner.score}/100
                </span>
              )}
            </div>
            <h3 className="text-lg sm:text-2xl font-pixel uppercase tracking-tight text-white drop-shadow-[0_2px_12px_rgba(255,255,255,0.08)]">
              {winnerTeam?.name || aiAnalysis.winner.teamId}
              {aiAnalysis.winner.title && (
                <span className="text-slate-300 ml-2 font-normal">— {aiAnalysis.winner.title}</span>
              )}
            </h3>
            <p className="font-sans text-xs sm:text-sm text-slate-300 mt-2 leading-relaxed font-normal">
              {aiAnalysis.winner.verdict}
            </p>
          </div>
        </motion.div>
      )}

      {ratingMode === 'ai' && aiLoading && (
        <div className="flex items-center gap-3 p-4 rounded-2xl bg-[#0c0d10] border border-white/10 text-slate-400 font-pixel text-[8px] sm:text-[9px] uppercase tracking-wider">
          <Loader2 size={13} className="animate-spin text-white shrink-0" />
          <span>AI Scout is analyzing eligible squad players and team balance...</span>
        </div>
      )}

      <div className="space-y-3 sm:space-y-4">
        {calculatedLeaderboard.map((team, idx) => (
          <motion.div
            key={team.teamId}
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: idx * 0.05 }}
            className={`w-full flex flex-row items-center justify-between p-3.5 sm:p-5 rounded-2xl sm:rounded-[1.75rem] bg-[#0c0d10] border transition-colors duration-200 relative overflow-hidden group gap-3 sm:gap-5 ${
              team.isDisqualified
                ? 'border-red-900/30 opacity-70 grayscale-[0.5]'
                : idx === 0
                  ? 'border-white/20 bg-white/[0.04] shadow-2xl'
                  : 'border-white/5 hover:border-white/15 hover:bg-white/[0.02]'
            }`}
          >
            <div className="absolute -right-8 -bottom-8 w-32 h-32 sm:w-56 sm:h-56 opacity-[0.03] group-hover:opacity-[0.05] transition-opacity pointer-events-none grayscale">
              {team.teamLogo && <img src={team.teamLogo} alt="" className="w-full h-full object-contain" />}
            </div>

            <div className="flex items-center gap-3 sm:gap-5 relative z-10 min-w-0 flex-1">
              <div className={`w-11 h-11 sm:w-14 sm:h-14 rounded-xl sm:rounded-2xl bg-white/5 border border-white/10 p-1.5 sm:p-2 flex items-center justify-center shadow-lg shrink-0 relative ${team.isDisqualified ? 'bg-red-950/20 border-red-900/30' : ''}`}>
                {team.teamLogo ? (
                  <img src={team.teamLogo} alt={team.teamName} className={`w-full h-full object-contain ${team.isDisqualified ? 'opacity-50' : ''}`} />
                ) : (
                  <Users className="w-full h-full text-slate-500 p-1" />
                )}
              </div>

              <div className="text-left min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="font-pixel text-slate-400 font-bold text-xs shrink-0">#{idx + 1}</span>
                  <h3 className={`font-pixel uppercase text-sm sm:text-xl tracking-tight transition-colors truncate ${team.isDisqualified ? 'text-gray-500' : 'text-white group-hover:text-slate-200'}`}>
                    {team.teamName}
                  </h3>
                </div>

                <div className="flex items-center gap-2 mt-1 flex-wrap">
                  <p className={`font-pixel text-[7px] sm:text-[9px] uppercase tracking-wider leading-none truncate ${team.isDisqualified ? 'text-red-400' : 'text-slate-400'}`}>
                    {team.playerCount} / {minPlayers} Players
                  </p>
                  {team.isDisqualified && (
                    <span className="font-pixel text-[7px] sm:text-[8px] uppercase tracking-wider bg-red-500/10 text-red-400 border border-red-500/20 px-1.5 py-0.5 rounded shrink-0">
                      Disqualified
                    </span>
                  )}
                  {ratingMode === 'ai' && team.aiGrade && (
                    <span className="font-pixel text-[7px] sm:text-[8px] uppercase tracking-wider bg-white/5 text-slate-300 border border-white/10 px-2 py-0.5 rounded shrink-0">
                      Grade {team.aiGrade}
                    </span>
                  )}
                </div>

                {ratingMode === 'normal' && team.isDisqualified && team.disqualificationReason && (
                  <p className="font-sans text-[10px] sm:text-xs text-red-300 mt-1 leading-relaxed">
                    {team.disqualificationReason}
                  </p>
                )}

                {ratingMode === 'ai' && team.aiVerdict && (
                  <p className="font-sans text-[11px] sm:text-xs text-slate-300 font-normal mt-1 leading-relaxed">
                    {team.aiTitle && (
                      <span className="font-pixel uppercase text-white text-[9px] sm:text-[10px] tracking-wide mr-1.5">
                        {team.aiTitle}:
                      </span>
                    )}
                    {team.aiVerdict}
                  </p>
                )}
              </div>
            </div>

            <div className="flex flex-col items-end justify-center relative z-10 shrink-0 pl-2 sm:pl-5">
              <span className={`block font-pixel text-[7px] sm:text-[8px] uppercase tracking-widest mb-0.5 ${team.isDisqualified ? 'text-red-400' : 'text-slate-400'}`}>
                {ratingMode === 'normal' ? 'Squad Rating' : 'AI Rating'}
              </span>
              <div className="flex items-baseline gap-0.5">
                <span className={`text-xl sm:text-3xl font-black leading-none ${team.isDisqualified ? 'text-red-600/50' : 'text-white'}`}>
                  {ratingMode === 'normal'
                    ? (team.balancedRating > 0 ? team.balancedRating : '—')
                    : (team.aiScore !== undefined ? team.aiScore : '—')}
                </span>
                {(ratingMode === 'normal' ? team.balancedRating > 0 : team.aiScore !== undefined) && (
                  <span className="text-[9px] sm:text-[10px] text-slate-500 font-mono font-bold">/100</span>
                )}
              </div>
            </div>
          </motion.div>
        ))}
      </div>
    </div>
  );
};

export default SquadRating;
