'use strict';

// Preserve the standalone prototype's 1.10 ideal-runtime validation factor.
// Values above 100% still surface as warnings; they are never clamped in OEE.
const MAX_IDEAL_RUNTIME_FACTOR = 1.10;
const RUNTIME_EPSILON_MINUTES = 1e-9;

function isWithinIdealRuntimeTolerance(totalUnits, idealCycleSec, netMinutes) {
  const total = Number(totalUnits);
  const cycle = Number(idealCycleSec);
  const minutes = Number(netMinutes);
  if (!Number.isFinite(total) || !Number.isFinite(cycle) || !Number.isFinite(minutes)
    || total < 0 || cycle <= 0 || minutes < 0) return false;
  const theoreticalMinutes = total * cycle / 60;
  const maximumMinutes = minutes * MAX_IDEAL_RUNTIME_FACTOR;
  return theoreticalMinutes <= maximumMinutes + RUNTIME_EPSILON_MINUTES;
}

module.exports = { MAX_IDEAL_RUNTIME_FACTOR, isWithinIdealRuntimeTolerance };
