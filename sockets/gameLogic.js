const crypto = require('crypto');
const User = require('../models/User');

// ─── House Edge Configuration ──────────────────────────────────────────────────
const HOUSE_EDGE = 0.03; // 3% house edge
const TICK_INTERVAL_MS = 100; // 100ms ticks → smooth 10fps server-side, interpolated to 60fps on client
const MIN_BET = 10;
const MAX_BET = 10000;
const BETTING_PHASE_DURATION_MS = 7000; // 7 seconds to place bets
const COUNTDOWN_DURATION_MS = 3000;     // 3 second countdown before launch

// ─── Game States ───────────────────────────────────────────────────────────────
const GAME_STATE = {
  BETTING: 'BETTING',
  COUNTDOWN: 'COUNTDOWN',
  RUNNING: 'RUNNING',
  CRASHED: 'CRASHED',
};

// ─── Provably Fair Crash Point Generation ─────────────────────────────────────
/**
 * Generates a provably fair crash point using HMAC-SHA256.
 * Uses the formula: (1 - HOUSE_EDGE) / (1 - random) for the house edge.
 * @param {string} serverSeed - Secret server seed (kept hidden until reveal)
 * @param {string} roundId - Public round identifier
 * @returns {number} Crash multiplier (minimum 1.00)
 */
function generateCrashPoint(serverSeed, roundId) {
  // Create a deterministic hash from server seed + round ID
  const hmac = crypto.createHmac('sha256', serverSeed);
  hmac.update(roundId);
  const hash = hmac.digest('hex');

  // Convert first 8 hex chars to a number in range [0, 1)
  const hexSegment = hash.slice(0, 8);
  const intValue = parseInt(hexSegment, 16);
  const maxInt = 0xffffffff; // 2^32 - 1
  const random = intValue / maxInt;

  // Apply house edge formula: (1 - houseEdge) / (1 - random)
  // This produces 97% RTP with a minimum payout of 1.00x
  if (random >= (1 - HOUSE_EDGE)) {
    return 1.00; // Instant crash (~3% of rounds)
  }

  const crashPoint = (1 - HOUSE_EDGE) / (1 - random);

  // Floor to 2 decimal places, minimum 1.00
  return Math.max(1.00, Math.floor(crashPoint * 100) / 100);
}

// ─── Round History Buffer ──────────────────────────────────────────────────────
const roundHistory = []; // Last 20 rounds
const MAX_HISTORY = 20;

function addToHistory(round) {
  roundHistory.unshift({
    roundId: round.roundId,
    crashPoint: round.crashPoint,
    serverSeedHash: round.serverSeedHash, // Reveal hash BEFORE, seed AFTER
    serverSeed: round.serverSeed,         // Reveal seed AFTER crash (provably fair)
    timestamp: round.startTime,
  });
  if (roundHistory.length > MAX_HISTORY) roundHistory.pop();
}

// ─── Main Game Logic Initializer ──────────────────────────────────────────────
function initGameLogic(io) {
  // In-memory game state
  let state = {
    phase: GAME_STATE.BETTING,
    roundId: null,
    serverSeed: null,
    serverSeedHash: null,
    crashPoint: null,
    currentMultiplier: 1.00,
    startTime: null,
    bets: new Map(),       // socketId → { userId, username, amount, cashedOut, cashOutAt }
    tickTimer: null,
    phaseTimer: null,
  };

  // ─── Utility: Broadcast current state snapshot ──────────────────────────────
  function broadcastState(extraData = {}) {
    const publicBets = Array.from(state.bets.values()).map(({ username, amount, cashedOut, cashOutAt }) => ({
      username,
      amount,
      cashedOut,
      cashOutAt,
    }));

    io.emit('game:state', {
      phase: state.phase,
      roundId: state.roundId,
      serverSeedHash: state.serverSeedHash,
      currentMultiplier: state.currentMultiplier,
      bets: publicBets,
      history: roundHistory,
      ...extraData,
    });
  }

  // ─── Phase 1: BETTING ────────────────────────────────────────────────────────
  function startBettingPhase() {
    // Generate provably fair seeds for next round
    const serverSeed = crypto.randomBytes(32).toString('hex');
    const roundId = `round_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const serverSeedHash = crypto.createHash('sha256').update(serverSeed).digest('hex');
    const crashPoint = generateCrashPoint(serverSeed, roundId);

    state = {
      phase: GAME_STATE.BETTING,
      roundId,
      serverSeed,
      serverSeedHash,
      crashPoint,
      currentMultiplier: 1.00,
      startTime: null,
      bets: new Map(),
      tickTimer: null,
      phaseTimer: null,
    };

    console.log(`\n🎲 New round: ${roundId} | Crash @ ${crashPoint}x (hidden)`);
    broadcastState({ bettingEndsIn: BETTING_PHASE_DURATION_MS });

    state.phaseTimer = setTimeout(startCountdown, BETTING_PHASE_DURATION_MS);
  }

  // ─── Phase 2: COUNTDOWN ──────────────────────────────────────────────────────
  function startCountdown() {
    state.phase = GAME_STATE.COUNTDOWN;
    broadcastState({ countdownEndsIn: COUNTDOWN_DURATION_MS });

    state.phaseTimer = setTimeout(startRunningPhase, COUNTDOWN_DURATION_MS);
  }

  // ─── Phase 3: RUNNING ────────────────────────────────────────────────────────
  function startRunningPhase() {
    state.phase = GAME_STATE.RUNNING;
    state.startTime = Date.now();
    state.currentMultiplier = 1.00;

    console.log(`🚀 Round ${state.roundId} LAUNCHED`);
    broadcastState();

    // Tick every 100ms — client interpolates to 60fps
    state.tickTimer = setInterval(gameTick, TICK_INTERVAL_MS);
  }

  // ─── Game Tick: Called every 100ms ───────────────────────────────────────────
  function gameTick() {
    const elapsed = Date.now() - state.startTime;

    // Multiplier growth formula: exponential curve
    // e^(0.00006 * elapsed_ms) gives a natural-feeling curve
    state.currentMultiplier = Math.floor(Math.exp(0.00006 * elapsed) * 100) / 100;

    // Check if we've hit the crash point
    if (state.currentMultiplier >= state.crashPoint) {
      state.currentMultiplier = state.crashPoint;
      clearInterval(state.tickTimer);
      triggerCrash();
      return;
    }

    // Broadcast tick to all clients
    io.emit('game:tick', {
      multiplier: state.currentMultiplier,
      elapsed,
      phase: state.phase,
    });
  }

  // ─── Phase 4: CRASHED ────────────────────────────────────────────────────────
  async function triggerCrash() {
    state.phase = GAME_STATE.CRASHED;

    console.log(`💥 Round ${state.roundId} CRASHED @ ${state.crashPoint}x`);

    // Process all non-cashed-out bets as losses
    const losers = [];
    for (const [socketId, bet] of state.bets.entries()) {
      if (!bet.cashedOut) {
        losers.push(bet);
        // Deduct bet from DB (already deducted on bet placement)
        try {
          const user = await User.findById(bet.userId);
          if (user) {
            await user.recordBet({
              roundId: state.roundId,
              betAmount: bet.amount,
              cashOutAt: null,
              profit: -bet.amount,
            });
          }
        } catch (err) {
          console.error('Error recording loss:', err);
        }
      }
    }

    // Reveal the server seed (provably fair reveal)
    addToHistory({
      roundId: state.roundId,
      crashPoint: state.crashPoint,
      serverSeed: state.serverSeed,   // Now revealed
      serverSeedHash: state.serverSeedHash,
      startTime: state.startTime,
    });

    io.emit('game:crashed', {
      crashPoint: state.crashPoint,
      roundId: state.roundId,
      serverSeed: state.serverSeed,   // Clients can verify fairness
      serverSeedHash: state.serverSeedHash,
      history: roundHistory,
    });

    // Wait 3 seconds showing crash, then new betting phase
    state.phaseTimer = setTimeout(startBettingPhase, 3000);
  }

  // ─── Socket Event Handlers ───────────────────────────────────────────────────
  io.on('connection', (socket) => {
    const { userId, username, role } = socket.user;
    console.log(`✅ Connected: ${username} (${userId})`);

    // Send current state to newly connected client
    socket.emit('game:state', {
      phase: state.phase,
      roundId: state.roundId,
      serverSeedHash: state.serverSeedHash,
      currentMultiplier: state.currentMultiplier,
      bets: Array.from(state.bets.values()).map(({ username, amount, cashedOut, cashOutAt }) => ({
        username, amount, cashedOut, cashOutAt,
      })),
      history: roundHistory,
    });

    // ── Place Bet ──────────────────────────────────────────────────────────────
    socket.on('bet:place', async ({ amount }) => {
      try {
        // Validate game phase
        if (state.phase !== GAME_STATE.BETTING) {
          return socket.emit('bet:error', { message: 'Betting phase is closed' });
        }

        // Validate amount
        const betAmount = parseInt(amount, 10);
        if (isNaN(betAmount) || betAmount < MIN_BET || betAmount > MAX_BET) {
          return socket.emit('bet:error', {
            message: `Bet must be between ${MIN_BET} and ${MAX_BET} coins`,
          });
        }

        // Check if already bet this round
        if (state.bets.has(socket.id)) {
          return socket.emit('bet:error', { message: 'Already placed a bet this round' });
        }

        // Verify balance in DB
        const user = await User.findById(userId).select('balance isBanned');
        if (!user) return socket.emit('bet:error', { message: 'User not found' });
        if (user.isBanned) return socket.emit('bet:error', { message: 'Account suspended' });
        if (user.balance < betAmount) {
          return socket.emit('bet:error', { message: 'Insufficient balance' });
        }

        // Deduct balance immediately (hold)
        user.balance -= betAmount;
        await user.save();

        // Register bet
        state.bets.set(socket.id, {
          userId,
          username,
          amount: betAmount,
          cashedOut: false,
          cashOutAt: null,
        });

        socket.emit('bet:confirmed', {
          amount: betAmount,
          newBalance: user.balance,
        });

        // Broadcast updated bet list
        broadcastState();

      } catch (err) {
        console.error('Bet error:', err);
        socket.emit('bet:error', { message: 'Server error placing bet' });
      }
    });

    // ── Cash Out ───────────────────────────────────────────────────────────────
    socket.on('bet:cashout', async () => {
      try {
        // Validate game phase
        if (state.phase !== GAME_STATE.RUNNING) {
          return socket.emit('cashout:error', { message: 'No active round' });
        }

        const bet = state.bets.get(socket.id);
        if (!bet) return socket.emit('cashout:error', { message: 'No active bet' });
        if (bet.cashedOut) return socket.emit('cashout:error', { message: 'Already cashed out' });

        const cashOutMultiplier = state.currentMultiplier;
        const profit = Math.floor(bet.amount * cashOutMultiplier) - bet.amount;
        const payout = bet.amount + profit;

        // Mark as cashed out
        bet.cashedOut = true;
        bet.cashOutAt = cashOutMultiplier;

        // Update DB
        const user = await User.findById(userId);
        if (user) {
          user.balance += payout; // Return bet + profit
          await user.recordBet({
            roundId: state.roundId,
            betAmount: bet.amount,
            cashOutAt: cashOutMultiplier,
            profit,
          });
        }

        socket.emit('cashout:confirmed', {
          cashOutAt: cashOutMultiplier,
          payout,
          profit,
          newBalance: user?.balance || 0,
        });

        // Broadcast updated bets
        io.emit('game:cashout', {
          username,
          cashOutAt: cashOutMultiplier,
          payout,
        });

        console.log(`💰 ${username} cashed out @ ${cashOutMultiplier}x (+${profit} coins)`);

      } catch (err) {
        console.error('Cashout error:', err);
        socket.emit('cashout:error', { message: 'Server error during cashout' });
      }
    });

    // ── Disconnect ─────────────────────────────────────────────────────────────
    socket.on('disconnect', () => {
      console.log(`❌ Disconnected: ${username}`);
      // Bets are already deducted — if they disconnect mid-game they lose
      // (This is standard crash game behavior)
    });
  });

  // ─── Start the first round ───────────────────────────────────────────────────
  startBettingPhase();

  console.log('🎮 Game engine initialized — first betting phase started');
}

module.exports = { initGameLogic, generateCrashPoint };