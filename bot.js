/**
 * RoboCops Olympics — Adaptive Autonomous Bot (`bot.js`)
 * Adapts dynamically to `state.rules`, online chargers, obstacle collisions,
 * cargo speed penalties, endgame timing, and EMP combat tradeoffs.
 */

export const metadata = {
  id: 'adaptive-mentat-bot',
  aliases: ['candidate-starter', 'dooner-starter'],
  name: 'Adaptive Mentat Bot',
  author: 'Vivek',
  description: 'Rule-adaptive, collision-avoiding autonomous policy.',
  tier: 'bot',
};

const memoryByRobot = new Map();

function getMemory(state) {
  if (state.tick === 0 || !memoryByRobot.has(state.self.id)) {
    memoryByRobot.set(state.self.id, {
      knownObstacles: new Map(),
      knownResources: new Map(),
      visitedCells: new Map(),
      lastSeenOpponent: null,
      recharging: false,
      prevX: state.self.x,
      prevZ: state.self.z,
      prevRemainingTime: state.remainingTime ?? null,
      remTimePerTick: null,
      measuredSpeed: 0.3,
      lastThrottle: 0,
      stuckFrames: 0,
      stuckEscapeTimer: 0,
      stuckTurnDir: 1,
      patrolTarget: null,
      patrolSetTick: -999,
    });
  }
  return memoryByRobot.get(state.self.id);
}

function getRules(state) {
  const r = state.rules ?? {};
  const scores = r.scores ?? {};
  return {
    drainMult: r.batteryDrainMultiplier ?? 1.0,
    cargoPenalty: r.cargoSpeedPenaltyPerItem ?? 0,
    depositScore: scores.DEPOSIT ?? 10,
    stealScore: scores.STEAL ?? 15,
    sensorRange: r.sensorRange ?? state.self?.sensorRange ?? 14,
  };
}

function wrapAngle(a) {
  while (a > Math.PI) a -= 2 * Math.PI;
  while (a <= -Math.PI) a += 2 * Math.PI;
  return a;
}

function keyForPos(x, z) {
  return `${Math.round(x * 2)}:${Math.round(z * 2)}`;
}

function getObstacleRadius(obs) {
  if (typeof obs.radius === 'number') return obs.radius;
  if (typeof obs.size === 'number') return obs.size * 0.5;
  if (typeof obs.width === 'number' || typeof obs.depth === 'number') {
    return Math.hypot(obs.width ?? 2, obs.depth ?? 2) * 0.5;
  }
  return 1.5;
}

/** Stage 1: Persist observations, speed/time calibration, and stuck detection */
function updateWorldMemory(state, mem, rules) {
  const { self, tick } = state;

  if (tick > 0) {
    const moved = Math.hypot(self.x - mem.prevX, self.z - mem.prevZ);
    if (mem.lastThrottle >= 0.25) {
      mem.measuredSpeed = mem.measuredSpeed * 0.8 + moved * 0.2;
      if (moved < 0.035 && !mem.recharging) {
        mem.stuckFrames += 1;
      } else {
        mem.stuckFrames = Math.max(0, mem.stuckFrames - 2);
      }
    } else {
      mem.stuckFrames = 0;
    }

    if (mem.stuckFrames >= 10 && mem.stuckEscapeTimer <= 0) {
      mem.stuckEscapeTimer = 16;
      mem.stuckTurnDir *= -1;
      mem.stuckFrames = 0;
      mem.patrolTarget = null;
    }

    if (
      typeof state.remainingTime === 'number' &&
      typeof mem.prevRemainingTime === 'number'
    ) {
      const dt = mem.prevRemainingTime - state.remainingTime;
      if (dt > 0) {
        mem.remTimePerTick =
          mem.remTimePerTick == null ? dt : mem.remTimePerTick * 0.7 + dt * 0.3;
      }
    }
  }

  mem.prevX = self.x;
  mem.prevZ = self.z;
  mem.prevRemainingTime = state.remainingTime ?? null;
  if (mem.stuckEscapeTimer > 0) mem.stuckEscapeTimer -= 1;

  const cellKey = `${Math.floor(self.x / 6)}:${Math.floor(self.z / 6)}`;
  mem.visitedCells.set(cellKey, tick);

  for (const obs of state.visibleObstacles ?? []) {
    const id = obs.id ?? keyForPos(obs.x, obs.z);
    mem.knownObstacles.set(id, {
      id,
      x: obs.x,
      z: obs.z,
      r: getObstacleRadius(obs),
    });
  }

  const seenKeys = new Set();
  for (const res of state.visibleResources ?? []) {
    const id = res.id ?? keyForPos(res.x, res.z);
    seenKeys.add(id);
    mem.knownResources.set(id, { id, x: res.x, z: res.z, tick });
  }

  const pruneDist = Math.max(4.5, rules.sensorRange * 0.7);
  for (const [id, res] of mem.knownResources.entries()) {
    if (seenKeys.has(id)) continue;
    const d = Math.hypot(res.x - self.x, res.z - self.z);
    if (d < pruneDist || tick - res.tick > 180) {
      mem.knownResources.delete(id);
    }
  }

  if ((state.visibleOpponents ?? []).length > 0) {
    const opp = state.visibleOpponents[0];
    const prev = mem.lastSeenOpponent;
    let vx = 0;
    let vz = 0;
    if (prev && tick - prev.tick > 0 && tick - prev.tick <= 5) {
      const dt = tick - prev.tick;
      vx = (opp.x - prev.x) / dt;
      vz = (opp.z - prev.z) / dt;
    }
    mem.lastSeenOpponent = {
      x: opp.x,
      z: opp.z,
      vx,
      vz,
      tick,
      inventory: opp.inventory ?? 0,
      disabled: !!opp.disabled,
      shielded: !!opp.shielded,
      health: opp.health ?? 100,
      distance: opp.distance ?? Math.hypot(opp.x - self.x, opp.z - self.z),
      angle: opp.angle ?? 0,
    };
  }
}

function getTicksRemaining(state, mem) {
  if (typeof state.remainingTime !== 'number') return Infinity;
  if (state.remainingTime <= 0) return 0;
  if (mem.remTimePerTick && mem.remTimePerTick > 0) {
    return state.remainingTime / mem.remTimePerTick;
  }
  return state.remainingTime <= 300 ? state.remainingTime * 20 : state.remainingTime;
}

/** Stage 2: Pick best ONLINE charging station */
function findBestOnlineCharger(state, mem) {
  const { self, chargingStations } = state;
  let best = null;
  let bestScore = Infinity;

  for (const station of chargingStations ?? []) {
    if (!station.online) continue;
    const d = Math.hypot(station.x - self.x, station.z - self.z);
    let penalty = 0;
    if (
      mem.lastSeenOpponent &&
      state.tick - mem.lastSeenOpponent.tick < 20 &&
      !mem.lastSeenOpponent.disabled
    ) {
      const oppDist = Math.hypot(
        station.x - mem.lastSeenOpponent.x,
        station.z - mem.lastSeenOpponent.z
      );
      if (oppDist < (station.radius ?? 2) + 2.5) penalty += 8;
    }
    if (d + penalty < bestScore) {
      bestScore = d + penalty;
      best = { station, dist: d };
    }
  }
  return best;
}

/** Stage 3: Rule-adaptive policy mode selector (with low-HP evade + kill finish) */
function choosePolicyMode(state, mem, rules) {
  const { self, homeBase } = state;
  const { drainMult, cargoPenalty, depositScore, stealScore } = rules;
  const distHome = Math.hypot(homeBase.x - self.x, homeBase.z - self.z);
  const ticksRemaining = getTicksRemaining(state, mem);

  const speedFactor = Math.max(0.35, 1 - self.inventory * cargoPenalty);
  const estSpeed = Math.max(0.16, mem.measuredSpeed * 0.7 + 0.25 * speedFactor * 0.3);
  const ticksToHome = distHome / estSpeed;

  if (self.inventory > 0 && ticksRemaining <= ticksToHome + 45) {
    mem.recharging = false;
    return 'DEPOSIT';
  }

  const charger = findBestOnlineCharger(state, mem);
  const chargerDist = charger ? charger.dist : 15;
  const criticalBattery = Math.min(62, Math.max(18, (13 + chargerDist * 0.85) * drainMult));
  const stopRechargeAt = ticksRemaining < 350 ? 74 : 88;

  if (charger && self.battery <= criticalBattery) {
    if (
      self.inventory > 0 &&
      distHome < 6 &&
      distHome + 2 < chargerDist &&
      self.battery > (distHome * 0.9 + 6) * drainMult
    ) {
      return 'DEPOSIT';
    }
    mem.recharging = true;
  }
  if (self.battery >= stopRechargeAt || !charger) {
    mem.recharging = false;
  }
  if (mem.recharging) return 'RECHARGE';

  if (
    charger &&
    charger.dist <= (charger.station.radius ?? 2) + 1.2 &&
    self.battery < 60 &&
    ticksRemaining > 260
  ) {
    return 'RECHARGE';
  }

  const effectiveCap =
    cargoPenalty >= 0.12
      ? Math.max(2, Math.ceil(self.maxInventory * 0.6))
      : self.maxInventory;

  if (self.inventory >= self.maxInventory) return 'DEPOSIT';
  if (
    self.inventory >= effectiveCap &&
    ((state.visibleResources ?? []).length === 0 || state.visibleResources[0].distance > 4.5)
  ) {
    return 'DEPOSIT';
  }

  if (self.inventory >= 1 && distHome <= (homeBase.radius ?? 2.5) + 3.2) {
    return 'DEPOSIT';
  }

  if ((state.visibleOpponents ?? []).length > 0) {
    const opp = state.visibleOpponents[0];
    const myHp = self.health ?? 100;
    const oppHp = opp.health ?? 100;

    // Don't feed a +45 disable + steal when we are 1 hit from death
    if (
      myHp <= 25 &&
      !opp.disabled &&
      opp.distance < 8.5 &&
      !(oppHp <= 25 && self.attackCooldown === 0)
    ) {
      return 'DEPOSIT';
    }

    if (
      self.inventory >= 2 &&
      !opp.disabled &&
      opp.distance < 7.5 &&
      (self.battery < 32 * drainMult || self.attackCooldown > 0)
    ) {
      return 'DEPOSIT';
    }

    // Hunt if we can finish a low-HP bot (+45) or steal valuable cargo (+25)
    const canFinish = oppHp <= 25 && self.battery > 22 * drainMult;
    const worthStealing =
      opp.inventory >= 2 || (stealScore >= depositScore * 1.1 && opp.inventory >= 1);

    if (
      !opp.shielded &&
      !opp.disabled &&
      opp.distance < 13 &&
      (canFinish || (worthStealing && self.battery > Math.max(38, 25 * drainMult)))
    ) {
      return 'HUNT';
    }
  }

  return 'HARVEST';
}

/** Stage 4: Collision-avoiding steering (obstacle repulsion + tangential slide + wall safety) */
function steerToTarget(state, actions, mem, tx, tz, throttle = 0.78) {
  const { self, arena } = state;

  if (mem.stuckEscapeTimer > 0) {
    actions.turn(mem.stuckTurnDir * 1.0);
    actions.move(0.45);
    mem.lastThrottle = 0.45;
    return;
  }

  let dx = tx - self.x;
  let dz = tz - self.z;
  const targetDist = Math.hypot(dx, dz);
  if (targetDist > 0.001) {
    dx /= targetDist;
    dz /= targetDist;
  } else {
    dx = Math.cos(self.heading);
    dz = Math.sin(self.heading);
  }

  let vx = dx * 1.4;
  let vz = dz * 1.4;

  for (const obs of mem.knownObstacles.values()) {
    const ox = self.x - obs.x;
    const oz = self.z - obs.z;
    const dist = Math.hypot(ox, oz);
    const safeRadius = obs.r + 3.0;

    if (dist < safeRadius && dist > 0.001) {
      const strength = ((safeRadius - dist) / safeRadius) * 2.8;
      const nx = ox / dist;
      const nz = oz / dist;

      const t1x = -nz;
      const t1z = nx;
      const dot = t1x * dx + t1z * dz >= 0 ? 1 : -1;

      vx += nx * strength + t1x * dot * strength * 0.9;
      vz += nz * strength + t1z * dot * strength * 0.9;
    }
  }

  const wallMargin = 2.6;
  const hw = arena.halfWidth ?? 25;
  const hd = arena.halfDepth ?? 25;
  if (self.x > hw - wallMargin) vx -= ((self.x - (hw - wallMargin)) / wallMargin) * 2.6;
  if (self.x < -hw + wallMargin) vx += ((-hw + wallMargin - self.x) / wallMargin) * 2.6;
  if (self.z > hd - wallMargin) vz -= ((self.z - (hd - wallMargin)) / wallMargin) * 2.6;
  if (self.z < -hd + wallMargin) vz += ((-hd + wallMargin - self.z) / wallMargin) * 2.6;

  const desired = Math.atan2(vz, vx);
  const diff = wrapAngle(desired - self.heading);

  const turnCmd = Math.max(-1, Math.min(1, diff * 1.9));
  const alignFactor = Math.abs(diff) > 1.3 ? 0.12 : Math.max(0.2, Math.cos(diff));
  const moveCmd = Math.max(0.08, Math.min(1, throttle * alignFactor));

  actions.turn(turnCmd);
  actions.move(moveCmd);
  mem.lastThrottle = moveCmd;
}

/** Stage 5: Rule-aware EMP combat decision */
function evaluateCombat(state, actions, rules) {
  const { self, visibleOpponents } = state;
  if (!visibleOpponents || visibleOpponents.length === 0) return;

  const opp = visibleOpponents[0];
  const empCost = 8 * rules.drainMult;
  if (
    opp.disabled ||
    opp.shielded ||
    opp.distance > 6.1 ||
    Math.abs(opp.angle) > 0.45 ||
    self.attackCooldown !== 0
  ) {
    return;
  }

  if (self.battery - empCost < 15 * rules.drainMult) return;

  const killShot = (opp.health ?? 100) <= 25;
  const enemyHasLoot = (opp.inventory ?? 0) > 0;
  const threateningUs = self.inventory >= 2 && opp.distance <= 5.5;
  const cheapHit = self.battery > 42 * rules.drainMult && opp.distance <= 5.0;

  if (killShot || enemyHasLoot || threateningUs || cheapHit) {
    actions.attack();
  }
}

/** Pick best crystal target considering distance, home proximity, and threat */
function pickBestResource(state, mem) {
  const { self, homeBase, visibleResources } = state;
  let best = null;
  let bestScore = Infinity;

  const candidates =
    (visibleResources ?? []).length > 0
      ? visibleResources
      : Array.from(mem.knownResources.values());

  for (const res of candidates) {
    const dSelf = res.distance ?? Math.hypot(res.x - self.x, res.z - self.z);
    const dHome = Math.hypot(res.x - homeBase.x, res.z - homeBase.z);
    let score = dSelf + dHome * 0.15;

    if (
      mem.lastSeenOpponent &&
      state.tick - mem.lastSeenOpponent.tick < 15 &&
      !mem.lastSeenOpponent.disabled
    ) {
      const dOpp = Math.hypot(
        res.x - mem.lastSeenOpponent.x,
        res.z - mem.lastSeenOpponent.z
      );
      if (dOpp < dSelf * 0.75) score += 6;
    }

    if (score < bestScore) {
      bestScore = score;
      best = res;
    }
  }
  return best;
}

/** Pick least-recently-visited safe arena waypoint when no crystal is known */
function pickExploreTarget(state, mem) {
  const { self, arena, tick } = state;
  if (
    mem.patrolTarget &&
    tick - mem.patrolSetTick < 70 &&
    Math.hypot(mem.patrolTarget.x - self.x, mem.patrolTarget.z - self.z) > 3.0
  ) {
    return mem.patrolTarget;
  }

  const maxX = Math.max(4, (arena.halfWidth ?? 20) - 4.5);
  const maxZ = Math.max(4, (arena.halfDepth ?? 20) - 4.5);

  let best = { x: 0, z: 0 };
  let bestScore = -Infinity;

  for (let gx = -2; gx <= 2; gx++) {
    for (let gz = -2; gz <= 2; gz++) {
      const wx = (gx / 2) * maxX;
      const wz = (gz / 2) * maxZ;

      let blocked = false;
      for (const obs of mem.knownObstacles.values()) {
        if (Math.hypot(wx - obs.x, wz - obs.z) < obs.r + 2.0) {
          blocked = true;
          break;
        }
      }
      if (blocked) continue;

      const cellKey = `${Math.floor(wx / 6)}:${Math.floor(wz / 6)}`;
      const lastVisit = mem.visitedCells.get(cellKey) ?? -500;
      const staleness = tick - lastVisit;
      const dist = Math.hypot(wx - self.x, wz - self.z);
      if (dist < 4.5) continue;

      const score = staleness - dist * 1.4;
      if (score > bestScore) {
        bestScore = score;
        best = { x: wx, z: wz };
      }
    }
  }

  mem.patrolTarget = best;
  mem.patrolSetTick = tick;
  return best;
}

/** Main 20 Hz tick entrypoint */
export function think(state, actions) {
  const { self, homeBase, visibleResources } = state;
  const mem = getMemory(state);
  const rules = getRules(state);

  updateWorldMemory(state, mem, rules);
  evaluateCombat(state, actions, rules);

  const distHome = Math.hypot(homeBase.x - self.x, homeBase.z - self.z);
  if (distHome <= (homeBase.radius ?? 2.5) && self.inventory > 0) {
    actions.deposit();
  }
  if (
    (visibleResources ?? []).length > 0 &&
    visibleResources[0].distance <= 2.05 &&
    self.inventory < self.maxInventory
  ) {
    actions.collect();
  }

  const mode = choosePolicyMode(state, mem, rules);

  if (mode === 'RECHARGE') {
    const bestCharger = findBestOnlineCharger(state, mem);
    if (bestCharger) {
      if (bestCharger.dist <= (bestCharger.station.radius ?? 2) - 0.15) {
        actions.recharge();
        mem.lastThrottle = 0;
        return;
      }
      steerToTarget(state, actions, mem, bestCharger.station.x, bestCharger.station.z, 0.85);
      return;
    }
  }

  if (mode === 'DEPOSIT') {
    steerToTarget(state, actions, mem, homeBase.x, homeBase.z, 0.9);
    return;
  }

  if (mode === 'HUNT' && (state.visibleOpponents ?? []).length > 0) {
    const opp = state.visibleOpponents[0];
    const leadX = opp.x + (mem.lastSeenOpponent?.vx ?? 0) * 4;
    const leadZ = opp.z + (mem.lastSeenOpponent?.vz ?? 0) * 4;
    steerToTarget(state, actions, mem, leadX, leadZ, 0.9);
    return;
  }

  const crystal = pickBestResource(state, mem);
  if (crystal) {
    steerToTarget(state, actions, mem, crystal.x, crystal.z, 0.85);
    return;
  }

  const explore = pickExploreTarget(state, mem);
  steerToTarget(state, actions, mem, explore.x, explore.z, 0.72);
}